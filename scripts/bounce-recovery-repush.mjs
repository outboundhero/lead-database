#!/usr/bin/env node
// bounce-recovery-repush.mjs — puts the contacts whose Bison "bounced" mark
// was cleared (scripts/bounce-recovery-bison.mjs) back into their own client's
// campaigns, never into the campaign they bounced in. It queues ordinary push
// batches (one per client and target campaign, naming only that campaign), so
// the push worker runs them unchanged and still checks every lead. The rules
// are in scripts/lib/bounce-recovery-repush.mjs; the log is the
// bounce_recovery_repush table.
//
// A contact goes into the campaign of its own ESP bucket by the per-provider
// routing (TASK-5B Step 2: targetFor), and each batch carries that campaign's
// routing stamp. Run it from an up-to-date checkout (git pull first): the
// push worker cancels a put-back batch from a checkout older than that
// routing which names a per-provider campaign (Proofpoint, Gmail, ...), and
// its contacts wait again.
//
// Usage:
//   node --env-file=.env.local scripts/bounce-recovery-repush.mjs [--install <domain>] [--client TAG[,TAG]] [--max N] [--check-live N]
//        dry run: reads the database and each install's campaign list (GETs
//        only), makes no per-contact Bison read unless --check-live N (N
//        read-only lookups), writes nothing
//   node --env-file=.env.local scripts/bounce-recovery-repush.mjs --commit --max N [--install <domain>] [--client TAG] [--pace 300]
//        settles what earlier runs queued, then reads live and queues at most
//        N contacts (N at most 20,000). Needs the 'bounce_recovery' switch on
//        with its repush key true, and REPLYROUTER_URL + HARD_RESET_FEED_KEY
//        (a client whose hard reset is running is left until the next run).
//        The first one is the canary: --max 20, then a live look at those
//        contacts in their new campaigns before anything larger.
//   node --env-file=.env.local scripts/bounce-recovery-repush.mjs --undo <run> [--commit]
//        cancels the run's open batches; once every item has finished and 10
//        minutes have passed (run it again until it says so), queues each
//        placed contact for removal from its TARGET campaign (reason
//        bounce_repush) and marks the run's rows undone. Then:
//        node scripts/bison-campaign-removal-worker.mjs --reason=bounce_repush --dry-run (then without it).
//        An undo needs no switch. Emails already sent stay sent.
//   node --env-file=.env.local scripts/bounce-recovery-repush.mjs --report [<run>]
//        a run's counts and rows (the latest put-back run by default)
//
// Env: DATABASE_URL, EMAILBISON_KEYS, REPLYROUTER_URL, HARD_RESET_FEED_KEY.
import { randomUUID } from "node:crypto";
import {
  argOf, finishRun, intArg, makePool, readSwitch, startRun, targetOf, tx,
} from "./lib/bounce-recovery.mjs";
import { bisonClient, bisonKeys } from "./lib/bounce-recovery-bison.mjs";
import { readCapSettings } from "./lib/campaign-cap.mjs";
import { overflowFor, readOverflowSettingsSafely } from "./lib/campaign-overflow.mjs";
import { openResets, resetFeedConfig } from "./lib/campaign-cap-trim.mjs";
import {
  IN_FLIGHT_LEADS_SQL, IN_FLIGHT_SQL, WRITTEN_SQL, campaignKey, listInstallCampaigns, normInstall, questionVariableOf,
} from "./lib/campaign-refill.mjs";
import { scoringStatusFor } from "./lib/enrich/fit-push.mjs";
import { RR_GATE_SQL, rrSkipReason } from "./lib/replyrouter-lists.mjs";
import { copyTag } from "./lib/questions/names.mjs";
import { keepOutVerdict, keptOutForClient } from "./lib/keep-out.mjs";
import {
  CANCEL_SQL, CANDIDATES_SQL, CLIENTS_SQL, COPIES_SQL, HISTORY_SQL, INSERT_ROWS_SQL, MARK_UNDONE_SQL, OUT_NOW_SQL, PLACED_BY_RUN_SQL,
  PLACES_SQL, QUEUE_REMOVALS_SQL, REMOVALS_THERE_SQL, REMOVAL_REASON, REPUSH_LEASE_KEY, REPUSH_MAX, RUN_BATCHES_SQL, SETTLE_AFTER_MIN,
  SETTLE_SQL, STALE_WAITING_SQL, UPDATE_WAITING_SQL, allocate, bucketOf, clientOf, clip, copyVerdict, installRuleOf, liveVerdict,
  queueClient, readBack, settleOutcome, skip, targetFor, undoWait, wait,
} from "./lib/bounce-recovery-repush.mjs";

const argv = process.argv.slice(2);
const KNOWN = new Set(["--commit", "--max", "--install", "--client", "--pace", "--undo", "--report", "--check-live"]);
for (const a of argv) if (a.startsWith("--") && !KNOWN.has(a)) throw new Error(`unknown option ${a}`);
const COMMIT = argv.includes("--commit");
const REPORT = argv.includes("--report");
const UNDO = argOf(argv, "undo");
const INSTALL = argOf(argv, "install") === null ? null : normInstall(argOf(argv, "install"));
const ONLY = argOf(argv, "client") === null ? null
  : [...new Set(String(argOf(argv, "client")).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))];
const PACE = intArg(argv, "pace", 300, 0, 10_000);
const MAX = argOf(argv, "max") === null ? null : intArg(argv, "max", 0, 1, REPUSH_MAX);
const CHECK_LIVE = intArg(argv, "check-live", 0, 0, REPUSH_MAX);
if (REPORT && (COMMIT || UNDO)) throw new Error("--report reads only: not with --commit or --undo");
if (CHECK_LIVE && COMMIT) throw new Error("--check-live is for dry runs: a --commit run reads every contact it queues");
const FEED = resetFeedConfig(process.env);

const pool = makePool();
const fmt = (n) => Number(n ?? 0).toLocaleString("en-US");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (sql, params = [], timeout = "300s") => tx(pool, (c) => c.query(sql, params), { readOnly: true, timeout }).then((r) => r.rows);
const add = (m, k, n = 1) => { if (n) m[k] = (m[k] ?? 0) + n; };
const inChunks = async (list, size, fn) => { for (let i = 0; i < list.length; i += size) await fn(list.slice(i, i + size)); };

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.error(`${sig}: stopping after the current step (run again to carry on)`);
  });
}

const mode = REPORT ? "report" : UNDO ? `undo of run ${UNDO}${COMMIT ? "" : " (dry run: nothing changed)"}`
  : COMMIT ? `commit, at most ${fmt(MAX)} contacts` : "dry run: nothing written, no per-contact Bison read" + (CHECK_LIVE ? ` but ${CHECK_LIVE} read-only lookups` : "");
console.log(`bounce-recovery-repush: ${targetOf()} ${mode}`);

const LOCK_OWNER = randomUUID();
let renew = null;
let runId = null;
const counts = {};
try {
  const { rows: [reg] } = await pool.query(`SELECT to_regclass('public.bounce_recovery_repush') AS t`);
  if (!reg?.t) throw new Error("bounce_recovery_repush does not exist: apply the bounce_recovery_repush migration first");
  if (REPORT) await report(argOf(argv, "report"));
  else if (UNDO) await undo(Number(UNDO));
  else await repush();
} catch (e) {
  console.error(`bounce-recovery-repush: ${e?.message ?? e}`);
  if (runId) await finishRun(pool, runId, counts, e?.message ?? String(e)).catch(() => {});
  process.exitCode = 1;
} finally {
  if (renew) clearInterval(renew);
  if (renew !== null || runId) await pool.query("DELETE FROM worker_locks WHERE key = $1 AND owner = $2", [REPUSH_LEASE_KEY, LOCK_OWNER]).catch(() => {});
  await pool.end();
}

// ── The lease ────────────────────────────────────────────────────────────────

async function lease() {
  const { rows } = await pool.query(
    `INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '30 minutes')
     ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until
       WHERE worker_locks.locked_until < now() RETURNING owner`, [REPUSH_LEASE_KEY, LOCK_OWNER]);
  if (!rows.length) throw new Error("another put-back run (or undo) holds the lease: nothing done");
  renew = setInterval(async () => {
    try {
      const { rowCount } = await pool.query(`UPDATE worker_locks SET locked_until = now() + interval '30 minutes' WHERE key = $1 AND owner = $2`,
        [REPUSH_LEASE_KEY, LOCK_OWNER]);
      if (!rowCount) { stopping = true; console.error("the lease was lost: stopping"); }
    } catch (e) { console.error(`could not renew the lease: ${e.message}`); }
  }, 5 * 60_000);
  renew.unref?.();
}

// ── Settling what earlier runs queued ────────────────────────────────────────

/** Queued contacts: placed (read back), waiting again or dropped. A dry run only counts (no read-back). */
async function settle(client) {
  const rows = await read(SETTLE_SQL, [SETTLE_AFTER_MIN]);
  const out = { placed: 0, waiting: 0, dropped: 0, onTheirWay: 0, readBackLater: 0, unreadable: 0, why: {} };
  const toWait = [];
  const toDrop = [];
  const toPlace = [];
  const groups = new Map();
  for (const r of rows) {
    const o = settleOutcome({ batchStatus: r.batch_status, item: r.item_status ? { status: r.item_status, error: r.item_error } : null });
    if (o.status === null) { out.onTheirWay++; continue; }
    if (o.status === "waiting") { toWait.push({ id: Number(r.id), why: o.why }); add(out.why, `waiting: ${o.why}`); continue; }
    if (o.status === "dropped") { toDrop.push({ id: Number(r.id), why: o.why }); add(out.why, `dropped: ${o.why}`); continue; }
    if (r.batch_open > 0 || !r.settled_long_enough) { out.readBackLater++; continue; }
    if (!groups.has(r.batch_id)) groups.set(r.batch_id, []);
    groups.get(r.batch_id).push(r);
  }
  for (const [, list] of groups) {
    if (!client) { out.readBackLater += list.length; continue; } // a dry run reads nothing back
    const install = list[0].instance_url;
    const v = await readBack({
      rows: list.map((r) => ({ id: r.id, bisonId: r.bison_id })), targetId: list[0].target_campaign_id,
      getLead: async (bid) => {
        const a = await client.lead(install, bid);
        if (PACE) await sleep(PACE);
        if (a.status === 404) return null;
        return a.status === 200 && a.json?.data && typeof a.json.data === "object" ? a.json.data : undefined;
      },
    });
    if (v.unreadable.size) { out.unreadable += list.length; continue; } // read again on the next run
    for (const r of list) {
      if (v.missing.has(r.id)) { toDrop.push({ id: Number(r.id), why: "Bison did not add it" }); add(out.why, "dropped: Bison did not add it"); }
      else toPlace.push(Number(r.id));
    }
  }
  out.waiting = toWait.length;
  out.dropped = toDrop.length;
  out.placed = toPlace.length;
  if (client && runId) {
    await tx(pool, async (c) => {
      if (toPlace.length) {
        await c.query(`UPDATE bounce_recovery_repush SET status = 'placed', why = NULL, settled_at = now(), run_id = $2, updated_at = now()
                        WHERE id = ANY ($1::bigint[]) AND status = 'queued' AND undone_at IS NULL`, [toPlace, runId]);
      }
      for (const [status, list] of [["waiting", toWait], ["dropped", toDrop]]) {
        if (!list.length) continue;
        await c.query(`UPDATE bounce_recovery_repush p SET status = $2, why = left(x.why, 300), settled_at = now(), run_id = $3, updated_at = now()
                         FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, why text)
                        WHERE p.id = x.id AND p.status = 'queued' AND p.undone_at IS NULL`, [JSON.stringify(list), status, runId]);
      }
      out.staleWaiting = (await c.query(STALE_WAITING_SQL, [runId])).rowCount ?? 0;
    });
  }
  // 'out' since (a hard bounce on any install): reported, never acted on here.
  const outNow = await read(OUT_NOW_SQL);
  out.outNow = outNow.length;
  if (outNow.length) {
    out.outNowContacts = outNow.slice(0, 50).map((r) => `${r.status} ${r.client_tag} #${r.target_campaign_id} on ${r.instance_url}: ${r.email}`);
    if (client && runId) {
      const placed = outNow.filter((r) => r.status === "placed").map((r) => Number(r.id));
      if (placed.length) {
        await tx(pool, (c) => c.query(`UPDATE bounce_recovery_repush SET why = $2, updated_at = now() WHERE id = ANY ($1::bigint[]) AND status = 'placed'`,
          [placed, "placed, but the address is out now (a hard bounce): the owner decides on removing it"]));
      }
    }
  }
  return out;
}

// ── A run ────────────────────────────────────────────────────────────────────

async function repush() {
  const sw = await readSwitch(pool);
  if (!sw.present) throw new Error("enrich_settings has no 'bounce_recovery' row: apply migration 151 first");
  const keys = bisonKeys();
  if (COMMIT) {
    if (!sw.enabled) throw new Error("the 'bounce_recovery' switch is off: nothing queued (dry runs work while it is off)");
    if (!sw.repush) throw new Error("the switch's repush key is not true: nothing queued");
    if (MAX === null) throw new Error(`--commit needs --max (at most ${fmt(REPUSH_MAX)} contacts a run; the first run: --max 20)`);
    if (!FEED.ok) throw new Error(`ReplyRouter's hard-reset status is not configured (${FEED.missing.join(", ")}): a client in a hard reset must be left alone, nothing queued`);
    if (!Object.keys(keys).length) throw new Error("EMAILBISON_KEYS is empty: nothing queued");
    await lease();
    runId = await startRun(pool, "repush", { max: MAX, install: INSTALL, client: ONLY, pace: PACE, keepFree: sw.repushKeepFree });
  }
  const client = COMMIT || CHECK_LIVE ? bisonClient({ keys }) : null;

  // 1. What earlier runs queued.
  counts.settle = await settle(COMMIT ? client : null);
  console.log(`settled: ${fmt(counts.settle.placed)} placed, ${fmt(counts.settle.waiting)} waiting again, ${fmt(counts.settle.dropped)} dropped, ` +
    `${fmt(counts.settle.onTheirWay)} on their way, ${fmt(counts.settle.readBackLater + counts.settle.unreadable)} to read back later` +
    `${counts.settle.outNow ? `; ${fmt(counts.settle.outNow)} queued or placed contact(s) are 'out' now (a hard bounce): the owner decides` : ""}` +
    `${COMMIT ? "" : " (dry run: nothing written)"}`);
  if (stopping) return finish();

  // 2. Who to look at, and what the database knows of them.
  const db = await tx(pool, async (c) => {
    const cand = (await c.query(CANDIDATES_SQL, [INSTALL])).rows;
    const clients = (await c.query(CLIENTS_SQL)).rows;
    const hist = (await c.query(HISTORY_SQL)).rows;
    const places = [];
    const copies = [];
    const leadIds = [...new Set(cand.map((r) => r.lead_id).filter(Boolean))];
    const emails = [...new Set(cand.map((r) => r.email))];
    await inChunks(leadIds, 10_000, async (part) => places.push(...(await c.query(PLACES_SQL, [part])).rows));
    await inChunks(emails, 10_000, async (part) => copies.push(...(await c.query(COPIES_SQL, [part])).rows));
    const cap = await readCapSettings(c);
    return { cand, clients, hist, places, copies, cap };
  }, { readOnly: true, timeout: "600s" });
  // The overflow rule's switch (a failure reads as off: two open candidates still wait).
  db.overflow = await readOverflowSettingsSafely(pool, { label: "bounce-recovery-repush" });
  const clients = new Map();
  for (const r of db.clients) if (!clients.has(r.key)) clients.set(r.key, { tag: r.tag, b2b_instance: r.b2b_instance, b2c_instance: r.b2c_instance, block: r.block });
  const history = new Map();
  for (const r of db.hist) history.set(campaignKey(r.install, r.campaign_id), new Set(r.tags ?? []));
  const placesOf = new Map(db.places.map((r) => [`${r.tag}|${r.lead_id}`, r]));
  const copiesOf = new Map();
  for (const r of db.copies) {
    if (!copiesOf.has(r.email)) copiesOf.set(r.email, []);
    copiesOf.get(r.email).push(r);
  }

  // 3. Every install's campaigns, read live (GETs only).
  const lists = new Map();
  await Promise.all(Object.entries(keys).map(async ([inst, key]) => {
    try { lists.set(inst, await listInstallCampaigns(inst, key)); } catch (e) { lists.set(inst, e instanceof Error ? e : new Error(String(e))); }
  }));
  const byKey = new Map();
  for (const [, l] of lists) if (Array.isArray(l)) for (const c of l) byKey.set(campaignKey(c.instance_url, c.id), c);
  const campaignsOf = (inst) => (Array.isArray(lists.get(inst)) ? lists.get(inst) : []);
  counts.lists = Object.fromEntries([...lists].map(([inst, l]) => [inst, Array.isArray(l) ? l.length : `failed: ${l.message}`]));
  counts.capLimit = db.cap.limit;
  counts.keepFree = sw.repushKeepFree;

  // 4. The rules that need no live read.
  const tallies = { candidates: db.cand.length, covered: 0, filtered: 0, queued: 0, skipped: {}, waiting: {} };
  const perInstall = {};
  const perClient = {};
  const decided = []; // { c, tag, decision }: every contact looked at, once
  const settleOn = (c, tag, decision) => {
    decided.push({ c, tag, decision });
    const pi = (perInstall[c.instance_url] ??= { candidates: 0, queued: 0, waiting: 0, skipped: 0 });
    pi[decision.status]++;
    if (decision.status === "queued") tallies.queued++;
    else add(tallies[decision.status], decision.key);
    if (tag) {
      const pc = (perClient[tag] ??= { queued: 0, waiting: {}, skipped: {} });
      if (decision.status === "queued") pc.queued++;
      else add(pc[decision.status], decision.key);
    }
  };
  const seen = new Set();
  const standing = []; // contacts past the client-free rules: { c, tag, client, side, bounced }
  for (const c of db.cand) {
    (perInstall[c.instance_url] ??= { candidates: 0, queued: 0, waiting: 0, skipped: 0 }).candidates++;
    const bounced = c.row_bounced ?? c.bounced_now ?? null;
    let d = null;
    if (!c.lead_id) d = skip("not in the lead database");
    else if (!c.eligible) d = skip("the push would leave it out", "the push would leave it out (bounced or not valid in our database)");
    else if (c.never_contact) d = skip("never contact");
    else if (c.is_out) d = skip("out: a hard bounce on an install");
    else if (bounced == null) d = skip("the campaign it bounced in is not known");
    else if (c.last_bounced_at && new Date(c.last_bounced_at).getTime() > new Date(c.changed_at).getTime()) d = skip("it bounced again after the reset");
    else if (c.fit_removed) d = skip("a person removed it as a bad fit");
    else if (c.replied) d = skip("replied or interested", "replied (our lead record)");
    else if (!keys[c.instance_url]) d = wait("no Bison key for the install", `no Bison key for ${c.instance_url}`);
    else if (!Array.isArray(lists.get(c.instance_url))) d = wait("the install's campaign list could not be read", clip(`the install's campaign list could not be read (${lists.get(c.instance_url)?.message ?? "not read"})`));
    if (d) {
      if (ONLY && !(c.row_tag && ONLY.includes(String(c.row_tag).toUpperCase()))) { tallies.filtered++; continue; }
      settleOn(c, c.row_tag ?? null, d);
      continue;
    }
    const who = c.row_tag
      ? (clients.has(String(c.row_tag).toUpperCase()) ? { tag: clients.get(String(c.row_tag).toUpperCase()).tag, client: clients.get(String(c.row_tag).toUpperCase()) } : { key: "client unknown", why: `client unknown: no client ${c.row_tag}` })
      : clientOf({ install: c.instance_url, campaignId: bounced, byKey, history, clients });
    if (ONLY && !(who.tag && ONLY.includes(String(who.tag).toUpperCase()))) { tallies.filtered++; continue; }
    if (!who.tag) { settleOn(c, null, skip(who.key, who.why)); continue; }
    // THE KEEP-OUT LIST (migration 173): a contact kept out for its client never goes back to it.
    const kept = keptOutForClient(c.kept_out, who.tag);
    if (kept) { settleOn(c, who.tag, skip("kept out for the client (client_keep_out)", kept.reason)); continue; }
    const rule = installRuleOf({ install: c.instance_url, client: who.client, freemail: c.freemail === true });
    if (!rule.side) { settleOn(c, who.tag, skip(rule.key, rule.why)); continue; }
    // One entry per (client, lead) across installs.
    const key = `${String(who.tag).toUpperCase()}|${c.lead_id}`;
    const held = placesOf.get(key);
    if (seen.has(key) || (held && (held.instance_url !== c.instance_url || held.email !== c.email))) { tallies.covered++; continue; }
    seen.add(key);
    // Its lead bucket on the install's side: from its ESP on B2B, from its address on B2C.
    standing.push({ c, tag: who.tag, client: who.client, side: rule.side, bounced: String(bounced), bucket: bucketOf({ esp: c.esp, email: c.email }, rule.side) });
  }

  // 5. Per client: ReplyRouter's lists, our copies, can it receive, its hard reset, what is on its way, the target.
  const byClient = new Map();
  for (const s of standing) {
    if (!byClient.has(s.tag)) byClient.set(s.tag, []);
    byClient.get(s.tag).push(s);
  }
  const withTarget = [];
  const clientInfo = new Map();
  for (const [tag, list] of byClient) {
    const info = await tx(pool, async (c) => {
      const rr = new Map();
      await inChunks(list.map((s) => s.c.lead_id), 5_000, async (part) => {
        for (const r of (await c.query(RR_GATE_SQL, [part, tag])).rows) rr.set(String(r.id), rrSkipReason(r));
      });
      const flight = new Set((await c.query(IN_FLIGHT_LEADS_SQL, [tag])).rows.map((r) => r.lead_id));
      const qv = await questionVariableOf(c, tag);
      const written = qv ? new Set((await c.query(WRITTEN_SQL, [qv.id, list.map((s) => s.c.lead_id)])).rows.map((r) => r.lead_id)) : null;
      return { rr, flight, qv, written, status: await scoringStatusFor(c, tag) };
    }, { readOnly: true, timeout: "300s" });
    let reset = null;
    const resetOf = async () => {
      if (reset !== null) return reset;
      if (!FEED.ok) return (reset = { ok: true, open: [] }); // a dry run without the feed: reported below
      try { reset = { ok: true, open: await openResets(FEED, tag) }; } catch (e) { reset = { ok: false, why: e.message }; }
      return reset;
    };
    clientInfo.set(tag, info);
    for (const s of list) {
      const c = s.c;
      const rrWhy = info.rr.get(c.lead_id);
      if (rrWhy) { settleOn(c, tag, skip("on ReplyRouter's lists", rrWhy)); continue; }
      const cv = copyVerdict({ copies: copiesOf.get(c.email) ?? [], install: c.instance_url, tag, byKey, history });
      if (cv) { settleOn(c, tag, cv); continue; }
      if (s.client.block) { settleOn(c, tag, wait("the client cannot receive leads now", `${tag} cannot receive leads now (${s.client.block})`)); continue; }
      const rs = await resetOf();
      if (!rs.ok) { settleOn(c, tag, wait("ReplyRouter's hard-reset status could not be read", clip(`ReplyRouter's hard-reset status could not be read (${rs.why})`))); continue; }
      if (rs.open.length) { settleOn(c, tag, wait("ReplyRouter hard reset running", `ReplyRouter hard reset running for ${tag} (#${rs.open.map((o) => o.resetId).join(", #")})`)); continue; }
      if (info.flight.has(c.lead_id)) { settleOn(c, tag, wait("already on its way in another push for the client", `already on its way in another push for ${tag}`)); continue; }
      const t = targetFor({ install: c.instance_url, tag, bounced: s.bounced, bucket: s.bucket, side: s.side, campaigns: campaignsOf(c.instance_url),
        overflow: overflowFor(db.overflow, tag) });
      if (!t.campaign) { settleOn(c, tag, wait(t.key, t.why)); continue; }
      // ... and one kept out of its target campaign (scope 'campaign') waits for another target.
      const keptHere = keepOutVerdict({ rows: c.kept_out, target: t.campaign, targetName: t.campaign.name, batchTag: tag });
      if (keptHere) { settleOn(c, tag, wait("kept out of its target campaign (client_keep_out)", keptHere.reason)); continue; }
      if (info.written && !info.written.has(c.lead_id)) { settleOn(c, tag, wait("question variable not written yet", `${copyTag(info.qv.name)} not written yet`)); continue; }
      // The batch's stamp comes from the target: its role and covers over the client's campaigns there.
      withTarget.push({ ...s, target: t.campaign, role: t.role, covers: t.covers, targetKey: campaignKey(t.campaign.instance_url, t.campaign.id) });
    }
  }

  // 6. Room in each target: the cap limit minus Bison's count, what is on its way, and the places kept free.
  const inFlight = new Map((await read(IN_FLIGHT_SQL)).map((r) => [`${r.install}#${r.campaign_id}`, { n: Number(r.n) || 0, unknown: r.unknown === true }]));
  const room = new Map();
  const roomWhy = new Map();
  for (const s of withTarget) {
    if (room.has(s.targetKey)) continue;
    const total = Number(s.target.total_leads);
    const fl = inFlight.get(s.targetKey) ?? { n: 0, unknown: false };
    if (!Number.isSafeInteger(total) || total < 0) { room.set(s.targetKey, 0); roomWhy.set(s.targetKey, wait("no lead count", `Bison gave no lead count for #${s.target.id}`)); continue; }
    if (fl.unknown) { room.set(s.targetKey, 0); roomWhy.set(s.targetKey, wait("busy", `busy: a push to #${s.target.id} is still being gathered`)); continue; }
    const r = Math.max(0, db.cap.limit - total - fl.n - sw.repushKeepFree);
    room.set(s.targetKey, r);
    roomWhy.set(s.targetKey, wait("full", `full: #${s.target.id} has no room now (the cap ${fmt(db.cap.limit)}${sw.repushKeepFree ? `, ${fmt(sw.repushKeepFree)} kept free` : ""})`));
  }
  // Oldest reset first, across clients (the order --max takes them in).
  withTarget.sort((a, b) => new Date(a.c.changed_at).getTime() - new Date(b.c.changed_at).getTime() || Number(a.c.reset_id) - Number(b.c.reset_id));
  const pick = allocate(withTarget, room, MAX);
  for (const s of pick.full) settleOn(s.c, s.tag, roomWhy.get(s.targetKey));
  for (const s of pick.overMax) settleOn(s.c, s.tag, wait("not taken this run (--max)", `not taken this run (--max ${MAX})`));
  counts.targets = [...new Set(pick.taken.map((s) => s.targetKey))].map((k) => {
    const s = pick.taken.find((x) => x.targetKey === k);
    return {
      client: s.tag, install: normInstall(s.target.instance_url), campaign: String(s.target.id), name: String(s.target.name ?? ""),
      bucket: s.role, covers: s.covers, room: room.get(k), taken: pick.taken.filter((x) => x.targetKey === k).length,
    };
  });

  // 7. The live read: only for contacts with a target and room (a dry run reads --check-live N of them).
  const toRead = COMMIT ? pick.taken : pick.taken.slice(0, CHECK_LIVE);
  const live = { read: 0, replyFieldsMissing: 0, verdicts: {} };
  const verdictOf = new Map();
  const byInstall = new Map();
  for (const s of toRead) {
    if (!byInstall.has(s.c.instance_url)) byInstall.set(s.c.instance_url, []);
    byInstall.get(s.c.instance_url).push(s);
  }
  await Promise.all([...byInstall].map(async ([inst, list]) => {
    for (const s of list) {
      if (stopping) return;
      let a;
      try { a = await client.lead(inst, s.c.bison_lead_id); } catch (e) { a = { status: 0, json: null, error: String(e?.message ?? e) }; }
      live.read++;
      const v = liveVerdict({ http: a.status, json: a.json, email: s.c.email, install: inst, tag: s.tag, bounced: s.bounced, targetId: s.target.id, byKey, history });
      if (/no replies count|no interested flag|no lead_campaign_data/.test(v.why ?? "")) live.replyFieldsMissing++;
      add(live.verdicts, v.key);
      verdictOf.set(s, v);
      if (PACE) await sleep(PACE);
    }
  }));
  counts.live = live;
  const toQueue = [];
  for (const s of pick.taken) {
    const v = verdictOf.get(s);
    if (!v) {
      if (COMMIT) settleOn(s.c, s.tag, wait("not read live this run", "not read live this run (stopped)"));
      else toQueue.push(s); // a dry run: would be read live, then queued if it passes
      continue;
    }
    if (v.status === "queue") toQueue.push(s);
    else settleOn(s.c, s.tag, v);
  }

  // 8. The queue: per client, one transaction (a dry run only counts).
  const byTarget = new Map();
  for (const s of toQueue) {
    if (!byTarget.has(s.tag)) byTarget.set(s.tag, new Map());
    const m = byTarget.get(s.tag);
    if (!m.has(s.targetKey)) m.set(s.targetKey, { campaign: s.target, side: s.side, bucket: s.role, covers: s.covers, total: Number(s.target.total_leads), contacts: [] });
    m.get(s.targetKey).contacts.push(s);
  }
  counts.batches = 0;
  counts.queueErrors = {};
  for (const [tag, targets] of byTarget) {
    const all = [...targets.values()];
    if (!COMMIT) {
      counts.batches += all.length;
      for (const t of all) for (const s of t.contacts) settleOn(s.c, tag, { status: "queued", key: "queued", why: null });
      continue;
    }
    if (stopping) {
      for (const t of all) for (const s of t.contacts) settleOn(s.c, tag, wait("not queued this run", "not queued this run (stopped)"));
      continue;
    }
    const info = clientInfo.get(tag);
    try {
      const done = await tx(pool, (c) => queueClient(c, {
        tag, runId, limit: db.cap.limit, keepFree: sw.repushKeepFree, status: info.status, qv: info.qv,
        targets: all.map((t) => ({ ...t, contacts: t.contacts.map((s) => ({ reset_id: s.c.reset_id, instance_url: s.c.instance_url, email: s.c.email, lead_id: s.c.lead_id, bounced: s.bounced, s })) })),
      }), { timeout: "300s" });
      for (const r of done) {
        counts.batches += r.batchIds.length;
        for (const x of r.queued) settleOn(x.s.c, tag, { status: "queued", key: "queued", why: null });
        for (const x of r.full) settleOn(x.s.c, tag, r.busy ? wait("busy", `busy: a push to #${r.campaign.id} is still being gathered`) : wait("full", `full: #${r.campaign.id} has no room now`));
      }
    } catch (e) {
      add(counts.queueErrors, `${tag}: ${e.message}`);
      for (const t of all) for (const s of t.contacts) settleOn(s.c, tag, wait("could not be queued", clip(`could not be queued: ${e.message}`)));
    }
  }

  // 9. The log: a row for every contact looked at (a dry run writes nothing).
  if (COMMIT) await writeRows(decided);
  counts.tallies = tallies;
  counts.perInstall = perInstall;
  counts.perClient = perClient;
  if (!FEED.ok) counts.feed = `not configured (${FEED.missing.join(", ")}): hard resets not checked; --commit refuses`;
  return finish();
}

/** Writes the run's decisions: new rows, and waiting rows decided again (queued rows were written by their transaction). */
async function writeRows(decided) {
  const fresh = [];
  const again = [];
  for (const { c, tag, decision } of decided) {
    if (decision.status === "queued") continue;
    const row = {
      status: decision.status, why: clip(decision.why ?? decision.key),
      target_campaign_id: null, target_campaign_name: null,
    };
    if (c.row_id) {
      if (c.row_status === row.status && c.row_why === row.why) continue; // nothing changed
      again.push({ id: Number(c.row_id), ...row });
    } else {
      fresh.push({ reset_id: Number(c.reset_id), instance_url: c.instance_url, email: c.email, lead_id: c.lead_id ?? null, client_tag: tag ?? null,
        bounced_campaign_id: c.row_bounced ?? c.bounced_now ?? null, ...row });
    }
  }
  let inserted = 0;
  await inChunks(fresh, 5_000, async (part) => {
    inserted += (await tx(pool, (c) => c.query(INSERT_ROWS_SQL, [JSON.stringify(part), runId]))).rows.length;
  });
  await inChunks(again, 5_000, async (part) => {
    await tx(pool, (c) => c.query(UPDATE_WAITING_SQL, [JSON.stringify(part), runId]));
  });
  counts.rows = { written: inserted, notWritten: fresh.length - inserted, decidedAgain: again.length };
}

async function finish() {
  const t = counts.tallies;
  if (t) {
    console.log(`looked at ${fmt(t.candidates)} reset contact(s)${t.covered ? ` (${fmt(t.covered)} more are the same contact for the same client on another install)` : ""}` +
      `${t.filtered ? `, ${fmt(t.filtered)} left out by --client` : ""}: ${COMMIT ? "queued" : "would queue"} ${fmt(t.queued)} in ${fmt(counts.batches)} batch(es)` +
      `${COMMIT ? "" : " (if the live read passes)"}`);
    for (const st of ["skipped", "waiting"]) {
      const list = Object.entries(t[st] ?? {}).sort((a, b) => b[1] - a[1]);
      if (list.length) console.log(`  ${st}: ${list.map(([k, n]) => `${fmt(n)} ${k}`).join("; ")}`);
    }
    for (const [tag, pc] of Object.entries(counts.perClient ?? {}).sort()) {
      const w = Object.entries(pc.waiting).map(([k, n]) => `${fmt(n)} ${k}`).join("; ");
      const s = Object.entries(pc.skipped).map(([k, n]) => `${fmt(n)} ${k}`).join("; ");
      console.log(`  ${tag}: ${COMMIT ? "queued" : "would queue"} ${fmt(pc.queued)}${w ? `; waiting: ${w}` : ""}${s ? `; skipped: ${s}` : ""}`);
    }
    for (const x of counts.targets ?? []) {
      console.log(`  target ${x.client} #${x.campaign} on ${x.install} (${x.name}; takes ${(x.covers ?? []).join(", ")}): room ${fmt(x.room)}, taken ${fmt(x.taken)}`);
    }
  }
  if (runId) {
    await finishRun(pool, runId, counts, Object.keys(counts.queueErrors ?? {}).length ? `queue errors: ${Object.keys(counts.queueErrors).join("; ")}` : null);
    if (Object.keys(counts.queueErrors ?? {}).length) process.exitCode = 1;
  }
  if (!COMMIT) console.log("dry run: nothing written (add --commit --max N to queue; the first run: --max 20)");
  console.log(JSON.stringify({ runId, ...counts }, null, 1));
}

// ── The undo ─────────────────────────────────────────────────────────────────

async function undo(ofRunId) {
  if (!Number.isInteger(ofRunId) || ofRunId < 1) throw new Error("--undo needs a run id");
  const { rows: [run] } = await pool.query("SELECT id, kind, status FROM bounce_recovery_runs WHERE id = $1", [ofRunId]);
  if (!run) throw new Error(`no run ${ofRunId}`);
  if (run.kind !== "repush") throw new Error(`run ${ofRunId} is a ${run.kind} run, not a repush run`);
  if (COMMIT) await lease();
  const batches = await read(RUN_BATCHES_SQL, [ofRunId]);
  const ids = batches.map((b) => b.id);
  Object.assign(counts, { undoOf: ofRunId, batches: batches.length, byStatus: {} });
  for (const b of batches) add(counts.byStatus, b.status);
  const cancellable = batches.filter((b) => ["pending", "gathering", "processing", "scoring"].includes(b.status)).map((b) => b.id);
  if (!COMMIT) {
    const placed = ids.length ? await read(PLACED_BY_RUN_SQL, [ids]) : [];
    const there = placed.length ? await read(REMOVALS_THERE_SQL, [JSON.stringify(placed.map((p) => ({ instance_url: p.instance_url, campaign_id: p.campaign_id, bison_lead_id: Number(p.bison_lead_id) })))]) : [];
    const { rows: [rec] } = await pool.query(
      `SELECT min((counts->>'quietAt')::timestamptz) AS at FROM bounce_recovery_runs WHERE kind = 'repush_undo' AND undo_of = $1 AND counts ? 'quietAt'`, [ofRunId]);
    const w = undoWait({ batches, recordedQuietAt: rec?.at ?? null, now: Date.now() });
    Object.assign(counts, { wouldCancel: cancellable.length, placed: placed.length, alreadyOnTheQueue: there.length, ready: w.ready, wait: w.why });
    console.log("dry run: nothing changed (add --commit to undo)");
    console.log(JSON.stringify(counts, null, 1));
    return;
  }
  runId = await startRun(pool, "repush_undo", { undoOf: ofRunId }, ofRunId);
  // 1. Cancel what has not run yet (fenced on the statuses a cancel may flip).
  counts.cancelled = cancellable.length
    ? (await tx(pool, (c) => c.query(CANCEL_SQL, [cancellable, `Cancelled: bounce recovery put-back run ${ofRunId} undone (run ${runId})`]))).rows.length : 0;
  // 2. Wait until every item has finished, and 10 minutes more.
  const after = await read(RUN_BATCHES_SQL, [ofRunId]);
  const { rows: [rec] } = await pool.query(
    `SELECT min((counts->>'quietAt')::timestamptz) AS at FROM bounce_recovery_runs WHERE kind = 'repush_undo' AND undo_of = $1 AND counts ? 'quietAt'`, [ofRunId]);
  const w = undoWait({ batches: after, recordedQuietAt: rec?.at ?? null, now: Date.now() });
  if (w.record) counts.quietAt = w.quietAt;
  if (!w.ready) {
    counts.wait = w.why;
    console.log(`undo of run ${ofRunId}: ${fmt(counts.cancelled)} batch(es) cancelled; not yet: ${w.why}`);
    await finishRun(pool, runId, counts);
    console.log(JSON.stringify({ runId, ...counts }, null, 1));
    return;
  }
  // 3. One removal row per placed contact, for its target campaign only, every row accounted for
  //    (the queue's UNIQUE (install, campaign, Bison id) spans reasons, so an older row makes the insert do nothing).
  // 4. The run's rows: undone, never queued again. Both in one transaction.
  const sideOf = new Map(after.map((b) => [b.id, b.campaigns?.[0]?.side ?? null]));
  const res = await tx(pool, async (c) => {
    const placed = ids.length ? (await c.query(PLACED_BY_RUN_SQL, [ids])).rows : [];
    const noId = placed.filter((p) => !/^\d+$/.test(String(p.bison_lead_id ?? "")));
    const want = placed.filter((p) => /^\d+$/.test(String(p.bison_lead_id ?? ""))).map((p) => ({
      client_tag: p.client_tag, instance_url: p.instance_url, campaign_id: String(p.campaign_id), bison_lead_id: Number(p.bison_lead_id), email: p.email,
      address_side: p.address_side, campaign_side: sideOf.get(p.batch_id) ?? null,
    }));
    const inserted = want.length ? (await c.query(QUEUE_REMOVALS_SQL, [JSON.stringify(want)])).rows : [];
    const got = new Set(inserted.map((r) => `${r.instance_url}|${r.campaign_id}|${r.bison_lead_id}`));
    const missed = want.filter((x) => !got.has(`${x.instance_url}|${x.campaign_id}|${x.bison_lead_id}`));
    const there = missed.length
      ? (await c.query(REMOVALS_THERE_SQL, [JSON.stringify(missed.map((x) => ({ instance_url: x.instance_url, campaign_id: x.campaign_id, bison_lead_id: x.bison_lead_id })))])).rows
      : [];
    const clashes = there.filter((r) => !(r.reason === REMOVAL_REASON && r.status === "pending"));
    const already = there.length - clashes.length;
    if (inserted.length + there.length !== want.length) {
      throw new Error(`removal rows: ${inserted.length} inserted and ${there.length} already on the queue do not add up to ${want.length}: nothing undone`);
    }
    const marked = (await c.query(MARK_UNDONE_SQL, [ids, runId])).rowCount ?? 0;
    return { placed: placed.length, noId: noId.length, inserted: inserted.length, already, clashes, marked };
  });
  Object.assign(counts, {
    placed: res.placed, removalsQueued: res.inserted, alreadyQueued: res.already, noBisonId: res.noId, clashes: res.clashes.length,
    clashRows: res.clashes.slice(0, 50).map((r) => `${r.instance_url} #${r.campaign_id} lead ${r.bison_lead_id}: already ${r.reason}/${r.status}`),
    rowsUndone: res.marked,
  });
  await finishRun(pool, runId, counts);
  console.log(`undo of run ${ofRunId}: ${fmt(counts.cancelled)} batch(es) cancelled; ${fmt(res.inserted)} contact(s) queued for removal from their target` +
    `${res.already ? ` (${fmt(res.already)} were already)` : ""}; ${fmt(res.clashes.length)} clash(es) with an older removal row; ${fmt(res.marked)} row(s) undone` +
    `${res.noId ? `; ${fmt(res.noId)} placed contact(s) have no Bison id on record` : ""}`);
  if (res.clashes.length) console.log(`  clashes (not queued, each holds that contact and campaign already): ${counts.clashRows.join("; ")}`);
  console.log(`next: node scripts/bison-campaign-removal-worker.mjs --reason=${REMOVAL_REASON} --dry-run, then without --dry-run`);
  console.log(JSON.stringify({ runId, ...counts }, null, 1));
}

// ── The report ───────────────────────────────────────────────────────────────

async function report(id) {
  const { rows: [run] } = id
    ? await pool.query(`SELECT * FROM bounce_recovery_runs WHERE id = $1 AND kind IN ('repush', 'repush_undo')`, [Number(id)])
    : await pool.query(`SELECT * FROM bounce_recovery_runs WHERE kind = 'repush' ORDER BY id DESC LIMIT 1`);
  if (!run) throw new Error(id ? `no put-back run ${id}` : "no put-back run yet");
  console.log(`run ${run.id} (${run.kind}${run.undo_of ? ` of run ${run.undo_of}` : ""}): ${run.status}, started ${run.started_at.toISOString()}` +
    `${run.finished_at ? `, finished ${run.finished_at.toISOString()}` : ""}${run.error ? `, error: ${run.error}` : ""}`);
  const rows = await read(
    `SELECT status, coalesce(why, '') AS why, count(*)::int AS n FROM bounce_recovery_repush WHERE run_id = $1 GROUP BY 1, 2 ORDER BY 1, 3 DESC`, [run.id]);
  for (const r of rows) console.log(`  ${r.status.padEnd(8)} ${fmt(r.n).padStart(7)}${r.why ? `  ${r.why}` : ""}`);
  if (run.kind === "repush") {
    const batches = await read(RUN_BATCHES_SQL, [run.id]);
    for (const b of batches) {
      const c = b.campaigns?.[0] ?? {};
      console.log(`  batch ${b.id}: ${b.client_tag} #${c.id} on ${c.instance_url} (${c.name ?? ""}), ${b.status}`);
    }
  }
  console.log(JSON.stringify({ runId: Number(run.id), kind: run.kind, status: run.status, counts: run.counts }, null, 1));
}
