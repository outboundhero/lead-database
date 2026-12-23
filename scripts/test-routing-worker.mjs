#!/usr/bin/env node
// The push worker's ESP routing reader (TASK-5B Step 2, commit A), checked in
// scripts/push-worker.mjs itself. The worker picks a lead's campaigns in two
// steps, campaignsForLead (the lead's side) then routeLead (its email
// provider), and cancels a stale script batch before any gather
// (staleScriptBatchReason). The three live in scripts/lib/push-side.mjs, which
// scripts/test-push-side.mts tests on their own; this test runs the worker's
// code around them.
//
//   S. the source: what the worker imports, the order of the two steps, the
//      reuse of an item's saved targets, the skip block byte for byte (its
//      reasons are parsed by share/settle.mjs and campaign-totals/route.ts),
//      the stop's place in gatherCycle, and the start-up marker
//   R. the worker's routing block, cut out of its source and run: every batch
//      queued before commit B gets what the block gave it before commit A (a
//      frozen copy), the same targets or the same skipped or failed write, byte
//      for byte; commit B's routing stamps and the hold; a batch naming the
//      per-provider set without them; `routed` decided per batch, with a
//      bucket in every reason that prints one; a retry's saved targets;
//      installSideOf
//   G. gatherCycle, cut out of its source and run on a recording pool: a stale
//      script batch is cancelled before any gather, with the stop's reason; a
//      script batch with commit B's mark or naming old campaigns only, and
//      every other batch, is gathered; a batch with no source never reaches the
//      check, so the cut that scripts/test-question-variables.mjs runs still
//      works without the stop's names
//   W. the worker against a made-up Bison (local database): batches stamped
//      today, a batch naming the per-provider set, commit B's routing stamps
//      across two installs with the hold, stale and current script batches, a
//      retry with saved targets, and the start-up marker once in every run of
//      a per-install worker and of the span worker; the overflow rule's stamps
//      (scripts/lib/campaign-overflow.mjs) on a batch naming a full campaign
//      and its 2: the lead only into the 2, sent with no partial note
//   N. nothing reached the network, everything removed
//
//   node scripts/test-routing-worker.mjs                                S, R and G (no database)
//   node --env-file=.env.local scripts/test-routing-worker.mjs          all of it
//   node --env-file=.env.local scripts/test-routing-worker.mjs --pure   S, R and G only
//
// Part W is for the LOCAL DATABASE ONLY (DATABASE_URL must be 127.0.0.1 or
// localhost), run under the shared local-database lock. No other push batch
// may be active there: the worker's housekeeping touches every batch. It makes
// a made-up client XRWA (named "Made-up xrw ..."), made-up leads (xrw-... at
// xrw.xxtest.example, and xrw-... freemail addresses for the B2C side) and
// made-up push batches, all removed at the end (and any left by a run that was
// cut off). Nothing reaches a network: the worker runs as a child process
// (PUSH_WORKER_ONCE=1, PUSH_INSTANCE or PUSH_SPAN_ONLY) with fetch replaced by
// a made-up Bison for two made-up installs, and no paid key is read.

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { installRole } from "./lib/bison-groups.mjs";
import { REPUSH_SOURCE } from "./lib/bounce-recovery-source.mjs";
import { REFILL_SOURCE, SWAP_SOURCE } from "./lib/cap-push-sources.mjs";
import { isNewOnlyName, legacyBucketFromName, routingPlan, suggestBucketFromName } from "./lib/esp-bucket.mjs";
import { isSharePush } from "./lib/overlap-topup.mjs";
import { campaignsForLead, routeLead, SCRIPT_BATCH_SOURCES, STALE_SCRIPT_REASON, staleScriptBatchReason } from "./lib/push-side.mjs";
import { overflowStamps } from "./lib/campaign-overflow.mjs";

const PURE = process.argv.includes("--pure") || !process.env.DATABASE_URL;
const url = PURE ? null : localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "PUSH_INSTANCE", "PUSH_SPAN_ONLY",
  "REPLYROUTER_URL", "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const pw = readFileSync(WORKER, "utf8");
/** The line every push-worker prints once at start, the marker each deploy is checked by. */
const MARKER = "routing reader: per-provider v2 (TASK-5B commit A)";

// The parent never fetches: anything that tries is refused and counted.
let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// ── The worker's pieces, cut out of its source ─────────────────────────────

const BLOCK_START = "    // Target campaigns are decided once and persisted — a retry reuses them.\n";
const BLOCK_END = "    // THE 50K CAP, before any Bison call for this lead";
const block = (() => {
  const a = pw.indexOf(BLOCK_START);
  const b = pw.indexOf(BLOCK_END);
  return a >= 0 && b > a && pw.indexOf(BLOCK_START, a + 1) < 0 ? pw.slice(a, b) : null;
})();
const BLOCK_NAMES = ["item", "batch", "lead", "token", "setItem", "campaignsForLead", "routeLead", "FREEMAIL", "instanceSide", "installSideOf"];
/** The worker's routing block as a function: { targets, routed, bucket } when the lead has targets, nothing after a write. */
const workerBlock = block ? new AsyncFunction(...BLOCK_NAMES, `${block}\n    return { targets, routed, bucket };`) : null;

const isoSrc = /\nconst installSideOf = (\(domain\) => [^\n]+);\n/.exec(pw)?.[1] ?? null;
/** The worker's installSideOf, with the default install it falls back to. */
const installSideOfWith = (defaultDomain) => (isoSrc ? new Function("installRole", "DEFAULT_DOMAIN", `return ${isoSrc};`)(installRole, defaultDomain) : () => null);
const DEFAULT_DOMAIN = "app.outboundhero.co"; // the worker's default install when EMAILBISON_BASE_URL is not set
const workerInstallSideOf = installSideOfWith(DEFAULT_DOMAIN);

const gatherBody = /async function gatherCycle\(\) \{([\s\S]*?)\n\}/.exec(pw)?.[1] ?? null;
const stopBody = /function shareStopReason\(batch, block\) \{([\s\S]*?)\n\}/.exec(pw)?.[1] ?? null;
const piece = (name) => {
  const m = new RegExp(`const ${name} =\\s*((?:\`[^\`]*\`\\s*\\+?\\s*)+);`).exec(pw);
  return m ? [...m[1].matchAll(/`([^`]*)`/g)].map((x) => x[1]).join("") : null;
};
const SHARE_CANCEL = piece("SHARE_CANCEL_SQL");
const RECEIVE_BLOCK = piece("RECEIVE_BLOCK_SQL");
const ELIGIBLE = piece("ELIGIBLE");
const NOT_SENT = piece("NOT_SENT_FOR_CLIENT");
/** The names scripts/test-question-variables.mjs gives the gatherCycle it cuts out of the worker. */
const GATHER_NAMES = ["pool", "batchScope", "isSharePush", "failBatch", "ELIGIBLE", "NOT_SENT_FOR_CLIENT", "SHARE_CANCEL_SQL",
  "RECEIVE_BLOCK_SQL", "shareStopReason", "GATHER_CHUNK", "console"];

/** The worker's skip block for a lead with no target, byte for byte as it stood before commit A (push-worker.mjs:1342-1357 at 46e71f4). */
const SKIP_BLOCK = [
  "      const sideDropped = sideCall.targets.length === 0 && allCampaigns.length > 0;",
  "      if (sideDropped || routed) {",
  "        const why = [",
  "          sideDropped ? `no ${String(sideCall.side).toUpperCase()} campaign on this batch` : null,",
  '          routed ? `no campaign for the "${bucket}" bucket` : null,',
  '        ].filter(Boolean).join("; ");',
  "        await setItem(item, token, {",
  '          status: "skipped",',
  '          error: `${why} (email: ${lead.email_type ?? "unknown"}, esp: ${lead.esp ?? "unknown"})`,',
  "          claimed_at: null,",
  "        });",
  "      } else {",
  '        await setItem(item, token, { status: "failed", error: "batch has no campaigns", claimed_at: null });',
  "      }",
  "      return;",
  "    }",
].join("\n");

// ── TODAY'S WORKER, frozen ──────────────────────────────────────────────────
// The routing block of scripts/push-worker.mjs as it stood before commit A
// (origin/main 46e71f4, push-worker.mjs:1281-1357, its comments left out),
// with the espBucket of that time (now legacyEspBucket). Every batch queued
// before commit B must still get exactly this. Same arguments and answer as
// the cut block: { targets, routed, bucket }, or nothing after a write.

const TODAY_SEG_PATTERNS = [
  "mimecast", "proofpoint", "barracuda", "ironscales", "abnormal", "avanan",
  "sophos", "trend micro", "trendmicro", "cisco", "ironport", "messagelabs",
  "symantec", "broadcom", "fortinet", "fortimail", "trustwave", "mxlogic",
  "mx layer", "spamtitan", "mailguard", "perception point", "agari", "area 1",
  "greathorn", "zerospam", "libraesva", "hornetsecurity", "retarus", "vipre",
];
const TODAY_OUTLOOK_RE = /microsoft|outlook|office\s*365|o365|exchange/;
function todayEspBucket(esp) {
  const v = String(esp ?? "").toLowerCase();
  if (TODAY_OUTLOOK_RE.test(v)) return "outlook";
  if (TODAY_SEG_PATTERNS.some((s) => v.includes(s))) return "seg";
  return "default";
}
async function todayBlock(item, batch, lead, token, setItem, campaignsForLead, _routeLead, FREEMAIL, instanceSide) {
  const allCampaigns = batch.campaigns ?? [];
  const routed = allCampaigns.some((c) => c.bucket);
  const bucket = routed ? todayEspBucket(lead.esp) : null;
  const sideCall = campaignsForLead({
    campaigns: allCampaigns, email: lead.email, clientTag: batch.client_tag,
    freemailDomains: FREEMAIL, instanceSide,
  });
  if (sideCall.refuse) {
    await setItem(item, token, {
      status: "skipped",
      error: `refusing to push: ${sideCall.refuse}. ` +
             "Set b2b_instance/b2c_instance for this client tag, or re-queue from the wizard.",
      claimed_at: null,
    });
    return;
  }
  const sideTargets = new Set(sideCall.targets.map((c) => `${c.instance_url ?? ""}|${c.id}`));
  const seenTarget = new Set();
  const targets = (
    item.target_campaigns?.length
      ? item.target_campaigns
      : allCampaigns
          .filter((c) => sideTargets.has(`${c.instance_url ?? ""}|${c.id}`))
          .filter((c) => !routed || (c.bucket ?? "default") === bucket)
          .map((c) => ({ id: String(c.id), instance_url: c.instance_url }))
  ).filter((t) => {
    const k = `${t.instance_url ?? ""}|${t.id}`;
    if (seenTarget.has(k)) return false;
    seenTarget.add(k);
    return true;
  });
  if (targets.length === 0) {
    const sideDropped = sideCall.targets.length === 0 && allCampaigns.length > 0;
    if (sideDropped || routed) {
      const why = [
        sideDropped ? `no ${String(sideCall.side).toUpperCase()} campaign on this batch` : null,
        routed ? `no campaign for the "${bucket}" bucket` : null,
      ].filter(Boolean).join("; ");
      await setItem(item, token, {
        status: "skipped",
        error: `${why} (email: ${lead.email_type ?? "unknown"}, esp: ${lead.esp ?? "unknown"})`,
        claimed_at: null,
      });
    } else {
      await setItem(item, token, { status: "failed", error: "batch has no campaigns", claimed_at: null });
    }
    return;
  }
  return { targets, routed, bucket };
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const OH = "app.outboundhero.co";            // group 1's B2B install (scripts/lib/bison-groups.mjs)
const PC = "personal.cleaningoutbound.com";  // group 1's B2C install
const FR = "app.facilityreach.com";          // group 2's B2B install
const PO = "personal.outboundclean.com";     // group 2's B2C install
const UNK = "mail.unknown-install.example";  // an install in no group, saved on no client
const FREE = new Set(["gmail.com", "googlemail.com", "yahoo.com", "aol.com", "icloud.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com"]);
const BOTH = new Map([[`TAG|${OH}`, "b2b"], [`TAG|${PC}`, "b2c"]]);
const CTX = { tag: "TAG", sides: BOTH };                                        // both installs saved
const CTX_B2B = { tag: "TAG", sides: new Map([[`TAG|${OH}`, "b2b"]]) };         // only the B2B install saved
const CTXS = [CTX, CTX_B2B, { tag: "TAG", sides: new Map() }, { tag: null, sides: BOTH },
  { tag: "TAG", sides: new Map([[`TAG|${FR}`, "b2b"], [`TAG|${PO}`, "b2c"]]) }];
const COMPANY = "owner@acmecleaning.example";
const EMAILS = [COMPANY, "x@gmail.com", " X@GMAIL.com ", "x@hotmail.co.uk", "x@yahoo.com", "no-at-sign"];
const ESPS = ["Google", "Microsoft / Outlook", "Office 365", "Mimecast", "Proofpoint", "Barracuda", "Cisco IronPort", "Sophos",
  "trend micro", "Zoho", "Custom", "Yahoo", null, ""];
const TYPES = ["personal", "general", null];
const LEADS = EMAILS.flatMap((email, i) => ESPS.map((esp, j) => ({ email, esp, email_type: TYPES[(i + j) % 3] })));
const lead = (email, esp, email_type = "personal") => ({ email, esp, email_type });

/** Old names only: none gives a role of the per-provider set on its own install's side, so every batch of them reads as stamped today. */
const OLD_POOL = [
  { id: 101, instance_url: OH, side: "b2b", name: "TAG: SEGs (Cleaning Client)", bucket: "seg" },
  { id: 102, instance_url: OH, side: "b2b", name: "TAG: Outlook (Cleaning Client)", bucket: "outlook" },
  { id: 103, instance_url: OH, side: "b2b", name: "TAG: Google + Custom (Cleaning Client)", bucket: "default" },
  { id: 104, instance_url: OH, side: "b2b", name: "TAG: Spring Event Ask" },
  { id: 105, instance_url: OH, side: "b2b", name: "TAG: Gateways", bucket: "seg" },
  { id: 106, instance_url: OH, side: "b2b", name: "TAG: Gmail", bucket: "default" },
  { id: 107, instance_url: OH, side: "b2b", name: "TAG: Others" },
  { id: 201, instance_url: PC, side: "b2c", name: "TAG: Gmail + Others", bucket: "default" },
  { id: 202, instance_url: PC, side: "b2c", name: "TAG: Outlook", bucket: "outlook" },
  { id: 203, instance_url: PC, side: "b2c", name: "TAG: SEGs", bucket: "seg" },
  { id: 204, instance_url: PC, side: "b2c", name: "TAG: Spring Other Ask" },
  { id: 205, instance_url: PC, side: "b2c", name: "TAG: Google + Custom", bucket: "default" },
  { id: 301, instance_url: UNK, name: "TAG: Google + Custom", bucket: "default" },
  { id: 302, instance_url: UNK, name: "TAG: Outlook", bucket: "outlook" },
  { id: 303, instance_url: UNK, name: "TAG: Spring Event Ask" },
  { id: 304, instance_url: UNK, name: "TAG: SEGs", bucket: "seg" },
];

/** The campaigns of one client's two installs under the per-provider names, and some old ones. */
const N = {
  gc: { id: 11, instance_url: OH, side: "b2b", name: "TAG: Google + Custom (Cleaning Client)" },
  ol: { id: 12, instance_url: OH, side: "b2b", name: "TAG: Outlook (Cleaning Client)" },
  pp: { id: 13, instance_url: OH, side: "b2b", name: "TAG: Proofpoint (Cleaning Client)" },
  mc: { id: 14, instance_url: OH, side: "b2b", name: "TAG: Mimecast (Cleaning Client)" },
  bc: { id: 15, instance_url: OH, side: "b2b", name: "TAG: Barracuda (Cleaning Client)" },
  ci: { id: 16, instance_url: OH, side: "b2b", name: "TAG: Cisco (Cleaning Client)" },
  os: { id: 17, instance_url: OH, side: "b2b", name: "TAG: Other SEGs (Cleaning Client)" },
  seg: { id: 18, instance_url: OH, side: "b2b", name: "TAG: SEGs (Cleaning Client)" },
  ask: { id: 19, instance_url: OH, side: "b2b", name: "TAG: Spring Event Ask" },
  gm: { id: 21, instance_url: PC, side: "b2c", name: "TAG: Gmail (Cleaning Client)" },
  ol2: { id: 22, instance_url: PC, side: "b2c", name: "TAG: Outlook (Cleaning Client)" },
  oth: { id: 23, instance_url: PC, side: "b2c", name: "TAG: Other (Legacy) (Cleaning Client)" },
};
const B2B_NEW = [N.gc, N.ol, N.pp, N.mc, N.bc, N.ci, N.os];
const B2C_NEW = [N.gm, N.ol2, N.oth];
/** Commit B's stamp, as the design says B writes it: role and covers over S (the batch, unless given), per install. */
function v2(batch, S = batch) {
  return batch.map((c) => {
    const e = routingPlan(S.filter((s) => s.instance_url === c.instance_url), c.side).entries.find((x) => x.campaign === c);
    if (!e) throw new Error(`fixture: campaign ${c.id} is not in S`);
    return { ...c, ...(suggestBucketFromName(c.name, c.side) ? { bucket: e.role } : {}), routing: { v: 2, side: c.side, covers: e.covers } };
  });
}
/** Today's stamp (and a reverted commit B's): the bucket legacyBucketFromName reads in the whole name; none when it reads none. */
const v1 = (batch) => batch.map((c) => (legacyBucketFromName(c.name) ? { ...c, bucket: legacyBucketFromName(c.name) } : { ...c }));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261216);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const ODD_BUCKETS = [undefined, null, "", "seg", "outlook", "default", "zzz", 0, true];
/** A campaign with its stamps varied: no side stamp, an odd bucket, a string id, the install spelled with its scheme or missing. */
function vary(c) {
  const v = { ...c };
  if (rnd() < 0.3) delete v.side;
  if (rnd() < 0.35) v.bucket = pick(ODD_BUCKETS);
  if (rnd() < 0.5) v.id = String(c.id);
  const r = rnd();
  if (r < 0.08) v.instance_url = `https://${c.instance_url}/`;
  else if (r < 0.12 && !isNewOnlyName(c.name)) delete v.instance_url; // a name new on B2C keeps the install that makes it B2B
  return v;
}

/** Runs one of the two blocks for one lead: { targets, routed, bucket } or { write }. saved: the item's target_campaigns. */
async function runBlock(fn, campaigns, l, ctx = CTX, saved = null) {
  const writes = [];
  const item = { batch_id: "b1", lead_id: "l1", attempts: 0, target_campaigns: saved };
  const r = await fn(item, { campaigns, client_tag: ctx.tag }, l, "token-1", async (_i, _t, fields) => { writes.push(fields); return true; },
    campaignsForLead, routeLead, FREE, ctx.sides, workerInstallSideOf);
  if (r) return writes.length ? { targets: r.targets, writes } : { targets: r.targets, routed: r.routed, bucket: r.bucket };
  return { write: writes.length === 1 ? writes[0] : { writes } };
}
const runNew = (campaigns, l, ctx, saved) => runBlock(workerBlock, campaigns, l, ctx, saved);
const runToday = (campaigns, l, ctx, saved) => runBlock(todayBlock, campaigns, l, ctx, saved);
const tgt = (...cs) => cs.map((c) => ({ id: String(c.id), instance_url: c.instance_url }));
const skipped = (error) => ({ write: { status: "skipped", error, claimed_at: null } });

// ── S. The source ───────────────────────────────────────────────────────────

function partS() {
  section("S. The worker's source");
  check("it imports campaignsForLead, routeLead and staleScriptBatchReason from push-side.mjs, and installRole from bison-groups.mjs",
    pw.includes('import { campaignsForLead, routeLead, staleScriptBatchReason } from "./lib/push-side.mjs";') &&
      pw.includes('import { installRole } from "./lib/bison-groups.mjs";'));
  check("... and holds no bucket rule of its own: nothing from esp-bucket.mjs, no espBucket call",
    !pw.includes('from "./lib/esp-bucket.mjs"') && !/\b(legacyEspBucket|espBucket)\(/.test(pw));
  check("(the routing block is where this test cuts it, once, ahead of the 50K cap)", Boolean(block && workerBlock));
  const b = block ?? "";
  const at = (s) => b.indexOf(s);
  check("campaignsForLead first and its refusal returned, then routeLead over the side's keys, with the address side and installSideOf",
    at("campaignsForLead({") >= 0 && at("if (sideCall.refuse) {") > at("campaignsForLead({") &&
      at("const sideTargets = new Set(sideCall.targets.map(") > at("if (sideCall.refuse) {") &&
      at("const route = routeLead({") > at("const sideTargets = new Set(") &&
      /const route = routeLead\(\{\s*campaigns: allCampaigns, sideTargets, esp: lead\.esp, email: lead\.email,\s*clientTag: batch\.client_tag, instanceSide, addressSide: sideCall\.side, installSideOf,\s*\}\);/.test(b));
  check("`routed` and the bucket are routeLead's: routed unless it read the batch as unrouted",
    b.includes('const routed = route.mode !== "unrouted";') && b.includes("const bucket = route.bucket;") && (b.match(/const routed = /g) ?? []).length === 1);
  check("an item's saved targets come first, routeLead's targets otherwise, and either list is de-duplicated by install and id",
    /item\.target_campaigns\?\.length\s*\?\s*item\.target_campaigns[\s\S]*?:\s*route\.targets\.map\(\(c\) => \(\{ id: String\(c\.id\), instance_url: c\.instance_url \}\)\)\s*\)\.filter\(\(t\) => \{\s*const k = `\$\{t\.instance_url \?\? ""\}\|\$\{t\.id\}`;\s*if \(seenTarget\.has\(k\)\) return false;\s*seenTarget\.add\(k\);\s*return true;\s*\}\);/.test(b));
  check("the skip block is the one share/settle.mjs and campaign-totals/route.ts parse, byte for byte", b.includes(SKIP_BLOCK));
  const g = gatherBody ?? "";
  const iShareCancel = g.indexOf("pool.query(SHARE_CANCEL_SQL, [batch.id, stop])");
  const iGuard = g.indexOf("if (batch.push_options?.source != null) {");
  const iStale = g.indexOf("const stale = staleScriptBatchReason(batch, installSideOf);");
  const iStaleCancel = g.indexOf("pool.query(SHARE_CANCEL_SQL, [batch.id, stale])");
  const iGather = g.indexOf("let rows;");
  check("gatherCycle stops a stale script batch after the share push's stop and before any gather, with the share push's own cancel",
    iShareCancel > 0 && iGuard > iShareCancel && iStale > iGuard && iStaleCancel > iStale && iGather > iStaleCancel &&
      g.slice(iStaleCancel, iGather).includes("return true;"));
  check("(gatherCycle, shareStopReason and the cancel statement are where this test reads them)",
    Boolean(gatherBody && stopBody && SHARE_CANCEL && RECEIVE_BLOCK && ELIGIBLE && NOT_SENT) &&
      SHARE_CANCEL.includes("set status = 'cancelled', error = $2, completed_at = now()") && SHARE_CANCEL.includes("where id = $1 and status = 'gathering'"));
  check("installSideOf falls back to the worker's default install, which is the one this test assumes",
    isoSrc === "(domain) => installRole(domain || DEFAULT_DOMAIN)?.side ?? null" &&
      pw.includes('const DEFAULT_DOMAIN = normalizeDomain(env.EMAILBISON_BASE_URL || "app.outboundhero.co");'));
  const markerLines = pw.split("\n").filter((l) => l.includes(MARKER));
  const iMarker = pw.indexOf(`\nconsole.log("${MARKER}");\n`);
  check("the start-up marker is one top-level line, printed right after the worker's start-up line and before its loop",
    markerLines.length === 1 && markerLines[0] === `console.log("${MARKER}");` && iMarker > pw.indexOf("\nconsole.log(\n  `push-worker up") &&
      iMarker < pw.indexOf("\nlet lastSweep = 0;") && pw.indexOf("\nconsole.log(\n  `push-worker up") > 0);
}

// ── R. The routing block ────────────────────────────────────────────────────

async function partR() {
  section("R. The worker's routing block, cut out of its source and run");
  if (!workerBlock) {
    check("(the routing block could be cut out of the worker)", false);
    return;
  }

  // Every batch queued before commit B: exactly what the block gave it before.
  let compared = 0;
  let bad = 0;
  const sample = [];
  const modes = new Set();
  const compare = async (campaigns, l, ctx, saved = null) => {
    const want = await runToday(campaigns, l, ctx, saved);
    const got = await runNew(campaigns, l, ctx, saved);
    compared++;
    if (same(got, want)) return;
    bad++;
    if (sample.length < 3) sample.push(JSON.stringify({ campaigns, lead: l, tag: ctx.tag, saved, want, got }));
  };
  const modeOf = (campaigns, ctx) => {
    const sideCall = campaignsForLead({ campaigns, email: COMPANY, clientTag: ctx.tag, freemailDomains: FREE, instanceSide: ctx.sides });
    if (sideCall.refuse) return;
    modes.add(routeLead({ campaigns, sideTargets: sideCall.targets, esp: "Google", email: COMPANY, clientTag: ctx.tag, instanceSide: ctx.sides,
      addressSide: sideCall.side, installSideOf: workerInstallSideOf }).mode);
  };
  // Every campaign alone and every ordered pair (one campaign twice included), for every lead and every client setting.
  for (const a of OLD_POOL) {
    for (const b of [null, ...OLD_POOL]) {
      const campaigns = b ? [{ ...a }, { ...b }] : [{ ...a }];
      for (const ctx of CTXS) {
        modeOf(campaigns, ctx);
        for (const l of LEADS) await compare(campaigns, l, ctx);
      }
      // A retry: saved targets (one campaign listed twice), and an empty list, which routes again.
      for (const l of LEADS.filter((_, i) => i % 7 === 0)) {
        await compare(campaigns, l, CTX, [{ id: String(a.id), instance_url: a.instance_url }, { id: String(a.id), instance_url: a.instance_url }]);
        await compare(campaigns, l, CTX, []);
      }
    }
  }
  // Larger batches with the stamps varied.
  for (let n = 0; n < 3000; n++) {
    const campaigns = Array.from({ length: 1 + Math.floor(rnd() * 7) }, () => vary(pick(OLD_POOL)));
    const ctx = pick(CTXS);
    modeOf(campaigns, ctx);
    for (let k = 0; k < 8; k++) await compare(campaigns, pick(LEADS), ctx);
  }
  check(`${compared} leads of batches queued before commit B get what the worker gave them before commit A: the same targets, or the same skipped or failed write, byte for byte`,
    bad === 0, sample.join("\n"));
  check("... each such batch read as unrouted or by today's rule (v1), never another way", same([...modes].sort(), ["unrouted", "v1"]), JSON.stringify([...modes]));

  // Commit B's routing stamps.
  const full = [...v2(B2B_NEW), ...v2(B2C_NEW)];
  const B2B_ESPS = [["Google", N.gc], ["Zoho", N.gc], [null, N.gc], ["Microsoft / Outlook", N.ol], ["Office 365", N.ol], ["Proofpoint", N.pp],
    ["Mimecast", N.mc], ["Barracuda", N.bc], ["Cisco IronPort", N.ci], ["Sophos", N.os], ["trend micro", N.os]];
  const gotB2b = [];
  for (const [esp] of B2B_ESPS) gotB2b.push((await runNew(full, lead(COMPANY, esp))).targets);
  check("routing stamps (commit B): a company lead goes to the campaign of its own bucket only, on its install",
    same(gotB2b, B2B_ESPS.map(([, c]) => tgt(c))), JSON.stringify(gotB2b));
  const B2C_LEADS = [["x@gmail.com", "Microsoft / Outlook", N.gm], ["x@googlemail.com", null, N.gm], ["x@hotmail.co.uk", "Google", N.ol2],
    ["x@yahoo.com", "Yahoo", N.oth], ["x@icloud.com", "Mimecast", N.oth]];
  const gotB2c = [];
  for (const [email, esp] of B2C_LEADS) gotB2c.push((await runNew(full, lead(email, esp))).targets);
  check("... a freemail lead goes by its address on the B2C install, whatever its esp says",
    same(gotB2c, B2C_LEADS.map(([, , c]) => tgt(c))), JSON.stringify(gotB2c));
  // The hold: a share picks Active and Draft campaigns only, so a paused
  // Proofpoint is left out of the batch, but the covers were worked out over
  // every campaign of the install, Proofpoint included.
  const share = v2([N.seg, N.gc, N.ol], [N.seg, N.gc, N.ol, N.pp]);
  check("the hold: a Proofpoint lead whose own campaign was left out is skipped with its own bucket, never sent to the old SEGs",
    same(await runNew(share, lead(COMPANY, "Proofpoint")), skipped('no campaign for the "proofpoint" bucket (email: personal, esp: Proofpoint)')) &&
      same((await runNew(share, lead(COMPANY, "Mimecast"))).targets, tgt(N.seg)) &&
      same((await runToday(v1([N.seg, N.gc, N.ol]), lead(COMPANY, "Proofpoint"))).targets, tgt(N.seg)),
    JSON.stringify(await runNew(share, lead(COMPANY, "Proofpoint"))));
  const stampsOnly = [{ ...N.ask, routing: { v: 2, side: "b2b", covers: ["google_custom"] } }, { ...N.ol, routing: { v: 2, side: "b2b", covers: ["outlook"] } }];
  check("routing stamps with no bucket anywhere (commit B always names one): still routed, so a lead no campaign covers is skipped with its bucket, not failed as \"batch has no campaigns\"",
    same(await runNew(stampsOnly, lead(COMPANY, "Mimecast")), skipped('no campaign for the "mimecast" bucket (email: personal, esp: Mimecast)')) &&
      same((await runNew(stampsOnly, lead(COMPANY, "Google"))).targets, tgt(N.ask)),
    JSON.stringify(await runNew(stampsOnly, lead(COMPANY, "Mimecast"))));

  // A batch naming the per-provider set without routing stamps.
  const revertedB2b = v1(B2B_NEW);
  const google = await runNew(revertedB2b, lead(COMPANY, "Google"));
  const googleToday = await runToday(revertedB2b, lead(COMPANY, "Google"));
  check("a batch naming the per-provider set with today's stamps (a reverted commit B, an old checkout): a Google lead goes to Google + Custom only, where the block before commit A also put it into the four gateway campaigns",
    same(google.targets, tgt(N.gc)) && same(googleToday.targets, tgt(N.gc, N.pp, N.mc, N.bc, N.ci)), JSON.stringify({ google, googleToday }));
  const gotNamed = [];
  for (const [esp] of B2B_ESPS) gotNamed.push((await runNew(revertedB2b, lead(COMPANY, esp))).targets);
  check("... every company lead to the campaign of its own bucket", same(gotNamed, B2B_ESPS.map(([, c]) => tgt(c))), JSON.stringify(gotNamed));

  // The reasons when the lead's side has no campaign (sideDropped).
  check("no campaign of the lead's side: the reason names its bucket in the address side's words (v2, and a batch naming the per-provider set)",
    same(await runNew(v2(B2B_NEW), lead("x@gmail.com", "Google")),
      skipped('no B2C campaign on this batch; no campaign for the "gmail" bucket (email: personal, esp: Google)')) &&
      same(await runNew(v1(B2C_NEW), lead(COMPANY, "Proofpoint", "general")),
        skipped('no B2B campaign on this batch; no campaign for the "proofpoint" bucket (email: general, esp: Proofpoint)')) &&
      same(await runNew(v1([N.seg, N.gc]), lead("x@gmail.com", "Google", null)),
        skipped('no B2C campaign on this batch; no campaign for the "default" bucket (email: unknown, esp: Google)')));

  // `routed` per batch, and a bucket wherever a reason prints one.
  const MIXED = [...OLD_POOL, ...B2B_NEW, ...B2C_NEW, N.seg, N.ask, ...v2(B2B_NEW), ...v2(B2C_NEW), ...v1(B2B_NEW), ...v1(B2C_NEW), ...stampsOnly];
  const faults = [];
  let mixedRuns = 0;
  for (let n = 0; n < 1500; n++) {
    const campaigns = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => vary(pick(MIXED)));
    const ctx = pick(CTXS);
    const seen = new Set();
    for (const l of LEADS.filter((_, i) => i % 3 === n % 3)) {
      const r = await runNew(campaigns, l, ctx);
      mixedRuns++;
      const err = r.write?.error ?? "";
      if (/refusing to push/.test(err)) continue;
      if (r.targets) {
        seen.add(r.routed);
        if (r.routed !== (r.bucket !== null) || r.bucket === undefined) faults.push(`routed ${r.routed} with bucket ${r.bucket}`);
        const sideCall = campaignsForLead({ campaigns, email: l.email, clientTag: ctx.tag, freemailDomains: FREE, instanceSide: ctx.sides });
        const keys = new Set(sideCall.targets.map((c) => `${c.instance_url ?? ""}|${c.id}`));
        if (!r.targets.every((t) => keys.has(`${t.instance_url ?? ""}|${t.id}`))) faults.push(`a target outside the lead's side: ${JSON.stringify(r.targets)}`);
      } else {
        seen.add(err.includes('no campaign for the "'));
        if (/undefined|"null"/.test(err)) faults.push(`reason ${err}`);
      }
    }
    if (seen.size > 1) faults.push(`routed differs between the leads of one batch: ${JSON.stringify(campaigns)}`);
  }
  check(`${mixedRuns} leads of random batches (today's stamps, routing stamps, the per-provider names): routed is the same for every lead of a batch, a bucket exactly when routed, never "undefined" or "null" in a reason, never a target off the lead's side`,
    faults.length === 0, faults.slice(0, 3).join("\n"));

  // A retry reuses the targets its item saved.
  const saved = [{ id: "12", instance_url: OH }, { id: "12", instance_url: OH }];
  check("a retry attaches to the targets its item saved, de-duplicated, whatever the routing would choose now",
    same((await runNew(v2(B2B_NEW), lead(COMPANY, "Google"), CTX, saved)).targets, [{ id: "12", instance_url: OH }]) &&
      same((await runNew(v2(B2B_NEW), lead("x@gmail.com", "Google"), CTX, saved)).targets, [{ id: "12", instance_url: OH }]) &&
      same((await runNew(v2(B2B_NEW), lead(COMPANY, "Google"), CTX, [])).targets, tgt(N.gc)));

  check("installSideOf: each install's fixed side, none for an install in no group, and the default install's for a campaign that names none",
    same([OH, PC, FR, PO, UNK, ""].map(workerInstallSideOf), ["b2b", "b2c", "b2b", "b2c", null, "b2b"]) &&
      installSideOfWith(PC)("") === "b2c" && installSideOfWith("mail.made-up-default.example")("") === null);
}

// ── G. gatherCycle ──────────────────────────────────────────────────────────

/** A pool that answers gatherCycle's statements for one claimed batch, and records them. */
function recordingPool(batch, cancelled) {
  const calls = [];
  const leads = [{ id: "00000000-0000-4000-8000-000000000001", email: "someone@acmecleaning.example" }];
  return {
    calls,
    query: async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("set status = 'gathering'")) return { rows: [batch], rowCount: 1 };
      if (sql === SHARE_CANCEL) return { rows: [], rowCount: cancelled };
      if (sql === RECEIVE_BLOCK) return { rows: [{ block: null }], rowCount: 1 };
      if (sql.startsWith("select l.id, l.email from leads l")) return { rows: leads, rowCount: leads.length };
      if (sql.includes("fn_lead_filter_conditions")) return { rows: [{ conds: [] }], rowCount: 1 };
      if (sql.includes("update push_batches set total = $2")) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
}
/** The worker's gatherCycle over one batch. withNew: given the stop's two names too (false: as test-question-variables.mjs builds it). */
async function runGather(batch, { withNew = true, cancelled = 1 } = {}) {
  const pool = recordingPool(batch, cancelled);
  const logs = [];
  const quiet = { log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };
  const failed = [];
  const staleCalls = [];
  const spy = (...a) => { staleCalls.push(a); return staleScriptBatchReason(...a); };
  const fn = new AsyncFunction(...GATHER_NAMES, ...(withNew ? ["staleScriptBatchReason", "installSideOf"] : []), gatherBody);
  const ret = await fn(pool, () => "", isSharePush, async (_id, msg) => { failed.push(msg); }, ELIGIBLE, NOT_SENT, SHARE_CANCEL, RECEIVE_BLOCK,
    new Function("batch", "block", stopBody), 5000, quiet, ...(withNew ? [spy, workerInstallSideOf] : []));
  const cancels = pool.calls.filter((c) => c.sql === SHARE_CANCEL);
  const gathered = pool.calls.some((c) => c.sql.includes("update push_batches set total = $2"));
  return { ret, calls: pool.calls, cancels, gathered, logs, failed, staleCalls };
}

async function partG() {
  section("G. gatherCycle, cut out of its source and run on a recording pool");
  if (!gatherBody || !stopBody || !SHARE_CANCEL) {
    check("(gatherCycle could be cut out of the worker)", false);
    return;
  }
  const opts = (source, extra = {}) => ({ includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false, source, force: true, ...extra });
  const ppCampaign = { id: "13", name: "TAG: Proofpoint (Cleaning Client)", instance_url: OH, side: "b2b" };
  const segCampaign = { id: "18", name: "TAG: SEGs (Cleaning Client)", instance_url: OH, side: "b2b", bucket: "seg" };
  const mk = (pushOptions, campaigns, id = randomUUID()) => ({ id, client_tag: "TAG", push_options: pushOptions, campaigns,
    selected_ids: ["00000000-0000-4000-8000-000000000001"], filters: null, range_from: null, range_to: null, max_leads: null });
  check("(the script sources the stop reads are the refill's, the swap's and the bounce re-push's)",
    same([...SCRIPT_BATCH_SOURCES].sort(), [REFILL_SOURCE, SWAP_SOURCE, REPUSH_SOURCE].sort()));

  for (const [what, source, extra] of [["the refill's put-backs", REFILL_SOURCE, { kind: "putback" }], ["the swap's new leads", SWAP_SOURCE, { kind: "new", skipAlreadySent: true }],
    ["the bounce re-push", REPUSH_SOURCE, { kind: "bounce_repush" }]]) {
    const b = mk(opts(source, extra), [ppCampaign]);
    const r = await runGather(b);
    check(`${what} naming a per-provider campaign without commit B's mark: cancelled right after the claim with the stop's reason, nothing gathered`,
      r.ret === true && r.calls.length === 2 && r.cancels.length === 1 && same(r.cancels[0].params, [b.id, STALE_SCRIPT_REASON]) && !r.gathered &&
        r.failed.length === 0 && r.logs.includes(`batch ${b.id} (${source}, TAG): ${STALE_SCRIPT_REASON}`),
      JSON.stringify({ calls: r.calls.map((c) => c.sql.slice(0, 40)), logs: r.logs, failed: r.failed }));
    const marked = await runGather(mk(opts(source, { ...extra, routing: 2 }), [ppCampaign]));
    const old = await runGather(mk(opts(source, extra), [segCampaign]));
    check(`... with the mark (routing: 2), or naming old campaigns only: gathered as before`,
      marked.ret === true && marked.cancels.length === 0 && marked.gathered && old.cancels.length === 0 && old.gathered &&
        marked.failed.length === 0 && old.failed.length === 0);
  }
  const lost = await runGather(mk(opts(REFILL_SOURCE), [ppCampaign]), { cancelled: 0 });
  check("a cancel that finds the batch no longer gathering (cancelled meanwhile) is logged as such and nothing is gathered",
    lost.ret === true && lost.cancels.length === 1 && !lost.gathered && lost.logs.some((l) => l.endsWith("was cancelled during gather")));

  const popup = await runGather(mk(null, [ppCampaign]));
  const noSource = await runGather(mk({ includeAlreadyPushed: true }, [ppCampaign]));
  const sharePush = await runGather({ ...mk(opts("share", { skipAlreadySent: true }), [ppCampaign]) });
  const promote = await runGather(mk(opts("promote"), [ppCampaign]));
  check("a batch with no source (the export popup's) never reaches the check; a share or promote push does, and is gathered",
    popup.staleCalls.length === 0 && noSource.staleCalls.length === 0 && popup.gathered && noSource.gathered &&
      sharePush.staleCalls.length === 1 && sharePush.gathered && promote.staleCalls.length === 1 && promote.gathered &&
      [popup, noSource, sharePush, promote].every((r) => r.cancels.length === 0 && r.failed.length === 0));
  const cut = await Promise.all([mk(null, [ppCampaign]), mk({ includeAlreadyPushed: true, retryFailed: true }, [segCampaign])]
    .map((b) => runGather(b, { withNew: false })));
  check("gatherCycle cut out as scripts/test-question-variables.mjs cuts it (without the stop's names) still gathers its batches, which name no source",
    cut.every((r) => r.ret === true && r.gathered && r.failed.length === 0), JSON.stringify(cut.map((r) => r.failed)));

  const gmail = (instance_url) => ({ id: "41", name: "TAG: Gmail (Cleaning Client)", ...(instance_url === undefined ? {} : { instance_url }) });
  const read = async (c) => (await runGather(mk(opts(REFILL_SOURCE, { kind: "putback" }), [c]))).cancels.length === 1;
  check("the stop reads a campaign with no side stamp on its install's side: \"Gmail\" is Gmail on a B2C install (cancelled), Google + Custom on a B2B one, and on the default install for a campaign naming none (gathered)",
    same([await read(gmail(PC)), await read(gmail(OH)), await read(gmail(undefined)), await read(gmail(UNK))], [true, false, false, true]));
}

// ── W. The worker against a made-up Bison ──────────────────────────────────

const RUN = randomUUID().slice(0, 6);
const HOST = "xrw.xxtest.example";
const I_B2B = "rw-b2b.xxtest.example";
const I_B2C = "rw-b2c.xxtest.example";
const KEYS = { [I_B2B]: "xrw-made-up-key-b2b", [I_B2C]: "xrw-made-up-key-b2c" };
const TAG = "XRWA";
const biz = (who) => `xrw-${who}-${RUN}@${HOST}`;
const free = (who, domain = "gmail.com") => `xrw-${who}-${RUN}@${domain}`;
const FREE_LEADS_RE = "^xrw-.*@(gmail|hotmail|yahoo)\\.com$";

// The made-up Bison the worker talks to (child process preload). Plan from
// XRW_PLAN ({ hosts, firstId: { host: n } }; ids differ in every run), every
// request appended to XRW_LOG with the step XRW_STEP. One String.raw text: no
// backticks or template slots.
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.XRW_PLAN, "utf8"));
const LOG = process.env.XRW_LOG;
const STEP = process.env.XRW_STEP || "";
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const states = {};
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, body: body };
  if (plan.hosts.indexOf(u.hostname) < 0) {
    entry.status = "refused";
    appendFileSync(LOG, JSON.stringify(entry) + "\n");
    throw Object.assign(new TypeError("fetch failed: no network in this test"), { cause: { code: "ECONNREFUSED" } });
  }
  const state = states[u.hostname] || (states[u.hostname] = { next: plan.firstId[u.hostname], byId: {}, byEmail: {}, members: {} });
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
    return reply(200, { data: { id: Number(parts[2]), name: "XRWA: Made-up campaign " + parts[2], status: "active", total_leads: n } });
  }
  return reply(404, { message: "not found" });
};
`;
const PLAN_FILE = join(tmpdir(), `xrw-bison-plan-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `xrw-bison-log-${RUN}.jsonl`);
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const runs = []; // { step, scope, status, out } of every worker run

const SCOPE_B2B = { PUSH_INSTANCE: I_B2B };
const SCOPE_B2C = { PUSH_INSTANCE: I_B2C };
const SCOPE_SPAN = { PUSH_SPAN_ONLY: "1" };

function runWorker(step, scope) {
  const n = runs.length + 1;
  writeFileSync(PLAN_FILE, JSON.stringify({ hosts: [I_B2B, I_B2C], firstId: { [I_B2B]: n * 100_000 + 1, [I_B2C]: n * 100_000 + 50_001 } }));
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, WORKER], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), PUSH_WORKER_ONCE: "1", ...scope,
      PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      XRW_PLAN: PLAN_FILE, XRW_LOG: LOG_FILE, XRW_STEP: step,
    },
    encoding: "utf8",
    timeout: 180_000,
  });
  const run = { step, scope, status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  runs.push(run);
  return run;
}

let pool = null;
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

/** Runs the worker in one scope until none of these batches is open (at most eight runs); the output of every run. */
async function drain(step, scope, ids) {
  let out = "";
  let status = 0;
  for (let i = 0; i < 8; i++) {
    const open = await one(
      `SELECT count(*)::int AS n FROM push_batches b
        WHERE b.id = ANY($1::uuid[])
          AND (b.status IN ('pending', 'gathering') OR (b.status = 'processing' AND EXISTS (
                SELECT 1 FROM push_items i WHERE i.batch_id = b.id AND i.status IN ('pending', 'pushing'))))`,
      [ids]
    );
    if (open.n === 0) break;
    const r = runWorker(step, scope);
    out += r.out;
    status = r.status;
    if (r.status !== 0) break;
  }
  return { status, out };
}

async function cleanup() {
  // push_items go with their batch (ON DELETE CASCADE); a stray row by its address.
  await pool.query(`DELETE FROM push_batches WHERE client_tag = $1`, [TAG]);
  await pool.query(`DELETE FROM push_items WHERE email LIKE $1 OR email ~ $2`, [`xrw-%@${HOST}`, FREE_LEADS_RE]);
  await pool.query(`DELETE FROM client_tags WHERE tag = $1 AND name LIKE 'Made-up xrw%'`, [TAG]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1 OR email ~ $2`, [`xrw-%@${HOST}`, FREE_LEADS_RE]);
}

const LEAD_COLS = `email, first_name, last_name, title, company, city, state, domain,
                   country_code, location_status, email_type, validation_status, source, esp`;
/** One made-up lead: { id, email, esp }. */
async function newLead(email, esp) {
  return one(
    `INSERT INTO leads (${LEAD_COLS})
     VALUES ($1, 'First', 'Madeup', 'Owner', 'Xrw Made-up Co', 'Phoenix', 'AZ', $2, 'US', 'resolved', 'personal', 'valid', 'Made-up xrw', $3)
     RETURNING id, email, esp`,
    [email, email.split("@")[1], esp]
  );
}
/** Made-up leads by name: [name, email, esp] -> { name: { id, email, esp } }. */
async function leadsOf(list) {
  const out = {};
  for (const [name, email, esp] of list) out[name] = await newLead(email, esp);
  return out;
}
/** A made-up push batch of these leads. */
async function newBatch(campaigns, leads, { status = "pending", pushOptions = null } = {}) {
  return (await one(
    `INSERT INTO push_batches (campaigns, selected_ids, client_tag, status, push_options) VALUES ($1::jsonb, $2::uuid[], $3, $4, $5::jsonb) RETURNING id`,
    [JSON.stringify(campaigns), Object.values(leads).map((l) => l.id), TAG, status, pushOptions ? JSON.stringify(pushOptions) : null]
  )).id;
}
/** Each lead's item as "sent <campaign ids>" or "<status>: <error>", by the lead's name. */
async function outcomes(batchId, leads) {
  const rows = await all(`SELECT lead_id, status, error, target_campaigns FROM push_items WHERE batch_id = $1`, [batchId]);
  const byLead = new Map(rows.map((r) => [r.lead_id, r]));
  const out = {};
  for (const [name, l] of Object.entries(leads)) {
    const r = byLead.get(l.id);
    out[name] = !r ? "no item" : r.status === "sent" ? `sent ${(r.target_campaigns ?? []).map((t) => t.id).join(",")}` : `${r.status}: ${r.error}`;
  }
  return out;
}
/**
 * Where the made-up Bison put each sent item of a batch in these steps, against
 * its saved targets: the problems, none when every sent item was attached to
 * exactly its targets (and recorded as attached to each), on their installs.
 */
async function landingProblems(batchId, campaigns, steps) {
  const attached = new Map(); // `${host}|${campaign}` -> Set of Bison lead ids
  for (const e of readLog()) {
    if (!steps.includes(e.step) || e.method !== "POST" || e.status !== 200) continue;
    const p = e.path.split("/").filter(Boolean);
    if (p[0] !== "api" || p[1] !== "campaigns" || p[3] !== "leads" || p[4] !== "attach-leads") continue;
    const k = `${e.host}|${p[2]}`;
    if (!attached.has(k)) attached.set(k, new Set());
    for (const id of e.body?.lead_ids ?? []) attached.get(k).add(String(id));
  }
  const rows = await all(`SELECT lead_id, status, target_campaigns, attached_ids, bison_ids FROM push_items WHERE batch_id = $1 AND status = 'sent'`, [batchId]);
  const problems = [];
  for (const r of rows) {
    const want = (r.target_campaigns ?? []).map((t) => `${t.instance_url}|${t.id}`).sort();
    const got = campaigns.map((c) => `${c.instance_url}|${c.id}`)
      .filter((k) => attached.get(k)?.has(String(r.bison_ids?.[k.split("|")[0]]))).sort();
    if (!same(got, [...new Set(want)]) || !same([...r.attached_ids].sort(), (r.target_campaigns ?? []).map((t) => String(t.id)).sort())) {
      problems.push({ lead: r.lead_id, targets: want, inBison: got, attached_ids: r.attached_ids });
    }
  }
  return problems;
}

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
  const b2b = (id, name, extra = {}) => ({ id, name: `${TAG}: ${name}`, instance_url: I_B2B, side: "b2b", ...extra });
  const b2c = (id, name, extra = {}) => ({ id, name: `${TAG}: ${name}`, instance_url: I_B2C, side: "b2c", ...extra });
  /** Today's stamp: the bucket legacyBucketFromName reads in the name, as push-stamp.ts stamps it before commit B. */
  const today = (c) => (legacyBucketFromName(c.name) ? { ...c, bucket: legacyBucketFromName(c.name) } : c);
  const reason = (why, esp) => `skipped: ${why} (email: personal, esp: ${esp ?? "unknown"})`;

  // W1. Batches stamped today: the worker routes them by today's rule.
  const L1 = await leadsOf([["google", biz("w1-google"), "Google"], ["outlook", biz("w1-outlook"), "Microsoft / Outlook"],
    ["mimecast", biz("w1-mimecast"), "Mimecast"], ["proofpoint", biz("w1-proofpoint"), "Proofpoint"], ["none", biz("w1-none"), null],
    ["sophos", biz("w1-sophos"), "Sophos"], ["gmail", free("w1-gmail"), "Google"]]);
  const L1b = await leadsOf([["google", biz("w1b-google"), "Google"]]);
  const conds = (await one(`SELECT fn_client_eligibility_conditions($1) AS c`, [TAG])).c ?? [];
  const allIds = [...Object.values(L1), ...Object.values(L1b)].map((l) => l.id);
  const eligible = (await all(`SELECT l.id FROM leads l WHERE l.id = ANY($1::uuid[])${conds.length ? ` AND ${conds.join(" AND ")}` : ""}`, [allIds])).length;
  check("(the made-up leads pass the made-up client's push-time conditions)", eligible === allIds.length, `${eligible} of ${allIds.length}`);
  const W1C = [b2b("9101", "SEGs (Cleaning Client)"), b2b("9102", "Outlook (Cleaning Client)"), b2b("9103", "Google + Custom (Cleaning Client)")].map(today);
  const W1bC = W1C.slice(0, 2);
  const W1 = await newBatch(W1C, L1);
  const W1b = await newBatch(W1bC, L1b);
  const r1 = await drain("w1", SCOPE_B2B, [W1, W1b]);
  check("the worker ran and exited cleanly (W1)", r1.status === 0, r1.out.slice(-800));
  check("W1. today's stamps (seg, outlook, default): each lead to the campaign of its bucket by today's rule, as before commit A",
    same(await outcomes(W1, L1), {
      google: "sent 9103", outlook: "sent 9102", mimecast: "sent 9101", proofpoint: "sent 9101", none: "sent 9103", sophos: "sent 9101",
      gmail: reason('no B2C campaign on this batch; no campaign for the "default" bucket', "Google"),
    }), JSON.stringify(await outcomes(W1, L1)));
  check("... and a lead whose bucket has no campaign in the batch is skipped with it, worded as before",
    same(await outcomes(W1b, L1b), { google: reason('no campaign for the "default" bucket', "Google") }), JSON.stringify(await outcomes(W1b, L1b)));
  const p1 = await landingProblems(W1, W1C, ["w1"]);
  check("... in Bison, each sent lead was attached to exactly its targets", p1.length === 0, JSON.stringify(p1.slice(0, 3)));

  // W2. A batch naming the per-provider set with today's stamps (a reverted commit B, a script from an old checkout).
  const L2 = await leadsOf([["google", biz("w2-google"), "Google"], ["o365", biz("w2-o365"), "Office 365"], ["mimecast", biz("w2-mimecast"), "Mimecast"],
    ["sophos", biz("w2-sophos"), "Sophos"], ["proofpoint", biz("w2-proofpoint"), "Proofpoint"], ["gmail", free("w2-gmail"), "Google"]]);
  const W2C = [b2b("9201", "Google + Custom (Cleaning Client)"), b2b("9202", "Outlook (Cleaning Client)"), b2b("9203", "Mimecast (Cleaning Client)"),
    b2b("9204", "Other SEGs (Cleaning Client)")].map(today);
  const before = (await runToday(W2C, lead(COMPANY, "Google"), { tag: TAG, sides: new Map([[`${TAG}|${I_B2B}`, "b2b"], [`${TAG}|${I_B2C}`, "b2c"]]) })).targets;
  const W2 = await newBatch(W2C, L2);
  const r2 = await drain("w2", SCOPE_B2B, [W2]);
  check("the worker ran and exited cleanly (W2)", r2.status === 0, r2.out.slice(-800));
  check("W2. a batch naming the per-provider set: read by its names, so a Google lead goes to Google + Custom only (the worker before commit A also put it into Mimecast)",
    same(await outcomes(W2, L2), {
      google: "sent 9201", o365: "sent 9202", mimecast: "sent 9203", sophos: "sent 9204",
      proofpoint: reason('no campaign for the "proofpoint" bucket', "Proofpoint"),
      gmail: reason('no B2C campaign on this batch; no campaign for the "gmail" bucket', "Google"),
    }) && same(before?.map((t) => t.id), ["9201", "9203"]), JSON.stringify({ got: await outcomes(W2, L2), before }));
  const p2 = await landingProblems(W2, W2C, ["w2"]);
  check("... in Bison, each sent lead was attached to exactly its targets", p2.length === 0, JSON.stringify(p2.slice(0, 3)));

  // W3. Commit B's routing stamps across the client's two installs (the span worker). The old SEGs' covers leave out
  // proofpoint: the client's Proofpoint campaign exists (paused) but is not in the batch.
  const W3C = [
    b2b("9301", "SEGs (Cleaning Client)", { bucket: "seg", routing: { v: 2, side: "b2b", covers: ["mimecast", "barracuda", "cisco", "other_segs"] } }),
    b2b("9302", "Google + Custom (Cleaning Client)", { bucket: "google_custom", routing: { v: 2, side: "b2b", covers: ["google_custom"] } }),
    b2b("9303", "Outlook (Cleaning Client)", { bucket: "outlook", routing: { v: 2, side: "b2b", covers: ["outlook"] } }),
    b2c("9311", "Gmail (Cleaning Client)", { bucket: "gmail", routing: { v: 2, side: "b2c", covers: ["gmail"] } }),
    b2c("9312", "Outlook (Cleaning Client)", { bucket: "outlook", routing: { v: 2, side: "b2c", covers: ["outlook"] } }),
    b2c("9313", "Other (Legacy) (Cleaning Client)", { bucket: "other", routing: { v: 2, side: "b2c", covers: ["other"] } }),
  ];
  const bare = W3C.map((c) => {
    const plain = { ...c };
    delete plain.bucket;
    delete plain.routing;
    return plain;
  });
  const proofpointPaused = b2b("9399", "Proofpoint (Cleaning Client)");
  check("(W3's stamps are the ones commit B writes: role and covers over the install's campaigns, the paused Proofpoint included)",
    same(v2(bare.slice(0, 3), [...bare.slice(0, 3), proofpointPaused]), W3C.slice(0, 3)) && same(v2(bare.slice(3)), W3C.slice(3)),
    JSON.stringify(v2(bare.slice(0, 3), [...bare.slice(0, 3), proofpointPaused])));
  const L3 = await leadsOf([["google", biz("w3-google"), "Google"], ["proofpoint", biz("w3-proofpoint"), "Proofpoint"],
    ["mimecast", biz("w3-mimecast"), "Mimecast"], ["outlook", biz("w3-outlook"), "Microsoft / Outlook"],
    ["gmail", free("w3-gmail"), "Microsoft / Outlook"], ["hotmail", free("w3-hotmail", "hotmail.com"), null], ["yahoo", free("w3-yahoo", "yahoo.com"), "Mimecast"]]);
  const W3 = await newBatch(W3C, L3);
  const r3 = await drain("w3", SCOPE_SPAN, [W3]);
  check("the span worker ran and exited cleanly (W3)", r3.status === 0, r3.out.slice(-800));
  check("W3. routing stamps: each company lead to its bucket's campaign by its esp, each freemail lead by its address, one install each; the Proofpoint lead held (skipped with its bucket), never sent to the old SEGs",
    same(await outcomes(W3, L3), {
      google: "sent 9302", proofpoint: reason('no campaign for the "proofpoint" bucket', "Proofpoint"), mimecast: "sent 9301", outlook: "sent 9303",
      gmail: "sent 9311", hotmail: "sent 9312", yahoo: "sent 9313",
    }), JSON.stringify(await outcomes(W3, L3)));
  const p3 = await landingProblems(W3, W3C, ["w3"]);
  check("... in Bison, each sent lead was attached to exactly its targets", p3.length === 0, JSON.stringify(p3.slice(0, 3)));

  // W4. Script batches: from an old checkout (cancelled before any gather) and from an up-to-date one (pushed).
  const run = `xrw-${RUN}`;
  const putback = (extra = {}) => ({ includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false, source: REFILL_SOURCE, kind: "putback",
    cycle: "2026-12-16", run, force: true, ...extra });
  const swapNew = { includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false, source: SWAP_SOURCE, kind: "new", run, trim_id: 1,
    force: true, skipAlreadySent: true };
  const repush = { includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false, source: REPUSH_SOURCE, kind: "bounce_repush", run, force: true };
  const L4 = {
    s1: await leadsOf([["a", biz("w4-s1"), "Google"]]), s2: await leadsOf([["a", biz("w4-s2"), "Google"]]),
    s3: await leadsOf([["a", biz("w4-s3"), "Mimecast"]]), s4: await leadsOf([["a", biz("w4-s4"), "Google"]]),
    s5: await leadsOf([["a", free("w4-s5"), "Google"]]),
  };
  const C4 = {
    s1: [b2b("9401", "Proofpoint (Cleaning Client)")],
    s2: [b2b("9402", "Proofpoint (Cleaning Client)")],
    s3: [b2b("9403", "SEGs (Cleaning Client)")],
    s4: [today(b2b("9404", "Gmail (Cleaning Client)"))],
    s5: [today(b2c("9405", "Gmail (Cleaning Client)"))],
  };
  const S = {
    s1: await newBatch(C4.s1, L4.s1, { pushOptions: putback() }),
    s2: await newBatch(C4.s2, L4.s2, { pushOptions: putback({ routing: 2 }) }),
    s3: await newBatch(C4.s3, L4.s3, { pushOptions: swapNew }),
    s4: await newBatch(C4.s4, L4.s4, { pushOptions: repush }),
    s5: await newBatch(C4.s5, L4.s5, { pushOptions: repush }),
  };
  const r4 = await drain("w4", SCOPE_B2B, [S.s1, S.s2, S.s3, S.s4]);
  const r4c = await drain("w4c", SCOPE_B2C, [S.s5]);
  check("the workers ran and exited cleanly (W4)", r4.status === 0 && r4c.status === 0, (r4.out + r4c.out).slice(-800));
  const rowOf = (id) => one(`SELECT status, error, completed_at IS NOT NULL AS done, (SELECT count(*)::int FROM push_items i WHERE i.batch_id = b.id) AS items
                               FROM push_batches b WHERE b.id = $1`, [id]);
  const s1 = await rowOf(S.s1);
  const s5 = await rowOf(S.s5);
  const touched = readLog().filter((e) => /\/api\/campaigns\/(9401|9405)\b/.test(e.path));
  check("W4. a refill put-back and a bounce re-push from an old checkout, naming a per-provider campaign (Proofpoint on B2B, Gmail on B2C): cancelled before any gather, with the stop's reason, and logged",
    same(s1, { status: "cancelled", error: STALE_SCRIPT_REASON, done: true, items: 0 }) && same(s5, { status: "cancelled", error: STALE_SCRIPT_REASON, done: true, items: 0 }) &&
      r4.out.includes(`batch ${S.s1} (${REFILL_SOURCE}, ${TAG}): ${STALE_SCRIPT_REASON}`) &&
      r4c.out.includes(`batch ${S.s5} (${REPUSH_SOURCE}, ${TAG}): ${STALE_SCRIPT_REASON}`) && touched.length === 0,
    JSON.stringify({ s1, s5, touched: touched.length }));
  check("... while the same put-back with commit B's mark, a swap batch naming the old SEGs, and a re-push naming \"Gmail\" on a B2B install (Google + Custom there) are pushed",
    same(await outcomes(S.s2, L4.s2), { a: "sent 9402" }) && same(await outcomes(S.s3, L4.s3), { a: "sent 9403" }) &&
      same(await outcomes(S.s4, L4.s4), { a: "sent 9404" }),
    JSON.stringify([await outcomes(S.s2, L4.s2), await outcomes(S.s3, L4.s3), await outcomes(S.s4, L4.s4)]));

  // W5. A retry: the item's saved targets are reused, de-duplicated, whatever the routing would choose now.
  const L5 = await leadsOf([["a", biz("w5-retry"), "Google"]]);
  const W5C = [b2b("9501", "Google + Custom (Cleaning Client)"), b2b("9502", "Outlook (Cleaning Client)")].map(today);
  const W5 = await newBatch(W5C, L5, { status: "processing" });
  await pool.query(`UPDATE push_batches SET total = 1 WHERE id = $1`, [W5]);
  await pool.query(
    `INSERT INTO push_items (batch_id, lead_id, email, status, attempts, error, target_campaigns) VALUES ($1, $2, $3, 'pending', 1, 'a made-up earlier failure', $4::jsonb)`,
    [W5, L5.a.id, L5.a.email, JSON.stringify([{ id: "9502", instance_url: I_B2B }, { id: "9502", instance_url: I_B2B }])]
  );
  const r5 = await drain("w5", SCOPE_B2B, [W5]);
  const item5 = await one(`SELECT status, target_campaigns, attached_ids FROM push_items WHERE batch_id = $1`, [W5]);
  check("the worker ran and exited cleanly (W5)", r5.status === 0, r5.out.slice(-800));
  check("W5. a retry attaches to the targets its item saved (Outlook), de-duplicated, though its Google lead would route to Google + Custom now",
    item5?.status === "sent" && same(item5.target_campaigns, [{ id: "9502", instance_url: I_B2B }]) && same(item5.attached_ids, ["9502"]) &&
      (await landingProblems(W5, W5C, ["w5"])).length === 0, JSON.stringify(item5));

  // W7. The overflow rule's stamps (scripts/lib/campaign-overflow.mjs, as the push route writes them when the operator ticks a full
  // Google + Custom campaign and its 2): the full one covers nothing in the batch.
  const W7C = [
    b2b("9701", "Google + Custom (Cleaning Client)", { bucket: "google_custom", routing: { v: 2, side: "b2b", covers: ["google_custom"] } }),
    b2b("9702", "Google + Custom 2 (Cleaning Client)", { bucket: "google_custom", routing: { v: 2, side: "b2b", covers: ["google_custom"] } }),
    b2b("9703", "Outlook (Cleaning Client)", { bucket: "outlook", routing: { v: 2, side: "b2b", covers: ["outlook"] } }),
  ];
  const W7R = W7C.map((c) => ({ ...c, routing: { ...c.routing, covers: [...c.routing.covers] } }));
  const facts7 = { 9701: { id: 9701, status: "active", leads: 53_120 }, 9702: { id: 9702, status: "draft", leads: 0 }, 9703: { id: 9703, status: "active", leads: 5 } };
  const decided7 = overflowStamps(W7R, (c) => facts7[String(c.id)] ?? null, 50_000);
  check("(W7's stamps: the overflow rule's, the full campaign covering nothing)",
    same(W7R.map((c) => [c.id, c.routing.covers]), [["9701", []], ["9702", ["google_custom"]], ["9703", ["outlook"]]]) && decided7.decided.length === 1,
    JSON.stringify(decided7));
  const L7 = await leadsOf([["google", biz("w7-google"), "Google"], ["outlook", biz("w7-outlook"), "Microsoft / Outlook"]]);
  const L7u = await leadsOf([["google", biz("w7u-google"), "Google"]]);
  const W7 = await newBatch(W7R, L7);
  const W7u = await newBatch(W7C, L7u);
  const r7 = await drain("w7", SCOPE_B2B, [W7, W7u]);
  check("the worker ran and exited cleanly (W7)", r7.status === 0, r7.out.slice(-800));
  const item7 = await one(`SELECT status, error, attached_ids FROM push_items WHERE batch_id = $1 AND lead_id = $2`, [W7, L7.google.id]);
  check("W7. both ticked, with the overflow rule's stamps: the Google lead only into the 2, sent with no partial note; the Outlook lead into Outlook",
    same(await outcomes(W7, L7), { google: "sent 9702", outlook: "sent 9703" }) && item7?.error === null && same(item7?.attached_ids, ["9702"]),
    JSON.stringify({ got: await outcomes(W7, L7), item7 }));
  check("... the same batch with today's stamps: the Google lead into both", same(await outcomes(W7u, L7u), { google: "sent 9701,9702" }),
    JSON.stringify(await outcomes(W7u, L7u)));
  const p7 = await landingProblems(W7, W7R, ["w7"]);
  check("... in Bison, each sent lead was attached to exactly its targets", p7.length === 0, JSON.stringify(p7.slice(0, 3)));

  // W6. The marker.
  const scopes = new Set(runs.map((r) => JSON.stringify(r.scope)));
  const markers = runs.map((r) => r.out.split("\n").filter((l) => l === MARKER).length);
  check(`W6. every worker run (${runs.length}: per install and for the batches spanning two) printed the routing reader's marker once, right after its start-up line`,
    runs.length > 0 && markers.every((n) => n === 1) && scopes.size === 3 &&
      runs.every((r) => { const lines = r.out.split("\n"); const i = lines.indexOf(MARKER); return i > 0 && lines[i - 1].startsWith("push-worker up"); }),
    JSON.stringify({ markers, scopes: [...scopes] }));
  const log = readLog();
  check("the worker reached only the made-up Bison", log.length > 0 && log.every((e) => (e.host === I_B2B || e.host === I_B2C) && e.status !== "refused"),
    JSON.stringify(log.filter((e) => (e.host !== I_B2B && e.host !== I_B2C) || e.status === "refused").slice(0, 3)));
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  partS();
  await partR();
  await partG();
  let cleaned = null;
  if (PURE) {
    console.log("\nSKIP part W (no database: DATABASE_URL is not set, or --pure)");
  } else {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    const clash = await all(`SELECT tag FROM client_tags WHERE tag = $1 AND (name IS NULL OR name NOT LIKE 'Made-up xrw%')`, [TAG]);
    if (clash.length) {
      console.error(`Refusing to run part W: client tag ${TAG} exists and is not this test's.`);
      await pool.end().catch(() => {});
      process.exit(1);
    }
    try {
      await cleanup();
      await pool.query(
        `INSERT INTO client_tags (tag, b2b_instance, b2c_instance, status, client_type, name) VALUES ($1, $2, $3, 'Active', 'Cleaning', $4)`,
        [TAG, I_B2B, I_B2C, "Made-up xrw client"]
      );
      await partW();
    } catch (e) {
      check("part W finished without an exception", false, e?.stack ?? String(e));
    } finally {
      try {
        await cleanup();
        const left = await one(
          `SELECT (SELECT count(*) FROM client_tags WHERE tag = $1)::int AS tags,
                  (SELECT count(*) FROM leads WHERE email LIKE $2 OR email ~ $3)::int AS leads,
                  (SELECT count(*) FROM push_batches WHERE client_tag = $1)::int AS batches,
                  (SELECT count(*) FROM push_items WHERE email LIKE $2 OR email ~ $3)::int AS items`,
          [TAG, `xrw-%@${HOST}`, FREE_LEADS_RE]
        );
        cleaned = left.tags === 0 && left.leads === 0 && left.batches === 0 && left.items === 0;
        section("N. Nothing reached the network, everything removed");
        check("everything this test made is removed", cleaned, JSON.stringify(left));
      } catch (e) {
        console.error("cleanup failed:", e?.message ?? e);
        cleaned = false;
      }
      for (const f of [PLAN_FILE, LOG_FILE]) rmSync(f, { force: true });
      await pool.end().catch(() => {});
    }
  }
  if (PURE) section("N. Nothing reached the network");
  check("the test process made no network call", parentRefused === 0, String(parentRefused));
  if (cleaned !== null) console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(counts.failed === 0 && cleaned !== false ? 0 : 1);
}

await main();
