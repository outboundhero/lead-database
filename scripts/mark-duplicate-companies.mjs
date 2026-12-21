#!/usr/bin/env node
// mark-duplicate-companies.mjs: today's duplicates (C6, migration 164, build
// stage 7), under the street rule (option B, 2026-12-18: rows at two or more
// different streets are different companies) with its website refinement
// (2026-12-18/19: streets whose rows share a website of their own are one
// company). Rows of a client's Companies (pipeline) table worked before the
// "Duplicate of" step was on, grouped into companies (the same name, city and
// state at the same street, or at streets joined by the same website; a row
// with no street joins the name's only company there, and with two or more
// companies the rows with no street are a company of their own; the no-name
// and no-place forms as before) and marked as the step marks them. The rules
// are in scripts/lib/enrich/duplicate-backfill.mjs and company-street.mjs.
//
//   node --env-file=.env.local scripts/mark-duplicate-companies.mjs [--client=ABC,XYZ] [--review-out=<file>] [--verdicts=<file>] [--verbose]
//   node --env-file=.env.local scripts/mark-duplicate-companies.mjs --apply [--client=ABC,XYZ] [--verdicts=<file>]
//   node --env-file=.env.local scripts/mark-duplicate-companies.mjs --undo [--client=ABC,XYZ] [--dry-run]
//
// The dry run (the default) reads every worked row in read-only transactions
// (SET LOCAL only, never a session SET), keys each with the worker's lists
// (the shared websites counted now, as --apply's refresh will count them),
// reads its street from its office cell, and prints what --apply would do:
// the groups, the rows it would mark (how many pass the client's rules, how
// many are listed today and would be unlisted), the rows with no city or
// state matched by name and website, the street rule's counts (the streets,
// the street companies, the companies of two or more streets joined by a
// website and their rows and streets, the bases a website makes one company
// that option B would have kept apart, the rows with no street joined to their
// name's one company, the companies with no street where the name has two or
// more, the names the 12-16 rule made one company that are now kept apart,
// the rows in no company), the rows left to the live step (queued, running
// or held; their office cell not done; the bases and keys left whole while a
// row the scan can't judge holds one of their records, or would get one: a
// row in its first pass, which has no summary yet, or one queued or being
// worked; left by the self-check, expected 0), the records to claim, replace
// (of them, those held by deleted rows, whose general email answers go to the
// new holder) or drop, the riskiest merges (two or more websites of their own
// in one company; listed rows folding into an own row with another website,
// or none; rows of another company listed on a listing key a duplicate gives
// up), and the contacts that would move to their company's own row (build
// stage 10: General and People emails under the rows it would mark, how many
// are usable and new, so promotable once the own row is listed, and how many
// are at the duplicate's own website where the own row has another), and the
// listing check's rows: the Companies rows of the clients whose listing is out
// of step with their contacts or their mark now, which --apply relists after
// its passes (all of them, not only the rows it marks: the re-review's NF4).
// Nothing is written to the database.
//
// --review-out  writes the 55-group review file there (a CSV, one line per
//               row: its street and street key, the company's record key in
//               "company", a blank your_verdict). It must be outside this
//               public repository: it names clients. The sample over-samples
//               the street rule's riskiest merges, on a fixed seed (--seed to
//               change it).
// --verdicts    the reviewed file: "no" on a line takes that row out of its
//               name in that town (a row split), "all different" takes every
//               row of that company out (a row split each, never the whole
//               key; blank or yes: the same company). The dry run shows what
//               they change; --apply writes them to enrich_company_splits
//               first. Any other word stops the run, with its line, and so
//               does a file drawn before the street rule (no "company"
//               column): exit 2, nothing written. With --client only those
//               clients' lines are read (the others are counted, left out),
//               and a line whose row has changed since the review (gone, its
//               key, or its street: it is another company now, never
//               compared with that one) is left out, named, the dry run and
//               --apply alike.
// --apply       only with the owner's go after the review. It refuses (exit 2)
//               until the enrichment worker running lists company_records,
//               general_search (the switch also lets a company's rows share
//               its recorded email search), company_records_street (the
//               street rule) and company_records_site (its website
//               refinement), while a Companies table in scope lacks the
//               "Duplicate of" column or its street input (run the recompile
//               first), and while the database and its WAL take
//               company_pipeline.bulk_write_limit_gib (118 GiB) or more; it
//               looks again between pages and stops there. Then: refreshes the
//               shared websites, writes the verdicts, claims each company's own
//               row under its base's lock (the live claim's: a name, or a
//               website, in a town; a base whose records changed since the
//               scan is left to the live step; live claims win), switches the
//               check on for the clients and waits 35 s (--settle-seconds) for
//               the worker to read it, marks the duplicates (done, waiting or
//               error rows, each only when the live step's decision on its
//               base as it now is says the same; a row being worked is left to
//               the live step), moves each marked row's contacts under its own row,
//               relists, and makes one catch-up pass; last it relists the rows
//               whose listing is out of step with their contacts or their mark
//               (a run stopped part way left them so; every such row of the
//               clients, which the dry run counts). Nothing is deleted. Run
//               it again about an hour later: it changes only rows finished in
//               between; after a run that stopped or failed part way, run it
//               again too (it puts the listings right).
// --undo        switches the check off (for --client, those clients only),
//               puts each untouched mark of this script back (its outcome and
//               listing, no row queued, nothing paid), clears the rest and
//               queues those rows (they then work as before the switch and
//               may pay), moves every contact a mark moved back under the row
//               it was found under, queues each company's own row whose
//               general email search holds another row's answer (with the
//               check off a row keeps only its own: it searches for itself
//               and may pay), drops the clients' company records and relists
//               the rows whose listing is out of step (every such row of the
//               clients). The bulk write limit applies. --undo --dry-run
//               counts what it would do, those rows too.
// --client      only these clients (a careful first run; the tests).
//
// Env: DATABASE_URL. Exit 0 done, 2 refused or stopped, 1 failed.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { COMPANY_RECORDS_CAPABILITY, COMPANY_SITE_CAPABILITY, COMPANY_STREET_CAPABILITY, DUPLICATE_COLUMN } from "./lib/enrich/company-records.mjs";
import {
  applyBackfill, BACKFILL_NOTE, checkVerdicts, contactsToMove, copiedAnswerRows, dryRunLists, insideRepo, listingCheckDryRun, movedContacts, parseVerdicts,
  planClient, readRecords, REVIEW_SEED, reviewCsv, reviewDetails, reviewSample, scanRows, totals, undoBackfill, verdictsOf, withSplits,
} from "./lib/enrich/duplicate-backfill.mjs";
import { checkHeadroom } from "./lib/enrich/headroom.mjs";
import { GENERAL_SEARCH_CAPABILITY } from "./lib/enrich/search-ledger.mjs";
import { normTag, readSettings } from "./lib/enrich/settings.mjs";
import { workerHasCapability } from "./lib/enrich/worker-check.mjs";

const REPO = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
/** How often, at most, --apply asks again how big the database is while it writes. */
const ROOM_EVERY_MS = 60_000;

const argv = process.argv.slice(2);
const KNOWN = new Set(["apply", "undo", "dry-run", "client", "review-out", "verdicts", "seed", "settle-seconds", "verbose"]);
const BOOL = new Set(["apply", "undo", "dry-run", "verbose"]);
const LISTS = new Set(["client"]);
/** @type {Record<string, any>} */
const opts = { client: [] };
function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}
for (let i = 0; i < argv.length; i++) {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
  if (!m || !KNOWN.has(m[1])) die(`unknown option ${argv[i]} (known: ${[...KNOWN].map((k) => `--${k}`).join(", ")})`);
  if (BOOL.has(m[1])) {
    if (m[2] !== undefined) die(`--${m[1]} takes no value`);
    opts[m[1]] = true;
    continue;
  }
  const v = m[2] ?? argv[++i];
  if (v === undefined || v.startsWith("--")) die(`--${m[1]} needs a value`);
  if (LISTS.has(m[1])) opts[m[1]].push(...v.split(",").map((t) => normTag(t)).filter(Boolean));
  else opts[m[1]] = v;
}
if (opts.apply && opts.undo) die("--apply and --undo don't go together");
if (opts["dry-run"] && opts.apply) die("--apply writes; leave --dry-run out (the dry run is the default)");
if (opts["review-out"] && (opts.apply || opts.undo)) die("--review-out is the dry run's: leave out --apply and --undo");
const seed = opts.seed === undefined ? REVIEW_SEED : Number(opts.seed);
if (!Number.isSafeInteger(seed) || seed < 0) die("--seed must be a whole number");
const settleS = opts["settle-seconds"] === undefined ? 35 : Number(opts["settle-seconds"]);
if (!Number.isFinite(settleS) || settleS < 0 || settleS > 600) die("--settle-seconds must be from 0 to 600");
if (opts["review-out"]) {
  opts["review-out"] = path.resolve(opts["review-out"]);
  if (insideRepo(opts["review-out"], REPO)) die("Refused: the review file names clients, so it is never written inside this public repository. Give a path outside it.", 2);
}
if (!process.env.DATABASE_URL) die("DATABASE_URL is not set");

const tags = opts.client.length ? [...new Set(opts.client)] : null;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, keepAlive: true });
pool.on("error", (e) => console.error(`database connection: ${e.message}`));
const fmt = (/** @type {number} */ n) => Number(n ?? 0).toLocaleString("en-US");
const one = async (/** @type {string} */ sql, /** @type {unknown[]} */ params = []) => (await pool.query(sql, params)).rows[0];

/** The scope's counts: rows marked as duplicates and company records. */
async function counts() {
  const r = await one(
    `SELECT (SELECT count(*) FROM enrich_companies e WHERE e.template = 'companies_v2' AND e.duplicate_of IS NOT NULL
               AND ($1::text[] IS NULL OR e.client_tag = ANY($1::text[])))::int AS marked,
            (SELECT count(*) FROM enrich_company_records r WHERE $1::text[] IS NULL OR r.client_tag = ANY($1::text[]))::int AS records`,
    [tags]
  );
  return { marked: r.marked, records: r.records };
}

let code = 0;
try {
  const ready = await one(
    `SELECT to_regclass('public.enrich_company_records') IS NOT NULL AND to_regclass('public.enrich_company_duplicates') IS NOT NULL
        AND to_regclass('public.enrich_company_splits') IS NOT NULL AND to_regclass('public.enrich_shared_sites') IS NOT NULL
        AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_companies'::regclass AND attname = 'duplicate_of' AND NOT attisdropped)
        AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_contacts'::regclass AND attname = 'moved_from' AND NOT attisdropped) AS ok`
  );
  if (!ready.ok) {
    console.log("Stopped: migration 164 is not applied (enrich_company_records, enrich_company_duplicates, enrich_companies.duplicate_of, " +
      "enrich_contacts.moved_from). Nothing written.");
    code = 2;
  } else if (opts.undo) {
    code = await undo();
  } else {
    code = await dryRunOrApply();
  }
} catch (e) {
  // A write stopped part way (a lock waited on past its retries, a lost connection): what was committed stays, a run
  // again writes no row twice and puts the listings right.
  console.error(`Failed: ${/** @type {any} */ (e)?.message ?? e}${opts.apply || opts.undo ? " Run it again: it goes on from what was written." : ""}`);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);

/** The dry run, or --apply. */
async function dryRunOrApply() {
  const settings = await readSettings(pool, { maxAgeMs: 0 });
  let verdicts = { splits: /** @type {ReturnType<typeof parseVerdicts>["splits"]} */ ([]), bad: /** @type {string[]} */ ([]) };
  if (opts.verdicts) {
    verdicts = parseVerdicts(fs.readFileSync(path.resolve(opts.verdicts), "utf8"));
    if (verdicts.bad.length) {
      console.log(`Stopped: the review file's verdicts can't all be read:\n  ${verdicts.bad.join("\n  ")}\nNothing written.`);
      return 2;
    }
    // Only the --client clients' lines, in the dry run and in --apply alike.
    const mine = verdictsOf(verdicts.splits, tags);
    verdicts = { ...verdicts, splits: mine.splits };
    console.log(`The review file's verdicts: ${verdicts.splits.length} row split(s) (${verdicts.splits.filter((s) => s.why === "all different").length} for ` +
      "companies all different).");
    if (mine.other) console.log(`  ${fmt(mine.other)} verdict line(s) of clients outside --client left out.`);
  }
  // A table is ready with the "Duplicate of" column and its street input (the street rule reads the row's street).
  const { rows: tables } = await pool.query(
    `SELECT t.client_tag, EXISTS (SELECT 1 FROM enrich_columns c WHERE c.table_id = t.id AND c.key = $2 AND c.inputs ? 'street') AS has_column
       FROM enrich_tables t WHERE t.template = 'companies_v2' AND ($1::text[] IS NULL OR t.client_tag = ANY($1::text[]))`,
    [tags, DUPLICATE_COLUMN]
  );
  const unready = tables.filter((t) => !t.has_column).map((t) => t.client_tag);

  if (!opts.apply) {
    const base = await dryRunLists(pool);
    // The verdicts as --apply would write them: a line whose row has changed since the review is left out.
    const fit = verdicts.splits.length ? await checkVerdicts(pool, verdicts.splits, { lists: base }) : { ok: [], skipped: [] };
    if (fit.skipped.length) {
      console.log(`  ${fmt(fit.skipped.length)} verdict line(s) whose row has changed since the review left out (--apply leaves them out too): ` +
        `${fit.skipped.slice(0, 20).map((s) => `line ${s.line}: ${s.why}`).join("; ")}${fit.skipped.length > 20 ? "; ..." : ""}.`);
    }
    const lists = fit.ok.length ? withSplits(base, fit.ok) : base;
    console.log(`Shared websites counted now: ${fmt(base.sharedCounted)} domains used by more than 3 names (written nowhere).`);
    const scanned = await scanRows(pool, { tags, lists, onPage: (n) => (n > 0 && n % 50_000 === 0 ? console.log(`  read ${fmt(n)} rows...`) : undefined) });
    const records = await readRecords(pool, { tags });
    const claimAt = Date.now();
    const plans = [...scanned.entries()].map(([tag, rows]) => planClient({ tag, rows, records: records.get(tag) ?? null, lists, claimAt }));
    const t = totals(plans);
    if (opts.verbose) {
      for (const p of plans.filter((x) => x.stats.groups || x.stats.already)) {
        console.log(`  ${p.tag}: ${fmt(p.stats.groups)} groups, ${fmt(p.stats.marks)} to mark (${fmt(p.stats.passingMarks)} passing, ${fmt(p.stats.listedMarks)} listed), ` +
          `${fmt(p.stats.already)} already marked, ${fmt(p.stats.noPlaceMatched)} with no city or state matched`);
      }
    }
    console.log(
      `Dry run: ${fmt(t.groups)} groups; ${fmt(t.marks)} rows would be marked as duplicates (${fmt(t.passingMarks)} pass the client's rules; ` +
        `${fmt(t.listedMarks)} are listed today and would be unlisted); ${fmt(t.noPlaceMatched)} rows with no city or state match by name and website` +
        `${t.noPlaceGrouped ? `, ${fmt(t.noPlaceGrouped)} more among themselves` : ""}.`
    );
    console.log(
      `  The street rule: ${fmt(t.bases)} bases (a name, or a website, in a town); ${fmt(t.streets)} streets; ${fmt(t.streetCompanies)} street companies; ` +
        `${fmt(t.joined)} rows with no street joined to their base's one company; ${fmt(t.noStreetCompanies)} companies with no street in bases with two or ` +
        `more companies; ${fmt(t.apart)} bases the 12-16 rule merged are now kept apart; ${fmt(t.free)} rows in no company (they don't pass the client's ` +
        "rules, and no row that does is in their company: never marked)."
    );
    console.log(
      `  Streets joined by a website of their own: ${fmt(t.siteCompanies)} companies of two or more streets (${fmt(t.siteCompanyRows)} rows, ` +
        `${fmt(t.siteStreets)} streets in all); ${fmt(t.siteBases)} bases are one company only through a website (option B would have kept their streets apart).`
    );
    const busy = (t.busyBases ?? 0) + (t.busyKeys ?? 0);
    const busyWords = busy
      ? `; ${fmt(busy)} bases or keys left whole while a row in its first pass (no summary yet), queued or being worked holds one of their ` +
        "records, or would be given one"
      : "";
    console.log(
      `  Already marked: ${fmt(t.already)}. Left to the live step (they check themselves when worked): ${fmt(t.left?.queued)} queued, ` +
        `${fmt(t.left?.running)} running, ${fmt(t.left?.held)} held; ${fmt(t.noOffice)} rows whose office cell is not done` +
        `${t.officeHeld ? ` (${fmt(t.officeHeld)} bases left whole: such a row holds one of their records)` : ""}${busyWords}; ` +
        `${fmt(t.selfCheck)} rows left by the self-check (expected 0)${t.selfCheckBases ? ` in ${fmt(t.selfCheckBases)} bases` : ""}. ` +
        `Groups with no row that passes the client's rules (nothing marked): ${fmt(t.noOwnGroups)}. Rows with no company key: ${fmt(t.noKey)}.`
    );
    console.log(
      `  Company records: ${fmt(t.claims)} to claim, ${fmt(t.replaced)} to replace` +
        `${t.fromGone ? ` (${fmt(t.fromGone)} held by deleted rows: their general email answers go to the new holder)` : ""}, ${fmt(t.releases)} to drop. ` +
        `Marked before but not a duplicate now (queued to check again): ${fmt(t.stale)}.`
    );
    console.log(
      `  Riskiest merges: ${fmt(t.riskyGroups)} companies have two or more websites of their own, or two or more streets joined by one ` +
        `(${fmt(t.riskyListed)} with two or more listed rows). Of the ${fmt(t.unlisted)} listed rows that would be unlisted, ${fmt(t.unlistedOwnOtherSite)} fold into an own row with another website ` +
        `of its own and ${fmt(t.unlistedOwnNoSite)} into one with none. On the listing keys they give up, ${fmt(t.relistOwn)} rows of the same company and ` +
        `${fmt(t.relistOther)} of another company would be listed.`
    );
    const moving = await contactsToMove(pool, plans);
    const [g, p] = [moving.general, moving.person];
    console.log(
      `  Contacts that move to their company's own row (nothing deleted): ${fmt(g.all)} general and ${fmt(p.all)} people under the rows it would mark; ` +
        `${fmt(g.usableNew)} general and ${fmt(p.usableNew)} people emails usable and new (not already leads), promotable once the own row is listed; ` +
        `${fmt(g.promoted)} and ${fmt(p.promoted)} promoted before. Of the usable new ones, ${fmt(g.otherSite)} general and ${fmt(p.otherSite)} people ` +
        "are at the duplicate's own website where its own row has another."
    );
    const listing = await listingCheckDryRun(pool, { tags });
    console.log(
      `  Listing check: ${fmt(listing.rows)} of the ${fmt(listing.looked)} Companies rows in scope are out of step with their contacts or their mark now ` +
        `(${fmt(listing.unlist)} duplicates still listed, ${fmt(listing.outcome)} with an Outcome that disagrees about "Duplicate of another row", ` +
        `${fmt(listing.counts)} whose stored counts are not their contacts': a relist may list one that qualifies), and ${fmt(listing.freeKeys)} listing keys ` +
        "rows wait on with no row listing them. --apply relists every one of them after its passes, not only the rows it marks."
    );
    if (unready.length) {
      console.log(`  ${fmt(unready.length)} Companies table(s) lack the "Duplicate of" column or its street input: --apply refuses until the recompile ` +
        "(scripts/recompile-pipeline-tables.mjs --apply --kinds=companies).");
    }
    if (opts["review-out"]) {
      const sample = reviewSample(plans.flatMap((p) => p.groups.map((g) => ({ ...g, tag: p.tag }))), { seed });
      const ids = sample.flatMap((s) => [s.group.own, ...s.group.dups, ...s.group.matched].map((r) => r.id));
      fs.writeFileSync(opts["review-out"], reviewCsv(sample, await reviewDetails(pool, ids)));
      const kinds = Object.entries(sample.reduce((m, s) => ({ ...m, [s.kind]: (m[s.kind] ?? 0) + 1 }), /** @type {Record<string, number>} */ ({})))
        .map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`).join(", ");
      console.log(`Review file written (${sample.length} groups, ${ids.length} rows: ${kinds}): ${opts["review-out"]}`);
    }
    console.log("Nothing written to the database.");
    return 0;
  }

  // --apply: the checks first. The worker runs the "Duplicate of" step by the street rule, and the 3-month general email
  // rule the switch lets a company's rows share.
  for (const [capability, what] of [[COMPANY_RECORDS_CAPABILITY, 'the "Duplicate of" step'], [GENERAL_SEARCH_CAPABILITY, "the 3-month general email rule"],
    [COMPANY_STREET_CAPABILITY, "the street rule"], [COMPANY_SITE_CAPABILITY, "the street rule's website joining"]]) {
    const w = await workerHasCapability(pool, capability, { what });
    console.log(w.text);
    if (!w.ok) return 2;
  }
  if (!tables.length) {
    console.log(`Stopped: ${tags ? "these clients have" : "no client has"} no Companies (pipeline) table. Nothing written.`);
    return 2;
  }
  if (unready.length) {
    console.log(`Stopped: ${fmt(unready.length)} Companies table(s) lack the "Duplicate of" column or its street input (${unready.slice(0, 20).join(", ")}` +
      `${unready.length > 20 ? ", ..." : ""}): run scripts/recompile-pipeline-tables.mjs --apply --kinds=companies first. Nothing written.`);
    return 2;
  }
  const limitGib = settings.company_pipeline.bulk_write_limit_gib;
  const room = await checkHeadroom(pool, { limitGib });
  console.log(room.text);
  if (!room.ok) return 2;
  let lastRoom = Date.now();
  let roomText = room.text;
  const checkRoom = async () => {
    if (Date.now() - lastRoom < ROOM_EVERY_MS) return true;
    lastRoom = Date.now();
    const r = await checkHeadroom(pool, { limitGib });
    roomText = r.text;
    return r.ok;
  };
  const before = await counts();
  console.log(`Before: ${fmt(before.marked)} rows marked as duplicates, ${fmt(before.records)} company records.`);
  const switchTags = [...new Set(tables.map((t) => normTag(t.client_tag)))];
  const r = await applyBackfill(pool, {
    tags, switchTags, verdicts: verdicts.splits, settleMs: settleS * 1000, checkRoom, log: (l) => console.log(l),
  });
  const after = await counts();
  const sum = r.passes.reduce((m, p) => ({
    marked: m.marked + p.marks.marked, unlisted: m.unlisted + p.marks.unlisted, relisted: m.relisted + p.marks.relisted + p.marks.freedListed,
    contacts: m.contacts + p.marks.contacts, general: m.general + p.marks.general, people: m.people + p.marks.people, usableNew: m.usableNew + p.marks.usableNew,
  }), { marked: 0, unlisted: 0, relisted: 0, contacts: 0, general: 0, people: 0, usableNew: 0 });
  const groups = r.passes[0]?.totals?.groups ?? 0;
  const moved = `${fmt(sum.contacts)} contacts moved to their company's own row (${fmt(sum.general)} general, ${fmt(sum.people)} people; ` +
    `${fmt(sum.usableNew)} usable and new).`;
  console.log(`After: ${fmt(after.marked)} rows marked as duplicates, ${fmt(after.records)} company records.`);
  if (r.stopped) {
    console.log(`Stopped part way: ${roomText} Marked ${fmt(sum.marked)} rows so far; ${moved} Run it again once there is room.`);
    return 2;
  }
  console.log(`Marked ${fmt(sum.marked)} rows as duplicates in ${fmt(groups)} groups; ${fmt(sum.unlisted)} unlisted, ${fmt(sum.relisted)} relisted. ` +
    `The duplicate check is on${tags ? ` for ${tags.join(", ")}` : ""}.`);
  console.log(moved);
  return 0;
}

/** --undo, or its dry run. */
async function undo() {
  if (opts["dry-run"]) {
    const r = await one(
      `SELECT count(*) FILTER (WHERE c.status = 'done' AND c.value ? 'marked' AND starts_with(coalesce(c.note, ''), $2))::int AS untouched,
              count(*)::int AS marked
         FROM enrich_companies e
         LEFT JOIN enrich_cells c ON c.row_id = e.row_id AND c.column_key = $3
        WHERE e.template = 'companies_v2' AND ($1::text[] IS NULL OR e.client_tag = ANY($1::text[]))
          AND (e.duplicate_of IS NOT NULL OR EXISTS (SELECT 1 FROM enrich_company_duplicates d WHERE d.row_id = e.row_id))`,
      [tags, BACKFILL_NOTE, DUPLICATE_COLUMN]
    );
    const c = await counts();
    const copied = (await copiedAnswerRows(pool, { tags })).filter((x) => x.run_status === "done" || x.run_status === "waiting").length;
    const back = await movedContacts(pool, { tags });
    console.log(`Dry run: --undo would switch the duplicate check off${tags ? ` for ${tags.join(", ")}` : ""}, put ${fmt(r.untouched)} marks of this script back ` +
      `(no row queued), clear ${fmt(r.marked - r.untouched)} marks of the worker's and queue those rows, and drop ${fmt(c.records)} company records. Nothing written.`);
    console.log(`It would move ${fmt(back.general + back.person)} contacts (${fmt(back.general)} general, ${fmt(back.person)} people) back under the rows they were found under.`);
    if (copied) console.log(`It would also queue ${fmt(copied)} company own rows whose general email search holds another row's answer (they search for themselves and may pay).`);
    const listing = await listingCheckDryRun(pool, { tags });
    console.log(`Its listing check would then relist the ${fmt(listing.rows)} Companies rows in scope out of step with their contacts or their mark now ` +
      `(${fmt(listing.unlist)} duplicates still listed, ${fmt(listing.outcome)} whose Outcome disagrees, ${fmt(listing.counts)} whose counts differ), ` +
      "besides the rows the marks put back.");
    return 0;
  }
  const settings = await readSettings(pool, { maxAgeMs: 0 });
  const room = await checkHeadroom(pool, { limitGib: settings.company_pipeline.bulk_write_limit_gib });
  console.log(room.text);
  if (!room.ok) return 2;
  const r = await undoBackfill(pool, { tags, settleMs: settleS * 1000, log: (l) => console.log(l) });
  console.log(`Duplicate check off${tags ? ` for ${tags.join(", ")}` : ""}; ${fmt(r.restored + r.cleared)} marks cleared and their outcomes put back ` +
    `(${fmt(r.restored)} of this script's, no row queued); ${fmt(r.queued)} rows marked by the worker queued again; ${fmt(r.records)} company records dropped.`);
  console.log(`${fmt(r.contacts)} contacts (${fmt(r.general)} general, ${fmt(r.people)} people) moved back under the rows they were found under.`);
  if (r.copied) console.log(`${fmt(r.copied)} company own rows whose general email search held another row's answer queued again (they search for themselves and may pay).`);
  if (r.listings) {
    console.log(`Listings checked: ${fmt(r.listings.relisted)} rows relisted (out of step with their contacts or their mark), ` +
      `${fmt(r.listings.freedListed)} listed on a key no row held.`);
  }
  if (r.busy) {
    console.log(`${fmt(r.busy)} rows were being worked and were left as they are: run --undo again in a few minutes.`);
    return 2;
  }
  return 0;
}
