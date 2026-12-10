#!/usr/bin/env node
// New or reused (migration 152): the trigger that marks every push_items row as
// the push worker's gather writes it, case by case, then the push worker itself
// against a made-up Bison.
//
// LOCAL DATABASE ONLY: a made-up client XQ7O (named "Made-up xq7 ..."), made-up
// leads at xq7.xxtest.example and made-up push batches (client tags XQ7O and
// XQ7P), all removed at the end (and any left by a run that was cut off).
//
//   node --env-file=.env.local scripts/test-push-origin.mjs
//
// Run it under the shared local-database lock. No other push batch may be
// active in the local database (the worker's housekeeping touches every batch).
// Part T holds lead_history for under a second (ACCESS EXCLUSIVE) and applies
// 152 once more (it must change nothing).
//
// Nothing reaches a network: the push worker runs as a child process
// (PUSH_WORKER_ONCE=1, PUSH_INSTANCE=one made-up install) with fetch replaced
// by a made-up Bison; no paid key is read.
//
//   M. 152 is applied and applies again cleanly: the three columns, the check,
//      the trigger, nobody can call the function, which has no SET clause
//      (with its EXCEPTION block, that cost 5x); a new lead gets its
//      'created' history entry; the gather's insert statement is still the one
//      this test runs
//   T. the trigger, case by case, through that statement: the source, the 30
//      days (from the first 'created' history entry, not leads.created_at),
//      pushed before (sent, or waiting in a batch still running = reused;
//      failed, skipped, or left in an errored or cancelled batch = new; any
//      client's batch counts), the same batch again, a lead that does not
//      exist, values an insert brings, the check, a read that fails (the row
//      goes in unmarked), and the time a 5,000-row chunk takes
//   W. the push worker: a first push marks the fresh pulls new and the rest
//      reused; the same leads pushed again are all reused
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;

const RUN = randomUUID().slice(0, 6);
const HOST = "xq7.xxtest.example";
const I1 = "origin-one.xxtest.example";
const KEYS = { [I1]: "xq7-made-up-key-one" };
const TAG = "XQ7O";
const TAG2 = "XQ7P"; // another client's batches (part T only; no client_tags row)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const MIGRATION = fileURLToPath(new URL("../supabase/migrations/152_push_item_origin.sql", import.meta.url));

// The push worker's gather writes every push_items row with this statement
// (twice in the worker: the filters path and the selected-ids path). Part M
// checks it is still the worker's, so part T tests what the worker runs.
const GATHER_INSERT =
  `insert into push_items (batch_id, lead_id, email)
           select $1, t.lead_id, t.email from unnest($2::uuid[], $3::text[]) as t(lead_id, email)
           on conflict (batch_id, lead_id) do nothing`;
const flat = (s) => s.replace(/\s+/g, " ").trim();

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
// Plan from XQ7_PLAN ({ host, firstId }), every request appended to XQ7_LOG
// with the step XQ7_STEP. One String.raw text: no backticks or template slots.
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.XQ7_PLAN, "utf8"));
const LOG = process.env.XQ7_LOG;
const STEP = process.env.XQ7_STEP || "";
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const state = { next: plan.firstId, byId: {}, byEmail: {}, members: {} };
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, body: body };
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
    const m = state.members[parts[2]] || (state.members[parts[2]] = {});
    for (const id of (body && body.lead_ids) || []) m[String(id)] = true;
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts.length === 3 && method === "GET") {
    const n = Object.keys(state.members[parts[2]] || {}).length;
    return reply(200, { data: { id: Number(parts[2]), name: "XQ7O: Made-up main " + parts[2], status: "active", total_leads: n } });
  }
  return reply(404, { message: "not found" });
};
`;
const PLAN_FILE = join(tmpdir(), `xq7-bison-plan-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `xq7-bison-log-${RUN}.jsonl`);
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function runWorker(step) {
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, WORKER], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), PUSH_WORKER_ONCE: "1", PUSH_INSTANCE: I1,
      PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      XQ7_PLAN: PLAN_FILE, XQ7_LOG: LOG_FILE, XQ7_STEP: step,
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

async function cleanup() {
  // push_items go with their batch (ON DELETE CASCADE); a stray row by its address.
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY($1::text[])`, [[TAG, TAG2]]);
  await pool.query(`DELETE FROM push_items WHERE email LIKE $1`, [`xq7-%@${HOST}`]);
  await pool.query(`DELETE FROM client_tags WHERE tag = $1 AND name LIKE 'Made-up xq7%'`, [TAG]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`xq7-%@${HOST}`]);
}

const LEAD_COLS = `email, first_name, last_name, title, company, city, state, domain,
                   country_code, location_status, email_type, validation_status, source`;

/**
 * One made-up lead: { id, email }. history: days to move its 'created' entry
 * back, or "none" to remove it (null leaves it as the insert wrote it).
 * secondCreated: days back of a second 'created' entry (the add-lead modal
 * writes one beside the trigger's). createdAt: a leads.created_at of its own
 * (an upload's "Created Date" column).
 */
async function lead(name, source, { history = null, secondCreated = null, createdAt = null } = {}) {
  const r = await one(
    `INSERT INTO leads (${LEAD_COLS})
     VALUES ($1, 'First', 'Madeup', 'Owner', $2, 'Phoenix', 'AZ', $3, 'US', 'resolved', 'personal', 'valid', $4)
     RETURNING id, email`,
    [`xq7-${name}-${RUN}@${HOST}`, `Xq7 ${name} Co`, HOST, source]
  );
  if (history === "none") await pool.query(`DELETE FROM lead_history WHERE lead_id = $1 AND event_type = 'created'`, [r.id]);
  else if (history != null) {
    await pool.query(
      `UPDATE lead_history SET created_at = now() - $2::float8 * interval '1 day' WHERE lead_id = $1 AND event_type = 'created'`,
      [r.id, history]
    );
  }
  if (secondCreated != null) {
    await pool.query(
      `INSERT INTO lead_history (lead_id, event_type, notes, created_at)
       VALUES ($1, 'created', 'Made-up second entry', now() - $2::float8 * interval '1 day')`,
      [r.id, secondCreated]
    );
  }
  if (createdAt) await pool.query(`UPDATE leads SET created_at = $2::timestamptz WHERE id = $1`, [r.id, createdAt]);
  return r;
}

/** A made-up push batch in the given status (part T: no worker runs then). */
async function batch(status, tag = TAG) {
  const campaigns = [{ id: "970", name: `${tag}: Made-up main 970`, instance_url: I1 }];
  return (await one(
    `INSERT INTO push_batches (campaigns, client_tag, status) VALUES ($1::jsonb, $2, $3) RETURNING id`,
    [JSON.stringify(campaigns), tag, status]
  )).id;
}

const gather = (batchId, rows, db = pool) =>
  db.query(GATHER_INSERT, [batchId, rows.map((r) => r.id), rows.map((r) => r.email)]);

const MARK_SQL =
  `SELECT origin, origin_source, lead_created_at,
          round((extract(epoch FROM now() - lead_created_at) / 86400)::numeric, 3)::float8 AS age_days
     FROM push_items WHERE batch_id = $1 AND lead_id = $2`;
const mark = (batchId, leadId) => one(MARK_SQL, [batchId, leadId]);
const show = (m) => JSON.stringify(m && { origin: m.origin, source: m.origin_source, age_days: m.age_days });

// ── M. The migration ────────────────────────────────────────────────────────

async function partM() {
  section("M. Migration 152");
  const sig = async () => ({
    cols: await all(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'push_items'
          AND column_name IN ('origin', 'origin_source', 'lead_created_at') ORDER BY 1`
    ),
    trg: await one(
      `SELECT t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t
        WHERE t.tgrelid = 'public.push_items'::regclass AND t.tgname = 'trg_push_item_origin'`
    ),
    con: (await one(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.push_items'::regclass AND conname = 'push_items_origin_check'`
    ))?.def ?? null,
    others: (await one(
      `SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'public.push_items'::regclass AND NOT tgisinternal`
    )).n,
  });
  const s1 = await sig();
  check("push_items has origin and origin_source (text) and lead_created_at (timestamptz)",
    same(s1.cols, [
      { column_name: "lead_created_at", data_type: "timestamp with time zone" },
      { column_name: "origin", data_type: "text" },
      { column_name: "origin_source", data_type: "text" },
    ]), JSON.stringify(s1.cols));
  check("trg_push_item_origin: BEFORE INSERT, for each row, enabled, the only trigger on push_items",
    s1.trg?.enabled === "O" && s1.others === 1 &&
      /^CREATE TRIGGER trg_push_item_origin BEFORE INSERT ON public\.push_items FOR EACH ROW EXECUTE FUNCTION (public\.)?fn_push_item_origin\(\)$/.test(s1.trg?.def ?? ""),
    JSON.stringify(s1.trg));
  check("push_items_origin_check: NULL, 'new' or 'reused'",
    /^CHECK \(\(\(origin IS NULL\) OR \(origin = ANY \(ARRAY\['new'::text, 'reused'::text\]\)\)\)\)/.test(s1.con ?? ""), s1.con);
  const priv = await one(
    `SELECT has_function_privilege('anon', 'public.fn_push_item_origin()', 'EXECUTE') AS anon,
            has_function_privilege('authenticated', 'public.fn_push_item_origin()', 'EXECUTE') AS auth,
            p.proconfig, p.prosecdef
       FROM pg_proc p WHERE p.oid = 'public.fn_push_item_origin()'::regprocedure`
  );
  check("anon and authenticated cannot call fn_push_item_origin", priv && !priv.anon && !priv.auth, JSON.stringify(priv));
  check("fn_push_item_origin runs as the caller with no SET clause (with its EXCEPTION block, a SET search_path made the gather 5x slower)",
    priv && priv.proconfig === null && priv.prosecdef === false, JSON.stringify(priv));

  let again = null;
  try { await pool.query(readFileSync(MIGRATION, "utf8")); } catch (e) { again = e; }
  const s2 = await sig();
  check("152 applies again without an error and changes nothing", !again && same(s1, s2), again?.message ?? JSON.stringify(s2));

  const l = await lead("m-history", "AI Ark");
  const h = await all(`SELECT event_type FROM lead_history WHERE lead_id = $1`, [l.id]);
  check("a new lead gets one 'created' history entry (trg_lead_history_insert, which the 30 days read)",
    same(h, [{ event_type: "created" }]), JSON.stringify(h));

  const src = flat(readFileSync(WORKER, "utf8"));
  const uses = src.split(flat(GATHER_INSERT)).length - 1;
  const inserts = (src.match(/insert into push_items/gi) ?? []).length;
  check("the push worker writes push_items only with the statement part T runs (twice: the filters and selected-ids paths)",
    uses === 2 && inserts === 2, `${uses} use(s), ${inserts} insert(s)`);
}

// ── T. The trigger, case by case ────────────────────────────────────────────

async function partT() {
  section("T. The trigger, case by case (the gather's own insert statement)");
  const BT = await batch("processing");

  // The source.
  const src = {
    aiark: await lead("t-aiark", "AI Ark"),
    pipeline: await lead("t-pipeline", "Companies (AI Ark)"),
    api: await lead("t-api", "api:made-up-token"),
    upload: await lead("t-upload", null),
    bison: await lead("t-bison", "Email Bison"),
    bisonCase: await lead("t-bison-case", "  email BISON "),
  };
  const w1 = await gather(BT, Object.values(src));
  const m = {};
  for (const [k, l] of Object.entries(src)) m[k] = await mark(BT, l.id);
  check("(the six rows went in)", w1.rowCount === 6, String(w1.rowCount));
  check("a fresh AI Ark lead pushed for the first time: new, with its source and the time it entered the database",
    m.aiark?.origin === "new" && m.aiark.origin_source === "AI Ark" && m.aiark.age_days >= 0 && m.aiark.age_days < 0.01, show(m.aiark));
  check("a fresh lead from the companies pipeline, from the API, from an upload with no source: new",
    m.pipeline?.origin === "new" && m.pipeline.origin_source === "Companies (AI Ark)" &&
      m.api?.origin === "new" && m.api.origin_source === "api:made-up-token" &&
      m.upload?.origin === "new" && m.upload.origin_source === null,
    [m.pipeline, m.api, m.upload].map(show).join(" "));
  check("the Email Bison copy, in any case or spacing: reused, even when it just arrived",
    m.bison?.origin === "reused" && m.bison.origin_source === "Email Bison" && m.bison.age_days < 0.01 &&
      m.bisonCase?.origin === "reused",
    [m.bison, m.bisonCase].map(show).join(" "));

  // The 30 days, from the first 'created' history entry.
  const age = {
    d29: await lead("t-29d", "AI Ark", { history: 29 }),
    d31: await lead("t-31d", "AI Ark", { history: 31 }),
    csv: await lead("t-created-date", null, { createdAt: "2024-01-15T00:00:00Z" }),
    none: await lead("t-no-entry", "AI Ark", { history: "none" }),
    two: await lead("t-two-entries", "AI Ark", { secondCreated: 2 }),
    twoOld: await lead("t-two-entries-old", "AI Ark", { secondCreated: 45 }),
  };
  await gather(BT, Object.values(age));
  const a = {};
  for (const [k, l] of Object.entries(age)) a[k] = await mark(BT, l.id);
  check("in the database 29 days: new; 31 days: reused (with its entry time)",
    a.d29?.origin === "new" && a.d31?.origin === "reused" && Math.round(a.d31.age_days) === 31 && Math.round(a.d29.age_days) === 29,
    [a.d29, a.d31].map(show).join(" "));
  check("an upload whose Created Date set leads.created_at to 2024: new, by its history entry",
    a.csv?.origin === "new" && a.csv.age_days < 0.01, show(a.csv));
  check("no 'created' entry (a lead older than the history trigger): reused, entry time empty",
    a.none?.origin === "reused" && a.none.lead_created_at === null && a.none.origin_source === "AI Ark", show(a.none));
  check("two 'created' entries: the first counts (2 days back: new; 45 days back: reused)",
    a.two?.origin === "new" && Math.round(a.two.age_days) === 2 && a.twoOld?.origin === "reused" && Math.round(a.twoOld.age_days) === 45,
    [a.two, a.twoOld].map(show).join(" "));

  // Pushed before: the lead goes into another batch first, its row there set
  // to the status under test, then into BT.
  const before = [
    ["sent, in a finished batch", "complete", "sent", "reused"],
    ["sent, for another client", "complete", "sent", "reused", TAG2],
    ["sent, in a batch that errored later", "error", "sent", "reused"],
    ["waiting, in a batch still pushing", "processing", "pending", "reused"],
    ["being pushed", "processing", "pushing", "reused"],
    ["waiting, in a batch still gathering", "gathering", "pending", "reused"],
    ["waiting, in a batch that waits for scoring", "scoring", "pending", "reused"],
    ["failed", "complete", "failed", "new"],
    ["skipped", "complete", "skipped", "new"],
    ["waiting, in a batch that errored", "error", "pending", "new"],
    ["waiting, in a cancelled batch", "cancelled", "pending", "new"],
  ];
  for (const [i, [label, bStatus, iStatus, want, tag]] of before.entries()) {
    const l = await lead(`t-before-${i}`, "AI Ark");
    const other = await batch(bStatus, tag ?? TAG);
    await gather(other, [l]);
    const first = await mark(other, l.id);
    await pool.query(`UPDATE push_items SET status = $3 WHERE batch_id = $1 AND lead_id = $2`, [other, l.id, iStatus]);
    await gather(BT, [l]);
    const got = await mark(BT, l.id);
    check(`pushed before, ${label}: ${want} (its first row: new)`, got?.origin === want && first?.origin === "new", `${show(first)} -> ${show(got)}`);
  }

  // The same batch again: nothing written, and its own row never counts.
  const again = await gather(BT, [src.aiark]);
  const rows = await all(`SELECT origin FROM push_items WHERE batch_id = $1 AND lead_id = $2`, [BT, src.aiark.id]);
  check("the same lead into the same batch again: nothing written, its row stays new",
    again.rowCount === 0 && same(rows, [{ origin: "new" }]), `${again.rowCount} ${JSON.stringify(rows)}`);

  // A lead id with no lead.
  const ghost = { id: randomUUID(), email: `xq7-ghost-${RUN}@${HOST}` };
  const gw = await gather(BT, [ghost]);
  const g = await mark(BT, ghost.id);
  check("a lead id with no lead: the row goes in, unmarked",
    gw.rowCount === 1 && g && g.origin === null && g.origin_source === null && g.lead_created_at === null, show(g));

  // Values an insert brings are the trigger's to set.
  const forged = await lead("t-forged", "Email Bison");
  await pool.query(
    `INSERT INTO push_items (batch_id, lead_id, email, origin, origin_source, lead_created_at)
     VALUES ($1, $2, $3, 'new', 'AI Ark', now() - interval '400 days')`,
    [BT, forged.id, forged.email]
  );
  const f = await mark(BT, forged.id);
  check("values an insert brings are replaced: reused, Email Bison, its real entry time",
    f?.origin === "reused" && f.origin_source === "Email Bison" && f.age_days < 0.01, show(f));

  // The check.
  let code = null;
  try {
    await pool.query(`UPDATE push_items SET origin = 'maybe' WHERE batch_id = $1 AND lead_id = $2`, [BT, src.aiark.id]);
  } catch (e) { code = e.code; }
  check("the check refuses any other mark (23514)", code === "23514", String(code));

  // A read that fails: lead_history held by another transaction, the insert's
  // own lock_timeout runs out inside the trigger. The push row goes in anyway.
  const locked = await lead("t-locked", "AI Ark");
  const ca = await pool.connect();
  const cb = await pool.connect();
  let err = null;
  let during = null;
  let waited = 0;
  try {
    await cb.query("BEGIN");
    await cb.query("LOCK TABLE lead_history IN ACCESS EXCLUSIVE MODE");
    await ca.query("BEGIN");
    await ca.query("SET LOCAL lock_timeout = '300ms'");
    const t = Date.now();
    try { await gather(BT, [locked], ca); } catch (e) { err = e; }
    waited = Date.now() - t;
    if (!err) during = (await ca.query(MARK_SQL, [BT, locked.id])).rows[0] ?? null;
    await ca.query(err ? "ROLLBACK" : "COMMIT");
  } finally {
    await cb.query("ROLLBACK").catch(() => {});
    ca.release();
    cb.release();
  }
  const after = await mark(BT, locked.id);
  check("a read that fails (lead_history locked, lock_timeout): the push row still goes in, unmarked",
    !err && during && during.origin === null && during.origin_source === null && after && after.origin === null && waited >= 250,
    err?.message ?? `${show(during)} waited ${waited} ms`);

  // The time a 5,000-row chunk takes (GATHER_CHUNK in the worker).
  const many = await all(
    `INSERT INTO leads (${LEAD_COLS})
     SELECT 'xq7-bulk-' || g || '-' || $1 || '@' || $2, 'First' || g, 'Madeup', 'Owner', 'Xq7 bulk Co ' || g,
            'Phoenix', 'AZ', $2, 'US', 'resolved', 'personal', 'valid', 'AI Ark'
       FROM generate_series(1, 5000) g
     RETURNING id, email`,
    [RUN, HOST]
  );
  const B1 = await batch("processing");
  const B2 = await batch("processing");
  const B3 = await batch("processing");
  // Timed on a connection of its own that plans as production does: index
  // scans, which production's planner picks on its 27.6M push_items rows (read
  // 2026-12-11). The local tables are near empty when the plans are made, so
  // the local planner would read push_items whole for every row while the
  // chunk fills it, and the time would measure that instead of the trigger.
  const timer = new pg.Client({ connectionString: url });
  await timer.connect();
  let firstMs = null;
  let againMs = null;
  let offMs = null;
  let r1 = null;
  let r2 = null;
  try {
    await timer.query("SET enable_seqscan = off");
    let t = Date.now();
    r1 = await gather(B1, many, timer);
    firstMs = Date.now() - t;
    t = Date.now();
    r2 = await gather(B2, many, timer);
    againMs = Date.now() - t;
    // The same statement with the trigger off, rolled back: what the trigger costs.
    await timer.query("BEGIN");
    try {
      await timer.query("ALTER TABLE push_items DISABLE TRIGGER trg_push_item_origin");
      t = Date.now();
      await gather(B3, many, timer);
      offMs = Date.now() - t;
    } finally {
      await timer.query("ROLLBACK").catch(() => {});
    }
  } finally {
    await timer.end().catch(() => {});
  }
  const tallyOf = (b) => all(`SELECT origin, count(*)::int AS n FROM push_items WHERE batch_id = $1 GROUP BY 1 ORDER BY 1`, [b]);
  const c1 = await tallyOf(B1);
  const c2 = await tallyOf(B2);
  const on = await one(`SELECT tgenabled::text AS e FROM pg_trigger WHERE tgrelid = 'public.push_items'::regclass AND tgname = 'trg_push_item_origin'`);
  check("5,000 fresh pulls in one chunk: all new", r1?.rowCount === 5000 && same(c1, [{ origin: "new", n: 5000 }]), JSON.stringify(c1));
  check("the same 5,000 in a second batch while the first is still pushing: all reused",
    r2?.rowCount === 5000 && same(c2, [{ origin: "reused", n: 5000 }]), JSON.stringify(c2));
  // Measured locally with index plans: ~0.25 s with the trigger, ~0.08 s
  // without; the SET search_path version took 1.4-1.7 s. The bound scales
  // with the machine.
  const bound = offMs == null ? 0 : Math.max(1000, 6 * offMs);
  check(`a 5,000-row chunk: ${firstMs} ms with the trigger (${againMs} ms the second time), ${offMs} ms without; within ${bound} ms, and the trigger is back on`,
    offMs != null && firstMs <= bound && againMs <= bound && on?.e === "O", `${firstMs} / ${againMs} / ${offMs} ms, trigger ${on?.e}`);

  // Part W's worker must find none of these batches.
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY($1::text[])`, [[TAG, TAG2]]);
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

  const fresh = [
    await lead("w-aiark-1", "AI Ark"), await lead("w-aiark-2", "AI Ark"), await lead("w-pipeline", "Companies (AI Ark)"),
    await lead("w-upload", null), await lead("w-api", "api:made-up-token"),
  ];
  const old = [await lead("w-bison", "Email Bison"), await lead("w-old-pull", "AI Ark", { history: 45 }), await lead("w-no-entry", null, { history: "none" })];
  const ids = [...fresh, ...old].map((l) => l.id);
  const conds = (await one(`SELECT fn_client_eligibility_conditions($1) AS c`, [TAG])).c ?? [];
  const eligible = (await all(`SELECT l.id FROM leads l WHERE l.id = ANY($1::uuid[])${conds.length ? ` AND ${conds.join(" AND ")}` : ""}`, [ids])).length;
  check("(the made-up leads pass the made-up client's push-time conditions)", eligible === ids.length, `${eligible} of ${ids.length}`);

  writeFileSync(PLAN_FILE, JSON.stringify({ host: I1, firstId: 70_001 }));
  const wbatch = async (campaignId) => (await one(
    `INSERT INTO push_batches (campaigns, selected_ids, client_tag, status) VALUES ($1::jsonb, $2::uuid[], $3, 'pending') RETURNING id`,
    [JSON.stringify([{ id: campaignId, name: `${TAG}: Made-up main ${campaignId}`, instance_url: I1 }]), ids, TAG]
  )).id;
  const itemsOf = (b) => all(`SELECT lead_id, status, origin, origin_source FROM push_items WHERE batch_id = $1`, [b]);
  const want = new Map([...fresh.map((l) => [l.id, "new"]), ...old.map((l) => [l.id, "reused"])]);
  const attached = (step, id) => readLog().filter((e) => e.step === step && e.method === "POST" && e.path === `/api/campaigns/${id}/leads/attach-leads` && e.status === 200)
    .reduce((n, e) => n + (e.body?.lead_ids?.length ?? 0), 0);

  const W1 = await wbatch("971");
  const r1 = await drain("w1");
  const it1 = await itemsOf(W1);
  check("the worker ran and exited cleanly (first push)", r1.status === 0, r1.out.slice(-600));
  check("first push: all 8 gathered and sent, 8 attached in Bison", it1.length === 8 && it1.every((i) => i.status === "sent") && attached("w1", "971") === 8,
    JSON.stringify(it1.map((i) => i.status)));
  check("first push: the 5 fresh pulls new; the Email Bison copy, the 45-day-old pull and the lead with no entry reused",
    it1.length === 8 && it1.every((i) => want.get(i.lead_id) === i.origin), JSON.stringify(it1.map((i) => [i.origin_source, i.origin])));

  const W2 = await wbatch("972");
  const r2 = await drain("w2");
  const it2 = await itemsOf(W2);
  check("the worker ran and exited cleanly (second push)", r2.status === 0, r2.out.slice(-600));
  check("the same 8 pushed again to another campaign: all sent, all reused",
    it2.length === 8 && it2.every((i) => i.status === "sent" && i.origin === "reused") && attached("w2", "972") === 8,
    JSON.stringify(it2.map((i) => [i.status, i.origin])));
  const log = readLog();
  check("the worker reached only the made-up Bison", log.length > 0 && log.every((e) => e.host === I1 && e.status !== "refused"),
    JSON.stringify(log.filter((e) => e.host !== I1 || e.status === "refused").slice(0, 3)));
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(
    `SELECT to_regclass('public.push_items') AS p,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('public.push_items') AND tgname = 'trg_push_item_origin') AS t`
  );
  if (!reg?.p || !reg.t) {
    console.error("Refusing to run: migration 152 (trg_push_item_origin on push_items) is not applied to the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY($1::text[]) AND (name IS NULL OR name NOT LIKE 'Made-up xq7%')`, [[TAG, TAG2]]);
  if (clash.length) {
    console.error(`Refusing to run: client tag ${clash[0].tag} exists and is not this test's.`);
    process.exit(1);
  }
  let cleaned = false;
  try {
    await cleanup();
    await pool.query(
      `INSERT INTO client_tags (tag, b2b_instance, status, client_type, name) VALUES ($1, $2, 'Active', 'Cleaning', $3)`,
      [TAG, I1, "Made-up xq7 client"]
    );
    await partM();
    await partT();
    await partW();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = $1)::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE $2)::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = ANY($3::text[]))::int AS batches,
                (SELECT count(*) FROM push_items WHERE email LIKE $2)::int AS items`,
        [TAG, `xq7-%@${HOST}`, [TAG, TAG2]]
      );
      cleaned = left.tags === 0 && left.leads === 0 && left.batches === 0 && left.items === 0;
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call", parentRefused === 0, String(parentRefused));
      check("everything this test made is removed", cleaned, JSON.stringify(left));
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
