#!/usr/bin/env node
// test-report-new-vs-reused.mjs: A8 v1, the new vs reused report
// (scripts/report-new-vs-reused.mjs; its rules in
// scripts/lib/report-new-vs-reused.mjs).
//
// Parts A-F are pure: synthetic push records, and a made-up Bison reached
// through the repo's own Bison client (bisonClient) with a fake fetch.
// Parts G-H use the LOCAL database only, under the shared local-database
// lock: made-up clients RPTQA and RPTQB, made-up installs rptqa-*.example.test
// and addresses @rptqa.example.test, all removed at the start and at the end.
// The script runs as a child process whose fetch is a made-up Bison. Nothing
// reaches a network; no paid key is read.
//
//   DATABASE_URL=<local database> node scripts/test-report-new-vs-reused.mjs [--pure]
//
//   A. batches: kinds, new-lead batches (promotion since 11-25, client runs, swaps)
//   B. the group rule: the FIRST push item for the client decides
//   C. placements and waits
//   D. Bison: entries, reads, each placement's record, outcomes, the reader
//   E. measures and statistics (hand-worked numbers), pooling within campaigns
//   F. files, and the folders outside the repo
//   G. our records on the local database: candidates, groups, the sample draw, the plans
//   H. the script end to end: two runs, a resumed run, the sample frozen, gone kept

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checker } from "./fixtures/test-support.mjs";
import { bisonClient } from "./lib/bounce-recovery-bison.mjs";
import { CAP_REASON } from "./lib/campaign-cap.mjs";
import { PROMOTE_PUSH_SOURCE } from "./lib/enrich/promote-push.mjs";
import * as R from "./lib/report-new-vs-reused.mjs";

const PURE = process.argv.includes("--pure");
const t = checker();
const { check, section } = t;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const DAY = 86_400_000;
const KA = "RPTQA";
const KB = "RPTQB";
const I1 = "rptqa-a.example.test";
const I2 = "rptqa-b.example.test";
const DOM = "@rptqa.example.test";
const close = (a, b, eps = 1e-6) => a != null && b != null && Math.abs(a - b) <= eps;

// The parent never fetches: anything that tries is refused and counted.
let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// ── Synthetic push records ──────────────────────────────────────────────────
const at = (s) => new Date(Date.parse(s)).toISOString();
const camp = (id, inst = I1, name = `${KA}: Gmail + Others`) => ({ id, name, instance_url: `https://${inst}`, workspace_name: "made-up" });
function batchRow(over = {}) {
  return {
    id: randomUUID(), tag: KA, status: "complete", created_at: at("2026-12-01T10:00:00Z"), total: 1, source: "", client_run: false,
    campaigns: [camp(101)], ...over,
  };
}
const lead = () => randomUUID();
function itemRow(batch, leadId, over = {}) {
  return {
    batch_id: batch.id, lead_id: leadId, email: `${leadId.slice(0, 8)}${DOM}`, status: "sent", origin: null, origin_source: null,
    bison_ids: { [I1]: "5001" }, target_campaigns: [{ id: "101", instance_url: I1 }], attached_ids: ["101"], error: null, ...over,
  };
}
const mapOf = (...rows) => R.batchMap(rows);
const recFor = (items, batches, tag = KA) => R.leadClients(items, batches).find((r) => r.tag === tag);

// ── A. Batches ───────────────────────────────────────────────────────────────
section("A. Batches: kinds and new-lead batches");
{
  check("the promote source is promotion's own constant", R.PROMOTE_SOURCE === PROMOTE_PUSH_SOURCE, R.PROMOTE_SOURCE);
  const kinds = [
    [{ source: "promote", client_run: true }, "client_run"], [{ source: "promote" }, "promote"], [{ source: "reply-router-hard-reset" }, "rr_reset"],
    [{ source: "swap" }, "swap"], [{ source: "refill" }, "refill"], [{ source: "bounce_recovery" }, "bounce_recovery"],
    [{ source: "share" }, "share"], [{ source: "topup" }, "topup"], [{ source: "" }, "export"], [{ source: "something-else" }, "other"],
  ];
  check("each source has its kind (a client run's push is promote plus client_run)", kinds.every(([b, k]) => R.batchKind(b) === k),
    JSON.stringify(kinds.map(([b]) => R.batchKind(b))));
  const pre = R.batchOf(batchRow({ source: "promote", created_at: at("2026-11-24T23:59:00Z") }));
  const post = R.batchOf(batchRow({ source: "promote", created_at: at("2026-11-25T00:00:00Z") }));
  const cr = R.batchOf(batchRow({ source: "promote", client_run: true, created_at: at("2026-12-13T00:00:00Z") }));
  const sw = R.batchOf(batchRow({ source: "swap" }));
  const rr = R.batchOf(batchRow({ source: "reply-router-hard-reset" }));
  const ex = R.batchOf(batchRow({ source: "" }));
  check("promotion is new by construction from 11-25 on, not before", post.newSource && !pre.newSource);
  check("a client run's push and a swap are new-lead batches; a reset import and an export are not", cr.newSource && sw.newSource && !rr.newSource && !ex.newSource);
  const b = R.batchOf(batchRow({ campaigns: [camp(101), camp(101, I2), { id: "x" }, { id: 7 }] }));
  check("campaigns keyed install#id, named as at push time (bad or install-less entries left out)",
    b.campaigns.size === 2 && b.campaigns.get(`${I1}#101`) === `${KA}: Gmail + Others` && b.campaigns.has(`${I2}#101`), JSON.stringify([...b.campaigns]));
  const now = Date.parse("2026-12-20T00:00:00Z");
  check("settled: finished and over 3 days old; a running or fresh batch is not",
    R.isSettled({ status: "complete", createdMs: now - 4 * DAY }, now) && !R.isSettled({ status: "processing", createdMs: now - 9 * DAY }, now)
      && !R.isSettled({ status: "complete", createdMs: now - 2 * DAY }, now));
  const parts = R.batchParts([{ id: "a", total: 5, kind: "export" }, { id: "b", total: 50_000, kind: "export" }, { id: "c", total: 0, kind: "rr_reset" }, { id: "d", total: 3, kind: "share" }]);
  check("big batches and reset imports are read on their own, the rest together",
    JSON.stringify(parts.map((p) => p.map((x) => x.id))) === JSON.stringify([["b"], ["c"], ["a", "d"]]), JSON.stringify(parts.map((p) => p.map((x) => x.id))));
}

// ── B. The group rule ────────────────────────────────────────────────────────
section("B. The group rule: the FIRST push item for the client decides");
{
  // B1: a held new lead pushed again after 30 days: 152 marks the later row 'reused'.
  const promo = batchRow({ source: "promote", created_at: at("2026-12-05T10:00:00Z") });
  const later = batchRow({ source: "", created_at: at("2027-01-20T10:00:00Z") });
  const batches = mapOf(promo, later);
  const L = lead();
  const items = [
    itemRow(later, L, { origin: "reused", status: "sent" }),
    itemRow(promo, L, { origin: "new", status: "skipped", error: CAP_REASON, attached_ids: [] }),
  ];
  const rec = recFor(items, batches);
  const g = R.groupOf(rec, { items, batches });
  check("a held new lead pushed again after 30 days (marked reused then) stays new", g.group === "new" && rec.first.batch_id === promo.id, JSON.stringify(g));
  check("its kind is its first push's batch (promote), whatever placed it later", g.kind === "promote");

  // B2: the order is the batches' time, not the rows' order.
  const e1 = batchRow({ created_at: at("2026-12-12T09:00:00Z") });
  const e2 = batchRow({ created_at: at("2026-12-12T10:00:00Z") });
  const b2 = mapOf(e1, e2);
  const L2 = lead();
  const it2 = [itemRow(e2, L2, { origin: "new" }), itemRow(e1, L2, { origin: "reused" })];
  check("the first item is the earliest batch, any status (a first push marked reused stays reused)", R.groupOf(recFor(it2, b2), { items: it2, batches: b2 }).group === "reused");

  // B3: promotion before 11-25 is not new by construction: 152's rule decides.
  const oldPromo = batchRow({ source: "promote", created_at: at("2026-11-20T10:00:00Z") });
  const b3 = mapOf(oldPromo);
  const L3 = lead();
  const it3 = [itemRow(oldPromo, L3)];
  const rule = (src, created) => R.groupOf(recFor(it3, b3), { items: it3, batches: b3, lead: { source: src }, created }).group;
  check("an unmarked first push needs 152's rule", R.needsRule(recFor(it3, b3), b3));
  check("152's rule again: a pull entered 10 days before is new", rule("AI Ark", at("2026-11-10T10:00:00Z")) === "new");
  check("152's rule again: entered 40 days before is reused", rule("AI Ark", at("2026-10-11T10:00:00Z")) === "reused");
  check("152's rule again: the Email Bison copy is reused (any case, trimmed)", rule(" email BISON ", at("2026-11-15T10:00:00Z")) === "reused");
  check("152's rule again: no 'created' entry is reused", rule("AI Ark", null) === "reused");
  const other = batchRow({ tag: KB, created_at: at("2026-11-18T10:00:00Z") });
  const b3b = mapOf(oldPromo, other);
  const it3b = [itemRow(oldPromo, L3), itemRow(other, L3, { status: "sent" })];
  check("152's rule again: sent before in another client's batch is reused",
    R.groupOf(recFor(it3b, b3b), { items: it3b, batches: b3b, lead: { source: "AI Ark" }, created: at("2026-11-15T10:00:00Z") }).group === "reused");
  const it3c = [itemRow(oldPromo, L3), itemRow(other, L3, { status: "skipped" })];
  check("152's rule again: an earlier row that never went out (skipped) does not count",
    R.groupOf(recFor(it3c, b3b), { items: it3c, batches: b3b, lead: { source: "AI Ark" }, created: at("2026-11-15T10:00:00Z") }).group === "new");

  // B4: new-lead batches whatever the mark; resets by their mark; kinds.
  const cr = batchRow({ source: "promote", client_run: true, created_at: at("2026-12-13T10:00:00Z") });
  const rr = batchRow({ source: "reply-router-hard-reset", created_at: at("2026-12-14T10:00:00Z") });
  const sw = batchRow({ source: "swap", created_at: at("2026-12-16T10:00:00Z") });
  const b4 = mapOf(cr, rr, sw);
  const one = (b, over) => {
    const id = lead();
    const its = [itemRow(b, id, over)];
    return R.groupOf(recFor(its, b4), { items: its, batches: b4 });
  };
  const gc = one(cr, { origin: "reused" });
  check("a client run's push is new with kind client_run (even if marked reused)", gc.group === "new" && gc.kind === "client_run", JSON.stringify(gc));
  const gr = one(rr, { origin: "new" });
  const gr2 = one(rr, { origin: "reused" });
  check("a reset import's row marked new is new with kind rr_reset; marked reused is reused", gr.group === "new" && gr.kind === "rr_reset" && gr2.group === "reused");
  check("a swap batch is a new-lead batch", one(sw, {}).group === "new");

  // B5: a new lead shared to a second client is reused there.
  const share = batchRow({ tag: KB, source: "share", created_at: at("2026-12-08T10:00:00Z"), campaigns: [camp(301, I1, `${KB}: Gmail`)] });
  const b5 = mapOf(promo, share);
  const L5 = lead();
  const it5 = [itemRow(promo, L5, { origin: "new" }), itemRow(share, L5, { origin: "reused", target_campaigns: [{ id: "301", instance_url: I1 }], attached_ids: ["301"] })];
  const recs5 = R.leadClients(it5, b5);
  const gA = R.groupOf(recs5.find((r) => r.tag === KA), { items: it5, batches: b5 });
  const gB = R.groupOf(recs5.find((r) => r.tag === KB), { items: it5, batches: b5 });
  check("a lead new for its first client is reused for a second client it was shared to", gA.group === "new" && gB.group === "reused");
  check("only the clients asked about are looked at", R.leadClients(it5, b5, new Set([KB])).map((r) => r.tag).join() === KB);
}

// ── C. Placements and waits ─────────────────────────────────────────────────
section("C. Placements and waits");
{
  const b1 = batchRow({ created_at: at("2026-12-01T10:00:00Z"), campaigns: [camp(101), camp(102)] });
  const b2 = batchRow({ created_at: at("2026-12-03T10:00:00Z"), campaigns: [camp(101), camp(102)] });
  const batches = mapOf(b1, b2);
  check("sent with the campaign attached is placed", R.placedIn(itemRow(b1, lead())).map((x) => x.key).join() === `${I1}#101`);
  check("sent with nothing attached, or skipped, is not placed",
    R.placedIn(itemRow(b1, lead(), { attached_ids: [] })).length === 0 && R.placedIn(itemRow(b1, lead(), { status: "skipped" })).length === 0);
  const partial = itemRow(b1, lead(), {
    target_campaigns: [{ id: "101", instance_url: I1 }, { id: "102", instance_url: I1 }], attached_ids: ["101"],
    error: `partial: not added to #102: ${CAP_REASON}`,
  });
  check("a partial item is placed where attached and held where the cap held it",
    R.placedIn(partial).map((x) => x.cid).join() === "101" && R.heldIn(partial).map((x) => x.cid).join() === "102");
  const L = lead();
  const items = [itemRow(b1, L, { status: "skipped", attached_ids: [], error: CAP_REASON }), itemRow(b2, L, { status: "skipped", attached_ids: [], error: "Bison: the lead is bounced in this workspace" })];
  check("waiting only when the LATEST item is a cap hold", recFor(items, batches).waiting.length === 0);
  const items2 = [itemRow(b1, L, { status: "skipped", attached_ids: [], error: "something else" }), itemRow(b2, L, { status: "skipped", attached_ids: [], error: CAP_REASON })];
  check("the latest item a cap hold: waiting for its campaign", recFor(items2, batches).waiting.map((x) => x.key).join() === `${I1}#101`);
  const items3 = [itemRow(b1, L), itemRow(b2, L, { status: "skipped", attached_ids: [], error: CAP_REASON })];
  const r3 = recFor(items3, batches);
  check("placed earlier in that campaign: placed, not waiting", r3.placements.has(`${I1}#101`) && r3.waiting.length === 0);
  check("the placement is the earliest item that placed it", r3.placements.get(`${I1}#101`).item.batch_id === b1.id);
  const twin = itemRow(b1, lead(), { target_campaigns: [{ id: "101", instance_url: I1 }, { id: "101", instance_url: `https://${I2}/` }], attached_ids: ["101"], bison_ids: { [I1]: "1", [I2]: "2" } });
  check("the same campaign id on two installs is two campaigns", R.placedIn(twin).map((x) => x.key).sort().join() === `${I1}#101,${I2}#101`);
  const bare = itemRow(b1, lead(), { target_campaigns: [{ id: "101" }], bison_ids: { [I2]: "9" } });
  check("a target with no install takes the item's one Bison install", R.placedIn(bare).map((x) => x.key).join() === `${I2}#101`);
  check("the Bison id is the install's, from this item or another", R.bisonIdOn(I2, itemRow(b1, lead(), { bison_ids: {} }), [{ bison_ids: { [`https://${I2}`]: "77" } }]) === "77");

  // newUnits and the funnel.
  const promo = batchRow({ source: "promote", created_at: at("2026-12-05T10:00:00Z"), campaigns: [camp(101), camp(102, I1, `${KA}: Outlook`)] });
  const swap = batchRow({ source: "swap", created_at: at("2026-12-20T10:00:00Z"), campaigns: [camp(102, I1, `${KA}: Outlook`)] });
  const bm = mapOf(promo, swap);
  const N = lead();
  const its = [
    itemRow(promo, N, { origin: "new", origin_source: "AI Ark", target_campaigns: [{ id: "101", instance_url: I1 }, { id: "102", instance_url: I1 }], attached_ids: ["101"], error: `partial: not added to #102: ${CAP_REASON}` }),
    itemRow(swap, N, { origin: "reused", target_campaigns: [{ id: "102", instance_url: I1 }], attached_ids: ["102"], bison_ids: { [I1]: "8801" } }),
  ];
  const rec = { ...recFor(its, bm), ...R.groupOf(recFor(its, bm), { items: its, batches: bm }) };
  const units = R.newUnits(N, rec, { source: "AI Ark", email_type: "personal" }, bm);
  const u101 = units.find((u) => u.cid === "101");
  const u102 = units.find((u) => u.cid === "102");
  check("a new lead's units: one per campaign placed", units.length === 2 && u101?.state === "placed" && u102?.state === "placed", JSON.stringify(units.map((u) => [u.cid, u.state])));
  check("a unit keeps the first push's kind and what placed it (a swap)", u102?.kind === "promote" && u102?.placed_by === "swap" && u101?.placed_by === "promote");
  // The bucket is the campaign's role under the per-provider routing (TASK-5B Step 2),
  // on the side of its install: I1 is in no Bison group, so it reads as B2B, where
  // "Gmail + Others" is google_custom (the legacy rule called it default).
  check("a unit's name, bucket, source and type", u102?.name === `${KA}: Outlook` && u102?.bucket === "outlook" && u101?.bucket === "google_custom" && u101?.origin_source === "AI Ark" && u101?.email_type === "personal");
  // The four installs of the two Bison groups (scripts/lib/bison-groups.mjs), each with its fixed side.
  const G1B = "app.outboundhero.co";
  const G1C = "personal.cleaningoutbound.com";
  const G2C = "personal.outboundclean.com";
  const buckets = [
    [`${KA}: Gmail + Others`, I1, "google_custom"], [`${KA}: Gmail + Others`, G1B, "google_custom"], [`${KA}: Gmail + Others`, G1C, "default"],
    [`${KA}: Gmail`, `https://${G1C}/`, "gmail"], [`${KA}: Gmail`, G1B, "google_custom"], [`${KA}: Other (Legacy) (Cleaning Client)`, G2C, "other"],
    [`${KA}: Other (Legacy) (Cleaning Client)`, I1, "google_custom"], [`${KA}: SEGs (Cleaning Client)`, G1B, "seg"], [`${KA}: SEGs (Cleaning Client)`, G1C, "seg"],
    [`${KA}: Mimecast (Cleaning Client)`, G1B, "mimecast"], [`${KA}: Cisco (Cleaning Client)`, I1, "cisco"], [`${KA}: Outlook`, G2C, "outlook"],
    [`${KA}: Spring Ask`, G1B, "google_custom"], [`${KA}: Spring Ask`, G2C, "default"], ["", I1, "google_custom"],
  ];
  check("a campaign's bucket is its role on its install's side (an install in no group reads as B2B; a name naming none gets the side's default)",
    buckets.every(([name, inst, want]) => R.campaignBucket(name, inst) === want), JSON.stringify(buckets.map(([name, inst]) => R.campaignBucket(name, inst))));
  const onB2c = R.makeUnit({ leadId: N, rec, lead: null, batches: bm, target: { inst: G1C, cid: "102", key: `${G1C}#102` }, item: its[0], state: "placed" });
  check("a unit on a B2C install is read with the B2C rules (a name with no bucket word is the old catch-all there)",
    onB2c.bucket === "default" && R.makeUnit({ leadId: N, rec, lead: null, batches: bm, target: { inst: I1, cid: "102", key: `${I1}#102` }, item: its[0], state: "placed" }).bucket === "outlook",
    JSON.stringify(onB2c));
  check("a unit's Bison id is the install's", u102?.bison_id === "8801");
  const W = lead();
  const wi = [itemRow(promo, W, { origin: "new", status: "skipped", attached_ids: [], error: CAP_REASON, target_campaigns: [{ id: "101", instance_url: I1 }, { id: "102", instance_url: I1 }] })];
  const wr = { ...recFor(wi, bm), ...R.groupOf(recFor(wi, bm), { items: wi, batches: bm }) };
  const wu = R.newUnits(W, wr, null, bm);
  check("a new lead held at the cap is a waiting unit for each campaign held (no Bison id: never read)",
    wu.length === 2 && wu.every((u) => u.state === "waiting" && u.bison_id === null), JSON.stringify(wu.map((u) => [u.cid, u.state])));
  check("a reused lead gives no new units", R.newUnits(W, { ...wr, group: "reused" }, null, bm).length === 0);
  const f = R.funnelRows([rec, wr, { ...wr, tag: KA, kind: "promote", placements: new Map(), waiting: [], last: { status: "failed", error: `Bison 422 for x${DOM} at #2366` } }]);
  const find = (stage) => f.find((r) => r.stage === stage);
  check("the funnel: pushed, placed, waiting, failed with its reason scrubbed of addresses and ids",
    find("pushed")?.leads === 3 && find("placed")?.leads === 1 && find("waiting at the cap")?.leads === 1
      && find("failed")?.reason === "Bison 422 for <address> at #N", JSON.stringify(f));
}

// ── D. Bison ─────────────────────────────────────────────────────────────────
section("D. Bison: entries, reads, each placement's record, outcomes, the reader");
const contact = (id, email, entries, status = "verified") => ({ id, email, status, lead_campaign_data: entries, overall_stats: { emails_sent: 0, replies: 0 } });
const ent = (cid, status, sent = 0, replies = 0) => ({ campaign_id: cid, status, status_reason: null, emails_sent: sent, replies, opens: 0, interested: false });
{
  const L = contact(7, `a${DOM}`, [ent(101, "in_sequence", 1, 0), ent(202, "replied", 3, 1)]);
  check("an entry: the campaign's own status, emails and replies", JSON.stringify(R.entryFor(L, "202")) === JSON.stringify({ status: "replied", sent: 3, replies: 1 }));
  check("no entry for a campaign it is not in", R.entryFor(L, "999") === null);
  const job = { inst: I1, id: "7", email: `A${DOM}`, cids: ["101", "999"] };
  const ok = R.compactRead(job, { status: 200, json: { data: L } }, at("2026-12-20T00:00:00Z"));
  check("a read keeps only the campaigns asked about, and says which", Object.keys(ok.entries).join() === "101" && ok.asked.join() === "101,999" && ok.same === true && ok.http === 200);
  check("a 404 is a read: no such contact", R.compactRead(job, { status: 404 }, "x").http === 404 && R.readCounts(R.compactRead(job, { status: 404 }, "x")));
  check("a 200 with no campaign list, a 500 or no answer are failed reads (never 'gone')",
    !R.readCounts(R.compactRead(job, { status: 200, json: { data: { id: 7 } } }, "x")) && !R.readCounts(R.compactRead(job, { status: 500 }, "x"))
      && !R.readCounts(R.compactRead(job, { status: 0, error: "timed out" }, "x")));
  check("another address under that id is marked", R.compactRead({ ...job, email: `b${DOM}` }, { status: 200, json: { data: L } }, "x").same === false);
}
{
  // The record of one placement over three weekly reads: seen, replied, then gone.
  const job = { inst: I1, id: "7", email: `a${DOM}`, cids: ["101"] };
  const read = (when, entries, status = 200) => R.compactRead(job, status === 200 ? { status, json: { data: contact(7, `a${DOM}`, entries) } } : { status }, when);
  let row;
  row = R.applyRead(row, read("2026-12-07T00:00:00.000Z", [ent(101, "in_sequence", 0, 0)]), "101");
  check("first read in the campaign: present, seen, not emailed yet", row.in_now && row.ever && row.first_seen_at === "2026-12-07T00:00:00.000Z" && !row.first_emailed_at);
  row = R.applyRead(row, read("2026-12-14T00:00:00.000Z", [ent(101, "replied", 2, 1)]), "101");
  check("a later read: the entry replaced, first emailed noted", row.entry.status === "replied" && row.first_emailed_at === "2026-12-14T00:00:00.000Z");
  const before = row;
  row = R.applyRead(row, read("2026-12-21T00:00:00.000Z", [ent(555, "in_sequence")]), "101");
  check("gone after placement: no entry any more, and the last-seen entry is KEPT",
    !row.in_now && row.ever && row.gone_at === "2026-12-21T00:00:00.000Z" && row.entry?.status === "replied" && row.entry?.replies === 1, JSON.stringify(row));
  const unit = { key: "k", state: "placed", bison_id: "7", campaign: `${I1}#101`, at: "2026-12-01T00:00:00.000Z" };
  const o = R.outcomeOf(unit, row);
  check("its outcome is 'gone', measured from the last-seen entry (its reply counts)", o.outcome === "gone" && R.measuresOf(o.entry)?.replied === true && R.measuresOf(o.entry)?.headline === true, JSON.stringify(o));
  row = R.applyRead(row, read("2026-12-28T00:00:00.000Z", [], 404), "101");
  check("still gone a week later (no such contact): gone date and entry unchanged", row.gone_at === "2026-12-21T00:00:00.000Z" && row.entry?.status === "replied" && row.absent === "no such contact");
  check("an older read changes nothing", R.applyRead(before, read("2026-12-01T00:00:00.000Z", []), "101") === before);
  check("a failed read changes nothing", R.applyRead(before, R.compactRead(job, { status: 503 }, "2026-12-30T00:00:00.000Z"), "101") === before);
  check("a read that did not ask about the campaign changes nothing", R.applyRead(before, read("2026-12-30T00:00:00.000Z", []), "202") === before);
  const never = R.applyRead(undefined, read("2026-12-07T00:00:00.000Z", [ent(555, "in_sequence")]), "101");
  check("never listed: not in the campaign (left out of the rates)", R.outcomeOf(unit, never).outcome === "not_in_campaign" && R.outcomeOf(unit, never).entry === null);
  const other = R.applyRead(before, R.compactRead({ ...job, email: `z${DOM}` }, { status: 200, json: { data: contact(7, `a${DOM}`, [ent(101, "replied", 2, 1)]) } }, "2026-12-30T00:00:00.000Z"), "101");
  check("another address under the id is not this contact: gone, entry kept", !other.in_now && other.absent === "another address" && other.entry?.status === "replied");
  check("removed by a swap after placement: swapped out, entry kept", R.outcomeOf(unit, row, { reason: "swapped" }).outcome === "swapped_out" && R.outcomeOf(unit, row, { reason: "swapped" }).entry?.status === "replied");
  check("removed by the trim: trimmed out", R.outcomeOf(unit, row, { reason: "trimmed" }).outcome === "trimmed_out");
  const removals = new Map([[`${I1}#101#7`, [{ reason: "trimmed", at: "2026-11-01T00:00:00.000Z" }, { reason: "swapped", at: "2026-12-20T00:00:00.000Z" }]]]);
  check("only a removal after the placement counts (the latest)", R.removalOf(unit, removals)?.reason === "swapped" && R.removalOf({ ...unit, at: "2026-12-25T00:00:00.000Z" }, removals) === null);
  check("waiting, no Bison id, never read", R.outcomeOf({ state: "waiting" }, row).outcome === "waiting" && R.outcomeOf({ state: "placed", bison_id: null }, row).outcome === "no_bison_id"
    && R.outcomeOf(unit, undefined).outcome === "not_read");
}
{
  // Who is read this week.
  const now = Date.parse("2026-12-28T00:00:00Z");
  const ago = (d) => new Date(now - d * DAY).toISOString();
  const u = (key, id, cid = "101") => ({ key, state: "placed", inst: I1, bison_id: id, cid, email: `${key}${DOM}` });
  const units = [u("over", "1"), u("overOld", "2"), u("still", "3"), u("gone", "4"), u("never", "5"), u("noid", null), { ...u("wait", "6"), state: "waiting" }, u("twoA", "8", "101"), u("twoB", "8", "102")];
  const seen = {
    over: { last_read_at: ago(3), in_now: true, ever: true, entry: { status: "sequence_finished" } },
    overOld: { last_read_at: ago(30), in_now: true, ever: true, entry: { status: "replied" } },
    still: { last_read_at: ago(1), in_now: true, ever: true, entry: { status: "in_sequence" } },
    gone: { last_read_at: ago(3), in_now: false, ever: true, entry: { status: "in_sequence" } },
    never: { last_read_at: ago(3), in_now: false, ever: false },
    twoA: { last_read_at: ago(2), in_now: true, ever: true, entry: { status: "bounced" } },
  };
  const ids = (jobs) => jobs.map((j) => j.id).join();
  const jobs = R.readJobs(units, seen, { now });
  check("read this week: over but read 30 days ago, still sending, never listed, and a contact with one unit unread; not the fresh over or gone ones",
    ids(jobs) === "2,3,5,8", ids(jobs));
  check("one read per contact and install, asking about each of its campaigns", jobs.find((j) => j.id === "8")?.cids.join() === "101,102" && jobs.find((j) => j.id === "8")?.units.length === 2);
  check("--full-read reads every placed contact with a Bison id", ids(R.readJobs(units, seen, { now, full: true })) === "1,2,3,4,5,8");
}
{
  // The reader, through the repo's Bison client and a fake fetch, on a fake clock.
  let clock = Date.parse("2026-12-28T00:00:00Z");
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); clock += ms; };
  const calls = [];
  const script = new Map(); // "inst#id" -> answers to give first
  const fakeFetch = async (u, init) => {
    const url = new URL(u);
    const m = /^\/api\/leads\/(\d+)$/.exec(url.pathname);
    calls.push({ inst: url.hostname, id: m?.[1], at: clock, auth: init.headers.Authorization });
    const ans = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    const queued = script.get(`${url.hostname}#${m?.[1]}`);
    if (queued?.length) {
      const s = queued.shift();
      if (s === "drop") throw new TypeError("fetch failed");
      return ans(s, { message: `fake ${s}` });
    }
    if (m?.[1] === "404") return ans(404, { message: "not found" });
    return ans(200, { data: contact(Number(m?.[1]), `${m?.[1]}${DOM}`, [ent(101, "in_sequence")]) });
  };
  const client = bisonClient({ fetchImpl: fakeFetch, keys: { [I1]: "made-up-a", [I2]: "made-up-b" }, wait429Ms: 45_000, sleep });
  const job = (inst, id) => ({ key: `${inst}#${id}`, inst, id: String(id), email: `${id}${DOM}`, cids: ["101"], units: [] });
  const spaced = await R.readContacts([job(I1, 1), job(I1, 2), job(I1, 3)], { client, rps: 2, onRead: () => {}, now: () => clock, sleep });
  const i1 = calls.map((c) => c.at);
  check("an install is read at most 2 a second (each call 500 ms after the last)",
    spaced.read === 3 && i1.length === 3 && i1[1] - i1[0] === 500 && i1[2] - i1[1] === 500, JSON.stringify(i1));
  calls.length = 0;
  const jobs = [job(I1, 1), job(I1, 2), job(I1, 3), job(I2, 4), job(I2, 404)];
  const reads = [];
  const stats = await R.readContacts(jobs, { client, rps: 2, onRead: (r) => reads.push(r), now: () => clock, sleep });
  check("every contact read once, the installs side by side, each with its own key",
    stats.read === 5 && calls.length === 5 && calls.some((c) => c.inst === I2 && c.auth === "Bearer made-up-b") && calls.some((c) => c.inst === I1 && c.auth === "Bearer made-up-a"));
  check("a 404 is counted as no such contact", stats.gone === 1 && reads.find((r) => r.id === "404")?.http === 404);
  calls.length = 0;
  const again = await R.readContacts(jobs, { client, rps: 2, done: new Set([`${I1}#1`, `${I1}#2`, `${I2}#4`]), onRead: () => {}, now: () => clock, sleep });
  check("a resumed run skips the contacts already read", again.read === 2 && calls.map((c) => c.id).sort().join() === "3,404");
  calls.length = 0;
  const capped = await R.readContacts(jobs, { client, rps: 2, maxReads: 2, onRead: () => {}, now: () => clock, sleep });
  check("--max-reads stops the reads", capped.read === 2 && capped.stopped === true && calls.length === 2);
  calls.length = 0;
  let asked = 0;
  const stopped = await R.readContacts(jobs, { client, rps: 2, onRead: () => {}, shouldStop: () => asked++ >= 1, now: () => clock, sleep });
  check("a stop request ends the reads", stopped.stopped === true && stopped.read < 5);
  sleeps.length = 0;
  calls.length = 0;
  script.set(`${I1}#1`, [429, 503]);
  const r429 = [];
  await R.readContacts([job(I1, 1)], { client, rps: 2, onRead: (r) => r429.push(r), now: () => clock, sleep });
  check("a 429 waits and a 503 is tried again (the repo's Bison client), then the read lands",
    r429[0]?.http === 200 && calls.length === 3 && sleeps.includes(45_000), JSON.stringify({ r429, n: calls.length, sleeps }));
  calls.length = 0;
  script.set(`${I2}#4`, [401]);
  const refused = await R.readContacts([job(I2, 4), job(I2, 5), job(I1, 6)], { client, rps: 2, onRead: () => {}, now: () => clock, sleep });
  check("a refused key stops that install only", refused.refused.join() === I2 && calls.filter((c) => c.inst === I2).length === 1 && calls.some((c) => c.inst === I1));
}

// ── E. Measures and statistics ───────────────────────────────────────────────
section("E. Measures and statistics");
{
  const m = (status, sent = 1, replies = 0) => R.measuresOf({ status, sent, replies });
  const fin = m("sequence_finished", 3);
  const rep = m("replied", 2, 1);
  const bnc = m("bounced", 1);
  const uns = m("unsubscribed", 1, 0);
  const ins = m("in_sequence", 1);
  const pau = m("sending_paused", 0);
  const stp = m("stopped", 2);
  check("sequence over: finished, replied, bounced, unsubscribed; the headline leaves the bounce out",
    fin.over && rep.over && bnc.over && uns.over && fin.headline && rep.headline && uns.headline && !bnc.headline);
  check("still sending: in sequence, sending paused; stopped apart; neither in the headline",
    ins.still && pau.still && stp.stopped && !ins.headline && !stp.headline && !stp.over);
  check("replied: a reply counted, or Bison's own replied status", rep.replied && m("replied", 2, 0).replied && m("sequence_finished", 3, 1).replied && !fin.replied);
  check("contacted: at least one email in the campaign", ins.contacted && !pau.contacted);
  check("bounced counts against contacted", R.MEASURES.bounce.num(bnc) && R.MEASURES.bounce.den(bnc) && !R.MEASURES.bounce.num(m("bounced", 0)));
  check("an unknown status is 'other', no entry is not measured", m("weird").other && R.measuresOf(null) === null);
  check("no interested measure in v1", !("interested" in fin) && !Object.keys(R.MEASURES).some((k) => /interest/i.test(k)));

  const w = R.wilson(10, 100);
  check("Wilson 95%: 10 of 100 is 0.0552 to 0.1744", close(w.lo, 0.055229, 1e-5) && close(w.hi, 0.174367, 1e-5), JSON.stringify(w));
  check("Wilson: 0 of 20 starts at 0; nothing of nothing is no rate", R.wilson(0, 20).lo === 0 && R.wilson(0, 0).p === null);
  const nc = R.newcombe(56, 70, 48, 80);
  check("Newcombe (method 10): 56/70 minus 48/80 is +0.2000, 0.0524 to 0.3339", close(nc.d, 0.2) && close(nc.lo, 0.0524, 1e-4) && close(nc.hi, 0.3339, 1e-4), JSON.stringify(nc));

  // Mantel-Haenszel, worked by hand: two campaigns, each new minus reused = +0.1.
  // w1 = 50*200/250 = 40, w2 = 100*25/125 = 20, RD = 0.1. Sato: P = 6.4 - 4 = 2.4, Q = 5.2 + 3.8 = 9.0,
  // var = (0.1*2.4 + 9.0) / 60^2 = 9.24/3600.
  const mh = R.mantelHaenszel([{ x1: 10, n1: 50, x0: 20, n0: 200 }, { x1: 30, n1: 100, x0: 5, n0: 25 }]);
  check("Mantel-Haenszel: +0.1 with Sato's variance 9.24/3600 (0.0007 to 0.1993)",
    close(mh.rd, 0.1) && close(mh.se ** 2, 9.24 / 3600, 1e-9) && close(mh.lo, 0.000702, 1e-5) && close(mh.hi, 0.199298, 1e-5), JSON.stringify(mh));
  const one = R.mantelHaenszel([{ x1: 30, n1: 100, x0: 20, n0: 80 }]);
  check("one campaign: the plain difference and its Wald variance", close(one.rd, 0.05) && close(one.se ** 2, 0.3 * 0.7 / 100 + 0.25 * 0.75 / 80, 1e-12));
  check("nothing to compare: null", R.mantelHaenszel([{ x1: 1, n1: 5, x0: 0, n0: 0 }]) === null);

  // Within-campaign pooling: in each campaign new does WORSE, but new leads sit
  // mostly in the campaign that replies more, so a raw pool says new does better.
  const units = [];
  const add = (campaign, group, n, x) => {
    for (let i = 0; i < n; i++) {
      units.push({ key: `${campaign}-${group}-${i}`, tag: KA, campaign, group, kind: group === "new" ? "promote" : "reused", bucket: "default", email_type: "personal",
        m: R.measuresOf({ status: i < x ? "replied" : "sequence_finished", sent: 1, replies: i < x ? 1 : 0 }) });
    }
  };
  add(`${I1}#101`, "new", 30, 3); add(`${I1}#101`, "reused", 200, 30);
  add(`${I1}#102`, "new", 100, 50); add(`${I1}#102`, "reused", 30, 18);
  const strata = R.strataOf(units, R.MEASURES.headline, { isOne: (u) => u.group === "new", isZero: (u) => u.group === "reused" });
  const pooledMh = R.mantelHaenszel(strata);
  const rawNew = 53 / 130;
  const rawReused = 48 / 230;
  check("within each campaign new is lower: the pooled difference is -0.0735, though a raw pool says +0.199",
    strata.length === 2 && close(pooledMh.rd, -0.073469, 1e-5) && rawNew - rawReused > 0.19, JSON.stringify({ rd: pooledMh.rd, strata }));
  const cmp = R.comparisons(units);
  const overall = cmp.find((r) => r.scope === "all clients" && r.compare === "new" && r.split === "all" && r.measure === "headline");
  check("the report's comparison pools within campaigns (all clients and per client), never raw",
    close(overall?.rd, -0.073469, 1e-5) && overall?.strata === 2 && close(cmp.find((r) => r.scope === KA && r.compare === "new" && r.measure === "headline")?.rd, -0.073469, 1e-5), JSON.stringify(overall));
  check("each kind of new lead is compared apart", cmp.some((r) => r.compare === "new:promote" && close(r.rd, -0.073469, 1e-5)));
  add(`${I1}#103`, "new", 29, 29); add(`${I1}#103`, "reused", 500, 0);
  const strata2 = R.strataOf(units, R.MEASURES.headline, { isOne: (u) => u.group === "new", isZero: (u) => u.group === "reused" });
  check(`a campaign under ${R.MIN_STRATUM} in a group is left out of the pool`, strata2.length === 2 && !strata2.some((s) => s.campaign.endsWith("#103")));
  const rows = R.campaignRows(units.map((u) => ({ ...u, state: "placed", outcome: "in_campaign", at: "2026-12-01T00:00:00.000Z", name: `${KA}: Gmail` })));
  const r101 = rows.find((r) => r.campaign === `${I1}#101` && r.group === "new" && r.kind === "all");
  check("per campaign: new minus reused with Newcombe's interval, small cells flagged",
    close(r101?.diff.headline.d, 0.1 - 0.15) && r101?.small === true && rows.find((r) => r.campaign === `${I1}#101` && r.group === "reused")?.small === false);
  // The bucket per campaign is read on its install: the units' own install, else the install in its key.
  const bucketOne = (over) => R.campaignRows([{ ...units[0], state: "placed", outcome: "in_campaign", at: "2026-12-01T00:00:00.000Z", name: `${KA}: Gmail`, ...over }])[0]?.bucket;
  check("per campaign: the bucket is the campaign's role on its install's side (B2B here: Gmail is google_custom)",
    rows.length > 0 && rows.every((r) => r.bucket === "google_custom"), JSON.stringify([...new Set(rows.map((r) => r.bucket))]));
  check("per campaign: a Gmail campaign on a B2C install is gmail, by the units' install or else the key's",
    bucketOne({ campaign: "personal.cleaningoutbound.com#7" }) === "gmail" && bucketOne({ campaign: "personal.cleaningoutbound.com#7", inst: "personal.cleaningoutbound.com" }) === "gmail"
      && bucketOne({ campaign: `${I1}#7` }) === "google_custom", JSON.stringify([bucketOne({ campaign: "personal.cleaningoutbound.com#7" }), bucketOne({ campaign: `${I1}#7` })]));
}

// ── F. Files and folders ─────────────────────────────────────────────────────
section("F. Files, and the folders outside the repo");
{
  check("CSV quoting", R.toCsv(["a", "b"], [{ a: 'x,"y"', b: 0.123456789 }]) === 'a,b\n"x,""y""",0.123457\n');
  const units = [
    { key: "1", tag: KA, campaign: `${I1}#101`, name: `${KA}: Gmail`, bucket: "default", group: "new", kind: "client_run", placed_by: "client_run", state: "placed", sample: false, lead_id: "L1", batch_id: "B1", at: "2026-12-12T00:00:00.000Z", inst: I1, bison_id: "1", email: `a${DOM}`, email_type: "personal", origin_source: "AI Ark" },
    { key: "2", tag: KA, campaign: `${I1}#101`, name: `${KA}: Gmail`, bucket: "default", group: "reused", kind: "reused", placed_by: "export", state: "placed", sample: true, lead_id: "L2", batch_id: "B2", at: "2026-11-20T00:00:00.000Z", inst: I1, bison_id: "2", email: `b${DOM}`, email_type: "general", origin_source: "Email Bison" },
  ];
  const seen = { 1: { last_read_at: "2026-12-14T00:00:00.000Z", in_now: true, ever: true, entry: { status: "replied", sent: 2, replies: 1 }, first_emailed_at: "2026-12-14T00:00:00.000Z" },
    2: { last_read_at: "2026-12-14T00:00:00.000Z", in_now: false, ever: true, gone_at: "2026-12-14T00:00:00.000Z", entry: { status: "in_sequence", sent: 1, replies: 0 } } };
  const ann = R.annotate(units, seen, { excluded: new Map([[`b${DOM}`, { blocked: true, changed_at: "2026-12-01T00:00:00.000Z" }]]), runStart: Date.parse("2026-12-13T00:00:00Z") });
  check("annotated: outcome, measures, read this run, gone with an exclusion since placement",
    ann[0].outcome === "in_campaign" && ann[0].m.replied && ann[0].read_this_run && ann[1].outcome === "gone" && ann[1].excluded_since === "2026-12-01T00:00:00.000Z");
  const csv = R.unitsCsv(ann);
  check("units.csv: one row per unit, no addresses", csv.split("\n")[0] === R.UNITS_COLUMNS.join(",") && csv.trim().split("\n").length === 3 && !csv.includes(DOM));
  const byc = R.byCampaignCsv(R.campaignRows(ann));
  check("by-campaign.csv: the group rows and the kind rows", byc.split("\n")[0] === R.BY_CAMPAIGN_COLUMNS.join(",") && /,new,all,/.test(byc) && /,new,client_run,/.test(byc) && /,reused,sample,/.test(byc));
  const pooled = R.comparisons(ann);
  check("pooled.csv columns", R.pooledCsv(pooled).split("\n")[0] === R.POOLED_COLUMNS.join(","));
  const md = R.summaryMd({ run: { date: "2026-12-14", scope: "all clients" }, pooled, units: ann, samples: new Map([[`${I1}#101`, { header: { drawn_at: "2026-12-13T00:00:00.000Z" } }]]) });
  check("summary.md: the headline, the bounce rate, where contacts stand, how to read it",
    md.includes("## Headline: any reply among contacts whose sequence is over") && md.includes("## Beside it: the bounce rate") && md.includes("## Where the contacts stand")
      && md.includes("Interested is left out of v1") && md.includes("first drawn 2026-12-13") && md.includes("1 of them on ReplyRouter's exclusion list"));
  check("summary.md says too few to compare rather than a number", md.includes("too few to compare"));
  const inRepo = path.join(REPO, "scripts");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rptqa-"));
  check("a folder inside the repo is inside; a temp folder is not", R.isInside(inRepo, REPO) && R.isInside(REPO, REPO) && !R.isInside(outside, REPO));
  fs.rmSync(outside, { recursive: true, force: true });
  const lines = R.sampleLines({ header: { type: "campaign", campaign: "c1", tag: KA }, members: [{ key: "m1", campaign: "c1" }] }) + R.sampleLines({ header: { type: "campaign", campaign: "c2", tag: KA }, members: [] });
  const parsed = R.parseSamples(lines + "not json\n");
  check("the sample record round-trips (a bad line is skipped)", parsed.get("c1")?.members.length === 1 && parsed.get("c1").members[0].key === "m1" && parsed.has("c2"));
  check("a recorded campaign is never drawn again; one with a new lead waiting there is drawn (before a swap makes room)",
    JSON.stringify(R.campaignsToDraw([{ campaign: "c1", tag: KA, state: "placed" }, { campaign: "c3", tag: KA, state: "waiting" }], parsed)) === JSON.stringify([{ campaign: "c3", tag: KA }]));
}

// ── G and H: the local database ─────────────────────────────────────────────
if (PURE) {
  finish();
} else {
  const url = process.env.DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    console.error("Refusing to run parts G-H: DATABASE_URL must point at the local database (127.0.0.1 / localhost). Use --pure for A-F only.");
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rptqa-report-"));
  async function cleanup() {
    await q(`DELETE FROM campaign_cap_backlog WHERE instance_url LIKE 'rptqa-%.example.test'`);
    await q(`DELETE FROM campaign_cap_trims WHERE instance_url LIKE 'rptqa-%.example.test'`);
    await q(`DELETE FROM campaign_cap_trim_runs WHERE run_by = 'rptqa-test'`);
    await q(`DELETE FROM rr_exclusions WHERE email LIKE '%${DOM}'`);
    await q(`DELETE FROM push_batches WHERE client_tag IN ($1, $2)`, [KA, KB]);
    await q(`DELETE FROM leads WHERE email LIKE '%${DOM}'`);
  }
  try {
    await cleanup();
    await partsGH({ q, pool, url, tmp });
  } catch (e) {
    check("parts G-H ran to the end", false, e?.stack ?? e);
  } finally {
    await cleanup().catch((e) => check("cleanup", false, e?.message));
    const left = await q(`SELECT (SELECT count(*) FROM push_batches WHERE client_tag IN ($1, $2))::int AS b, (SELECT count(*) FROM leads WHERE email LIKE '%${DOM}')::int AS l,
                                 (SELECT count(*) FROM rr_exclusions WHERE email LIKE '%${DOM}')::int AS x, (SELECT count(*) FROM campaign_cap_trims WHERE instance_url LIKE 'rptqa-%')::int AS t`, [KA, KB]).catch(() => [{}]);
    check("nothing left behind in the local database", left[0].b === 0 && left[0].l === 0 && left[0].x === 0 && left[0].t === 0, JSON.stringify(left[0]));
    fs.rmSync(tmp, { recursive: true, force: true });
    await pool.end();
  }
  finish();
}

async function partsGH({ q, url, tmp }) {
  section("G. Our records on the local database: candidates, groups, the sample draw, the plans");
  const db = { calls: [], async query(sql, params) { this.calls.push(sql); return { rows: await q(sql, params) }; } };
  const mkLead = async (n, { source = "AI Ark", type = "personal", createdDaysAgo = null } = {}) => {
    const [l] = await q(`INSERT INTO leads (email, source, email_type) VALUES ($1, $2, $3) RETURNING id::text AS id`, [`${n}${DOM}`, source, type]);
    if (createdDaysAgo !== null) await q(`UPDATE lead_history SET created_at = now() - make_interval(days => $2) WHERE lead_id = $1 AND event_type = 'created'`, [l.id, createdDaysAgo]);
    return { id: l.id, email: `${n}${DOM}`, n };
  };
  const C101 = { id: 101, name: `${KA}: Gmail + Others`, instance_url: `https://${I1}`, workspace_name: "made-up" };
  const C102 = { id: 102, name: `${KA}: Outlook`, instance_url: `https://${I1}`, workspace_name: "made-up" };
  const C301 = { id: 301, name: `${KB}: Gmail + Others`, instance_url: `https://${I2}`, workspace_name: "made-up" };
  // A batch made `daysAgo` days ago, or at `createdAt`.
  const mkBatch = async (tag, daysAgo, { source = null, clientRun = false, campaigns = [C101], status = "complete", total = 0, createdAt = null } = {}) => {
    const opts = source || clientRun ? JSON.stringify({ ...(source ? { source } : {}), ...(clientRun ? { client_run: { id: randomUUID(), step: "push" } } : {}) }) : null;
    const [b] = await q(`INSERT INTO push_batches (campaigns, client_tag, status, created_at, push_options, total)
                         VALUES ($1::jsonb, $2, $3, coalesce($7::timestamptz, now() - make_interval(days => $4)), $5::jsonb, $6) RETURNING id::text AS id`,
      [JSON.stringify(campaigns), tag, status, daysAgo, opts, total, createdAt]);
    return b.id;
  };
  let bisonSeq = 9000;
  const bisonOf = new Map();
  const mkItem = async (batch, L, { cid = 101, inst = I1, status = "sent", origin, error = null, attached = true } = {}) => {
    if (!bisonOf.has(`${inst}#${L.id}`)) bisonOf.set(`${inst}#${L.id}`, String(++bisonSeq));
    await q(`INSERT INTO push_items (batch_id, lead_id, email, status, bison_ids, target_campaigns, attached_ids, error) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::text[], $8)`,
      [batch, L.id, L.email, status, JSON.stringify({ [inst]: bisonOf.get(`${inst}#${L.id}`) }), JSON.stringify([{ id: String(cid), instance_url: inst }]), attached && status === "sent" ? [String(cid)] : [], error]);
    // The trigger marked the row as it was written; set the mark each case needs (an UPDATE fires no insert trigger).
    if (origin !== undefined) await q(`UPDATE push_items SET origin = $3 WHERE batch_id = $1 AND lead_id = $2`, [batch, L.id, origin]);
  };

  // New leads: promotion (placed in 101 and 102, one waiting at the cap), a client run, a reset's new row.
  const N = [];
  for (let i = 1; i <= 8; i++) N.push(await mkLead(`new${i}`, { createdDaysAgo: 5 }));
  const P1 = await mkBatch(KA, 9, { source: "promote", campaigns: [C101, C102] });
  await mkItem(P1, N[0], { origin: "new" });
  await mkItem(P1, N[1], { origin: "new" });
  await mkItem(P1, N[2], { status: "skipped", error: CAP_REASON, origin: "new" });
  await mkItem(P1, N[3], { cid: 102, origin: "new" });
  const CR = await mkBatch(KA, 2, { source: "promote", clientRun: true });
  await mkItem(CR, N[4], { origin: "new" });
  // Reused leads: an export before 152 (unmarked) put 40 Email Bison leads in 101.
  const RU = [];
  for (let i = 1; i <= 40; i++) RU.push(await mkLead(`reused${i}`, { source: "Email Bison", type: i % 4 ? "general" : "personal", createdDaysAgo: 200 }));
  const E1 = await mkBatch(KA, 25, { total: 41 });
  for (const L of RU) await mkItem(E1, L, { origin: null });
  // A fresh pull pushed by that export before 152: unmarked, but 152's rule says new: never in the reused sample.
  const fresh = await mkLead("fresh", { createdDaysAgo: 30 });
  await mkItem(E1, fresh, { origin: null });
  // A reset import (recent, so not settled): four reused rows and one marked new.
  const RR = await mkBatch(KA, 1, { source: "reply-router-hard-reset", total: 0 });
  for (const L of RU.slice(0, 4)) await mkItem(RR, L, { origin: "reused" });
  await mkItem(RR, N[5], { origin: "new" });
  // An export since 152, over 3 days old (settled), into 102: one row marked new, one reused.
  const E2 = await mkBatch(KA, 0, { total: 2, campaigns: [C102], createdAt: new Date(R.MARKS_SINCE + 60_000).toISOString() });
  await mkItem(E2, N[6], { origin: "new", cid: 102 });
  await mkItem(E2, RU[39], { origin: "reused", cid: 102 });
  // The other client: N1 shared to it (marked reused there).
  const S1 = await mkBatch(KB, 1, { source: "share", campaigns: [C301] });
  await mkItem(S1, N[0], { inst: I2, cid: 301, origin: "reused" });

  const batches = R.batchMap((await db.query(R.BATCHES_SQL)).rows);
  check("the batches read whole, with kinds", batches.get(CR)?.kind === "client_run" && batches.get(RR)?.kind === "rr_reset" && batches.get(P1)?.newSource && batches.get(E1)?.kind === "export");
  const tags = new Set([KA, KB]);
  const first = await R.collectCandidates(db, batches, { tags, cache: {}, now: Date.now() });
  const has = (L, tag) => first.candidates.get(L.id)?.has(tag);
  check("candidates: every lead of a new-lead batch, and rows marked new since 152",
    [0, 1, 2, 3, 4, 5, 6].every((i) => has(N[i], KA)) && !first.candidates.has(RU[0].id) && !first.candidates.has(fresh.id), JSON.stringify([...first.candidates.keys()].length));
  check("the shared copy is not a candidate (marked reused)", !has(N[0], KB));
  check("a settled batch's marked rows are cached as settled; a fresh reset import is not", first.scans[E2]?.settled === true && first.scans[RR]?.settled === false && first.scans[E2].leads.includes(N[6].id));
  db.calls.length = 0;
  const second = await R.collectCandidates(db, batches, { tags, cache: first.scans, now: Date.now() });
  check("a second run reads only the batches not settled (the cache answers the rest)",
    second.read === 2 && second.scans[E2] === first.scans[E2] && second.candidates.get(N[6].id)?.has(KA) && second.scans[RR] !== first.scans[RR], JSON.stringify({ read: second.read }));

  const ids = [...first.candidates.keys()];
  const { byLead, leads } = await R.classify(db, ids, { batches, tagsOf: (id) => first.candidates.get(id) });
  const recOf = (L) => byLead.get(L.id)?.find((r) => r.tag === KA);
  check("groups: promotion and client runs new; the reset's new row new with kind rr_reset",
    recOf(N[0]).group === "new" && recOf(N[0]).kind === "promote" && recOf(N[4]).kind === "client_run" && recOf(N[5]).group === "new" && recOf(N[5]).kind === "rr_reset");
  const units = ids.flatMap((id) => (byLead.get(id) ?? []).flatMap((rec) => R.newUnits(id, rec, leads.get(id) ?? null, batches)));
  const uOf = (L, cid = "101") => units.find((u) => u.lead_id === L.id && u.cid === cid);
  check("new units: placed in 101 and 102, one waiting at the cap, none for the shared copy",
    uOf(N[0])?.state === "placed" && uOf(N[3], "102")?.state === "placed" && uOf(N[2])?.state === "waiting" && !units.some((u) => u.tag === KB), JSON.stringify(units.map((u) => [u.cid, u.state, u.kind])));
  check("a unit carries the lead's address type and Bison id", uOf(N[0]).email_type === "personal" && uOf(N[0]).bison_id === bisonOf.get(`${I1}#${N[0].id}`));
  const fr = (await R.classify(db, [fresh.id], { batches, tagsOf: () => new Set([KA]) })).byLead.get(fresh.id)[0];
  check("an unmarked export row of a fresh pull: 152's rule says new (history read only for it)", fr.group === "new" && /152's rule says new/.test(fr.why), JSON.stringify(fr));

  // The draw: from the client's batches naming 101 that are not new-lead batches (E1 and the reset).
  db.calls.length = 0;
  const drawn = await R.drawSample(db, { tag: KA, campaign: `${I1}#101`, batches, now: Date.now(), size: 10, page: 7 });
  const memberIds = drawn.members.map((m) => m.lead_id);
  const reusedIds = new Set(RU.map((L) => L.id));
  check("the sample: 10 reused contacts placed in the campaign, none new (the fresh pull and the reset's new row are left out)",
    drawn.members.length === 10 && memberIds.every((id) => reusedIds.has(id)) && !memberIds.includes(fresh.id) && !memberIds.includes(N[5].id), JSON.stringify(drawn.header));
  const frameIds = [...new Set([...RU.map((L) => L.id), fresh.id, N[5].id])];
  const expected = frameIds.map((id) => [R.sampleRank(`${I1}#101`, id), id]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]).filter((id) => reusedIds.has(id)).slice(0, 10);
  check("drawn in hash order (repeatable)", JSON.stringify(memberIds) === JSON.stringify(expected));
  check("the draw's header: frame and how far it looked", drawn.header.frame_batches === 2 && drawn.header.frame_leads === 42 && drawn.header.exhausted === false && drawn.header.members === 10, JSON.stringify(drawn.header));
  check("members are placed units of the sample, with their Bison ids", drawn.members.every((m) => m.sample && m.state === "placed" && m.group === "reused" && m.bison_id));
  check("the draw reads the frame by index (lead ids), the drawn rows by key, then their items", db.calls.includes(R.BATCH_LEADS_SQL) && db.calls.includes(R.PAIR_ITEMS_SQL) && db.calls.includes(R.LEAD_ITEMS_SQL));

  // Removals and exclusions.
  const [run] = await q(`INSERT INTO campaign_cap_trim_runs (cap_limit, run_by) VALUES (50000, 'rptqa-test') RETURNING id`);
  const [trim] = await q(`INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, total_at_plan, planned, status) VALUES ($1, $2, '101', 50010, 10, 'done') RETURNING id`, [run.id, I1]);
  await q(`INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status) VALUES ($1, $2, $3, '101', $4, $5, $6, 'waiting')`,
    [trim.id, KA, I1, bisonOf.get(`${I1}#${RU[1].id}`), RU[1].email, RU[1].id]);
  await q(`INSERT INTO rr_exclusions (email, blocked, category, scope, changed_at) VALUES ($1, true, 'Do Not Contact', 'all', now())`, [RU[2].email]);
  const removed = (await db.query(R.REMOVED_SQL, [[I1], ["101"]])).rows;
  check("the trim's removals of a campaign are read back", removed.length === 1 && removed[0].bison_lead_id === bisonOf.get(`${I1}#${RU[1].id}`) && removed[0].reason === "trimmed");
  const exclusions = (await db.query(R.EXCLUDED_SQL, [[RU[2].email, RU[3].email]])).rows;
  check("ReplyRouter's exclusions are read by address", exclusions.length === 1 && exclusions[0].blocked === true);

  // Every statement can be planned without reading a big table whole (seq scans off, as the generic plan is read on production).
  const c = await pool2(url);
  try {
    await c.query("BEGIN READ ONLY");
    await c.query("SET LOCAL enable_seqscan = off");
    const bad = [];
    for (const [name, sql] of Object.entries(R.STATEMENTS)) {
      const plan = (await c.query(`EXPLAIN (GENERIC_PLAN) ${sql}`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
      if (name !== "batches" && /Seq Scan/.test(plan)) bad.push(name);
    }
    await c.query("ROLLBACK");
    check("every statement but the whole read of push_batches plans on an index", bad.length === 0, bad.join());
  } finally {
    await c.end();
  }
  const writes = Object.entries(R.STATEMENTS).filter(([, sql]) => /\b(insert|update|delete|truncate|alter|create|drop|grant)\b/i.test(sql));
  check("no statement writes", writes.length === 0, writes.map((w) => w[0]).join());
  const src = fs.readFileSync(path.join(HERE, "report-new-vs-reused.mjs"), "utf8");
  check("the script runs each statement in a read-only transaction with a timeout, and begins no other",
    (src.match(/BEGIN READ ONLY/g) ?? []).length === 1 && !/"BEGIN"/.test(src) && /SET LOCAL statement_timeout/.test(src));

  // ── H. The script end to end ───────────────────────────────────────────
  section("H. The script end to end (local database, a made-up Bison)");
  const SCRIPT = path.join(HERE, "report-new-vs-reused.mjs");
  const PLAN = path.join(tmp, "bison-plan.json");
  const LOG = path.join(tmp, "bison-log.jsonl");
  const STATE = path.join(tmp, "state");
  const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.RPT_PLAN, "utf8"));
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const entry = { host: u.hostname, path: u.pathname, method: (init && init.method) || "GET" };
  if (plan.hosts.indexOf(u.hostname) < 0) {
    entry.status = "refused";
    appendFileSync(process.env.RPT_LOG, JSON.stringify(entry) + "\n");
    throw Object.assign(new TypeError("fetch failed: no network in this test"), { cause: { code: "ECONNREFUSED" } });
  }
  const m = /^\/api\/leads\/([0-9]+)$/.exec(u.pathname);
  const lead = m ? plan.leads[u.hostname + "#" + m[1]] : null;
  entry.status = lead ? 200 : 404;
  appendFileSync(process.env.RPT_LOG, JSON.stringify(entry) + "\n");
  if (!lead) return new Response(JSON.stringify({ data: { success: false, message: "Lead not found" } }), { status: 404 });
  return new Response(JSON.stringify({ data: lead }), { status: 200, headers: { "content-type": "application/json" } });
};
`;
  const KEYS = { [I1]: "made-up-key-a", [I2]: "made-up-key-b" };
  const runCli = (args, leadsPlan, { keys = KEYS } = {}) => {
    fs.writeFileSync(PLAN, JSON.stringify({ hosts: [I1, I2], leads: leadsPlan }));
    const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, SCRIPT, ...args], {
      env: { PATH: process.env.PATH, HOME: tmp, DATABASE_URL: url, ...(keys ? { EMAILBISON_KEYS: JSON.stringify(keys) } : {}), RPT_PLAN: PLAN, RPT_LOG: LOG },
      encoding: "utf8", timeout: 180_000,
    });
    return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const csvRows = (file) => {
    const [head, ...rest] = fs.readFileSync(file, "utf8").trim().split("\n");
    const cols = head.split(",");
    return rest.map((line) => {
      const vals = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') inQ = false; else cur += ch; }
        else if (ch === '"') inQ = true;
        else if (ch === ",") { vals.push(cur); cur = ""; }
        else cur += ch;
      }
      vals.push(cur);
      return Object.fromEntries(cols.map((c2, k) => [c2, vals[k]]));
    });
  };
  // What Bison holds: every placed new lead and reused contact in its campaign.
  const plan1 = {};
  const put = (L, inst, cid, status, sent = 1, replies = 0) => {
    const id = bisonOf.get(`${inst}#${L.id}`);
    const k = `${inst}#${id}`;
    plan1[k] ??= { id: Number(id), email: L.email, status: "verified", lead_campaign_data: [], overall_stats: { emails_sent: sent, replies } };
    plan1[k].lead_campaign_data.push({ campaign_id: cid, status, status_reason: null, emails_sent: sent, replies, opens: 0, interested: false });
  };
  put(N[0], I1, 101, "sequence_finished", 3);
  put(N[1], I1, 101, "in_sequence", 1);
  put(N[3], I1, 102, "replied", 2, 1);
  put(N[4], I1, 101, "in_sequence", 0);
  put(N[6], I1, 102, "in_sequence", 0);
  for (const [k, L] of RU.entries()) put(L, I1, 101, k % 5 === 0 ? "replied" : "sequence_finished", 3, k % 5 === 0 ? 1 : 0);
  put(RU[39], I1, 102, "in_sequence", 1);
  // N[5] (the reset's new row) is not in Bison at all: not in the campaign.

  // Refusals first: the folders must be outside the repo.
  const inRepoOut = runCli(["--out", path.join(REPO, "scripts", "fixtures"), "--state", STATE, "--no-bison"], plan1);
  check("--out inside the repo is refused", inRepoOut.code === 1 && /inside the repo/.test(inRepoOut.err), inRepoOut.err.slice(0, 300));
  const inRepoState = runCli(["--out", path.join(tmp, "o0"), "--state", path.join(REPO, "supabase"), "--no-bison"], plan1);
  check("--state inside the repo is refused", inRepoState.code === 1 && /inside the repo/.test(inRepoState.err));
  check("an unknown option is refused", runCli(["--bogus"], plan1).code === 1);
  const noKeys = runCli(["--out", path.join(tmp, "o0"), "--state", STATE], plan1, { keys: null });
  check("without EMAILBISON_KEYS it refuses before reading anything (--no-bison reads our records only)",
    noKeys.code === 1 && /EMAILBISON_KEYS is required/.test(noKeys.err) && !fs.existsSync(path.join(STATE, "sample.jsonl")), noKeys.err.slice(0, 300));

  const OUT1 = path.join(tmp, "week1");
  const r1 = runCli(["--out", OUT1, "--state", STATE, "--tag", `${KA},${KB}`, "--rps", "4"], plan1);
  check("week 1 runs", r1.code === 0, r1.err.slice(0, 1200) || r1.out.slice(-1200));
  const files = ["summary.md", "summary.json", "by-campaign.csv", "pooled.csv", "funnel.csv", "units.csv", "sample.jsonl", "snapshot.jsonl", "reads.jsonl", "run.json"];
  check("week 1 writes every file", files.every((f) => fs.existsSync(path.join(OUT1, f))), files.filter((f) => !fs.existsSync(path.join(OUT1, f))).join());
  const sample1 = R.parseSamples(fs.readFileSync(path.join(STATE, "sample.jsonl"), "utf8"));
  const s101 = sample1.get(`${I1}#101`);
  check("week 1 draws the reused sample of each campaign with new leads (101 and 102) and records it",
    s101?.members.length === 40 && sample1.get(`${I1}#102`)?.members.map((m) => m.lead_id).join() === RU[39].id && s101.members.every((m) => reusedIds.has(m.lead_id)),
    JSON.stringify([...sample1].map(([k, v]) => [k, v.members.length])));
  const u1 = csvRows(path.join(OUT1, "units.csv"));
  const unitOf = (L, cid = "101") => u1.find((r) => r.lead_id === L.id && r.campaign === `${I1}#${cid}`);
  check("units: new placed, waiting, not in the campaign, reused sample read",
    unitOf(N[0])?.outcome === "in_campaign" && unitOf(N[0])?.status === "sequence_finished" && unitOf(N[2])?.outcome === "waiting"
      && unitOf(N[5])?.outcome === "not_in_campaign" && unitOf(N[3], "102")?.replied === "1" && unitOf(RU[0])?.sample === "yes" && unitOf(RU[0])?.read_this_run === "1",
    JSON.stringify([unitOf(N[0]), unitOf(N[2]), unitOf(N[5])].map((r) => r && [r.outcome, r.status])));
  check("units: kinds apart (client run, reset, promotion)", unitOf(N[4])?.kind === "client_run" && unitOf(N[5])?.kind === "rr_reset" && unitOf(N[0])?.kind === "promote");
  const calls1 = logLines();
  const reads1 = calls1.length;
  check("week 1 read each placed contact once (no refused call, nothing else asked)",
    reads1 === Object.keys(plan1).length + 1 && calls1.every((c) => c.status !== "refused" && c.method === "GET" && /^\/api\/leads\/\d+$/.test(c.path)), `${reads1} calls for ${Object.keys(plan1).length + 1} contacts`);
  const md1 = fs.readFileSync(path.join(OUT1, "summary.md"), "utf8");
  check("summary.md written with the headline", md1.includes("## Headline") && md1.includes(KA));
  const funnel1 = csvRows(path.join(OUT1, "funnel.csv"));
  check("funnel.csv: the waiting new lead counted as waiting at the cap", funnel1.some((r) => r.client === KA && r.stage === "waiting at the cap" && r.leads === "1"));
  const pooled1 = csvRows(path.join(OUT1, "pooled.csv"));
  check("pooled.csv: overall and per client rows for both measures", pooled1.some((r) => r.scope === "all clients" && r.measure === "headline") && pooled1.some((r) => r.scope === KA && r.measure === "bounce"));
  check("the script printed no address", !r1.out.includes(DOM) && !r1.err.includes(DOM));

  // Resumed in the same folder: nothing read again.
  const r1b = runCli(["--out", OUT1, "--state", STATE, "--tag", `${KA},${KB}`, "--rps", "4"], plan1);
  check("run again in the same folder: resumes, reads nothing again", r1b.code === 0 && logLines().length === reads1 && /resuming/.test(r1b.out), r1b.err.slice(0, 600));

  // Week 2: a new reused export into 101 whose leads would come first in a new draw; a reused member
  // is gone from Bison after replying; one is trimmed out; one is gone and on ReplyRouter's list.
  const late = [];
  for (let i = 1; i <= 6; i++) late.push(await mkLead(`late${i}`, { source: "Email Bison", createdDaysAgo: 300 }));
  const E3 = await mkBatch(KA, 0, { total: 6 });
  for (const L of late) await mkItem(E3, L, { origin: "reused" });
  const plan2 = JSON.parse(JSON.stringify(plan1));
  const kOf = (L) => `${I1}#${bisonOf.get(`${I1}#${L.id}`)}`;
  plan2[kOf(RU[0])].lead_campaign_data = [];
  delete plan2[kOf(RU[1])];
  plan2[kOf(RU[2])].lead_campaign_data = [];
  plan2[kOf(N[1])].lead_campaign_data[0] = { campaign_id: 101, status: "replied", status_reason: null, emails_sent: 2, replies: 1, opens: 0, interested: false };
  for (const L of late) put(L, I1, 101, "in_sequence", 0);
  const OUT2 = path.join(tmp, "week2");
  const r2 = runCli(["--out", OUT2, "--state", STATE, "--tag", `${KA},${KB}`, "--rps", "4", "--full-read"], plan2);
  check("week 2 runs", r2.code === 0, r2.err.slice(0, 1200) || r2.out.slice(-1200));
  const sample2 = R.parseSamples(fs.readFileSync(path.join(STATE, "sample.jsonl"), "utf8"));
  check("the sample is frozen: the same members, the later export's leads never drawn in",
    JSON.stringify(sample2.get(`${I1}#101`)?.members.map((m) => m.lead_id)) === JSON.stringify(s101.members.map((m) => m.lead_id))
      && !sample2.get(`${I1}#101`).members.some((m) => late.some((L) => L.id === m.lead_id)), `${sample2.get(`${I1}#101`)?.members.length} members`);
  const u2 = csvRows(path.join(OUT2, "units.csv"));
  const unit2 = (L, cid = "101") => u2.find((r) => r.lead_id === L.id && r.campaign === `${I1}#${cid}`);
  check("gone after placement is kept with its last-seen entry (a reply seen before still counts)",
    unit2(RU[0])?.outcome === "gone" && unit2(RU[0])?.status === "replied" && unit2(RU[0])?.replied === "1" && unit2(RU[0])?.gone_at !== "", JSON.stringify(unit2(RU[0])));
  check("a member the trim took out is trimmed out, not dropped", unit2(RU[1])?.outcome === "trimmed_out" && unit2(RU[1])?.status === "sequence_finished", JSON.stringify(unit2(RU[1])));
  check("a gone member on ReplyRouter's list since its placement is marked", unit2(RU[2])?.outcome === "gone" && unit2(RU[2])?.excluded_since !== "");
  check("a new lead's reply this week is read", unit2(N[1])?.status === "replied" && unit2(N[1])?.replied === "1");
  const byc2 = csvRows(path.join(OUT2, "by-campaign.csv"));
  const reusedRow = byc2.find((r) => r.campaign === `${I1}#101` && r.group === "reused");
  check("by-campaign: the gone and trimmed members counted apart, the gone one's reply still in the headline",
    reusedRow?.gone === "2" && reusedRow?.trimmed_out === "1" && Number(reusedRow?.headline_n) === 40, JSON.stringify(reusedRow));
  const snap = fs.readFileSync(path.join(OUT2, "snapshot.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const snapRU0 = snap.find((s) => s.key === `${RU[0].id}|${KA}|${I1}#101`);
  check("the snapshot keeps the last-seen entry and when it went", snapRU0?.entry?.status === "replied" && !!snapRU0?.gone_at && snapRU0?.ever === true);
}

async function pool2(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

function finish() {
  check("nothing in this process reached a network", parentRefused === 0, `${parentRefused} refused`);
  console.log(`\n${t.passed} passed, ${t.failed} failed`);
  process.exitCode = t.failed ? 1 : 0;
}
