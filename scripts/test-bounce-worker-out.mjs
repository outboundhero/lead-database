#!/usr/bin/env node
// test-bounce-worker-out.mjs — the bounce worker never un-bounces an address that is 'out' in bounce_recovery (a hard
// bounce on any install, any date): scripts/bounce-worker.mjs finalVerdict (pure) for every verdict, with and without
// 'out', and isOutAddress against the LOCAL database only (made-up addresses @bwo-test.example on made-up installs
// *.xxtest.example; removed at the start and at the end).
//
// Usage: DATABASE_URL=<local database> node scripts/test-bounce-worker-out.mjs
import pg from "pg";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { classifyBounce, finalVerdict, isOutAddress } from "./bounce-worker.mjs";

const t = checker();
const { check, section } = t;

section("A. What the worker writes (pure)");
for (const type of ["sender", "gateway", "group", "policy"]) {
  const free = finalVerdict(type, "ndr text", false);
  check(`${type}, address not out: un-bounced as before`,
    free.type === type && free.isBounced === false && free.keptOut === false && free.reason === "ndr text", JSON.stringify(free));
  const out = finalVerdict(type, "ndr text", true);
  check(`${type}, address out: kept bounced, written as hard, and the reason says why`,
    out.type === "hard" && out.isBounced === true && out.keptOut === true && out.reason.includes(`read as ${type}`) &&
      out.reason.endsWith("ndr text"), JSON.stringify(out));
}
for (const type of ["hard", "unknown"]) {
  for (const isOut of [false, true]) {
    const v = finalVerdict(type, "x", isOut);
    check(`${type}, out=${isOut}: stays bounced, as it was`, v.type === type && v.isBounced === true && v.keptOut === false && v.reason === "x", JSON.stringify(v));
  }
}
check("classifyBounce is still exported (the Clay loader and the recovery load import it)", typeof classifyBounce === "function");

section("B. Whether an address is out (local database)");
const pool = new pg.Pool({ connectionString: localDatabaseUrl(), max: 2 });
const DOM = "@bwo-test.example";
const cleanup = () => pool.query(`DELETE FROM bounce_recovery WHERE email LIKE '%${DOM}'`);
try {
  await cleanup();
  const add = (email, cls, inst) =>
    pool.query(
      `INSERT INTO bounce_recovery (instance_url, email, last_reply_id, last_bounced_at, verdict, address_class)
       VALUES ($1, $2, 1, now(), $3, $4)`,
      [inst, email, cls === "out" ? "hard" : "sender", cls]
    );
  await add(`out1${DOM}`, "out", "bwo-a.xxtest.example");
  await add(`re1${DOM}`, "recheck", "bwo-a.xxtest.example");
  await add(`mix1${DOM}`, "recheck", "bwo-a.xxtest.example");
  await add(`mix1${DOM}`, "out", "bwo-b.xxtest.example");
  const c = await pool.connect();
  try {
    check("an address 'out' on its install is out", (await isOutAddress(c, `out1${DOM}`)) === true);
    check("the same address written in capitals is out (lower-cased before the look-up)", (await isOutAddress(c, `OUT1${DOM.toUpperCase()}`)) === true);
    check("an address that is only 'recheck' is not out", (await isOutAddress(c, `re1${DOM}`)) === false);
    check("'recheck' on one install and 'out' on another: out (a hard bounce anywhere)", (await isOutAddress(c, `mix1${DOM}`)) === true);
    check("an address with no bounce_recovery row is not out", (await isOutAddress(c, `none${DOM}`)) === false);
  } finally {
    c.release();
  }
} catch (e) {
  check(`the run stopped: ${e?.stack ?? e}`, false);
} finally {
  await cleanup().catch((e) => check(`cleanup: ${e.message}`, false));
  const [{ n }] = (await pool.query(`SELECT count(*)::int AS n FROM bounce_recovery WHERE email LIKE '%${DOM}'`)).rows;
  check("Z. everything made up is removed", n === 0, String(n));
  await pool.end();
}
console.log(`\n${t.passed} passed, ${t.failed} failed`);
process.exit(t.failed ? 1 : 0);
