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
//   node --env-file=.env.local scripts/report-esp-routing.mjs [--tag=ABC[,XYZ]] [--json]
//   node scripts/report-esp-routing.mjs --from-file=<path> [--tag=ABC[,XYZ]] [--json]
//
// --from-file  read the campaigns from a file instead of Bison (offline):
//                {"at": "<when they were read>",
//                 "campaigns": [{"inst": "app.example.com", "cid": "123",
//                                "name": "TAG: Outlook (X Client)", "status": "active"}, …]}
//              ("at" is optional; Bison's own rows, with instance_url and id,
//              are read too).
// --tag        only these clients. A client's tag is the text before the first
//              ":" of its campaign names (campaignTag, scripts/lib/push-attach.mjs).
// --json       the report as JSON, for machines; plain text otherwise.
//
// TODO (§7 step 3): --planned, which applies Reply Router's renames and new
// campaigns one step at a time and audits the names after each step. It needs
// his written procedure (§7 step 4), which does not exist yet; the option is
// refused until then.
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
import { BISON_GROUPS, installRole } from "./lib/bison-groups.mjs";
import { isNurtureName } from "./lib/campaign-cap-trim.mjs";
import { listInstallCampaigns, normInstall } from "./lib/campaign-refill.mjs";
import {
  LEAD_BUCKETS, NEW_ONLY_BUCKETS, bucketLabel, isNewOnlyName, legacyBucketFromName, receivers, routingPlan, suggestBucketFromName,
} from "./lib/esp-bucket.mjs";
import { campaignTag } from "./lib/push-attach.mjs";

export const USAGE = `Usage:
  node --env-file=.env.local scripts/report-esp-routing.mjs [--tag=ABC[,XYZ]] [--json]
  node scripts/report-esp-routing.mjs --from-file=<path> [--tag=ABC[,XYZ]] [--json]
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
  return `${out.join("\n")}\n`;
}

// ── Input ────────────────────────────────────────────────────────────────────

/**
 * The command line: { fromFile, tags, json, help } or { error }. --from-file
 * and --tag take "=value" or the next argument; tags are upper-cased, and
 * several --tag options add up. --planned is refused (not built yet).
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { fromFile: /** @type {string | null} */ (null), tags: /** @type {string[] | null} */ (null), json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
      continue;
    }
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(a);
    if (!m) return { error: `unknown argument ${a}` };
    const [, name, inline] = m;
    if (name === "planned") {
      return { error: "--planned is not built yet: it needs Reply Router's written procedure (the routing design, §7 step 4)" };
    }
    if (name === "json") {
      if (inline !== undefined) return { error: "--json takes no value" };
      opts.json = true;
      continue;
    }
    if (name !== "from-file" && name !== "tag") return { error: `unknown option --${name}` };
    const v = inline ?? argv[++i];
    if (v === undefined || v.trim() === "" || (inline === undefined && v.startsWith("--"))) return { error: `--${name} needs a value` };
    if (name === "from-file") {
      if (opts.fromFile !== null) return { error: "--from-file given twice" };
      opts.fromFile = v;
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
  const report = audit(list, { tags: opts.tags, at, source });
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
