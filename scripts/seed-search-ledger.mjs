#!/usr/bin/env node
// seed-search-ledger.mjs: fills the search record (enrich_search_ledger, C7,
// migration 164, build stage 9) from the general email searches made before
// the worker recorded them: every paid C#31 and C#32 answer of every
// Companies (pipeline) row, one entry per company (the company key inside the
// client, else the row's own r1 key) holding the newest answer of each column
// across the company's rows. The rules are in scripts/lib/enrich/ledger-seed.mjs.
//
//   node --env-file=.env.local scripts/seed-search-ledger.mjs [--client=ABC,XYZ] [--verbose]
//   node --env-file=.env.local scripts/seed-search-ledger.mjs --apply [--client=ABC,XYZ]
//
// The dry run (the default) reads in read-only transactions (SET LOCAL only,
// never a session SET), keys each search with the worker's lists (the shared
// websites counted now, as --apply's refresh will count them, written
// nowhere) and prints how many company rows were searched since when, and how
// many companies it would record. Nothing is written to the database.
//
// --apply   refuses (exit 2) until the enrichment worker running lists
//           general_search (it records searches live with the same merge),
//           and while the database and its WAL take
//           company_pipeline.bulk_write_limit_gib (118 GiB) or more; it looks
//           again every minute between batches and stops there. Then it
//           refreshes the shared websites, keys the searches with the fresh
//           lists and writes the entries 500 a statement, each batch in its
//           own transaction, with the live path's per-column merge: an entry
//           the worker wrote since keeps its newer answers, and an entry
//           already as new is not written (a second run writes nothing). Run
//           it off-peak (about 130,000 entries).
// --client  only these clients (a careful first run; the tests).
// --verbose each client's counts.
//
// Env: DATABASE_URL. Exit 0 done, 2 refused or stopped, 1 failed.

import pg from "pg";
import { keyLists, refreshSharedSites } from "./lib/enrich/company-key-lists.mjs";
import { dryRunLists } from "./lib/enrich/duplicate-backfill.mjs";
import { checkHeadroom } from "./lib/enrich/headroom.mjs";
import { planSeed, scanSearches, seedCounts, writeSeed } from "./lib/enrich/ledger-seed.mjs";
import { GENERAL_SEARCH_CAPABILITY, GENERAL_SEARCH_KIND } from "./lib/enrich/search-ledger.mjs";
import { normTag, readSettings } from "./lib/enrich/settings.mjs";
import { workerHasCapability } from "./lib/enrich/worker-check.mjs";

/** How often, at most, --apply asks again how big the database is while it writes. */
const ROOM_EVERY_MS = 60_000;

const argv = process.argv.slice(2);
const KNOWN = new Set(["apply", "client", "verbose"]);
const BOOL = new Set(["apply", "verbose"]);
/** @type {{ apply?: boolean, verbose?: boolean, client: string[] }} */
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
    /** @type {any} */ (opts)[m[1]] = true;
    continue;
  }
  const v = m[2] ?? argv[++i];
  if (v === undefined || v.startsWith("--")) die(`--${m[1]} needs a value`);
  opts.client.push(...v.split(",").map((t) => normTag(t)).filter(Boolean));
}
if (!process.env.DATABASE_URL) die("DATABASE_URL is not set");

const tags = opts.client.length ? [...new Set(opts.client)] : null;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, keepAlive: true });
pool.on("error", (e) => console.error(`database connection: ${e.message}`));
const fmt = (/** @type {number} */ n) => Number(n ?? 0).toLocaleString("en-US");

/** The scope's entries already in the record. */
async function recorded() {
  const { rows: [r] } = await pool.query(
    `SELECT count(*)::int AS n FROM enrich_search_ledger WHERE kind = $1 AND ($2::text[] IS NULL OR client_tag = ANY($2::text[]))`,
    [GENERAL_SEARCH_KIND, tags]
  );
  return r.n;
}

let code = 0;
try {
  const { rows: [ready] } = await pool.query(
    `SELECT to_regclass('public.enrich_search_ledger') IS NOT NULL AND to_regclass('public.enrich_shared_sites') IS NOT NULL AS ok`
  );
  if (!ready.ok) {
    console.log("Stopped: migration 164 is not applied (enrich_search_ledger, enrich_shared_sites). Nothing written.");
    code = 2;
  } else {
    code = await seed();
  }
} catch (e) {
  console.error(`Failed: ${/** @type {any} */ (e)?.message ?? e}`);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);

async function seed() {
  const settings = await readSettings(pool, { maxAgeMs: 0 });
  const days = settings.company_pipeline.general_search_days;
  const limitGib = settings.company_pipeline.bulk_write_limit_gib;

  if (opts.apply) {
    const w = await workerHasCapability(pool, GENERAL_SEARCH_CAPABILITY, { what: "the 3-month general email rule" });
    console.log(w.text);
    if (!w.ok) return 2;
    const room = await checkHeadroom(pool, { limitGib });
    console.log(room.text);
    if (!room.ok) return 2;
  }

  let lists;
  if (opts.apply) {
    const r = await refreshSharedSites(pool);
    console.log(`Shared websites refreshed: ${fmt(r.domains)} domains used by more than 3 names.`);
    lists = await keyLists(pool, { maxAgeMs: 0 });
  } else {
    const l = await dryRunLists(pool);
    console.log(`Shared websites counted now: ${fmt(l.sharedCounted)} domains used by more than 3 names (written nowhere).`);
    lists = l;
  }

  let shown = 0;
  const scan = await scanSearches(pool, {
    tags,
    onPage: (n) => {
      if (n - shown < 50_000) return;
      shown = n;
      console.log(`  read ${fmt(n)} searches...`);
    },
  });
  const plan = planSeed(scan.searched, { lists, days });
  const c = seedCounts(plan.entries);
  const before = await recorded();
  if (opts.verbose) {
    const byTag = new Map();
    for (const e of plan.entries) byTag.set(e.client_tag, (byTag.get(e.client_tag) ?? 0) + 1);
    for (const [t, n] of [...byTag].sort()) console.log(`  ${t}: ${fmt(n)} companies`);
  }
  const since = plan.oldest ? plan.oldest.slice(0, 10) : null;
  const what =
    `${fmt(plan.rows)} company rows searched${since ? ` since ${since}` : ""}; ${fmt(c.entries)} companies to record ` +
    `(${fmt(c.found)} with an address found; ${fmt(c.first)} with a first email search, ${fmt(c.second)} with a second, ${fmt(c.both)} both; ` +
    `${fmt(c.r1)} keyed by their row alone, with no company key)`;
  const left = `Left out: ${fmt(scan.skipped.taken)} answers taken from the record, ${fmt(scan.skipped.noRun)} with no answered run, ${fmt(plan.noKey)} with no key.`;

  if (!opts.apply) {
    console.log(`Dry run: ${what}. ${fmt(before)} companies are recorded already: their newer answers are kept. Nothing written.`);
    console.log(`  ${left}`);
    return 0;
  }

  console.log(`To record: ${what}.`);
  console.log(`  ${left}`);
  let lastRoom = Date.now();
  let roomText = "";
  const checkRoom = async () => {
    if (Date.now() - lastRoom < ROOM_EVERY_MS) return true;
    lastRoom = Date.now();
    const r = await checkHeadroom(pool, { limitGib });
    roomText = r.text;
    return r.ok;
  };
  const w = await writeSeed(pool, plan.entries, {
    days, checkRoom, onBatch: (n) => (n % 20_000 === 0 ? console.log(`  written ${fmt(n)} of ${fmt(plan.entries.length)}...`) : undefined),
  });
  const after = await recorded();
  if (w.stopped) {
    console.log(`Stopped part way: ${roomText} Recorded ${fmt(w.inserted + w.merged)} companies so far; run it again once there is room.`);
    return 2;
  }
  console.log(
    `Recorded ${fmt(w.inserted + w.merged)} companies (${fmt(w.inserted)} new, ${fmt(w.merged)} merged into a record there); ` +
      `${fmt(w.unchanged)} left as they were (the record there was as new or newer). Recorded now: ${fmt(after)} companies (${fmt(before)} before).`
  );
  return 0;
}
