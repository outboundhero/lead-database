#!/usr/bin/env node
// recompile-pipeline-tables.mjs: brings every client's three pipeline tables
// (Companies, General, People), or only some of the three (--kinds), up to
// date with this code's templates (C6 and C7, migration 164, build stage 6).
// Most Companies tables are on an older compile and would never get the
// "Duplicate of" column or the Outcome's new lines otherwise: a table is
// recompiled only when a pull brings it up to date. The rules are in
// scripts/lib/enrich/recompile.mjs.
//
//   node --env-file=.env.local scripts/recompile-pipeline-tables.mjs [--kinds=companies[,inboxes,people]] [--client=ABC,XYZ] [--except=ABC] [--verbose]
//   node --env-file=.env.local scripts/recompile-pipeline-tables.mjs --apply [--kinds=companies[,inboxes,people]] [--client=ABC,XYZ] [--except=ABC]
//
// The dry run (the default) compiles each client's tables in memory and
// compares every column with the stored one, inside read-only transactions.
// It stops (exit 2) when any column that is not free would change its action,
// config, inputs, kind, run condition or phase (its saved answers would be paid
// for again), when a new paid column would be added, when a column would be
// removed with its cells, when the "Duplicate of" column would lose an input it
// has (the C6 review's D2: without its street input the step fails closed on
// every row of a client on the duplicate check), or when a formula other than
// the Outcome's would change. Nothing is written either way. Run it from main
// as it is: a clone older than the street rule has neither that refusal nor
// the street input, so its recompile takes the input away; the duplicate check
// goes off before one runs (CLAUDE.md, the C6 and C7 deploy section's off
// switches).
//
// --kinds   only these of each client's three tables, joined with commas:
//           companies, inboxes (the General table), people; all three when it
//           is not given (the command as it was). Only their columns are
//           planned, refused and written. A kind left out never stops the run:
//           the dry run, and --apply's plan, print one line for each such kind
//           (what the recompile would have refused in its tables, or that it
//           would refuse none of them), and --apply leaves its tables exactly
//           as they are (their note, columns and cells). C6/C7's go 4 runs
//           --kinds=companies: on 2026-12-18 the People tables lagged the
//           templates in ten paid steps' run conditions (template changes made
//           since they were compiled, e.g. Clay phase 2, the uploads' gates and
//           the client term rule), so a run of all three refused every client.
//           They keep their definitions until a pull recompiles them, or a
//           later decision.
// --apply   the same plan first (any refusal in the chosen kinds stops it,
//           nothing written), then one transaction a client under its
//           pipeline-tables lock: planned again for the same kinds, then those
//           tables written as ensurePipelineTables() writes them
//           (ensurePipelineKinds(), which ensurePipelineTables() is with all
//           three). It refuses (exit 2), whatever the kinds, until the
//           enrichment worker running lists company_records, general_search,
//           facebook_emails, facebook_rules_v2 and company_records_street,
//           checked in that order
//           (a refusal names the first one missing; the new worker is uploaded
//           first: it runs the "Duplicate of" step with the street rule, whose
//           street input the recompile adds, where an older worker would run
//           the rule of 12-16; it reads the Outcome's "Searched before,
//           nothing found"; and it knows the Facebook steps, C8, which the
//           recompile adds switched off), and while the database and its WAL take
//           company_pipeline.bulk_write_limit_gib (118 GiB) or more. Rows are
//           not worked again and no cell is touched: the next pass of each
//           row reuses its saved answers. Safe to run again: a client whose
//           chosen tables are current is not written.
// --client  only these clients (a careful first run; the tests).
// --except  every client but these (a client whose plan is refused).
// --verbose each client's plan.
//
// Env: DATABASE_URL. SET LOCAL only, never a session SET. No client name is
// written anywhere but this command's output.

import pg from "pg";
import { checkHeadroom } from "./lib/enrich/headroom.mjs";
import { COMPANY_RECORDS_CAPABILITY, COMPANY_STREET_CAPABILITY } from "./lib/enrich/company-records.mjs";
import { FACEBOOK_CAPABILITY, FACEBOOK_RULES_CAPABILITY } from "./lib/enrich/facebook.mjs";
import { applyRecompile, chosenKinds, describePlan, KINDS, kindTables, planRecompile, refusalLines, TABLE_WORDS } from "./lib/enrich/recompile.mjs";
import { GENERAL_SEARCH_CAPABILITY } from "./lib/enrich/search-ledger.mjs";
import { readSettings } from "./lib/enrich/settings.mjs";
import { workerHasCapability } from "./lib/enrich/worker-check.mjs";

/**
 * What the worker must list before --apply: it runs the "Duplicate of" step the recompile adds, the 3-month general
 * email rule whose taken answers the Outcome's new line reads, the Facebook steps (C8) the recompile adds, their rules 2
 * whose new inputs it gives the pick and the check (the C8 fix), and the street rule the step's street input is for
 * (C6, option B). Checked in this order; a refusal names the first one missing.
 */
const REQUIRED = Object.freeze([
  { capability: COMPANY_RECORDS_CAPABILITY, what: 'the "Duplicate of" step' },
  { capability: GENERAL_SEARCH_CAPABILITY, what: "the 3-month general email rule" },
  { capability: FACEBOOK_CAPABILITY, what: "the Facebook steps" },
  { capability: FACEBOOK_RULES_CAPABILITY, what: "the Facebook steps' rules 2" },
  { capability: COMPANY_STREET_CAPABILITY, what: "the street rule" },
]);

const argv = process.argv.slice(2);
const KNOWN = new Set(["apply", "client", "except", "kinds", "verbose"]);
const BOOL = new Set(["apply", "verbose"]);
/** @type {{ apply?: boolean, verbose?: boolean, client: string[], except: string[], kinds: string[] }} */
const opts = { client: [], except: [], kinds: [] };
const given = new Set();
function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}
for (let i = 0; i < argv.length; i++) {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
  if (!m || !KNOWN.has(m[1])) die(`unknown option ${argv[i]} (known: ${[...KNOWN].map((k) => `--${k}`).join(", ")})`);
  given.add(m[1]);
  if (BOOL.has(m[1])) {
    if (m[2] !== undefined) die(`--${m[1]} takes no value`);
    opts[m[1]] = true;
    continue;
  }
  const v = m[2] ?? argv[++i];
  if (v === undefined || v.startsWith("--")) die(`--${m[1]} needs a value`);
  opts[m[1]].push(...v.split(",").map((t) => t.trim()).filter(Boolean));
}
/** The kinds this run plans, refuses and writes (all three unless --kinds says otherwise). */
let kinds = [...KINDS];
if (given.has("kinds")) {
  try {
    kinds = chosenKinds(opts.kinds);
  } catch (e) {
    die(`--kinds: ${/** @type {any} */ (e)?.message ?? e}`);
  }
}
/** Some of the three: the words name the chosen tables, and the others are left as they are. */
const some = kinds.length < KINDS.length;
if (!process.env.DATABASE_URL) die("DATABASE_URL is not set");

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, keepAlive: true });
pool.on("error", (e) => console.error(`database connection: ${e.message}`));

let code = 0;
try {
  const settings = await readSettings(pool, { maxAgeMs: 0 });
  let done = 0;
  const plans = await planRecompile(pool, {
    tags: opts.client.length ? opts.client : null, except: opts.except, settings, kinds,
    onClient: (p) => {
      done++;
      if (opts.verbose) {
        const others = KINDS.filter((k) => p.unchosen[k]?.changes).map((k) => {
          const u = /** @type {{ refusals: unknown[], changes: number }} */ (p.unchosen[k]);
          return `${TABLE_WORDS[k]} ${u.changes} change(s)${u.refusals.length ? `, ${u.refusals.length} refused` : ""}`;
        });
        const what = p.skipped
          ? `left out: ${p.skipped}`
          : `${p.changes} change(s): ${p.added.length} added, ${p.allowed.length} Outcome, ${p.free.length} free, ${p.cosmetic.length} cosmetic` +
            (p.refusals.length ? `; REFUSED: ${refusalLines([p]).join("; ")}` : "") +
            (others.length ? `; not in --kinds (left as they are): ${others.join(", ")}` : "");
        console.log(`  ${p.tag} (${p.variant ?? "-"}): ${what}`);
      } else if (done % 25 === 0) console.log(`  planned ${done} clients...`);
    },
  });
  if (!plans.length) {
    console.log(opts.client.length ? "No pipeline tables for these clients. Nothing written." : "No client has pipeline tables. Nothing written.");
  } else {
    const d = describePlan(plans);
    if (!opts.apply) {
      for (const line of d.lines) console.log(line);
      code = d.ok ? 0 : 2;
    } else if (!d.ok) {
      for (const line of d.lines) console.log(line);
      code = 2;
    } else {
      console.log(
        `Plan: ${d.counts.changing.toLocaleString("en-US")} ${d.counts.changing === 1 ? "client's" : "clients'"} ${some ? kindTables(kinds) : "tables"} to recompile ` +
          `(${d.counts.current.toLocaleString("en-US")} already current); no paid step changes${some ? " in them" : ""}.`
      );
      for (const line of d.lines.slice(1)) console.log(line);
      for (const r of REQUIRED) {
        const w = await workerHasCapability(pool, r.capability, { what: r.what });
        if (!w.ok) {
          console.log(w.text);
          code = 2;
          break;
        }
        console.log(w.text);
      }
      if (code === 0) {
        const room = await checkHeadroom(pool, { limitGib: settings.company_pipeline.bulk_write_limit_gib });
        console.log(room.text);
        if (!room.ok) code = 2;
      }
      if (code === 0) {
        const tags = plans.filter((p) => !p.skipped && p.changes > 0).map((p) => p.tag);
        const r = await applyRecompile(pool, { tags, settings, kinds, log: (l) => console.log(`  ${l}`) });
        const left = KINDS.filter((k) => !kinds.includes(k)).map((k) => TABLE_WORDS[k]);
        console.log(
          `Recompiled ${r.recompiled.length.toLocaleString("en-US")} ${r.recompiled.length === 1 ? "client's" : "clients'"} ${some ? kindTables(kinds) : "tables"}` +
            `${r.current.length ? ` (${r.current.length} already current by then)` : ""}` +
            `${some ? `; their ${left.join(" and ")} tables left as they are` : ""}; no saved answer was touched.` +
            (r.refused.length ? ` Left as they were (their plan changed to a refusal): ${r.refused.map((x) => x.tag).join(", ")}.` : "") +
            (r.failed.length ? ` Failed: ${r.failed.map((x) => `${x.tag} (${x.error})`).join("; ")}.` : "")
        );
        code = r.refused.length || r.failed.length ? 1 : 0;
      }
    }
  }
} catch (e) {
  console.error(`Failed: ${/** @type {any} */ (e)?.message ?? e}`);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);
