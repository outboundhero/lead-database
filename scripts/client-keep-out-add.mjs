#!/usr/bin/env node
// client-keep-out-add.mjs: adds contacts to a client's keep-out list
// (client_keep_out, migration 173; the rules in scripts/lib/keep-out.mjs) from
// a local file of the Bison lead ids that were taken out of a campaign.
//
//   node scripts/client-keep-out-add.mjs --tag=TAG --file=<removal log .jsonl> --instance=<install domain>
//        [--campaign=<id>] [--scope=client|campaign] [--reason=<text>] [--note=<text>] [--by=<name>]
//        [--expect=<n>] [--allow-unmapped] [--apply] [--production]
//
// The file is the removal log's shape: one JSON object per line with "id" (the
// Bison lead id on --instance) and "removed_at". Each id is mapped through our
// copy of Bison (bison_leads, by instance_url and bison_id) to its address,
// lower case and trimmed, as the list stores it.
//
// A DRY RUN unless --apply: it reads only, and prints counts: lines, ids,
// mapped to an address, distinct addresses, leads we hold for them, and those
// already on the client's list. It runs before migration 173 is applied too:
// then "already kept out" is not read (null, and listTable says why), and
// --apply refuses. --apply writes the rows (ON CONFLICT DO NOTHING) in one
// transaction and prints counts only; it refuses while an id is not in our
// copy of Bison, or is there with no address the list can hold (empty, or
// with white space inside), unless --allow-unmapped (which writes the others;
// reading Bison needs its own go), and rolls back unless every distinct
// address is on the list afterwards (and, with --expect, unless that is
// exactly n of them).
//
// --scope=client (the default) keeps each address out of every campaign of the
// client; the row keeps --instance and --campaign as the record of where it
// came from. --scope=campaign keeps it out of that one campaign only, and needs
// --campaign.
//
// LOCAL DATABASE ONLY unless --production: a DATABASE_URL is refused without
// it unless its host, as written and as pg itself connects (a host= parameter
// wins over the written host, and PGHOST fills an empty one), is 127.0.0.1,
// localhost or ::1, and it carries no host= or hostaddr= parameter. Every
// statement runs in its own transaction with SET LOCAL (never a session-level
// SET: the pooler). No address, name or key is ever printed: counts only.

import os from "node:os";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import pg from "pg";
import { keepOutEmail, keepOutInstall, keepOutTag } from "./lib/keep-out.mjs";

const argv = process.argv.slice(2);
const KNOWN = new Set(["tag", "file", "instance", "campaign", "scope", "reason", "note", "by", "expect", "allow-unmapped", "apply", "production"]);
const flag = (n) => {
  const h = argv.find((a) => a === `--${n}` || a.startsWith(`--${n}=`));
  return h ? (h.includes("=") ? h.slice(h.indexOf("=") + 1) : true) : undefined;
};
const fail = (msg) => {
  console.error(`client-keep-out-add: ${msg}`);
  process.exit(1);
};
for (const a of argv) {
  const name = a.startsWith("--") ? a.slice(2).split("=")[0] : null;
  if (!name || !KNOWN.has(name)) fail(`unknown argument ${a.startsWith("--") ? a.split("=")[0] : "(a value without --name=)"}`);
}

const APPLY = flag("apply") === true;
const PRODUCTION = flag("production") === true;
const TAG = typeof flag("tag") === "string" ? keepOutTag(flag("tag")) : null;
const FILE = typeof flag("file") === "string" ? flag("file") : null;
const INSTANCE = typeof flag("instance") === "string" ? keepOutInstall(flag("instance")) : null;
const CAMPAIGN = typeof flag("campaign") === "string" ? flag("campaign").trim() : null;
const SCOPE = typeof flag("scope") === "string" ? flag("scope").trim().toLowerCase() : "client";
const REASON = typeof flag("reason") === "string" && flag("reason").trim() ? flag("reason").trim() : "removed_from_campaign";
const BY = typeof flag("by") === "string" && flag("by").trim() ? flag("by").trim() : os.userInfo().username;
const EXPECT = flag("expect") === undefined ? null : Number(flag("expect"));
const ALLOW_UNMAPPED = flag("allow-unmapped") === true;

if (!TAG || !/^[A-Z0-9][A-Z0-9_-]*$/.test(TAG)) fail("--tag=<client tag> is required (letters, digits, - or _)");
if (!FILE) fail("--file=<the removal log, one JSON object per line with id and removed_at> is required");
if (!INSTANCE || !/^[a-z0-9.-]+$/.test(INSTANCE)) fail("--instance=<the install the ids are on, a bare domain> is required");
if (CAMPAIGN !== null && !/^\d+$/.test(CAMPAIGN)) fail("--campaign must be a Bison campaign id (digits)");
if (!["client", "campaign"].includes(SCOPE)) fail("--scope must be client or campaign");
if (SCOPE === "campaign" && CAMPAIGN === null) fail("--scope=campaign needs --campaign=<id>");
if (EXPECT !== null && !(Number.isSafeInteger(EXPECT) && EXPECT >= 1)) fail("--expect must be a whole number of at least 1");
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set");
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1"];
let LOCAL = false;
try {
  const written = new URL(process.env.DATABASE_URL);
  // The host pg connects to: a host= query parameter wins over the written one, and PGHOST fills an empty one.
  const effective = String(new pg.Client({ connectionString: process.env.DATABASE_URL }).host ?? "");
  LOCAL = LOCAL_HOSTS.includes(written.hostname) && LOCAL_HOSTS.includes(effective) &&
    !written.searchParams.has("host") && !written.searchParams.has("hostaddr");
} catch { fail("DATABASE_URL is not a URL"); }
if (!LOCAL && !PRODUCTION) fail("DATABASE_URL is not the local database: refused (pass --production only with the user's go)");
const NOTE = typeof flag("note") === "string" && flag("note").trim() ? flag("note").trim() : `client-keep-out-add.mjs from ${basename(FILE)}`;

// ── The file ─────────────────────────────────────────────────────────────────

let text;
try { text = readFileSync(FILE, "utf8"); } catch (e) { fail(`cannot read the file: ${e.code ?? e.message}`); }
const file = { lines: 0, blank: 0, unreadable: 0, noId: 0, noRemovedAt: 0, duplicateIds: 0, firstRemovedAt: null, lastRemovedAt: null };
const ids = [];
const seen = new Set();
for (const raw of text.split(/\r?\n/)) {
  if (!raw.trim()) { file.blank++; continue; }
  file.lines++;
  let o;
  try { o = JSON.parse(raw); } catch { file.unreadable++; continue; }
  const id = o && typeof o === "object" ? o.id : undefined;
  if (!(typeof id === "number" ? Number.isSafeInteger(id) && id > 0 : typeof id === "string" && /^\d+$/.test(id.trim()))) { file.noId++; continue; }
  const at = o.removed_at ? new Date(o.removed_at) : null;
  if (!at || Number.isNaN(at.getTime())) file.noRemovedAt++;
  else {
    const iso = at.toISOString();
    if (!file.firstRemovedAt || iso < file.firstRemovedAt) file.firstRemovedAt = iso;
    if (!file.lastRemovedAt || iso > file.lastRemovedAt) file.lastRemovedAt = iso;
  }
  const key = String(id).trim();
  if (seen.has(key)) { file.duplicateIds++; continue; }
  seen.add(key);
  ids.push(key);
}
if (!ids.length) fail(`the file holds no Bison lead id (${file.lines} line(s), ${file.unreadable} unreadable, ${file.noId} without an id)`);

// ── The database ────────────────────────────────────────────────────────────

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: LOCAL ? false : { rejectUnauthorized: false } });
pool.on("error", (e) => console.error(`client-keep-out-add: database connection error: ${e.message}`));

/** One transaction with its own statement timeout (SET LOCAL only). */
async function tx(fn, { readOnly }) {
  const c = await pool.connect();
  try {
    await c.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await c.query("SET LOCAL statement_timeout = '120s'");
    await c.query("SET LOCAL lock_timeout = '5s'");
    const out = await fn(c);
    await c.query(readOnly ? "ROLLBACK" : "COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// The ids' addresses in our copy of Bison, as the list stores them ($1 install, $2 ids).
const MAP_SQL =
  `SELECT b.bison_id::text AS id, lower(btrim(b.email)) AS email
     FROM bison_leads b WHERE b.instance_url = $1 AND b.bison_id = ANY ($2::bigint[])`;
// Of these addresses ($1): how many leads we hold.
const LEADS_SQL = `SELECT count(*)::int AS n FROM leads l WHERE l.email = ANY ($1::text[])`;
// Of these addresses ($1): how many are on the client's list already ($2 tag, $3 scope, $4 install, $5 campaign).
const ALREADY_SQL =
  `SELECT count(*)::int AS n FROM client_keep_out k
    WHERE k.client_tag = $2 AND k.email = ANY ($1::text[]) AND k.scope = $3
      AND ($3 = 'client' OR (k.instance_url = $4 AND k.campaign_id = $5))`;
const INSERT_SQL =
  `INSERT INTO client_keep_out (client_tag, email, instance_url, campaign_id, scope, reason, note, created_by)
   SELECT $1, e.email, $3, $4, $5, $6, $7, $8 FROM unnest($2::text[]) AS e(email)
   ON CONFLICT DO NOTHING`;
/** An address the list can hold: not empty, no white space inside (migration 173's check; JavaScript's \s is its class). */
const storable = (e) => Boolean(e) && !/\s/.test(e);

let exitCode = 0;
try {
  // The table is looked up on the search path (public, as every statement here reads it).
  const reg = await tx((c) => c.query(`SELECT to_regclass('client_keep_out') IS NOT NULL AS ok`), { readOnly: true });
  const listThere = reg.rows[0]?.ok === true;
  if (APPLY && !listThere) throw new Error("client_keep_out does not exist: apply migration 173 first");
  const mapped = await tx(async (c) => (await c.query(MAP_SQL, [INSTANCE, ids])).rows, { readOnly: true });
  const emails = [...new Set(mapped.map((r) => keepOutEmail(r.email)).filter(storable))];
  const noAddress = mapped.filter((r) => !storable(keepOutEmail(r.email))).length;
  const leadsHeld = emails.length ? (await tx((c) => c.query(LEADS_SQL, [emails]), { readOnly: true })).rows[0].n : 0;
  const already = !listThere ? null
    : emails.length ? (await tx((c) => c.query(ALREADY_SQL, [emails, TAG, SCOPE, INSTANCE, CAMPAIGN]), { readOnly: true })).rows[0].n : 0;
  const summary = {
    mode: APPLY ? "apply" : "dry run (nothing written)",
    database: LOCAL ? "local" : "not local (--production)",
    listTable: listThere ? "client_keep_out" : "n/a: migration 173 not applied (alreadyKeptOut not read; --apply refuses)",
    tag: TAG, scope: SCOPE, instance: INSTANCE, campaign: CAMPAIGN, reason: REASON,
    file: { ...file, ids: ids.length },
    ids: ids.length,
    mapped: mapped.length,
    unmapped: ids.length - mapped.length,
    mappedWithoutAddress: noAddress,
    distinctEmails: emails.length,
    matchingLeads: leadsHeld,
    alreadyKeptOut: already,
    toAdd: already === null ? null : emails.length - already,
  };
  if (APPLY) {
    if (summary.unmapped > 0 && !ALLOW_UNMAPPED) {
      throw Object.assign(new Error(`${summary.unmapped} id(s) are not in our copy of Bison (bison_leads on ${INSTANCE}): nothing written ` +
        "(reading Bison needs its own go; --allow-unmapped writes the mapped ones only)"), { summary });
    }
    if (summary.mappedWithoutAddress > 0 && !ALLOW_UNMAPPED) {
      throw Object.assign(new Error(`${summary.mappedWithoutAddress} id(s) are in our copy of Bison with no address the list can hold ` +
        "(empty, or with white space inside): nothing written (--allow-unmapped writes the others only)"), { summary });
    }
    if (EXPECT !== null && emails.length !== EXPECT) {
      throw Object.assign(new Error(`${emails.length} distinct address(es), not the ${EXPECT} --expect names: nothing written`), { summary });
    }
    if (!emails.length) throw Object.assign(new Error("no address to add: nothing written"), { summary });
    const done = await tx(async (c) => {
      const ins = await c.query(INSERT_SQL, [TAG, emails, INSTANCE, CAMPAIGN, SCOPE, REASON, NOTE, BY]);
      const after = (await c.query(ALREADY_SQL, [emails, TAG, SCOPE, INSTANCE, CAMPAIGN])).rows[0].n;
      if (after !== emails.length) {
        throw new Error(`after the insert ${after} of ${emails.length} address(es) are on the list: rolled back`);
      }
      return { inserted: ins.rowCount ?? 0, onTheListNow: after };
    }, { readOnly: false });
    Object.assign(summary, done);
  }
  console.log(JSON.stringify(summary, null, 1));
  if (!APPLY) {
    console.log(`dry run: nothing written (add --apply to write these rows; with the user's go${listThere ? "" : ", once migration 173 is applied"})`);
  }
} catch (e) {
  if (e.summary) console.log(JSON.stringify(e.summary, null, 1));
  console.error(`client-keep-out-add: ${e.message}`);
  exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(exitCode);
