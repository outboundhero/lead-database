#!/usr/bin/env node
// campaign-refill.mjs: the 50K cap, step 3. Tops each client's live main
// campaigns up to the cap on the 1st and 15th, new first (Spencer, 2026-12-10):
// the new leads a push held back at the cap, then (only with "new_leads" on)
// new pulls never pushed to the client, then the contacts the trim (step 2) or
// the swap (step 2b) took out, then the reused leads a push held back at the
// cap (ours, and ReplyRouter's hard-reset import's), then (with "new_leads"
// on) the client's other database leads. It queues ordinary push batches, so
// the push worker still checks every lead (the client's rules, never-contact,
// ReplyRouter's lists, the fit gate, the cap). Migration 146; the rules are in
// scripts/lib/campaign-refill.mjs. It never runs while a swap does: the swap
// holds this run's lease too. Where each lead goes follows the per-provider
// routing (TASK-5B Step 2): a contact put back goes, one at a time, to the
// campaign of its own ESP bucket on its install; new leads go to a slot's one
// campaign, only of the lead buckets it alone receives, in a batch that
// carries that routing stamp.
//
//   node scripts/campaign-refill.mjs                     the daily run (Railway cron "campaign-refill")
//   node scripts/campaign-refill.mjs --preview [--client=ABC,XYZ]
//                                                        what this cycle would queue; queues nothing
//   node scripts/campaign-refill.mjs --report[=<run id>] a run's lines (the latest live run by default)
//
// THE DAILY RUN
//   1. Settles the trimmed contacts it queued before: restored once their push
//      item is sent, waiting again when held at the cap again (or the push was
//      cancelled), dropped when the push refused them (with its reason).
//   2. Off unless enrich_settings.campaign_refill = {"enabled": true}. It also
//      needs the cap switch on (the push guard is what keeps a campaign at the
//      cap) and REPLYROUTER_URL + HARD_RESET_FEED_KEY (a client whose reset is
//      running is left until the next run).
//   3. The cycle is the latest cycle day (UTC, default the 1st and 15th) on or
//      before today. A cycle runs once: on its day, or the first run after it;
//      a campaign that was busy (a push to it still being gathered, a reset
//      running) or failed is tried again on the next daily run of the cycle.
//   4. Per client that can receive leads (fn_client_receive_block) and per
//      campaign with room (the cap minus Bison's count minus what open pushes
//      are already bringing it): the contacts in the order above, in batches of
//      at most 25,000, each with the client's rules kept (target_market), its
//      question variable when its pushes send one (then only leads with a
//      written value go; the rest wait), and the fit gate's status.
//
// Every line it writes says what it did per client and campaign
// (campaign_refill_lines); --report prints them.
//
// The overflow rule (enrich_settings.campaign_overflow, read once a run;
// scripts/lib/campaign-overflow.mjs): for the clients it is on for, two live
// main campaigns of one role on an install (a full "Google + Custom" and its
// "2") make one slot, the rule's choice, and the other gets the line "new
// leads go to #…". See scripts/lib/campaign-refill.mjs for what it moves.
//
// Env: DATABASE_URL, EMAILBISON_KEYS, REPLYROUTER_URL, HARD_RESET_FEED_KEY.
// Options: --client=TAG[,TAG] (only those clients), --today=YYYY-MM-DD (the day
// it counts as, for checks), --watchdog=<minutes> (default 180: it stops
// between clients and carries on next run).

import os from "node:os";
import pg from "pg";
import { randomUUID } from "node:crypto";
import dotenv from "dotenv";
import { CAP_REASON, readCapSettings } from "./lib/campaign-cap.mjs";
import { overflowFor, readOverflowSettingsSafely } from "./lib/campaign-overflow.mjs";
import { openResets, resetFeedConfig } from "./lib/campaign-cap-trim.mjs";
import {
  BACKLOG_REASONS, CLIENTS_SQL, FINAL_LINE_STATUSES, HELD_SQL, IN_FLIGHT_LEADS_SQL, IN_FLIGHT_SQL, NEW_CHUNK, REFILL_LEASE_KEY,
  RETRY_DAYS, TARGET_MARKET_COLUMNS, TRIMMED_SQL, WRITTEN_SQL, DEFAULT_ESP_EXCLUDE,
  batchCampaign, campaignKey, campaignSlots, chunks, cycleDate, heldIsNew, heldTargets, inCampaignsByMirror, insertBatchSql, listInstallCampaigns, newLeadBuckets,
  newLeadsSql, noNewLeadsWhy, normInstall, putBackLookup, putBackTarget, questionVariableOf, readRefillSettings, refillPushOptions, roomOf,
  settleQueued, sidesOf,
} from "./lib/campaign-refill.mjs";
import { scoringStatusFor } from "./lib/enrich/fit-push.mjs";
import { bucketLabel, campaignRole } from "./lib/esp-bucket.mjs";
import { keepOutVerdict, readKeepOutByLead } from "./lib/keep-out.mjs";
import { campaignTag } from "./lib/push-attach.mjs";
import { copyTag } from "./lib/questions/names.mjs";
dotenv.config({ path: new URL("../.env.local", import.meta.url).pathname, quiet: true });

const argv = process.argv.slice(2);
const flag = (n) => {
  const h = argv.find((a) => a === `--${n}` || a.startsWith(`--${n}=`));
  return h ? (h.includes("=") ? h.slice(h.indexOf("=") + 1) : true) : undefined;
};
const num = (v, d) => (v !== undefined && v !== true && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const ts = () => new Date().toISOString().slice(11, 19);
const log = (...m) => console.log(ts(), ...m);
const fmt = (n) => Number(n ?? 0).toLocaleString("en-US");
const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? "" : "s"}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PREVIEW = flag("preview") === true;
const REPORT = flag("report");
const ONLY = typeof flag("client") === "string"
  ? [...new Set(flag("client").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))] : null;
const TODAY = typeof flag("today") === "string" ? flag("today").trim() : null;
if (TODAY && !/^\d{4}-\d{2}-\d{2}$/.test(TODAY)) { console.error("--today must be YYYY-MM-DD"); process.exit(1); }
if (PREVIEW && REPORT !== undefined) { console.error("--preview or --report, not both"); process.exit(1); }
const WATCHDOG_MIN = Math.max(0, num(flag("watchdog"), 180));
const BY = typeof flag("by") === "string" ? flag("by") : os.userInfo().username;

if (!process.env.DATABASE_URL) { console.error("DATABASE_URL is required"); process.exit(1); }
let KEYS = {};
try { KEYS = process.env.EMAILBISON_KEYS ? JSON.parse(process.env.EMAILBISON_KEYS) : {}; } catch { KEYS = {}; }
if (REPORT === undefined && !Object.keys(KEYS).length) { console.error("EMAILBISON_KEYS is required"); process.exit(1); }
const FEED = resetFeedConfig(process.env);

const dbHost = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch { return ""; } })();
const LOCAL_DB = ["127.0.0.1", "localhost", "[::1]"].includes(dbHost);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4, ssl: LOCAL_DB ? false : { rejectUnauthorized: false } });
pool.on("error", (e) => log("database connection error:", e.message));
const q = (s, p = []) => pool.query(s, p);
/** One transaction with its own statement timeout (never a session-level SET: the pooler). */
async function tx(fn, { readOnly = false, timeout = "120s" } = {}) {
  const c = await pool.connect();
  try {
    await c.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await c.query(`SET LOCAL statement_timeout = '${timeout}'`);
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
const read = (sql, params = [], timeout = "300s") => tx((c) => c.query(sql, params), { readOnly: true, timeout }).then((r) => r.rows);
/** read() in the shape scripts/lib/keep-out.mjs takes ({ query } answering { rows }). */
const readDb = { query: async (sql, params) => ({ rows: await read(sql, params, "120s") }) };

let stopping = false;
const stopNow = (why) => { if (!stopping) { stopping = true; log(`stopping (${why}): the rest carries on next run`); } };

// ── Settling what earlier runs queued ────────────────────────────────────────

async function reconcile() {
  const out = await settleQueued(pool);
  if (out.restored + out.waiting + out.dropped + out.open) {
    log(`trimmed contacts queued before: ${fmt(out.restored)} back in, ${fmt(out.waiting)} waiting again, ` +
        `${fmt(out.dropped)} dropped, ${fmt(out.open)} still on their way`);
  }
  return out;
}

// ── One client ───────────────────────────────────────────────────────────────

/** Writes (or, for a line tried again, rewrites) one line of the run. */
async function writeLine(db, ctx, l) {
  await db.query(
    `INSERT INTO campaign_refill_lines (run_id, client_tag, instance_url, campaign_id, campaign_name, side, bucket, total, in_flight, room,
                                        trimmed, held, new_leads, waiting, batch_ids, status, why)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::uuid[], $16, $17)
     ON CONFLICT (run_id, client_tag, (coalesce(instance_url, '')), (coalesce(campaign_id, '')))
     DO UPDATE SET campaign_name = EXCLUDED.campaign_name, side = EXCLUDED.side, bucket = EXCLUDED.bucket, total = EXCLUDED.total,
                   in_flight = EXCLUDED.in_flight, room = EXCLUDED.room, trimmed = EXCLUDED.trimmed, held = EXCLUDED.held,
                   new_leads = EXCLUDED.new_leads, waiting = EXCLUDED.waiting, batch_ids = EXCLUDED.batch_ids,
                   status = EXCLUDED.status, why = EXCLUDED.why, updated_at = now()`,
    [ctx.runId, l.tag, l.install ?? null, l.campaignId ?? null, l.name ?? null, l.side ?? null, l.bucket ?? null,
      l.total ?? null, l.inFlight ?? null, l.room ?? null, l.trimmed ?? 0, l.held ?? 0, l.newLeads ?? 0,
      JSON.stringify(l.waiting ?? {}), l.batchIds ?? [], l.status, l.why ?? null]);
  ctx.writtenNow?.add(`${l.install ?? ""}|${l.campaignId ?? ""}`);
  ctx.tally[l.status] = (ctx.tally[l.status] ?? 0) + 1;
  ctx.sum.trimmed += l.trimmed ?? 0;
  ctx.sum.held += l.held ?? 0;
  ctx.sum.newLeads += l.newLeads ?? 0;
  ctx.sum.batches += (l.batchIds ?? []).length;
  const where = l.campaignId ? `${l.tag} #${l.campaignId}` : l.tag;
  const what = [l.trimmed ? `${fmt(l.trimmed)} trimmed` : "", l.held ? `${fmt(l.held)} held` : "", l.newLeads ? `${fmt(l.newLeads)} new` : ""]
    .filter(Boolean).join(", ");
  if (l.status !== "nothing" || what) {
    log(`  ${where}: ${l.status}${what ? ` (${what}${PREVIEW && l.status === "queued" ? ", would queue" : ""})` : ""}` +
        `${l.room != null ? `, room ${fmt(l.room)}` : ""}${l.why ? ` · ${l.why}` : ""}`);
  }
}

const condsCache = new Map();
/** fn_lead_filter_conditions for new leads of a client and side: its rules, the side, Mimecast left out (the Leads page's default). */
async function condsFor(tag, side) {
  const k = `${tag}|${side}`;
  if (!condsCache.has(k)) {
    const [r] = await read(`SELECT fn_lead_filter_conditions($1::jsonb) AS conds`,
      [JSON.stringify({ applyClientTargeting: tag, emailSide: side, esp: { exclude: [...DEFAULT_ESP_EXCLUDE] } })], "60s");
    condsCache.set(k, Array.isArray(r?.conds) ? r.conds : []);
  }
  return condsCache.get(k);
}

/**
 * Up to `limit` new leads for a client's slot, of its side and of the lead
 * buckets it is read for (newLeadBuckets), never one already taken this run.
 * fresh: new pulls only (true) or the rest (false). The statement leaves out
 * leads the keep-out list keeps out for the client; a lead it keeps out of
 * the slot's campaign (scope 'campaign') is left out here (migration 173).
 */
async function newLeads({ tag, side, buckets, limit, qv, used, fresh, campaign, notIn = null }) {
  // notIn (an overflow winner's slot): { install, ids } of the campaigns the rule passed over; the mirror's members stay out.
  const sql = newLeadsSql(await condsFor(tag, side), { side, withVar: Boolean(qv), fresh, notInMirror: Boolean(notIn) });
  const out = [];
  let after = null;
  while (out.length < limit) {
    const n = Math.min(NEW_CHUNK, limit - out.length);
    const rows = await read(sql, [tag, buckets, RETRY_DAYS, CAP_REASON, after, n, ...(qv ? [qv.id] : []), ...(notIn ? [notIn.install, notIn.ids] : [])]);
    const keepOut = rows.length ? await readKeepOutByLead(readDb, rows.map((r) => r.id)) : new Map();
    const keptOut = (id) => Boolean(keepOutVerdict({ rows: keepOut.get(id), target: campaign, targetName: campaign?.name, batchTag: tag }));
    for (const r of rows) if (!used.has(r.id) && !keptOut(r.id) && out.length < limit) out.push(r.id);
    if (rows.length < n) break;
    after = rows[rows.length - 1].id;
  }
  return out;
}

async function refillClient(cl, ctx) {
  const tag = cl.tag;
  const addWait = (map, why, n = 1) => { if (n > 0) map[why] = (map[why] ?? 0) + n; };
  if (cl.block) {
    // Reported only when something of the client's waits.
    const [w] = await read(`SELECT count(*)::int AS n FROM campaign_cap_backlog WHERE client_tag = $1 AND status = 'waiting'`, [tag]);
    if (w?.n && !ctx.final.has(`${tag}||`)) {
      await writeLine(pool, ctx, { tag, status: "skipped", why: `${tag} cannot receive leads now (${cl.block})`, waiting: { "the client cannot receive leads now": w.n } });
    }
    return;
  }
  const sides = sidesOf({ b2b: cl.b2b_instance, b2c: cl.b2c_instance });
  if (!sides.size) {
    if (!ctx.final.has(`${tag}||`)) await writeLine(pool, ctx, { tag, status: "skipped", why: `no B2B or B2C install is saved for ${tag}` });
    return;
  }
  if (FEED.ok) {
    let open;
    try { open = await openResets(FEED, tag); } catch (e) {
      await writeLine(pool, ctx, { tag, status: "busy", why: `ReplyRouter's hard-reset status could not be read (${e.message})` });
      return;
    }
    if (open.length) {
      await writeLine(pool, ctx, { tag, status: "busy", why: `ReplyRouter hard reset running for ${tag} (#${open.map((o) => o.resetId).join(", #")})` });
      return;
    }
  }
  const campaigns = ctx.byTag.get(tag) ?? [];
  const client = { tag, b2b: cl.b2b_instance, b2c: cl.b2c_instance };
  // The overflow rule for the client (null while it is off for it): a duplicate's slot is the rule's choice.
  const overflow = overflowFor(ctx.overflow, tag);
  const slots = campaignSlots(campaigns, client, overflow);
  const qv = await questionVariableOf(pool, tag);
  const [trimmed, held, flight] = [
    await read(TRIMMED_SQL, [tag, [...BACKLOG_REASONS]]), await read(HELD_SQL, [tag, CAP_REASON]), await read(IN_FLIGHT_LEADS_SQL, [tag]),
  ];
  const inflight = new Set(flight.map((r) => r.lead_id));
  // Each contact goes back by its own ESP bucket (putBackTarget), over the client's live main campaigns.
  const lookup = putBackLookup(campaigns, ctx.byKey, client, overflow);
  // THE KEEP-OUT LIST (migration 173): HELD_SQL and TRIMMED_SQL left out every contact kept out for the client; one
  // kept out of the campaign it would go back to (scope 'campaign') waits here, once that campaign is chosen.
  const keepOut = await readKeepOutByLead(readDb, [...held.map((h) => h.lead_id), ...trimmed.map((r) => r.lead_id)].filter(Boolean));
  const keptOut = (leadId, c) => Boolean(keepOutVerdict({ rows: keepOut.get(leadId), target: c, targetName: c?.name, batchTag: tag }));
  // With "move_held_new" on, held new leads the overflow rule moves to another campaign: those the Bison mirror
  // shows in a campaign it passed over (the full one) stay where they are.
  const inPassedOver = new Set();
  if (overflow?.moveHeldNew) {
    const byLosers = new Map();
    for (const h of held) {
      if (!heldIsNew(h)) continue;
      const [first] = heldTargets(h);
      if (!first) continue;
      const t = putBackTarget({ instance_url: first.instance_url, campaign_id: first.id }, { esp: h.esp, email: h.email }, lookup, { newLead: true });
      if (!t.overflow || !t.instead) continue;
      const k = t.losers.map((x) => campaignKey(x.instance_url, x.id)).sort().join(",");
      if (!byLosers.has(k)) byLosers.set(k, { losers: t.losers, leads: [] });
      byLosers.get(k).leads.push(h.lead_id);
    }
    for (const g of byLosers.values()) for (const id of await inCampaignsByMirror(pool, g.leads, g.losers)) inPassedOver.add(id);
  }

  /** @type {Map<string, any>} */
  const targets = new Map();
  const target = (c, side, slot = null) => {
    const k = campaignKey(c.instance_url, c.id);
    if (!targets.has(k)) targets.set(k, { key: k, campaign: c, side, slot: null, heldNew: [], trimmed: [], heldReused: [], waiting: {} });
    if (slot) targets.get(k).slot = slot;
    return targets.get(k);
  };
  const ambiguous = [];
  for (const s of slots.values()) {
    if (s.campaign) target(s.campaign, s.side, s);
    else ambiguous.push(s);
  }
  const clientWaiting = {};
  const used = new Set();
  // New first: held new leads take their lead before anything else can.
  const placeHeld = (h, lane) => {
    if (used.has(h.lead_id)) return;
    if (inflight.has(h.lead_id)) { addWait(clientWaiting, "held: already on its way in another push"); return; }
    const [first] = heldTargets(h);
    if (!first) { addWait(clientWaiting, "held: no campaign recorded"); return; }
    const t = putBackTarget({ instance_url: first.instance_url, campaign_id: first.id }, { esp: h.esp, email: h.email }, lookup,
      { newLead: lane === "heldNew" });
    if (t.why) { addWait(clientWaiting, `held: ${t.why}`); return; }
    if (keptOut(h.lead_id, t.campaign)) { addWait(clientWaiting, "held: kept out of its campaign (client_keep_out)"); return; }
    if (t.overflow && t.instead && inPassedOver.has(h.lead_id)) {
      addWait(clientWaiting, `held new: in ${t.losers.map((x) => `#${x.id}`).join(", ")} by the Bison mirror, so not moved to #${t.campaign.id}`);
      return;
    }
    used.add(h.lead_id);
    target(t.campaign, t.side)[lane].push(h);
  };
  for (const h of held) if (heldIsNew(h)) placeHeld(h, "heldNew");
  for (const r of trimmed) {
    if (!r.lead_id) { addWait(clientWaiting, "trimmed: not in the lead database"); continue; }
    if (inflight.has(r.lead_id)) { addWait(clientWaiting, "trimmed: already on its way in another push"); continue; }
    const t = putBackTarget(r, { esp: r.esp, email: r.lead_email ?? r.email }, lookup);
    if (t.why) { addWait(clientWaiting, `trimmed: ${t.why}`); continue; }
    if (keptOut(r.lead_id, t.campaign)) { addWait(clientWaiting, "trimmed: kept out of its campaign (client_keep_out)"); continue; }
    if (used.has(r.lead_id)) continue;
    used.add(r.lead_id);
    target(t.campaign, t.side).trimmed.push(r);
  }
  for (const h of held) if (!heldIsNew(h)) placeHeld(h, "heldReused");

  for (const t of [...targets.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (stopping) return;
    const c = t.campaign;
    const install = normInstall(c.instance_url);
    const cid = String(c.id);
    if (ctx.final.has(`${tag}|${install}|${cid}`)) continue;
    // The line's bucket is the campaign's role on its install (by its name).
    const base = { tag, install, campaignId: cid, name: String(c.name ?? ""), side: t.side, bucket: t.slot?.bucket ?? campaignRole({ name: c.name }, t.side) };
    const total = Number(c.total_leads);
    if (!Number.isSafeInteger(total) || total < 0) { await writeLine(pool, ctx, { ...base, status: "failed", why: "Bison gave no lead count for the campaign" }); continue; }
    const fl = ctx.inFlight.get(`${install}#${cid}`) ?? { n: 0, unknown: false };
    if (fl.unknown) {
      await writeLine(pool, ctx, { ...base, total, status: "busy", why: "a push to it is still being gathered (its size is not known yet)" });
      continue;
    }
    const room = roomOf({ limit: ctx.limit, total, inFlight: fl.n });
    const waiting = { ...t.waiting };
    let heldNewOk = t.heldNew;
    let trimmedOk = t.trimmed;
    let heldReusedOk = t.heldReused;
    if (qv) {
      // The client's pushes send its question variable: only leads with a written value go.
      const ids = [...t.heldNew, ...t.trimmed, ...t.heldReused].map((r) => r.lead_id);
      const written = new Set(ids.length ? (await read(WRITTEN_SQL, [qv.id, ids])).map((r) => r.lead_id) : []);
      heldNewOk = t.heldNew.filter((h) => written.has(h.lead_id));
      trimmedOk = t.trimmed.filter((r) => written.has(r.lead_id));
      heldReusedOk = t.heldReused.filter((h) => written.has(h.lead_id));
      addWait(waiting, `${copyTag(qv.name)} not written yet`, ids.length - heldNewOk.length - trimmedOk.length - heldReusedOk.length);
    }
    // New first (D8): held new leads, new pulls, then trimmed and swapped, then held reused, then other leads.
    let left = room;
    const pickHN = heldNewOk.slice(0, left);
    left -= pickHN.length;
    const maxNew = ctx.settings.maxNewPerCampaign;
    // New leads only for the lead buckets the slot alone receives, less those left out by default: none, no statement.
    const buckets = newLeadBuckets(t.slot);
    const newOn = ctx.settings.newLeads && buckets.length > 0;
    // An overflow winner's slot: its new leads leave out the mirror's members of the campaigns the rule passed over.
    const passedOver = t.slot?.overflow ? t.slot.overflow.losers.map((x) => Number(x.id)).filter((id) => Number.isSafeInteger(id)) : [];
    const notIn = passedOver.length ? { install, ids: passedOver } : null;
    const overflowWhy = t.slot?.overflow
      ? `the overflow rule's choice over ${passedOver.map((id) => `#${id}`).join(", ")} (${t.slot.overflow.why})` +
        `${newOn ? `: new leads the Bison mirror shows in ${passedOver.length === 1 ? "it" : "them"} stay out` : ""}`
      : null;
    const newWhy = [ctx.settings.newLeads ? noNewLeadsWhy(t.slot) : null, overflowWhy].filter(Boolean).join("; ") || null;
    let freshNew = [];
    if (newOn && left > 0) {
      freshNew = await newLeads({ tag, side: t.side, buckets, limit: Math.min(left, maxNew ?? left), qv, used, fresh: true, campaign: c, notIn });
      for (const id of freshNew) used.add(id);
      left -= freshNew.length;
    }
    const pickT = trimmedOk.slice(0, left);
    left -= pickT.length;
    const pickHR = heldReusedOk.slice(0, left);
    left -= pickHR.length;
    addWait(waiting, "no room this cycle",
      heldNewOk.length - pickHN.length + trimmedOk.length - pickT.length + heldReusedOk.length - pickHR.length);
    let freshOther = [];
    const otherMax = Math.min(left, maxNew == null ? left : maxNew - freshNew.length);
    if (newOn && otherMax > 0) {
      freshOther = await newLeads({ tag, side: t.side, buckets, limit: otherMax, qv, used, fresh: false, campaign: c, notIn });
      for (const id of freshOther) used.add(id);
    }
    const pickH = [...pickHN, ...pickHR];
    const fresh = [...freshNew, ...freshOther];
    const line = { ...base, total, inFlight: fl.n, room, trimmed: pickT.length, held: pickH.length, newLeads: fresh.length, waiting, why: newWhy };
    if (!pickT.length && !pickH.length && !fresh.length) {
      await writeLine(pool, ctx, { ...line, status: room > 0 ? "nothing" : "full" });
      continue;
    }
    if (PREVIEW) { await writeLine(pool, ctx, { ...line, status: "queued" }); continue; }
    await queue({ ctx, tag, c, t, qv, pickHN, pickT, pickHR, fresh, line });
  }

  for (const s of ambiguous) {
    // Campaigns of one role that share their lead buckets (a clash), or that take none (SEGs on a B2C install, shadowed catch-alls).
    const none = s.side === "b2c" && s.bucket === "seg" ? "they take no lead on a B2C install" : "every lead they would take has a campaign of its own";
    for (const c of s.ambiguous) {
      const install = normInstall(c.instance_url);
      const cid = String(c.id);
      if (targets.has(campaignKey(install, cid)) || ctx.final.has(`${tag}|${install}|${cid}`)) continue;
      await writeLine(pool, ctx, {
        tag, install, campaignId: cid, name: String(c.name ?? ""), side: s.side, bucket: s.bucket, total: Number(c.total_leads) || null,
        status: "skipped",
        why: `${tag} has ${s.ambiguous.length} live ${bucketLabel(s.bucket, s.side)} campaigns on this install (${s.ambiguous.map((x) => `#${x.id}`).join(", ")}): ` +
             (s.clash?.length ? "new leads go to none of them" : none) +
             (s.undecided ? ` (the overflow rule could not decide: ${s.undecided})` : ""),
      });
    }
  }
  // The campaigns the overflow rule passed over: their new leads go to its choice (a campaign with put-backs of its own has its line above).
  for (const s of slots.values()) {
    if (!s.overflow) continue;
    for (const c of s.overflow.losers) {
      const install = normInstall(c.instance_url);
      const cid = String(c.id);
      if (targets.has(campaignKey(install, cid)) || ctx.final.has(`${tag}|${install}|${cid}`)) continue;
      await writeLine(pool, ctx, {
        tag, install, campaignId: cid, name: String(c.name ?? ""), side: s.side, bucket: s.bucket, total: Number(c.total_leads) || null,
        status: "skipped", why: `new leads go to #${s.campaign.id}: ${s.overflow.why}`,
      });
    }
  }
  if (Object.keys(clientWaiting).length && !ctx.final.has(`${tag}||`)) {
    await writeLine(pool, ctx, { tag, status: "nothing", why: "contacts that could not go back this cycle (see waiting)", waiting: clientWaiting });
  }
  if (ctx.settings.newLeads && ![...slots.values()].some((s) => s.campaign) && !ambiguous.length && !targets.size && !ctx.final.has(`${tag}||`)) {
    await writeLine(pool, ctx, { tag, status: "skipped", why: `no live main campaign named "${tag}: …" on ${tag}'s installs` });
  }
}

/** One campaign's batches, the trimmed contacts marked queued and its line: one transaction, under the client's lock. */
async function queue({ ctx, tag, c, t, qv, pickHN, pickT, pickHR, fresh, line }) {
  await tx(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('campaign-refill:' || $1))`, [tag]);
    const status = await scoringStatusFor(db, tag);
    const { rows: [tm] } = await db.query(`SELECT ${TARGET_MARKET_COLUMNS} FROM client_targeting WHERE client_tag = $1`, [tag]);
    const batchIds = [];
    const put = async (kind, ids, campaign, note) => {
      for (const part of chunks(ids)) {
        const inPart = new Set(part);
        const { rows: [b] } = await db.query(insertBatchSql({ withVar: Boolean(qv) }), [
          JSON.stringify([campaign]), tm ? JSON.stringify(tm) : null, part, tag,
          JSON.stringify(refillPushOptions({ kind, cycle: ctx.cycle, runId: ctx.runId })), status, ...(qv ? [qv.id, qv.name] : []),
        ]);
        if (!b?.id) throw new Error("a push batch was not inserted");
        batchIds.push(b.id);
        await db.query(`INSERT INTO audit_logs (action, performed_by, details) VALUES ('bison_push_batch_queued', NULL, $1)`, [
          `Queued Bison push batch ${b.id} to ${campaign.name || `#${campaign.id}`} (#${campaign.id}): the ${ctx.cycle} refill, ` +
          `${note(part, inPart)}${status === "scoring" ? ", waiting for fit scoring" : ""}${qv ? `, sending ${copyTag(qv.name)}` : ""}`,
        ]);
        if (kind === "putback") {
          const mine = pickT.filter((r) => inPart.has(r.lead_id));
          if (mine.length) {
            const { rowCount } = await db.query(
              `UPDATE campaign_cap_backlog b SET status = 'queued', refill_batch_id = $2::uuid, queued_at = now(), lead_id = x.lead
                 FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, lead uuid)
                WHERE b.id = x.id AND b.status = 'waiting'`,
              [JSON.stringify(mine.map((r) => ({ id: Number(r.id), lead: r.lead_id }))), b.id]);
            if (rowCount !== mine.length) throw new Error(`marking trimmed contacts queued changed ${rowCount} of ${mine.length}`);
          }
        }
      }
    };
    const putIds = [...new Set([...pickHN, ...pickT, ...pickHR].map((r) => r.lead_id))];
    if (putIds.length) {
      // No bucket and no routing stamp: each contact's campaign was chosen here (putBackTarget).
      await put("putback", putIds, batchCampaign(c, { side: t.side }), (part, inPart) => {
        const hN = pickHN.filter((h) => inPart.has(h.lead_id)).length;
        const tN = pickT.filter((r) => inPart.has(r.lead_id)).length;
        return `${plural(part.length, "lead")} put back (${fmt(hN)} new held at the cap, ${fmt(tN)} trimmed or swapped, ` +
               `${fmt(part.length - hN - tN)} reused held at the cap)`;
      });
    }
    if (fresh.length) {
      // The slot's role and its routing stamp: the worker attaches a lead only when its bucket is one the slot alone receives.
      const routing = { v: 2, side: t.side, covers: [...t.slot.covers] };
      await put("new", fresh, batchCampaign(c, { side: t.side, bucket: t.slot.bucket, routing }), (part) => `${plural(part.length, "new lead")}`);
    }
    await writeLine(db, ctx, { ...line, batchIds, status: "queued" });
  });
}

// ── The run ──────────────────────────────────────────────────────────────────

const LOCK_OWNER = randomUUID();

async function run() {
  const settings = await readRefillSettings(pool);
  const cap = await readCapSettings(pool);
  // The overflow rule's switch, read once a run (a failure reads as off: today's slots and put-backs).
  const overflowSettings = await readOverflowSettingsSafely(pool, { label: "campaign-refill" });
  let renew = null;
  if (!PREVIEW) {
    const { rows: lock } = await q(
      `INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '30 minutes')
       ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until
         WHERE worker_locks.locked_until < now() RETURNING owner`, [REFILL_LEASE_KEY, LOCK_OWNER]);
    if (!lock.length) { log("another refill run (or a swap) holds the lease, so this run exits"); return; }
    renew = setInterval(async () => {
      try {
        const { rowCount } = await q(`UPDATE worker_locks SET locked_until = now() + interval '30 minutes' WHERE key = $1 AND owner = $2`,
          [REFILL_LEASE_KEY, LOCK_OWNER]);
        if (!rowCount) stopNow("the lease was lost");
      } catch (e) { log("could not renew the lease:", e.message); }
    }, 5 * 60_000);
  }
  try {
    if (!PREVIEW) {
      await reconcile();
      if (!settings.enabled) { log("the refill is off (enrich_settings.campaign_refill)"); return; }
      if (!cap.enabled) { log("the 50K cap is off: nothing is refilled while pushes are not held at the cap"); return; }
      if (!FEED.ok) {
        console.error(ts(), `refused: ReplyRouter's hard-reset status is not configured (${FEED.missing.join(", ")}): a client in a reset must be left alone`);
        process.exitCode = 1;
        return;
      }
    }
    const today = TODAY ?? new Date().toISOString().slice(0, 10);
    const cycle = cycleDate(today, settings.days);
    let runId;
    if (PREVIEW) {
      ({ rows: [{ id: runId }] } = await q(
        `INSERT INTO campaign_refill_runs (cycle_date, mode, settings, cap_limit, run_by) VALUES ($1, 'preview', $2::jsonb, $3, $4) RETURNING id`,
        [cycle, JSON.stringify(settings), cap.limit, BY]));
    } else {
      await q(`UPDATE campaign_refill_runs SET finished_at = now(), updated_at = now(), note = 'the next cycle began'
                WHERE mode = 'live' AND finished_at IS NULL AND cycle_date < $1`, [cycle]);
      await q(`INSERT INTO campaign_refill_runs (cycle_date, mode, settings, cap_limit, run_by) VALUES ($1, 'live', $2::jsonb, $3, $4)
               ON CONFLICT (cycle_date) WHERE mode = 'live' DO NOTHING`, [cycle, JSON.stringify(settings), cap.limit, BY]);
      const { rows: [r] } = await q(`SELECT id, finished_at FROM campaign_refill_runs WHERE cycle_date = $1 AND mode = 'live'`, [cycle]);
      if (r.finished_at) { log(`the ${cycle} refill is done; the next one is on the next cycle day`); return; }
      runId = r.id;
    }
    log(`${PREVIEW ? "preview of " : ""}the ${cycle} refill (run ${runId}): the cap ${fmt(cap.limit)}${cap.enabled ? "" : " (switch off)"}, ` +
        `new leads ${settings.newLeads ? `on${settings.maxNewPerCampaign ? `, at most ${fmt(settings.maxNewPerCampaign)} a campaign` : ""}` : "off"}` +
        `${ONLY ? `, only ${ONLY.join(", ")}` : ""}`);
    if (!FEED.ok) log(`ReplyRouter's hard-reset status is NOT read (${FEED.missing.join(", ")} not set): the live run needs it`);

    const campaigns = [];
    await Promise.all(Object.entries(KEYS).map(async ([inst, key]) => {
      campaigns.push(...(await listInstallCampaigns(normInstall(inst), String(key))));
    }));
    const byKey = new Map(campaigns.map((c) => [campaignKey(c.instance_url, c.id), c]));
    const byTag = new Map();
    for (const c of campaigns) {
      const t = campaignTag(c.name);
      if (!t) continue;
      if (!byTag.has(t)) byTag.set(t, []);
      byTag.get(t).push(c);
    }
    const inFlight = new Map((await read(IN_FLIGHT_SQL)).map((r) => [`${r.install}#${r.campaign_id}`, { n: Number(r.n) || 0, unknown: r.unknown === true }]));
    const final = new Set();
    if (!PREVIEW) {
      for (const l of (await q(`SELECT client_tag, instance_url, campaign_id, status FROM campaign_refill_lines WHERE run_id = $1`, [runId])).rows) {
        if (FINAL_LINE_STATUSES.has(l.status)) final.add(`${l.client_tag}|${l.instance_url ?? ""}|${l.campaign_id ?? ""}`);
      }
    }
    const ctx = { runId, cycle, limit: cap.limit, settings, byKey, byTag, inFlight, final, tally: {}, sum: { trimmed: 0, held: 0, newLeads: 0, batches: 0 },
      overflow: overflowSettings };
    if (overflowSettings.enabled) {
      log(`the overflow rule is on for ${overflowSettings.tags.join(", ")} (limit ${fmt(overflowSettings.limit)}` +
          `${overflowSettings.moveHeldNew ? ", held new leads moved too" : ""})`);
    }
    const clients = await read(CLIENTS_SQL, [ONLY]);
    log(`${plural(campaigns.length, "campaign")} read from ${plural(Object.keys(KEYS).length, "install")}; ${plural(clients.length, "client")}`);
    for (const cl of clients) {
      if (stopping) break;
      ctx.writtenNow = new Set();
      try {
        await refillClient(cl, ctx);
        // A line left busy or failed by an earlier run of this cycle that this
        // pass had nothing more for (the campaign filled up, was archived, the
        // reset ended…) is settled, so the cycle can finish.
        if (!stopping && !PREVIEW) {
          await q(`UPDATE campaign_refill_lines SET status = 'nothing', why = 'tried again: nothing to do now', updated_at = now()
                    WHERE run_id = $1 AND client_tag = $2 AND status IN ('busy', 'failed')
                      AND NOT ((coalesce(instance_url, '') || '|' || coalesce(campaign_id, '')) = ANY ($3::text[]))`,
            [runId, cl.tag, [...ctx.writtenNow]]);
        }
      } catch (e) {
        await writeLine(pool, ctx, { tag: cl.tag, status: "failed", why: `error: ${e instanceof Error ? e.message : String(e)}` }).catch(() => {});
      }
    }
    await q(`UPDATE campaign_refill_runs SET updated_at = now() WHERE id = $1`, [runId]);
    // Only a run over every client can finish the cycle (--client looks at a few).
    if (!PREVIEW && !stopping && !ONLY) {
      const { rows: [open] } = await q(`SELECT count(*)::int AS n FROM campaign_refill_lines WHERE run_id = $1 AND status IN ('busy', 'failed')`, [runId]);
      if (open.n === 0) await q(`UPDATE campaign_refill_runs SET finished_at = now() WHERE id = $1 AND finished_at IS NULL`, [runId]);
      else log(`${plural(open.n, "line")} busy or failed: the next run tries them again`);
    }
    if (PREVIEW) await q(`UPDATE campaign_refill_runs SET finished_at = now() WHERE id = $1`, [runId]);
    log(`${PREVIEW ? "would queue" : "queued"}: ${fmt(ctx.sum.trimmed)} trimmed, ${fmt(ctx.sum.held)} held, ${fmt(ctx.sum.newLeads)} new` +
        `${PREVIEW ? "" : ` in ${plural(ctx.sum.batches, "push batch")}`}; lines: ` +
        (Object.entries(ctx.tally).map(([k, n]) => `${n} ${k}`).join(", ") || "none"));
    if (ctx.tally.failed) process.exitCode = 1;
  } finally {
    if (renew) clearInterval(renew);
    if (!PREVIEW) await q("DELETE FROM worker_locks WHERE key = $1 AND owner = $2", [REFILL_LEASE_KEY, LOCK_OWNER]).catch(() => {});
  }
}

async function report() {
  const id = typeof REPORT === "string" ? REPORT.trim() : null;
  if (id && !UUID_RE.test(id)) { console.error("--report takes a run's id"); process.exitCode = 1; return; }
  // The cycle day as stored (a date read into a JS Date would move with the machine's time zone).
  const { rows: [r] } = id
    ? await q(`SELECT *, cycle_date::text AS cycle FROM campaign_refill_runs WHERE id = $1`, [id])
    : await q(`SELECT *, cycle_date::text AS cycle FROM campaign_refill_runs WHERE mode = 'live' ORDER BY cycle_date DESC LIMIT 1`);
  if (!r) { console.error(id ? "No such run" : "No live refill has run yet"); process.exitCode = 1; return; }
  console.log(`${r.mode} refill for ${r.cycle} (run ${r.id}), the cap ${fmt(r.cap_limit)}, started ` +
              `${r.started_at.toISOString()}${r.finished_at ? `, finished ${r.finished_at.toISOString()}` : ", not finished"}${r.note ? ` (${r.note})` : ""}`);
  const { rows } = await q(`SELECT * FROM campaign_refill_lines WHERE run_id = $1 ORDER BY client_tag, instance_url NULLS FIRST, campaign_id`, [r.id]);
  for (const l of rows) {
    const what = [l.trimmed ? `${fmt(l.trimmed)} trimmed` : "", l.held ? `${fmt(l.held)} held` : "", l.new_leads ? `${fmt(l.new_leads)} new` : ""]
      .filter(Boolean).join(", ");
    const wait = Object.entries(l.waiting ?? {}).map(([k, n]) => `${fmt(n)} ${k}`).join("; ");
    console.log(`  ${String(l.client_tag).padEnd(8)} ${l.campaign_id ? `#${l.campaign_id}`.padEnd(8) : "(client)"} ${String(l.status).padEnd(8)}` +
                `${what ? ` ${what}` : ""}${l.room != null ? ` · room ${fmt(l.room)}` : ""}${l.why ? ` · ${l.why}` : ""}${wait ? ` · waiting: ${wait}` : ""}`);
  }
  const { rows: [s] } = await q(
    `SELECT coalesce(sum(trimmed), 0)::int AS t, coalesce(sum(held), 0)::int AS h, coalesce(sum(new_leads), 0)::int AS n,
            coalesce(sum(cardinality(batch_ids)), 0)::int AS b FROM campaign_refill_lines WHERE run_id = $1`, [r.id]);
  console.log(`total: ${fmt(s.t)} trimmed, ${fmt(s.h)} held, ${fmt(s.n)} new${r.mode === "live" ? ` in ${plural(s.b, "push batch")}` : " (a preview queues nothing)"}`);
}

// ── Start ────────────────────────────────────────────────────────────────────

if (WATCHDOG_MIN > 0) {
  setTimeout(() => {
    stopNow(`the ${WATCHDOG_MIN}-minute watchdog`);
    setTimeout(() => { console.error("WATCHDOG: still running 5 minutes after the stop: exiting"); process.exit(1); }, 5 * 60_000).unref();
  }, WATCHDOG_MIN * 60_000).unref();
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) { console.error(`${sig} again: exiting now`); process.exit(130); }
    stopNow(sig);
  });
}

try {
  if (REPORT !== undefined) await report();
  else await run();
} catch (e) {
  console.error(ts(), "ERROR", e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(process.exitCode ?? 0);
