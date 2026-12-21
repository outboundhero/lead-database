#!/usr/bin/env node
// recheck-facebook-emails.mjs: the rows the Facebook steps (C8) already worked,
// judged again by rules 2 (the C8 fix, 2026-12-22) with NO paid call, and the
// Facebook addresses the new rules no longer accept taken back. The rules are in
// scripts/lib/enrich/facebook-recheck.mjs (the plan) and facebook-retract.mjs
// (the retraction).
//
//   node --env-file=.env.local scripts/recheck-facebook-emails.mjs [--client=ABC,XYZ] [--rows-out=<file>] [--classes=<file>] [--verbose] [--no-new]
//   node --env-file=.env.local scripts/recheck-facebook-emails.mjs --apply [--client=ABC,XYZ] [--no-new] [--rows-out=<file>]
//   node --env-file=.env.local scripts/recheck-facebook-emails.mjs --undo [--dry-run] [--client=ABC,XYZ]
//
// The dry run (the default) writes nothing: it reads each Companies (pipeline)
// table in scope whose Facebook check is done, in read-only transactions, and
// prints per client (and in all) the rows read, the unchanged ones, each
// transition (old verdict -> new), what the retractions touch (usable
// contacts, companies listed now only through the address, promoted leads
// still there or deleted, contacts pushed into campaigns, contacts queued or
// held for the push), the new acceptances, the waits (answers never read: at
// most $0.0012 each, later, once AnyAPI's cap is above 0 and the switch is
// on), the rows left and why, the memory reuses, and "vendor calls: 0". It
// never prints an email address. What a row accepted before is read from its
// Facebook General rows (the General side), never from its write-to's cell
// alone, and a row holding a live one is read whatever its check says now (a
// pass with the switch off, an error or a wait cleared it): such a row is
// judged again from its free link and the shared memory.
//   --client    only these clients' tables
//   --classes   a JSON file (outside the repo) of row ids by class, as the page
//               review's reconstruction keeps them ({ WRONG: [...], DOUBTFUL:
//               [...], WRONG_REJECTED: [...] }; any other accepted row counts
//               as good): the same counts by class
//   --rows-out  a file (outside the repo; it holds page links): one line per row
//               that changes, as JSON: client, row id, old and new verdict, the
//               rule that decided, the page, the action, and the old General
//               rows' contacts' promotion and push states and lead ids
//   --verbose   one line per changed row on screen (addresses masked)
//   --no-new    an address accepted now is not written to General (its cells
//               only); it is still counted as a new acceptance, and a later
//               --apply without --no-new writes it (nothing else does: no pass
//               re-runs a done row when the switch goes on)
//
// --apply (its own go; the clients' Companies tables kept paused from the
// switch-off until it has finished: CLAUDE.md's deploy order) refuses
// (exit 2) until every running enrichment worker lists facebook_rules_v2,
// while a table in scope lacks rules 2's new inputs (recompile it first:
// recompile-pipeline-tables.mjs --kinds=companies), and while the database is
// over company_pipeline.bulk_write_limit_gib. It plans again from the live
// state, then writes pages of at most 50 rows (facebook-recheck.mjs
// applyPlans), puts the listings right after each commit, and ends with what
// it wrote, what it left, the listings that could not be put right (exit 4;
// the next --apply puts every re-checked row's listing right again) and the
// vendor-call counter (0; exit 3 if not). A second --apply writes nothing.
//
// --undo is for emergencies only: it puts back the cells the re-check wrote,
// restores the General rows it took back and takes back the ones it wrote new
// (wrong addresses included); --dry-run counts the rows it would touch.
//
// The script refuses to start (exit 2) with ANYAPI_API_KEY in its environment,
// and replaces fetch with a guard that throws and counts: no vendor or AI call
// can be made. Env: DATABASE_URL. SET LOCAL only, never a session SET.

import pg from "pg";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIONS } from "./lib/enrich/actions.mjs";
import { readOnly } from "./lib/enrich/bulk-write.mjs";
import {
  applyPlans, countPlans, facebookTables, hasRules2Inputs, installFetchGuard, keyRefusal, planAll, undoRecheck,
} from "./lib/enrich/facebook-recheck.mjs";
import { FACEBOOK_RULES_CAPABILITY } from "./lib/enrich/facebook.mjs";
import { checkHeadroom } from "./lib/enrich/headroom.mjs";
import { readSettings } from "./lib/enrich/settings.mjs";
import { workerHasCapability } from "./lib/enrich/worker-check.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const KNOWN = new Set(["apply", "undo", "dry-run", "client", "rows-out", "classes", "verbose", "no-new"]);
const BOOL = new Set(["apply", "undo", "dry-run", "verbose", "no-new"]);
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
  if (m[1] === "client") opts.client.push(...v.split(",").map((t) => t.trim()).filter(Boolean));
  else opts[m[1]] = v;
}
if (opts.apply && opts.undo) die("--apply and --undo are separate runs");
/** A file that may hold real data (page links, row ids) must be outside the repo. */
const outside = (/** @type {string} */ f) => {
  const p = resolve(f);
  if (p === REPO || p.startsWith(REPO + sep)) die(`${f} is inside the repo; give a path outside it (it holds real data)`, 2);
  return p;
};
const rowsOut = opts["rows-out"] ? outside(opts["rows-out"]) : null;
const classesFile = opts.classes ? outside(opts.classes) : null;

const refusal = keyRefusal(process.env);
if (refusal) die(refusal, 2);
if (!process.env.DATABASE_URL) die("DATABASE_URL is not set");
const guard = installFetchGuard();

/** @type {(p: any) => string} */
let classOf = () => "";
if (classesFile) {
  const c = JSON.parse(readFileSync(classesFile, "utf8"));
  const sets = Object.fromEntries(["WRONG", "DOUBTFUL", "WRONG_REJECTED", "MAYBE_WRONG_REJECTED"].map((k) => [k, new Set((c[k] ?? []).map(Number))]));
  classOf = (p) => {
    for (const k of ["WRONG", "DOUBTFUL", "WRONG_REJECTED", "MAYBE_WRONG_REJECTED"]) if (sets[k].has(p.id)) return k;
    return p.from === "email" ? "GOOD" : "REJECTED_BEFORE";
  };
}
const mask = (/** @type {unknown} */ s) => String(s ?? "").replace(/[^\s'"(<]+@[^\s'")>]+/g, "<address>");

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, keepAlive: true });
pool.on("error", (e) => console.error(`database connection: ${e.message}`));

/** Prints the counts of one group. */
function printGroup(name, g) {
  console.log(`\n${name}: ${g.rows} rows read, ${g.unchanged} unchanged; accepted ${g.accepted_before} before -> ${g.accepted_after} after`);
  for (const [k, n] of Object.entries(g.transitions).sort()) console.log(`  ${k}: ${n}`);
  const r = g.retract;
  console.log(
    `  taken back: ${r.rows} rows (usable contacts ${r.usable}; companies listed now only through that address ${r.listed_by_it}; ` +
      `promoted leads still there ${r.promoted_lead_exists}, deleted ${r.promoted_lead_gone}; pushed into campaigns ${r.pushed}; queued or held for the push ${r.queued_or_held})`
  );
  console.log(
    `  new acceptances: ${g.new}${opts["no-new"] ? " (--no-new: cells only; a later --apply without --no-new writes them)" : ""}; ` +
      `waits: ${g.waits} (at most $${(g.waits * 0.0012).toFixed(4)} of AnyAPI reads later); memory reuses: ${g.reused}`
  );
  const left = Object.entries(g.left);
  if (left.length) console.log(`  left: ${left.map(([k, n]) => `${n} ${k}`).join("; ")}`);
  if (g.from_template) console.log(`  ${g.from_template} rows planned with the template's inputs (their table is not recompiled yet)`);
}

let code = 0;
try {
  const settings = await readSettings(pool, { maxAgeMs: 0 });
  const tables = await facebookTables(pool, { clients: opts.client.length ? opts.client : null });
  const day = new Date().toISOString().slice(0, 10);
  if (!tables.length) {
    console.log("No Companies (pipeline) table with the Facebook columns in scope. Nothing written.");
  } else if (opts.undo) {
    if (!opts["dry-run"]) {
      const w = await workerHasCapability(pool, FACEBOOK_RULES_CAPABILITY, { what: "the Facebook steps' rules 2" });
      if (!w.ok) {
        console.log(w.text);
        code = 2;
      }
    }
    if (code === 0) {
      const r = await undoRecheck(pool, { tables, day, dryRun: opts["dry-run"] === true });
      console.log(opts["dry-run"]
        ? `Undo (dry run): ${r.rows} rows carry cells the re-check wrote. Nothing written.`
        : `Undone: ${r.rows} rows, ${r.cells} cells put back, ${r.restored} General rows restored, ${r.takenBack} taken back; left ${r.left.length}.`);
    }
  } else {
    const stale = tables.filter((t) => !hasRules2Inputs(t.columns)).map((t) => t.clientTag);
    console.log(`Tables in scope: ${tables.map((t) => `${t.clientTag}${t.paused ? " (paused)" : ""}`).join(", ")}`);
    if (stale.length) console.log(`Not recompiled yet (planned with the template's inputs; --apply refuses): ${stale.join(", ")}`);
    const plans = await planAll(pool, { tables, settings, day, noNew: opts["no-new"] === true, readOnly });
    const counts = countPlans(plans, { classOf: classesFile ? classOf : null });
    for (const [name, g] of Object.entries(counts)) if (!name.startsWith("class:") && name !== "All") printGroup(name, g);
    if (counts.All) printGroup("All", counts.All);
    else console.log("\nNo row in scope has a Facebook check done.");
    if (classesFile) {
      console.log("\nBy class (accepted before -> after; rows):");
      for (const [name, g] of Object.entries(counts)) if (name.startsWith("class:")) console.log(`  ${name.slice(6)}: ${g.rows} rows, accepted ${g.accepted_before} -> ${g.accepted_after}, waits ${g.waits}, left ${Object.values(g.left).reduce((a, b) => a + b, 0)}`);
    }
    if (opts.verbose) for (const p of plans) if (p.action !== "unchanged") console.log(`  ${p.clientTag} ${p.id}: ${p.action}, ${p.from} -> ${p.to}: ${mask(p.left ?? p.why).slice(0, 200)}`);
    if (rowsOut) {
      const lines = plans.filter((p) => p.action !== "unchanged").map((p) => JSON.stringify({
        client: p.clientTag, row: p.id, from: p.from, to: p.to, action: p.action, why: p.left ?? p.why, page: p.page, class: classesFile ? classOf(p) : undefined,
        contacts: p.contacts.filter(Boolean).map((k) => ({ promote_state: k?.promote_state, auto_push_state: k?.auto_push_state, push_batch: k?.auto_push_batch_id, lead_id: k?.lead_id, lead_exists: k?.lead_exists })),
      }));
      writeFileSync(rowsOut, `${lines.join("\n")}\n`);
      console.log(`\n${lines.length} changed rows written to ${rowsOut}`);
    }
    if (opts.apply) {
      const w = await workerHasCapability(pool, FACEBOOK_RULES_CAPABILITY, { what: "the Facebook steps' rules 2" });
      console.log(w.text);
      if (!w.ok) code = 2;
      if (code === 0 && stale.length) {
        console.log(`Stopped: ${stale.join(", ")} lack rules 2's inputs; recompile first (recompile-pipeline-tables.mjs --kinds=companies). Nothing written.`);
        code = 2;
      }
      if (code === 0) {
        const room = await checkHeadroom(pool, { limitGib: settings.company_pipeline.bulk_write_limit_gib });
        console.log(room.text);
        if (!room.ok) code = 2;
      }
      if (code === 0) {
        const r = await applyPlans(pool, plans, { tables, settings, day, writeTo: (ctx) => ACTIONS.write_to_table.run(ctx), log: opts.verbose ? (l) => console.log(`  ${l}`) : () => {} });
        console.log(
          `\nApplied: ${r.changed} rows changed (${r.retracted} with their Facebook address taken back, ${r.newRows} new General rows, ${r.waits} waiting), ` +
            `${r.written} cells written; left ${r.left.length}${r.left.length ? `: ${r.left.slice(0, 10).map((x) => `${x.id} (${mask(x.why)})`).join("; ")}` : ""}.`
        );
        const pushed = r.contacts.filter((k) => k.pushed);
        const kept = r.contacts.filter((k) => k.promote_state === "added" && k.lead_id && k.lead_exists);
        console.log(`  taken-back contacts: ${r.contacts.length}; pushed into campaigns before (reported, not undone): ${pushed.length}; their promoted leads still in the database (kept): ${kept.length}; lead ids cleared (deleted leads): ${r.contacts.filter((k) => k.lead_cleared).length}`);
        console.log(`  listings put right again for rows re-checked before: ${r.relisted}`);
        if (r.relistFailed.length) {
          console.log(`  listings NOT put right (run --apply again; it puts them right): ${r.relistFailed.length}: ${r.relistFailed.slice(0, 10).map((x) => `${x.id} (${mask(x.why)})`).join("; ")}`);
          code = 4;
        }
      }
    }
  }
} catch (e) {
  console.error(`Failed: ${mask(/** @type {any} */ (e)?.message ?? e)}`);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
console.log(`vendor calls: ${guard.calls}`);
if (guard.calls > 0) code = 3;
process.exit(code);
