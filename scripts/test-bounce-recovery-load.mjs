#!/usr/bin/env node
// test-bounce-recovery-load.mjs — scripts/bounce-recovery-load.mjs against the
// LOCAL database only (127.0.0.1 / localhost), with migration 150 applied.
// Made-up installs (*.xxtest.example) and addresses (@brl-test.example) only;
// every row it writes is removed at the start and at the end.
//
// Usage: DATABASE_URL=<local database> node scripts/test-bounce-recovery-load.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { classifyBounce } from "./bounce-worker.mjs";

const url = localDatabaseUrl();
const t = checker();
const { check, section } = t;
const LOADER = path.join(path.dirname(fileURLToPath(import.meta.url)), "bounce-recovery-load.mjs");
const A = "brl-a.xxtest.example";
const B = "brl-b.xxtest.example";
const em = (n) => `${n}@brl-test.example`;
const pool = new pg.Pool({ connectionString: url, max: 2 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const cleanup = () =>
  Promise.all([
    pool.query("DELETE FROM bounce_recovery WHERE instance_url LIKE '%.xxtest.example'"),
    pool.query("DELETE FROM bounce_scan_state WHERE instance_url LIKE '%.xxtest.example'"),
  ]);

// ─── Bounce texts, each checked against today's rules first ─────────────────
const NDR = {
  hard: (e) => `Undeliverable\n550 5.1.1 <${e}>: Recipient address rejected: User unknown`,
  hardOther: () => "Undeliverable\n550 5.1.1 <someone-else@other.example>: Recipient address rejected: User unknown",
  ms237: () =>
    "Remote server returned '550 5.7.237 Your message couldn't be sent because your organization's outbound email has been blocked due to sending activity that doesn't comply with our terms of service.'",
  gateway: () => "554 5.7.1 Message blocked by Mimecast: content policy",
  sender: () => "SPF validation failed for sending domain outboundclean.com",
  unknown: () => "Delivery Status Notification\nThe message could not be delivered.",
};
section("bounce texts sort as the test expects");
const expect = [
  ["hard", NDR.hard(em("x2")), em("x2"), "hard"],
  ["hard text naming someone else", NDR.hardOther(), em("x3"), "group"],
  ["Microsoft 5.7.237", NDR.ms237(), em("x1"), "sender"],
  ["gateway", NDR.gateway(), em("x4"), "gateway"],
  ["sender", NDR.sender(), em("x5"), "sender"],
  ["no clear reason", NDR.unknown(), em("x4"), "unknown"],
];
for (const [name, text, e, want] of expect) {
  const got = classifyBounce(text, e).type;
  check(`${name} -> ${want}`, got === want, `got ${got}`);
}
if (t.failed) {
  console.error("\nThe bounce texts above no longer sort as expected; fix the fixtures first.");
  process.exit(1);
}

// ─── Scan folders, in bounce-folder-scan's row format ────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "brl-test-"));
const row = (i, id, d, e, v, ndr, extra = {}) =>
  JSON.stringify({ i, id, d, lid: 9000 + id, em: e, ls: "bounced", cid: 77, sid: 5, se: null, t: "Bounced", v, m: null, ndr, ...extra });
function scanDir(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ mode: "since", installs: {} }));
  for (const [file, lines] of Object.entries(files)) {
    const body = lines.join("\n") + "\n";
    fs.writeFileSync(path.join(dir, file), file.endsWith(".gz") ? zlib.gzipSync(body) : body);
  }
  return dir;
}
const one = scanDir("one", {
  [`${A}.s0.jsonl`]: [
    row(A, 100, "2026-10-01T10:00:00Z", em("x1"), "unknown", NDR.unknown()),
    row(A, 105, "2026-10-05T10:00:00Z", em("x1"), "unknown", NDR.ms237()), // scanned with the old rules
    row(A, 110, "2026-10-06T10:00:00Z", em("x2"), "hard", NDR.hard(em("x2"))),
    row(A, 111, "2026-10-06T11:00:00Z", em("x3"), "hard", NDR.hardOther(), { m: "user unknown (full text)" }), // full text named x3
    row(A, 112, "2026-10-07T10:00:00Z", null, "unknown", "Delay notice"),
    row(A, 113, "2026-10-07T11:00:00Z", "not an address", "unknown", NDR.unknown()),
    row(A, 105, "2026-10-05T10:00:00Z", em("x1"), "unknown", NDR.ms237()), // the same reply again
    row(A, 120, "2026-10-08T10:00:00Z", `  ${em("X4").toUpperCase()} `, "gateway", NDR.gateway()),
  ],
  [`${B}.s0.jsonl.gz`]: [
    row(B, 200, "2026-09-20T10:00:00Z", em("x2"), "gateway", NDR.gateway()),
    row(B, 201, "2026-09-21T10:00:00Z", em("x5"), "sender", NDR.sender()),
  ],
});
const two = scanDir("two", {
  [`${A}.s0.jsonl`]: [
    row(A, 90, "2026-09-01T10:00:00Z", em("x1"), "hard", NDR.hard(em("x1"))), // OLDER hard bounce for x1
    row(A, 130, "2026-11-01T10:00:00Z", em("x4"), "unknown", NDR.unknown()), // NEWER bounce for x4
  ],
});

function load(dirs, commit) {
  const r = spawnSync(process.execPath, [LOADER, ...dirs, ...(commit ? ["--commit"] : [])], {
    env: { PATH: process.env.PATH, DATABASE_URL: url },
    encoding: "utf8",
  });
  const out = r.stdout ?? "";
  let summary = null;
  try {
    summary = JSON.parse(out.slice(out.indexOf("{"), out.indexOf("\n}") + 2));
  } catch {
    /* reported below */
  }
  return { code: r.status, out, err: r.stderr ?? "", summary };
}
const table = async () =>
  Object.fromEntries(
    (await all("SELECT * FROM bounce_recovery WHERE instance_url LIKE '%.xxtest.example' ORDER BY 1, 2")).map((x) => [
      `${x.instance_url === A ? "A" : "B"}|${x.email.split("@")[0]}`,
      x,
    ])
  );
const marks = async () =>
  Object.fromEntries(
    (await all("SELECT instance_url, last_reply_id FROM bounce_scan_state WHERE instance_url LIKE '%.xxtest.example'")).map((x) => [
      x.instance_url === A ? "A" : "B",
      Number(x.last_reply_id),
    ])
  );

try {
  await cleanup();

  section("the database side (migration 150)");
  const sec = await all(
    `SELECT c.relname, c.relrowsecurity AS rls,
            has_table_privilege('anon', c.oid, 'SELECT') AS anon_read,
            has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_read
       FROM pg_class c WHERE c.relname IN ('bounce_recovery', 'bounce_scan_state') ORDER BY 1`
  );
  check("both tables exist", sec.length === 2, JSON.stringify(sec));
  check("RLS on, nothing readable by anon or signed-in users", sec.every((x) => x.rls && !x.anon_read && !x.auth_read), JSON.stringify(sec));
  const refused = async (sql, p) => {
    try {
      await pool.query(sql, p);
      return false;
    } catch (e) {
      return e.code === "23514";
    }
  };
  const ins = `INSERT INTO bounce_recovery (instance_url, email, last_reply_id, last_bounced_at, verdict, address_class)
               VALUES ($1, $2, 1, now(), $3, $4)`;
  check("a hard verdict must be class 'out'", await refused(ins, [A, em("c1"), "hard", "recheck"]));
  check("the address must be lower-case and trimmed", await refused(ins, [A, `${em("C2")} `, "policy", "recheck"]));
  check("only known verdicts", await refused(ins, [A, em("c3"), "maybe", "recheck"]));
  check("only known classes", await refused(ins, [A, em("c4"), "policy", "keep"]));
  await cleanup();

  section("dry run writes nothing");
  const dry = load([one], false);
  check("dry run exits 0", dry.code === 0, dry.err);
  check("dry run prints its summary", dry.summary !== null, dry.out.slice(0, 300));
  check("dry run says nothing was written", /dry run: nothing written/.test(dry.out));
  check("no rows after a dry run", Object.keys(await table()).length === 0);
  const s = dry.summary ?? {};
  check("the repeated reply is counted once", s.duplicates === 1, JSON.stringify(s));
  check("a row with no address is skipped", s.noEmail === 1);
  check("a row with a broken address is skipped", s.badEmail === 1);
  check("a scan-time hard verdict is kept over the shorter saved text", s.hardKept === 1);
  check("today's rules move the old 5.7.237 verdict", s.movedByTodaysRules?.["unknown -> sender"] === 1, JSON.stringify(s.movedByTodaysRules));
  check("6 address rows, 5 distinct addresses", s.addresses === 6 && s.distinctEmails === 5, `${s.addresses} / ${s.distinctEmails}`);

  section("first load");
  const first = load([one], true);
  check("load exits 0", first.code === 0, first.err || first.out.slice(-400));
  let T = await table();
  check("6 rows written", Object.keys(T).length === 6, Object.keys(T).join(" "));
  check("x1 on A: latest bounce is the 5.7.237 one, now 'sender'", T["A|x1"]?.verdict === "sender" && Number(T["A|x1"]?.last_reply_id) === 105, JSON.stringify(T["A|x1"]));
  check("x1 on A: two bounces, still to re-check", T["A|x1"]?.bounces === 2 && T["A|x1"]?.address_class === "recheck");
  check("x1 on A: evidence is today's matched text", /5\.7\.237|outbound email has been blocked/i.test(T["A|x1"]?.evidence ?? ""), T["A|x1"]?.evidence);
  check("x2 on A: hard, out", T["A|x2"]?.verdict === "hard" && T["A|x2"]?.address_class === "out");
  check("x2 on B: a gateway bounce there, but out because it is hard on A", T["B|x2"]?.verdict === "gateway" && T["B|x2"]?.address_class === "out");
  check("x3 on A: hard kept (scan saw the full text), out", T["A|x3"]?.verdict === "hard" && T["A|x3"]?.address_class === "out" && T["A|x3"]?.evidence === "user unknown (full text)", JSON.stringify(T["A|x3"]));
  check("x4 on A: address cleaned, gateway, re-check", T["A|x4"]?.email === em("x4") && T["A|x4"]?.verdict === "gateway" && T["A|x4"]?.address_class === "recheck");
  check("x5 on B (read from .gz): sender, re-check", T["B|x5"]?.verdict === "sender" && T["B|x5"]?.address_class === "recheck");
  check("Bison ids and statuses carried", Number(T["A|x2"]?.bison_lead_id) === 9110 && T["A|x2"]?.bison_status === "bounced" && Number(T["A|x2"]?.campaign_id) === 77);
  let M = await marks();
  check("watermarks = highest reply id per install (rows without an address count)", M.A === 120 && M.B === 201, JSON.stringify(M));

  section("second folder: an older hard bounce, a newer bounce");
  const second = load([two], true);
  check("load exits 0", second.code === 0, second.err || second.out.slice(-400));
  T = await table();
  check("x1 on A: an OLDER hard bounce makes it out...", T["A|x1"]?.address_class === "out", JSON.stringify(T["A|x1"]));
  check("...but leaves the latest bounce alone", Number(T["A|x1"]?.last_reply_id) === 105 && T["A|x1"]?.verdict === "sender");
  check("x4 on A: the NEWER bounce takes over", Number(T["A|x4"]?.last_reply_id) === 130 && T["A|x4"]?.verdict === "unknown" && new Date(T["A|x4"]?.last_bounced_at).toISOString() === "2026-11-01T10:00:00.000Z", JSON.stringify(T["A|x4"]));
  M = await marks();
  check("A's watermark rises to 130, B's stays", M.A === 130 && M.B === 201, JSON.stringify(M));

  section("loading the first folder again changes nothing it shouldn't");
  const again = load([one], true);
  check("load exits 0", again.code === 0, again.err || again.out.slice(-400));
  T = await table();
  check("x1 stays out (a class never moves back)", T["A|x1"]?.address_class === "out");
  check("x4 keeps its newer bounce", Number(T["A|x4"]?.last_reply_id) === 130 && T["A|x4"]?.verdict === "unknown");
  check("bounce counts are not added up twice", T["A|x1"]?.bounces === 2, String(T["A|x1"]?.bounces));
  M = await marks();
  check("watermarks never go down", M.A === 130 && M.B === 201, JSON.stringify(M));

  section("refusals");
  const nodir = load([path.join(tmp, "missing")], false);
  check("a folder without state.json is refused", nodir.code === 1 && /not a bounce-folder-scan folder/.test(nodir.err), nodir.err);
} finally {
  await cleanup().catch(() => {});
  await pool.end();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${t.passed} passed, ${t.failed} failed`);
process.exit(t.failed ? 1 : 0);
