#!/usr/bin/env node
// sync-clients-from-sheet.mjs — mirror the client list into client_tags.
//
// THE CLIENT LIST (2026-12-04): the "Onboarding Form Responses" tab of the onboarding workbook
// (CLIENT_TRACKER_SHEET_ID), the sheet every platform uses. Its clients, statuses, types and names are
// the only ones written; the GMaps Scraper app reads the same tab the same way, so both hold the same
// clients under the same tags. The merge is scripts/lib/onboarding-roster.mjs, shared with "Sync with
// sheet" (src/app/api/clients/sync-sheet/route.ts). The "Client Tracker" tab is no longer read: its
// split of "AB&CD" into AB and CD made clients no other platform has, and it left clients that are only
// on the onboarding tab out of the list.
//
// Bison groups. Sheet (CLIENTS_SHEET_ID, "Sheet1"): header row
//   "B2B #1 (OutboundHero) & B2C #1 (CleaningOutbound)"  -> group 1 tags (col A)
//   "B2B #2 (FacilityReach) & B2C #2 (OutboundClean)"    -> group 2 tags (col B)
// Each subsequent row's cell is ONE client tag. group -> instance pair:
//   group 1: b2b app.outboundhero.co     / b2c personal.cleaningoutbound.com
//   group 2: b2b app.facilityreach.com   / b2c personal.outboundclean.com
// It gives a group only to a client the onboarding tab lists. A second tab may carry an owner keyed by
// tag; merged in the same way.
//
// Auth reuses the taxonomy sync's service-account JWT + private_key sanitizer.
//
// GROUPS (2026-11-18): the tracker's "Groups" tab (ONBOARDING_SHEET_ID, the tab
// the team keeps current and the "Sync groups" button reads) decides the group of
// every listed client; Sheet1 only fills clients the tab does not list. Sheet1
// had drifted — CCGNWA and CCHS were group 2 there but group 1 in the tab and in
// Bison — and every run of this cron put the old group back.
//
// CHURN DATES (2026-11-20, migration 132): the Groups tab is read with raw
// values (GROUPS_TAB_RENDER: a date cell comes as a day number, whatever the
// sheet shows), and each good read also records, in the same transaction as
// the group writes, which clients the tab lists and the Churn Date cell of
// each one it lists (recordGroupsTab in scripts/lib/bison-groups.mjs). A client
// the tab does not list, or whose churn date is within 15 days, cannot receive
// shared leads or top-up pulls. A tab that cannot be read records nothing, so
// the last good read stands.
//
// A run that would remove more than 25 clients is refused (MAX_REMOVALS): a damaged or half-read
// onboarding tab must not empty the list. --max-removals=N allows N when they really left the tab.
//
// Env: GOOGLE_SERVICE_ACCOUNT_B64, CLIENTS_SHEET_ID, CLIENT_TRACKER_SHEET_ID (the onboarding workbook;
//      falls back to ONBOARDING_SHEET_ID, then the known workbook), DATABASE_URL,
//      ONBOARDING_SHEET_ID (optional; the Groups tab's workbook, defaults to the same one)
// Usage:
//   node scripts/sync-clients-from-sheet.mjs [--max-removals=N]
//   node scripts/sync-clients-from-sheet.mjs --dry-run   (writes nothing; also prints the clients a real
//     run would add and remove, the names, statuses and types it would change, the group changes, the
//     churn dates, the non-answers, the unreadable churn cells, the tags listed twice, and every Active
//     or Healthy client the Groups tab does not list)
// scripts/test-churn-dates.mjs runs main() with the sheets stubbed and its own database client;
// scripts/test-onboarding-roster.mjs the merge and the client list.

import crypto from "node:crypto";
import pg from "pg";
import {
  BISON_GROUPS, GROUPS_TAB_GID, GROUPS_TAB_RENDER, ONBOARDING_SHEET_DEFAULT, churnReport, groupsTabA1, isActiveStatus,
  lockClientTagsSync, parseGroupsTab, recordGroupsTab,
} from "./lib/bison-groups.mjs";
import {
  ONBOARDING_RANGE, buildClientList, maxRemovalsFrom, parseOnboardingRoster, removals, tooManyRemovalsMessage,
} from "./lib/onboarding-roster.mjs";

const DRY = process.argv.includes("--dry-run");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Group -> instance pair. Bare domains (match bisonAuthFor / EMAILBISON_KEYS keys).
const GROUPS = BISON_GROUPS;

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
      aud: sa.token_uri,
      iat: now,
      exp: now + 3600,
    })
  );
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const jwt = `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;
  const res = await fetch(sa.token_uri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!res.ok) throw new Error(`token exchange failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).access_token;
}

async function sheetsGet(token, path) {
  const backoffMs = [2000, 8000, 30000];
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 403) throw new Error("403 from Google Sheets — share the sheet with the service account email (Viewer is enough).");
    if ((res.status === 429 || res.status >= 500) && attempt < backoffMs.length) {
      console.warn(`  Sheets API HTTP ${res.status}, retrying in ${backoffMs[attempt] / 1000}s…`);
      await sleep(backoffMs[attempt]);
      continue;
    }
    if (!res.ok) throw new Error(`Sheets API HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
}

// --max-removals=N: a run may remove up to N clients (else CLIENT_SYNC_MAX_REMOVALS, else MAX_REMOVALS).
const MAX_REMOVALS_ARG = process.argv.map((a) => /^--max-removals=(\d+)$/.exec(a)).find(Boolean)?.[1] ?? null;

/** The database for one run (the test hands in a client of its own). */
async function connectDb(env) {
  const db = new pg.Client({ connectionString: env.DATABASE_URL });
  await db.connect();
  return db;
}

/** Tag and cell, for the dry run's lists. */
const cellList = (xs) => xs.map((x) => `${x.tag} ${JSON.stringify(x.cell ?? "")}`).join(", ") || "none";

/**
 * One run. env: the environment (GOOGLE_SERVICE_ACCOUNT_B64, the sheet ids,
 * DATABASE_URL); dry: --dry-run; connect(env): the database client, which
 * gets "begin", "commit", "rollback" and end() as from pg; maxRemovals: how
 * many clients one run may remove (--max-removals=N).
 */
export async function main({ env = process.env, dry = DRY, connect = connectDb, maxRemovals = maxRemovalsFrom(env, MAX_REMOVALS_ARG) } = {}) {
  const saB64 = env.GOOGLE_SERVICE_ACCOUNT_B64;
  const sheetId = env.CLIENTS_SHEET_ID;
  if (!saB64 || !sheetId) throw new Error("GOOGLE_SERVICE_ACCOUNT_B64 and CLIENTS_SHEET_ID must be set.");
  const rawJson = Buffer.from(saB64, "base64").toString("utf8").trim();
  let sa;
  try {
    sa = JSON.parse(rawJson);
  } catch {
    sa = JSON.parse(
      rawJson.replace(/("private_key"\s*:\s*")([\s\S]*?)("\s*[,}])/, (_, open, key, close) =>
        open + key.replace(/\r/g, "").replace(/\n/g, "\\n") + close)
    );
  }
  console.log(`service account: ${sa.client_email}`);
  const token = await getAccessToken(sa);

  // ── The client list: the onboarding tab (scripts/lib/onboarding-roster.mjs) ──
  // Required: a run that cannot read it, or finds no clients on it, writes nothing.
  const onboardingSheetId = env.CLIENT_TRACKER_SHEET_ID || env.ONBOARDING_SHEET_ID || ONBOARDING_SHEET_DEFAULT;
  const ob = await sheetsGet(token, `${onboardingSheetId}/values/${encodeURIComponent(ONBOARDING_RANGE)}`);
  const roster = parseOnboardingRoster(ob.values ?? []);
  if (roster.error) throw new Error(`${roster.error} Nothing was written.`);
  console.log(
    `Onboarding tab: ${roster.clients.size} clients` +
    `${roster.twice.length ? ` (on more than one row, the later row taken: ${roster.twice.join(", ")})` : ""}` +
    `${roster.nameColumn ? "" : "; it has no Company Name column, so every name is the tag"}.`
  );

  // Sheet1: two columns of tags (group 1 = A, group 2 = B), for the Bison group of listed clients.
  const grid = await sheetsGet(token, `${sheetId}/values/${encodeURIComponent("Sheet1!A1:B400")}`);
  const sheet1 = grid.values ?? [];

  // Optional owner tab ("Project Added …"): tag in col A/F, owner col B/G. Best-effort. Its status
  // column is not read: the status is the onboarding tab's.
  let owners = null;
  try {
    const meta = await sheetsGet(token, `${sheetId}?fields=sheets.properties.title`);
    const extra = (meta.sheets ?? []).map((s) => s.properties.title).find((t) => /project|added|owner/i.test(t));
    if (extra) {
      owners = (await sheetsGet(token, `${sheetId}/values/${encodeURIComponent(`'${extra.replace(/'/g, "''")}'!A1:K400`)}`)).values ?? [];
    }
  } catch (e) {
    console.warn(`  owner tab skipped: ${e.message}`);
  }

  // ── Groups tab: the group the team keeps current wins over Sheet1 ──────────
  // Neither it nor Sheet1 adds a client: the list is the onboarding tab. If the
  // tab cannot be read, NO group is written this run: the COALESCE upsert below
  // then keeps every saved group instead of restoring Sheet1's stale ones. Nor
  // is any churn date: the last good read stands.
  const groupsSheetId = env.ONBOARDING_SHEET_ID || ONBOARDING_SHEET_DEFAULT;
  let groupsTab = null; // parseGroupsTab()'s answer, set only when the tab was read
  let groupsTitle = null;
  try {
    const meta = await sheetsGet(token, `${groupsSheetId}?fields=sheets.properties(sheetId,title)`);
    const title = (meta.sheets ?? []).map((s) => s.properties).find((p) => p?.sheetId === GROUPS_TAB_GID)?.title;
    if (!title) throw new Error(`no tab with gid ${GROUPS_TAB_GID}`);
    const gv = await sheetsGet(
      token,
      `${groupsSheetId}/values/${encodeURIComponent(groupsTabA1(title))}?${new URLSearchParams(GROUPS_TAB_RENDER)}`
    );
    const parsed = parseGroupsTab(gv.values ?? []);
    if (parsed.error) throw new Error(parsed.error);
    groupsTab = parsed;
    groupsTitle = title;
  } catch (e) {
    console.warn(
      `  Groups tab unreadable (${e.message}): writing NO groups and no churn dates this run; ` +
      "every saved group and the last good read are kept."
    );
  }

  const { list, notOnRoster, groupsTabOverrides } = buildClientList({ roster: roster.clients, sheet1, owners, groupsTab, groups: GROUPS });
  if (notOnRoster.sheet1.length) {
    console.log(`Sheet1 tags not on the onboarding tab, so not clients: ${notOnRoster.sheet1.join(", ")}.`);
  }
  if (groupsTab) {
    console.log(
      `Groups tab "${groupsTitle}": ${groupsTab.groups.size} tags — overrides Sheet1 for ${groupsTabOverrides.length} ` +
      `(${groupsTabOverrides.join(", ") || "none"}), ${notOnRoster.groupsTab.length} not on the onboarding tab ` +
      `(${notOnRoster.groupsTab.join(", ") || "none"}).`
    );
    const churn = churnReport(groupsTab);
    if (churn.read) {
      console.log(
        `Groups tab churn cells: ${churn.dates.length} dates, ${churn.nonAnswers.length} non-answers, ` +
        `${churn.unreadable.length} unreadable (${churn.unreadable.map((x) => x.tag).join(", ") || "none"}), ${churn.blank} blank; ` +
        `listed twice: ${churn.duplicates.join(", ") || "none"}.`
      );
    } else {
      console.warn(`  ${churn.error} No churn record this run; the last good read stands.`);
    }
  }
  const mapped = list.filter((c) => c.group_no != null).length;
  console.log(`${list.length} client tags total — ${mapped} instance-mapped, ${list.length - mapped} with no Bison group (churned/unmapped).`);

  if (dry) {
    // Read-only preview of what a real run would change in client_tags.
    const db = await connect(env);
    try {
      await db.query("begin read only");
      const { rows } = await db.query("select tag, group_no, status, name, client_type from client_tags");
      const saved = new Map(rows.map((r) => [r.tag, r]));
      const moves = list.filter((c) => c.group_no != null && saved.has(c.tag) && saved.get(c.tag).group_no !== c.group_no)
        .map((c) => `${c.tag} ${saved.get(c.tag).group_no ?? "-"}→${c.group_no}`);
      const added = list.filter((c) => !saved.has(c.tag)).map((c) => `${c.tag} (${c.status ?? "no status"})`);
      const rem = removals(rows.map((r) => r.tag), list, maxRemovals);
      // What the upsert would leave: a null keeps the saved value (COALESCE), so only non-null values change.
      const changed = (field) => list
        .filter((c) => saved.has(c.tag) && c[field] != null && c[field] !== saved.get(c.tag)[field])
        .map((c) => `${c.tag} ${JSON.stringify(saved.get(c.tag)[field])}→${JSON.stringify(c[field])}`);
      const statuses = changed("status");
      const types = changed("client_type");
      const names = changed("name");
      console.log(`--dry-run: a real run would change ${moves.length} group(s): ${moves.join(", ") || "none"}`);
      console.log(`--dry-run: add ${added.length} client(s): ${added.join(", ") || "none"}`);
      console.log(
        `--dry-run: remove ${rem.remove.length} client(s): ${rem.remove.join(", ") || "none"}` +
        (rem.tooMany ? ` — more than ${rem.max}, so a real run would refuse (--max-removals=${rem.remove.length} allows it)` : "")
      );
      console.log(`--dry-run: change ${statuses.length} status(es): ${statuses.join(", ") || "none"}`);
      console.log(`--dry-run: change ${types.length} type(s): ${types.join(", ") || "none"}`);
      console.log(`--dry-run: change ${names.length} name(s)${names.length ? `: ${names.join(", ")}` : ""}`);
      // Churn dates: what a real run would record. A client keeps the status
      // the sheets give it, else the saved one (the upsert's COALESCE).
      if (!groupsTab) {
        console.log("--dry-run: the Groups tab could not be read, so a real run would record no churn date (the last good read stands).");
      } else {
        const churn = churnReport(groupsTab);
        if (churn.read) {
          console.log(`--dry-run: churn dates (${churn.dates.length}): ${churn.dates.map((d) => `${d.tag} ${d.date}`).join(", ") || "none"}`);
          console.log(`--dry-run: non-answers, no churn date (${churn.nonAnswers.length}): ${cellList(churn.nonAnswers)}`);
          console.log(`--dry-run: unreadable churn cells, these clients cannot receive until fixed (${churn.unreadable.length}): ${cellList(churn.unreadable)}`);
        } else {
          console.log(`--dry-run: ${churn.error} A real run would record no churn date.`);
        }
        console.log(`--dry-run: listed twice on the Groups tab (${churn.duplicates.length}): ${churn.duplicates.join(", ") || "none"}`);
        const savedStatus = new Map(rows.map((r) => [r.tag, r.status]));
        const missing = list
          .filter((c) => isActiveStatus(c.status ?? savedStatus.get(c.tag)) && !groupsTab.groups.has(c.tag))
          .map((c) => c.tag);
        console.log(
          `--dry-run: Active or Healthy clients the Groups tab does not list, they cannot receive (${missing.length}): ${missing.join(", ") || "none"}`
        );
      }
      await db.query("rollback");
    } finally {
      await db.end();
    }
    console.log("--dry-run: no DB writes.");
    return;
  }
  if (list.length === 0) throw new Error("Refusing to sync 0 tags (sheet read likely failed).");

  const client = await connect(env);
  try {
    await client.query("begin");
    // One reader of the Groups tab writes at a time (the cron, "Sync with sheet", "Sync groups").
    await lockClientTagsSync(client);
    // A run that would remove more clients than one run may is refused before it writes anything.
    const { rows: savedTags } = await client.query("select tag from client_tags");
    const rem = removals(savedTags.map((r) => r.tag), list, maxRemovals);
    if (rem.tooMany) throw new Error(tooManyRemovalsMessage(rem));
    // Upsert all incoming FIRST, then delete stale — never leaves a hole.
    // A groups_sheet row must never be overwritten to NULL instances by a
    // client with no group this run (COALESCE preserves the mapping).
    for (const c of list) {
      await client.query(
        `insert into client_tags (tag, group_no, b2b_instance, b2c_instance, owner, status, name, client_type, source, synced_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
         on conflict (tag) do update set
           group_no = coalesce(excluded.group_no, client_tags.group_no),
           b2b_instance = coalesce(excluded.b2b_instance, client_tags.b2b_instance),
           b2c_instance = coalesce(excluded.b2c_instance, client_tags.b2c_instance),
           owner = coalesce(excluded.owner, client_tags.owner),
           status = coalesce(excluded.status, client_tags.status),
           name = coalesce(excluded.name, client_tags.name),
           client_type = coalesce(excluded.client_type, client_tags.client_type),
           source = case when excluded.group_no is not null then excluded.source else client_tags.source end,
           synced_at = now()`,
        [c.tag, c.group_no, c.b2b, c.b2c, c.owner ?? null, c.status ?? null, c.name ?? null, c.client_type ?? null, c.source ?? null]
      );
    }
    const del = await client.query(`delete from client_tags where tag <> all($1::text[])`, [list.map((c) => c.tag)]);
    // The Groups tab read (132): on_groups_tab for every row, the churn cell of
    // every listed one, in this transaction. Not when the tab could not be read.
    let recorded = null;
    if (groupsTab) {
      const r = await recordGroupsTab(client, groupsTab);
      if (r.warning) console.warn(`  ${r.warning}`);
      recorded = r.recorded;
    }
    await client.query("commit");
    console.log(`synced ${list.length} client tags (removed ${del.rowCount} stale).`);
    if (recorded) {
      console.log(
        `Groups tab recorded: ${recorded.listed} clients listed, ${recorded.unlisted} not listed` +
        `${recorded.not_in_roster.length ? `; listed but not clients: ${recorded.not_in_roster.join(", ")}` : ""}.`
      );
    }
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

// Only when run as a script: the test imports main() and runs it itself.
const IS_MAIN = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (IS_MAIN) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
