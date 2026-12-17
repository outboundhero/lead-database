#!/usr/bin/env node
// test-bounce-recovery-bison.mjs — scripts/bounce-recovery-bison.mjs and
// scripts/lib/bounce-recovery-bison.mjs against the LOCAL database only, with
// migrations 150, 151 and 154 applied (it applies 154, idempotent, and leaves
// it applied). Bison is a made-up stand-in: the script itself runs only dry
// runs and refusals (no Bison call), and the changes go through the library
// with a fake fetch. Made-up installs (brb-*.xxtest.example) and addresses
// (@brb-test.example) only; everything it writes is removed at the start and
// at the end, and the 'bounce_recovery' switch is put back as it was.
//
// Usage: DATABASE_URL=<local database> node scripts/test-bounce-recovery-bison.mjs
//
//   A. migration 154 twice, the new run kinds
//   B. the candidates and the breakdown (who is and isn't reset)
//   C. the script: dry run, and every refusal
//   D. the reset: each Bison answer, the log, the counts, a second run
//   E. the undo
//   F. the undo of only the contacts now 'out' (--only-out)
import path from "node:path";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { startRun } from "./lib/bounce-recovery.mjs";
import {
  BREAKDOWN_SQL, CANDIDATES_SQL, RESET_MAX, RESET_TO, UNDO_TO, bisonClient, bisonKeys, resetBison, undoBison, undoCandidates,
} from "./lib/bounce-recovery-bison.mjs";

const url = localDatabaseUrl();
const t = checker();
const { check, section } = t;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const A = "brb-a.xxtest.example";
const B = "brb-b.xxtest.example";
const DOM = "@brb-test.example";
const em = (n) => `${n}${DOM}`;
const pool = new pg.Pool({ connectionString: url, max: 3 });
const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
const DAY = 86_400_000;
const ago = (d) => new Date(Date.now() - d * DAY).toISOString();
const TTL = 90;

async function cleanup(firstRun) {
  await q(`DELETE FROM bounce_recovery_bison WHERE email LIKE '%${DOM}'`);
  if (firstRun !== undefined) {
    await q("DELETE FROM bounce_recovery_bison WHERE run_id > $1", [firstRun]);
    await q("DELETE FROM bounce_recovery_changes WHERE run_id > $1", [firstRun]);
    // Undo runs first: each names the run it undoes.
    await q("DELETE FROM bounce_recovery_runs WHERE id > $1 AND undo_of IS NOT NULL", [firstRun]);
    await q("DELETE FROM bounce_recovery_runs WHERE id > $1", [firstRun]);
  }
  await q("DELETE FROM bounce_recovery WHERE instance_url LIKE 'brb-%.xxtest.example'");
  await q(`DELETE FROM email_validations WHERE email LIKE '%${DOM}'`);
  await q(`DELETE FROM suppressed_emails WHERE email LIKE '%${DOM}'`);
}
function run(args) {
  const r = spawnSync(process.execPath, [path.join(HERE, "bounce-recovery-bison.mjs"), ...args], {
    env: { PATH: process.env.PATH, DATABASE_URL: url, VALIDATION_REVALIDATE_DAYS: String(TTL), EMAILBISON_KEYS: JSON.stringify({ [A]: "test-a", [B]: "test-b" }) },
    encoding: "utf8",
  });
  const out = r.stdout ?? "";
  let json = null;
  try {
    json = JSON.parse(out.slice(out.indexOf("{"), out.indexOf("\n}") + 2));
  } catch {
    /* reported by the checks */
  }
  return { code: r.status, out, err: r.stderr ?? "", json };
}
const setSwitch = (v) => q("UPDATE enrich_settings SET value = $1 WHERE key = 'bounce_recovery'", [v]);

// ── The made-up Bison ───────────────────────────────────────────────────────
// contacts: "<install>#<id>" -> { email, status, campaigns }; script: per contact, the answers to give first.
const bison = { contacts: new Map(), script: new Map(), calls: [], sleeps: [] };
const key = (dom, id) => `${dom}#${id}`;
async function fakeFetch(u, init) {
  const url = new URL(u);
  const dom = url.hostname;
  const m = /^\/api\/leads\/(\d+)(\/update-status)?$/.exec(url.pathname);
  bison.calls.push({ dom, method: init.method, path: url.pathname, body: init.body ?? null, auth: init.headers?.Authorization ?? null });
  const answer = (status, body) => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
  if (!m) return answer(404, { message: "no route" });
  const k = key(dom, m[1]);
  const queued = bison.script.get(k);
  const step = m[2] ? "patch" : "get";
  const c = bison.contacts.get(k);
  if (queued?.[step]?.length) {
    const s = queued[step].shift();
    if (typeof s === "number") return answer(s, s === 429 ? { message: "Too many requests" } : { message: `fake ${s}` });
    if (s === "drop") throw new TypeError("fetch failed");
    if (s?.status) {
      // A change Bison accepts takes effect even when its answer says nothing of it.
      if (step === "patch" && s.status === 200 && c) c.status = JSON.parse(init.body).status;
      return answer(s.status, s.body);
    }
  }
  if (!c) return answer(404, { message: "Not found" });
  if (m[2]) {
    c.status = JSON.parse(init.body).status;
    return answer(200, { data: { id: Number(m[1]), email: c.email, status: c.status } });
  }
  return answer(200, { data: { id: Number(m[1]), email: c.email, status: c.status, lead_campaign_data: c.campaigns ?? [] } });
}
const client = () =>
  bisonClient({ fetchImpl: fakeFetch, keys: { [A]: "test-a", [B]: "test-b" }, wait429Ms: 7, sleep: async (ms) => void bison.sleeps.push(ms) });

const [{ max: firstRun }] = await q("SELECT coalesce(max(id), 0)::bigint AS max FROM bounce_recovery_runs");
const [{ value: switchWas }] = await q("SELECT value FROM enrich_settings WHERE key = 'bounce_recovery'");
try {
  // ── A. Migration 154 ─────────────────────────────────────────────────────
  section("A. Migration 154");
  const file = readFileSync(path.join(HERE, "../supabase/migrations/154_bounce_recovery_bison.sql"), "utf8");
  await pool.query(file);
  await pool.query(file);
  const [tbl] = await q(`SELECT c.relrowsecurity AS rls, has_table_privilege('anon', c.oid, 'SELECT') AS anon, has_table_privilege('authenticated', c.oid, 'SELECT') AS auth
                           FROM pg_class c WHERE c.oid = 'public.bounce_recovery_bison'::regclass`);
  check("154 applies twice; its table is server-only (RLS on, nothing granted)", tbl?.rls === true && tbl.anon === false && tbl.auth === false, JSON.stringify(tbl));
  const kinds = await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'public.bounce_recovery_runs'::regclass AND conname IN ('bounce_recovery_runs_kind_check', 'bounce_recovery_runs_undo') ORDER BY conname`);
  check("the run kinds take bison_reset and bison_undo, and a bison_undo must name its run",
    kinds.length === 2 && /bison_reset/.test(kinds[0].d) && /bison_undo/.test(kinds[0].d) && /bison_undo/.test(kinds[1].d), JSON.stringify(kinds));
  let refusedUndo = false;
  try {
    await q("INSERT INTO bounce_recovery_runs (kind) VALUES ('bison_undo')");
  } catch (e) {
    refusedUndo = e.code === "23514";
  }
  check("... a bison_undo run with no run to undo is refused", refusedUndo);

  await cleanup(Number(firstRun));

  // ── Seed ────────────────────────────────────────────────────────────────
  // n, rows [install, bison id, verdict, class, bounced days ago, bison status], validation [status, days ago] or null
  const seed = [
    ["r1", [[A, 101, "policy", "recheck", 30, "bounced"], [B, 201, "sender", "recheck", 20, "bounced"]], ["valid", 60]], // our side, valid before the bounce, in TTL: both installs
    ["r2", [[A, 102, "sender", "recheck", 10, "bounced"]], ["valid", 5]], // valid after the bounce
    ["r3", [[A, 103, "unknown", "recheck", 10, "bounced"]], ["valid", 30]], // unclear, valid only before the bounce: not now
    ["r4", [[A, 104, "unknown", "recheck", 30, "bounced"]], ["valid", 5]], // unclear, valid after the bounce
    ["r5", [[A, 105, "policy", "recheck", 30, "bounced"]], ["invalid", 5]], // invalid: never
    ["r6", [[A, 106, "policy", "recheck", 30, "bounced"]], null], // not validated yet
    ["r7", [[A, 107, "hard", "out", 30, "bounced"]], ["valid", 5]], // out: never
    ["r8", [[A, 108, "policy", "recheck", 30, "bounced"]], ["valid", 5]], // never-contact: never
    ["r9", [[A, 109, "policy", "recheck", 30, "active"]], ["valid", 5]], // the scan didn't see it bounced: not touched
    ["r10", [[A, null, "policy", "recheck", 30, "bounced"]], ["valid", 5]], // no Bison id
    ["r11", [[A, 111, "policy", "recheck", 30, "bounced"]], ["valid", 120]], // our side, valid but older than the TTL
    ["s1", [[B, 301, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // in Bison: unsubscribed now
    ["s2", [[B, 302, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // in Bison: gone (404)
    ["s3", [[B, 303, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // in Bison: another address under that id
    ["s4", [[B, 304, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // Bison: 500 twice, then fine
    ["s5", [[B, 305, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // Bison: 429 once, then fine
    ["s6", [[B, 306, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // the change is refused (422)
    ["s7", [[B, 307, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // the change answers 200 with no status: read back
    ["s8", [[B, 308, "policy", "recheck", 40, "bounced"]], ["valid", 5]], // in sequence elsewhere
  ];
  for (const [n, rows, v] of seed) {
    for (const [inst, id, verdict, cls, days, bst] of rows) {
      await q(
        `INSERT INTO bounce_recovery (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, verdict, evidence, bison_status, address_class)
         VALUES ($1, $2, $3, $4, $5, $6, 'test', $7, $8)`,
        [inst, em(n), id, 1000 + (id ?? 0), ago(days), verdict, bst, cls]
      );
    }
    if (v) await q(`INSERT INTO email_validations (email, status, provider, validated_at) VALUES ($1, $2, 'reoon', $3)`, [em(n), v[0], ago(v[1])]);
  }
  await q(`INSERT INTO suppressed_emails (email, reason) VALUES ($1, 'test-bounce-recovery-bison')`, [em("r8")]);
  const fake = (inst, id, n, status = "bounced", campaigns = [{ campaign_id: 9, status: "bounced" }]) =>
    bison.contacts.set(key(inst, id), { email: em(n), status, campaigns });
  fake(A, 101, "r1");
  fake(B, 201, "r1");
  fake(A, 102, "r2");
  fake(A, 104, "r4");
  fake(B, 301, "s1", "unsubscribed");
  fake(B, 303, "someone-else");
  fake(B, 304, "s4");
  fake(B, 305, "s5");
  fake(B, 306, "s6");
  fake(B, 307, "s7");
  fake(B, 308, "s8", "bounced", [{ campaign_id: 9, status: "bounced" }, { campaign_id: 10, status: "in_sequence" }]);
  bison.script.set(key(B, 304), { get: [500, 500] });
  bison.script.set(key(B, 305), { get: [429] });
  bison.script.set(key(B, 306), { patch: [{ status: 422, body: { message: "status not allowed" } }] });
  bison.script.set(key(B, 307), { patch: [{ status: 200, body: { data: {} } }] });

  // ── B. Candidates ───────────────────────────────────────────────────────
  section("B. Who is reset");
  const cands = (await q(CANDIDATES_SQL, [TTL, null, 100])).filter((c) => c.email.endsWith(DOM));
  const names = cands.map((c) => `${c.email.split("@")[0]}@${c.instance_url[4]}`);
  const expect = ["r1@a", "r1@b", "r2@a", "r4@a", "s1@b", "s2@b", "s3@b", "s4@b", "s5@b", "s6@b", "s7@b", "s8@b"];
  check("valid now, not out, seen bounced with an id, not never-contact: those and only those",
    names.length === expect.length && expect.every((x) => names.includes(x)), JSON.stringify(names));
  check("our-side-only addresses first, then the unclear ones (r4 last)", names[names.length - 1] === "r4@a", JSON.stringify(names));
  check("one install only with --install", (await q(CANDIDATES_SQL, [TTL, A, 100])).filter((c) => c.email.endsWith(DOM)).every((c) => c.instance_url === A));
  const bd = Object.fromEntries((await q(BREAKDOWN_SQL, [TTL])).filter((r) => r.instance_url === A).map((r) => [r.bucket, r.n]));
  check("the breakdown names every reason: to reset 3 (r1, r2, r4), invalid, not validated, never-contact, no id, too old or from before the bounce",
    bd["to reset"] === 3 && bd["validated invalid"] === 1 && bd["not validated yet"] === 1 && bd["never-contact"] === 1 && bd["no Bison id"] === 1 &&
      bd["valid, but too old or from before the bounce"] === 2 && !("r7" in bd), JSON.stringify(bd));

  // ── C. The script ───────────────────────────────────────────────────────
  section("C. The script: dry run and refusals");
  await setSwitch({ enabled: false, flag_out: true, restore: true });
  const dry = run([]);
  check("a dry run counts and changes nothing (no Bison key needed, nothing logged)",
    dry.code === 0 && dry.json?.thisRun >= 12 && /dry run/.test(dry.out) && (await q(`SELECT count(*)::int AS n FROM bounce_recovery_bison WHERE email LIKE '%${DOM}'`))[0].n === 0,
    dry.out.slice(0, 400) + dry.err.slice(0, 300));
  const off = run(["--max", "5", "--commit"]);
  check("--commit with the switch off is refused", off.code === 1 && /switch is off/.test(off.err), off.err);
  await setSwitch({ enabled: true, flag_out: true, restore: true });
  const noKey = run(["--max", "5", "--commit"]);
  check("--commit with the switch on but bison_reset not true is refused", noKey.code === 1 && /bison_reset/.test(noKey.err), noKey.err);
  await setSwitch({ enabled: true, flag_out: true, restore: true, bison_reset: true });
  const noMax = run(["--commit"]);
  check("--commit without --max is refused", noMax.code === 1 && /needs --max/.test(noMax.err), noMax.err);
  const tooMany = run(["--max", String(RESET_MAX + 1), "--commit"]);
  check(`--max above ${RESET_MAX.toLocaleString("en-US")} is refused`, tooMany.code !== 0, tooMany.err);
  const badUndo = run(["--undo", String(Number(firstRun) + 999999), "--commit"]);
  check("--undo of a run that doesn't exist is refused", badUndo.code === 1 && /no run/.test(badUndo.err), badUndo.err);
  check("the refusals changed nothing", (await q(`SELECT count(*)::int AS n FROM bounce_recovery_bison WHERE email LIKE '%${DOM}'`))[0].n === 0);
  check("EMAILBISON_KEYS reads domains bare and lower case", bisonKeys(JSON.stringify({ "https://App.X.example/": " k " }))["app.x.example"] === "k");

  // ── D. The reset ────────────────────────────────────────────────────────
  section("D. The reset (fake Bison)");
  const run1 = await startRun(pool, "bison_reset", { test: true });
  const done = await resetBison(pool, run1, cands, { client: client(), paceMs: 0 });
  const log = Object.fromEntries(
    (await q(`SELECT email, instance_url, outcome, status_before, status_after, note FROM bounce_recovery_bison WHERE run_id = $1`, [run1])).map((r) => [
      `${r.email.split("@")[0]}@${r.instance_url[4]}`,
      r,
    ])
  );
  const patches = bison.calls.filter((c) => c.method === "PATCH");
  const patched = new Set(patches.map((c) => `${c.dom}#${c.path.split("/")[3]}`));
  check("bounced and the same address: changed to unverified on each install (r1 on both, r2, r4)",
    ["r1@a", "r1@b", "r2@a", "r4@a"].every((n) => log[n]?.outcome === "reset" && log[n].status_before === "bounced" && log[n].status_after === RESET_TO) &&
      bison.contacts.get(key(A, 101)).status === RESET_TO && bison.contacts.get(key(B, 201)).status === RESET_TO, JSON.stringify(log));
  check("unsubscribed in Bison: skipped, never changed (no PATCH)",
    log["s1@b"]?.outcome === "skipped" && log["s1@b"].status_before === "unsubscribed" && !patched.has(key(B, 301)) && bison.contacts.get(key(B, 301)).status === "unsubscribed");
  check("gone from Bison: logged gone", log["s2@b"]?.outcome === "gone");
  check("another address under that id: skipped, not changed", log["s3@b"]?.outcome === "skipped" && /another address/.test(log["s3@b"].note) && !patched.has(key(B, 303)));
  check("a 500 twice is tried again, then reset", log["s4@b"]?.outcome === "reset");
  check("a 429 waits (the wait asked for), then reset", log["s5@b"]?.outcome === "reset" && bison.sleeps.includes(7));
  check("a refused change is logged failed with Bison's reason, the contact still bounced",
    log["s6@b"]?.outcome === "failed" && /422/.test(log["s6@b"].note) && /status not allowed/.test(log["s6@b"].note) && bison.contacts.get(key(B, 306)).status === "bounced");
  check("a change answered with no status is read back and logged reset", log["s7@b"]?.outcome === "reset" && log["s7@b"].status_after === RESET_TO);
  check("in sequence in another campaign: reset, and the note says so", log["s8@b"]?.outcome === "reset" && /in sequence in 1 other/.test(log["s8@b"].note));
  check("the counts add up (8 reset, 2 skipped, 1 gone, 1 failed; 1 in sequence elsewhere)",
    done.reset === 8 && done.skipped === 2 && done.gone === 1 && done.failed === 1 && done.inSequenceElsewhere === 1 && done.perInstall[A]?.reset === 3, JSON.stringify(done));
  check("every call carried the install's own key", bison.calls.every((c) => c.auth === `Bearer ${c.dom === A ? "test-a" : "test-b"}`));
  check("only PATCH {status: unverified} was sent, one per contact changed or refused",
    patches.every((c) => JSON.parse(c.body).status === RESET_TO) && patches.length === 9, String(patches.length));
  const again = (await q(CANDIDATES_SQL, [TTL, null, 100])).filter((c) => c.email.endsWith(DOM)).map((c) => c.email.split("@")[0]);
  check("a second run takes only the failed contact again", again.length === 1 && again[0] === "s6", JSON.stringify(again));

  // ── E. The undo ─────────────────────────────────────────────────────────
  section("E. The undo (fake Bison)");
  bison.contacts.get(key(B, 304)).status = "verified"; // changed since the reset by someone else
  bison.contacts.delete(key(A, 102)); // deleted in Bison since
  const rows = await undoCandidates(pool, run1);
  check("the undo looks at every contact the run changed (8)", rows.length === 8, String(rows.length));
  const undoRun = await startRun(pool, "bison_undo", { test: true }, run1);
  bison.calls.length = 0;
  const undone = await undoBison(pool, undoRun, rows, { client: client(), paceMs: 0 });
  check("contacts still unverified are set to unsubscribed; one changed since is left alone; one gone is counted",
    undone.undone === 6 && undone.changedSince === 1 && undone.gone === 1 && bison.contacts.get(key(A, 101)).status === UNDO_TO &&
      bison.contacts.get(key(B, 304)).status === "verified", JSON.stringify(undone));
  check("only PATCH {status: unsubscribed} was sent by the undo",
    bison.calls.filter((c) => c.method === "PATCH").every((c) => JSON.parse(c.body).status === UNDO_TO));
  const marks = await q(`SELECT count(*) FILTER (WHERE undone_at IS NOT NULL AND undo_run_id = $2)::int AS undone, count(*) FILTER (WHERE undone_at IS NULL)::int AS open
                           FROM bounce_recovery_bison WHERE run_id = $1 AND outcome = 'reset'`, [run1, undoRun]);
  check("each undone contact is marked with the undo run; the other two stay open", marks[0].undone === 6 && marks[0].open === 2, JSON.stringify(marks));
  check("undoing again finds only the two left", (await undoCandidates(pool, run1)).length === 2);
  const undoDry = run(["--undo", String(run1)]);
  check("the script's undo dry run counts them and changes nothing", undoDry.code === 0 && undoDry.json?.contacts === 2 && /dry run/.test(undoDry.out), undoDry.out + undoDry.err);
  const wrongKind = run(["--undo", String(undoRun)]);
  check("undoing a run that is not a bison_reset run is refused", wrongKind.code === 1 && /not a bison_reset run/.test(wrongKind.err), wrongKind.err);

  // ── F. The undo of only the contacts now 'out' ──────────────────────────
  // A later read of older bounces can find a hard bounce for a contact a reset already brought back
  // (12-17: 277 of them). --only-out takes back just those; the rest of the run stays reset.
  section("F. The undo of only the contacts now 'out' (fake Bison)");
  const run3 = await startRun(pool, "bison_reset", { test: true });
  // n, the reset's install and Bison id, the Bison status now, the address's bounce_recovery rows [install, verdict, class]
  const later = [
    ["o1", A, 401, RESET_TO, [[A, "hard", "out"]]], // a hard bounce found later on the same install: taken back
    ["o2", B, 402, RESET_TO, [[B, "policy", "recheck"]]], // still only our side: stays reset
    ["o3", A, 403, RESET_TO, [[A, "policy", "recheck"], [B, "hard", "out"]]], // hard on ANOTHER install: taken back
    ["o4", B, 404, RESET_TO, []], // no bounce_recovery row at all: stays reset
    ["o5", A, 405, "verified", [[A, "hard", "out"]]], // out, but changed in Bison since: left alone, counted
  ];
  for (const [n, inst, id, now, rows] of later) {
    for (const [i, verdict, cls] of rows) {
      await q(
        `INSERT INTO bounce_recovery (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, verdict, evidence, bison_status, address_class)
         VALUES ($1, $2, $3, $4, $5, $6, 'test', 'bounced', $7)`,
        [i, em(n), i === inst ? id : null, 5000 + id, ago(400), verdict, cls]
      );
    }
    await q(
      `INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome, status_before, status_after)
       VALUES ($1, $2, $3, $4, 'reset', 'bounced', $5)`,
      [run3, inst, id, em(n), RESET_TO]
    );
    fake(inst, id, n, now);
  }
  const localsOf = (rs) => rs.map((r) => r.email.split("@")[0]).join(",");
  const all3 = await undoCandidates(pool, run3);
  const out3 = await undoCandidates(pool, run3, { onlyOut: true });
  check("without --only-out the undo still looks at every contact the run changed (5)", all3.length === 5, localsOf(all3));
  check("with --only-out: only the contacts whose address is out now, on any install (o1, o3, o5)", localsOf(out3) === "o1,o3,o5", localsOf(out3));
  const onlyDry = run(["--undo", String(run3), "--only-out"]);
  check("the script's --only-out dry run counts them, says so, and changes nothing",
    onlyDry.code === 0 && onlyDry.json?.contacts === 3 && onlyDry.json?.onlyOut === true &&
      /only the contacts now 'out'/.test(onlyDry.out) && /dry run/.test(onlyDry.out), onlyDry.out + onlyDry.err);
  const alone = run(["--only-out"]);
  check("--only-out without --undo is refused", alone.code === 1 && /--only-out goes with --undo/.test(alone.err), alone.err);
  const undoRun3 = await startRun(pool, "bison_undo", { test: true, onlyOut: true }, run3);
  bison.calls.length = 0;
  const undone3 = await undoBison(pool, undoRun3, out3, { client: client(), paceMs: 0 });
  check("o1 and o3 are set to unsubscribed; o5 (changed since) is left alone",
    undone3.undone === 2 && undone3.changedSince === 1 && bison.contacts.get(key(A, 401)).status === UNDO_TO &&
      bison.contacts.get(key(A, 403)).status === UNDO_TO && bison.contacts.get(key(A, 405)).status === "verified", JSON.stringify(undone3));
  check("the contacts not out stay as the reset left them (o2, o4 unverified; no call to their install)",
    bison.contacts.get(key(B, 402)).status === RESET_TO && bison.contacts.get(key(B, 404)).status === RESET_TO &&
      !bison.calls.some((c) => c.dom === B), JSON.stringify(bison.calls.map((c) => c.dom)));
  const marks3 = await q(`SELECT string_agg(split_part(email, '@', 1), ',' ORDER BY id) FILTER (WHERE undone_at IS NOT NULL AND undo_run_id = $2) AS undone,
                                 string_agg(split_part(email, '@', 1), ',' ORDER BY id) FILTER (WHERE undone_at IS NULL) AS open
                            FROM bounce_recovery_bison WHERE run_id = $1`, [run3, undoRun3]);
  check("the log marks o1 and o3 undone by that run; o2, o4, o5 stay open", marks3[0].undone === "o1,o3" && marks3[0].open === "o2,o4,o5", JSON.stringify(marks3));
  check("a second --only-out look finds only o5 (still out, still open)", localsOf(await undoCandidates(pool, run3, { onlyOut: true })) === "o5");
} catch (e) {
  check(`the run stopped: ${e?.stack ?? e}`, false);
} finally {
  await cleanup(Number(firstRun)).catch((e) => check(`cleanup: ${e.message}`, false));
  await setSwitch(switchWas);
  const left = await q(`SELECT (SELECT count(*) FROM bounce_recovery WHERE instance_url LIKE 'brb-%')::int AS br,
                               (SELECT count(*) FROM bounce_recovery_bison WHERE email LIKE '%${DOM}')::int AS log`);
  check("Z. everything made up is removed and the switch is back", left[0].br === 0 && left[0].log === 0 &&
    JSON.stringify((await q("SELECT value FROM enrich_settings WHERE key = 'bounce_recovery'"))[0].value) === JSON.stringify(switchWas));
  await pool.end();
}
console.log(`\n${t.passed} passed, ${t.failed} failed`);
process.exit(t.failed ? 1 : 0);
