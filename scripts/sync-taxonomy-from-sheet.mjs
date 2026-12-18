#!/usr/bin/env node
// sync-taxonomy-from-sheet.mjs — the category taxonomy from its Google Sheet (TAXONOMY_SHEET_ID) into
// lead_categories, and which rows are its families (G4, 2026-12-18).
//
// THE FAMILIES. Only a tab whose title starts exactly "Category:" is read: the raw title, its case and
// spaces as they are. Every other tab is skipped and listed. A title that looks like a family tab but
// fails that test ("category: Dental", " Category: Dental", "Category : Dental") is skipped with a
// warning, so a family tab is never dropped without a word. The family's name is the rest of the title,
// trimmed, without a trailing "(2)", "(3)" ...: such overflow tabs only add keywords to their family,
// whose spelling is its base tab's. Two base tabs whose names differ only by case are one family with
// the first one's spelling (a warning; the keywords of both are kept). A "Category:" tab with no name
// after the prefix is skipped with a warning. A tab's cells are its family's keywords: lower-cased, once
// each, header-like and junk cells dropped (isQualityKeyword). The family tabs are read with one
// values:batchGet (the client-sync cron's other steps share the per-minute read quota), and every
// Google request gives up after 30 s.
//
// THE MARKER (migration 168). lead_categories.on_category_tab is true exactly for the rows that were a
// family at the last good read, and category_tab_read_at is when a read last marked the row (an
// unmarked row keeps its last one). The places feed sends a client's categories only as marked rows,
// in their current spelling. Only this sync marks; seed-categories and every other writer insert
// unmarked rows. Before 168 (no on_category_tab column) the families are written without it and the
// run says "marker not written: migration 168 not applied"; it never fails for that.
//
// ONE TRANSACTION, under pg_advisory_xact_lock(hashtext('lead-categories-sync')) (transaction-scoped:
// DATABASE_URL is the transaction pooler), lock_timeout 5 s, statement_timeout 60 s:
//   - one row per family: the row with exactly its name; else a row with its name in another case,
//     the marked one first, then the oldest; else a new row;
//   - marked rows that are not chosen are unmarked first, so the unique index on lower(name) of the
//     marked rows never sees two at once;
//   - each chosen row takes the tab's spelling (a case-only rename is an UPDATE by id: its id,
//     description and created_at stay; the Leads filter compares lower() on both sides), its keywords,
//     the mark and the read time; a new family is inserted marked.
// The feed and the targeting sync see the table before or after a run, never half-written, and a run
// that fails anywhere writes nothing: the last good read stands.
//
// NOTHING IS DELETED BY DEFAULT. A row on no "Category:" tab (an old tab's name, a seed-categories row)
// is unmarked, kept and listed: lead_categories is also Pass B's list, the Category chip's quick-picks
// and the categorize worker's taxonomy. --replace (by hand, after a dry run) deletes the rows whose
// name, in any case, is on no "Category:" tab. --prune (only with --replace) then clears the keyword-
// and ai-assigned category of the companies and leads holding one of the names that run deleted, in
// the same transaction, under the role's own statement_timeout. Nothing indexes lower(category), so the
// prune reads the whole of leads and companies: never on the schedule. --merge and --no-prune, the old
// flags, are accepted and change nothing.
//
// GUARDS (nothing written, exit 1): a sheet with no family (a wrong TAXONOMY_SHEET_ID or a damaged
// read); more than 5 marked families losing their mark in one run (with --replace: more than 5 rows to
// delete). --max-removals=N or TAXONOMY_MAX_REMOVALS sets the number. A mark that moves to the same
// family's row in another case is not a loss.
//
// Env:
//   GOOGLE_SERVICE_ACCOUNT_B64   base64 of the service-account JSON (share the sheet with its client_email)
//   TAXONOMY_SHEET_ID            the taxonomy workbook
//   DATABASE_URL                 the Supabase pooler
//   TAXONOMY_MAX_REMOVALS        optional; how many marked families one run may unmark (default 5)
// Without GOOGLE_SERVICE_ACCOUNT_B64 or TAXONOMY_SHEET_ID it reads and writes nothing and exits 1
// ("taxonomy sync skipped: ... not set"); the client-sync cron's other steps still run.
//
// Usage:
//   node scripts/sync-taxonomy-from-sheet.mjs                   the families and the marker
//   node scripts/sync-taxonomy-from-sheet.mjs --dry-run         the plan, read in a read-only transaction; writes nothing
//   node scripts/sync-taxonomy-from-sheet.mjs --max-removals=N
//   node scripts/sync-taxonomy-from-sheet.mjs --replace [--prune] [--max-removals=N]   by hand only, after a dry run
// The client-sync cron runs it first, every 6 hours (scripts/client-sync-cron.mjs).
// scripts/test-taxonomy-sync.mjs runs main() with the sheet stubbed, inside a rolled-back transaction.

import crypto from "node:crypto";
import pg from "pg";

/** A family tab's title starts with exactly this (case-sensitive, nothing trimmed first). */
export const FAMILY_PREFIX = "Category:";
/** How many marked families one run may unmark (with --replace: how many rows it may delete), unless told otherwise. */
export const MAX_REMOVALS = 5;
/** Every Google request (the token, each Sheets call) gives up after this long. */
export const FETCH_TIMEOUT_MS = 30_000;

/** A title that looks like a family tab's but fails the exact test: skipped with a warning. */
const NEAR_MISS = /^\s*category\s*:/i;
/** An overflow tab's "(2)", "(3)" ... at the end of the family's name. */
const OVERFLOW = /\s*\(\d+\)$/;
const FLAGS = ["--dry-run", "--replace", "--prune", "--merge", "--no-prune"];
/** One taxonomy sync writes at a time (the cron, a run by hand). */
const LOCK_KEY = "lead-categories-sync";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * One request, with the timeout over the whole exchange (the body included). A request that has not
 * answered in time fails with "no answer in N s".
 * @returns {Promise<{ status: number, ok: boolean, text: string }>}
 */
async function request(url, init, timeoutMs) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, ok: res.ok, text: await res.text() };
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      throw new Error(`${new URL(url).host}: no answer in ${timeoutMs / 1000} s`);
    }
    throw e;
  }
}

async function getAccessToken(sa, timeoutMs) {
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
  const res = await request(sa.token_uri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  }, timeoutMs);
  if (!res.ok) throw new Error(`token exchange failed: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  return JSON.parse(res.text).access_token;
}

async function sheetsGet(token, path, timeoutMs) {
  // Retry 429 (per-minute read quota) and 5xx with backoff before giving up.
  const backoffMs = [2000, 8000, 30000];
  for (let attempt = 0; ; attempt++) {
    const res = await request(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    }, timeoutMs);
    if (res.status === 403) {
      throw new Error("403 from Google Sheets — share the sheet with the service account email (Viewer is enough).");
    }
    if ((res.status === 429 || res.status >= 500) && attempt < backoffMs.length) {
      console.warn(`  Sheets API HTTP ${res.status}, retrying in ${backoffMs[attempt] / 1000}s…`);
      await sleep(backoffMs[attempt]);
      continue;
    }
    if (!res.ok) throw new Error(`Sheets API HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    return JSON.parse(res.text);
  }
}

/**
 * Some service-account blobs carry RAW newlines inside the private_key string (invalid JSON). Parse as-is
 * first; on failure, escape newlines inside the private_key value ONLY — pretty-printed JSON needs its
 * structural newlines left alone. PEM bodies never contain '"', so the value span ends at the next quote
 * followed by ',' or '}'.
 */
function serviceAccount(b64) {
  const rawJson = Buffer.from(b64, "base64").toString("utf8").trim();
  try {
    return JSON.parse(rawJson);
  } catch {
    return JSON.parse(
      rawJson.replace(
        /("private_key"\s*:\s*")([\s\S]*?)("\s*[,}])/,
        (_, open, key, close) => open + key.replace(/\r/g, "").replace(/\n/g, "\\n") + close
      )
    );
  }
}

// Quality gate for keyword cells: sheets carry checkbox booleans, ids, URLs,
// and prose that would become live match tokens in categorize-worker.
function isQualityKeyword(c) {
  if (c.length < 2) return false; // single characters
  if (/^(true|false|yes|no)$/i.test(c)) return false; // checkbox/boolean cells
  if (/^[\d.,%$-]+$/.test(c)) return false; // pure numbers
  if (/^(https?:\/\/|www\.)/i.test(c)) return false; // URLs
  if (/\S+@\S+\.\S+/.test(c)) return false; // emails
  if (c.split(/\s+/).length > 6) return false; // sentences, not keywords
  return true;
}

/**
 * A tab title's family: { name, overflow } for a "Category:" tab (name "" when nothing follows the
 * prefix), null for any other title. "Category: Dental (2)" -> { name: "Dental", overflow: true }.
 * @param {string} title  the raw title
 */
function familyOfTitle(title) {
  if (!title.startsWith(FAMILY_PREFIX)) return null;
  const rest = title.slice(FAMILY_PREFIX.length).trim();
  return { name: rest.replace(OVERFLOW, "").trim(), overflow: OVERFLOW.test(rest) };
}

/** One tab's keywords, as before G4: cells trimmed, header-like cells dropped, lower-cased, the quality gate, once each. */
function tabKeywords(title, values) {
  const cells = (values ?? []).flat().map((v) => String(v ?? "").trim()).filter(Boolean);
  // Drop header-ish cells (the tab's own title or "keyword(s)"/"category").
  const candidates = cells
    .filter((c) => c.toLowerCase() !== title.trim().toLowerCase())
    .filter((c) => !/^(keywords?|category|categories)$/i.test(c))
    .map((c) => c.toLowerCase());
  const kept = candidates.filter(isQualityKeyword);
  return { keywords: [...new Set(kept)], dropped: candidates.length - kept.length };
}

/**
 * The taxonomy's families from the workbook's tabs. Pure: no network, no database.
 *
 * @param {{ title: string, values?: unknown[][] }[]} tabs  every tab in sheet order; values matter only for
 *   "Category:" tabs (the cells as the Sheets API gives them)
 * @returns {{
 *   families: { name: string, keywords: string[], tabs: string[] }[],
 *   read: string[],
 *   skipped: string[],
 *   nearMisses: string[],
 *   noName: string[],
 *   sameName: { name: string, title: string }[],
 *   junk: { title: string, dropped: number }[],
 * }}  families in the sheet order of their first tab; read: the family tabs; skipped: titles without the
 *   prefix that do not look like one; nearMisses: titles that look like a family tab and are not read;
 *   noName: "Category:" tabs with no name; sameName: a second base tab of a family (its name in another
 *   case: the first spelling kept, its keywords added); junk: cells the quality gate dropped, per tab
 */
export function familiesFromTabs(tabs) {
  const out = { read: [], skipped: [], nearMisses: [], noName: [], sameName: [], junk: [] };
  const families = [];
  const byLower = new Map();
  for (const { title, values } of tabs) {
    if (typeof title !== "string" || !title) continue;
    const fam = familyOfTitle(title);
    if (!fam) {
      (NEAR_MISS.test(title) ? out.nearMisses : out.skipped).push(title);
      continue;
    }
    if (!fam.name) {
      out.noName.push(title);
      continue;
    }
    out.read.push(title);
    const { keywords, dropped } = tabKeywords(title, values);
    if (dropped) out.junk.push({ title, dropped });
    let f = byLower.get(fam.name.toLowerCase());
    if (!f) {
      // A family seen first through an overflow tab takes that spelling until its base tab comes.
      f = { name: fam.name, keywords: [], tabs: [], base: false };
      byLower.set(fam.name.toLowerCase(), f);
      families.push(f);
    }
    if (!fam.overflow) {
      if (f.base) out.sameName.push({ name: f.name, title });
      else Object.assign(f, { name: fam.name, base: true });
    }
    f.tabs.push(title);
    f.keywords = [...new Set([...f.keywords, ...keywords])];
  }
  return { families: families.map(({ name, keywords, tabs: t }) => ({ name, keywords, tabs: t })), ...out };
}

/**
 * What a run does to lead_categories, from the sheet's families and the rows as read. Pure.
 *
 * @param {{ name: string, keywords: string[] }[]} families  familiesFromTabs().families
 * @param {{ id: string, name: string, keywords: string[] | null, created_at: Date | string, marked: boolean }[]} rows
 *   every lead_categories row (marked: on_category_tab, false before 168)
 * @param {{ replace?: boolean, maxRemovals?: number }} [opts]
 */
export function planTaxonomy(families, rows, { replace = false, maxRemovals = MAX_REMOVALS } = {}) {
  const lower = (s) => s.toLowerCase();
  const familyByLower = new Map(families.map((f) => [lower(f.name), f]));
  const time = (r) => new Date(r.created_at).getTime();
  const updates = [];
  const inserts = [];
  const chosen = new Set();
  for (const f of families) {
    // The exact name; else the name in another case: the marked row first, then the oldest.
    const row = rows.find((r) => r.name === f.name) ??
      rows.filter((r) => lower(r.name) === lower(f.name))
        .sort((a, b) => Number(Boolean(b.marked)) - Number(Boolean(a.marked)) || time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    if (!row) {
      inserts.push(f);
      continue;
    }
    chosen.add(row.id);
    const old = row.keywords ?? [];
    updates.push({
      id: row.id, name: f.name, from: row.name, keywords: f.keywords, wasMarked: Boolean(row.marked),
      added: f.keywords.filter((k) => !old.includes(k)), removed: old.filter((k) => !f.keywords.includes(k)),
    });
  }
  const others = rows.filter((r) => !chosen.has(r.id));
  const onTab = (r) => familyByLower.has(lower(r.name));
  // A marked row whose name is on no tab any more loses its mark: what the cap counts.
  const lost = others.filter((r) => r.marked && !onTab(r));
  // A marked row of a family whose other row was chosen (its exact spelling): the mark moves, nothing is lost.
  const moved = others.filter((r) => r.marked && onTab(r)).map((r) => ({ ...r, to: familyByLower.get(lower(r.name)).name }));
  const offTab = others.filter((r) => !onTab(r));
  const deletes = replace ? offTab : [];
  const removals = replace ? deletes : lost;
  return {
    updates,
    inserts,
    renames: updates.filter((u) => u.from !== u.name),
    newlyMarked: updates.filter((u) => !u.wasMarked),
    unmark: replace ? moved : [...lost, ...moved],
    lost,
    moved,
    kept: replace ? [] : offTab,
    sameName: others.filter(onTab),
    deletes,
    removals,
    max: maxRemovals,
    tooMany: removals.length > maxRemovals,
  };
}

/** The flags: unknown ones, a bad --max-removals and --prune without --replace are refused before anything is read. */
function parseFlags(argv) {
  let maxRemovals = null;
  for (const a of argv) {
    const m = /^--max-removals=(.*)$/.exec(a);
    if (m) {
      if (!/^\d+$/.test(m[1])) throw new Error(`--max-removals needs a whole number of 0 or more, not ${JSON.stringify(m[1])}`);
      maxRemovals = Number(m[1]);
    } else if (!FLAGS.includes(a)) {
      throw new Error(`unknown option ${a} (known: ${FLAGS.join(", ")}, --max-removals=N)`);
    }
  }
  const replace = argv.includes("--replace");
  const prune = argv.includes("--prune");
  if (prune && !replace) {
    throw new Error("--prune works only with --replace: it clears the categories of the names that run deletes, and no others.");
  }
  return { replace, prune, maxRemovals, merge: argv.includes("--merge") || argv.includes("--no-prune") };
}

/** TAXONOMY_MAX_REMOVALS, else MAX_REMOVALS. A value that is not a whole number of 0 or more is ignored, with a warning. */
function maxRemovalsFromEnv(env) {
  const v = String(env.TAXONOMY_MAX_REMOVALS ?? "").trim();
  if (v === "") return MAX_REMOVALS;
  if (/^\d+$/.test(v)) return Number(v);
  console.warn(`WARNING: TAXONOMY_MAX_REMOVALS ${JSON.stringify(v)} is not a whole number of 0 or more: ${MAX_REMOVALS} is used.`);
  return MAX_REMOVALS;
}

/** Whether 168's marker columns are there (before 168 the families are written without them). */
async function hasMarker(db) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'lead_categories' AND column_name IN ('on_category_tab', 'category_tab_read_at')`
  );
  return rows[0].n === 2;
}

/** Every lead_categories row, oldest first; locked for the run's writes (not in the dry run's read-only transaction). */
async function readRows(db, { marker, lock }) {
  const { rows } = await db.query(
    `SELECT id, name, keywords, created_at, ${marker ? "on_category_tab" : "false"} AS marked
       FROM lead_categories ORDER BY created_at, id${lock ? " FOR UPDATE" : ""}`
  );
  return rows;
}

/** The refusal when a run would unmark (or, with --replace, delete) more than one run may. */
function tooManyMessage(plan, replace) {
  const names = plan.removals.map((r) => r.name);
  const shown = `${names.slice(0, 40).join(", ")}${names.length > 40 ? ", …" : ""}`;
  return replace
    ? `Refusing to delete ${names.length} rows in one run (more than ${plan.max}): ${shown}. They are on no "Category:" tab. ` +
      `If they should go, run scripts/sync-taxonomy-from-sheet.mjs --replace --max-removals=${names.length}. Nothing was written.`
    : `Refusing to unmark ${names.length} families in one run (more than ${plan.max}): ${shown}. They are on no "Category:" tab ` +
      `of the sheet now: check it (a tab renamed, removed or not read). If they really left it, run ` +
      `scripts/sync-taxonomy-from-sheet.mjs --max-removals=${names.length}. Nothing was written.`;
}

/** What was read, as log lines (a line starting "WARNING" is a warning). */
function readLines(read, total) {
  const q = (s) => JSON.stringify(s);
  const lines = [
    `tabs: ${total} in the sheet; ${read.read.length} "Category:" tab(s) read, ${read.skipped.length} skipped` +
      `${read.nearMisses.length ? `, ${read.nearMisses.length} near-miss(es)` : ""}${read.noName.length ? `, ${read.noName.length} with no name` : ""}`,
  ];
  if (read.skipped.length) lines.push(`  skipped, not "Category:" tabs: ${read.skipped.map(q).join(", ")}`);
  if (read.nearMisses.length) {
    lines.push(`WARNING: not read, a family tab's title must start exactly "Category:" (that case, nothing before it): ${read.nearMisses.map(q).join(", ")}`);
  }
  if (read.noName.length) lines.push(`WARNING: "Category:" tab(s) with no family name, skipped: ${read.noName.map(q).join(", ")}`);
  for (const s of read.sameName) {
    lines.push(`WARNING: ${q(s.title)} is a second base tab of the family ${q(s.name)} (the same name in any case): its keywords are added, the spelling stays ${q(s.name)}`);
  }
  for (const j of read.junk) lines.push(`  ${q(j.title)}: dropped ${j.dropped} junk cells (boolean/number/url/email/sentence)`);
  for (const f of read.families) {
    lines.push(
      `  ${f.name}: ${f.keywords.length} keywords${f.tabs.length > 1 ? ` from ${f.tabs.length} tabs` : ""}` +
      `${f.keywords.length ? ` (e.g. ${f.keywords.slice(0, 4).join(", ")})` : " (an empty tab)"}`
    );
  }
  lines.push(`${read.families.length} families`);
  return lines;
}

/** The plan as log lines; the dry run prefixes them "--dry-run: ". */
function planLines(plan, { marker, replace, prune, prefix = "" }) {
  const q = (s) => JSON.stringify(s);
  const names = (xs) => (xs.length ? xs.map((x) => x.name).join(", ") : "none");
  const changed = plan.updates.filter((u) => u.added.length || u.removed.length);
  const sample = (u) => [...u.added.slice(0, 3).map((k) => `+${k}`), ...u.removed.slice(0, 3).map((k) => `-${k}`)].join(", ");
  const lines = [
    `${prefix}families: ${plan.updates.length + plan.inserts.length}; new (${plan.inserts.length}): ${names(plan.inserts)}`,
    `${prefix}renamed to the tab's spelling, same row (${plan.renames.length}): ${plan.renames.map((u) => `${q(u.from)} -> ${q(u.name)}`).join(", ") || "none"}`,
    `${prefix}keywords changed (${changed.length}): ${changed.map((u) => `${u.name} +${u.added.length} -${u.removed.length} (${sample(u)})`).join("; ") || "none"}`,
  ];
  if (marker) {
    lines.push(`${prefix}marked for the first time (${plan.newlyMarked.length}): ${names(plan.newlyMarked)}`);
    lines.push(`${prefix}losing the mark, on no "Category:" tab now (${plan.lost.length}): ${names(plan.lost)}`);
    lines.push(`${prefix}the mark moves to the row in the tab's spelling (${plan.moved.length}): ${plan.moved.map((r) => `${q(r.name)} -> ${q(r.to)}`).join(", ") || "none"}`);
  } else {
    lines.push(`${prefix}marker not written: migration 168 not applied`);
  }
  if (replace) lines.push(`${prefix}deleted (--replace), on no "Category:" tab (${plan.deletes.length}): ${names(plan.deletes)}`);
  else lines.push(`${prefix}kept${marker ? " unmarked" : ""}, on no "Category:" tab (${plan.kept.length}): ${names(plan.kept)}`);
  lines.push(`${prefix}kept${marker ? " unmarked" : ""}, a family's name in another case (${plan.sameName.length}): ${names(plan.sameName)}`);
  if (prune && prefix) {
    lines.push(`${prefix}--prune: the keyword or ai category of companies and leads holding one of the ${plan.deletes.length} deleted names would be cleared (not counted here)`);
  }
  lines.push(
    `${prefix}cap: ${plan.removals.length} ${replace ? "to delete" : "losing the mark"}, at most ${plan.max} in one run: ` +
    `${plan.tooMany ? `a real run refuses (--max-removals=${plan.removals.length} allows it)` : "ok"}`
  );
  return lines;
}

/**
 * --prune: clears the keyword- and ai-assigned category of companies and leads holding one of the names this
 * run deleted (any case). By hand only: nothing indexes lower(category), so each statement reads the whole
 * table; the role's own statement_timeout applies (as before G4), and a timeout rolls the whole run back.
 */
async function pruneDeleted(db, names) {
  await db.query("SET LOCAL statement_timeout TO DEFAULT");
  const lowers = [...new Set(names.map((n) => n.toLowerCase()))];
  const companies = await db.query(
    `UPDATE companies c
        SET category = NULL, subcategory = NULL, additional_category = NULL,
            category_source = NULL, categorized_at = NULL
      WHERE c.category IS NOT NULL
        AND c.category_source IN ('keyword', 'ai')
        AND lower(c.category) = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM lead_categories lc WHERE lower(lc.name) = lower(c.category))`,
    [lowers]
  );
  const leads = await db.query(
    `UPDATE leads l
        SET category = NULL, subcategory = NULL, additional_category = NULL,
            category_source = NULL, category_confidence = NULL, categorized_at = NULL
      WHERE l.category IS NOT NULL
        AND l.category_source IN ('keyword', 'ai')
        AND lower(l.category) = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM lead_categories lc WHERE lower(lc.name) = lower(l.category))`,
    [lowers]
  );
  return { companies: companies.rowCount ?? 0, leads: leads.rowCount ?? 0 };
}

/** The database for one run (the test hands in a client of its own). */
async function connectDb(env) {
  const db = new pg.Client({ connectionString: env.DATABASE_URL });
  await db.connect();
  return db;
}

/**
 * One run. env: the environment (GOOGLE_SERVICE_ACCOUNT_B64, TAXONOMY_SHEET_ID, DATABASE_URL,
 * TAXONOMY_MAX_REMOVALS); connect(env): the database client, which gets "begin", "begin read only",
 * "commit", "rollback" and end() as from pg; argv: the flags; dry: --dry-run; timeoutMs: each Google
 * request's limit. Throws when it writes nothing (a refusal, a failed read, a missing env var: the
 * error's `skipped` is true when the Google env vars are not set).
 */
export async function main({
  env = process.env,
  connect = connectDb,
  argv = process.argv.slice(2),
  dry = argv.includes("--dry-run"),
  timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
  const flags = parseFlags(argv);
  const missing = ["GOOGLE_SERVICE_ACCOUNT_B64", "TAXONOMY_SHEET_ID"].filter((k) => !env[k]);
  if (missing.length) {
    throw Object.assign(new Error(
      `taxonomy sync skipped: ${missing.join(" and ")} not set on this service; the "Category:" families stay as last read (nothing was read or written).`
    ), { skipped: true });
  }
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set: the taxonomy sync read and wrote nothing.");
  const maxRemovals = flags.maxRemovals ?? maxRemovalsFromEnv(env);
  if (flags.merge) console.log("--merge / --no-prune: nothing to change; a run deletes nothing without --replace and prunes nothing without --prune.");

  const sa = serviceAccount(env.GOOGLE_SERVICE_ACCOUNT_B64);
  console.log(`service account: ${sa.client_email}`);
  const token = await getAccessToken(sa, timeoutMs);
  const sheetId = env.TAXONOMY_SHEET_ID;
  const meta = await sheetsGet(token, `${sheetId}?fields=sheets.properties.title`, timeoutMs);
  const titles = (meta.sheets ?? []).map((s) => s?.properties?.title).filter((t) => typeof t === "string" && t);
  // The family tabs only, all in one call; the answer comes in the order asked.
  const wanted = titles.filter((t) => familyOfTitle(t)?.name);
  const values = new Map();
  if (wanted.length) {
    const ranges = wanted.map((t) => `ranges=${encodeURIComponent(`'${t.replace(/'/g, "''")}'`)}`).join("&");
    const got = (await sheetsGet(token, `${sheetId}/values:batchGet?${ranges}`, timeoutMs)).valueRanges ?? [];
    if (got.length !== wanted.length) {
      throw new Error(`the Sheets API answered ${got.length} of the ${wanted.length} "Category:" tabs asked for; nothing was written.`);
    }
    wanted.forEach((t, i) => values.set(t, got[i]?.values ?? []));
  }
  const read = familiesFromTabs(titles.map((title) => ({ title, values: values.get(title) })));
  for (const line of readLines(read, titles.length)) (line.startsWith("WARNING") ? console.warn : console.log)(line);

  if (!dry && read.families.length === 0) {
    throw new Error(
      `no family: the sheet has no "Category:" tab with a name (${titles.length} tab(s) in it). Refusing to write anything; ` +
      "check TAXONOMY_SHEET_ID. The families stay as last read."
    );
  }

  const db = await connect(env);
  try {
    if (dry) {
      // What a real run would do, from the table as it is now: read-only, no lock.
      await db.query("begin read only");
      const marker = await hasMarker(db);
      const rows = await readRows(db, { marker, lock: false });
      const plan = planTaxonomy(read.families, rows, { replace: flags.replace, maxRemovals });
      for (const line of planLines(plan, { marker, ...flags, prefix: "--dry-run: " })) console.log(line);
      if (read.families.length === 0) console.log("--dry-run: no family, so a real run would refuse and write nothing.");
      await db.query("rollback");
      console.log("--dry-run: no DB writes.");
      return { dry: true, marker, read, plan };
    }

    await db.query("begin");
    // lead_categories is read by Pass B, the feed and the filter bar: wait at most 5 s for a lock.
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query("SET LOCAL statement_timeout = '60s'");
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('${LOCK_KEY}'))`);
    const marker = await hasMarker(db);
    const rows = await readRows(db, { marker, lock: true });
    const plan = planTaxonomy(read.families, rows, { replace: flags.replace, maxRemovals });
    if (plan.tooMany) throw new Error(tooManyMessage(plan, flags.replace));

    // 1. Unmark first: the unique index on lower(name) of the marked rows never holds two of a name.
    if (marker && plan.unmark.length) {
      await db.query(`UPDATE lead_categories SET on_category_tab = false WHERE id = ANY($1::uuid[])`, [plan.unmark.map((r) => r.id)]);
    }
    // 2. Each family's row: the tab's spelling (by id: a case-only rename keeps the row), the keywords, the mark.
    for (const u of plan.updates) {
      await db.query(
        marker
          ? `UPDATE lead_categories SET name = $2, keywords = $3::text[], on_category_tab = true, category_tab_read_at = now() WHERE id = $1`
          : `UPDATE lead_categories SET name = $2, keywords = $3::text[] WHERE id = $1`,
        [u.id, u.name, u.keywords]
      );
    }
    // 3. New families, marked.
    for (const f of plan.inserts) {
      await db.query(
        marker
          ? `INSERT INTO lead_categories (name, keywords, on_category_tab, category_tab_read_at) VALUES ($1, $2::text[], true, now())`
          : `INSERT INTO lead_categories (name, keywords) VALUES ($1, $2::text[])`,
        [f.name, f.keywords]
      );
    }
    // 4. By hand only: --replace deletes the rows on no "Category:" tab, --prune clears what they categorised.
    let pruned = null;
    if (flags.replace && plan.deletes.length) {
      await db.query(`DELETE FROM lead_categories WHERE id = ANY($1::uuid[])`, [plan.deletes.map((r) => r.id)]);
      if (flags.prune) pruned = await pruneDeleted(db, plan.deletes.map((r) => r.name));
    }
    await db.query("commit");

    for (const line of planLines(plan, { marker, ...flags })) console.log(line);
    if (pruned) {
      console.log(
        `pruned (--prune): ${pruned.companies} companies and ${pruned.leads} leads had a keyword or ai category among the ` +
        "deleted names; cleared."
      );
    }
    const changed = plan.updates.filter((u) => u.added.length || u.removed.length).length;
    console.log(
      `\nsynced: ${plan.updates.length + plan.inserts.length} families${marker ? " marked" : ""} (${plan.inserts.length} new, ` +
      `${plan.renames.length} renamed, ${changed} with keyword changes)` +
      `${marker ? `; ${plan.unmark.length} unmarked` : ""}` +
      `; ${flags.replace ? `${plan.deletes.length} deleted` : `${plan.kept.length + plan.sameName.length} other row(s) kept`}` +
      `; lead_categories now holds ${rows.length + plan.inserts.length - plan.deletes.length} rows.`
    );
    return { dry: false, marker, read, plan, pruned };
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  } finally {
    await db.end();
  }
}

// Only when run as a script: the test imports main() and runs it itself.
const IS_MAIN = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (IS_MAIN) {
  main().catch((e) => {
    console.error(e?.skipped ? e.message : `taxonomy sync failed: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
