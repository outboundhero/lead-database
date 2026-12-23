#!/usr/bin/env node
// test-report-esp-routing.mjs: the name audit of TASK-5B Step 2
// (scripts/report-esp-routing.mjs), which shows how the campaign names that
// exist read under today's routing rules and under the new ones, and how
// Reply Router's planned renames and new campaigns change them step by step.
//
//   node scripts/test-report-esp-routing.mjs
//
// Pure: synthetic campaign lists and plans of made-up clients (ABC, QQQ, TAG,
// PLB, PLC, ZZT1 …), a made-up Bison behind a fake fetch for the live read,
// and the script run as a child process on synthetic files with every fetch
// refused. Nothing reaches a network or a database, and no key is read.
//
//   A. rows: the file's shape and Bison's, duplicates and unreadable rows, who is audited
//   B. each campaign: today's role, the new role, changed, new set
//   C. each install: who takes each lead bucket, clashes, left out, gaps, today's clashes
//   D. each client: the new autopick verdict (§4) and today's, notes
//   E. step 0: the names of the new set (and those with no client tag); --tag
//   F. the library's own answers: roles, covers, receivers, gaps, new-set flags
//   G. the text and the JSON
//   H. the command line, the file, and the live read through a made-up Bison
//   I. the planned changes (--planned): the plan's CSV, its checks, its steps, the gaps
//      and clashes each step opens (Reply Router's order on B2B and B2C, and the wrong one)
//   J. the script end to end on synthetic files

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installRole } from "./lib/bison-groups.mjs";
import { LEAD_BUCKETS, campaignRole, isNewOnlyName, legacyBucketFromName, routingPlan, suggestBucketFromName } from "./lib/esp-bucket.mjs";
import * as R from "./report-esp-routing.mjs";
import { applyOverflow } from "./lib/campaign-overflow.mjs";
import { DEFAULT_CAP_LIMIT } from "./lib/campaign-cap.mjs";

let passed = 0;
let failed = 0;
const show = (v) => JSON.stringify(v, (_k, x) => (x === undefined ? "<undefined>" : x)) ?? "<undefined>";
function eq(name, got, want) {
  const g = show(got);
  const w = show(want);
  if (g === w) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}\n       got  ${g.slice(0, 2000)}\n       want ${w.slice(0, 2000)}`);
  }
}
const section = (s) => console.log(`\n${s}`);
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k]]));
const num = (list) => list.map((c) => Number(c.id));
/** A line with its runs of spaces made one: the text's columns are padded. */
const squash = (s) => s.replace(/\s+/g, " ").trim();
const linesOf = (text) => text.split("\n").map(squash);
/** The expected lines that the text does not hold. */
const missingLines = (text, want) => {
  const have = new Set(linesOf(text));
  return want.filter((l) => !have.has(l));
};

// The test never fetches: anything that tries is refused and counted.
let refused = 0;
globalThis.fetch = async () => {
  refused++;
  throw new TypeError("fetch failed: this test allows no network");
};

// ── Fixtures ─────────────────────────────────────────────────────────────────
// The installs of the two Bison groups (scripts/lib/bison-groups.mjs), and one
// in no group. Every client tag is made up.
const G1B = "app.outboundhero.co";
const G1C = "personal.cleaningoutbound.com";
const G2B = "app.facilityreach.com";
const G2C = "personal.outboundclean.com";
const UNK = "bison-qa.example.test";
const r = (inst, cid, name, status = "active") => ({ inst, cid: String(cid), name, status });
const NEW_B2B = ["Google + Custom", "Outlook", "Proofpoint", "Mimecast", "Barracuda", "Cisco", "Other SEGs"];
const NEW_B2C = ["Gmail", "Outlook", "Other (Legacy)"];

// ABC: old names only. A Nurture copy and an archived second Google + Custom are never audited.
const ABC = [
  r(G1B, 101, "ABC: SEGs (Cleaning Client)"),
  r(G1B, 102, "ABC: Outlook (Cleaning Client)"),
  r(G1B, 103, "ABC: Google + Custom (Cleaning Client)", "paused"),
  r(G1B, 104, "ABC: Outlook [Nurture 1] (Cleaning Client)"),
  r(G1B, 105, "ABC: Google + Custom (Cleaning Client)", "archived"),
  r(G1C, 201, "ABC: Gmail + Others (Cleaning Client)"),
  r(G1C, 202, "ABC: Outlook (Cleaning Client)", "draft"),
  r(G1C, 203, "ABC: SEGs (Cleaning Client)"),
];
// QQQ: old and new names side by side.
const QQQ = [
  r(G2B, 301, "QQQ: SEGs (Cleaning Client)"),
  r(G2B, 302, "QQQ: Mimecast (Cleaning Client)", "paused"),
  r(G2B, 303, "QQQ: Proofpoint (Cleaning Client)", "draft"),
  r(G2B, 304, "QQQ: Outlook (Cleaning Client)"),
  r(G2B, 305, "QQQ: Google + Custom (Cleaning Client)"),
  r(G2C, 401, "QQQ: Gmail + Others (Cleaning Client)"),
  r(G2C, 402, "QQQ: Gmail (Cleaning Client)", "draft"),
  r(G2C, 403, "QQQ: Outlook (Cleaning Client)"),
];
// ZZT1: the 7 + 3 new names only.
const ZZT1 = [
  ...NEW_B2B.map((l, i) => r(G1B, 501 + i, `ZZT1: ${l} (Cleaning Client)`)),
  ...NEW_B2C.map((l, i) => r(G1C, 601 + i, `ZZT1: ${l} (Cleaning Client)`)),
];
// ZZT2: an old B2C Google + Custom (the B2C catch-all, D1) next to a new Gmail.
const ZZT2 = [
  r(G1C, 701, "ZZT2: Google + Custom (Cleaning Client)"),
  r(G1C, 702, "ZZT2: Gmail (Cleaning Client)", "draft"),
  r(G1C, 703, "ZZT2: Outlook (Cleaning Client)"),
];
// ZZT3: the old B2C catch-all shadowed by Gmail and Other (Legacy).
const ZZT3 = [
  r(G1C, 711, "ZZT3: Gmail + Others"),
  r(G1C, 712, "ZZT3: Gmail (Cleaning Client)"),
  r(G1C, 713, "ZZT3: Outlook (Cleaning Client)"),
  r(G1C, 714, "ZZT3: Other (Legacy) (Cleaning Client)"),
];
// ZZT4: two old SEGs and no gateway campaign.
const ZZT4 = [
  r(G2B, 801, "ZZT4: SEGs (Cleaning Client)"),
  r(G2B, 802, "ZZT4: SEGs (Cleaning Client) v2", "paused"),
  r(G2B, 803, "ZZT4: Outlook (Cleaning Client)"),
  r(G2B, 804, "ZZT4: Google + Custom (Cleaning Client)"),
];
// ZZT5: an old SEGs beside all 7 new B2B names (shadowed).
const ZZT5 = [r(G1B, 901, "ZZT5: SEGs (Cleaning Client)"), ...NEW_B2B.map((l, i) => r(G1B, 902 + i, `ZZT5: ${l} (Cleaning Client)`))];
// ZZT6: bespoke names with "Other" in them (D4, D6).
const ZZT6 = [
  r(G2B, 1001, "ZZT6: Other Ask"),
  r(G2B, 1002, "ZZT6: Outlook (Cleaning Client)"),
  r(G2B, 1003, "ZZT6: SEGs (Cleaning Client)"),
  r(G2C, 1011, "ZZT6: Spring Other Ask"),
  r(G2C, 1012, "ZZT6: Outlook (Cleaning Client)"),
];
// ZZT7: an old B2C "Others", which the new rules read as other (§7 step 4c).
const ZZT7 = [r(G2C, 1101, "ZZT7: Others"), r(G2C, 1102, "ZZT7: Gmail + Others"), r(G2C, 1103, "ZZT7: Outlook")];
// ZZT8: its only campaign is a SEGs on a B2C install (D5): nothing to pick.
const ZZT8 = [r(G2C, 1201, "ZZT8: SEGs (Cleaning Client)")];
// ZZT9: the old SEGs renamed Other SEGs before the gateway campaigns exist: a gap.
const ZZT9 = [
  r(G1B, 1301, "ZZT9: Other SEGs (Cleaning Client)"),
  r(G1B, 1302, "ZZT9: Outlook (Cleaning Client)"),
  r(G1B, 1303, "ZZT9: Google + Custom (Cleaning Client)"),
];
// ZZTA: a completed old Outlook beside a new one, and a stopped SEGs: both still count.
const ZZTA = [
  r(G2B, 1401, "ZZTA: Outlook (Cleaning Client)", "completed"),
  r(G2B, 1402, "ZZTA: Outlook (Cleaning Client) v2"),
  r(G2B, 1403, "ZZTA: Google + Custom (Cleaning Client)"),
  r(G2B, 1404, "ZZTA: SEGs (Cleaning Client)", "stopped"),
];
// ZZTB: an install in no Bison group.
const ZZTB = [r(UNK, 1501, "ZZTB: Gmail (Cleaning Client)"), r(UNK, 1502, "ZZTB: Outlook (Cleaning Client)")];
// TAG: a "San Francisco" classification and bespoke name (never Cisco); Nurture and archived names of the new set.
const TAGC = [
  r(G1B, 1601, "TAG: Outlook (San Francisco Client)"),
  r(G1B, 1602, "TAG: San Francisco Ask"),
  r(G1B, 1603, "TAG: SEGs (San Francisco Client)"),
  r(G1B, 1604, "TAG: Mimecast [Nurture 1] (Cleaning Client)"),
  r(G1C, 1605, "TAG: Gmail + Others (Nurture)", "paused"),
  r(G1B, 1606, "TAG: Mimecast Test", "archived"),
];
// No client tag before the name: not anyone's main campaign.
const UNTAGGED = [
  r(G1B, 1701, "Mimecast Test"),
  r(G1B, 1702, "Warmup pool"),
  r(G1C, 1703, "Gmail warm list", "draft"),
  r(G1B, 1704, "Proofpoint Seeds", "archived"),
];
// Left out of the read: #101 again (its install written as a URL, its id a
// number), and six unreadable rows.
const ODD = [
  { inst: "https://APP.OUTBOUNDHERO.CO/", cid: 101, name: "ABC: SEGs (Cleaning Client)", status: "Active" },
  null, "x", [], { cid: "1", name: "QQQ: Outlook" }, { inst: G1B, cid: "2", name: "   " }, { inst: G1B, cid: "3", name: 42 },
];
const FIXTURES = [...ABC, ...QQQ, ...ZZT1, ...ZZT2, ...ZZT3, ...ZZT4, ...ZZT5, ...ZZT6, ...ZZT7, ...ZZT8, ...ZZT9, ...ZZTA, ...ZZTB, ...TAGC, ...UNTAGGED];
const ALL = [...FIXTURES, ...ODD];
const AT = "2026-12-16T00:55:00Z";

const report = R.audit(ALL, { source: "fixtures", at: AT });
const clientOf = (rep, tag) => rep.clients.find((c) => c.tag === tag);
const installOf = (rep, tag, install) => clientOf(rep, tag)?.installs.find((x) => x.install === install) ?? null;
const key = (tag, install) => `${tag}|${install}`;
const everyInstall = report.clients.flatMap((c) => c.installs.map((x) => [c.tag, x]));
/** The client installs, other than those listed, where get() gives something. */
const othersWith = (listed, get) => everyInstall.filter(([tag, x]) => !listed.has(key(tag, x.install)) && get(x).length > 0).map(([tag, x]) => key(tag, x.install));
const GATEWAYS = ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"];
const SHADOWED = "every lead it would take has a campaign of its own";
const NO_B2C_LEAD = "takes no lead on a B2C install";

// ── A ────────────────────────────────────────────────────────────────────────

section("A. rows: the file's shape and Bison's, duplicates and unreadable rows, who is audited");
eq("a file row is read as { install, id, name, status }: the install bare and lower case, the id trimmed, the status lower case",
  R.campaignRows([{ inst: " App.OutboundHero.co ", cid: " 12 ", name: "ABC: Outlook", status: " Paused " }]),
  { rows: [{ install: G1B, id: "12", name: "ABC: Outlook", status: "paused" }], unreadable: 0, duplicates: 0 });
eq("a Bison row (instance_url as a URL, a numeric id) too, and nothing else of it is kept",
  R.campaignRows([{ instance_url: `https://${G2B}/`, id: 7, name: "ZZTE: Mimecast (Cleaning Client)", status: "ACTIVE", bucket: "outlook", total_leads: 5 }]).rows,
  [{ install: G2B, id: "7", name: "ZZTE: Mimecast (Cleaning Client)", status: "active" }]);
eq("... so a stray bucket on a row never decides a role: the name does",
  R.audit([{ instance_url: G2B, id: 7, name: "ZZTE: Mimecast (Cleaning Client)", status: "active", bucket: "outlook" }]).clients[0].installs[0].campaigns[0].role,
  "mimecast");
eq("rows without an id are all kept (they are never duplicates of each other)",
  R.campaignRows([{ inst: G1B, name: "ZZTD: Outlook" }, { inst: G1B, name: "ZZTD: Outlook v2", cid: null }]).rows.map((x) => x.id), ["", ""]);
eq("the fixtures: 1 duplicate and 6 unreadable rows left out; of the 73 read, 3 archived, 3 Nurture, 3 with no client tag, 64 live mains",
  pick(report.counts, ["rows", "unreadable", "duplicates", "inScope", "archived", "nurture", "untagged", "mains", "clients", "clientInstalls"]),
  { rows: 73, unreadable: 6, duplicates: 1, inScope: 73, archived: 3, nurture: 3, untagged: 3, mains: 64, clients: 14, clientInstalls: 18 });
const audited = report.clients.flatMap((c) => c.installs.flatMap((x) => num(x.campaigns)));
eq("Nurture, archived and untagged campaigns are never audited", [104, 105, 1604, 1605, 1606, 1701, 1702, 1703, 1704].filter((id) => audited.includes(id)), []);
eq("paused, draft, completed and stopped campaigns are (autopick counts them)", [103, 202, 302, 303, 1401, 1404].filter((id) => !audited.includes(id)), []);
eq("#101 is read once", audited.filter((id) => id === 101).length, 1);
eq("the clients, by tag", report.clients.map((c) => c.tag),
  ["ABC", "QQQ", "TAG", "ZZT1", "ZZT2", "ZZT3", "ZZT4", "ZZT5", "ZZT6", "ZZT7", "ZZT8", "ZZT9", "ZZTA", "ZZTB"]);
eq("a client's tag is the text before the first colon, trimmed and upper-cased (campaignTag)",
  R.audit([r(G2B, 9, " qqq : Outlook (Cleaning Client)")]).clients.map((c) => c.tag), ["QQQ"]);
eq("installs in group order, B2B first", [clientOf(report, "ABC"), clientOf(report, "QQQ"), clientOf(report, "ZZT6")].map((c) => c.installs.map((x) => x.install)),
  [[G1B, G1C], [G2B, G2C], [G2B, G2C]]);
eq("campaigns by Bison id as numbers, then the ones without a numeric id",
  R.auditInstall(G1B, [{ install: G1B, id: "abc", name: "ZZTD: Gmail", status: "" }, { install: G1B, id: "1000", name: "ZZTD: Outlook", status: "" },
    { install: G1B, id: "999", name: "ZZTD: SEGs", status: "" }, { install: G1B, id: "", name: "ZZTD: Custom", status: "" }]).campaigns.map((k) => k.id),
  ["999", "1000", "", "abc"]);

// ── B ────────────────────────────────────────────────────────────────────────

section("B. each campaign: today's role, the new role, changed, new set");
// [id, today (legacyBucketFromName; null = names none, routes as default), the new reading of the
//  name on the install's side (null = names none), its role, read differently?, a name of the new set?]
const T = (id, today, named, role, changed = false, newSet = false) => [id, today, named, role, changed, newSet];
const TABLES = [
  [G1B, "ABC", "old names only, B2B: the old SEGs keeps seg; Google + Custom is google_custom, today's default in new words", [
    T(101, "seg", "seg", "seg"), T(102, "outlook", "outlook", "outlook"), T(103, "default", "google_custom", "google_custom")]],
  [G1C, "ABC", "old names only, B2C: Gmail + Others is the old catch-all (D1); a SEGs stays seg (D5)", [
    T(201, "default", "default", "default"), T(202, "outlook", "outlook", "outlook"), T(203, "seg", "seg", "seg")]],
  [G2B, "QQQ", "old beside new, B2B: Mimecast and Proofpoint name nothing today, their gateway now", [
    T(301, "seg", "seg", "seg"), T(302, null, "mimecast", "mimecast", true, true), T(303, null, "proofpoint", "proofpoint", true, true),
    T(304, "outlook", "outlook", "outlook"), T(305, "default", "google_custom", "google_custom")]],
  [G2C, "QQQ", "old beside new, B2C: Gmail is default today, gmail now", [
    T(401, "default", "default", "default"), T(402, "default", "gmail", "gmail", true, true), T(403, "outlook", "outlook", "outlook")]],
  [G1B, "ZZT1", "the 7 new B2B names: the gateways and Other SEGs are new; Google + Custom and Outlook are not", [
    T(501, "default", "google_custom", "google_custom"), T(502, "outlook", "outlook", "outlook"),
    T(503, null, "proofpoint", "proofpoint", true, true), T(504, null, "mimecast", "mimecast", true, true),
    T(505, null, "barracuda", "barracuda", true, true), T(506, null, "cisco", "cisco", true, true),
    T(507, "seg", "other_segs", "other_segs", true, true)]],
  [G1C, "ZZT1", "the 3 new B2C names: Gmail and Other (Legacy) are new", [
    T(601, "default", "gmail", "gmail", true, true), T(602, "outlook", "outlook", "outlook"), T(603, null, "other", "other", true, true)]],
  [G1C, "ZZT2", "an old B2C Google + Custom is the B2C catch-all (D1), not gmail", [
    T(701, "default", "default", "default"), T(702, "default", "gmail", "gmail", true, true), T(703, "outlook", "outlook", "outlook")]],
  [G1C, "ZZT3", "Gmail + Others beside Gmail and Other (Legacy)", [
    T(711, "default", "default", "default"), T(712, "default", "gmail", "gmail", true, true), T(713, "outlook", "outlook", "outlook"),
    T(714, null, "other", "other", true, true)]],
  [G2B, "ZZT4", "two old SEGs", [
    T(801, "seg", "seg", "seg"), T(802, "seg", "seg", "seg"), T(803, "outlook", "outlook", "outlook"), T(804, "default", "google_custom", "google_custom")]],
  [G1B, "ZZT5", "an old SEGs beside the 7 new names", [
    T(901, "seg", "seg", "seg"), T(902, "default", "google_custom", "google_custom"), T(903, "outlook", "outlook", "outlook"),
    T(904, null, "proofpoint", "proofpoint", true, true), T(905, null, "mimecast", "mimecast", true, true),
    T(906, null, "barracuda", "barracuda", true, true), T(907, null, "cisco", "cisco", true, true), T(908, "seg", "other_segs", "other_segs", true, true)]],
  [G2B, "ZZT6", "a bespoke B2B name with Other in it names no bucket: Google + Custom, as today (D4)", [
    T(1001, null, null, "google_custom"), T(1002, "outlook", "outlook", "outlook"), T(1003, "seg", "seg", "seg")]],
  [G2C, "ZZT6", "a bespoke B2C name that merely contains Other stays the B2C catch-all, not other (D6)", [
    T(1011, null, null, "default"), T(1012, "outlook", "outlook", "outlook")]],
  [G2C, "ZZT7", "an old B2C Others is other under the new rules: already a name of the new set", [
    T(1101, null, "other", "other", true, true), T(1102, "default", "default", "default"), T(1103, "outlook", "outlook", "outlook")]],
  [G2C, "ZZT8", "a SEGs on a B2C install is seg either way", [T(1201, "seg", "seg", "seg")]],
  [G1B, "ZZT9", "Other SEGs: seg today, other_segs now", [
    T(1301, "seg", "other_segs", "other_segs", true, true), T(1302, "outlook", "outlook", "outlook"), T(1303, "default", "google_custom", "google_custom")]],
  [G2B, "ZZTA", "completed and stopped campaigns are audited like the others", [
    T(1401, "outlook", "outlook", "outlook"), T(1402, "outlook", "outlook", "outlook"), T(1403, "default", "google_custom", "google_custom"), T(1404, "seg", "seg", "seg")]],
  [UNK, "ZZTB", "an install in no group is read as B2B, and its Gmail is of the new set because B2C would read it so", [
    T(1501, "default", "google_custom", "google_custom", false, true), T(1502, "outlook", "outlook", "outlook")]],
  [G1B, "TAG", "a San Francisco classification is stripped, and \"Francisco\" never reads as Cisco", [
    T(1601, "outlook", "outlook", "outlook"), T(1602, null, null, "google_custom"), T(1603, "seg", "seg", "seg")]],
];
for (const [install, tag, row, want] of TABLES) {
  const x = installOf(report, tag, install);
  eq(`${tag} on ${install}: ${row}`, x && x.campaigns.map((k) => [Number(k.id), k.today, k.named, k.role, k.changed, k.newSet]), want);
}
eq("the tables cover every client install of the fixtures", TABLES.map(([install, tag]) => key(tag, install)).sort(),
  everyInstall.map(([tag, x]) => key(tag, x.install)).sort());
eq("each install's side is its group's; the unknown one is read as B2B",
  [installOf(report, "ABC", G1C), installOf(report, "QQQ", G2B), installOf(report, "ZZTB", UNK)].map((x) => [x.side, x.readAs, x.group]),
  [["b2c", "b2c", 1], ["b2b", "b2b", 2], [null, "b2b", null]]);

// ── C ────────────────────────────────────────────────────────────────────────

section("C. each install: who takes each lead bucket, clashes, left out, gaps, today's clashes");
const own = (...ids) => ["own", ids];
const catchAll = (...ids) => ["catch-all", ids];
const NONE = [null, []];
const gw = (v) => Object.fromEntries(GATEWAYS.map((b) => [b, v]));
const TAKERS = [
  [G1B, "ABC", "the old SEGs takes every gateway bucket", { google_custom: own(103), outlook: own(102), ...gw(catchAll(101)) }],
  [G1C, "ABC", "Gmail + Others takes gmail and other; the SEGs takes nothing", { gmail: catchAll(201), outlook: own(202), other: catchAll(201) }],
  [G2B, "QQQ", "Mimecast and Proofpoint take their own; the old SEGs the other three gateway buckets",
    { google_custom: own(305), outlook: own(304), proofpoint: own(303), mimecast: own(302), barracuda: catchAll(301), cisco: catchAll(301), other_segs: catchAll(301) }],
  [G2C, "QQQ", "Gmail takes gmail; Gmail + Others keeps other", { gmail: own(402), outlook: own(403), other: catchAll(401) }],
  [G1B, "ZZT1", "the 7 new B2B campaigns each take their own", Object.fromEntries(LEAD_BUCKETS.b2b.map((b, i) => [b, own(501 + i)]))],
  [G1C, "ZZT1", "the 3 new B2C campaigns each take their own", { gmail: own(601), outlook: own(602), other: own(603) }],
  [G1C, "ZZT2", "the old B2C Google + Custom keeps other beside Gmail", { gmail: own(702), outlook: own(703), other: catchAll(701) }],
  [G1C, "ZZT3", "Gmail and Other (Legacy) take theirs", { gmail: own(712), outlook: own(713), other: own(714) }],
  [G2B, "ZZT4", "both old SEGs take every gateway bucket", { google_custom: own(804), outlook: own(803), ...gw(catchAll(801, 802)) }],
  [G1B, "ZZT5", "the gateway campaigns take theirs, so the old SEGs takes none", Object.fromEntries(LEAD_BUCKETS.b2b.map((b, i) => [b, own(902 + i)]))],
  [G2B, "ZZT6", "the bespoke Other Ask takes google_custom (it names no bucket)", { google_custom: own(1001), outlook: own(1002), ...gw(catchAll(1003)) }],
  [G2C, "ZZT6", "Spring Other Ask is the B2C catch-all (D6)", { gmail: catchAll(1011), outlook: own(1012), other: catchAll(1011) }],
  [G2C, "ZZT7", "the old Others takes other as its own; Gmail + Others keeps gmail", { gmail: catchAll(1102), outlook: own(1103), other: own(1101) }],
  [G2C, "ZZT8", "a SEGs on B2C takes nothing: nobody takes any lead", { gmail: NONE, outlook: NONE, other: NONE }],
  [G1B, "ZZT9", "Other SEGs takes only other_segs: four gateway buckets have nobody",
    { google_custom: own(1303), outlook: own(1302), proofpoint: NONE, mimecast: NONE, barracuda: NONE, cisco: NONE, other_segs: own(1301) }],
  [G2B, "ZZTA", "two Outlook campaigns both take outlook; the stopped SEGs the gateways", { google_custom: own(1403), outlook: own(1401, 1402), ...gw(catchAll(1404)) }],
  [UNK, "ZZTB", "read as B2B: Gmail takes google_custom, the gateway buckets have nobody", { google_custom: own(1501), outlook: own(1502), ...gw(NONE) }],
  [G1B, "TAG", "San Francisco names: the bespoke one takes google_custom, the SEGs the gateways (Cisco included)",
    { google_custom: own(1602), outlook: own(1601), ...gw(catchAll(1603)) }],
];
for (const [install, tag, row, want] of TAKERS) {
  const x = installOf(report, tag, install);
  eq(`${tag} on ${install}: ${row}`, x && x.buckets.map((b) => [b.bucket, b.via, num(b.campaigns)]),
    LEAD_BUCKETS[x?.readAs ?? "b2b"].map((b) => [b, ...(want[b] ?? ["MISSING", []])]));
}
eq("each bucket's label is the campaign word (the side decides default's)", installOf(report, "ABC", G1C).buckets.map((b) => b.label), ["Gmail", "Outlook", "Other (Legacy)"]);

const clashesOf = (x) => x.clashes.map((k) => ({ role: k.role, label: k.label, buckets: k.buckets, ids: num(k.campaigns), message: k.message }));
const CLASHES = new Map([
  [key("ZZT4", G2B), [{ role: "seg", label: "SEG", buckets: GATEWAYS, ids: [801, 802], message: "2 SEG campaigns on app.facilityreach.com" }]],
  [key("ZZTA", G2B), [{ role: "outlook", label: "Outlook", buckets: ["outlook"], ids: [1401, 1402], message: "2 Outlook campaigns on app.facilityreach.com" }]],
]);
eq("two old SEGs and no gateway campaign: ONE clash over the five gateway buckets, named by its receivers' label",
  clashesOf(installOf(report, "ZZT4", G2B)), CLASHES.get(key("ZZT4", G2B)));
eq("a completed old Outlook beside a new one still clashes: only archived campaigns drop out", clashesOf(installOf(report, "ZZTA", G2B)), CLASHES.get(key("ZZTA", G2B)));
eq("no other install clashes (old beside new, a shadowed catch-all, a B2C SEGs, bespoke names)", othersWith(CLASHES, (x) => x.clashes), []);

const leftOf = (x) => x.left.map((l) => ({ id: Number(l.id), why: l.why, takenBy: l.takenBy.map((t) => [t.bucket, num(t.campaigns)]) }));
const LEFT = new Map([
  [key("ABC", G1C), [{ id: 203, why: NO_B2C_LEAD, takenBy: [] }]],
  [key("ZZT3", G1C), [{ id: 711, why: SHADOWED, takenBy: [["gmail", [712]], ["other", [714]]] }]],
  [key("ZZT5", G1B), [{ id: 901, why: SHADOWED, takenBy: GATEWAYS.map((b, i) => [b, [904 + i]]) }]],
  [key("ZZT8", G2C), [{ id: 1201, why: NO_B2C_LEAD, takenBy: [] }]],
]);
eq("a SEGs on a B2C install is left out: it takes no lead there (D5)", leftOf(installOf(report, "ABC", G1C)), LEFT.get(key("ABC", G1C)));
eq("the old B2C catch-all beside Gmail and Other (Legacy) is left out, with the campaigns that take its buckets",
  leftOf(installOf(report, "ZZT3", G1C)), LEFT.get(key("ZZT3", G1C)));
eq("the old SEGs beside all five gateway campaigns is left out, with them", leftOf(installOf(report, "ZZT5", G1B)), LEFT.get(key("ZZT5", G1B)));
eq("a client's only campaign, a B2C SEGs, is left out", leftOf(installOf(report, "ZZT8", G2C)), LEFT.get(key("ZZT8", G2C)));
eq("nothing else is left out (an old catch-all that still takes a bucket is not)", othersWith(LEFT, (x) => x.left), []);

const GAPS = new Map([
  [key("ZZT8", G2C), ["gmail", "outlook", "other"]],
  [key("ZZT9", G1B), ["proofpoint", "mimecast", "barracuda", "cisco"]],
  [key("ZZTB", UNK), GATEWAYS],
]);
for (const [k, want] of GAPS) {
  const [tag, install] = k.split("|");
  eq(`the buckets nobody takes on ${k}`, installOf(report, tag, install).unreceived, want);
}
eq("no other install has a gap", othersWith(GAPS, (x) => x.unreceived), []);

const todayOf = (x) => x.today.clashes.map((k) => [k.bucket, num(k.campaigns), k.message]);
const TODAY = new Map([
  [key("QQQ", G2B), [["default", [302, 303, 305], "3 Google + Custom campaigns on app.facilityreach.com"]]],
  [key("QQQ", G2C), [["default", [401, 402], "2 Google + Custom campaigns on personal.outboundclean.com"]]],
  [key("ZZT1", G1B), [["default", [501, 503, 504, 505, 506], "5 Google + Custom campaigns on app.outboundhero.co"]]],
  [key("ZZT1", G1C), [["default", [601, 603], "2 Google + Custom campaigns on personal.cleaningoutbound.com"]]],
  [key("ZZT2", G1C), [["default", [701, 702], "2 Google + Custom campaigns on personal.cleaningoutbound.com"]]],
  [key("ZZT3", G1C), [["default", [711, 712, 714], "3 Google + Custom campaigns on personal.cleaningoutbound.com"]]],
  [key("ZZT4", G2B), [["seg", [801, 802], "2 SEG campaigns on app.facilityreach.com"]]],
  [key("ZZT5", G1B), [["seg", [901, 908], "2 SEG campaigns on app.outboundhero.co"],
    ["default", [902, 904, 905, 906, 907], "5 Google + Custom campaigns on app.outboundhero.co"]]],
  [key("ZZT7", G2C), [["default", [1101, 1102], "2 Google + Custom campaigns on personal.outboundclean.com"]]],
  [key("ZZTA", G2B), [["outlook", [1401, 1402], "2 Outlook campaigns on app.facilityreach.com"]]],
]);
for (const [k, want] of TODAY) {
  const [tag, install] = k.split("|");
  eq(`today's rules on ${k}: two campaigns of one install and bucket clash (a name with no bucket word is default)`, todayOf(installOf(report, tag, install)), want);
}
eq("no other install clashes by today's rules", othersWith(TODAY, (x) => x.today.clashes), []);

// ── D ────────────────────────────────────────────────────────────────────────

section("D. each client: the new autopick verdict (§4) and today's");
const V = (row, blocked, picked, left, today) => ({ row, blocked, picked, left, today });
const VERDICTS = {
  ABC: V("old names only: picks every campaign that takes a lead, leaves out the B2C SEGs", null, [101, 102, 103, 201, 202], [203], null),
  QQQ: V("old beside new: no clash now, though today's rules see three Google + Custom", null, [301, 302, 303, 304, 305, 401, 402, 403], [],
    "3 Google + Custom campaigns on app.facilityreach.com (and 1 more like it), so tick the ones to use"),
  TAG: V("San Francisco names: picks all three", null, [1601, 1602, 1603], [], null),
  ZZT1: V("the full 7 + 3 set: picks 10 (MAX_CAMPAIGNS)", null, [501, 502, 503, 504, 505, 506, 507, 601, 602, 603], [],
    "5 Google + Custom campaigns on app.outboundhero.co (and 1 more like it), so tick the ones to use"),
  ZZT2: V("the old B2C catch-all beside Gmail: no clash", null, [701, 702, 703], [], "2 Google + Custom campaigns on personal.cleaningoutbound.com, so tick the ones to use"),
  ZZT3: V("a shadowed old catch-all is left out, not a clash", null, [712, 713, 714], [711],
    "3 Google + Custom campaigns on personal.cleaningoutbound.com, so tick the ones to use"),
  ZZT4: V("two old SEGs: blocked, one clash", "2 SEG campaigns on app.facilityreach.com, so tick the ones to use", [], [],
    "2 SEG campaigns on app.facilityreach.com, so tick the ones to use"),
  ZZT5: V("an old SEGs beside the five gateway campaigns is left out", null, [902, 903, 904, 905, 906, 907, 908], [901],
    "2 SEG campaigns on app.outboundhero.co (and 1 more like it), so tick the ones to use"),
  ZZT6: V("bespoke names with Other: no clash", null, [1001, 1002, 1003, 1011, 1012], [], null),
  ZZT7: V("an old B2C Others beside Gmail + Others: no clash now", null, [1101, 1102, 1103], [],
    "2 Google + Custom campaigns on personal.outboundclean.com, so tick the ones to use"),
  ZZT8: V("only a B2C SEGs: nothing to pick",
    "none of ZZT8's campaigns can take a lead (left out: ZZT8: SEGs (Cleaning Client) on personal.outboundclean.com, takes no lead on a B2C install)",
    [], [1201], null),
  ZZT9: V("a gap is no clash: picks all three", null, [1301, 1302, 1303], [], null),
  ZZTA: V("a completed old Outlook beside a new one: blocked", "2 Outlook campaigns on app.facilityreach.com, so tick the ones to use", [], [],
    "2 Outlook campaigns on app.facilityreach.com, so tick the ones to use"),
  ZZTB: V("an install in no group", null, [1501, 1502], [], null),
};
for (const [tag, want] of Object.entries(VERDICTS)) {
  const c = clientOf(report, tag);
  eq(`${tag}: ${want.row}`, c && { blocked: c.autopick.blocked, picked: num(c.autopick.picked), left: num(c.autopick.left), today: c.today.blocked },
    { blocked: want.blocked, picked: want.picked, left: want.left, today: want.today });
}
eq("every client has a verdict above", Object.keys(VERDICTS).sort(), report.clients.map((c) => c.tag).sort());
eq("no client picks more than 7 + 3 = 10", Math.max(...report.clients.map((c) => c.autopick.picked.length)), 10);
eq("a pick names each campaign's install", clientOf(report, "ABC").autopick.picked.map((p) => p.install), [G1B, G1B, G1B, G1C, G1C]);
eq("an install in no Bison group is noted", clientOf(report, "ZZTB").notes, [`${UNK} is in no Bison group: side unknown, read as B2B`]);
eq("... and no other client of the fixtures has a note", report.clients.filter((c) => c.tag !== "ZZTB" && c.notes.length).map((c) => c.tag), []);
const twoGroups = R.audit([r(G2B, 1802, "ZZTC: Google + Custom (Cleaning Client)"), r(G1B, 1801, "ZZTC: Outlook (Cleaning Client)")]).clients[0];
eq("campaigns on the installs of two groups are noted: autopick keeps only the saved installs",
  twoGroups.notes, ["its campaigns are on the installs of 2 Bison groups: autopick keeps only the client's saved installs (client_tags, not read here)"]);
eq("... and their installs come in group order, not by name", twoGroups.installs.map((x) => x.install), [G1B, G2B]);
// ZZTF: two Gmail campaigns on its B2C install; then also two Outlook on its B2B install.
const gmailTwice = [r(G1C, 1901, "ZZTF: Gmail (Cleaning Client)"), r(G1C, 1902, "ZZTF: Gmail (Cleaning Client) (2)"), r(G1C, 1903, "ZZTF: Outlook")];
const outlookTwice = [r(G1B, 1911, "ZZTF: Outlook (Cleaning Client)"), r(G1B, 1912, "ZZTF: Outlook (Cleaning Client) v2"), r(G1B, 1913, "ZZTF: Google + Custom")];
const verdictOf = (rows) => {
  const c = R.audit(rows).clients[0];
  return [c.autopick.blocked, c.autopick.clashes, num(c.autopick.picked), c.today.blocked];
};
eq("a clash on the client's second install blocks it too, named by the B2C receivers' label", verdictOf([...outlookTwice.slice(1), ...gmailTwice]),
  ["2 Gmail campaigns on personal.cleaningoutbound.com, so tick the ones to use", 1, [],
    "2 Google + Custom campaigns on personal.cleaningoutbound.com, so tick the ones to use"]);
eq("clashes on two installs: the first install's, and one more like it", verdictOf([...gmailTwice, ...outlookTwice]),
  ["2 Outlook campaigns on app.outboundhero.co (and 1 more like it), so tick the ones to use", 2, [],
    "2 Outlook campaigns on app.outboundhero.co (and 1 more like it), so tick the ones to use"]);
eq("the counts", pick(report.counts, ["changed", "newSet", "untaggedNewSet", "pick", "blockedByClash", "nothingToPick", "clashes", "left", "unreceived",
  "installsWithGaps", "todayPick", "todayBlocked", "todayClashes"]),
{ changed: 20, newSet: 21, untaggedNewSet: 2, pick: 11, blockedByClash: 2, nothingToPick: 1, clashes: 2, left: 4, unreceived: 12,
  installsWithGaps: 3, todayPick: 6, todayBlocked: 8, todayClashes: 11 });

// ── E ────────────────────────────────────────────────────────────────────────

section("E. step 0: every live main campaign whose name already reads as the new set; --tag");
const readsOf = (n) => n.reads.map((x) => `${x.side}:${x.role}`).join(",");
const STEP0 = [
  ["QQQ", G2B, 302, "b2b:mimecast"], ["QQQ", G2B, 303, "b2b:proofpoint"], ["QQQ", G2C, 402, "b2c:gmail"],
  ["ZZT1", G1B, 503, "b2b:proofpoint"], ["ZZT1", G1B, 504, "b2b:mimecast"], ["ZZT1", G1B, 505, "b2b:barracuda"], ["ZZT1", G1B, 506, "b2b:cisco"],
  ["ZZT1", G1B, 507, "b2b:other_segs"], ["ZZT1", G1C, 601, "b2c:gmail"], ["ZZT1", G1C, 603, "b2c:other"],
  ["ZZT2", G1C, 702, "b2c:gmail"],
  ["ZZT3", G1C, 712, "b2c:gmail"], ["ZZT3", G1C, 714, "b2c:other"],
  ["ZZT5", G1B, 904, "b2b:proofpoint"], ["ZZT5", G1B, 905, "b2b:mimecast"], ["ZZT5", G1B, 906, "b2b:barracuda"], ["ZZT5", G1B, 907, "b2b:cisco"],
  ["ZZT5", G1B, 908, "b2b:other_segs"],
  ["ZZT7", G2C, 1101, "b2c:other"],
  ["ZZT9", G1B, 1301, "b2b:other_segs"],
  ["ZZTB", UNK, 1501, "b2c:gmail"],
];
eq("the list: client, install, id and what the name reads as (on its side; on both where the side is unknown)",
  report.newSetNames.map((n) => [n.tag, n.install, Number(n.id), readsOf(n)]), STEP0);
eq("an entry carries the install's side, the status and the name", report.newSetNames.find((n) => n.id === "302"),
  { tag: "QQQ", install: G2B, side: "b2b", id: "302", name: "QQQ: Mimecast (Cleaning Client)", status: "paused", reads: [{ side: "b2b", role: "mimecast" }] });
eq("not on it: old names, a B2B Gmail, bespoke names with Other, San Francisco names, Nurture and archived names of the new set",
  [101, 103, 201, 203, 301, 305, 401, 501, 502, 602, 701, 711, 801, 1001, 1003, 1011, 1102, 1201, 1404, 1601, 1602, 1603, 1604, 1606]
    .filter((id) => report.newSetNames.some((n) => Number(n.id) === id)), []);
eq("campaigns with no client tag whose name reads as the new set are listed apart (archived and bespoke ones are not)",
  report.untaggedNewSetNames.map((n) => [n.install, Number(n.id), n.side, readsOf(n)]), [[G1B, 1701, "b2b", "b2b:mimecast"], [G1C, 1703, "b2c", "b2c:gmail"]]);
const only = R.audit(ALL, { tags: ["qqq", " nope ", "QQQ"], source: "fixtures", at: AT });
eq("--tag: only those clients (upper-cased, once each); a tag with no live main campaign is reported; no untagged list",
  { tags: only.tags, clients: only.clients.map((c) => c.tag), missing: only.missingTags, untagged: only.untaggedNewSetNames, newSet: only.newSetNames.map((n) => Number(n.id)) },
  { tags: ["QQQ", "NOPE"], clients: ["QQQ"], missing: ["NOPE"], untagged: [], newSet: [302, 303, 402] });
eq("--tag: the counts are the client's own rows", pick(only.counts, ["rows", "inScope", "archived", "nurture", "untagged", "mains", "clients"]),
  { rows: 73, inScope: 8, archived: 0, nurture: 0, untagged: 0, mains: 8, clients: 1 });
eq("--tag: a client audited alone is audited as in the whole audit", show(only.clients[0]), show(clientOf(report, "QQQ")));
eq("--tag counts the client's archived and Nurture rows", pick(R.audit(ALL, { tags: ["ABC"] }).counts, ["inScope", "archived", "nurture", "mains"]),
  { inScope: 8, archived: 1, nurture: 1, mains: 6 });

// ── F ────────────────────────────────────────────────────────────────────────

section("F. the library's own answers (scripts/lib/esp-bucket.mjs)");
const mismatch = [];
for (const c of report.clients) {
  for (const x of c.installs) {
    if (x.side !== (installRole(x.install)?.side ?? null) || x.readAs !== (x.side ?? "b2b")) mismatch.push(`${x.install}: side`);
    const plan = routingPlan(x.campaigns.map((k) => ({ name: k.name })), x.readAs);
    x.campaigns.forEach((k, i) => {
      const at = `${c.tag} #${k.id}`;
      if (k.today !== legacyBucketFromName(k.name)) mismatch.push(`${at}: today`);
      if (k.named !== suggestBucketFromName(k.name, x.readAs)) mismatch.push(`${at}: named`);
      if (k.role !== campaignRole({ name: k.name }, x.readAs)) mismatch.push(`${at}: role`);
      if (show(k.covers) !== show(plan.entries[i].covers)) mismatch.push(`${at}: covers`);
      if (k.newSet !== isNewOnlyName(k.name, x.side ?? undefined)) mismatch.push(`${at}: new set`);
      if (k.newSet !== R.newSetReadings(k.name, x.side).length > 0) mismatch.push(`${at}: readings`);
    });
    for (const b of x.buckets) {
      const fromCovers = x.campaigns.filter((k) => k.covers.includes(b.bucket)).map((k) => k.id);
      if (show(b.campaigns.map((k) => k.id)) !== show(fromCovers)) mismatch.push(`${x.install} ${b.bucket}: receivers`);
    }
    if (show(x.unreceived) !== show(plan.unreceived)) mismatch.push(`${x.install}: gaps`);
    if (show(x.left.map((l) => l.id)) !== show(x.campaigns.filter((k) => k.covers.length === 0).map((k) => k.id))) mismatch.push(`${x.install}: left`);
    if (show(x.clashes.map((k) => k.buckets)) !== show(plan.clashes.map((k) => k.buckets))) mismatch.push(`${x.install}: clashes`);
  }
  const receiving = c.installs.flatMap((x) => x.campaigns.filter((k) => k.covers.length > 0).map((k) => `${x.install}#${k.id}`));
  const picked = c.autopick.picked.map((p) => `${p.install}#${p.id}`);
  if (show(picked) !== show(c.autopick.blocked === null ? receiving : [])) mismatch.push(`${c.tag}: picked`);
}
eq("every side, role, reading, covers, receivers list, gap, clash, left-out and pick is the library's answer", mismatch, []);
const untaggedRows = UNTAGGED.filter((x) => x.status !== "archived");
eq("the untagged list is isNewOnlyName on each install's side",
  untaggedRows.filter((x) => isNewOnlyName(x.name, installRole(x.inst)?.side)).map((x) => Number(x.cid)), num(report.untaggedNewSetNames));

// ── G ────────────────────────────────────────────────────────────────────────

section("G. the text and the JSON");
const text = R.renderText(report);
eq("the summary", missingLines(text, [
  "campaign rows read 73 (left out besides: 1 duplicate, 6 unreadable rows)",
  "rows of every client 73: 3 archived, 3 Nurture, 3 with no client tag",
  "live main campaigns 64, of 14 clients on 18 client installs",
  "read differently by the new rules 20",
  "names of the new set (step 0) 21 (and 2 with no client tag)",
  "new autopick picks for 11 clients; blocked by a clash: 2; nothing to pick: 1",
  "today's autopick picks for 6 clients; blocked by a clash: 8",
  "lead buckets nobody takes 12, on 3 client installs",
  "campaigns the new rules leave out 4 (they take no lead)",
]), []);
eq("the step-0 list: a header, then one line per name with what it reads as", missingLines(text, [
  "STEP 0: LIVE MAIN CAMPAIGNS WHOSE NAME ALREADY READS AS THE NEW SET (21)",
  "QQQ app.facilityreach.com (B2B) #302 paused reads as Mimecast: QQQ: Mimecast (Cleaning Client)",
  "ZZT1 app.outboundhero.co (B2B) #507 active reads as Other SEGs: ZZT1: Other SEGs (Cleaning Client)",
  "ZZT7 personal.outboundclean.com (B2C) #1101 active reads as Other (Legacy): ZZT7: Others",
  "ZZTB bison-qa.example.test (side unknown) #1501 active reads as Gmail if B2C: ZZTB: Gmail (Cleaning Client)",
  "CAMPAIGNS WITH NO CLIENT TAG WHOSE NAME READS AS THE NEW SET (2)",
  "app.outboundhero.co (B2B) #1701 active reads as Mimecast: Mimecast Test",
  "personal.cleaningoutbound.com (B2C) #1703 draft reads as Gmail: Gmail warm list",
]), []);
eq("... with every name of the list on it", report.newSetNames.filter((n) => !linesOf(text).some((l) => l.endsWith(`: ${n.name}`) && l.startsWith(n.tag))).map((n) => n.id), []);
const textOf = (tag) => R.renderText(R.audit(ALL, { tags: [tag], source: "fixtures", at: AT }));
eq("a client: its verdicts, each install's campaigns and who takes each bucket", missingLines(textOf("QQQ"), [
  "Clients: QQQ",
  "QQQ: 8 live main campaigns on 2 installs",
  "new autopick: picks 8 campaigns on 2 installs",
  "today's autopick: blocked: 3 Google + Custom campaigns on app.facilityreach.com (and 1 more like it), so tick the ones to use",
  "app.facilityreach.com: B2B, group 2",
  "id status today new note name",
  "#302 paused none->default mimecast changed, new set QQQ: Mimecast (Cleaning Client)",
  "#305 active default google_custom QQQ: Google + Custom (Cleaning Client)",
  "who takes each lead bucket under the new rules:",
  "Proofpoint #303 QQQ: Proofpoint (Cleaning Client)",
  "Barracuda #301 QQQ: SEGs (Cleaning Client) [old catch-all]",
  "today's clash: 3 Google + Custom campaigns on app.facilityreach.com (#302, #303, #305)",
  "personal.outboundclean.com: B2C, group 2",
  "Other (Legacy) #401 QQQ: Gmail + Others (Cleaning Client) [old catch-all]",
]), []);
eq("a clash", missingLines(textOf("ZZT4"), [
  "new autopick: blocked: 2 SEG campaigns on app.facilityreach.com, so tick the ones to use",
  "Proofpoint #801 ZZT4: SEGs (Cleaning Client); #802 ZZT4: SEGs (Cleaning Client) v2 [old catch-all] <- CLASH",
  "CLASH: 2 SEG campaigns on app.facilityreach.com (#801 active, #802 paused), over Proofpoint, Mimecast, Barracuda, Cisco, Other SEGs",
]), []);
eq("a shadowed catch-all left out", missingLines(textOf("ZZT3"), [
  "new autopick: picks 3 campaigns on 1 install, leaves out 1",
  "left out: #711 ZZT3: Gmail + Others: every lead it would take has a campaign of its own (Gmail: #712; Other (Legacy): #714)",
]), []);
eq("nothing to pick, and nobody taking a bucket", missingLines(textOf("ZZT8"), [
  "new autopick: blocked: none of ZZT8's campaigns can take a lead (left out: ZZT8: SEGs (Cleaning Client) on personal.outboundclean.com, takes no lead on a B2C install)",
  "today's autopick: picks 1 campaign on 1 install",
  `Gmail ${R.NOBODY}`,
  "left out: #1201 ZZT8: SEGs (Cleaning Client): takes no lead on a B2C install",
]), []);
eq("a gap", missingLines(textOf("ZZT9"), [
  `Proofpoint ${R.NOBODY}`,
  "#1301 active seg other_segs changed, new set ZZT9: Other SEGs (Cleaning Client)",
  "Other SEGs #1301 ZZT9: Other SEGs (Cleaning Client)",
]), []);
eq("names that name no bucket", missingLines(textOf("ZZT6"), [
  "Google + Custom #1001 ZZT6: Other Ask (names no bucket)",
  "#1011 active none->default none->default ZZT6: Spring Other Ask",
  "Gmail #1011 ZZT6: Spring Other Ask (names no bucket) [old catch-all]",
]), []);
eq("an install in no group; San Francisco names", [...missingLines(textOf("ZZTB"), [
  "note: bison-qa.example.test is in no Bison group: side unknown, read as B2B",
  "bison-qa.example.test: side unknown, read as B2B",
]), ...missingLines(textOf("TAG"), [
  "#1601 active outlook outlook TAG: Outlook (San Francisco Client)",
  "Cisco #1603 TAG: SEGs (San Francisco Client) [old catch-all]",
])], []);
eq("--tag: the clients asked for, and the ones not found", missingLines(R.renderText(only), [
  "Clients: QQQ, NOPE", "rows of these clients 8: 0 archived, 0 Nurture", "names of the new set (step 0) 3", "NOT FOUND: no live main campaign of NOPE",
]), []);
eq("--tag: no untagged list", R.renderText(only).includes("NO CLIENT TAG"), false);
const empty = R.renderText(R.audit([], { source: "an empty file" }));
const noIds = R.audit([{ inst: G1B, name: "ZZTD: Outlook (Cleaning Client)", status: "active" }, { inst: G1B, name: "ZZTD: Outlook v2" }]);
eq("an empty list and campaigns without an id or status render too", [
  missingLines(empty, ["STEP 0: LIVE MAIN CAMPAIGNS WHOSE NAME ALREADY READS AS THE NEW SET (0)", "none", "CLIENTS (0)", "Campaigns: an empty file"]),
  noIds.clients[0].autopick.blocked,
  missingLines(R.renderText(noIds), ["#? ? outlook outlook ZZTD: Outlook v2", "CLASH: 2 Outlook campaigns on app.outboundhero.co (#? active, #? ?), over Outlook"]),
], [[], "2 Outlook campaigns on app.outboundhero.co, so tick the ones to use", []]);
eq("no text says undefined, null, NaN or [object …]",
  [text, empty, R.renderText(noIds), R.renderText(only)].filter((t) => /undefined|\bnull\b|NaN|\[object/.test(t)).length, 0);
eq("the JSON is plain data: it parses back to the same report", show(JSON.parse(JSON.stringify(report))), show(report));
eq("... with these keys", Object.keys(report), ["source", "at", "tags", "counts", "newSetNames", "untaggedNewSetNames", "missingTags", "clients"]);
eq("... and the source, the time and no tags", [report.source, report.at, report.tags], ["fixtures", AT, null]);

// ── H ────────────────────────────────────────────────────────────────────────

section("H. the command line, the file, and the live read through a made-up Bison");
eq("no options: Bison, every client, text", R.parseArgs([]), { fromFile: null, tags: null, json: false, help: false, planned: null });
eq("--from-file=<path> and --json", R.parseArgs(["--from-file=/data/x y.json", "--json"]), { fromFile: "/data/x y.json", tags: null, json: true, help: false, planned: null });
eq("--from-file <path>, the value as the next argument", R.parseArgs(["--from-file", "c.json"]).fromFile, "c.json");
eq("--tag: upper-cased, trimmed, once each; several --tag add up", R.parseArgs(["--tag=abc, qqq", "--tag", "zzt1,ABC"]).tags, ["ABC", "QQQ", "ZZT1"]);
eq("-h and --help", [R.parseArgs(["-h"]).help, R.parseArgs(["--help"]).help], [true, true]);
eq("--planned=<plan.csv> and --planned <plan.csv>, with --from-file or without it (the live read)",
  [R.parseArgs(["--planned=/data/plan 1.csv", "--from-file=c.json"]), R.parseArgs(["--planned", "plan.csv", "--json"])],
  [{ fromFile: "c.json", tags: null, json: false, help: false, planned: "/data/plan 1.csv" }, { fromFile: null, tags: null, json: true, help: false, planned: "plan.csv" }]);
const argError = (argv) => R.parseArgs(argv).error ?? null;
eq("refused: a missing value, an empty tag list, a value for --json, --from-file or --planned twice, unknown options and stray words",
  [argError(["--from-file"]), argError(["--from-file", "--json"]), argError(["--tag="]), argError(["--tag=,"]), argError(["--json=1"]),
    argError(["--from-file=a", "--from-file=b"]), argError(["--planned"]), argError(["--planned", "--json"]), argError(["--planned=a", "--planned=b"]),
    argError(["--bogus"]), argError(["stray"])],
  ["--from-file needs a value", "--from-file needs a value", "--tag needs a value", "--tag needs a client tag", "--json takes no value",
    "--from-file given twice", "--planned needs a value", "--planned needs a value", "--planned given twice", "unknown option --bogus", "unknown argument stray"]);
eq("a file: its campaigns, and when they were read", R.campaignsFromFile(JSON.stringify({ at: ` ${AT} `, campaigns: [r(G1B, 1, "ABC: Outlook")] })),
  { campaigns: [r(G1B, 1, "ABC: Outlook")], at: AT });
eq("... \"at\" is optional", R.campaignsFromFile('{"campaigns": []}'), { campaigns: [], at: null });
const fileError = (t) => {
  try {
    R.campaignsFromFile(t);
    return null;
  } catch (e) {
    return e.message;
  }
};
const SHAPE = 'expected a JSON object {"campaigns": [{"inst", "cid", "name", "status"}, …]}';
eq("refused: not JSON (its text is never quoted), a bare list, no campaigns list, null",
  [fileError("not json: key-from-a-stray-file"), fileError("[]"), fileError('{"campaigns": {}}'), fileError("null")], ["not valid JSON", SHAPE, SHAPE, SHAPE]);
eq("redact: every key in a text becomes <key>; empty keys are passed over", R.redact("a k-1 b k-1 c k-2", ["k-1", "", null, "k-2"]), "a <key> b <key> c <key>");
eq("the group installs, in the order they are read", R.GROUP_INSTALLS, [G1B, G1C, G2B, G2C]);

// A made-up Bison: the fixtures as Bison rows, G1B's on three pages.
const KEYS = { [G1B]: "key-g1b-test", "https://PERSONAL.CLEANINGOUTBOUND.COM/": " key-g1c-test ", [G2B]: "key-g2b-test", [G2C]: "key-g2c-test", [UNK]: "key-unk-test" };
const KEY_OF = { [G1B]: "key-g1b-test", [G1C]: "key-g1c-test", [G2B]: "key-g2b-test", [G2C]: "key-g2c-test", [UNK]: "key-unk-test" };
const rowsOn = new Map();
for (const x of FIXTURES) {
  if (!rowsOn.has(x.inst)) rowsOn.set(x.inst, []);
  rowsOn.get(x.inst).push({ id: Number(x.cid), name: x.name, status: x.status, total_leads: 0, created_at: "2026-11-02T10:00:00Z" });
}
const PAGES = new Map([...rowsOn].map(([i, list]) => [i, i === G1B ? [list.slice(0, 10), list.slice(10, 20), list.slice(20)] : [list]]));
function fakeBison({ status = new Map(), throws = new Map() } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const u = new URL(String(url));
    const page = Number(u.searchParams.get("page"));
    calls.push({ install: u.hostname, path: u.pathname, page, auth: init?.headers?.Authorization ?? null });
    if (throws.has(u.hostname)) throw new Error(throws.get(u.hostname));
    if (status.has(u.hostname)) {
      return { ok: false, status: status.get(u.hostname), headers: { get: () => null }, json: async () => ({ message: "Unauthenticated." }) };
    }
    const pages = PAGES.get(u.hostname) ?? [[]];
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: pages[page - 1] ?? [], meta: { last_page: pages.length } }) };
  };
  return { fetchFn, calls };
}
const quick = { sleep: async () => {}, gapMs: 0 };
const readError = async (p) => {
  try {
    await R.readLiveCampaigns(p);
    return null;
  } catch (e) {
    return e.message;
  }
};

const bison = fakeBison();
const logs = [];
let live = [];
let liveError = null;
try {
  live = await R.readLiveCampaigns({ keys: KEYS, fetchFn: bison.fetchFn, ...quick, log: (m) => logs.push(m) });
} catch (e) {
  liveError = e instanceof Error ? e.message : String(e);
}
eq("the live read succeeds with a key for every install", liveError, null);
eq("the live read: the four group installs in group order, then the other keyed install, every page of each",
  bison.calls.map((c) => `${c.install} p${c.page}`), [`${G1B} p1`, `${G1B} p2`, `${G1B} p3`, `${G1C} p1`, `${G2B} p1`, `${G2C} p1`, `${UNK} p1`]);
eq("... each a GET of /api/campaigns with its own install's key (the keys' domains read bare and lower case, the keys trimmed)",
  bison.calls.filter((c) => c.path !== "/api/campaigns" || c.auth !== `Bearer ${KEY_OF[c.install]}`), []);
eq("... every row, each with its install", [live.length, live.every((x) => x.instance_url === normalisedInst(x))], [FIXTURES.length, true]);
function normalisedInst(x) {
  return FIXTURES.find((f) => Number(f.cid) === x.id)?.inst;
}
eq("... audited exactly as the same campaigns from a file", show(R.audit(live)), show(R.audit(FIXTURES)));
eq("... and its log names the installs, never a key", logs, [G1B, G1C, G2B, G2C, UNK].map((i) => `reading the campaigns of ${i}`));
const noKey = fakeBison();
eq("a group install without a key stops the read before any request",
  [await readError({ keys: { ...KEY_OF, [G2C]: "  " }, fetchFn: noKey.fetchFn, ...quick }), noKey.calls.length],
  [`EMAILBISON_KEYS has no key for ${G2C}: the audit would miss its campaigns`, 0]);
const denied = fakeBison({ status: new Map([[G1C, 401]]) });
eq("an install that refuses its key stops the read (never a partial audit); the error names the install and the status only",
  [await readError({ keys: KEYS, fetchFn: denied.fetchFn, ...quick }), [...new Set(denied.calls.map((c) => c.install))]],
  [`${G1C}: campaigns page 1: HTTP 401`, [G1B, G1C]]);
const leaky = fakeBison({ throws: new Map([[G2B, `connect ECONNRESET (Authorization: Bearer ${KEY_OF[G2B]}; then ${KEY_OF[G1B]})`]]) });
eq("an error that quotes a key shows <key> instead",
  await readError({ keys: KEYS, fetchFn: leaky.fetchFn, ...quick }), `${G2B}: campaigns page 1: connect ECONNRESET (Authorization: Bearer <key>; then <key>)`);

const SCRIPT = fileURLToPath(new URL("./report-esp-routing.mjs", import.meta.url));
const SRC = fs.readFileSync(SCRIPT, "utf8");
eq("the script's own imports: no dotenv and no database driver (the key reader is loaded only for a live read; csv-parse reads a plan)",
  [...SRC.matchAll(/^import\s[\s\S]*?from\s+"([^"]+)";/gm)].map((m) => m[1]),
  ["node:fs", "node:url", "csv-parse/sync", "./lib/bison-groups.mjs", "./lib/campaign-cap-trim.mjs", "./lib/campaign-refill.mjs", "./lib/esp-bucket.mjs",
    "./lib/push-attach.mjs"]);
eq("it writes no file, runs no SQL and makes no request of its own (listInstallCampaigns is its only reader)",
  /\b(writeFileSync|writeFile|appendFile|mkdirSync|rmSync|unlinkSync|createWriteStream)\b|\bfetch\(|\b(INSERT|UPDATE|DELETE)\b/.test(SRC), false);

// ── I ────────────────────────────────────────────────────────────────────────

section("I. the planned changes (--planned): the plan's CSV, its checks, its steps, what each step opens");
// The starting list: two made-up clients the plans change (PLB on group 1, PLC on group 2),
// ZZTA (two Outlook campaigns already) and ABC, which no plan names.
const PLB = [
  r(G1B, 2001, "PLB: SEGs (Cleaning Client)"), r(G1B, 2002, "PLB: Outlook (Cleaning Client)"), r(G1B, 2003, "PLB: Google + Custom (Cleaning Client)"),
  r(G1C, 2101, "PLB: Google + Custom (Cleaning Client)"), r(G1C, 2102, "PLB: Outlook (Cleaning Client)"), r(G1C, 2103, "PLB: SEGs (Cleaning Client)", "paused"),
];
const PLC = [
  r(G2B, 2201, "PLC: SEGs"), r(G2B, 2202, "PLC: Outlook"), r(G2B, 2203, "PLC: Google + Custom"), r(G2B, 2204, "PLC: Proofpoint", "archived"),
  r(G2C, 2301, "PLC: Gmail + Others"), r(G2C, 2302, "PLC: Outlook"),
];
const PLAN_START = [...PLB, ...PLC, ...ZZTA, ...ABC];
const HEADER = "install,client,action,campaign id,status now,leads now,current name,new name";
const csv = (header, lines) => `${[header, ...lines].join("\n")}\n`;
const planOf = (text, opts = {}) => R.planReport(PLAN_START, R.parsePlan(text), { source: "fixtures", at: AT, file: "plan.csv", ...opts });
const gapsOf = (step) => step.newUnreceived.map((g) => [g.tag, g.install, g.buckets]);
const clashesOfStep = (step) => step.newClashes.map((k) => [k.tag, k.install, k.role, k.buckets, k.campaigns.map((c) => c.id)]);
/** Who takes each lead bucket on a client install a step touched: [bucket, own or catch-all, ids]. */
const takersAfter = (step, tag, install) => step.touched.find((o) => o.tag === tag && o.install === install)?.buckets
  ?.map((b) => [b.bucket, b.via, b.campaigns.map((c) => c.id)]) ?? null;

// The plan's CSV.
eq("the short install names, and a domain or URL", ["outboundhero", " CleaningOutbound ", "facilityreach", "outboundclean", "https://App.FacilityReach.com/", "bison-qa.example.test"]
  .map(R.planInstall), [G1B, G1C, G2B, G2C, G2B, UNK]);
eq("the short names are the group installs'", Object.values(R.INSTALL_SHORT_NAMES).sort(), [...R.GROUP_INSTALLS].sort());
const read = R.parsePlan(`﻿Install,CLIENT,Action,Campaign_ID,Status Now,Leads Now,Current  Name,New_Name,Notes\n\n`
  + `outboundclean, plc ,Rename,#2301,Active,"1,200",PLC:  Gmail + Others,PLC: Gmail,anything\n`
  + `,,,,,,,,\n`
  + `facilityreach,PLC,Create as draft,,,,,"PLC: Proofpoint, the new one",\n`);
eq("a row: the header in any case, with \"_\" for a space and a BOM before it; cells with runs of spaces made one; \"#\" dropped; blank lines passed over",
  read, {
    rows: [
      { line: 3, install: G2C, installText: "outboundclean", client: "PLC", action: "rename", id: "2301", status: "active", currentName: "PLC: Gmail + Others",
        newName: "PLC: Gmail", batch: "", step: "" },
      { line: 5, install: G2B, installText: "facilityreach", client: "PLC", action: "create", id: "", status: "", currentName: "",
        newName: "PLC: Proofpoint, the new one", batch: "", step: "" },
    ],
    steps: { batch: false, step: false },
    problems: [],
  });
const planError = (text) => {
  try {
    R.parsePlan(text);
    return null;
  } catch (e) {
    return e.message;
  }
};
eq("refused: no header, a needed column missing, a column named twice, text that is not CSV (never quoted)",
  [planError(""), planError("install,client,action,campaign id,status now,current name\n"), planError(`${HEADER},client\n`), planError(`${HEADER}\n"x,1\n`)],
  ["no header row: the plan is empty",
    `the header has no "new name" column (expected ${R.PLAN_COLUMNS.join(",")})`,
    'the header names "client" twice',
    "not a readable CSV (CSV_QUOTE_NOT_CLOSED at line 2)"]);
eq("\"leads now\" may be left out: the audit never reads it",
  R.parsePlan("install,client,action,campaign id,status now,current name,new name\noutboundhero,PLB,create,,,,PLB: Cisco\n").rows.map((x) => x.newName), ["PLB: Cisco"]);
eq("rows that cannot be read: no install, no client, no action or an unknown one, no batch or step where the plan has the column",
  R.parsePlan(csv(`${HEADER},batch,step`, [
    ",PLB,create,,,,,PLB: Cisco,1,1", "outboundhero,,create,,,,,PLB: Cisco,1,1", "outboundhero,PLB,,,,,,PLB: Cisco,1,1",
    "outboundhero,PLB,archive,2001,active,,PLB: SEGs,PLB: Other SEGs,1,1", "outboundhero,PLB,create,,,,,PLB: Cisco,,1", "outboundhero,PLB,create,,,,,PLB: Cisco,1,",
    "outboundhero,PLB,constructor,,,,,PLB: Cisco,1,1",
  ])).problems,
  ["line 2: no install", "line 3: no client", "line 4: no action", "line 5: the action \"archive\" is none of rename, create as draft, create", "line 6: no batch",
    "line 7: no step", "line 8: the action \"constructor\" is none of rename, create as draft, create"]);

// The steps.
const G = R.parsePlan(csv(`${HEADER},batch,step`, [
  "outboundhero,PLB,create,,,,,PLB: Proofpoint,2,1", "outboundhero,PLB,create,,,,,PLB: Mimecast,1,2", "outboundhero,PLB,create,,,,,PLB: Barracuda,1,1",
  "outboundhero,PLB,create,,,,,PLB: Cisco,10,1", "outboundhero,PLB,create,,,,,PLB: Gmail,1,1",
]));
const stepsOf = (plan) => R.planSteps(plan.rows, plan.steps).map((s) => [s.n, s.label, s.rows.map((x) => x.line)]);
eq("batch and step: ascending by batch, then step, numbers by value (10 after 2); inside a step, file order",
  stepsOf(G), [[1, "batch 1, step 1", [4, 6]], [2, "batch 1, step 2", [3]], [3, "batch 2, step 1", [2]], [4, "batch 10, step 1", [5]]]);
eq("a step column alone: numbers by value first, then other text in natural order", stepsOf(R.parsePlan(csv(`${HEADER},step`, [
  "outboundhero,PLB,create,,,,,PLB: A,b", "outboundhero,PLB,create,,,,,PLB: B,10", "outboundhero,PLB,create,,,,,PLB: C,a", "outboundhero,PLB,create,,,,,PLB: D,2",
]))), [[1, "step 2", [5]], [2, "step 10", [3]], [3, "step a", [4]], [4, "step b", [2]]]);
eq("a batch column alone", stepsOf(R.parsePlan(csv(`${HEADER},batch`, [
  "outboundhero,PLB,create,,,,,PLB: A,3", "outboundhero,PLB,create,,,,,PLB: B,1", "outboundhero,PLB,create,,,,,PLB: C,3",
]))), [[1, "batch 1", [3]], [2, "batch 3", [2, 4]]]);
eq("neither: one step per client and install, in the order the file first names them", stepsOf(R.parsePlan(csv(HEADER, [
  "outboundhero,PLB,create,,,,,PLB: A", "cleaningoutbound,PLB,create,,,,,PLB: B", "facilityreach,PLC,create,,,,,PLC: C", "app.outboundhero.co,PLB,create,,,,,PLB: D",
]))), [[1, `PLB on ${G1B}`, [2, 5]], [2, `PLB on ${G1C}`, [3]], [3, `PLC on ${G2B}`, [4]]]);
const before = PLB.map((c) => ({ ...c }));
const done = R.applyPlanRows(PLB, R.parsePlan(csv(HEADER, [
  "outboundhero,PLB,rename,2001,active,,PLB: SEGs (Cleaning Client),PLB: Other SEGs (Cleaning Client)", "outboundhero,PLB,create,,,,,PLB: Cisco (Cleaning Client)",
])).rows, 7);
eq("applying rows: a rename changes the name, a create adds a draft with the next made-up id; the list given is not changed",
  [done.list.filter((c) => ["2001", "new-0008"].includes(c.cid)), done.made, show(PLB) === show(before)],
  [[{ inst: G1B, cid: "2001", name: "PLB: Other SEGs (Cleaning Client)", status: "active" }, { inst: G1B, cid: "new-0008", name: "PLB: Cisco (Cleaning Client)", status: "draft" }],
    8, true]);

// Reply Router's order (the approved direction): on B2B the four gateway drafts first, then
// "SEGs" becomes "Other SEGs"; on B2C "SEGs" becomes "Other (Legacy)" first, then "Google +
// Custom" becomes "Gmail". The file lists step 2 first: the steps apply by their number.
const RIGHT = csv(`${HEADER},step`, [
  "outboundhero,PLB,rename,2001,active,1200,PLB: SEGs (Cleaning Client),PLB: Other SEGs (Cleaning Client),2",
  "cleaningoutbound,PLB,rename,2101,active,900,PLB: Google + Custom (Cleaning Client),PLB: Gmail (Cleaning Client),2",
  "outboundhero,PLB,create as draft,,,,,PLB: Proofpoint (Cleaning Client),1",
  "outboundhero,PLB,create as draft,,,,,PLB: Mimecast (Cleaning Client),1",
  "outboundhero,PLB,create as draft,,,,,PLB: Barracuda (Cleaning Client),1",
  "outboundhero,PLB,create as draft,,,,,PLB: Cisco (Cleaning Client),1",
  "cleaningoutbound,PLB,rename,2103,paused,0,PLB: SEGs (Cleaning Client),PLB: Other (Legacy) (Cleaning Client),1",
  "outboundclean,PLC,create as draft,,,,,PLC: Other (Legacy),1",
  "outboundclean,PLC,rename,2301,active,50,PLC: Gmail + Others,PLC: Gmail,2",
]);
const right = planOf(RIGHT);
eq("Reply Router's order: the plan matches the list; 9 rows (4 renames, 5 creates) in 2 steps", [right.ok, right.problems, pick(right.plan, ["rows", "renames", "creates", "steps", "groupedBy"])],
  [true, [], { rows: 9, renames: 4, creates: 5, steps: 2, groupedBy: ["step"] }]);
eq("... no step opens a gap or a clash", right.steps.map((s) => [s.label, gapsOf(s), clashesOfStep(s)]), [["step 1", [], []], ["step 2", [], []]]);
eq("... B2B after step 1: SEGs beside the four gateway drafts takes only Other SEGs", takersAfter(right.steps[0], "PLB", G1B), [
  ["google_custom", "own", ["2003"]], ["outlook", "own", ["2002"]], ["proofpoint", "own", ["new-0001"]], ["mimecast", "own", ["new-0002"]],
  ["barracuda", "own", ["new-0003"]], ["cisco", "own", ["new-0004"]], ["other_segs", "catch-all", ["2001"]]]);
eq("... B2C after step 1: Google + Custom + Outlook + Other (Legacy); the old catch-all keeps only Gmail", takersAfter(right.steps[0], "PLB", G1C),
  [["gmail", "catch-all", ["2101"]], ["outlook", "own", ["2102"]], ["other", "own", ["2103"]]]);
eq("... after step 2: Other SEGs + the four on B2B, Gmail + Outlook + Other (Legacy) on B2C, each its own", [takersAfter(right.steps[1], "PLB", G1B), takersAfter(right.steps[1], "PLB", G1C)], [
  [["google_custom", "own", ["2003"]], ["outlook", "own", ["2002"]], ["proofpoint", "own", ["new-0001"]], ["mimecast", "own", ["new-0002"]],
    ["barracuda", "own", ["new-0003"]], ["cisco", "own", ["new-0004"]], ["other_segs", "own", ["2001"]]],
  [["gmail", "own", ["2101"]], ["outlook", "own", ["2102"]], ["other", "own", ["2103"]]]]);
eq("... each step lists the client installs it touched, and its rows with their made-up ids",
  right.steps.map((s) => [s.touched.map((o) => `${o.tag}|${o.install}`), s.rows.map((x) => `${x.action} #${x.id}`)]),
  [[[`PLB|${G1B}`, `PLB|${G1C}`, `PLC|${G2C}`], ["create #new-0001", "create #new-0002", "create #new-0003", "create #new-0004", "rename #2103", "create #new-0005"]],
    [[`PLB|${G1B}`, `PLB|${G1C}`, `PLC|${G2C}`], ["rename #2001", "rename #2101", "rename #2301"]]]);
eq("... the verdicts: PLB picks 5 at the start (its B2C SEGs takes nothing) and 10 at the end; PLC 5, then 6",
  [right.start.map((v) => [v.tag, v.blocked, v.picked, v.left]), right.end.map((v) => [v.tag, v.blocked, v.picked, v.installs, v.left])],
  [[["PLB", null, 5, 1], ["PLC", null, 5, 0]], [["PLB", null, 10, 2, 0], ["PLC", null, 6, 2, 0]]]);
eq("... the totals", right.totals, { steps: 2, clients: 2, stepsWithNewGaps: 0, stepsWithNewClashes: 0, mostNewGaps: 0, newGapsAtEnd: 0, newClashesAtEnd: 0,
  pickAtEnd: 2, blockedAtEnd: 0, mostPickedAtEnd: 10 });

// The same changes in the wrong order: renames before the creates open gaps that the next step closes.
const WRONG = csv(`${HEADER},step`, [
  "outboundhero,PLB,rename,2001,active,1200,PLB: SEGs (Cleaning Client),PLB: Other SEGs (Cleaning Client),1",
  "cleaningoutbound,PLB,rename,2101,Active,900,PLB: Google + Custom (Cleaning Client),PLB: Gmail (Cleaning Client),1",
  "outboundclean,PLC,rename,#2301,active,50,PLC: Gmail + Others,PLC: Gmail,1",
  "outboundhero,PLB,create as draft,,,,,PLB: Proofpoint (Cleaning Client),2",
  "outboundhero,PLB,Create as draft,,,,,PLB: Mimecast (Cleaning Client),2",
  "outboundhero,PLB,create,,,,,PLB: Barracuda (Cleaning Client),2",
  "app.outboundhero.co,PLB,create as draft,,,,,PLB: Cisco (Cleaning Client),2",
  "cleaningoutbound,PLB,rename,2103,paused,0,PLB: SEGs (Cleaning Client),PLB: Other (Legacy) (Cleaning Client),2",
  "https://personal.outboundclean.com/,plc,create as draft,,,,,PLC: Other (Legacy),2",
]);
const wrong = planOf(WRONG);
eq("the wrong order: renaming SEGs to Other SEGs before the gateway campaigns exist opens a gateway gap on B2B; renaming the B2C "
  + "catch-all before Other (Legacy) exists opens an \"other\" gap on B2C (a rename and a create alike); step 2 closes them",
  [wrong.ok, wrong.steps.map((s) => [s.label, gapsOf(s), clashesOfStep(s)])],
  [true, [["step 1", [["PLB", G1B, ["proofpoint", "mimecast", "barracuda", "cisco"]], ["PLB", G1C, ["other"]], ["PLC", G2C, ["other"]]], []], ["step 2", [], []]]]);
eq("... the gap's labels are the campaign words", wrong.steps[0].newUnreceived.map((g) => g.labels),
  [["Proofpoint", "Mimecast", "Barracuda", "Cisco"], ["Other (Legacy)"], ["Other (Legacy)"]]);
eq("... the totals: one step opens gaps (6 lead buckets at once), none is left at the end", pick(wrong.totals, ["stepsWithNewGaps", "mostNewGaps", "newGapsAtEnd", "stepsWithNewClashes"]),
  { stepsWithNewGaps: 1, mostNewGaps: 6, newGapsAtEnd: 0, stepsWithNewClashes: 0 });
eq("... and both orders end in the same place", show(wrong.end), show(right.end));

// A step that opens a clash; a clash the start already had is not new; a gap that stays open.
const CLASHY = csv(HEADER, [
  "outboundhero,PLB,create as draft,,,,,PLB: Outlook (Cleaning Client) v2",
  "facilityreach,ZZTA,rename,1404,stopped,0,ZZTA: SEGs (Cleaning Client),ZZTA: Other SEGs (Cleaning Client)",
]);
const clashy = planOf(CLASHY);
eq("a second Outlook campaign is a new clash; ZZTA's two Outlook campaigns clashed at the start (not new), and its renamed SEGs opens a gap that stays",
  [clashy.ok, clashy.steps.map((s) => [s.label, gapsOf(s), clashesOfStep(s)])],
  [true, [[`PLB on ${G1B}`, [], [["PLB", G1B, "outlook", ["outlook"], ["2002", "new-0001"]]]],
    [`ZZTA on ${G2B}`, [["ZZTA", G2B, ["proofpoint", "mimecast", "barracuda", "cisco"]]], [["PLB", G1B, "outlook", ["outlook"], ["2002", "new-0001"]]]]]]);
eq("... the clash's message keeps the audit's form", clashy.steps[0].newClashes.map((k) => k.message), [`2 Outlook campaigns on ${G1B}`]);
eq("... the totals: open at the end, and PLB blocked by its clash", pick(clashy.totals, ["stepsWithNewGaps", "stepsWithNewClashes", "newGapsAtEnd", "newClashesAtEnd", "blockedAtEnd"]),
  { stepsWithNewGaps: 1, stepsWithNewClashes: 2, newGapsAtEnd: 4, newClashesAtEnd: 1, blockedAtEnd: 2 });

// A client install with no campaign at the start: creating its campaigns opens no gap.
const fresh = planOf(csv(HEADER, ["outboundclean,PLB,create as draft,,,,,PLB: Gmail (Cleaning Client)"]));
eq("a client install with no campaign at the start counts every bucket as taken by nobody, so a partial set there opens no gap",
  [fresh.ok, fresh.steps.map((s) => gapsOf(s)), takersAfter(fresh.steps[0], "PLB", G2C)],
  [true, [[]], [["gmail", "own", ["new-0001"]], ["outlook", null, []], ["other", null, []]]]);

// --tag: only those clients' rows apply.
const onlyPlc = planOf(WRONG, { tags: ["plc"] });
eq("--tag: only PLC's rows apply (the others are counted), and only PLC is audited",
  [onlyPlc.plan.rows, onlyPlc.plan.otherClients, onlyPlc.steps.map((s) => gapsOf(s)), onlyPlc.end.map((v) => v.tag)],
  [2, 7, [[["PLC", G2C, ["other"]]], []], ["PLC"]]);

// The checks: a plan that does not match the list is never simulated.
const BAD = csv(HEADER, [
  "outboundhero,PLB,rename,2001,active,1,PLB: SEG (Cleaning Client),PLB: Other SEGs (Cleaning Client)",
  "outboundhero,PLB,rename,2999,active,1,PLB: Outlook (Cleaning Client),PLB: Outlook v2",
  "outboundhero,PLB,create as draft,,,,,PLB: outlook  (cleaning client)",
  "outboundhero,PLB,rename,2002,paused,1,PLB: Outlook (Cleaning Client),PLB: Outlook (Cleaning Client) v2",
  "cleaningoutbound,PLB,archive,2101,active,1,PLB: Google + Custom (Cleaning Client),PLB: Gmail (Cleaning Client)",
  "outbondhero,PLB,create,,,,,PLB: Gmail",
  "cleaningoutbound,PLB,create as draft,,,,,ABC: Gmail (Cleaning Client)",
  "facilityreach,PLC,create,,,,,PLC: Proofpoint",
  "outboundhero,PLB,rename,2003,active,1,PLB: Google + Custom (Cleaning Client),PLB: Other SEGs (Cleaning Client)",
  "outboundhero,PLB,rename,2003,active,1,PLB: Google + Custom (Cleaning Client),PLB: Google + Custom v2",
  "outboundhero,ABC,rename,101,active,1,abc:  segs (cleaning client),ABC: Other SEGs (Cleaning Client)",
  "facilityreach,PLC,create,,,,,PLC: Proofpoint",
  "outboundhero,PLB,rename,2002,active,1,PLB: Outlook (Cleaning Client),QQQ: Outlook",
  "facilityreach,PLC,rename,101,active,1,ABC: SEGs (Cleaning Client),PLC: SEGs",
  "outboundhero,PLB,rename,,active,1,PLB: Outlook (Cleaning Client),PLB: Outlook v3",
  "outboundhero,PLB,rename,2003,,1,PLB: Google + Custom (Cleaning Client),",
  ",,,,,,,",
]);
const bad = planOf(BAD);
eq("a plan that does not match: every problem with its line, in line order (a current name, an id, a taken name, a status, an action, an install, a client tag, "
  + "a campaign renamed twice, a name created twice, two campaigns ending with one name), and nothing simulated",
  [bad.ok, bad.problems, bad.steps, bad.totals], [false, [
    "line 2: #2001 is named \"PLB: SEGs (Cleaning Client)\", not \"PLB: SEG (Cleaning Client)\"",
    `line 2: after the plan "PLB: Other SEGs (Cleaning Client)" would also be the name of #2003 (renamed on line 10) on ${G1B}`,
    `line 3: there is no campaign #2999 on ${G1B}`,
    `line 4: ${G1B} has a campaign named "PLB: Outlook (Cleaning Client)" already (#2002, active)`,
    "line 5: #2002 is active, not paused",
    "line 6: the action \"archive\" is none of rename, create as draft, create",
    "line 7: the install \"outbondhero\" is in no Bison group and has no campaign in the list",
    "line 8: the new name \"ABC: Gmail (Cleaning Client)\" is ABC's, not PLB's",
    `line 11: #2003 on ${G1B} is renamed on line 10 already`,
    "line 13: \"PLC: Proofpoint\" is created on line 9 already",
    "line 14: the new name \"QQQ: Outlook\" is QQQ's, not PLB's",
    `line 14: #2002 on ${G1B} is renamed on line 5 already`,
    `line 15: there is no campaign #101 on ${G2B}`,
    "line 16: no campaign id to rename",
    "line 17: no new name",
    "line 17: #2003 on app.outboundhero.co is renamed on line 10 already",
    "line 17: no status now for #2003",
  ], [], null]);
eq("... names compare with runs of spaces made one and case ignored (line 12 matched #101), and an archived campaign's name may be created again (line 9)",
  bad.problems.filter((p) => /^line (9|12):/.test(p)), []);
eq("a rename of another client's campaign is refused", planOf(csv(HEADER, ["outboundhero,PLB,rename,101,active,1,ABC: SEGs (Cleaning Client),PLB: SEGs"])).problems,
  ["line 2: #101 is ABC's, not PLB's"]);

// The text and the JSON.
const wrongText = R.renderPlanText(wrong);
eq("the text of a plan: the plan, the summary, each step's rows, takers, gaps and clashes, the verdicts", missingLines(wrongText, [
  "ESP routing name audit, TASK-5B Step 2: Reply Router's planned changes (read-only)",
  `Campaigns: fixtures, read ${AT}`,
  "Plan: plan.csv: 9 rows (4 renames, 5 creates) in 2 steps, grouped by step",
  "Clients: every client of the plan",
  "steps 2, for 2 clients",
  "steps that open a gap 1 (at most 6 lead buckets nobody takes at once)",
  "steps that open a clash 0",
  "still open at the end 0 lead buckets nobody takes, 0 clashes",
  "new autopick at the end picks for 2 clients (at most 10 campaigns); blocked: 0",
  "STEP 1 OF 2: step 1 (3 rows)",
  `rename PLB on ${G1B} #2001 (active): PLB: SEGs (Cleaning Client) -> PLB: Other SEGs (Cleaning Client)`,
  `PLB on ${G1B} (B2B) after this step:`,
  `Proofpoint ${R.NOBODY}`,
  "Other SEGs #2001 PLB: Other SEGs (Cleaning Client)",
  `NEW GAP: PLB on ${G1B}: nobody takes Proofpoint, Mimecast, Barracuda, Cisco`,
  `NEW GAP: PLB on ${G1C}: nobody takes Other (Legacy)`,
  `NEW GAP: PLC on ${G2C}: nobody takes Other (Legacy)`,
  "STEP 2 OF 2: step 2 (6 rows)",
  `create PLB on ${G1B} #new-0001 (draft): PLB: Proofpoint (Cleaning Client)`,
  "no new gap and no new clash",
  "PLB",
  "at the start: picks 5 campaigns on 2 installs, leaves out 1",
  "at the end: picks 10 campaigns on 2 installs",
]), []);
eq("... a clash, a left-out campaign and --tag", [...missingLines(R.renderPlanText(clashy), [
  `NEW CLASH: PLB: 2 Outlook campaigns on ${G1B} (#2002, #new-0001), over Outlook`,
  `Outlook #2002 PLB: Outlook (Cleaning Client); #new-0001 PLB: Outlook (Cleaning Client) v2 <- CLASH`,
  `at the end: blocked: 2 Outlook campaigns on ${G1B}, so tick the ones to use`,
]), ...missingLines(wrongText, ["left out: #2103 PLB: SEGs (Cleaning Client): takes no lead on a B2C install"]),
...missingLines(R.renderPlanText(planOf(RIGHT, { tags: ["PLB"] })), ["Clients: PLB (2 rows of other clients left out)"])], []);
eq("... a plan that does not match: its problems and nothing else", [missingLines(R.renderPlanText(bad), [
  "Plan: plan.csv: 15 rows (10 renames, 5 creates)",
  "THE PLAN DOES NOT MATCH THE CAMPAIGN LIST (17 problems), SO NOTHING WAS SIMULATED",
  "line 5: #2002 is active, not paused",
]), R.renderPlanText(bad).includes("STEP")], [[], false]);
eq("no plan text says undefined, null, NaN or [object …]",
  [wrongText, R.renderPlanText(right), R.renderPlanText(clashy), R.renderPlanText(bad), R.renderPlanText(fresh), R.renderPlanText(onlyPlc)]
    .filter((x) => /undefined|\bnull\b|NaN|\[object/.test(x)).length, 0);
eq("the plan's JSON is plain data: it parses back to the same report", show(JSON.parse(JSON.stringify(wrong))), show(wrong));
eq("... with these keys", Object.keys(wrong), ["source", "at", "tags", "plan", "ok", "problems", "start", "end", "steps", "totals"]);

// ── J ────────────────────────────────────────────────────────────────────────

section("J. the script end to end on synthetic files (every fetch refused)");
// Each run: a fresh environment with no key in it, a temporary folder as its
// working folder and home, and a fetch that refuses and says so.
const BLOCK = `data:text/javascript,${encodeURIComponent(
  'globalThis.fetch = async () => { process.stderr.write("BLOCKED-FETCH\\n"); throw new Error("no network in this test"); };')}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "report-esp-routing-test-"));
try {
  const file = path.join(tmp, "campaigns.json");
  fs.writeFileSync(file, JSON.stringify({ at: AT, campaigns: ALL }));
  const runs = [];
  const run = (args, env = {}) => {
    const p = spawnSync(process.execPath, ["--import", BLOCK, SCRIPT, ...args],
      { cwd: tmp, env: { PATH: process.env.PATH ?? "", HOME: tmp, ...env }, encoding: "utf8", timeout: 60_000 });
    const out = { status: p.status, out: p.stdout ?? "", err: p.stderr ?? "" };
    runs.push(out);
    return out;
  };
  const want = R.audit(ALL, { source: `file ${file}`, at: AT });

  const plain = run([`--from-file=${file}`]);
  eq("--from-file: exit 0, nothing on stderr, and the text is the report's", [plain.status, plain.err, plain.out === R.renderText(want)], [0, "", true]);
  const json = run(["--from-file", file, "--json"]);
  let parsed = null;
  try {
    parsed = JSON.parse(json.out);
  } catch {
    parsed = null;
  }
  eq("--json: exit 0, and the JSON is the report's", [json.status, show(parsed) === show(JSON.parse(JSON.stringify(want)))], [0, true]);
  const tagged = run([`--from-file=${file}`, "--tag=qqq,nope"]);
  eq("--tag: only QQQ, and NOPE not found", [tagged.status, missingLines(tagged.out, ["Clients: QQQ, NOPE", "NOT FOUND: no live main campaign of NOPE"]), tagged.out.includes("ZZT1")],
    [0, [], false]);
  // --planned on a synthetic campaign file: Reply Router's order, the wrong order, a plan that does not match.
  const startFile = path.join(tmp, "plan-start.json");
  fs.writeFileSync(startFile, JSON.stringify({ at: AT, campaigns: PLAN_START }));
  const planFile = (name, text) => {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, text);
    return p;
  };
  const wrongFile = planFile("wrong.csv", WRONG);
  const plannedReport = (text, p, opts = {}) => R.planReport(PLAN_START, R.parsePlan(text), { source: `file ${startFile}`, at: AT, file: p, ...opts });
  const planned = run([`--from-file=${startFile}`, `--planned=${wrongFile}`]);
  eq("--planned: exit 0, nothing on stderr, and the text is the plan's report", [planned.status, planned.err, planned.out === R.renderPlanText(plannedReport(WRONG, wrongFile))],
    [0, "", true]);
  const plannedJson = run(["--planned", wrongFile, "--from-file", startFile, "--json", "--tag=PLC"]);
  let plannedParsed = null;
  try {
    plannedParsed = JSON.parse(plannedJson.out);
  } catch {
    plannedParsed = null;
  }
  eq("--planned --json --tag: exit 0, and the JSON is the report's for PLC only",
    [plannedJson.status, show(plannedParsed) === show(JSON.parse(JSON.stringify(plannedReport(WRONG, wrongFile, { tags: ["PLC"] })))), plannedParsed?.plan?.rows],
    [0, true, 2]);
  const badFile = planFile("bad.csv", BAD);
  const plannedBad = run([`--from-file=${startFile}`, `--planned=${badFile}`]);
  eq("--planned with a plan that does not match: exit 1; the problems on stdout, in full; why on stderr",
    [plannedBad.status, plannedBad.out === R.renderPlanText(plannedReport(BAD, badFile)), /the plan does not match the campaign list \(17 problems\)/.test(plannedBad.err)],
    [1, true, true]);
  const plannedBadJson = run([`--from-file=${startFile}`, `--planned=${badFile}`, "--json"]);
  let badParsed = null;
  try {
    badParsed = JSON.parse(plannedBadJson.out);
  } catch {
    badParsed = null;
  }
  eq("... and with --json: exit 1, the JSON says not ok, with its problems", [plannedBadJson.status, badParsed?.ok, badParsed?.problems?.length], [1, false, 17]);
  const noPlan = run([`--from-file=${startFile}`, `--planned=${path.join(tmp, "missing.csv")}`]);
  const brokenPlan = run([`--from-file=${startFile}`, `--planned=${planFile("broken.csv", `${HEADER}\n"x,1\n`)}`]);
  const shapelessPlan = run([`--from-file=${startFile}`, `--planned=${planFile("shapeless.csv", "install,client\n")}`]);
  eq("--planned with a plan that is not there, not CSV, or without a needed column: exit 1 before any read, nothing on stdout",
    [noPlan.status, /cannot read .*missing\.csv \(ENOENT\)/.test(noPlan.err), brokenPlan.status, /not a readable CSV \(CSV_QUOTE_NOT_CLOSED/.test(brokenPlan.err),
      shapelessPlan.status, /the header has no "action", "campaign id"/.test(shapelessPlan.err), [noPlan.out, brokenPlan.out, shapelessPlan.out].join("")],
    [1, true, 1, true, 1, true, ""]);
  const plannedNoKeys = run([`--planned=${wrongFile}`]);
  eq("--planned without --from-file reads Bison: without keys, exit 1 before any read", [plannedNoKeys.status, plannedNoKeys.err.includes("EMAILBISON_KEYS is required")],
    [1, true]);
  const missing = run([`--from-file=${path.join(tmp, "missing.json")}`]);
  eq("a file that is not there: exit 1", [missing.status, /cannot read .*missing\.json \(ENOENT\)/.test(missing.err)], [1, true]);
  fs.writeFileSync(path.join(tmp, "bad.json"), "not json");
  fs.writeFileSync(path.join(tmp, "shape.json"), '{"campaigns": {}}');
  const bad = run([`--from-file=${path.join(tmp, "bad.json")}`]);
  const shape = run([`--from-file=${path.join(tmp, "shape.json")}`]);
  eq("a broken file and a file of the wrong shape: exit 1, each saying why",
    [bad.status, bad.err.includes("not valid JSON"), shape.status, shape.err.includes("expected a JSON object")], [1, true, 1, true]);
  const noKeys = run([]);
  const badKeys = run([], { EMAILBISON_KEYS: "not json" });
  eq("without --from-file and without keys: exit 1 before any read",
    [noKeys.status, noKeys.err.includes("EMAILBISON_KEYS is required"), badKeys.status, badKeys.err.includes("EMAILBISON_KEYS is not JSON")], [1, true, 1, true]);
  const help = run(["--help"]);
  eq("--help: the usage", [help.status, help.out], [0, R.USAGE]);
  eq("no run tried to fetch", runs.filter((x) => x.err.includes("BLOCKED-FETCH")).length, 0);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── K ────────────────────────────────────────────────────────────────────────

section("K. --overflow: each client's verdict with the overflow rule (scripts/lib/campaign-overflow.mjs)");
// A made-up client whose Google + Custom campaign is full, the same client once its 2 exists, and a client with no duplicate.
const OV_LIST = [
  { inst: G1B, cid: "7101", name: "ZZO1: Google + Custom (Cleaning Client)", status: "active", leads: 53120 },
  { inst: G1B, cid: "7102", name: "ZZO1: Google + Custom [Nurture] (Cleaning Client)", status: "active", leads: 10 },
  { inst: G1B, cid: "7103", name: "ZZO1: Outlook (Cleaning Client)", status: "active", leads: 20000 },
  { inst: G1B, cid: "7105", name: "ZZO1: SEGs (Cleaning Client)", status: "draft", leads: 12500 },
  { inst: G1C, cid: "7301", name: "ZZO1: Google + Custom (Cleaning Client)", status: "active", leads: 8000 },
  { inst: G1B, cid: "3001", name: "ZZO5: Outlook (Cleaning Client)", status: "active", leads: 10 },
  { inst: G1B, cid: "3002", name: "ZZO5: Google + Custom (Cleaning Client)", status: "active", total_leads: "12" },
];
const OV_WITH_2 = [...OV_LIST, { inst: G1B, cid: "7201", name: "ZZO1: Google + Custom 2 (Cleaning Client)", status: "draft", leads: 0 }];
eq("--overflow: the cap's limit, 50,000 by default (the cap's own default), never the next argument; the options without it are unchanged",
  [R.parseArgs(["--overflow"]).overflow, R.OVERFLOW_DEFAULT_LIMIT === DEFAULT_CAP_LIMIT, R.parseArgs(["--overflow=40000"]).overflow, R.parseArgs(["--overflow=50_000"]).overflow,
    R.parseArgs(["--overflow", "--json"]).json, "overflow" in R.parseArgs(["--json"])],
  [50000, true, 40000, 50000, true, false]);
eq("--overflow with a bad limit: an error", ["--overflow=0", "--overflow=x", "--overflow=1.5", "--overflow="].map((a) => R.parseArgs([a]).error ?? null),
  Array(4).fill("--overflow takes the cap's limit, a whole number"));
eq("leadCounts: a row's leads, else Bison's total_leads, keyed install#id",
  [...R.leadCounts([...OV_LIST, { instance_url: `https://${G2B}/`, id: 9, name: "X: Outlook", total_leads: 7 }, null, { inst: G1B, name: "no id", leads: 1 }])],
  [[`${G1B}#7101`, 53120], [`${G1B}#7102`, 10], [`${G1B}#7103`, 20000], [`${G1B}#7105`, 12500], [`${G1C}#7301`, 8000], [`${G1B}#3001`, 10], [`${G1B}#3002`, "12"],
    [`${G2B}#9`, 7]]);
const ovBase = R.audit(OV_WITH_2, { source: "fixtures", at: AT });
const ov = R.overflowVerdicts(ovBase, R.leadCounts(OV_WITH_2), 50000, applyOverflow);
const z1 = ov.clients.find((c) => c.tag === "ZZO1");
eq("ZZO1 with its 2: blocked without the rule; with it, the 2 takes Google + Custom and the full one is left out with why",
  [ovBase.clients.find((c) => c.tag === "ZZO1").autopick.blocked, z1.blocked, z1.picked.map((p) => p.id),
    z1.decisions.map((d) => [d.install, d.label, d.winner.id, d.losers.map((l) => l.id), d.why]), z1.left.map((l) => [l.id, l.why]), z1.changed, z1.unblocked],
  [`2 Google + Custom campaigns on ${G1B}, so tick the ones to use`, null, ["7103", "7105", "7201", "7301"],
    [[G1B, "Google + Custom", "7201", ["7101"], "under the 50,000 cap"]], [["7101", "Google + Custom leads go to #7201: under the 50,000 cap"]], true, true]);
const z5 = ov.clients.find((c) => c.tag === "ZZO5");
eq("ZZO5 (no duplicate): its verdict as without the rule, nothing decided", [z5.blocked, z5.picked.map((p) => p.id), z5.decisions, z5.undecided, z5.changed],
  [null, ["3001", "3002"], [], [], false]);
eq("the totals: the rollout list", ov.totals, { decided: 1, undecided: 0, changed: 1, unblocked: 1 });
const noCount = R.overflowVerdicts(R.audit(OV_WITH_2.map((r) => (r.cid === "7201" ? { ...r, leads: undefined } : r)), {}),
  R.leadCounts(OV_WITH_2.map((r) => (r.cid === "7201" ? { ...r, leads: undefined } : r))), 50000, applyOverflow);
eq("a count missing: not decided, the verdict still blocked, with why; a reason that only gains the rule's words is no change (the rollout list)",
  [noCount.clients.find((c) => c.tag === "ZZO1").blocked, noCount.clients.find((c) => c.tag === "ZZO1").changed, noCount.totals],
  [`2 Google + Custom campaigns on ${G1B} (the overflow rule could not decide: #7201's lead count is not known), so tick the ones to use`, false,
    { decided: 0, undecided: 1, changed: 0, unblocked: 0 }]);
eq("... its text says so", missingLines(R.renderText({ ...R.audit(OV_WITH_2, {}), overflow: noCount }), [
  `ZZO1: blocked: 2 Google + Custom campaigns on ${G1B} (the overflow rule could not decide: #7201's lead count is not known), so tick the ones to use (as without the rule)`,
  "duplicates decided: 0; not decided: 1; clients whose verdict changes: 0 (0 no longer blocked)",
]), []);
const textWith = R.renderText({ ...ovBase, overflow: ov });
eq("the text: the report as before, then the overflow section",
  [textWith.startsWith(R.renderText(ovBase).trimEnd()), missingLines(textWith, [
    "WITH THE OVERFLOW RULE (--overflow, the cap's limit 50,000)",
    "duplicates decided: 1; not decided: 0; clients whose verdict changes: 1 (1 no longer blocked)",
    "ZZO1: picks 4 campaigns on 2 installs",
    `Google + Custom on ${G1B}: #7201 ZZO1: Google + Custom 2 (Cleaning Client) (draft) takes the leads, not #7101 ZZO1: Google + Custom (Cleaning Client) (active): under the 50,000 cap`,
  ])], [true, []]);
eq("without --overflow the report has no overflow key, and its text no overflow section",
  ["overflow" in ovBase, R.renderText(ovBase).includes("OVERFLOW")], [false, false]);
// The plan: Reply Router creates the 2 as a draft next to the full campaign.
const OV_PLAN = csv(HEADER, [`${G1B},ZZO1,create as draft,,,,,ZZO1: Google + Custom 2 (Cleaning Client)`]);
const ovPlan = R.planReport(OV_LIST, R.parsePlan(OV_PLAN), { source: "fixtures", at: AT, file: "plan.csv", overflow: { limit: 50000, applyOverflow } });
eq("--planned with --overflow: the created campaign (0 leads, newer than every campaign of its install) takes Google + Custom at the end",
  [ovPlan.ok, ovPlan.end.map((v) => v.blocked), ovPlan.overflow.start.clients.map((c) => [c.tag, c.blocked]),
    ovPlan.overflow.end.clients.map((c) => [c.tag, c.blocked, c.decisions.map((d) => [d.winner.id, d.losers.map((l) => l.id), d.why])])],
  [true, [`2 Google + Custom campaigns on ${G1B}, so tick the ones to use`], [["ZZO1", null]],
    [["ZZO1", null, [["new-0001", ["7101"], "under the 50,000 cap"]]]]]);
const ovPlanPlain = R.planReport(OV_LIST, R.parsePlan(OV_PLAN), { source: "fixtures", at: AT, file: "plan.csv" });
eq("--planned without --overflow: no overflow key, and the text as before",
  ["overflow" in ovPlanPlain, R.renderPlanText(ovPlan).startsWith(R.renderPlanText(ovPlanPlain).trimEnd()), R.renderPlanText(ovPlanPlain).includes("OVERFLOW")],
  [false, true, false]);
{
  const ovTmp = fs.mkdtempSync(path.join(os.tmpdir(), "report-esp-routing-overflow-"));
  try {
    const f1 = path.join(ovTmp, "c.json");
    fs.writeFileSync(f1, JSON.stringify({ at: AT, campaigns: OV_WITH_2 }));
    const go = (args) => spawnSync(process.execPath, ["--import", BLOCK, SCRIPT, ...args],
      { cwd: ovTmp, env: { PATH: process.env.PATH ?? "", HOME: ovTmp }, encoding: "utf8", timeout: 60_000 });
    const plainRun = go([`--from-file=${f1}`]);
    const ovRun = go([`--from-file=${f1}`, "--overflow"]);
    const ovJson = go([`--from-file=${f1}`, "--overflow=50000", "--json"]);
    let parsedOv = null;
    try { parsedOv = JSON.parse(ovJson.stdout); } catch { parsedOv = null; }
    eq("the script: without --overflow the text is the audit's, byte for byte; with it, the same text and the overflow section; the JSON carries it",
      [plainRun.status, plainRun.stdout === R.renderText(R.audit(OV_WITH_2, { source: `file ${f1}`, at: AT })), ovRun.status,
        ovRun.stdout.startsWith(plainRun.stdout.trimEnd()) && ovRun.stdout.includes("WITH THE OVERFLOW RULE"), parsedOv?.overflow?.totals,
        [plainRun.stderr, ovRun.stderr, ovJson.stderr].join("")],
      [0, true, 0, true, { decided: 1, undecided: 0, changed: 1, unblocked: 1 }, ""]);
  } finally {
    fs.rmSync(ovTmp, { recursive: true, force: true });
  }
}

eq("nothing in this test reached for a network", refused, 0);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
