#!/usr/bin/env node
// report-esp-routing.mjs: the name audit for TASK-5B Step 2, the per-provider
// ESP routing (the routing design, §7 steps 0 and 3). READ-ONLY: it reads each
// install's campaign list (from Bison, or from a file) and writes nothing
// anywhere. It shows how the campaign names that exist read under today's
// routing rules and under the new ones (scripts/lib/esp-bucket.mjs), so that
// nothing surprises anyone when commit A or B ships, or when Reply Router
// renames and creates campaigns:
//
//   - per client and install, every live main campaign ("TAG: …", not
//     Nurture, not archived; paused, completed and stopped ones count, as
//     autopick counts them) with its role under today's rules
//     (legacyBucketFromName) and under the new ones (suggestBucketFromName on
//     the install's side), and whether the new rules read it differently;
//   - which campaign takes each lead bucket of the install's side (the
//     receivers rule), and the buckets nobody takes;
//   - the new autopick verdict (routingPlan, §4) per client and install: the
//     campaigns it would tick, the ones it leaves out and why, and the
//     clashes, grouped by their receivers. Today's verdict stands beside it;
//   - step 0: every live main campaign whose name ALREADY reads as a campaign
//     of the new set (isNewOnlyName). Commit A routes a batch that names one
//     (and whose campaigns carry buckets) by its campaign names, and cancels a
//     refill, swap or bounce re-push batch that names one (routeLead and
//     staleScriptBatchReason, scripts/lib/push-side.mjs). Rename each, or
//     accept that, before A ships.
//
//   node --env-file=.env.local scripts/report-esp-routing.mjs [--tag=ABC[,XYZ]] [--planned=<plan.csv>] [--json]
//   node scripts/report-esp-routing.mjs --from-file=<path> [--tag=ABC[,XYZ]] [--planned=<plan.csv>] [--json]
//
// --from-file  read the campaigns from a file instead of Bison (offline):
//                {"at": "<when they were read>",
//                 "campaigns": [{"inst": "app.example.com", "cid": "123",
//                                "name": "TAG: Outlook (X Client)", "status": "active"}, …]}
//              ("at" is optional; Bison's own rows, with instance_url and id,
//              are read too).
// --tag        only these clients. A client's tag is the text before the first
//              ":" of its campaign names (campaignTag, scripts/lib/push-attach.mjs).
//              With --planned, the plan's rows of other clients are left out.
// --planned    Reply Router's written plan (the routing design, §7 steps 3 and
//              4), applied step by step to a copy of the campaign list, with
//              the audit run again after each step (below).
// --json       the report as JSON, for machines; plain text otherwise.
// --overflow   also each client's autopick verdict WITH the overflow rule
//              (scripts/lib/campaign-overflow.mjs): a duplicate of one role on
//              one install is decided by its campaigns' status and lead count
//              (Bison's total_leads, or "leads" in a file's rows) against the
//              cap's limit, N or 50,000 (the report reads no database), and
//              the clients whose verdict it changes are listed: the rollout
//              list. With --planned, a created campaign has 0 leads and counts
//              as newer than every campaign of its install. Without the flag
//              the report is exactly as before.
//
// THE PLANNED CHANGES (--planned=<plan.csv>). Reply Router's plan is a CSV,
// one row per campaign, with the header
//   install,client,action,campaign id,status now,leads now,current name,new name
// (header words in any case; "leads now" is never read):
//   install   a short name (outboundhero, cleaningoutbound, facilityreach,
//             outboundclean) or an install's domain
//   client    the client's tag
//   action    "rename" (an existing campaign, by its campaign id, status now
//             and current name) or "create as draft" (also "create": a new
//             campaign, by its new name)
// Optional columns "batch" and/or "step" group the rows into steps, which
// apply in ascending order (by batch, then step; numbers by value). With
// neither, each client's rows on one install form a step, in the order the
// file first names them. Inside a step the rows apply in file order.
// Every row is first checked against the campaign list as read: a renamed
// campaign must be on that install with that current name and status now
// (names compared with runs of spaces made one and case ignored); a created
// name must not be the name of a campaign of that install that is not
// archived; every name must carry the row's client tag; no campaign is
// renamed twice, no name is created twice on one install, and no two
// campaigns of one install that are not archived end the plan with one name.
// Any problem stops the run (exit 1) before anything is simulated, and the
// report lists every problem with its line. Then the steps apply one at a time
// to a copy of the list (a rename changes the name, a create adds a draft with
// a made-up id: new-0001, …) and the audit runs after each step. The report
// shows, per step, its rows, who takes each lead bucket on the client installs
// it touched, and every lead bucket nobody takes and every clash that the
// starting list did not have, per client and install, with totals and each
// client's autopick verdict at the start and at the end. A client install
// with no live main campaign at the start counts as one where nobody takes
// any lead bucket, so creating its campaigns opens no gap.
//
// An install's side is its Bison group's (installRole,
// scripts/lib/bison-groups.mjs). An install in no group is read as B2B, as
// espBucket reads an unknown side, and its names count as the new set when
// either side reads them so, as the worker's stale-script stop counts them.
// The report does not read client_tags, so it shows every install a client's
// campaigns are on; autopick keeps only the client's saved installs when it
// has them.
//
// Env (only without --from-file): EMAILBISON_KEYS (JSON: install -> key). Every
// install of the two Bison groups needs a key, and every page of every install
// must be read, or the run stops: a short list must never look complete. It
// prints counts, install domains and campaign names with their Bison ids,
// never a key or a URL with credentials. Pure rules, exported for
// scripts/test-report-esp-routing.mjs.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseCsv } from "csv-parse/sync";
import { BISON_GROUPS, installRole } from "./lib/bison-groups.mjs";
import { isNurtureName } from "./lib/campaign-cap-trim.mjs";
import { listInstallCampaigns, normInstall } from "./lib/campaign-refill.mjs";
import {
  LEAD_BUCKETS, NEW_ONLY_BUCKETS, bucketLabel, isNewOnlyName, legacyBucketFromName, receivers, routingPlan, suggestBucketFromName,
} from "./lib/esp-bucket.mjs";
import { campaignTag } from "./lib/push-attach.mjs";

export const USAGE = `Usage:
  node --env-file=.env.local scripts/report-esp-routing.mjs [--tag=ABC[,XYZ]] [--planned=<plan.csv>] [--overflow[=N]] [--json]
  node scripts/report-esp-routing.mjs --from-file=<path> [--tag=ABC[,XYZ]] [--planned=<plan.csv>] [--overflow[=N]] [--json]
Read-only. See the head of scripts/report-esp-routing.mjs.
`;

/** The installs of the two Bison groups, group by group, B2B first: the order installs are read and shown in. */
export const GROUP_INSTALLS = Object.freeze(
  Object.entries(BISON_GROUPS)
    .sort(([a], [b]) => Number(a) - Number(b))
    .flatMap(([, pair]) => [pair.b2b, pair.b2c]),
);

/** The skip-or-wait note for a lead bucket nobody takes (the hold: no catch-all takes it instead). */
export const NOBODY = "nobody: a push skips such a lead, a put-back waits";

const SIDE_WORD = Object.freeze({ b2b: "B2B", b2c: "B2C" });
const textOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rankOf = (install) => {
  const i = GROUP_INSTALLS.indexOf(install);
  return i < 0 ? GROUP_INSTALLS.length : i;
};
/** Installs in group order, then any other install by name. */
const installOrder = (a, b) => rankOf(a) - rankOf(b) || textOrder(a, b);
/**
 * Campaigns by Bison id in number order (a shorter id first, then digit by
 * digit, so no id is ever rounded), ids that are not numbers after them; then by name.
 */
const campaignOrder = (a, b) => {
  const na = /^\d+$/.test(a.id);
  const nb = /^\d+$/.test(b.id);
  if (na !== nb) return na ? -1 : 1;
  const byId = na ? a.id.length - b.id.length || textOrder(a.id, b.id) : textOrder(a.id, b.id);
  return byId || textOrder(a.name, b.name);
};
const brief = (c) => ({ id: c.id, name: c.name, status: c.status });
/** Today's role in the new vocabulary of a side: today's default is google_custom on B2B, the old catch-all on B2C. */
const inNewWords = (todayRole, side) => (todayRole === "default" && side === "b2b" ? "google_custom" : todayRole);
const moreLikeIt = (n) => (n > 1 ? ` (and ${n - 1} more like it)` : "");

/**
 * The campaign rows the audit reads, { install, id, name, status }: from a
 * file ({ inst, cid, name, status }) or from Bison (listInstallCampaigns:
 * { instance_url, id, name, status }). The install is a bare lower-case domain
 * (normInstall), the id text ("" when there is none) and the status lower
 * case ("" when there is none). Nothing else of a row is kept. A row with no
 * install or no name is unreadable; a second row of one install and id is a
 * duplicate. Both are counted and left out. Pure.
 *
 * @param {unknown} list
 * @returns {{ rows: Array<{ install: string, id: string, name: string, status: string }>, unreadable: number, duplicates: number }}
 */
export function campaignRows(list) {
  const rows = [];
  const seen = new Set();
  let unreadable = 0;
  let duplicates = 0;
  for (const r of Array.isArray(list) ? list : []) {
    const row = r !== null && typeof r === "object" && !Array.isArray(r) ? r : null;
    const install = normInstall(row ? [row.inst, row.instance_url].find((v) => typeof v === "string" && v.trim()) : "");
    const name = row && typeof row.name === "string" ? row.name : "";
    if (!row || !install || !name.trim()) {
      unreadable++;
      continue;
    }
    const rawId = row.cid ?? row.id;
    const id = typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : "";
    if (id) {
      const key = `${install}#${id}`;
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
    }
    rows.push({ install, id, name, status: typeof row.status === "string" ? row.status.trim().toLowerCase() : "" });
  }
  return { rows, unreadable, duplicates };
}

/**
 * The sides on which a name reads as a campaign of the new set, with the role
 * it reads as: the install's side, or both sides when that is unknown.
 *
 * @param {string} name
 * @param {string | null} side
 * @returns {Array<{ side: string, role: string }>}
 */
export function newSetReadings(name, side) {
  return (side ? [side] : ["b2b", "b2c"]).flatMap((s) => {
    const role = suggestBucketFromName(name, s);
    return role !== null && NEW_ONLY_BUCKETS.includes(role) ? [{ side: s, role }] : [];
  });
}

/**
 * One client's live main campaigns on one install, audited. Each campaign
 * gets today's role (legacyBucketFromName: seg, outlook, default, or null when
 * the name names none, which routes as default), the new rules' reading of
 * its name on the install's side (named; null when it names none) and its
 * role and covers by the receivers rule (routingPlan), whether the new rules
 * read it differently (changed: its role is not today's in the new words) and
 * whether its name is of the new set (newSet: isNewOnlyName). Then, for the
 * install: who takes each lead bucket of the side (receivers: its own
 * campaign, else an old catch-all, else nobody), the clashes grouped by their
 * receivers, the campaigns that take no lead (left, with autopick's reasons)
 * and today's clashes (two campaigns of one bucket by today's rules). Pure.
 *
 * @param {string} install
 * @param {Array<{ install: string, id: string, name: string, status: string }>} rows
 */
export function auditInstall(install, rows) {
  const where = installRole(install);
  const side = where?.side ?? null;
  const s = side ?? "b2b";
  const list = [...rows].sort(campaignOrder);
  const plan = routingPlan(list, s);
  const entryOf = new Map(plan.entries.map((e) => [e.campaign, e]));

  const campaigns = plan.entries.map(({ campaign: c, role, covers }) => {
    const today = legacyBucketFromName(c.name);
    return {
      ...brief(c),
      today,
      named: suggestBucketFromName(c.name, s),
      role,
      covers,
      changed: inNewWords(today ?? "default", s) !== role,
      newSet: isNewOnlyName(c.name, side ?? undefined),
    };
  });
  const namedOf = new Map(campaigns.map((c, i) => [plan.entries[i].campaign, c.named]));
  const buckets = LEAD_BUCKETS[s].map((bucket) => {
    const takers = receivers(list, bucket, s);
    return {
      bucket,
      label: bucketLabel(bucket, s),
      via: takers.length === 0 ? null : entryOf.get(takers[0]).role === bucket ? "own" : "catch-all",
      campaigns: takers.map((c) => ({ ...brief(c), named: namedOf.get(c) })),
    };
  });
  const clashes = plan.clashes.map((k) => {
    const label = bucketLabel(k.role, s);
    return { role: k.role, label, buckets: k.buckets, campaigns: k.campaigns.map(brief), message: `${k.campaigns.length} ${label} campaigns on ${install}` };
  });
  const left = plan.entries.filter((e) => e.covers.length === 0).map((e) => {
    // What it would take with no other campaign beside it: nothing at all, or
    // only buckets that now have a campaign of their own.
    const alone = routingPlan([e.campaign], s).entries[0].covers;
    return {
      ...brief(e.campaign),
      role: e.role,
      why: alone.length === 0 ? `takes no lead on a ${SIDE_WORD[s]} install` : "every lead it would take has a campaign of its own",
      takenBy: alone.map((bucket) => ({ bucket, label: bucketLabel(bucket, s), campaigns: receivers(list, bucket, s).map(brief) })),
    };
  });

  // Today's autopick slots a campaign by its whole name (no bucket word: default).
  const slots = new Map();
  for (const c of list) {
    const b = legacyBucketFromName(c.name) ?? "default";
    if (!slots.has(b)) slots.set(b, []);
    slots.get(b).push(c);
  }
  const todayClashes = [...slots].filter(([, cs]) => cs.length > 1).map(([bucket, cs]) => ({
    bucket,
    label: bucketLabel(bucket),
    campaigns: cs.map(brief),
    message: `${cs.length} ${bucketLabel(bucket)} campaigns on ${install}`,
  }));

  return { install, side, readAs: s, group: where?.group ?? null, campaigns, buckets, clashes, left, unreceived: plan.unreceived, today: { clashes: todayClashes } };
}

/**
 * One client's live main campaigns, audited install by install, and the
 * client's autopick verdicts. The new one follows the design's §4: a clash on
 * any install ticks nothing (its message keeps today's form, with the
 * receivers' label); otherwise every campaign that receives a lead bucket is
 * ticked, and one that receives nothing at all ticks nothing either ("none of
 * TAG's campaigns can take a lead"). Today's verdict is today's slot rule: two
 * campaigns of one install and bucket tick nothing. Neither reads the
 * client's saved installs. Pure.
 *
 * @param {string} tag
 * @param {Array<{ install: string, id: string, name: string, status: string }>} rows
 */
export function auditClient(tag, rows) {
  const byInstall = new Map();
  for (const r of rows) {
    if (!byInstall.has(r.install)) byInstall.set(r.install, []);
    byInstall.get(r.install).push(r);
  }
  const installs = [...byInstall.keys()].sort(installOrder).map((i) => auditInstall(i, byInstall.get(i)));

  const clashes = installs.flatMap((x) => x.clashes);
  const receiving = installs.flatMap((x) => x.campaigns.filter((c) => c.covers.length > 0).map((c) => ({ install: x.install, ...brief(c) })));
  const left = installs.flatMap((x) => x.left.map((l) => ({ install: x.install, ...brief(l), why: l.why })));
  const blocked = clashes.length > 0
    ? `${clashes[0].message}${moreLikeIt(clashes.length)}, so tick the ones to use`
    : receiving.length === 0
      ? `none of ${tag}'s campaigns can take a lead (left out: ${left.map((l) => `${l.name} on ${l.install}, ${l.why}`).join("; ")})`
      : null;
  const todayClashes = installs.flatMap((x) => x.today.clashes);

  const notes = [];
  const unknown = installs.filter((x) => x.side === null).map((x) => x.install);
  if (unknown.length) notes.push(`${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} in no Bison group: side unknown, read as B2B`);
  const groups = new Set(installs.map((x) => x.group).filter((g) => g !== null));
  if (groups.size > 1) {
    notes.push(`its campaigns are on the installs of ${groups.size} Bison groups: autopick keeps only the client's saved installs (client_tags, not read here)`);
  }

  return {
    tag,
    installs,
    notes,
    autopick: { blocked, clashes: clashes.length, picked: blocked === null ? receiving : [], left },
    today: { blocked: todayClashes.length ? `${todayClashes[0].message}${moreLikeIt(todayClashes.length)}, so tick the ones to use` : null, clashes: todayClashes.length },
  };
}

/**
 * The whole audit of a campaign list (a file's "campaigns", or every
 * install's rows from Bison): the counts, the step-0 list (every live main
 * campaign whose name already reads as the new set), the campaigns with no
 * client tag whose name does (no automated push names one; listed only
 * without `tags`), the tags asked for that have no live main campaign, and
 * each client's audit. With `tags`, only those clients' rows count. Pure.
 *
 * @param {unknown} list
 * @param {{ tags?: string[] | null, at?: string | null, source?: string | null }} [opts]
 */
export function audit(list, { tags = null, at = null, source = null } = {}) {
  const read = campaignRows(list);
  const wanted = Array.isArray(tags) ? [...new Set(tags.map((t) => String(t ?? "").trim().toUpperCase()).filter(Boolean))] : [];
  const want = wanted.length ? new Set(wanted) : null;

  const counts = {
    rows: read.rows.length, unreadable: read.unreadable, duplicates: read.duplicates,
    inScope: 0, archived: 0, nurture: 0, untagged: 0, mains: 0,
  };
  const byTag = new Map();
  const untagged = [];
  for (const r of read.rows) {
    const tag = campaignTag(r.name);
    if (want && !want.has(tag)) continue;
    counts.inScope++;
    if (r.status === "archived") counts.archived++;
    else if (isNurtureName(r.name)) counts.nurture++;
    else if (tag === null) {
      counts.untagged++;
      untagged.push(r);
    } else {
      counts.mains++;
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag).push(r);
    }
  }
  const clients = [...byTag.keys()].sort(textOrder).map((tag) => auditClient(tag, byTag.get(tag)));

  const newSetNames = clients.flatMap((c) => c.installs.flatMap((x) => x.campaigns.filter((k) => k.newSet).map((k) => ({
    tag: c.tag, install: x.install, side: x.side, ...brief(k), reads: newSetReadings(k.name, x.side),
  }))));
  const untaggedNewSetNames = [...untagged]
    .sort((a, b) => installOrder(a.install, b.install) || campaignOrder(a, b))
    .filter((r) => isNewOnlyName(r.name, installRole(r.install)?.side))
    .map((r) => {
      const side = installRole(r.install)?.side ?? null;
      return { install: r.install, side, ...brief(r), reads: newSetReadings(r.name, side) };
    });

  const installs = clients.flatMap((c) => c.installs);
  Object.assign(counts, {
    clients: clients.length,
    clientInstalls: installs.length,
    changed: installs.reduce((n, x) => n + x.campaigns.filter((k) => k.changed).length, 0),
    newSet: newSetNames.length,
    untaggedNewSet: untaggedNewSetNames.length,
    pick: clients.filter((c) => c.autopick.blocked === null).length,
    blockedByClash: clients.filter((c) => c.autopick.clashes > 0).length,
    nothingToPick: clients.filter((c) => c.autopick.blocked !== null && c.autopick.clashes === 0).length,
    clashes: installs.reduce((n, x) => n + x.clashes.length, 0),
    left: installs.reduce((n, x) => n + x.left.length, 0),
    unreceived: installs.reduce((n, x) => n + x.unreceived.length, 0),
    installsWithGaps: installs.filter((x) => x.unreceived.length > 0).length,
    todayPick: clients.filter((c) => c.today.blocked === null).length,
    todayBlocked: clients.filter((c) => c.today.blocked !== null).length,
    todayClashes: installs.reduce((n, x) => n + x.today.clashes.length, 0),
  });

  return {
    source, at, tags: want ? wanted : null, counts,
    newSetNames, untaggedNewSetNames, missingTags: wanted.filter((t) => !byTag.has(t)), clients,
  };
}

// ── The planned changes (--planned) ──────────────────────────────────────────

/** The installs by the short names Reply Router's plan uses. A plan may also give an install's domain or URL. */
export const INSTALL_SHORT_NAMES = Object.freeze({
  outboundhero: "app.outboundhero.co",
  cleaningoutbound: "personal.cleaningoutbound.com",
  facilityreach: "app.facilityreach.com",
  outboundclean: "personal.outboundclean.com",
});

/** The plan's columns as its header names them (any case; "_" reads as a space). "leads now" is never read. */
export const PLAN_COLUMNS = Object.freeze(["install", "client", "action", "campaign id", "status now", "leads now", "current name", "new name"]);
/** The optional columns that group a plan's rows into steps. */
export const PLAN_STEP_COLUMNS = Object.freeze(["batch", "step"]);
/** The status a created campaign starts in. */
export const CREATED_STATUS = "draft";

/** The columns a plan cannot do without: all of PLAN_COLUMNS but "leads now". */
const PLAN_NEEDED = PLAN_COLUMNS.filter((c) => c !== "leads now");
/** A row's action, by the words the plan may use for it. */
const PLAN_ACTIONS = Object.freeze({ rename: "rename", "create as draft": "create", create: "create" });
/** A plan cell's text: runs of spaces (tabs, line breaks, no-break spaces) made one, trimmed. */
const cellText = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
/** Two campaign names are one name with runs of spaces made one and case ignored. */
const sameName = (a, b) => cellText(a).toLowerCase() === cellText(b).toLowerCase();
const nameKey = (install, name) => `${install}|${cellText(name).toLowerCase()}`;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** A step's batch or step value: numbers by value first, then any other text in natural order. */
const NUMBER_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
const comparePart = (a, b) => {
  const na = NUMBER_RE.test(a);
  const nb = NUMBER_RE.test(b);
  if (na && nb) return Number(a) - Number(b);
  if (na !== nb) return na ? -1 : 1;
  return a.localeCompare(b, "en", { numeric: true });
};

/**
 * The install a plan row names: a short name (INSTALL_SHORT_NAMES), else an
 * install's domain or URL read bare and lower case (normInstall). Pure.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function planInstall(text) {
  const t = cellText(text).toLowerCase();
  return hasOwn(INSTALL_SHORT_NAMES, t) ? INSTALL_SHORT_NAMES[t] : normInstall(t);
}

/**
 * Reply Router's plan, read from its CSV text: { rows, steps, problems }.
 *   rows      the rows that can be read, in file order: { line, install,
 *             installText, client (upper case), action ("rename" or "create"),
 *             id (a leading "#" dropped), status (lower case), currentName,
 *             newName, batch, step }, each cell with runs of spaces made one;
 *   steps     which of the optional columns the plan has: { batch, step };
 *   problems  the rows that cannot be read ("line N: …": no install, no
 *             client, no action or an unknown one, no batch or no step where
 *             the plan has that column).
 * Blank lines and rows of blank cells are passed over. Text that is not CSV,
 * or a header without a needed column, throws; the text is never quoted. Pure.
 *
 * @param {string} text
 */
export function parsePlan(text) {
  let records;
  try {
    records = parseCsv(String(text ?? ""), { bom: true, info: true, relax_column_count: true, skip_empty_lines: false });
  } catch (e) {
    const where = Number.isFinite(e?.lines) ? ` at line ${e.lines}` : "";
    throw new Error(`not a readable CSV (${typeof e?.code === "string" ? e.code : "parse error"}${where})`);
  }
  if (!records.length) throw new Error("no header row: the plan is empty");
  const header = records[0].record.map((h) => cellText(String(h ?? "").replace(/_/g, " ")).toLowerCase());
  const col = {};
  for (const name of [...PLAN_COLUMNS, ...PLAN_STEP_COLUMNS]) {
    col[name] = header.indexOf(name);
    if (col[name] >= 0 && header.indexOf(name, col[name] + 1) >= 0) throw new Error(`the header names "${name}" twice`);
  }
  const missing = PLAN_NEEDED.filter((c) => col[c] < 0);
  if (missing.length) throw new Error(`the header has no ${missing.map((c) => `"${c}"`).join(", ")} column (expected ${PLAN_COLUMNS.join(",")})`);
  const steps = { batch: col.batch >= 0, step: col.step >= 0 };

  const rows = [];
  const problems = [];
  // A record's first line is the line after the end of the one before it.
  let end = records[0].info.lines;
  for (const { record, info } of records.slice(1)) {
    const line = end + 1;
    end = info.lines;
    if (record.every((v) => cellText(v) === "")) continue;
    const get = (name) => (col[name] >= 0 ? cellText(record[col[name]]) : "");
    const actionText = get("action");
    const actionKey = actionText.toLowerCase();
    const row = {
      line,
      install: planInstall(get("install")),
      installText: get("install"),
      client: get("client").toUpperCase(),
      action: hasOwn(PLAN_ACTIONS, actionKey) ? PLAN_ACTIONS[actionKey] : null,
      id: get("campaign id").replace(/^#\s*/, ""),
      status: get("status now").toLowerCase(),
      currentName: get("current name"),
      newName: get("new name"),
      batch: get("batch"),
      step: get("step"),
    };
    const bad = [];
    if (!row.installText) bad.push("no install");
    if (!row.client) bad.push("no client");
    if (!actionText) bad.push("no action");
    else if (!row.action) bad.push(`the action "${actionText}" is none of rename, create as draft, create`);
    if (steps.batch && !row.batch) bad.push("no batch");
    if (steps.step && !row.step) bad.push("no step");
    if (bad.length) problems.push(`line ${line}: ${bad.join("; ")}`);
    else rows.push(row);
  }
  return { rows, steps, problems };
}

/**
 * The problems of a plan's rows against the campaign list as read
 * (campaignRows' rows, archived and Nurture ones included), each "line N: …":
 *   - an install that is in no Bison group and has no campaign in the list;
 *   - a new name missing, or not carrying the row's client tag;
 *   - a rename: no campaign id, no such campaign on that install, a current
 *     name or a status now that is not the campaign's, a campaign of another
 *     client, or a campaign renamed by an earlier row too;
 *   - a create: a campaign of that install that is not archived has that name
 *     already, or an earlier row creates it too;
 *   - a renamed campaign that ends the plan with the name of another campaign
 *     of its install that is not archived.
 * Names are compared with runs of spaces made one and case ignored. Pure.
 *
 * @param {Array<Record<string, any>>} rows   parsePlan's rows
 * @param {Array<{ install: string, id: string, name: string, status: string }>} start
 * @returns {string[]}
 */
export function validatePlan(rows, start) {
  const problems = [];
  const byId = new Map(start.filter((c) => c.id).map((c) => [`${c.install}#${c.id}`, c]));
  const known = new Set([...GROUP_INSTALLS, ...start.map((c) => c.install)]);
  const renamedAt = new Map();
  const createdAt = new Map();
  const finalName = new Map(); // a renamed campaign -> { name, line }
  const created = [];
  for (const row of rows) {
    const say = (text) => problems.push(`line ${row.line}: ${text}`);
    if (!row.install || !known.has(row.install)) {
      say(`the install "${row.installText}" is in no Bison group and has no campaign in the list`);
      continue;
    }
    const newTag = campaignTag(row.newName);
    if (!row.newName) say("no new name");
    else if (newTag !== row.client) say(`the new name "${row.newName}" ${newTag ? `is ${newTag}'s` : "has no client tag"}, not ${row.client}'s`);
    if (row.action === "rename") {
      if (!row.id) {
        say("no campaign id to rename");
        continue;
      }
      const key = `${row.install}#${row.id}`;
      const c = byId.get(key);
      if (!c) {
        say(`there is no campaign #${row.id} on ${row.install}`);
        continue;
      }
      if (renamedAt.has(key)) say(`#${row.id} on ${row.install} is renamed on line ${renamedAt.get(key)} already`);
      else renamedAt.set(key, row.line);
      if (!sameName(row.currentName, c.name)) say(`#${row.id} is named "${c.name}", not "${row.currentName}"`);
      const tag = campaignTag(c.name);
      if (tag !== row.client) say(`#${row.id} is ${tag ? `${tag}'s` : "a campaign with no client tag"}, not ${row.client}'s`);
      if (!row.status) say(`no status now for #${row.id}`);
      else if (row.status !== c.status) say(`#${row.id} is ${c.status || "without a status"}, not ${row.status}`);
      if (row.newName && !finalName.has(c)) finalName.set(c, { name: row.newName, line: row.line });
    } else if (row.newName) {
      const taken = start.find((c) => c.install === row.install && c.status !== "archived" && sameName(c.name, row.newName));
      if (taken) say(`${row.install} has a campaign named "${taken.name}" already (#${taken.id || "?"}, ${taken.status || "no status"})`);
      const key = nameKey(row.install, row.newName);
      if (createdAt.has(key)) say(`"${row.newName}" is created on line ${createdAt.get(key)} already`);
      else {
        createdAt.set(key, row.line);
        created.push({ install: row.install, name: row.newName, line: row.line });
      }
    }
  }
  // The end of the plan: a renamed campaign must not share its name with
  // another campaign of its install that is not archived (one the plan leaves
  // as it is, one it renames, or one it creates). Each pair is named once.
  const renamed = [...finalName];
  for (const [i, [c, to]] of renamed.entries()) {
    if (c.status === "archived") continue;
    const clash = [
      ...start.filter((o) => o !== c && o.install === c.install && o.status !== "archived" && !finalName.has(o) && sameName(o.name, to.name))
        .map((o) => `#${o.id || "?"}`),
      ...renamed.slice(i + 1).filter(([o, oTo]) => o.install === c.install && o.status !== "archived" && sameName(oTo.name, to.name))
        .map(([o, oTo]) => `#${o.id} (renamed on line ${oTo.line})`),
      ...created.filter((n) => n.install === c.install && sameName(n.name, to.name)).map((n) => `the campaign created on line ${n.line}`),
    ];
    if (clash.length) problems.push(`line ${to.line}: after the plan "${to.name}" would also be the name of ${clash.join(", ")} on ${c.install}`);
  }
  return problems;
}

/**
 * The plan's rows grouped into the steps they apply in: by the batch and/or
 * step columns when the plan has them (ascending; numbers by value, then any
 * other text in natural order), else one step per client and install, in the
 * order the file first names them. Inside a step the rows keep their file
 * order. Each step: { n, label, rows }. Pure.
 *
 * @param {Array<Record<string, any>>} rows   parsePlan's rows
 * @param {{ batch?: boolean, step?: boolean }} [steps]   parsePlan's steps
 */
export function planSteps(rows, steps = {}) {
  const grouped = Boolean(steps.batch || steps.step);
  const groups = new Map();
  for (const row of rows) {
    const parts = grouped ? [...(steps.batch ? [row.batch] : []), ...(steps.step ? [row.step] : [])] : [row.client, row.install];
    const key = JSON.stringify(parts);
    if (!groups.has(key)) groups.set(key, { parts, rows: [] });
    groups.get(key).rows.push(row);
  }
  const list = [...groups.values()];
  if (grouped) {
    list.sort((a, b) => {
      for (let i = 0; i < a.parts.length; i++) {
        const d = comparePart(a.parts[i], b.parts[i]);
        if (d) return d;
      }
      return 0;
    });
  }
  const labelOf = (parts) => {
    if (!grouped) return `${parts[0]} on ${parts[1]}`;
    const words = [...(steps.batch ? ["batch"] : []), ...(steps.step ? ["step"] : [])];
    return words.map((w, i) => `${w} ${parts[i]}`).join(", ");
  };
  return list.map((g, i) => ({ n: i + 1, label: labelOf(g.parts), rows: g.rows }));
}

/**
 * A copy of a campaign list (file rows: { inst, cid, name, status }) with plan
 * rows applied in order: a rename gives the campaign of that install and id
 * its new name; a create adds a draft with the next made-up id (new-0001,
 * new-0002, …, counting on from `made`). Also what each row did. The list
 * given is not changed. Pure.
 *
 * @param {Array<{ inst: string, cid: string, name: string, status: string }>} list
 * @param {Array<Record<string, any>>} rows   parsePlan's rows, already checked (validatePlan)
 * @param {number} [made]   campaigns created by the steps before
 */
export function applyPlanRows(list, rows, made = 0) {
  const out = list.map((c) => ({ ...c }));
  const applied = [];
  for (const row of rows) {
    const base = { line: row.line, action: row.action, client: row.client, install: row.install, to: row.newName };
    if (row.action === "rename") {
      const c = out.find((x) => x.inst === row.install && x.cid === row.id);
      if (!c) continue;
      applied.push({ ...base, id: c.cid, from: c.name, status: c.status });
      c.name = row.newName;
    } else {
      made++;
      const cid = `new-${String(made).padStart(4, "0")}`;
      out.push({ inst: row.install, cid, name: row.newName, status: CREATED_STATUS });
      applied.push({ ...base, id: cid, from: null, status: CREATED_STATUS });
    }
  }
  return { list: out, applied, made };
}

/**
 * Each client install of an audit: its side, the lead buckets nobody takes,
 * and its clashes by lead bucket (the receivers' ids, and the clash).
 */
function stateOf(report) {
  const state = new Map();
  for (const c of report.clients) {
    for (const x of c.installs) {
      const clashes = new Map();
      for (const k of x.clashes) for (const b of k.buckets) clashes.set(b, { ids: k.campaigns.map((m) => m.id).join(","), clash: k });
      state.set(`${c.tag}|${x.install}`, { tag: c.tag, install: x.install, side: x.side, readAs: x.readAs, unreceived: x.unreceived, clashes, x });
    }
  }
  return state;
}

const stateOrder = (a, b) => textOrder(a.tag, b.tag) || installOrder(a.install, b.install);

/**
 * The lead buckets nobody takes now, per client install, that somebody took at
 * the start. A client install with no live main campaign (at the start, or
 * now) is one where nobody takes any lead bucket of its side.
 */
function newGaps(start, now) {
  const out = [];
  for (const key of new Set([...start.keys(), ...now.keys()])) {
    const s = start.get(key);
    const n = now.get(key);
    const { tag, install } = n ?? s;
    const side = (n ?? s).side;
    const readAs = (n ?? s).readAs;
    const before = s ? s.unreceived : LEAD_BUCKETS[readAs];
    const after = n ? n.unreceived : LEAD_BUCKETS[readAs];
    const buckets = after.filter((b) => !before.includes(b));
    if (buckets.length) out.push({ tag, install, side, buckets, labels: buckets.map((b) => bucketLabel(b, readAs)) });
  }
  return out.sort(stateOrder);
}

/**
 * The clashes now that the start did not have: per client install, the lead
 * buckets whose receivers are two or more campaigns and were not exactly those
 * campaigns at the start, grouped by their receivers, as the audit groups them.
 */
function newClashes(start, now) {
  const out = [];
  for (const [key, n] of now) {
    const s = start.get(key);
    const groups = new Map();
    for (const [bucket, { ids, clash }] of n.clashes) {
      if (s?.clashes.get(bucket)?.ids === ids) continue;
      if (!groups.has(ids)) groups.set(ids, { clash, buckets: [] });
      groups.get(ids).buckets.push(bucket);
    }
    for (const { clash, buckets } of groups.values()) {
      out.push({
        tag: n.tag, install: n.install, side: n.side, role: clash.role, label: clash.label, buckets,
        labels: buckets.map((b) => bucketLabel(b, n.readAs)), campaigns: clash.campaigns, message: clash.message,
      });
    }
  }
  return out.sort(stateOrder);
}

/** Who takes each lead bucket on one client install of an audit (null when it has no live main campaign). */
function occupancyOf(report, tag, install) {
  const x = report.clients.find((c) => c.tag === tag)?.installs.find((i) => i.install === install) ?? null;
  if (!x) return { tag, install, side: installRole(install)?.side ?? null, buckets: null, left: [] };
  return {
    tag, install, side: x.side,
    buckets: x.buckets.map((b) => ({ bucket: b.bucket, label: b.label, via: b.via, campaigns: b.campaigns.map(brief) })),
    left: x.left.map((l) => ({ ...brief(l), why: l.why })),
  };
}

/** The new autopick verdict (§4) of each of these clients in an audit. */
function verdictsOf(report, tags) {
  return tags.map((tag) => {
    const c = report.clients.find((k) => k.tag === tag);
    if (!c) return { tag, blocked: `${tag} has no live main campaign`, picked: 0, installs: 0, left: 0 };
    return {
      tag, blocked: c.autopick.blocked, picked: c.autopick.picked.length,
      installs: new Set(c.autopick.picked.map((p) => p.install)).size, left: c.autopick.left.length,
    };
  });
}

/**
 * Reply Router's plan (parsePlan's answer) over a campaign list (a file's
 * "campaigns", or every install's rows from Bison): its rows are checked
 * (validatePlan); when nothing is wrong its steps apply one at a time to a
 * copy of the list, and the audit runs after each step. With `tags`, only
 * those clients' rows apply and only those clients are audited. Answers
 *   ok, problems   nothing is simulated when there is a problem;
 *   plan           the file, the rows (renames, creates), how they group, the
 *                  rows of other clients left out;
 *   steps          per step: its rows (each create with its made-up id), who
 *                  takes each lead bucket on the client installs it touched,
 *                  and every lead bucket nobody takes and every clash that the
 *                  starting list did not have, per client install;
 *   start, end     each plan client's autopick verdict before and after;
 *   totals         the counts.
 * Pure.
 *
 * @param {unknown} list
 * @param {ReturnType<typeof parsePlan>} plan
 * With `overflow` ({ limit, applyOverflow }: --overflow), also overflow:
 * each plan client's verdict with the overflow rule at the start and at the
 * end (overflowVerdicts; a created campaign has 0 leads).
 *
 * @param {{ tags?: string[] | null, at?: string | null, source?: string | null, file?: string | null,
 *           overflow?: { limit: number, applyOverflow: Function } | null }} [opts]
 */
export function planReport(list, plan, { tags = null, at = null, source = null, file = null, overflow = null } = {}) {
  const wanted = Array.isArray(tags) ? [...new Set(tags.map((t) => String(t ?? "").trim().toUpperCase()).filter(Boolean))] : [];
  const want = wanted.length ? new Set(wanted) : null;
  const start = campaignRows(list).rows;
  const rows = want ? plan.rows.filter((r) => want.has(r.client)) : plan.rows;
  // In line order (the sort keeps the order of the problems of one line).
  const lineOf = (problem) => Number(/^line (\d+)/.exec(problem)?.[1] ?? 0);
  const problems = [...plan.problems, ...validatePlan(rows, start)].sort((a, b) => lineOf(a) - lineOf(b));
  const steps = problems.length ? [] : planSteps(rows, plan.steps);
  const head = {
    source, at, tags: want ? wanted : null,
    plan: {
      file,
      rows: rows.length,
      renames: rows.filter((r) => r.action === "rename").length,
      creates: rows.filter((r) => r.action === "create").length,
      steps: steps.length,
      groupedBy: plan.steps.batch || plan.steps.step ? PLAN_STEP_COLUMNS.filter((c) => plan.steps[c]) : ["client", "install"],
      otherClients: plan.rows.length - rows.length,
    },
    ok: problems.length === 0,
    problems,
  };
  if (problems.length) return { ...head, steps: [], start: [], end: [], totals: null };

  const auditOpts = { tags: want ? wanted : null };
  let working = start.map((c) => ({ inst: c.install, cid: c.id, name: c.name, status: c.status }));
  const before = audit(working, auditOpts);
  const startState = stateOf(before);
  const out = [];
  let made = 0;
  let after = before;
  for (const step of steps) {
    const done = applyPlanRows(working, step.rows, made);
    working = done.list;
    made = done.made;
    after = audit(working, auditOpts);
    const state = stateOf(after);
    const touched = [...new Map(step.rows.map((r) => [`${r.client}|${r.install}`, [r.client, r.install]])).values()]
      .sort(([ta, ia], [tb, ib]) => textOrder(ta, tb) || installOrder(ia, ib));
    out.push({
      n: step.n,
      label: step.label,
      rows: done.applied,
      touched: touched.map(([tag, install]) => occupancyOf(after, tag, install)),
      newUnreceived: newGaps(startState, state),
      newClashes: newClashes(startState, state),
    });
  }
  const clients = [...new Set(rows.map((r) => r.client))].sort(textOrder);
  const end = verdictsOf(after, clients);
  const last = out[out.length - 1] ?? { newUnreceived: [], newClashes: [] };
  const gapCount = (s) => s.newUnreceived.reduce((n, g) => n + g.buckets.length, 0);
  const counts = overflow ? leadCounts(list) : null;
  const onlyPlanClients = (o) => ({ ...o, clients: o.clients.filter((c) => clients.includes(c.tag)) });
  const withRule = (a) => onlyPlanClients(overflowVerdicts(a, counts, overflow.limit, overflow.applyOverflow));
  return {
    ...head,
    start: verdictsOf(before, clients),
    end,
    ...(counts ? { overflow: { start: withRule(before), end: withRule(after) } } : {}),
    steps: out,
    totals: {
      steps: out.length,
      clients: clients.length,
      stepsWithNewGaps: out.filter((s) => s.newUnreceived.length > 0).length,
      stepsWithNewClashes: out.filter((s) => s.newClashes.length > 0).length,
      mostNewGaps: out.reduce((n, s) => Math.max(n, gapCount(s)), 0),
      newGapsAtEnd: gapCount(last),
      newClashesAtEnd: last.newClashes.length,
      pickAtEnd: end.filter((v) => v.blocked === null).length,
      blockedAtEnd: end.filter((v) => v.blocked !== null).length,
      mostPickedAtEnd: end.reduce((n, v) => Math.max(n, v.picked), 0),
    },
  };
}

// ── The overflow rule (--overflow) ──────────────────────────────────────────
//
// The rule itself (applyOverflow, scripts/lib/campaign-overflow.mjs) is loaded
// only when --overflow asks for it, as the key reader is loaded only for a
// live read, and handed to these functions.

/** --overflow's limit when it names none: the cap's default (DEFAULT_CAP_LIMIT, scripts/lib/campaign-cap.mjs; the test checks they agree). */
export const OVERFLOW_DEFAULT_LIMIT = 50_000;

/**
 * Each campaign's lead count as a campaign list gives it: install#id -> the
 * row's "leads", else Bison's total_leads (left out when it has neither).
 * Rows are read as campaignRows reads them. Pure.
 *
 * @param {unknown} list
 * @returns {Map<string, unknown>}
 */
export function leadCounts(list) {
  const out = new Map();
  for (const r of Array.isArray(list) ? list : []) {
    if (r === null || typeof r !== "object" || Array.isArray(r)) continue;
    const install = normInstall([r.inst, r.instance_url].find((v) => typeof v === "string" && v.trim()) ?? "");
    const rawId = r.cid ?? r.id;
    const id = typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : "";
    const leads = r.leads ?? r.total_leads;
    if (install && id && leads !== undefined && leads !== null && !out.has(`${install}#${id}`)) out.set(`${install}#${id}`, leads);
  }
  return out;
}

/**
 * An id as the overflow rule compares it: a Bison id as it is; a campaign a
 * plan creates (new-0001, …) above every numeric id of its install, in the
 * order made (for the comparison only). Pure.
 *
 * @param {string} id
 * @param {string[]} installIds  every id of the install
 */
function comparableId(id, installIds) {
  if (/^\d+$/.test(id)) return id;
  const m = /^new-(\d+)$/.exec(id);
  if (!m) return id;
  const top = installIds.filter((x) => /^\d+$/.test(x)).reduce((a, x) => (BigInt(x) > a ? BigInt(x) : a), BigInt(0));
  return String(top + BigInt(m[1]));
}

/**
 * Each client's autopick verdict with the overflow rule (applyOverflow over
 * each install's plan, by the names as auditInstall reads them): what it
 * decides (the winner and the others, why), the clashes it cannot decide
 * (why), the verdict, and whether the verdict differs from the audit's own.
 * A planned campaign (new-…) with no count reads 0 leads. Pure.
 *
 * @param {ReturnType<typeof audit>} report
 * @param {Map<string, unknown>} leadsOf  leadCounts
 * @param {number} limit
 * @param {Function} applyOverflow  scripts/lib/campaign-overflow.mjs's
 */
export function overflowVerdicts(report, leadsOf, limit, applyOverflow) {
  const clients = report.clients.map((cl) => {
    const decisions = [];
    const undecided = [];
    const receiving = [];
    const left = [];
    for (const x of cl.installs) {
      const ids = x.campaigns.map((k) => k.id);
      const copies = x.campaigns.map((k) => ({ name: k.name }));
      const plan = applyOverflow(routingPlan(copies, x.readAs), (_c, i) => {
        const k = x.campaigns[i];
        const leads = leadsOf.get(`${x.install}#${k.id}`) ?? (/^new-\d+$/.test(k.id) ? 0 : undefined);
        return { id: comparableId(k.id, ids), status: k.status, leads };
      }, limit);
      for (const d of plan.overflow ?? []) {
        decisions.push({
          install: x.install, role: d.role, label: bucketLabel(d.role, x.readAs), buckets: d.buckets,
          winner: brief(x.campaigns[d.winner]), losers: d.losers.map((i) => brief(x.campaigns[i])), why: d.why,
        });
      }
      for (const k of plan.clashes) {
        const label = bucketLabel(k.role, x.readAs);
        const members = k.campaigns.map((c) => x.campaigns[copies.indexOf(c)]);
        undecided.push({ install: x.install, role: k.role, label, campaigns: members.map(brief), why: k.why ?? "",
          message: `${k.campaigns.length} ${label} campaigns on ${x.install} (the overflow rule could not decide: ${k.why ?? ""})` });
      }
      plan.entries.forEach((e, i) => {
        if (e.covers.length > 0) receiving.push({ install: x.install, ...brief(x.campaigns[i]) });
        else if (e.lost) left.push({ install: x.install, ...brief(x.campaigns[i]), why: `${bucketLabel(e.role, x.readAs)} leads go to #${x.campaigns[e.lost.winner].id}: ${e.lost.why}` });
        else left.push({ install: x.install, ...brief(x.campaigns[i]), why: x.left.find((l) => l.id === x.campaigns[i].id && l.name === x.campaigns[i].name)?.why ?? "" });
      });
    }
    const blocked = undecided.length > 0
      ? `${undecided[0].message}${moreLikeIt(undecided.length)}, so tick the ones to use`
      : receiving.length === 0
        ? `none of ${cl.tag}'s campaigns can take a lead (left out: ${left.map((l) => `${l.name} on ${l.install}, ${l.why}`).join("; ")})`
        : null;
    // The verdict changes when the client goes from blocked to picking (or back), or picks other campaigns; a client
    // still blocked whose message only gains the rule's reason is not a change (the rollout list).
    const pickedKeys = (list) => list.map((p) => `${p.install}#${p.id}`).sort().join(",");
    return {
      tag: cl.tag, blocked, picked: blocked === null ? receiving : [], left, decisions, undecided,
      changed: (blocked === null) !== (cl.autopick.blocked === null) || (blocked === null && pickedKeys(receiving) !== pickedKeys(cl.autopick.picked)),
      unblocked: cl.autopick.blocked !== null && blocked === null,
    };
  });
  return {
    limit,
    clients,
    totals: {
      decided: clients.reduce((n, c) => n + c.decisions.length, 0),
      undecided: clients.reduce((n, c) => n + c.undecided.length, 0),
      changed: clients.filter((c) => c.changed).length,
      unblocked: clients.filter((c) => c.unblocked).length,
    },
  };
}

/**
 * The overflow section of the text (renderText and renderPlanText add it when
 * the report carries one). Pure.
 *
 * @param {ReturnType<typeof overflowVerdicts>} o
 * @param {(s?: string) => void} say
 * @param {string} [title]
 */
function renderOverflow(o, say, title = "WITH THE OVERFLOW RULE") {
  const fmtN = (n) => Number(n).toLocaleString("en-US");
  say();
  say(`${title} (--overflow, the cap's limit ${fmtN(o.limit)})`);
  say(`  duplicates decided: ${o.totals.decided}; not decided: ${o.totals.undecided}; clients whose verdict changes: ${o.totals.changed}` +
    ` (${o.totals.unblocked} no longer blocked)`);
  const changed = o.clients.filter((c) => c.changed || c.decisions.length || c.undecided.length);
  if (changed.length === 0) say("  no client has a duplicate the rule reads");
  for (const c of changed) {
    say(`  ${c.tag}: ${c.blocked !== null ? `blocked: ${c.blocked}` : `picks ${plural(c.picked.length, "campaign")} on ${plural(new Set(c.picked.map((p) => p.install)).size, "install")}`}`
      + `${c.changed ? "" : " (as without the rule)"}`);
    for (const d of c.decisions) {
      say(`    ${d.label} on ${d.install}: ${idText(d.winner)} ${d.winner.name} (${d.winner.status || "?"}) takes the leads, `
        + `not ${d.losers.map((l) => `${idText(l)} ${l.name} (${l.status || "?"})`).join(", ")}: ${d.why}`);
    }
    for (const u of c.undecided) say(`    not decided: ${u.label} on ${u.install} (${u.campaigns.map(idText).join(", ")}): ${u.why}`);
  }
}

// ── Text ─────────────────────────────────────────────────────────────────────

const plural = (n, word, words = `${word}s`) => `${n} ${n === 1 ? word : words}`;
const idText = (c) => `#${c.id || "?"}`;
const sideText = (side) => (side ? SIDE_WORD[side] : "side unknown");
const readsText = (reads, side) => reads.map((r) => (side ? bucketLabel(r.role, r.side) : `${bucketLabel(r.role, r.side)} if ${SIDE_WORD[r.side]}`)).join(", ");
const widest = (values, min = 0) => values.reduce((w, v) => Math.max(w, String(v).length), min);

/**
 * The report as plain text, for people: the summary, the step-0 list, then
 * each client. Pure.
 *
 * @param {ReturnType<typeof audit>} report
 * @returns {string}
 */
export function renderText(report) {
  const out = [];
  const say = (s = "") => out.push(s);
  const c = report.counts;
  const row = (label, value) => say(`  ${label.padEnd(36)}${value}`);

  say("ESP routing name audit, TASK-5B Step 2 (read-only)");
  say(`Campaigns: ${report.source ?? "(source not given)"}${report.at ? `, read ${report.at}` : ""}`);
  say(`Clients: ${report.tags ? report.tags.join(", ") : "every client"}`);
  say();
  say("SUMMARY");
  row("campaign rows read", `${c.rows}${c.duplicates || c.unreadable ? ` (left out besides: ${plural(c.duplicates, "duplicate")}, ${plural(c.unreadable, "unreadable row")})` : ""}`);
  row(report.tags ? "rows of these clients" : "rows of every client",
    `${c.inScope}: ${c.archived} archived, ${c.nurture} Nurture${report.tags ? "" : `, ${c.untagged} with no client tag`}`);
  row("live main campaigns", `${c.mains}, of ${plural(c.clients, "client")} on ${plural(c.clientInstalls, "client install")}`);
  row("read differently by the new rules", `${c.changed}`);
  row("names of the new set (step 0)", `${c.newSet}${report.tags ? "" : ` (and ${c.untaggedNewSet} with no client tag)`}`);
  row("new autopick", `picks for ${plural(c.pick, "client")}; blocked by a clash: ${c.blockedByClash}; nothing to pick: ${c.nothingToPick}`);
  row("today's autopick", `picks for ${plural(c.todayPick, "client")}; blocked by a clash: ${c.todayBlocked}`);
  row("lead buckets nobody takes", `${c.unreceived}, on ${plural(c.installsWithGaps, "client install")}`);
  row("campaigns the new rules leave out", `${c.left} (they take no lead)`);

  say();
  say(`STEP 0: LIVE MAIN CAMPAIGNS WHOSE NAME ALREADY READS AS THE NEW SET (${report.newSetNames.length})`);
  say("  Commit A routes a batch that names one of these (and whose campaigns carry buckets)");
  say("  by its campaign names, and cancels a refill, swap or bounce re-push batch that names");
  say("  one. Rename each, or accept that, before A ships.");
  if (report.newSetNames.length === 0) say("  none");
  const tagW = widest(report.newSetNames.map((n) => n.tag));
  const whereW = widest(report.newSetNames.map((n) => `${n.install} (${sideText(n.side)})`));
  const idW = widest(report.newSetNames.map(idText));
  for (const n of report.newSetNames) {
    say(`  ${n.tag.padEnd(tagW)}  ${`${n.install} (${sideText(n.side)})`.padEnd(whereW)}  ${idText(n).padEnd(idW)}  ${(n.status || "?").padEnd(9)}  `
      + `reads as ${readsText(n.reads, n.side)}: ${n.name}`);
  }

  if (!report.tags) {
    say();
    say(`CAMPAIGNS WITH NO CLIENT TAG WHOSE NAME READS AS THE NEW SET (${report.untaggedNewSetNames.length})`);
    say("  No \"TAG:\" before the name, so no automated push names one; a push that ticks one");
    say("  by hand is routed by its campaign names under commit A.");
    if (report.untaggedNewSetNames.length === 0) say("  none");
    for (const n of report.untaggedNewSetNames) {
      say(`  ${n.install} (${sideText(n.side)})  ${idText(n)}  ${n.status || "?"}  reads as ${readsText(n.reads, n.side)}: ${n.name}`);
    }
  }

  if (report.missingTags.length) {
    say();
    say(`NOT FOUND: no live main campaign of ${report.missingTags.join(", ")}`);
  }

  say();
  say(`CLIENTS (${report.clients.length})`);
  for (const cl of report.clients) {
    const mains = cl.installs.reduce((n, x) => n + x.campaigns.length, 0);
    const pickedOn = new Set(cl.autopick.picked.map((p) => p.install)).size;
    say();
    say(`${cl.tag}: ${plural(mains, "live main campaign")} on ${plural(cl.installs.length, "install")}`);
    say(`  new autopick:     ${cl.autopick.blocked !== null ? `blocked: ${cl.autopick.blocked}`
      : `picks ${plural(cl.autopick.picked.length, "campaign")} on ${plural(pickedOn, "install")}${cl.autopick.left.length ? `, leaves out ${cl.autopick.left.length}` : ""}`}`);
    say(`  today's autopick: ${cl.today.blocked !== null ? `blocked: ${cl.today.blocked}` : `picks ${plural(mains, "campaign")} on ${plural(cl.installs.length, "install")}`}`);
    for (const note of cl.notes) say(`  note: ${note}`);
    for (const x of cl.installs) {
      say();
      say(`  ${x.install}: ${x.side ? SIDE_WORD[x.side] : "side unknown, read as B2B"}${x.group !== null ? `, group ${x.group}` : ""}`);
      const idW2 = widest(x.campaigns.map(idText), 4);
      say(`      ${"id".padEnd(idW2)}  ${"status".padEnd(10)}${"today".padEnd(15)}${"new".padEnd(21)}${"note".padEnd(18)}name`);
      for (const k of x.campaigns) {
        const today = k.today ?? "none->default";
        const now = k.named === null ? `none->${k.role}` : k.role;
        const note = [k.changed ? "changed" : "", k.newSet ? "new set" : ""].filter(Boolean).join(", ");
        say(`      ${idText(k).padEnd(idW2)}  ${(k.status || "?").padEnd(10)}${today.padEnd(15)}${now.padEnd(21)}${note.padEnd(18)}${k.name}`);
      }
      say("    who takes each lead bucket under the new rules:");
      const labelW = widest(x.buckets.map((b) => b.label));
      for (const b of x.buckets) {
        const who = b.campaigns.length === 0 ? NOBODY
          : `${b.campaigns.map((k) => `${idText(k)} ${k.name}${k.named === null ? " (names no bucket)" : ""}`).join("; ")}`
            + `${b.via === "catch-all" ? " [old catch-all]" : ""}${b.campaigns.length > 1 ? " <- CLASH" : ""}`;
        say(`      ${b.label.padEnd(labelW)}  ${who}`);
      }
      for (const k of x.clashes) {
        say(`    CLASH: ${k.message} (${k.campaigns.map((m) => `${idText(m)} ${m.status || "?"}`).join(", ")}), `
          + `over ${k.buckets.map((b) => bucketLabel(b, x.readAs)).join(", ")}`);
      }
      for (const l of x.left) {
        const by = l.takenBy.map((t) => `${t.label}: ${t.campaigns.map(idText).join(", ")}`).join("; ");
        say(`    left out: ${idText(l)} ${l.name}: ${l.why}${by ? ` (${by})` : ""}`);
      }
      for (const k of x.today.clashes) {
        say(`    today's clash: ${k.message} (${k.campaigns.map(idText).join(", ")})`);
      }
    }
  }
  if (report.overflow) renderOverflow(report.overflow, say);
  return `${out.join("\n")}\n`;
}

/**
 * The plan's report (planReport) as plain text, for people: the plan and the
 * summary, then each step (its rows, who takes each lead bucket on the client
 * installs it touched, and its new gaps and clashes), then each plan client's
 * autopick verdict at the start and at the end. When the plan does not match
 * the campaign list: its problems, and nothing else. Pure.
 *
 * @param {ReturnType<typeof planReport>} report
 * @returns {string}
 */
export function renderPlanText(report) {
  const out = [];
  const say = (s = "") => out.push(s);
  const p = report.plan;
  const row = (label, value) => say(`  ${label.padEnd(36)}${value}`);
  const ids = (list) => list.map(idText).join(", ");

  say("ESP routing name audit, TASK-5B Step 2: Reply Router's planned changes (read-only)");
  say(`Campaigns: ${report.source ?? "(source not given)"}${report.at ? `, read ${report.at}` : ""}`);
  say(`Plan: ${p.file ?? "(file not given)"}: ${plural(p.rows, "row")} (${plural(p.renames, "rename")}, ${plural(p.creates, "create")})`
    + (report.ok ? ` in ${plural(p.steps, "step")}, grouped by ${p.groupedBy.join(" and ")}` : ""));
  say(`Clients: ${report.tags ? report.tags.join(", ") : "every client of the plan"}${p.otherClients ? ` (${plural(p.otherClients, "row")} of other clients left out)` : ""}`);
  if (!report.ok) {
    say();
    say(`THE PLAN DOES NOT MATCH THE CAMPAIGN LIST (${plural(report.problems.length, "problem")}), SO NOTHING WAS SIMULATED`);
    for (const problem of report.problems) say(`  ${problem}`);
    return `${out.join("\n")}\n`;
  }

  const t = report.totals;
  say();
  say("SUMMARY");
  row("steps", `${t.steps}, for ${plural(t.clients, "client")}`);
  row("steps that open a gap", `${t.stepsWithNewGaps} (at most ${plural(t.mostNewGaps, "lead bucket")} nobody takes at once)`);
  row("steps that open a clash", `${t.stepsWithNewClashes}`);
  row("still open at the end", `${plural(t.newGapsAtEnd, "lead bucket")} nobody takes, ${plural(t.newClashesAtEnd, "clash", "clashes")}`);
  row("new autopick at the end", `picks for ${plural(t.pickAtEnd, "client")} (at most ${plural(t.mostPickedAtEnd, "campaign")}); blocked: ${t.blockedAtEnd}`);
  say("  A gap or a clash here is one the starting list did not have.");

  for (const s of report.steps) {
    say();
    say(`STEP ${s.n} OF ${t.steps}: ${s.label} (${plural(s.rows.length, "row")})`);
    for (const r of s.rows) {
      say(r.action === "rename"
        ? `  rename  ${r.client} on ${r.install} ${idText(r)} (${r.status || "?"}): ${r.from} -> ${r.to}`
        : `  create  ${r.client} on ${r.install} ${idText(r)} (${r.status}): ${r.to}`);
    }
    for (const o of s.touched) {
      const where = `${o.tag} on ${o.install} (${o.side ? SIDE_WORD[o.side] : "side unknown, read as B2B"})`;
      if (o.buckets === null) {
        say(`  ${where}: no live main campaign after this step`);
        continue;
      }
      say(`  ${where} after this step:`);
      const labelW = widest(o.buckets.map((b) => b.label));
      for (const b of o.buckets) {
        const who = b.campaigns.length === 0 ? NOBODY
          : `${b.campaigns.map((k) => `${idText(k)} ${k.name}`).join("; ")}${b.via === "catch-all" ? " [old catch-all]" : ""}${b.campaigns.length > 1 ? " <- CLASH" : ""}`;
        say(`      ${b.label.padEnd(labelW)}  ${who}`);
      }
      for (const l of o.left) say(`      left out: ${idText(l)} ${l.name}: ${l.why}`);
    }
    if (s.newUnreceived.length === 0 && s.newClashes.length === 0) say("  no new gap and no new clash");
    for (const g of s.newUnreceived) say(`  NEW GAP: ${g.tag} on ${g.install}: nobody takes ${g.labels.join(", ")}`);
    for (const k of s.newClashes) say(`  NEW CLASH: ${k.tag}: ${k.message} (${ids(k.campaigns)}), over ${k.labels.join(", ")}`);
  }

  say();
  say("EACH CLIENT'S NEW AUTOPICK, AT THE START AND AT THE END");
  const verdict = (v) => (v.blocked !== null ? `blocked: ${v.blocked}`
    : `picks ${plural(v.picked, "campaign")} on ${plural(v.installs, "install")}${v.left ? `, leaves out ${v.left}` : ""}`);
  for (const [i, v] of report.end.entries()) {
    say(`  ${v.tag}`);
    say(`    at the start: ${verdict(report.start[i])}`);
    say(`    at the end:   ${verdict(v)}`);
  }
  if (report.overflow) {
    renderOverflow(report.overflow.start, say, "AT THE START, WITH THE OVERFLOW RULE");
    renderOverflow(report.overflow.end, say, "AT THE END, WITH THE OVERFLOW RULE");
  }
  return `${out.join("\n")}\n`;
}

// ── Input ────────────────────────────────────────────────────────────────────

/**
 * The command line: { fromFile, tags, json, help, planned } or { error }.
 * --from-file, --tag and --planned take "=value" or the next argument; tags
 * are upper-cased, and several --tag options add up.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    fromFile: /** @type {string | null} */ (null), tags: /** @type {string[] | null} */ (null), json: false, help: false,
    planned: /** @type {string | null} */ (null),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
      continue;
    }
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(a);
    if (!m) return { error: `unknown argument ${a}` };
    const [, name, inline] = m;
    if (name === "json") {
      if (inline !== undefined) return { error: "--json takes no value" };
      opts.json = true;
      continue;
    }
    if (name === "overflow") {
      // Only when given (the options without it are as they always were); never takes the next argument.
      if (inline !== undefined && !/^\d+$/.test(inline.trim().replace(/_/g, ""))) return { error: "--overflow takes the cap's limit, a whole number" };
      const limit = inline === undefined ? OVERFLOW_DEFAULT_LIMIT : Number(inline.trim().replace(/_/g, ""));
      if (!Number.isSafeInteger(limit) || limit < 1) return { error: "--overflow takes the cap's limit, a whole number" };
      Object.assign(opts, { overflow: limit });
      continue;
    }
    if (name !== "from-file" && name !== "tag" && name !== "planned") return { error: `unknown option --${name}` };
    const v = inline ?? argv[++i];
    if (v === undefined || v.trim() === "" || (inline === undefined && v.startsWith("--"))) return { error: `--${name} needs a value` };
    if (name === "from-file") {
      if (opts.fromFile !== null) return { error: "--from-file given twice" };
      opts.fromFile = v;
    } else if (name === "planned") {
      if (opts.planned !== null) return { error: "--planned given twice" };
      opts.planned = v;
    } else {
      const tags = v.split(",").map((t) => t.trim().toUpperCase()).filter(Boolean);
      if (!tags.length) return { error: "--tag needs a client tag" };
      opts.tags = [...new Set([...(opts.tags ?? []), ...tags])];
    }
  }
  return opts;
}

/**
 * A campaign file's text, read: { campaigns, at }. It must be a JSON object
 * with a "campaigns" list; "at" (when the list was read) is kept when it is
 * text. A broken file is refused without quoting it.
 *
 * @param {string} text
 * @returns {{ campaigns: unknown[], at: string | null }}
 */
export function campaignsFromFile(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.campaigns)) {
    throw new Error('expected a JSON object {"campaigns": [{"inst", "cid", "name", "status"}, …]}');
  }
  return { campaigns: parsed.campaigns, at: typeof parsed.at === "string" && parsed.at.trim() ? parsed.at.trim() : null };
}

/** The text with every key in it replaced by "<key>", so an error never prints one. */
export function redact(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) if (typeof s === "string" && s) out = out.split(s).join("<key>");
  return out;
}

/**
 * Every campaign of every install, read from Bison with listInstallCampaigns
 * (GET /api/campaigns, every page, or a throw): the installs of the two Bison
 * groups, then any other install the keys name. A group install with no key
 * stops the read before any request; an install that cannot be read stops
 * it too. An error never carries a key. Read-only.
 *
 * @param {{ keys: Record<string, unknown>, fetchFn?: typeof fetch, sleep?: (ms: number) => Promise<void>, gapMs?: number,
 *           log?: (message: string) => void }} p
 * @returns {Promise<any[]>}  Bison's campaign rows, each with its instance_url
 */
export async function readLiveCampaigns({ keys, fetchFn, sleep, gapMs, log = () => {} }) {
  const keyOf = new Map();
  for (const [domain, key] of Object.entries(keys !== null && typeof keys === "object" ? keys : {})) {
    const install = normInstall(domain);
    const k = typeof key === "string" ? key.trim() : "";
    if (install && k) keyOf.set(install, k);
  }
  const installs = [...GROUP_INSTALLS, ...[...keyOf.keys()].filter((i) => !GROUP_INSTALLS.includes(i)).sort(textOrder)];
  const missing = installs.filter((i) => !keyOf.has(i));
  if (missing.length) throw new Error(`EMAILBISON_KEYS has no key for ${missing.join(", ")}: the audit would miss its campaigns`);
  const secrets = [...keyOf.values()];
  const rows = [];
  for (const install of installs) {
    log(`reading the campaigns of ${install}`);
    let list;
    try {
      list = await listInstallCampaigns(install, keyOf.get(install), { fetchFn, sleep, gapMs });
    } catch (e) {
      throw new Error(redact(e instanceof Error ? e.message : String(e), secrets));
    }
    for (const r of list) rows.push(r);
  }
  return rows;
}

// ── The run ──────────────────────────────────────────────────────────────────

function die(message) {
  console.error(`report-esp-routing: ${message}`);
  process.exit(1);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if ("error" in opts) die(`${opts.error}\n${USAGE}`);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  // The plan is read first, so a broken one stops the run before any read of Bison.
  let plan = null;
  if (opts.planned !== null) {
    let text;
    try {
      text = fs.readFileSync(opts.planned, "utf8");
    } catch (e) {
      die(`cannot read ${opts.planned} (${e?.code ?? "error"})`);
    }
    try {
      plan = parsePlan(text);
    } catch (e) {
      die(`${opts.planned}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  let list;
  let at;
  let source;
  if (opts.fromFile !== null) {
    let text;
    try {
      text = fs.readFileSync(opts.fromFile, "utf8");
    } catch (e) {
      die(`cannot read ${opts.fromFile} (${e?.code ?? "error"})`);
    }
    try {
      ({ campaigns: list, at } = campaignsFromFile(text));
    } catch (e) {
      die(`${opts.fromFile}: ${e instanceof Error ? e.message : String(e)}`);
    }
    source = `file ${opts.fromFile}`;
  } else {
    // Loaded only here: --from-file and the tests never need the key reader.
    const { bisonKeys } = await import("./lib/bounce-recovery-bison.mjs");
    let keys;
    try {
      keys = bisonKeys();
    } catch (e) {
      die(e instanceof Error ? e.message : "EMAILBISON_KEYS cannot be read");
    }
    if (!Object.keys(keys).length) die("EMAILBISON_KEYS is required (or --from-file=<path>)");
    at = new Date().toISOString();
    list = await readLiveCampaigns({ keys, log: (m) => console.error(m) });
    source = "Bison, every page of every install";
  }
  // The overflow rule, loaded only when asked for.
  const overflow = opts.overflow ? { limit: opts.overflow, applyOverflow: (await import("./lib/campaign-overflow.mjs")).applyOverflow } : null;
  if (plan !== null) {
    const report = planReport(list, plan, { tags: opts.tags, at, source, file: opts.planned, overflow });
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderPlanText(report));
    if (!report.ok) {
      // An exit code rather than process.exit, so the report on stdout is written out in full first.
      console.error(`report-esp-routing: the plan does not match the campaign list (${plural(report.problems.length, "problem")}), so nothing was simulated`);
      process.exitCode = 1;
    }
    return;
  }
  const base = audit(list, { tags: opts.tags, at, source });
  const report = overflow ? { ...base, overflow: overflowVerdicts(base, leadCounts(list), overflow.limit, overflow.applyOverflow) } : base;
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
}

// Run only as a script: the test imports the rules above.
const IS_MAIN = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (IS_MAIN) {
  main().catch((e) => die(e instanceof Error ? e.message : String(e)));
}
