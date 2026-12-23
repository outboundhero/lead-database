#!/usr/bin/env node
// scripts/categorize-worker.mjs (C22: migration 172's company sync in short
// units, the lease, the nightly window, the clay hold, the guards) run as a
// child process, as Railway runs it, against made-up leads.
//
// LOCAL TEST SERVER ONLY (DATABASE_URL on 127.0.0.1), and it leaves the
// server's own databases alone: it creates temporary databases of its own,
// works only there and drops them at the end (leftovers of a run that died,
// with the prefix c22_test_worker_, are dropped first):
//   c22_test_worker_<pid>_<ms>       the base: the minimal schema and the live
//                                    fn_sync_companies as captured
//                                    (scripts/fixtures/company-sync/; the body's
//                                    md5 checked), 172 from supabase/migrations,
//                                    40,000 made-up leads
//   c22_test_worker_<pid>_<ms>_case  a copy of the base, made again for every case
// Run it under the shared local-database lock (about 10 minutes); it needs psql
// on PATH (the data back-out is a psql file):
//
//   lockf -k <the local-db lock> node --env-file=<local .env.local> scripts/test-categorize-worker.mjs
//
//   W1-W9     a full run and the next (steady state), the lead-write budget, the
//             dead-row guard, a slow unit and SIGTERM, the window and a park, a
//             lock held on companies
//   W10-W13   the lease ceiling, the watchdog, UTC days, a lead locked by another writer
//   WINDOW LEADSOFF PARK MIDRUN HOLD K1 O1 RETRY PASSLEFT FULLPASS PROPCAP YIELD IDLE AV BACKOUT
//             the window clamp, lead writes off by default, the park (no write
//             of any kind), a park noticed within one unit, the clay hold, the
//             keyword tier leaving a seedable company to the seed, step 5 under
//             a row lock, a lock wait retried, the per-pass total and "done",
//             --full-pass-next, the per-statement cap, the location-backfill
//             yield, idle_in_transaction_session_timeout, the companies
//             autovacuum warning, the data back-out
//             (supabase/backout/172_categorize_data_backout.sql)
//   ADV1-ADV3 a park written while a unit runs and while it waits to retry; the
//             clay hold end to end (bounds, scope, mixed seeds, sign-off); the
//             production invocation inside the nightly window (a fake process
//             clock: scripts/fixtures/company-sync/fake-clock.mjs)
//
// ONLY=W1,K1,ADV3,... runs some cases (W1 includes W9, W4 W5, W6 W7).
// WORKER_PATH=<file> runs the cases against another copy of the worker (a
// mutation check; that copy must find pg and @anthropic-ai/sdk). The checks
// that need the real clock outside the nightly window are skipped from 02:55 to
// 04:55 UTC.

import pg from "pg";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKOUT_172, FAKE_CLOCK, buildBase, temporaryDatabases } from "./fixtures/company-sync/db.mjs";
import { loadMadeUpLeads, madeUpLeads } from "./fixtures/company-sync/made-up-leads.mjs";

const t0 = Date.now();
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKER = process.env.WORKER_PATH ?? fileURLToPath(new URL("./categorize-worker.mjs", import.meta.url));
const BACKOUT = fileURLToPath(BACKOUT_172);
const PSQL = process.env.PSQL || "psql";
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? " : " + String(detail).slice(0, 900) : ""}`);
};
const want = (...keys) => !process.env.ONLY || keys.some((k) => process.env.ONLY.split(",").includes(k));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const one = async (c, sql, params = []) => (await c.query(sql, params)).rows[0];
const ON = { CATEGORIZE_MAX_LEAD_UPDATES: "1000000" }; // lead writes on (they are off by default)
const OW = ["--keyword-only", "--outside-window", "--max-minutes", "5"];
const KEY = (a) => `lower(TRIM(${a}.company)) || '|' || lower(TRIM(COALESCE(${a}.city, ''))) || '|' || upper(TRIM(COALESCE(${a}.state, '')))`;
const KEYEXPR = KEY("l");
const inNightWindow = () => { const d = new Date(); const m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= 175 && m <= 295; };
const nextXid = async (c) => (await one(c, "SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS x")).x;
// A backend's statistics (write counters, sessions) reach the shared statistics at most once a second, and a worker's
// once its backend has exited: wait that out, then end a transaction so that this connection's own are in too.
const settledStats = async (c) => { await sleep(1100); await c.query("SELECT pg_stat_clear_snapshot()"); };

let dbs;
try {
  dbs = await temporaryDatabases("c22_test_worker_");
} catch (err) {
  console.log(`  FAIL no temporary database on the local test server: ${err?.message ?? err}\n\n0 passed, 1 failed`);
  process.exit(1);
}
if (dbs.leftovers.length) console.log(`(dropped ${dbs.leftovers.length} leftover temporary database(s) of an earlier run: ${dbs.leftovers.join(", ")})`);
const BASE = dbs.stem, CASE = `${dbs.stem}_case`;
const caseUrl = dbs.url(CASE);

async function connect(url = caseUrl) {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {}); // a connection a case left is ended by the next case's DROP DATABASE ... WITH (FORCE)
  await c.connect();
  return c;
}
/** The case database, copied again from the base. */
async function freshDb() {
  await dbs.recreate(CASE, BASE);
  return connect();
}

const children = new Set();
// env/args as Railway gives them with prod; otherwise the suites' test settings (no clock yield, 200-block first range).
function spawnWorker({ env = {}, args = OW, fake = null, prod = false, onLine = null, killAfterMs = 0, signal = "SIGTERM" } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const p = spawn("node", [...(fake ? ["--import", FAKE_CLOCK.href] : []), WORKER, ...args], {
      env: { PATH: process.env.PATH, DATABASE_URL: caseUrl, ...(prod ? {} : { CATEGORIZE_YIELD: "off", CATEGORIZE_SWEEP_BLOCKS: "200" }), ...(fake ? { FAKE_NOW: fake } : {}), ...env },
      cwd: ROOT,
    });
    children.add(p);
    let out = "", buf = "";
    const feed = (d) => {
      out += d; buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); onLine?.(line, p); }
    };
    p.stdout.on("data", feed); p.stderr.on("data", feed);
    if (killAfterMs) setTimeout(() => p.kill(signal), killAfterMs);
    p.on("error", (err) => { children.delete(p); resolve({ code: null, sig: null, out: out + String(err?.message ?? err), ms: Date.now() - started }); });
    p.on("close", (code, sig) => { children.delete(p); resolve({ code, sig, out, ms: Date.now() - started }); });
  });
}
const runWorker = (env = {}, args = OW, opts = {}) => spawnWorker({ env, args, ...opts });

const CATEGORIES = `INSERT INTO lead_categories (name, keywords) VALUES ('Roofing', '{roofing}'), ('Dental', '{dental}'), ('Legal', '{legal}'), ('Retail', '{retail}') ON CONFLICT DO NOTHING`;
const slowRange = (c, s) => c.query(`ALTER FUNCTION fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz) RENAME TO fn_sync_companies_range_real;
  CREATE FUNCTION fn_sync_companies_range(p_from_block integer, p_to_block integer, p_propagate_limit integer, p_hold_from timestamptz, p_hold_to timestamptz)
   RETURNS TABLE(leads_read integer, companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
   LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${s}); RETURN QUERY SELECT * FROM fn_sync_companies_range_real(p_from_block, p_to_block, p_propagate_limit, p_hold_from, p_hold_to); END $$`);

// ═══ W1-W9 ══════════════════════════════════════════════════════════════════
// Every case on a fresh copy with 600 new leads (a quarter categorized) and 40 company-less ones.
async function freshW() {
  const c = await freshDb();
  await c.query(CATEGORIES);
  await c.query(`INSERT INTO leads (email, company, city, state, domain, question, created_at, category, category_source, categorized_at)
    SELECT 'new'||g||'@lead.example', 'Fresh Co '||(g % 50), 'City'||(g % 7), CASE WHEN g % 2 = 0 THEN 'TX' ELSE 'Texas' END, 'fresh'||(g%50)||'.example',
           CASE WHEN g % 3 = 0 THEN 'we do dental work' END, now() - (g || ' seconds')::interval,
           CASE WHEN g % 4 = 0 THEN 'Dental' END, CASE WHEN g % 4 = 0 THEN 'bison' END, CASE WHEN g % 4 = 0 THEN now() END
    FROM generate_series(1, 600) g`);
  await c.query(`INSERT INTO leads (email, company, question, created_at) SELECT 'orphan'||g||'@lead.example', NULL, 'a retail shop', now() - interval '30 days' FROM generate_series(1, 40) g`);
  return c;
}

async function suiteW() {
  if (want("W1", "W9")) {
    console.log("W1. a full run: every key gets a company, budget = rows written, lease released");
    const c = await freshW();
    const before = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const r = await runWorker({ ...ON, CATEGORIZE_NEW_BATCH: "250" });
    const st = await one(c, "SELECT * FROM company_sync_state");
    const after = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
    const missing = await one(c, `SELECT count(*)::int n FROM leads l WHERE l.company IS NOT NULL AND TRIM(l.company) <> '' AND NOT EXISTS (SELECT 1 FROM companies c WHERE c.company_key = ${KEYEXPR})`);
    const pending = await one(c, `SELECT count(*)::int n FROM leads l JOIN companies c ON c.company_key = ${KEYEXPR} WHERE l.category IS NULL AND c.category IS NOT NULL`);
    check("W1: exit 0", r.code === 0, r.out.slice(-600));
    check("W1: lease released", lock.n === 0);
    check("W1: no lead key without a company", missing.n === 0, JSON.stringify(missing));
    check("W1: nothing left to propagate", pending.n === 0, JSON.stringify(pending));
    check(`W1: budget_used ${st.budget_used} = leads written ${before.n - after.n}`, st.budget_used === before.n - after.n);
    check("W1: two fast passes done, steady state next", st.sweep_cycle === 2 && st.sweep_cycle_started_at === null && st.new_top === null);
    check("W1: last_run written", st.last_run?.stop === "work done", JSON.stringify(st.last_run?.stop));
    check("W1: catch-up done: two passes, the last one left 0 (last_run and log)", st.last_run?.catch_up?.done === true && Number(st.sweep_last_pass_left) === 0 && /catch-up: done/.test(r.out), JSON.stringify(st.last_run?.catch_up));
    console.log(r.out.split("\n").filter((l) => /new leads:|sweep:|done/.test(l)).map((l) => "     " + l).join("\n"));

    console.log("W9. the next run: steady state, one seventh of the heap, nothing to write");
    const r2 = await runWorker(ON);
    const st2 = await one(c, "SELECT * FROM company_sync_state");
    const nb = await one(c, "SELECT (pg_relation_size('leads')/8192)::int n");
    check("W9: exit 0", r2.code === 0, r2.out.slice(-400));
    check(`W9: cursor at 1/7 of ${nb.n} blocks (${st2.sweep_next_block}), same pass`, Number(st2.sweep_next_block) === Math.ceil(nb.n / 7) && st2.sweep_cycle === 2, `${st2.sweep_next_block} cycle ${st2.sweep_cycle}`);
    check("W9: the keyword tier went on from where W1 left it (companies the sweep inserted)", /companies: \d+ scanned/.test(r2.out), r2.out.slice(-300));
    await c.end();
  }

  if (want("W2")) {
    console.log("W2. budget: CATEGORIZE_MAX_LEAD_UPDATES=500");
    const c = await freshW();
    const before = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const r = await runWorker({ CATEGORIZE_MAX_LEAD_UPDATES: "500" });
    const after = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const st = await one(c, "SELECT budget_used, sweep_cycle, sweep_fast_until, sweep_last_pass_left::int AS last_left, last_run FROM company_sync_state");
    check(`W2: ${before.n - after.n} leads written, at most 500`, before.n - after.n <= 500 && before.n - after.n > 0 && st.budget_used === before.n - after.n, JSON.stringify(st));
    check("W2: companies work went on (two passes)", st.sweep_cycle === 2, JSON.stringify(st));
    check("W2: the run says the budget stopped lead writes", /lead-write budget of 500/.test(r.out));
    check(`W2: the fast pass ended with ${st.last_left} lead writes left: pass 3 runs at full speed, catch-up not done`, st.last_left > 0 && st.sweep_fast_until === 3 && st.last_run?.catch_up?.done === false && /catch-up: not done/.test(r.out), JSON.stringify({ ...st, last_run: st.last_run?.catch_up }));
    check("W2: pass 3 (lead writes only) stops for the night when none are left", /no lead writes left today/.test(r.out), r.out.slice(-400));
    await runWorker({ CATEGORIZE_MAX_LEAD_UPDATES: "500" });
    const after2 = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    check("W2: a second run the same UTC day writes no lead", after2.n === after.n, `${after.n} -> ${after2.n}`);
    await c.end();
  }

  if (want("W3")) {
    console.log("W3. dead-row guard: CATEGORIZE_MAX_DEAD_LEADS=1");
    const c = await freshW();
    await c.query("UPDATE leads SET filler = 'y' WHERE email LIKE 'orphan%'"); // 40 dead rows
    await sleep(1500);
    const before = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const r = await runWorker({ ...ON, CATEGORIZE_MAX_DEAD_LEADS: "1" });
    const after = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const co = await one(c, "SELECT count(*)::int n FROM companies");
    check("W3: no lead written", after.n === before.n, `${before.n} -> ${after.n}`);
    check("W3: companies still inserted", co.n > 1083, co.n);
    check("W3: the run says why", /dead rows \(limit 1\): no more lead writes/.test(r.out), r.out.slice(-300));
    await c.end();
  }

  if (want("W4", "W5")) {
    console.log("W4/W5. a slow unit: statement timeout halves the range, SIGTERM releases the lease");
    const c = await freshW();
    // A sweep unit that takes 3 s (wraps the real function).
    await c.query(`ALTER FUNCTION fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz) RENAME TO fn_sync_companies_range_real`);
    await c.query(`CREATE FUNCTION fn_sync_companies_range(p_from_block integer, p_to_block integer, p_propagate_limit integer, p_hold_from timestamptz, p_hold_to timestamptz)
       RETURNS TABLE(leads_read integer, companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
       LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(3); RETURN QUERY SELECT * FROM fn_sync_companies_range_real(p_from_block, p_to_block, p_propagate_limit, p_hold_from, p_hold_to); END $$`);
    // Stage 2's rule, polled during the run: a lease with 0 < left <= 2h05m means "a run is going on".
    const seen = []; let polling = true;
    const poller = (async () => { while (polling) { const x = await one(c, `SELECT (extract(epoch FROM (locked_until - now())) * 1000)::bigint AS left_ms FROM worker_locks WHERE key = 'categorize-worker' AND locked_until > now()`); if (x) seen.push(Number(x.left_ms)); await sleep(200); } })();
    poller.catch(() => {}); // a failed poll surfaces at `await poller` below, not as an unhandled rejection while the worker runs
    const r = await runWorker({ CATEGORIZE_STATEMENT_TIMEOUT_S: "1", CATEGORIZE_SWEEP_BLOCKS: "1000" });
    polling = false; await poller;
    check(`W5: during the run Stage 2 sees a run lease (${seen.length} reads, max ${Math.round(Math.max(...seen) / 60000)} min, never over 30)`, seen.length > 0 && Math.max(...seen) <= 30 * 60_000 && Math.min(...seen) > 0 && Math.max(...seen) <= 7_500_000);
    const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
    check("W5: exit 0 after the sweep's timeouts", r.code === 0, r.out.slice(-500));
    check("W5: range halved down to 125 blocks, then the sweep stops until the next run", /125 blocks a unit now/.test(r.out) && /57014 at block/.test(r.out), r.out.slice(-500));
    check("W5: lease released", lock.n === 0);
    const r2 = await runWorker({}, OW, { killAfterMs: 2500 });
    await sleep(500);
    const lock2 = await one(c, "SELECT count(*)::int n FROM worker_locks");
    check(`W4: SIGTERM -> exit ${r2.code} / ${r2.sig}, lease released`, r2.code === 143 && lock2.n === 0, `${r2.code} ${r2.sig} locks=${lock2.n} ${r2.out.slice(-300)}`);
    await c.end();
  }

  if (want("W6", "W7")) {
    console.log("W6/W7. window and park (a window outside 03:00-04:50 is refused; the in-window deadline is tested in WINDOW)");
    const c = await freshW();
    if (inNightWindow()) console.log("  (skipped: the clock is inside 02:55-04:55 UTC)");
    else {
      const r = await runWorker({}, ["--keyword-only"]);
      const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
      check("W6: outside the window (the default 03:00-04:45): exit 0, nothing done, no lease", r.code === 0 && /outside 03:00-04:45 UTC .*nothing to do/.test(r.out) && lock.n === 0, r.out);
    }
    const r1 = await runWorker({ CATEGORIZE_WINDOW_UTC: "03:00-05:30" }, ["--keyword-only"]);
    check("W6: a window past 04:50 is refused (exit 1)", r1.code === 1 && /refusing: CATEGORIZE_WINDOW_UTC=03:00-05:30/.test(r1.out), r1.out.slice(0, 300));
    await c.query(`INSERT INTO worker_locks VALUES ('categorize-worker', gen_random_uuid(), now() + interval '30 days')`);
    const r2 = await runWorker();
    const park = await one(c, "SELECT (locked_until > now() + interval '29 days') AS parked FROM worker_locks WHERE key = 'categorize-worker'");
    check("W7: parked: exits at once, park kept", r2.code === 0 && /parked until .* \(lease held by another owner\): exiting/.test(r2.out) && park?.parked === true, r2.out);
    await c.end();
  }

  if (want("W8")) {
    console.log("W8. a lock held on companies: lock_timeout, the run ends cleanly");
    const c = await freshW();
    const blocker = await connect();
    await blocker.query("BEGIN"); await blocker.query("LOCK TABLE companies IN SHARE MODE");
    const r = await runWorker({ ...ON, CATEGORIZE_LOCK_TIMEOUT_S: "1", CATEGORIZE_LOCK_RETRY_S: "1" });
    await blocker.query("ROLLBACK"); await blocker.end();
    const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
    check(`W8: exit ${r.code}, lease released`, r.code === 0 && lock.n === 0, r.out.slice(-400));
    check("W8: each step retried its unit 3 times, then stopped (the run goes on)", (r.out.match(/retry 3\/3/g) ?? []).length >= 3 && /new leads: 55P03, the pass continues/.test(r.out) && /sweep: 55P03 at block/.test(r.out), r.out.slice(-800));
    console.log(r.out.split("\n").filter((l) => /55P03|fatal|done|failed/.test(l)).map((l) => "     " + l).join("\n"));
    await c.end();
  }
}

// ═══ W10-W13 ════════════════════════════════════════════════════════════════
// Every case on a fresh copy with 300 new leads.
async function freshX() {
  const c = await freshDb();
  await c.query(CATEGORIES);
  await c.query(`INSERT INTO leads (email, company, city, state, domain, created_at)
    SELECT 'new'||g||'@lead.example', 'Fresh Co '||(g % 50), 'City'||(g % 7), 'TX', 'fresh'||(g%50)||'.example', now() - (g || ' seconds')::interval
    FROM generate_series(1, 300) g`);
  return c;
}
const LEASE_SQL = `SELECT extract(epoch FROM locked_until) * 1000 AS until_ms, (extract(epoch FROM (locked_until - now())) * 1000)::bigint AS left_ms
                     FROM worker_locks WHERE key = 'categorize-worker' AND locked_until > now()`;

async function suiteX() {
  if (want("W10")) {
    console.log("W10. lease ceiling: a supervised run of 2 minutes never holds the lease past start + 2 + 5 minutes");
    const c = await freshX();
    await slowRange(c, 1);
    const seen = []; let polling = true;
    const poller = (async () => { while (polling) { const x = await one(c, LEASE_SQL); if (x) seen.push(x); await sleep(200); } })();
    poller.catch(() => {}); // a failed poll surfaces at `await poller` below, not as an unhandled rejection while the worker runs
    const tStart = Date.now();
    const r = await runWorker({}, ["--keyword-only", "--outside-window", "--max-minutes", "2"]);
    polling = false; await poller;
    const maxUntil = Math.max(...seen.map((x) => Number(x.until_ms)));
    const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
    check(`W10: lease seen ${seen.length} times, latest end ${Math.round((maxUntil - tStart) / 1000)} s after start (ceiling 420 s, not 1800)`, seen.length > 0 && maxUntil - tStart <= 425_000 && maxUntil - tStart >= 400_000, JSON.stringify(seen.slice(-2)));
    check("W10: always a run lease for Stage 2's rule (0 < left <= 2h05m)", seen.every((x) => Number(x.left_ms) > 0 && Number(x.left_ms) <= 7_500_000));
    check("W10: the log names the lease end", /lease ends by \d\d:\d\d UTC/.test(r.out), r.out.slice(0, 400));
    check("W10: exit 0, lease released", r.code === 0 && lock.n === 0, `${r.code} ${lock.n} ${r.out.slice(-300)}`);
    await c.end();
  }

  if (want("W11")) {
    console.log("W11. watchdog: a unit that outlives the deadline (statement timeout raised) ends the process and releases the lease");
    const c = await freshX();
    await c.query(`ALTER FUNCTION fn_sync_companies_new(timestamptz, timestamptz, uuid, integer, integer, timestamptz, timestamptz) RENAME TO fn_sync_companies_new_real;
      CREATE FUNCTION fn_sync_companies_new(p_floor timestamptz, p_below_at timestamptz, p_below_id uuid, p_batch integer, p_propagate_limit integer, p_hold_from timestamptz, p_hold_to timestamptz)
       RETURNS TABLE(batch_rows integer, next_at timestamptz, next_id uuid, companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
       LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(400); RETURN QUERY SELECT * FROM fn_sync_companies_new_real(p_floor, p_below_at, p_below_id, p_batch, p_propagate_limit, p_hold_from, p_hold_to); END $$`);
    const r = await runWorker({ CATEGORIZE_STATEMENT_TIMEOUT_S: "600", CATEGORIZE_WATCHDOG_S: "5" }, ["--keyword-only", "--outside-window", "--max-minutes", "2"]);
    await sleep(500);
    const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
    check(`W11: watchdog fired (exit ${r.code}) about 125 s after start (${Math.round(r.ms / 1000)} s)`, r.code === 1 && /watchdog/.test(r.out) && r.ms >= 120_000 && r.ms < 170_000, r.out.slice(-400));
    check("W11: lease released", lock.n === 0);
    await dbs.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND query LIKE '%fn_sync_companies_new%'", [CASE]);
    await c.end();
  }

  if (want("W12")) {
    console.log("W12. steady state counts UTC days: a cycle opened yesterday 23:59 UTC takes 2/7 today, not 1/7 again");
    const c = await freshX();
    const r0 = await runWorker();
    const st0 = await one(c, "SELECT sweep_cycle, sweep_fast_until FROM company_sync_state");
    const nb = Number((await one(c, "SELECT (pg_relation_size('leads') / 8192)::int n")).n);
    check("W12: setup — two fast passes done", r0.code === 0 && st0.sweep_cycle >= st0.sweep_fast_until, JSON.stringify(st0));
    await c.query(`UPDATE company_sync_state SET sweep_cycle_started_at = (((now() AT TIME ZONE 'UTC')::date - 1) + time '23:59') AT TIME ZONE 'UTC',
                                              sweep_next_block = $1, budget_day = NULL, budget_used = 0`, [Math.ceil(nb / 7)]);
    const r = await runWorker();
    const st = await one(c, "SELECT sweep_next_block::int AS b, sweep_cycle FROM company_sync_state");
    const m = /sweep: \d+ blocks .*; cursor (\d+)\/(\d+)/.exec(r.out); // the heap as the sweep read it (steps 1a-4 of the run grow it first)
    const nbRun = m ? Number(m[2]) : nb;
    const expected = Math.min(nbRun, Math.ceil((nbRun * 2) / 7));
    check(`W12: cursor ${st.b} = ceil(2/7 of ${nbRun}) = ${expected} (from ${Math.ceil(nb / 7)}; an elapsed-hours count would have stayed at 1/7)`, r.code === 0 && st.b === expected && st.b > Math.ceil(nbRun / 7), `${st.b} ${r.out.slice(-300)}`);
    await c.end();
  }

  if (want("W13")) {
    console.log("W13. a lead locked by another writer: the unit waits out lock_timeout, the run ends cleanly; a category committed meanwhile is kept");
    const c = await freshX();
    const target = await one(c, `SELECT l.id, lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) AS key
                                   FROM leads l WHERE l.category IS NULL AND l.company IS NOT NULL AND TRIM(l.company) <> '' AND l.created_at < now() - interval '2 days'
                                   ORDER BY l.email LIMIT 1`);
    await c.query(`INSERT INTO companies (name, city, state) SELECT TRIM(company), city, state FROM leads WHERE id = $1 ON CONFLICT (company_key) DO NOTHING`, [target.id]);
    await c.query(`UPDATE companies SET category = 'Legal', category_source = 'keyword', categorized_at = now() WHERE company_key = $1`, [target.key]);
    const blocker = await connect();
    await blocker.query("BEGIN"); await blocker.query("SELECT 1 FROM leads WHERE id = $1 FOR UPDATE", [target.id]);
    const r = await runWorker({ CATEGORIZE_SWEEP_BLOCKS: "4000", CATEGORIZE_MAX_LEAD_UPDATES: "1000000", CATEGORIZE_LOCK_TIMEOUT_S: "1", CATEGORIZE_LOCK_RETRY_S: "1" });
    const lock = await one(c, "SELECT count(*)::int n FROM worker_locks");
    check(`W13: exit ${r.code}, lease released, the lock wait is reported after 3 retries`, r.code === 0 && lock.n === 0 && /55P03, retry 3\/3/.test(r.out) && /sweep: 55P03 at block/.test(r.out), r.out.split("\n").filter((l) => /55P03|done|failed|fatal/.test(l)).join(" | "));
    await blocker.query("UPDATE leads SET category = 'Manual Cat', category_source = 'manual' WHERE id = $1", [target.id]);
    await blocker.query("COMMIT"); await blocker.end();
    const r2 = await runWorker({ CATEGORIZE_SWEEP_BLOCKS: "4000", CATEGORIZE_MAX_LEAD_UPDATES: "1000000" });
    const lead = await one(c, "SELECT category, category_source FROM leads WHERE id = $1", [target.id]);
    check("W13: the rerun keeps the category committed by the other writer", r2.code === 0 && lead.category === "Manual Cat" && lead.category_source === "manual", JSON.stringify(lead));
    await c.end();
  }
}

// ═══ The v2 cases ═══════════════════════════════════════════════════════════
async function freshV() {
  const c = await freshDb();
  await c.query(CATEGORIES);
  return c;
}
const stateJsonV = async (c) => JSON.stringify((await c.query("SELECT * FROM company_sync_state")).rows[0]);

async function suiteV() {
  if (want("WINDOW")) {
    console.log("WINDOW (Ops 6). The deadline and yield functions in-process, then the refusals as a child process");
    const W = await import(pathToFileURL(WORKER).href);
    const at = (h, m, s = 0) => Date.UTC(2026, 11, 29, h, m, s);
    const dl = (t, o = {}) => W.runDeadline(t, { window: "03:00-04:45", maxMinutes: 100, ...o });
    check("WINDOW: a 03:06 start runs until 04:45", dl(at(3, 6)) === at(4, 45));
    check("WINDOW: a 03:00 start is bounded by CATEGORIZE_MAX_MINUTES (04:40)", dl(at(3, 0)) === at(4, 40));
    check("WINDOW: 04:44:59 is inside, 04:45:00 and 02:59:59 and 12:00 are outside", dl(at(4, 44, 59)) === at(4, 45) && dl(at(4, 45)) === null && dl(at(2, 59, 59)) === null && dl(at(12, 0)) === null);
    check("WINDOW: --outside-window --max-minutes 15 at 12:00 runs until 12:15", W.runDeadline(at(12, 0), { window: "03:00-05:30", maxMinutes: 500, outsideMinutes: 15 }) === at(12, 15));
    const bad = [["03:00-05:30", 100], ["02:30-04:00", 60], ["03:00-04:45", 120], ["03:30-04:50", 81], ["04:45-03:00", 10], ["03:00-04:60", 10], ["3-4", 10]];
    const good = [["03:00-04:45", 100], ["03:00-04:50", 110], ["03:30-04:50", 80]];
    check(`WINDOW: refused: ${bad.map((b) => b.join("/")).join(", ")}`, bad.every(([w, m]) => W.windowConfigError(w, m) !== null), JSON.stringify(bad.map(([w, m]) => W.windowConfigError(w, m))));
    check(`WINDOW: accepted: ${good.map((b) => b.join("/")).join(", ")}`, good.every(([w, m]) => W.windowConfigError(w, m) === null), JSON.stringify(good.map(([w, m]) => W.windowConfigError(w, m))));
    const y = (m, s = 0) => W.inClockYield(new Date(Date.UTC(2026, 11, 29, 3, m, s)), [1, 9]);
    check("WINDOW: the clock yield '1-9' covers minutes 1-9 and 31-39 inclusive (hh:01:00-hh:09:59, hh:31:00-hh:39:59)",
      y(1) && y(9, 59) && y(31) && y(39, 59) && !y(0, 59) && !y(10) && !y(30, 59) && !y(40) && !W.inClockYield(new Date(), null));
    const c = await freshV();
    const before = await stateJsonV(c);
    const r1 = await runWorker({ CATEGORIZE_WINDOW_UTC: "03:00-05:30" }, ["--keyword-only"]);
    const r2 = await runWorker({ CATEGORIZE_WINDOW_UTC: "02:30-04:00" }, ["--keyword-only"]);
    const r3 = await runWorker({ CATEGORIZE_MAX_MINUTES: "120" }, ["--keyword-only"]);
    const r4 = await runWorker({}, ["--keyword-only", "--outside-window", "--max-minutes", "61"]);
    const r5 = await runWorker({}, ["--keyword-only", "--outside-window"]);
    check("WINDOW: CATEGORIZE_WINDOW_UTC 03:00-05:30 and 02:30-04:00 refused (exit 1)", r1.code === 1 && /refusing: CATEGORIZE_WINDOW_UTC=03:00-05:30: must lie within 03:00-04:50/.test(r1.out) && r2.code === 1 && /refusing/.test(r2.out), r1.out + r2.out);
    check("WINDOW: CATEGORIZE_MAX_MINUTES=120 refused (03:00 + 120 passes 04:50)", r3.code === 1 && /would pass 04:50/.test(r3.out), r3.out);
    check("WINDOW: --max-minutes 61 and --outside-window alone refused", r4.code === 1 && /1-60/.test(r4.out) && r5.code === 1 && /needs --max-minutes/.test(r5.out), r4.out + r5.out);
    await c.query(`INSERT INTO worker_locks VALUES ('categorize-worker', gen_random_uuid(), now() + interval '3 days')`);
    const r6 = await runWorker({ CATEGORIZE_WINDOW_UTC: "03:00-05:30" }, ["--keyword-only", "--outside-window", "--max-minutes", "1"]);
    check("WINDOW: with --outside-window the window settings are not used (not refused)", r6.code === 0 && /parked until/.test(r6.out), r6.out);
    if (!inNightWindow()) {
      const r7 = await runWorker({}, ["--keyword-only"]);
      check("WINDOW: the default window at this hour: exit 0, 'outside 03:00-04:45', nothing written", r7.code === 0 && /^categorize-worker: outside 03:00-04:45 UTC — nothing to do, no lease taken/.test(r7.out) && (await stateJsonV(c)) === before, r7.out);
    }
    await c.end();
  }

  if (want("LEADSOFF")) {
    console.log("LEADSOFF (D3). CATEGORIZE_MAX_LEAD_UPDATES defaults to 0: companies only; the first log line says so");
    const c = await freshV();
    const u0 = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const co0 = await one(c, "SELECT count(*)::int n FROM companies");
    const r = await runWorker();
    const st = await one(c, "SELECT budget_used, last_run, run_history->0->>'started_at' AS s FROM company_sync_state");
    const u1 = await one(c, "SELECT count(*)::int n FROM leads WHERE category IS NULL");
    const co1 = await one(c, "SELECT count(*)::int n FROM companies");
    const wrote = await one(c, "SELECT count(*)::int n FROM leads WHERE categorized_at >= $1::timestamptz", [st.s]);
    check("LEADSOFF: the first log line says 'lead writes off (companies only)'", /^categorize-worker: lead writes off \(companies only\);/.test(r.out), r.out.split("\n")[0]);
    check(`LEADSOFF: no lead written (uncategorized ${u0.n} -> ${u1.n}, ${wrote.n} stamped by the run), companies inserted (${co0.n} -> ${co1.n})`, r.code === 0 && u1.n === u0.n && wrote.n === 0 && co1.n > co0.n && st.budget_used === 0 && st.last_run?.lead_write_cap === 0, r.out.slice(-300));
    const r2 = await runWorker({ CATEGORIZE_MAX_LEAD_UPDATES: "50000" });
    check("LEADSOFF: with the cap set, the first log line says 'lead writes today 0/50000'", /^categorize-worker: lead writes today 0\/50000;/.test(r2.out), r2.out.split("\n")[0]);
    await c.end();
  }

  if (want("PARK")) {
    console.log("PARK (D1). A park (new owner, self-expiring): exit 0, one line, no write of any kind, the park row untouched");
    const c = await freshV();
    for (const t of ["leads", "companies", "worker_locks", "company_sync_state", "lead_categories", "cron_runs"]) await c.query(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
    await c.query(`INSERT INTO worker_locks VALUES ('categorize-worker', gen_random_uuid(), now() + interval '8 days 16 hours')`);
    const rowSql = "SELECT owner::text, locked_until::text, xmin::text, ctid::text FROM worker_locks WHERE key = 'categorize-worker'";
    const park0 = await one(c, rowSql), st0 = await stateJsonV(c), x0 = await nextXid(c);
    const r = await runWorker(ON);
    const park1 = await one(c, rowSql), st1 = await stateJsonV(c), x1 = await nextXid(c);
    const lines = r.out.trim().split("\n");
    check("PARK: exit 0 and exactly one line: 'parked until <time> (lease held by another owner): exiting'", r.code === 0 && lines.length === 1 && /^categorize-worker: parked until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \(lease held by another owner\): exiting/.test(lines[0]), r.out);
    check("PARK: the park row is untouched (owner, locked_until, xmin, ctid)", JSON.stringify(park0) === JSON.stringify(park1), JSON.stringify({ park0, park1 }));
    check("PARK: company_sync_state untouched (clay_hold_from/to, run_history, updated_at)", st0 === st1);
    check(`PARK: no transaction id was assigned: no write at all (next xid ${x0} -> ${x1})`, x0 === x1);
    await c.query("UPDATE worker_locks SET locked_until = now() + interval '1 hour' WHERE key = 'categorize-worker'");
    const p2 = await one(c, rowSql), x2 = await nextXid(c);
    const r2 = await runWorker(ON);
    check("PARK: a park in its last 2h05m: exit 0, says so, untouched", r2.code === 0 && /lease held by another owner until .* \(another run, or a park in its last 2h05m\)/.test(r2.out) && JSON.stringify(await one(c, rowSql)) === JSON.stringify(p2) && (await nextXid(c)) === x2 && (await stateJsonV(c)) === st0, r2.out);
    await c.end();
  }

  if (want("MIDRUN")) {
    console.log("MIDRUN (C4/O3). A park written while a run is sweeping (2 s units): at most the unit in flight commits after it");
    const c = await freshV();
    await slowRange(c, 2);
    let exited = false, parkedAt = null, parkOwner = null, movesAfter = 0, prev = null;
    const runP = runWorker({ ...ON, CATEGORIZE_SWEEP_BLOCKS: "125" }).then((r) => { exited = true; return r; });
    while (!exited) {
      const s = await one(c, "SELECT sweep_cycle || ':' || sweep_next_block AS k, sweep_next_block::int AS b FROM company_sync_state");
      if (parkedAt && prev !== null && s.k !== prev) movesAfter++;
      prev = s.k;
      if (!parkedAt && s.b > 0) {
        parkOwner = (await one(c, `INSERT INTO worker_locks (key, owner, locked_until) VALUES ('categorize-worker', gen_random_uuid(), now() + interval '30 days')
                                   ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until RETURNING owner::text`)).owner;
        parkedAt = Date.now();
        prev = s.k;
      }
      await sleep(100);
    }
    const r = await runP;
    const lock = await one(c, "SELECT owner::text, locked_until > now() + interval '29 days' AS kept FROM worker_locks WHERE key = 'categorize-worker'");
    check(`MIDRUN: the cursor moved ${movesAfter} time(s) after the park (at most the unit in flight)`, parkedAt !== null && movesAfter <= 1, movesAfter);
    check(`MIDRUN: the run stopped on the lost lease within one unit (exit ${r.code}, ${Math.round((Date.now() - parkedAt) / 1000)} s after the park)`, r.code === 0 && /stop: the lease was lost/.test(r.out) && Date.now() - parkedAt < 15_000, r.out.slice(-300));
    check("MIDRUN: the park row is kept (its owner, its end)", lock?.owner === parkOwner && lock?.kept === true, JSON.stringify(lock));
    await c.end();
  }

  if (want("HOLD")) {
    console.log("HOLD (D2). 'clay' stamped in [clay_hold_from, clay_hold_to) is held; clay_hold_to is set once, by the first run that takes the lease");
    const c = await freshV();
    await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES ('Held Load Co', 'Austin', 'TX', 'Legal', 'clay', '2026-12-20 10:00+00'), ('Acme Roofing', 'Austin', 'TX', NULL, NULL, NULL)`);
    await c.query(`INSERT INTO leads (email, company, city, state, created_at, category, category_source, categorized_at, category_confidence) VALUES
      ('hx1@x.example', 'Held Load Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('hx2@x.example', 'Held Load Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('hl0@x.example', 'Held Lead Co', 'Dallas', 'TX', now() - interval '60 days', 'Dental', 'clay', '2026-12-18 10:00+00', 1),
      ('hl1@x.example', 'Held Lead Co', 'Dallas', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('hy0@x.example', 'Acme Roofing', 'Austin', 'TX', now() - interval '60 days', 'Dental', 'clay', '2026-12-19 10:00+00', 1),
      ('hy1@x.example', 'Acme Roofing', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('nl0@x.example', 'Old Clay Co', 'Houston', 'TX', now() - interval '60 days', 'Retail', 'clay', '2026-09-01 10:00+00', 1),
      ('nl1@x.example', 'Old Clay Co', 'Houston', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL)`);
    const leadCat = async (email) => one(c, "SELECT category, category_source, category_confidence::float8 AS conf FROM leads WHERE email = $1", [email]);
    const coCat = async (name) => one(c, "SELECT category, category_source FROM companies WHERE name = $1", [name]);
    const setupAt = (await one(c, "SELECT clock_timestamp()::text AS t")).t; // after the setup's own rows
    const hold = async () => one(c, `SELECT clay_hold_from = '2026-12-14 00:00+00'::timestamptz AS from_default, clay_hold_from IS NULL AS from_null,
         clay_hold_to::text AS t, first_run_at::text AS fr, jsonb_array_length(run_history) AS n, run_history,
         clay_hold_to = first_run_at AND clay_hold_to = (run_history->0->>'started_at')::timestamptz AS to_is_first_start,
         (SELECT min(created_at) FROM companies WHERE created_at > $1::timestamptz) > clay_hold_to AS to_before_writes,
         (SELECT min(categorized_at) FROM leads WHERE categorized_at > $1::timestamptz) > clay_hold_to AS to_before_lead_writes,
         extract(epoch FROM clay_hold_to) * 1000 AS to_ms FROM company_sync_state`, [setupAt]);
    const h0 = await hold(), s0 = await stateJsonV(c);
    check("HOLD: the defaults: clay_hold_from 2026-12-14 00:00 UTC, clay_hold_to NULL", h0.from_default === true && h0.t === null && h0.n === 0, JSON.stringify(h0));
    if (!inNightWindow()) {
      const r = await runWorker(ON, ["--keyword-only"]);
      check("HOLD: an exit 'outside 03:00-04:45' leaves the state untouched (clay_hold_from/to)", r.code === 0 && /outside 03:00-04:45/.test(r.out) && (await stateJsonV(c)) === s0, r.out);
    }
    await c.query(`INSERT INTO worker_locks VALUES ('categorize-worker', gen_random_uuid(), now() + interval '8 days')`);
    const rp = await runWorker(ON);
    check("HOLD: a parked exit leaves the state untouched", rp.code === 0 && /parked until/.test(rp.out) && (await stateJsonV(c)) === s0, rp.out);
    await c.query("DELETE FROM worker_locks");
    const rd = await runWorker(ON, ["--dry-run", ...OW]);
    check("HOLD: a dry run leaves the state untouched (no clay_hold_to)", rd.code === 0 && /DRY RUN/.test(rd.out) && (await stateJsonV(c)) === s0, rd.out.slice(-300));
    const t1 = Date.now();
    const r1 = await runWorker(ON);
    const h1 = await hold();
    check("HOLD: the first real run sets clay_hold_to = its lease-acquire time = first_run_at = run_history[0].started_at", r1.code === 0 && h1.t !== null && h1.to_is_first_start === true && h1.n === 1 && Number(h1.to_ms) >= t1 - 1000, JSON.stringify(h1));
    check("HOLD: ... which is before the run's first company and lead writes (so its own seeds are never held)", h1.to_before_writes === true && h1.to_before_lead_writes === true, JSON.stringify(h1));
    check("HOLD: a held company (the Companies load's 'clay', 12-20) is not propagated", (await leadCat("hx1@x.example")).category === null && (await leadCat("hx2@x.example")).category === null);
    const hlCo = await coCat("Held Lead Co");
    check("HOLD: a held lead seeds nothing: its company is inserted uncategorized, its sibling stays uncategorized", hlCo && hlCo.category === null && (await leadCat("hl1@x.example")).category === null, JSON.stringify(hlCo));
    check("HOLD: a company whose only categorized lead is held is not keyword-named (seedable): K1 under the hold", (await coCat("Acme Roofing")).category === null && (await leadCat("hy1@x.example")).category === null && /seedable=[1-9]/.test(r1.out), JSON.stringify(await coCat("Acme Roofing")));
    const nl = await leadCat("nl1@x.example");
    check("HOLD: a 'clay' category from before clay_hold_from seeds and propagates as usual", (await coCat("Old Clay Co")).category === "Retail" && nl.category === "Retail" && nl.category_source === "clay" && Math.abs(nl.conf - 0.9) < 1e-6, JSON.stringify(nl));
    const r2 = await runWorker(ON);
    const h2 = await hold();
    check("HOLD: a second run does not move clay_hold_to or first_run_at; both runs are in run_history with their ends", r2.code === 0 && h2.t === h1.t && h2.fr === h1.fr && h2.n === 2 && h2.run_history.every((e) => e.ended_at && Date.parse(e.ended_at) >= Date.parse(e.started_at)), JSON.stringify(h2));
    await c.query("UPDATE company_sync_state SET clay_hold_from = NULL, updated_at = now() WHERE id = 1");
    const fp = await runWorker({}, ["--full-pass-next"]);
    const r3 = await runWorker(ON);
    const hx = await leadCat("hx1@x.example"), hl = await leadCat("hl1@x.example"), hy = await leadCat("hy1@x.example");
    check("HOLD: sign-off (clay_hold_from = NULL) + --full-pass-next: the held company propagates", fp.code === 0 && r3.code === 0 && hx.category === "Legal" && hx.category_source === "clay", JSON.stringify(hx) + fp.out);
    check("HOLD: ... the held leads seed their companies, which propagate", (await coCat("Held Lead Co")).category === "Dental" && hl.category === "Dental" && (await coCat("Acme Roofing")).category === "Dental" && hy.category === "Dental" && hy.category_source === "clay", JSON.stringify({ hl, hy }));
    check("HOLD: clay_hold_to still the first run's", (await hold()).t === h1.t);
    await c.end();
  }

  if (want("K1")) {
    console.log("K1 (C1). Steady state (keyword tier before the sweep's share): a seedable company is left to the seed, which equals the live function");
    const c = await freshV();
    await c.query(`INSERT INTO companies (name, city, state) VALUES ('Acme Roofing', 'Austin', 'TX'), ('Zeta Roofing', 'Austin', 'TX')`);
    await c.query(`INSERT INTO leads (email, company, city, state, created_at, category, category_source, categorized_at, category_confidence) VALUES
      ('a@x.example', 'Acme Roofing', 'Austin', 'TX', now() - interval '60 days', 'Dental', 'clay', now() - interval '60 days', 1),
      ('b@x.example', 'Acme Roofing', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('z@x.example', 'Zeta Roofing', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL)`);
    const pick = `SELECT (SELECT category || '/' || category_source FROM companies WHERE name = 'Acme Roofing') AS co,
                         (SELECT category || '/' || category_source FROM leads WHERE email = 'b@x.example') AS lead_b,
                         (SELECT category || '/' || category_source FROM companies WHERE name = 'Zeta Roofing') AS zeta,
                         (SELECT category || '/' || category_source || '/' || round(category_confidence::numeric, 2) FROM leads WHERE email = 'z@x.example') AS lead_z`;
    await c.query("BEGIN"); await c.query("SELECT * FROM fn_sync_companies(NULL)"); const live = await one(c, pick); await c.query("ROLLBACK");
    // Steady state with today's share already swept (the cursor past it), so that this run's keyword tier meets the
    // company before any seed can (new rows may sit in any block: the base was vacuumed).
    await c.query(`UPDATE company_sync_state SET sweep_cycle = 2, sweep_fast_until = 2, sweep_cycle_started_at = now(), sweep_last_pass_left = 0,
                          sweep_next_block = (pg_relation_size('leads') / 8192) - 1`);
    const r = await runWorker({ ...ON, CATEGORIZE_SWEEP_DAYS: "1000" });
    const after = await one(c, pick);
    check("K1: the order is 1a, 2-4, then 1b (steady state)", /order: 1a, 2-4, then 1b/.test(r.out), r.out.slice(0, 400));
    check(`K1: the keyword tier skipped the seedable company (it would have named it Roofing/keyword); company ${after.co}, lead b ${after.lead_b}`, r.code === 0 && after.co === null && after.lead_b === null && /seedable=[1-9]/.test(r.out), JSON.stringify(after));
    check(`K1: a company no lead can seed still gets the keyword tier (${after.zeta}) and step 4 (${after.lead_z})`, after.zeta === "Roofing/keyword" && after.lead_z === "Roofing/keyword/0.90", JSON.stringify(after));
    await runWorker({}, ["--full-pass-next"]);
    await runWorker(ON);
    const done = await one(c, pick);
    check(`K1: after the seed the result equals the live function (live ${live.co} / ${live.lead_b}; worker ${done.co} / ${done.lead_b})`, done.co === live.co && done.lead_b === live.lead_b && live.co === "Dental/clay", JSON.stringify({ live, done }));
    await c.end();
  }

  // O1: 50 company-less leads, one of them row-locked by another session.
  const o1Setup = async () => {
    const c = await freshV();
    await c.query(`INSERT INTO leads (email, company, city, state, question, created_at)
                   SELECT 'o'||g||'@x.example', NULL, 'Austin', 'TX', 'we do roofing and repairs', now() - interval '60 days' FROM generate_series(1, 50) g`);
    const blk = (await one(c, "SELECT (ctid::text::point)[0]::int AS b FROM leads WHERE email = 'o7@x.example'")).b;
    const locker = await connect();
    await locker.query("BEGIN"); await locker.query("SELECT 1 FROM leads WHERE email = 'o7@x.example' FOR UPDATE");
    return { c, blk, locker };
  };
  const orphansDone = (c) => one(c, "SELECT count(*) FILTER (WHERE category = 'Roofing' AND category_source = 'keyword')::int AS n FROM leads WHERE email LIKE 'o%@x.example'");
  if (want("O1")) {
    console.log("O1 (C5/O2). A company-less lead row-locked by another session during the sweep");
    {
      const { c, locker } = await o1Setup();
      let released = false;
      const r = await runWorker({ ...ON, CATEGORIZE_LOCK_TIMEOUT_S: "1", CATEGORIZE_LOCK_RETRY_S: "3" }, OW, {
        onLine: (l) => { if (!released && /retry 1\/3/.test(l)) { released = true; locker.query("ROLLBACK").catch(() => {}).then(() => locker.end()).catch(() => {}); } },
      });
      const n = await orphansDone(c), st = await one(c, "SELECT sweep_cycle, last_run->>'stop' AS stop FROM company_sync_state");
      check(`O1a: the lock is released during the first retry's pause: exit ${r.code}, all 50 classified (${n.n}), the passes complete`, r.code === 0 && released && n.n === 50 && st.sweep_cycle === 2 && !/the sweep continues next run/.test(r.out), r.out.split("\n").filter((l) => /retry|note|stop:/.test(l)).join(" | "));
      await c.end();
    }
    {
      const { c, blk, locker } = await o1Setup();
      const r = await runWorker({ ...ON, CATEGORIZE_LOCK_TIMEOUT_S: "1", CATEGORIZE_LOCK_RETRY_S: "1" });
      await locker.query("ROLLBACK"); await locker.end();
      const n = await orphansDone(c);
      const st = await one(c, "SELECT sweep_next_block::int AS b, sweep_cycle, last_run->>'stop' AS stop, (SELECT count(*)::int FROM worker_locks) AS locks FROM company_sync_state");
      const m = /sweep: 55P03 at block (\d+), the sweep continues next run/.exec(r.out);
      check(`O1b: the lock held all run: exit ${r.code} (was exit 1), lease released, last_run '${st.stop}'`, r.code === 0 && st.locks === 0 && st.stop === "work done", r.out.slice(-500));
      check(`O1b: 3 retries, then the sweep stops at block ${m?.[1]}, with the cursor there (${st.b}) and not past the locked lead's block ${blk}`, (r.out.match(/sweep at block \d+: 55P03, retry/g) ?? []).length === 3 && m && Number(m[1]) === st.b && st.b <= blk && st.sweep_cycle === 0, r.out.split("\n").filter((l) => /55P03/.test(l)).join(" | "));
      const split = await one(c, `SELECT count(*) FILTER (WHERE (ctid::text::point)[0] >= $1 AND category IS NOT NULL)::int AS past_cursor,
                                         count(*) FILTER (WHERE (ctid::text::point)[0] < $1 AND category IS NULL)::int AS before_cursor_open
                                    FROM leads WHERE email LIKE 'o%@x.example'`, [st.b]);
      check(`O1b: none of the company-less leads at or past the cursor is written (${split.past_cursor}); every one before it is (${split.before_cursor_open} open; ${n.n} of 50 classified)`, split.past_cursor === 0 && split.before_cursor_open === 0, JSON.stringify(split));
      const r2 = await runWorker(ON);
      check("O1b: the next run classifies them", r2.code === 0 && (await orphansDone(c)).n === 50, r2.out.slice(-300));
      await c.end();
    }
  }

  if (want("RETRY")) {
    console.log("RETRY (O1). A row-lock wait on a propagation target: pause, retry the same range, then success");
    const c = await freshV();
    await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES ('Retry Co', 'Austin', 'TX', 'Legal', 'keyword', now() - interval '90 days')`);
    await c.query(`INSERT INTO leads (email, company, city, state, created_at) VALUES ('r1@x.example', 'Retry Co', 'Austin', 'TX', now() - interval '60 days')`);
    const locker = await connect();
    await locker.query("BEGIN"); await locker.query("SELECT 1 FROM leads WHERE email = 'r1@x.example' FOR UPDATE");
    let released = false, retryLine = null;
    const r = await runWorker({ ...ON, CATEGORIZE_LOCK_TIMEOUT_S: "1", CATEGORIZE_LOCK_RETRY_S: "3" }, OW, {
      onLine: (l) => { if (!released && /sweep at block \d+: 55P03, retry 1\/3 in 3 s/.test(l)) { released = true; retryLine = l; locker.query("ROLLBACK").catch(() => {}).then(() => locker.end()).catch(() => {}); } },
    });
    const lead = await one(c, "SELECT category, category_source FROM leads WHERE email = 'r1@x.example'");
    const st = await one(c, "SELECT sweep_cycle, sweep_last_pass_left::int AS left FROM company_sync_state");
    check(`RETRY: '${retryLine?.trim()}', then the same range succeeded: the lead is propagated, the passes complete with 0 left`, r.code === 0 && released && lead.category === "Legal" && st.sweep_cycle === 2 && st.left === 0 && !/continues next run/.test(r.out), JSON.stringify({ lead, st }) + r.out.slice(-300));
    await c.end();
  }

  if (want("PASSLEFT")) {
    console.log("PASSLEFT (C6/O10). Per-pass left total, the bump, and 'done'");
    {
      const c = await freshV();
      const r = await runWorker();
      const st = await one(c, "SELECT sweep_cycle, sweep_fast_until, sweep_last_pass_left::int AS last_left, last_run->'catch_up' AS cu FROM company_sync_state");
      check(`PASSLEFT: lead writes off: two passes, ${st.last_left} left on the last, no bump (fast until ${st.sweep_fast_until}), not done`, r.code === 0 && st.sweep_cycle === 2 && st.sweep_fast_until === 2 && st.last_left > 0 && st.cu?.done === false && /catch-up: not done: 2 pass\(es\)/.test(r.out), JSON.stringify(st));
      await c.end();
    }
    {
      const c = await freshV();
      const r1 = await runWorker({ CATEGORIZE_MAX_LEAD_UPDATES: "500" });
      const s1 = await one(c, "SELECT sweep_cycle, sweep_fast_until, sweep_last_pass_left::int AS last_left, sweep_pass_left::int AS so_far, last_run->'catch_up' AS cu FROM company_sync_state");
      check(`PASSLEFT: a 500 cap: pass 2 ends with ${s1.last_left} left -> fast until pass 3; done false in last_run and the log`, r1.code === 0 && s1.sweep_cycle === 2 && s1.sweep_fast_until === 3 && s1.last_left > 0 && s1.cu?.done === false && /pass 2 over leads complete, \d+ lead write\(s\) left: pass 3 runs at full speed too/.test(r1.out), JSON.stringify(s1));
      await c.query("UPDATE company_sync_state SET budget_day = budget_day - 1"); // the next UTC day
      const r2 = await runWorker(ON);
      const s2 = await one(c, "SELECT sweep_cycle, sweep_fast_until, sweep_last_pass_left::int AS last_left, last_run->'catch_up' AS cu FROM company_sync_state");
      const pending = await one(c, `SELECT count(*)::int AS n FROM leads l JOIN companies c ON c.company_key = ${KEY("l")} WHERE l.category IS NULL AND c.category IS NOT NULL`);
      check(`PASSLEFT: next day, full cap: pass 3 ends with 0 left -> done (cycle ${s2.sweep_cycle}, fast until ${s2.sweep_fast_until}), nothing left to propagate (${pending.n})`, r2.code === 0 && s2.sweep_cycle === 3 && s2.sweep_fast_until === 3 && s2.last_left === 0 && s2.cu?.done === true && pending.n === 0 && /catch-up: done: 3 pass\(es\)/.test(r2.out), JSON.stringify(s2) + r2.out.slice(-300));
      await c.end();
    }
  }

  if (want("FULLPASS")) {
    console.log("FULLPASS (C7). --full-pass-next: from block 0 at full speed; refused while a run holds the lease");
    const c = await freshV();
    await runWorker();
    await c.query("UPDATE company_sync_state SET sweep_next_block = 500, sweep_cycle_started_at = now() - interval '2 days', sweep_pass_left = 7");
    const s0 = await stateJsonV(c);
    await c.query(`INSERT INTO worker_locks VALUES ('categorize-worker', gen_random_uuid(), now() + interval '20 minutes')`);
    const ra = await runWorker({}, ["--full-pass-next"]);
    check("FULLPASS: refused while a run lease is held (exit 1, state unchanged)", ra.code === 1 && /a run holds the lease/.test(ra.out) && (await stateJsonV(c)) === s0, ra.out);
    await c.query("UPDATE worker_locks SET locked_until = now() + interval '30 days'");
    const rb = await runWorker({}, ["--full-pass-next"]);
    const s1 = await one(c, "SELECT sweep_cycle, sweep_fast_until, sweep_next_block::int AS b, sweep_cycle_started_at, sweep_pass_left::int AS pl FROM company_sync_state");
    check("FULLPASS: while parked it applies: cursor 0, cycle start NULL, fast until cycle + 1, pass total 0", rb.code === 0 && s1.b === 0 && s1.sweep_cycle_started_at === null && s1.sweep_fast_until === s1.sweep_cycle + 1 && s1.pl === 0, JSON.stringify(s1) + rb.out);
    await c.query("DELETE FROM worker_locks");
    const r = await runWorker();
    const s2 = await one(c, "SELECT sweep_cycle, sweep_next_block::int AS b, sweep_cycle_started_at FROM company_sync_state");
    const m = /sweep: (\d+) blocks .* cursor (\d+)\/(\d+)/.exec(r.out);
    check(`FULLPASS: the next run sweeps the whole heap from block 0 (${m?.[1]} of ${m?.[3]} blocks) and closes pass ${s2.sweep_cycle}`, r.code === 0 && s2.sweep_cycle === s1.sweep_cycle + 1 && s2.b === 0 && s2.sweep_cycle_started_at === null && m && Number(m[1]) >= Number(m[3]) - 1, JSON.stringify(s2) + r.out.slice(-300));
    await c.end();
  }

  if (want("PROPCAP")) {
    console.log("PROPCAP (O4). Two sweep timeouts halve the per-statement cap 400 -> 100; it doubles back after 10 clean units each time");
    const c = await freshV();
    await c.query(`CREATE SEQUENCE t_slow; ALTER FUNCTION fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz) RENAME TO fn_sync_companies_range_real;
      CREATE FUNCTION fn_sync_companies_range(p_from_block integer, p_to_block integer, p_propagate_limit integer, p_hold_from timestamptz, p_hold_to timestamptz)
       RETURNS TABLE(leads_read integer, companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
       LANGUAGE plpgsql AS $$ BEGIN IF nextval('t_slow') <= 2 THEN PERFORM pg_sleep(6); END IF;
         RETURN QUERY SELECT * FROM fn_sync_companies_range_real(p_from_block, p_to_block, p_propagate_limit, p_hold_from, p_hold_to); END $$`);
    const r = await runWorker({ CATEGORIZE_MAX_LEAD_UPDATES: "4000", CATEGORIZE_PROPAGATE_BATCH: "400", CATEGORIZE_STATEMENT_TIMEOUT_S: "5", CATEGORIZE_SWEEP_BLOCKS: "1000" });
    const lines = r.out.split("\n").filter((l) => /timed out|clean units/.test(l)).map((l) => l.trim());
    check(`PROPCAP: ${lines.join(" | ")}`, r.code === 0 && (r.out.match(/a unit timed out/g) ?? []).length === 2 && /10 clean units, 200 lead rows a statement again/.test(r.out) && /10 clean units, 400 lead rows a statement again/.test(r.out) && !/800 lead rows/.test(r.out), r.out.slice(-500));
    await c.end();
  }

  if (want("YIELD")) {
    console.log("YIELD (O11). The state-based yield: cron_runs.finished_at, never finished_run_started_at");
    const c = await freshV();
    await c.query(`INSERT INTO cron_runs (name, started_at, finished_at, finished_run_started_at) VALUES ('location_backfill', now(), now() - interval '1 hour', now() - interval '1 hour')`);
    let finishedAt = null;
    const runP = runWorker(ON, OW, { onLine: (l) => { if (!finishedAt && /yielding while the location backfill is running/.test(l)) finishedAt = "pending"; } });
    for (let i = 0; i < 100 && finishedAt !== "pending"; i++) await sleep(100);
    await sleep(6000);
    finishedAt = (await one(c, "UPDATE cron_runs SET finished_at = now(), finished_run_started_at = date_trunc('milliseconds', started_at) WHERE name = 'location_backfill' RETURNING finished_at::text AS t")).t;
    const r = await runP;
    const fw = await one(c, `SELECT min(co.created_at)::text AS t, min(co.created_at) >= $1::timestamptz AS after_finish
                                FROM company_sync_state s, companies co WHERE co.created_at >= (s.run_history->0->>'started_at')::timestamptz`, [finishedAt]);
    check(`YIELD: the run waited while location_backfill ran; its first write (${fw.t}) came after the finish (${finishedAt})`, r.code === 0 && /yielding while the location backfill is running \(cron_runs\)/.test(r.out) && fw.after_finish === true, r.out.slice(0, 600));
    // Finished, with finished_run_started_at in milliseconds (< started_at in microseconds): not running.
    await c.query(`UPDATE cron_runs SET started_at = now() - interval '2 minutes' - interval '123 microseconds', finished_at = now() - interval '1 minute' WHERE name = 'location_backfill'`);
    await c.query(`UPDATE cron_runs SET finished_run_started_at = date_trunc('milliseconds', started_at) WHERE name = 'location_backfill'`);
    const frs = await one(c, "SELECT started_at > finished_run_started_at AS misread FROM cron_runs WHERE name = 'location_backfill'");
    const r2 = await runWorker(ON);
    check(`YIELD: a finished run whose finished_run_started_at reads earlier than started_at (${frs.misread}) is not running: no yield`, frs.misread === true && r2.code === 0 && !/yielding/.test(r2.out), r2.out.slice(0, 400));
    await c.query(`UPDATE cron_runs SET started_at = now() - interval '20 minutes', finished_at = NULL WHERE name = 'location_backfill'`);
    const r3 = await runWorker(ON);
    check("YIELD: a run that started over 15 minutes ago and never finished is not waited for", r3.code === 0 && !/yielding/.test(r3.out), r3.out.slice(0, 400));
    await c.end();
  }

  if (want("IDLE")) {
    console.log("IDLE (O7). Every worker transaction carries idle_in_transaction_session_timeout = 30s; the server ends an idle one");
    const c = await freshV();
    await c.query(`CREATE TABLE probe (at timestamptz DEFAULT clock_timestamp(), idle text, lock text, stmt text);
      ALTER FUNCTION fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz) RENAME TO fn_sync_companies_range_real;
      CREATE FUNCTION fn_sync_companies_range(p_from_block integer, p_to_block integer, p_propagate_limit integer, p_hold_from timestamptz, p_hold_to timestamptz)
       RETURNS TABLE(leads_read integer, companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
       LANGUAGE plpgsql AS $$ BEGIN INSERT INTO probe (idle, lock, stmt) VALUES (current_setting('idle_in_transaction_session_timeout'), current_setting('lock_timeout'), current_setting('statement_timeout'));
         RETURN QUERY SELECT * FROM fn_sync_companies_range_real(p_from_block, p_to_block, p_propagate_limit, p_hold_from, p_hold_to); END $$`);
    const r = await runWorker();
    const p = await one(c, "SELECT count(*)::int AS n, array_agg(DISTINCT idle) AS idle, array_agg(DISTINCT lock) AS lock, array_agg(DISTINCT stmt) AS stmt FROM probe");
    check(`IDLE: every sweep unit ran with idle ${p.idle}, lock ${p.lock}, statement ${p.stmt} (${p.n} units)`, r.code === 0 && p.n > 0 && p.idle.join() === "30s" && p.lock.join() === "10s" && p.stmt.join() === "90s", JSON.stringify(p));
    // Why the server ended the session: its FATAL 25P03 (idle-in-transaction timeout), as this client receives it (the
    // local stack's server log is not readable from here).
    let ended = null;
    const s = new pg.Client({ connectionString: caseUrl });
    s.on("error", (e) => { ended ??= e; });
    await s.connect();
    const pid = (await s.query("SELECT pg_backend_pid() AS p")).rows[0].p;
    await s.query("BEGIN"); await s.query("SET LOCAL idle_in_transaction_session_timeout = '1s'"); await s.query("SELECT 1");
    await sleep(2500);
    let err = null;
    try { await s.query("SELECT 1"); } catch (e) { err = e; }
    const alive = await one(c, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1", [pid]);
    check(`IDLE: SET LOCAL works: the server ended the idle transaction's session (backend ${pid} gone; the server's FATAL ${ended?.code}: ${ended?.message})`,
      err !== null && alive.n === 0 && ended?.code === "25P03" && /idle-in-transaction timeout/.test(ended?.message ?? ""), `${err} alive=${alive.n} server error ${ended?.code} ${ended?.message}`);
    await s.end().catch(() => {});
    await c.end();
  }

  if (want("AV")) {
    console.log("AV (D4). The worker warns when its companies limit is not above the table's autovacuum trigger");
    const c = await freshV();
    const rel = await one(c, "SELECT reloptions, greatest(reltuples, 0)::float8 AS rt FROM pg_class WHERE oid = 'companies'::regclass");
    const trig = Math.round(10000 + 0.02 * rel.rt);
    const r = await runWorker({}, ["--dry-run", ...OW]);
    check(`AV: with 172's settings (${rel.reloptions.join(", ")}) the trigger is ${trig}: no warning at the default 1.2M`, r.code === 0 && new RegExp(`autovacuum at ${trig}\\)`).test(r.out) && !/WARNING/.test(r.out), r.out.slice(0, 500));
    const r2 = await runWorker({ CATEGORIZE_MAX_DEAD_COMPANIES: String(trig) }, ["--dry-run", ...OW]);
    check("AV: a limit at the trigger: a loud warning", /WARNING: companies autovacuum starts at \d+ dead rows, not below this worker's limit/.test(r2.out), r2.out.slice(0, 600));
    await c.end();
  }

  if (want("BACKOUT")) {
    console.log("BACKOUT. The data back-out resets exactly what the worker wrote in its recorded run windows");
    const c = await freshV();
    // Rows the back-out must not touch: an older run's propagation (09-07 era), the Companies load's 'clay' company.
    await c.query(`INSERT INTO leads (email, company, city, state, created_at, category, category_source, category_confidence, categorized_at)
                   VALUES ('old@x.example', 'Old Worker Co', 'Austin', 'TX', now() - interval '90 days', 'Legal', 'keyword', 0.9, now() - interval '30 days')`);
    await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES ('Load Co', 'Austin', 'TX', 'Legal', 'clay', now() - interval '2 days')`);
    const LCOLS = "category, subcategory, additional_category, category_source, category_confidence::float8 AS conf, categorized_at::text AS at";
    const CCOLS = "category, subcategory, additional_category, category_source, categorized_at::text AS at";
    const snapL = async () => new Map((await c.query(`SELECT id::text AS id, ${LCOLS} FROM leads`)).rows.map((r) => [r.id, r]));
    const snapC = async () => new Map((await c.query(`SELECT id::text AS id, ${CCOLS} FROM companies`)).rows.map((r) => [r.id, r]));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const mapEq = (a, b) => a.size === b.size && [...a].every(([k, v]) => same(v, b.get(k)));
    const L0 = await snapL(), C0 = await snapC();
    const r1 = await runWorker(ON);
    const r2 = await runWorker(ON); // two runs: two windows
    const L1 = await snapL(), C1 = await snapC();
    const wroteL = [...L1.keys()].filter((id) => !same(L0.get(id), L1.get(id)));
    const wroteC = [...C1.keys()].filter((id) => !C0.has(id) ? C1.get(id).category !== null : !same(C0.get(id), C1.get(id)));
    const hist = await one(c, "SELECT run_history FROM company_sync_state");
    const mid = new Date((Date.parse(hist.run_history[0].started_at) + Date.parse(hist.run_history[0].ended_at)) / 2).toISOString();
    // In a window, but not the worker's kind of write: confidence 1 (Stage 2's), 'manual' on a lead and on a company.
    await c.query(`INSERT INTO leads (email, company, city, state, created_at, category, category_source, category_confidence, categorized_at) VALUES
                     ('s2@x.example', 'Stage Co', 'Austin', 'TX', now() - interval '90 days', 'Retail', 'clay', 1, $1),
                     ('man@x.example', 'Manual Co', 'Austin', 'TX', now() - interval '90 days', 'Manual Cat', 'manual', 0.9, $1)`, [mid]);
    await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES ('Manual Co2', 'Austin', 'TX', 'Legal', 'manual', $1)`, [mid]);
    const L2 = await snapL(), C2 = await snapC();
    // psql, as the file is meant to be run (its \if / \gexec), on the case database only.
    const u = new URL(caseUrl);
    const ps = (apply) => spawnSync(PSQL, ["-h", u.hostname, "-p", u.port || "5432", "-U", decodeURIComponent(u.username), "-d", CASE, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-v", `apply=${apply}`, "-f", BACKOUT],
      { encoding: "utf8", env: { PATH: process.env.PATH, PGPASSWORD: decodeURIComponent(u.password), PGCONNECT_TIMEOUT: "10" } });
    const p0 = ps(0);
    const sum = (out, tbl) => (out ?? "").split("\n").filter((l) => l.startsWith(`${tbl}|`)).reduce((s, l) => s + Number(l.split("|")[2]), 0);
    // The key keeps category_source = 'manual': a worker copy of a person's category (seeded from a manual lead, or propagated
    // from such a company) stays, by design. Expected resets: the rest.
    const expL = wroteL.filter((id) => L1.get(id).category_source !== "manual"), expC = wroteC.filter((id) => C1.get(id).category_source !== "manual");
    const kw = wroteL.filter((id) => L1.get(id).category_source === "keyword" && ![0.8, 0.9].some((x) => Math.abs(L1.get(id).conf - x) < 1e-6)).length;
    check(`BACKOUT: the worker wrote ${wroteL.length} leads (${kw} company-less, keyword confidence; ${wroteL.length - expL.length} copies of a manual category) and ${wroteC.length} company categories (${wroteC.length - expC.length} manual) in 2 runs`, r1.code === 0 && r2.code === 0 && wroteL.length > 1000 && wroteC.length > 100 && hist.run_history.length === 2, `${wroteL.length} ${wroteC.length}`);
    check(`BACKOUT: counts (apply=0, read-only): ${sum(p0.stdout, "leads")} leads, ${sum(p0.stdout, "companies")} companies would be reset`, p0.status === 0 && sum(p0.stdout, "leads") === expL.length && sum(p0.stdout, "companies") === expC.length && mapEq(await snapL(), L2) && mapEq(await snapC(), C2), `${p0.error?.message ?? ""} ${p0.stderr ?? ""}${(p0.stdout ?? "").slice(0, 300)}`);
    const coByKey = new Map((await c.query("SELECT company_key AS k, subcategory, additional_category FROM companies")).rows.map((r) => [r.k, r])); // as the leads section sees them
    const p1 = ps(1);
    const L3 = await snapL(), C3 = await snapC();
    const coSub = new Map((await c.query(`SELECT ${KEY("l")} AS k, l.id::text AS id FROM leads l WHERE l.id = ANY($1::uuid[])`, [expL])).rows.map((r) => [r.id, r.k]));
    // category columns back to NULL; sub/add back to what the lead had before, except where its own value equalled its company's
    let subKept = 0, subCoincide = 0;
    const notReset = expL.filter((id) => {
      const x = L3.get(id), b = L0.get(id), co = coByKey.get(coSub.get(id));
      if (x.category !== null || x.category_source !== null || x.conf !== null || x.at !== null) return true;
      for (const col of ["subcategory", "additional_category"]) {
        if (b[col] === null) { if (x[col] !== null) return true; continue; }
        if (x[col] === b[col]) subKept++;
        else if (x[col] === null && b[col] === (co?.[col] ?? null)) subCoincide++;
        else return true;
      }
      return false;
    });
    const expLSet = new Set(expL), expCSet = new Set(expC);
    const others = [...L3.keys()].filter((id) => !expLSet.has(id) && !same(L3.get(id), L2.get(id)));
    check(`BACKOUT: apply=1 restores every lead the worker wrote: category columns NULL, sub/additional as before (${subKept} own values kept; ${subCoincide} equal to the company's, cleared: the documented caveat)`, p1.status === 0 && notReset.length === 0, `${p1.stderr ?? ""}${JSON.stringify(notReset.slice(0, 3).map((id) => [L0.get(id), L3.get(id)]))}`);
    check("BACKOUT: no other lead changed (older 0.9, Stage 2's confidence 1, manual and its copies, everything else)", others.length === 0, JSON.stringify(others.slice(0, 3).map((id) => [L2.get(id), L3.get(id)])));
    const cNotReset = expC.filter((id) => {
      const x = C3.get(id);
      if (x.category !== null || x.category_source !== null || x.at !== null) return true;
      return C0.has(id) ? x.subcategory !== C2.get(id).subcategory || x.additional_category !== C2.get(id).additional_category // seeded: sub/add kept
                        : x.subcategory !== null || x.additional_category !== null; // inserted by the worker: all cleared
    });
    const cOthers = [...C3.keys()].filter((id) => !expCSet.has(id) && !same(C3.get(id), C2.get(id)));
    check(`BACKOUT: every company category the worker wrote is reset; no other company changed (Companies load 'clay', manual) (${cOthers.length})`, cNotReset.length === 0 && cOthers.length === 0, JSON.stringify({ cNotReset: cNotReset.length, cOthers: cOthers.slice(0, 3) }));
    const p2 = ps(0), p3 = ps(1);
    check("BACKOUT: a second run finds nothing more (counts empty, nothing changes)", p2.status === 0 && sum(p2.stdout, "leads") === 0 && sum(p2.stdout, "companies") === 0 && p3.status === 0 && mapEq(await snapL(), L3) && mapEq(await snapC(), C3), (p2.stdout ?? "").slice(0, 300));
    await c.end();
  }
}

// ═══ ADV1-ADV3: the verifier's adversarial cases ════════════════════════════
const PARK_UNTIL = "2026-12-31 04:55+00";
// The documented park, with D1's end.
const PARK_SQL = `INSERT INTO worker_locks (key, owner, locked_until) VALUES ('categorize-worker', gen_random_uuid(), '${PARK_UNTIL}')
  ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until RETURNING owner::text, now()::text AS at`;
const ROW_SQL = "SELECT owner::text, locked_until::text, xmin::text, ctid::text FROM worker_locks WHERE key = 'categorize-worker'";
// The next 03:10:30 UTC (in the nightly window, past the clock yield's minutes 1-9).
const nextNight = () => { const d = new Date(); const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 3, 10, 30); return new Date(t > Date.now() ? t : t + 86_400_000).toISOString(); };
const stateJsonA = async (c) => (await one(c, "SELECT row_to_json(s)::text AS j FROM company_sync_state s")).j;
// Every row's identity and version: any UPDATE (even one that changes no value) gives a new xmin and ctid.
const rowsSig = async (c, t) => one(c, `SELECT count(*)::int AS n, md5(string_agg(id::text || ':' || xmin::text || ':' || ctid::text, ',' ORDER BY id)) AS h FROM ${t}`);
// Per-table write counters of this database (inserts, updates, deletes, attempted or not).
const writes = async (c) => {
  await settledStats(c);
  return (await one(c, `SELECT COALESCE(json_object_agg(relname, n_tup_ins + n_tup_upd + n_tup_del ORDER BY relname), '{}')::text AS w FROM pg_stat_user_tables
                         WHERE relname IN ('leads', 'companies', 'worker_locks', 'company_sync_state')`)).w;
};
// Connections made to this database so far (the server log is not readable on the local stack).
const sessions = async (c) => {
  await settledStats(c);
  return Number((await one(c, "SELECT sessions FROM pg_stat_database WHERE datname = current_database()")).sessions);
};
const noAutovacuum = async (c) => {
  for (const t of ["leads", "companies", "worker_locks", "lead_categories", "cron_runs"]) await c.query(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
  if ((await one(c, "SELECT to_regclass('company_sync_state') AS r")).r) await c.query("ALTER TABLE company_sync_state SET (autovacuum_enabled = false)");
};

async function suiteA() {
  if (want("ADV1")) {
    console.log("ADV1. A park (locked_until 2026-12-31 04:55, new owner) written while a unit's statement runs, and while a unit waits to retry");
    {
      const c = await freshV();
      await slowRange(c, 4);
      let exited = false, park = null, row0 = null, atPark = null, during = null, prev = null;
      const moves = [];
      const runP = spawnWorker({ env: { ...ON, CATEGORIZE_SWEEP_BLOCKS: "125" } }).then((r) => { exited = true; return r; });
      while (!exited) {
        const s = await one(c, "SELECT sweep_cycle || ':' || sweep_next_block AS k FROM company_sync_state");
        if (park && s.k !== prev) moves.push(s.k);
        prev = s.k;
        if (!park && s.k !== "0:0") { // a unit has committed: the run is marked; now catch the next one mid-statement
          const a = await one(c, `SELECT pid, extract(epoch FROM now() - query_start)::float8 AS age FROM pg_stat_activity
                                   WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid() AND query LIKE '%LATERAL fn_sync_companies_range(%'`);
          if (a && a.age >= 1) {
            park = await one(c, PARK_SQL);
            row0 = await one(c, ROW_SQL);
            during = await one(c, "SELECT state, query LIKE '%fn_sync_companies_range(%' AS same FROM pg_stat_activity WHERE pid = $1", [a.pid]);
            atPark = s.k; prev = s.k;
          }
        }
        await sleep(100);
      }
      const r = await runP;
      const row1 = await one(c, ROW_SQL);
      const late = await one(c, `SELECT (SELECT count(*)::int FROM leads WHERE categorized_at > $1::timestamptz) AS leads,
                                        (SELECT count(*)::int FROM companies WHERE created_at > $1::timestamptz OR categorized_at > $1::timestamptz) AS companies,
                                        (SELECT count(*)::int FROM leads WHERE categorized_at <= $1::timestamptz AND categorized_at > now() - interval '1 hour') AS leads_before`, [park?.at ?? "infinity"]);
      const st = await one(c, "SELECT last_run->>'stop' AS stop, run_history->-1->>'ended_at' AS ended FROM company_sync_state");
      check(`ADV1a: the park was written while the unit's statement was running (backend ${during?.state}, cursor ${atPark})`, park !== null && during?.state === "active" && during?.same === true, JSON.stringify({ during, atPark }));
      check(`ADV1a: the cursor moved ${moves.length} time(s) after the park (${moves.join(" ")}): only the unit in flight committed`, park !== null && moves.length <= 1, moves.join(" "));
      check(`ADV1a: no unit started after the park: 0 leads stamped after it (${late.leads}; ${late.leads_before} before), 0 companies (${late.companies})`, late.leads === 0 && late.companies === 0 && late.leads_before > 0, JSON.stringify(late));
      check(`ADV1a: exit ${r.code}, stop 'the lease was lost' (log and last_run), run end recorded`, r.code === 0 && /stop: the lease was lost/.test(r.out) && /lease was lost/.test(st.stop ?? "") && st.ended !== null, r.out.slice(-400));
      check(`ADV1a: the park row is untouched by the worker (owner, locked_until ${row1?.locked_until}, xmin, ctid)`, JSON.stringify(row0) === JSON.stringify(row1) && row1?.owner === park?.owner && row1?.locked_until === "2026-12-31 04:55:00+00", JSON.stringify({ row0, row1 }));
      await c.end();
    }
    {
      const c = await freshV();
      await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES ('Adv Retry Co', 'Austin', 'TX', 'Legal', 'keyword', now() - interval '90 days')`);
      await c.query(`INSERT INTO leads (email, company, city, state, created_at) VALUES ('adv-r1@x.example', 'Adv Retry Co', 'Austin', 'TX', now() - interval '60 days')`);
      const blk = (await one(c, "SELECT (ctid::text::point)[0]::int AS b FROM leads WHERE email = 'adv-r1@x.example'")).b;
      const locker = await connect();
      await locker.query("BEGIN"); await locker.query("SELECT 1 FROM leads WHERE email = 'adv-r1@x.example' FOR UPDATE");
      let parkP = null, retryLine = null;
      const r = await spawnWorker({ env: { ...ON, CATEGORIZE_LOCK_TIMEOUT_S: "1", CATEGORIZE_LOCK_RETRY_S: "8" }, onLine: (l) => {
        if (!parkP && /sweep at block \d+: 55P03, retry 1\/3 in 8 s/.test(l)) { retryLine = l.trim(); parkP = one(c, PARK_SQL).then(async (p) => ({ ...p, row: await one(c, ROW_SQL) })); parkP.catch(() => {}); }
      } });
      const park = await parkP;
      const row1 = await one(c, ROW_SQL);
      const st = await one(c, "SELECT sweep_next_block::int AS b, sweep_cycle, last_run->>'stop' AS stop FROM company_sync_state");
      const late = await one(c, `SELECT (SELECT count(*)::int FROM leads WHERE categorized_at > $1::timestamptz) AS leads,
                                        (SELECT count(*)::int FROM companies WHERE created_at > $1::timestamptz OR categorized_at > $1::timestamptz) AS companies`, [park?.at ?? "infinity"]);
      await locker.query("ROLLBACK"); await locker.end();
      await sleep(500);
      const lead = await one(c, "SELECT category FROM leads WHERE email = 'adv-r1@x.example'");
      check(`ADV1b: parked during the retry pause ('${retryLine}'): exit ${r.code}, stop 'the lease was lost', no second attempt`, park && r.code === 0 && /stop: the lease was lost/.test(r.out) && !/retry 2\/3/.test(r.out), r.out.split("\n").filter((l) => /retry|stop:|note/.test(l)).join(" | "));
      check(`ADV1b: the cursor stays at the locked range's start (${st.b} <= block ${blk}), nothing stamped after the park (${late.leads}, ${late.companies}), the locked lead untouched (${lead.category})`, st.b <= blk && st.sweep_cycle === 0 && late.leads === 0 && late.companies === 0 && lead.category === null, JSON.stringify({ st, late, lead }));
      check("ADV1b: the park row is untouched (owner, locked_until, xmin, ctid)", park && JSON.stringify(park.row) === JSON.stringify(row1) && row1.locked_until === "2026-12-31 04:55:00+00", JSON.stringify({ before: park?.row, row1 }));
      await c.end();
    }
  }

  if (want("ADV2")) {
    console.log("ADV2. The clay hold through the worker: held vs September 'clay', the bounds, the scope, mixed seeds, sign-off");
    const c = await freshV();
    await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES
      ('Adv Hold Clay Co',  'Austin',  'TX', 'Legal',  'clay',  '2026-12-22 05:30+00'),   -- the Companies load's kind of row, in the window
      ('Adv Sept Clay Co',  'Dallas',  'TX', 'Retail', 'clay',  '2026-09-05 10:00+00'),   -- 'clay' before the window
      ('Adv Edge Before Co','Austin',  'TX', 'Legal',  'clay',  '2026-12-13 23:59:59.999999+00'),
      ('Adv Edge From Co',  'Austin',  'TX', 'Legal',  'clay',  '2026-12-14 00:00:00+00'),  -- hold_from is inclusive
      ('Adv Bison Win Co',  'Austin',  'TX', 'Retail', 'bison', '2026-12-20 10:00+00'),   -- in the window, not 'clay'
      ('Adv Roofing Held Co','Austin', 'TX', NULL, NULL, NULL)                              -- keyword 'roofing'; its only categorized lead is held`);
    await c.query(`INSERT INTO leads (email, company, city, state, created_at, category, category_source, categorized_at, category_confidence) VALUES
      ('adv-hc1@x.example', 'Adv Hold Clay Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-hc2@x.example', 'Adv Hold Clay Co', 'Austin', 'TX', now() - interval '1 minute', NULL, NULL, NULL, NULL),  -- a new lead: step 1a
      ('adv-sc1@x.example', 'Adv Sept Clay Co', 'Dallas', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-sc2@x.example', 'Adv Sept Clay Co', 'Dallas', 'TX', now() - interval '1 minute', NULL, NULL, NULL, NULL),
      ('adv-eb1@x.example', 'Adv Edge Before Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-ef1@x.example', 'Adv Edge From Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-bw1@x.example', 'Adv Bison Win Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-hl0@x.example', 'Adv Held Lead Co', 'Houston', 'TX', now() - interval '60 days', 'Dental', 'clay', '2026-12-18 10:00+00', 1),
      ('adv-hl1@x.example', 'Adv Held Lead Co', 'Houston', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-mx0@x.example', 'Adv Mixed Co', 'Houston', 'TX', now() - interval '60 days', 'Dental', 'clay', '2026-12-18 10:00+00', 1),
      ('adv-mx1@x.example', 'Adv Mixed Co', 'Houston', 'TX', now() - interval '60 days', 'Roofing', 'bison', '2026-09-02 10:00+00', 1),
      ('adv-mx2@x.example', 'Adv Mixed Co', 'Houston', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL),
      ('adv-rh0@x.example', 'Adv Roofing Held Co', 'Austin', 'TX', now() - interval '60 days', 'Dental', 'clay', '2026-12-19 10:00+00', 1),
      ('adv-rh1@x.example', 'Adv Roofing Held Co', 'Austin', 'TX', now() - interval '60 days', NULL, NULL, NULL, NULL)`);
    const L = async (e) => one(c, "SELECT category, category_source, round(category_confidence::numeric, 2)::text AS conf FROM leads WHERE email = $1", [e]);
    const C = async (n) => one(c, "SELECT category, category_source FROM companies WHERE name = $1", [n]);
    const fmt = (x) => (x ? `${x.category}/${x.category_source}${x.conf ? "/" + x.conf : ""}` : "none");
    // Run 1: lead writes at the default 0 (companies only).
    const r1 = await spawnWorker({});
    const h1 = await one(c, "SELECT clay_hold_to::text AS t, first_run_at::text AS fr, clay_hold_to = (run_history->0->>'started_at')::timestamptz AS same, clay_hold_from::text AS f FROM company_sync_state");
    const sib1 = await one(c, `SELECT count(*) FILTER (WHERE category IS NOT NULL)::int AS n FROM leads WHERE email IN ('adv-hc1@x.example','adv-hc2@x.example','adv-sc1@x.example','adv-sc2@x.example','adv-eb1@x.example','adv-ef1@x.example','adv-bw1@x.example','adv-hl1@x.example','adv-mx2@x.example','adv-rh1@x.example')`);
    check(`ADV2 run 1 (lead writes 0): clay_hold_to set to the run's start (${h1.t}), no sibling written (${sib1.n})`, r1.code === 0 && h1.t !== null && h1.same === true && h1.t === h1.fr && sib1.n === 0 && /lead writes off \(companies only\)/.test(r1.out), r1.out.slice(-300));
    const mx = await C("Adv Mixed Co"), hlc = await C("Adv Held Lead Co"), rh = await C("Adv Roofing Held Co");
    check(`ADV2 run 1, seed (i): a key with a held 'clay' lead and a September 'bison' lead is seeded from the bison lead (${fmt(mx)}), not the newer held one`, mx?.category === "Roofing" && mx?.category_source === "bison", JSON.stringify(mx));
    check(`ADV2 run 1, seed (i): a key whose only categorized lead is held gets an uncategorized company (${fmt(hlc)})`, hlc !== undefined && hlc.category === null, JSON.stringify(hlc));
    check(`ADV2 run 1, seedable (iii): the keyword tier leaves 'Adv Roofing Held Co' alone (${fmt(rh)}; it would be Roofing/keyword)`, rh.category === null && /seedable=[1-9]/.test(r1.out), JSON.stringify(rh));
    // The upper bound: rows stamped exactly at hold_to (not held) and 1 microsecond before (held), added after run 1.
    await c.query(`INSERT INTO companies (name, city, state, category, category_source, categorized_at) VALUES
      ('Adv At HoldTo Co', 'Austin', 'TX', 'Legal', 'clay', $1::timestamptz), ('Adv Before HoldTo Co', 'Austin', 'TX', 'Legal', 'clay', $1::timestamptz - interval '1 microsecond')`, [h1.t]);
    await c.query(`INSERT INTO leads (email, company, city, state, created_at) VALUES ('adv-at1@x.example', 'Adv At HoldTo Co', 'Austin', 'TX', now() - interval '60 days'),
      ('adv-bt1@x.example', 'Adv Before HoldTo Co', 'Austin', 'TX', now() - interval '60 days')`);
    // Lead writes allowed (as the plan's rollout does it after companies-only passes: --full-pass-next, then the cap).
    const fp = await spawnWorker({ args: ["--full-pass-next"] });
    const r2 = await spawnWorker({ env: { CATEGORIZE_MAX_LEAD_UPDATES: "50000" } });
    const v = {};
    for (const e of ["hc1", "hc2", "sc1", "sc2", "eb1", "ef1", "bw1", "hl1", "mx2", "rh1", "at1", "bt1"]) v[e] = await L(`adv-${e}@x.example`);
    const h2 = await one(c, "SELECT clay_hold_to::text AS t FROM company_sync_state");
    check(`ADV2 run 2 (lead writes 50000): the held company's siblings stay NULL, through the sweep (${fmt(v.hc1)}) and through 1a (${fmt(v.hc2)})`, fp.code === 0 && r2.code === 0 && v.hc1.category === null && v.hc2.category === null && /lead writes today 0\/50000/.test(r2.out), r2.out.slice(-300));
    check(`ADV2 run 2: the September 'clay' company propagates: ${fmt(v.sc1)} (sweep), ${fmt(v.sc2)} (1a)`, v.sc1.category === "Retail" && v.sc1.category_source === "clay" && v.sc1.conf === "0.90" && v.sc2.category === "Retail" && v.sc2.category_source === "clay", JSON.stringify({ sc1: v.sc1, sc2: v.sc2 }));
    check(`ADV2 run 2, bounds: 1 us before hold_from propagates (${fmt(v.eb1)}); exactly hold_from is held (${fmt(v.ef1)}); exactly hold_to propagates (${fmt(v.at1)}); 1 us before hold_to is held (${fmt(v.bt1)})`,
      v.eb1.category === "Legal" && v.ef1.category === null && v.at1.category === "Legal" && v.bt1.category === null, JSON.stringify({ eb1: v.eb1, ef1: v.ef1, at1: v.at1, bt1: v.bt1 }));
    check(`ADV2 run 2, scope: a 'bison' company stamped in the window propagates (${fmt(v.bw1)}); the mixed key's sibling gets the bison seed (${fmt(v.mx2)})`, v.bw1.category === "Retail" && v.bw1.category_source === "bison" && v.mx2.category === "Roofing", JSON.stringify({ bw1: v.bw1, mx2: v.mx2 }));
    check(`ADV2 run 2: held-lead keys stay open (${fmt(v.hl1)}, ${fmt(v.rh1)}); clay_hold_to unchanged`, v.hl1.category === null && v.rh1.category === null && h2.t === h1.t, JSON.stringify({ hl1: v.hl1, rh1: v.rh1, h2, h1 }));
    // Sign-off: clay_hold_from = NULL, then a full-speed pass.
    await c.query("UPDATE company_sync_state SET clay_hold_from = NULL, updated_at = now() WHERE id = 1");
    const fp2 = await spawnWorker({ args: ["--full-pass-next"] });
    const r3 = await spawnWorker({ env: { CATEGORIZE_MAX_LEAD_UPDATES: "50000" } });
    const w = {};
    for (const e of ["hc1", "hc2", "ef1", "bt1", "hl1", "rh1", "mx2"]) w[e] = await L(`adv-${e}@x.example`);
    const rh3 = await C("Adv Roofing Held Co"), hl3 = await C("Adv Held Lead Co"), mx3 = await C("Adv Mixed Co");
    check(`ADV2 sign-off + --full-pass-next: the held companies propagate (${fmt(w.hc1)}, ${fmt(w.hc2)}, ${fmt(w.ef1)}, ${fmt(w.bt1)})`, fp2.code === 0 && r3.code === 0 && ["hc1", "hc2", "ef1", "bt1"].every((k) => w[k].category === "Legal" && w[k].category_source === "clay"), JSON.stringify(w));
    check(`ADV2 sign-off: the held leads seed their companies (${fmt(hl3)}, ${fmt(rh3)}: Clay over keyword) and propagate (${fmt(w.hl1)}, ${fmt(w.rh1)})`, hl3.category === "Dental" && hl3.category_source === "clay" && rh3.category === "Dental" && rh3.category_source === "clay" && w.hl1.category === "Dental" && w.rh1.category === "Dental", JSON.stringify({ hl3, rh3, w }));
    check(`ADV2 note: the mixed key keeps the seed it got during the hold (${fmt(mx3)}; the live function would pick the newer held Dental/clay)`, mx3.category === "Roofing" && w.mx2.category === "Roofing", JSON.stringify(mx3));
    await c.end();
  }

  if (want("ADV3")) {
    console.log("ADV3. The production invocation in the nightly window (process clock at the next 03:10:30 UTC, real database clock)");
    const NIGHT = nextNight();
    const c = await freshV();
    await noAutovacuum(c);
    const park = await one(c, PARK_SQL);
    const kA = await sessions(c);
    const st0 = await stateJsonA(c), row0 = await one(c, ROW_SQL), L0 = await rowsSig(c, "leads"), C0 = await rowsSig(c, "companies"), w0 = await writes(c), x0 = await nextXid(c);
    const rA = await spawnWorker({ args: ["--keyword-only"], fake: NIGHT, prod: true });
    const linesA = rA.out.trim().split("\n");
    const after = async () => ({ st: await stateJsonA(c), row: await one(c, ROW_SQL), L: await rowsSig(c, "leads"), C: await rowsSig(c, "companies"), w: await writes(c), x: await nextXid(c) });
    const A = await after();
    check(`ADV3a: in the window (${NIGHT}), parked: exit ${rA.code}, exactly one line: '${linesA[0]}'`, rA.code === 0 && linesA.length === 1 && linesA[0] === "categorize-worker: parked until 2026-12-31T04:55:00Z (lease held by another owner): exiting, nothing written.", rA.out);
    check("ADV3a: no write of any kind: park row (owner, locked_until, xmin, ctid), state row (clay_hold_to NULL), every lead and company row version, table write counters, next xid all unchanged",
      A.row && JSON.stringify(A.row) === JSON.stringify(row0) && A.row.owner === park.owner && A.st === st0 && JSON.parse(A.st).clay_hold_to === null && JSON.parse(A.st).clay_hold_from !== null &&
      A.L.h === L0.h && A.C.h === C0.h && A.w === w0 && A.x === x0, JSON.stringify({ row0, row: A.row, w0, w: A.w, x0, x: A.x }));
    const rB = await spawnWorker({ args: ["--keyword-only", "--dry-run"], fake: NIGHT, prod: true });
    const B = await after();
    check(`ADV3b: in the window, parked, --dry-run: exit ${rB.code}, the same one line, nothing written`, rB.code === 0 && rB.out.trim().split("\n").length === 1 && /parked until 2026-12-31T04:55:00Z/.test(rB.out) && B.st === st0 && JSON.stringify(B.row) === JSON.stringify(row0) && B.w === w0 && B.x === x0, rB.out);
    if (inNightWindow()) console.log("  (ADV3c skipped: the real clock is inside 02:55-04:55 UTC)");
    else {
      // The two parked runs above connected (one session each): the count sees a worker's connection.
      const k0 = await sessions(c);
      const rC = await spawnWorker({ args: ["--keyword-only"], prod: true });
      const Cc = await after(), k1 = await sessions(c);
      check(`ADV3c: outside the window (real clock), parked: exit ${rC.code}, 'outside 03:00-04:45 UTC — nothing to do, no lease taken', no connection (${k1 - k0}; the two parked runs before it: ${k0 - kA}), nothing written`,
        rC.code === 0 && /^categorize-worker: outside 03:00-04:45 UTC — nothing to do, no lease taken/.test(rC.out) && k0 - kA >= 2 && k1 === k0 && Cc.st === st0 && JSON.stringify(Cc.row) === JSON.stringify(row0) && Cc.w === w0 && Cc.x === x0, rC.out + ` sessions ${kA} -> ${k0} -> ${k1}`);
    }
    await c.query("DELETE FROM worker_locks WHERE key = 'categorize-worker'"); // the documented unpark
    if (!inNightWindow()) {
      const st1 = await stateJsonA(c), x1 = await nextXid(c);
      const k2 = await sessions(c);
      const rD0 = await spawnWorker({ args: ["--keyword-only"], prod: true }); // a deploy-time start at this hour, unparked
      const k3 = await sessions(c);
      check(`ADV3c: outside the window, unparked (a deploy-time start): exit ${rD0.code}, no connection (${k3 - k2}), clay_hold_to still NULL`, rD0.code === 0 && /outside 03:00-04:45/.test(rD0.out) && k3 === k2 && (await stateJsonA(c)) === st1 && (await nextXid(c)) === x1, rD0.out);
    }
    // Unparked, in the window, the production settings (lead writes at the default 0).
    const Lb = await rowsSig(c, "leads"), Cb = await rowsSig(c, "companies");
    const rD = await spawnWorker({ args: ["--keyword-only"], fake: NIGHT, prod: true });
    const D = await one(c, `SELECT clay_hold_to::text AS t, first_run_at::text AS fr, clay_hold_to = (run_history->0->>'started_at')::timestamptz AS same, jsonb_array_length(run_history) AS n,
                                   run_history->0->>'outside_window' AS ow, budget_used, last_run->>'lead_write_cap' AS cap, last_run->>'lead_writes_today' AS today, last_run->>'stop' AS stop,
                                   (SELECT count(*)::int FROM worker_locks) AS locks FROM company_sync_state`);
    const La = await rowsSig(c, "leads"), Ca = await rowsSig(c, "companies");
    const first = rD.out.split("\n")[0];
    check(`ADV3d: unparked, in the window, defaults: exit ${rD.code}, first line '${first.slice(0, 95)}...'`, rD.code === 0 && /^categorize-worker: lead writes off \(companies only\); until 04:45 UTC, lease ends by 04:50 UTC;/.test(first), rD.out.slice(0, 500));
    check(`ADV3d: zero lead rows touched (all ${La.n} lead row versions identical), companies inserted (${Cb.n} -> ${Ca.n}), budget ${D.budget_used}, last_run cap ${D.cap} / today ${D.today}`, La.h === Lb.h && La.n === Lb.n && Ca.n > Cb.n && D.budget_used === 0 && D.cap === "0" && D.today === "0", JSON.stringify({ Lb, La, D }));
    check(`ADV3d: this first real run set clay_hold_to = first_run_at = run_history[0].started_at (${D.t}), outside_window ${D.ow}, lease released (${D.locks}), stop '${D.stop}'`, D.t !== null && D.same === true && D.t === D.fr && D.n === 1 && D.ow === "false" && D.locks === 0 && D.stop === "work done", JSON.stringify(D));
    const rE = await spawnWorker({ args: ["--keyword-only"], fake: NIGHT, prod: true });
    const E = await one(c, "SELECT clay_hold_to::text AS t, first_run_at::text AS fr, jsonb_array_length(run_history) AS n FROM company_sync_state");
    check(`ADV3e: a second in-window run does not move clay_hold_to (${E.t}) or first_run_at; run_history has ${E.n} entries; still no lead touched`, rE.code === 0 && E.t === D.t && E.fr === D.fr && E.n === 2 && (await rowsSig(c, "leads")).h === Lb.h, JSON.stringify(E));
    await c.end();
    // Deployed before migration 172 is applied, parked: the run still exits 0 with the one line (it reads only worker_locks).
    const c2 = await freshV();
    await c2.query("DROP TABLE company_sync_state");
    await c2.query(PARK_SQL);
    const x2 = await nextXid(c2);
    const rF = await spawnWorker({ args: ["--keyword-only"], fake: NIGHT, prod: true });
    check(`ADV3f: no company_sync_state yet (172 not applied), parked: exit ${rF.code}, one line, nothing written`, rF.code === 0 && rF.out.trim().split("\n").length === 1 && /parked until 2026-12-31T04:55:00Z/.test(rF.out) && (await nextXid(c2)) === x2, rF.out);
    await c2.query("DELETE FROM worker_locks");
    const rG = await spawnWorker({ args: ["--keyword-only"], fake: NIGHT, prod: true });
    check(`ADV3f: ... and unparked: exit ${rG.code}, 'apply migration 172 first', lease released`, rG.code === 1 && /apply migration 172 first/.test(rG.out) && (await one(c2, "SELECT count(*)::int AS n FROM worker_locks")).n === 0, rG.out.slice(-300));
    await c2.end();
  }
}

// ═══ The run ════════════════════════════════════════════════════════════════
let crashed = null;
const stopOnSignal = (sig) => {
  console.log(`\n${sig}: stopping the worker runs and dropping the temporary databases`);
  for (const p of children) p.kill("SIGKILL");
  dbs.dropAll().finally(() => process.exit(1));
};
process.once("SIGINT", stopOnSignal);
process.once("SIGTERM", stopOnSignal);
try {
  await dbs.create(BASE);
  await buildBase(dbs.url(BASE));
  const b = await connect(dbs.url(BASE));
  try {
    await loadMadeUpLeads(b, madeUpLeads(40000));
    // Settled, so that no autovacuum of the base starts during a case (PARK and ADV3 read the server's next transaction id).
    await b.query("VACUUM ANALYZE leads, companies, worker_locks, company_sync_state, lead_categories, cron_runs");
    const info = await one(b, "SELECT (SELECT count(*)::int FROM leads) AS leads, (pg_relation_size('leads') / 8192)::int AS blocks, (SELECT count(*)::int FROM companies) AS companies");
    console.log(`base ${BASE}: schema, the live fn_sync_companies (md5 checked), 172 applied; ${info.leads} made-up leads in ${info.blocks} heap blocks, ${info.companies} companies\n`);
  } finally {
    await b.end().catch(() => {});
  }
  await suiteW();
  await suiteX();
  await suiteV();
  await suiteA();
} catch (err) {
  crashed = err;
  check(`the suite stopped early: ${err?.stack ?? err}`, false);
} finally {
  for (const p of children) p.kill("SIGKILL");
  const still = await dbs.dropAll();
  if (still.length) check(`the temporary databases are dropped (${still.join(", ")} still there)`, false);
  else console.log(`\n(temporary databases ${BASE} and ${CASE} dropped)`);
}

console.log(`\n${pass} passed, ${fail} failed${crashed ? " (stopped early)" : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(fail ? 1 : 0);
