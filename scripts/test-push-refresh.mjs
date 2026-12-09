#!/usr/bin/env node
// The push worker's counter refresh (refreshActiveBatches in
// scripts/push-worker.mjs). Gathering and processing batches are recounted on
// every pass. A cancelled batch is recounted only while it is unfinished and
// for CANCEL_RECOUNT_MIN after it is marked finished, then left alone. Until
// 2026-12-09 every cancelled batch was recounted on every pass, forever (139
// finished ones, 327,585 items re-read about once a minute).
//
// LOCAL DATABASE ONLY. Everything runs in ONE transaction that is rolled back,
// so nothing is left behind: made-up batches for XQ9A with made-up items
// (push_items.lead_id has no foreign key). A rewritten row is spotted by its
// ctid, which changes on every UPDATE (timestamps do not move inside one
// transaction).
//
//   node --env-file=.env.local scripts/test-push-refresh.mjs
//
// Run it under the shared local-database lock.
//
//   P. the statements as the push worker writes them
//   C. the refresh on crafted batches: every state, both sides of the window
//   N. nothing left behind

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";

const url = localDatabaseUrl();
const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const TAG = "XQ9A";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── P. The statements as the push worker writes them ────────────────────────
section("P. The push worker's housekeeping statements");
const source = readFileSync(fileURLToPath(new URL("./push-worker.mjs", import.meta.url)), "utf8");
const body = /async function refreshActiveBatches\(\) \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
const queries = [...body.matchAll(/await pool\.query\(\s*`([\s\S]*?)`/g)].map((m) => m[1]);
const REFRESH = queries.find((q) => q.includes("processed = s.processed")) ?? "";
const windowMatch = /const CANCEL_RECOUNT_MIN = Math\.max\((\d+), 2 \* STALE_MIN \+ 10\);/.exec(source);
const WINDOW = Number(windowMatch?.[1]); // minutes; 120 at the default STALE_MIN of 30

check("refreshActiveBatches has its three statements, the skip of a cancelled batch's queued items first (test-share-gaps reads it there)",
  queries.length === 3 && /set status = 'skipped', error = 'batch cancelled'/.test(queries[0]), String(queries.length));
check("the counter refresh counts a cancelled batch only while unfinished or within the window, in both of its WHERE clauses",
  REFRESH.split("($1 || ' minutes')::interval").length === 3 &&
    /status in \('gathering','processing'\)\s+or \(status = 'cancelled'/.test(REFRESH) &&
    /b\.status in \('gathering','processing'\)\s+or \(b\.status = 'cancelled'/.test(REFRESH) &&
    !REFRESH.includes("'gathering','processing','cancelled'"),
  REFRESH.slice(0, 200));
check("... and is sent the window as its one parameter",
  /\)\)\)`,\s*\[CANCEL_RECOUNT_MIN\]\s*\);/.test(body));
check("the window is 2 hours, or longer when STALE_MIN is raised", WINDOW === 120, String(WINDOW));

// ── C. The refresh on crafted batches ───────────────────────────────────────
const client = new pg.Client({ connectionString: url });
await client.connect();
let leftBehind = null;
try {
  await client.query("BEGIN");
  const before = await client.query(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = $1`, [TAG]);
  check("(no XQ9A batch was in the local database before the run)", before.rows[0].n === 0, JSON.stringify(before.rows[0]));

  /** A made-up batch with stored counters and items; completedAgo in minutes (null = not finished). */
  async function batch(name, { status, completedAgo = null, stored = 0, items = [] }) {
    const { rows: [b] } = await client.query(
      `INSERT INTO push_batches (campaigns, client_tag, status, total, processed, sent, failed, skipped, completed_at, error)
       VALUES ('[]'::jsonb, $1, $2, $3, $4, $4, $4, $4,
               CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(mins => $5::int) END, $6)
       RETURNING id`,
      [TAG, status, items.length, stored, completedAgo, `xq9 made-up ${name}`]
    );
    for (const [i, st] of items.entries()) {
      await client.query(
        `INSERT INTO push_items (batch_id, lead_id, email, status) VALUES ($1, $2, $3, $4)`,
        [b.id, randomUUID(), `xq9-${name}-${i}@xq9.xxtest.example`, st]
      );
    }
    return b.id;
  }
  const B = {
    old: await batch("old", { status: "cancelled", completedAgo: 180, items: ["sent", "skipped", "skipped"] }),
    edgeOut: await batch("edge-out", { status: "cancelled", completedAgo: WINDOW + 5, items: ["sent"] }),
    edgeIn: await batch("edge-in", { status: "cancelled", completedAgo: WINDOW - 5, items: ["sent", "skipped"] }),
    just: await batch("just", { status: "cancelled", completedAgo: 0, items: ["sent", "skipped"] }),
    open: await batch("open", { status: "cancelled", stored: 9, items: ["pushing"] }),
    proc: await batch("proc", { status: "processing", items: ["sent", "sent"] }),
    gath: await batch("gath", { status: "gathering", items: ["pending"] }),
  };
  const ids = Object.values(B);
  const read = async () => Object.fromEntries((await client.query(
    `SELECT id, ctid::text AS ctid, status, processed, sent, failed, skipped, completed_at IS NOT NULL AS finished
       FROM push_batches WHERE id = ANY($1::uuid[])`, [ids])).rows.map((r) => [r.id, r]));
  const r0 = await read();

  await client.query(REFRESH, [WINDOW]);
  const r1 = await read();
  const counters = (r) => [r.processed, r.sent, r.failed, r.skipped];

  section("C. The refresh on crafted batches");
  check("a cancelled batch finished 3 hours ago is left alone: not rewritten, its stored counters kept",
    r1[B.old].ctid === r0[B.old].ctid && same(counters(r1[B.old]), [0, 0, 0, 0]), JSON.stringify([r0[B.old], r1[B.old]]));
  check("... so is one finished just past the window",
    r1[B.edgeOut].ctid === r0[B.edgeOut].ctid && same(counters(r1[B.edgeOut]), [0, 0, 0, 0]), JSON.stringify(r1[B.edgeOut]));
  check("a cancelled batch finished just inside the window is recounted (1 sent, 1 skipped)",
    r1[B.edgeIn].ctid !== r0[B.edgeIn].ctid && same(counters(r1[B.edgeIn]), [2, 1, 0, 1]), JSON.stringify(r1[B.edgeIn]));
  check("one cancelled on the Exports page this minute (finished at once) is recounted: its final skipped counts land",
    same(counters(r1[B.just]), [2, 1, 0, 1]) && r1[B.just].status === "cancelled", JSON.stringify(r1[B.just]));
  check("an unfinished cancelled batch is recounted (an item still pushing counts as not processed)",
    same(counters(r1[B.open]), [0, 0, 0, 0]) && r1[B.open].finished === false, JSON.stringify(r1[B.open]));
  check("a processing batch with nothing left is recounted and completes",
    same(counters(r1[B.proc]), [2, 2, 0, 0]) && r1[B.proc].status === "complete" && r1[B.proc].finished === true, JSON.stringify(r1[B.proc]));
  check("a gathering batch is recounted and stays gathering",
    same(counters(r1[B.gath]), [0, 0, 0, 0]) && r1[B.gath].status === "gathering", JSON.stringify(r1[B.gath]));

  const r2 = (await client.query(REFRESH, [WINDOW]), await read());
  check("a second pass still leaves the finished cancelled batches alone",
    r2[B.old].ctid === r0[B.old].ctid && r2[B.edgeOut].ctid === r0[B.edgeOut].ctid, JSON.stringify([r2[B.old].ctid, r2[B.edgeOut].ctid]));
} catch (e) {
  check("the run finished without an exception", false, e?.stack ?? String(e));
} finally {
  try {
    await client.query("ROLLBACK");
    const { rows: [left] } = await client.query(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = $1`, [TAG]);
    leftBehind = left.n;
  } catch (e) {
    console.error("rollback failed:", e?.message ?? e);
  }
  await client.end().catch(() => {});
}

section("N. Nothing left behind");
check("the transaction was rolled back: no XQ9A batch is left", leftBehind === 0, String(leftBehind));

console.log(`\n${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(counts.failed === 0 && leftBehind === 0 ? 0 : 1);
