#!/usr/bin/env node
// test-bounce-recovery-apply.mjs — scripts/bounce-recovery-recheck.mjs and
// scripts/bounce-recovery-apply.mjs (incl. --undo) against the LOCAL database
// only, with migrations 150 and 151 applied. Made-up installs
// (bra-*.xxtest.example) and addresses (@bra-test.example) only; everything it
// writes is removed at the start and at the end, and the 'bounce_recovery'
// switch is put back as it was.
//
// Usage: DATABASE_URL=<local database> node scripts/test-bounce-recovery-apply.mjs
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { ADDRESSES_SQL, recheckPick } from "./lib/bounce-recovery.mjs";

const url = localDatabaseUrl();
const t = checker();
const { check, section } = t;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const A = "bra-a.xxtest.example";
const B = "bra-b.xxtest.example";
const DOM = "@bra-test.example";
const em = (n) => `${n}${DOM}`;
const pool = new pg.Pool({ connectionString: url, max: 2 });
const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
const DAY = 86_400_000;
const ago = (d) => new Date(Date.now() - d * DAY).toISOString();

async function cleanup(firstRun) {
  await q(`DELETE FROM bounce_recovery_changes WHERE email LIKE '%${DOM}'`);
  if (firstRun !== undefined) {
    await q("DELETE FROM bounce_recovery_changes WHERE run_id > $1", [firstRun]);
    await q("DELETE FROM bounce_recovery_runs WHERE id > $1", [firstRun]);
  }
  await q("DELETE FROM bounce_recovery WHERE instance_url LIKE 'bra-%.xxtest.example'");
  await q(`DELETE FROM leads WHERE email LIKE '%${DOM}'`);
  await q(`DELETE FROM email_validations WHERE email LIKE '%${DOM}'`);
  await q(`DELETE FROM validation_queue WHERE email LIKE '%${DOM}'`);
  await q(`DELETE FROM suppressed_emails WHERE email LIKE '%${DOM}'`);
}
function run(script, args) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    env: { PATH: process.env.PATH, DATABASE_URL: url, VALIDATION_REVALIDATE_DAYS: "90" },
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
const sortKeys = (o) => JSON.stringify(Object.fromEntries(Object.entries(o ?? {}).sort(([p], [r]) => (p < r ? -1 : p > r ? 1 : 0))));
const lead = async (n) => (await q(`SELECT is_bounced, bounce_type, bounce_reason, bounced_at, bounce_checked_at, bounce_source, is_suppressed FROM leads WHERE email = $1`, [em(n)]))[0];

const [{ max: firstRun }] = await q("SELECT coalesce(max(id), 0)::bigint AS max FROM bounce_recovery_runs");
const [{ value: switchWas }] = await q("SELECT value FROM enrich_settings WHERE key = 'bounce_recovery'");
try {
  await cleanup(Number(firstRun));

  // ─── Seed ──────────────────────────────────────────────────────────────────
  // n, rows [install, verdict, class, bounced days ago, bison status], lead (or null), validation [status, days ago] (or null)
  const B30 = ago(30);
  const seed = [
    ["e1", [[A, "hard", "out", 30, "bounced"], [B, "policy", "out", 20, "bounced"]], { b: false }, null],
    ["e2", [[A, "sender", "recheck", 30, "bounced"]], { b: true }, ["valid", 60]],
    ["e3", [[A, "unknown", "recheck", 30, "bounced"]], { b: true }, ["valid", 60]],
    ["e4", [[A, "unknown", "recheck", 30, "bounced"]], { b: true, type: "unknown" }, ["valid", 10]],
    ["e5", [[A, "gateway", "recheck", 30, "bounced"]], { b: true }, ["invalid", 10]],
    ["e6", [[A, "policy", "recheck", 30, "bounced"]], { b: true }, null],
    ["e7", [[A, "sender", "recheck", 30, "bounced"]], { b: true, type: "hard" }, ["valid", 10]],
    ["e8", [[A, "hard", "out", 30, "bounced"]], { b: false, never: true }, null],
    ["e9", [[A, "hard", "out", 30, "bounced"]], { b: true, type: "hard" }, null],
    ["e10", [[A, "sender", "recheck", 30, "bounced"]], null, null],
    ["e11", [[A, "gateway", "recheck", 30, "bounced"]], { b: true }, ["catch_all", 10]],
    ["e12", [[A, "sender", "recheck", 30, "unverified"]], { b: false }, null],
    ["e13", [[A, "policy", "recheck", 30, "bounced"]], { b: true }, ["valid", 120]],
    ["e14", [[A, "sender", "recheck", 30, "bounced"]], { b: true }, null],
    ["e15", [[A, "sender", "recheck", 40, "bounced"], [B, "unknown", "recheck", 20, "bounced"]], { b: true }, ["valid", 35]],
    ["e16", [[A, "sender", "recheck", 30, "bounced"]], { b: true, never: true }, null],
  ];
  let reply = 1000;
  for (const [n, rows, L, v] of seed) {
    for (const [inst, verdict, cls, d, ls] of rows) {
      await q(
        `INSERT INTO bounce_recovery (instance_url, email, last_reply_id, last_bounced_at, verdict, evidence, bison_status, address_class)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [inst, em(n), reply++, ago(d), verdict, `${verdict} evidence for ${n}`, ls, cls]
      );
    }
    if (L?.never) await q("INSERT INTO suppressed_emails (email, reason) VALUES ($1, 'test')", [em(n)]);
    if (L) {
      await q(
        `INSERT INTO leads (email, is_bounced, bounce_type, bounce_source, bounced_at) VALUES ($1, $2, $3, $4, $5)`,
        [em(n), L.b, L.type ?? null, L.b ? "emailbison_csv" : null, L.b ? B30 : null]
      );
    }
    if (v) await q("INSERT INTO email_validations (email, status, validated_at) VALUES ($1, $2, $3)", [em(n), v[0], ago(v[1])]);
  }
  await q("INSERT INTO validation_queue (email, priority, source) VALUES ($1, 3, 'requeue')", [em("e14")]);
  const supp = await lead("e8");
  check("setup: the never-contact trigger marked e8", supp?.is_suppressed === true);

  // ─── Re-check ──────────────────────────────────────────────────────────────
  section("re-check: dry run");
  await setSwitch({ enabled: false });
  const rd = run("bounce-recovery-recheck.mjs", []);
  check("dry run exits 0 with the switch off", rd.code === 0, rd.err);
  const B_ = rd.json?.addresses ?? {};
  const want = {
    "to queue": 3,
    "waiting: last result predates the bounce": 2,
    "validated in the last 90 days": 1,
    "validated after the bounce": 4,
    "already queued": 1,
    "nothing to unlock": 1,
    "never-contact": 1,
  };
  for (const [k, n] of Object.entries(want)) check(`bucket "${k}" = ${n}`, B_[k] === n, JSON.stringify(B_));
  check("no other buckets", Object.keys(B_).length === Object.keys(want).length, JSON.stringify(B_));
  check("would queue 3 (the max is 20,000)", rd.json?.wouldQueue === 3);
  check("dry run queued nothing", (await q(`SELECT 1 FROM validation_queue WHERE email LIKE '%${DOM}' AND source = 'bounce-recovery'`)).length === 0);
  const rm = run("bounce-recovery-recheck.mjs", ["--max", "1"]);
  check("--max 1 would queue just 1", rm.json?.wouldQueue === 1, rm.out.slice(0, 300));
  check("the default slice (10,000) reads the 16 addresses in one go", rd.json?.slice === 10000 && rd.json?.slices === 1, JSON.stringify(rd.json));
  const rs = run("bounce-recovery-recheck.mjs", ["--slice", "1"]);
  check("--slice 1 reads one address at a time: 16 slices", rs.code === 0 && rs.json?.slices === 16, rs.err || rs.out.slice(0, 300));
  check("--slice 1 gives the same breakdown and count", sortKeys(rs.json?.addresses) === sortKeys(B_) && rs.json?.wouldQueue === rd.json?.wouldQueue, JSON.stringify(rs.json?.addresses));
  const r0 = run("bounce-recovery-recheck.mjs", ["--slice", "0"]);
  check("--slice 0 is refused", r0.code === 1 && /--slice must be a whole number from 1 to 200000/.test(r0.err), r0.err.slice(0, 300));

  section("re-check: --commit");
  const rOff = run("bounce-recovery-recheck.mjs", ["--commit"]);
  check("refused while the switch is off", rOff.code === 1 && /switch is off/.test(rOff.err), rOff.err);
  await setSwitch({ enabled: true });
  const rc = run("bounce-recovery-recheck.mjs", ["--commit"]);
  check("queues with the switch on", rc.code === 0, rc.err || rc.out.slice(-300));
  const queued = await q(`SELECT email, priority, source FROM validation_queue WHERE email LIKE '%${DOM}' ORDER BY email`);
  const qs = Object.fromEntries(queued.map((x) => [x.email.split("@")[0], `${x.priority}/${x.source}`]));
  check("e6, e10 and e13 queued at priority 2", qs.e6 === "2/bounce-recovery" && qs.e10 === "2/bounce-recovery" && qs.e13 === "2/bounce-recovery", JSON.stringify(qs));
  check("e14 left as it was queued", qs.e14 === "3/requeue", JSON.stringify(qs));
  check("nothing else queued", queued.length === 4, JSON.stringify(qs));
  const [rrun] = await q("SELECT kind, status, counts FROM bounce_recovery_runs WHERE id > $1 AND kind = 'recheck' ORDER BY id DESC LIMIT 1", [firstRun]);
  check("the run is logged", rrun?.status === "done" && rrun?.counts?.queuedNow === 3, JSON.stringify(rrun));
  const r2 = run("bounce-recovery-recheck.mjs", []);
  check("a second look finds them already queued", r2.json?.addresses?.["already queued"] === 4 && r2.json?.wouldQueue === 0, JSON.stringify(r2.json?.addresses));
  await q(`DELETE FROM validation_queue WHERE email LIKE '%${DOM}' AND source = 'bounce-recovery'`);

  section("re-check: slices give what one read gave");
  // The one read over every address that the slices replaced (2026-12-18), kept here as the reference.
  const ONE_READ = `
    WITH a AS (${ADDRESSES_SQL}),
    x AS (
      SELECT a.*,
             l.is_bounced AS lead_bounced,
             v.status AS v_status, v.validated_at AS v_at,
             EXISTS (SELECT 1 FROM validation_queue q WHERE q.email = a.email) AS queued,
             EXISTS (SELECT 1 FROM suppressed_emails s WHERE s.email = a.email) AS never_contact
        FROM a
        LEFT JOIN leads l ON l.email = a.email
        LEFT JOIN email_validations v ON v.email = a.email
       WHERE NOT a.is_out
    ),
    y AS (
      SELECT x.*,
             CASE
               WHEN never_contact THEN 'never-contact'
               WHEN NOT (coalesce(lead_bounced, false) OR bounced_in_bison) THEN 'nothing to unlock'
               WHEN v_at > now() - make_interval(days => $1) AND v_at > last_bounced_at THEN 'validated after the bounce'
               WHEN v_at > now() - make_interval(days => $1) AND our_side_only THEN 'validated in the last ' || $1 || ' days'
               WHEN v_at > now() - make_interval(days => $1) THEN 'waiting: last result predates the bounce'
               WHEN queued THEN 'already queued'
               ELSE 'to queue'
             END AS bucket
        FROM x
    )`;
  // Ties: e17-e20 bounced at the very same moment, e17/e18 on our side only, e19/e20 not, so the email decides.
  const T0 = ago(25);
  const ties = [["e17", [[A, "sender"]]], ["e18", [[A, "policy"]]], ["e19", [[A, "unknown"]]], ["e20", [[A, "sender"], [B, "unknown"]]]];
  for (const [n, rows] of ties) {
    for (const [inst, verdict] of rows) {
      await q(
        `INSERT INTO bounce_recovery (instance_url, email, last_reply_id, last_bounced_at, verdict, evidence, bison_status, address_class)
         VALUES ($1, $2, $3, $4, $5, $6, 'bounced', 'recheck')`,
        [inst, em(n), reply++, T0, verdict, `${verdict} evidence for ${n}`]
      );
    }
  }
  const oneSummary = Object.fromEntries((await q(`${ONE_READ} SELECT bucket, count(*)::int AS n FROM y GROUP BY 1 ORDER BY 1`, [90])).map((r) => [r.bucket, r.n]));
  const onePick = async (max) =>
    (await q(`${ONE_READ} SELECT email FROM y WHERE bucket = 'to queue' ORDER BY our_side_only DESC, last_bounced_at DESC, email LIMIT $2`, [90, max])).map((r) => r.email);
  const all = await onePick(100);
  check("the reference: 7 to queue, newest our-side first, ties by email", JSON.stringify(all) === JSON.stringify(["e17", "e18", "e13", "e10", "e6", "e19", "e20"].map(em)), JSON.stringify(all));
  let same = 0;
  const differ = [];
  for (const max of [1, 2, 3, 5, 100]) {
    const want = await onePick(max);
    for (const slice of [1, 2, 3, 4, 10000]) {
      const got = await recheckPick(pool, { max, slice, ttlDays: 90 });
      if (sortKeys(got.summary) === sortKeys(oneSummary) && JSON.stringify(got.picked) === JSON.stringify(want)) same++;
      else differ.push(`max ${max}, slice ${slice}: ${JSON.stringify(got.picked)} ${sortKeys(got.summary)}`);
    }
  }
  check("25 slice and max pairs give the one read's breakdown and list, in its order", same === 25, differ.slice(0, 2).join(" | "));
  const s3 = await recheckPick(pool, { max: 100, slice: 3, ttlDays: 90 });
  check("slices of 3 over 20 addresses: 7 reads, 20 read", s3.slices === 7 && s3.read === 20, JSON.stringify({ slices: s3.slices, read: s3.read }));
  await q("DELETE FROM bounce_recovery WHERE email = ANY($1)", [ties.map(([n]) => em(n))]);

  // ─── Apply ─────────────────────────────────────────────────────────────────
  section("apply: dry run");
  await setSwitch({ enabled: false });
  const ad = run("bounce-recovery-apply.mjs", []);
  check("dry run exits 0 with the switch off", ad.code === 0, ad.err);
  const out = ad.json?.breakdown?.out ?? {};
  check("out: 1 to flag, 1 never-contact, 1 already marked", out["to flag"] === 1 && out["never-contact"] === 1 && out["already marked bounced"] === 1, JSON.stringify(out));
  const bk = ad.json?.breakdown?.bouncedInOurDatabaseNotOut ?? {};
  const wantBack = {
    "to restore": 2,
    "valid, but from before the bounce (no clear reason)": 2,
    "validated invalid": 1,
    "not validated yet": 2,
    "an older check called it hard": 1,
    "validated catch_all": 1,
    "valid, but older than 90 days": 1,
    "never-contact": 1,
  };
  for (const [k, n] of Object.entries(wantBack)) check(`bounced lead bucket "${k}" = ${n}`, bk[k] === n, JSON.stringify(bk));
  check("candidates: 1 to flag, 2 to restore", ad.json?.candidates?.flag_out === 1 && ad.json?.candidates?.restore === 2, JSON.stringify(ad.json?.candidates));
  const e1Before = await lead("e1");
  check("dry run changed nothing", e1Before?.is_bounced === false && (await q("SELECT 1 FROM bounce_recovery_changes WHERE run_id > $1", [firstRun])).length === 0);

  section("apply: --commit");
  const aOff = run("bounce-recovery-apply.mjs", ["--commit"]);
  check("refused while the switch is off", aOff.code === 1 && /switch is off/.test(aOff.err), aOff.err);
  await setSwitch({ enabled: true, restore: false });
  const aNoRestore = run("bounce-recovery-apply.mjs", ["--commit"]);
  check("refused when the switch has restore off", aNoRestore.code === 1 && /restore turned off/.test(aNoRestore.err), aNoRestore.err);
  await setSwitch({ enabled: true });
  const ac = run("bounce-recovery-apply.mjs", ["--commit", "--pace", "0"]);
  check("apply exits 0", ac.code === 0, ac.err || ac.out.slice(-400));
  const applyRun = Number((ac.out.match(/run (\d+): flagged 1, restored 2/) ?? [])[1]);
  check("flagged 1, restored 2", Number.isInteger(applyRun), ac.out.slice(-300));
  const e1 = await lead("e1");
  check("e1 flagged: bounced, hard, from this scan", e1?.is_bounced === true && e1?.bounce_type === "hard" && e1?.bounce_source === "bison_folder_scan", JSON.stringify(e1));
  check("e1's bounce date = its newest bounce (20 days ago, on B)", Math.abs(new Date(e1?.bounced_at) - (Date.now() - 20 * DAY)) < 60_000, String(e1?.bounced_at));
  check("e1's reason names the evidence", /hard evidence for e1/.test(e1?.bounce_reason ?? ""), e1?.bounce_reason);
  const e2 = await lead("e2");
  check("e2 restored: not bounced, verdict sender, source kept", e2?.is_bounced === false && e2?.bounce_type === "sender" && e2?.bounce_source === "emailbison_csv", JSON.stringify(e2));
  const e4 = await lead("e4");
  check("e4 restored (valid after its 'unknown' bounce)", e4?.is_bounced === false && e4?.bounce_type === "unknown", JSON.stringify(e4));
  const untouched = await q(
    `SELECT email, is_bounced, bounce_type FROM leads WHERE email = ANY($1) ORDER BY email`,
    [["e3", "e5", "e6", "e7", "e8", "e9", "e11", "e13", "e14", "e15", "e16"].map(em)]
  );
  check("every other lead untouched", untouched.every((x) => x.is_bounced === (x.email !== em("e8"))) && untouched.find((x) => x.email === em("e7"))?.bounce_type === "hard", JSON.stringify(untouched));
  const ch = await q("SELECT email, action, before, after FROM bounce_recovery_changes WHERE run_id = $1 ORDER BY email", [applyRun]);
  check("3 changes logged with before and after", ch.length === 3 && ch.every((x) => x.before && x.after), JSON.stringify(ch.map((x) => x.email)));
  check("e1's logged 'before' is the old lead", ch.find((x) => x.email === em("e1"))?.before?.is_bounced === false);
  const again = run("bounce-recovery-apply.mjs", ["--commit", "--pace", "0"]);
  check("running it again changes nothing", again.code === 0 && /flagged 0, restored 0/.test(again.out), again.out.slice(-300));

  section("undo");
  const ud = run("bounce-recovery-apply.mjs", ["--undo", String(applyRun)]);
  check("undo dry run: 3 would go back", ud.json?.wouldUndo === 3 && ud.json?.changedSince === 0, JSON.stringify(ud.json));
  await q("UPDATE leads SET bounce_reason = 'changed by someone later' WHERE email = $1", [em("e2")]);
  await setSwitch({ enabled: false });
  const uc = run("bounce-recovery-apply.mjs", ["--undo", String(applyRun), "--commit"]);
  check("undo works with the switch off", uc.code === 0, uc.err || uc.out.slice(-300));
  check("put back 2, skipped 1 changed since", /put back 2, changed since 1/.test(uc.out), uc.out.slice(-300));
  const e1b = await lead("e1");
  check("e1 is exactly as before", e1b?.is_bounced === false && e1b?.bounce_type === null && e1b?.bounce_source === null && e1b?.bounced_at === null && e1b?.bounce_checked_at === null, JSON.stringify(e1b));
  const e4b = await lead("e4");
  check("e4 is bounced 'unknown' again", e4b?.is_bounced === true && e4b?.bounce_type === "unknown", JSON.stringify(e4b));
  const e2b = await lead("e2");
  check("e2 (changed since) is left alone", e2b?.is_bounced === false && e2b?.bounce_reason === "changed by someone later", JSON.stringify(e2b));
  const ud2 = run("bounce-recovery-apply.mjs", ["--undo", String(applyRun)]);
  check("a second undo has only e2 left, still changed", ud2.json?.toUndo === 1 && ud2.json?.changedSince === 1, JSON.stringify(ud2.json));
  const [{ id: recheckRun }] = await q("SELECT id FROM bounce_recovery_runs WHERE id > $1 AND kind = 'recheck' LIMIT 1", [firstRun]);
  const bad = run("bounce-recovery-apply.mjs", ["--undo", String(recheckRun)]);
  check("a re-check run can't be undone", bad.code === 1 && /only apply runs can be undone/.test(bad.err), bad.err);
  const unknownOpt = run("bounce-recovery-apply.mjs", ["--comit"]);
  check("a mistyped option is refused", unknownOpt.code === 1 && /unknown option --comit/.test(unknownOpt.err), unknownOpt.err);
} finally {
  await cleanup(Number(firstRun)).catch((e) => console.error("cleanup:", e.message));
  await setSwitch(switchWas).catch(() => {});
  await pool.end();
}
console.log(`\n${t.passed} passed, ${t.failed} failed`);
process.exit(t.failed ? 1 : 0);
