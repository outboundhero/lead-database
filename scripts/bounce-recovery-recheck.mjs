#!/usr/bin/env node
// bounce-recovery-recheck.mjs — queues bounced addresses for a fresh validation.
//
// Picks addresses from bounce_recovery (migration 150) that are not 'out' and
// still need something a validation result would unlock:
//   - the lead is marked bounced in our database, or
//   - the contact is still "bounced" in Bison on some install.
// Skips addresses validated within the worker's re-check age (TTL, 90 days by
// default: the validation worker would drop them unchecked), already queued,
// or never-contact. Our-side-only addresses go first, then newest bounce first.
// They go into validation_queue (source 'bounce-recovery'), which the
// validation worker drains with daily credits only, as for every other address.
//
// The read goes in slices of --slice addresses (email order, default 10,000),
// each its own short read-only query (lib recheckPick), so it finishes however
// busy the database is; one read over all 1.1M addresses did not on 2026-12-18.
// The slices add up to the same breakdown and the same order as one read.
//
// Usage:
//   node --env-file=.env.local scripts/bounce-recovery-recheck.mjs [--commit] [--max N] [--slice N]
// Without --commit nothing is written. --commit needs the 'bounce_recovery'
// switch on (enrich_settings, migration 151); --max defaults to the switch's
// recheck_max_per_run (20,000).
import { TTL_DAYS, argOf, finishRun, intArg, makePool, readSwitch, recheckPick, startRun, targetOf, tx } from "./lib/bounce-recovery.mjs";

const argv = process.argv.slice(2);
const COMMIT = argv.includes("--commit");
for (const a of argv) if (a.startsWith("--") && !["--commit", "--max", "--slice"].includes(a)) throw new Error(`unknown option ${a}`);
const SLICE = intArg(argv, "slice", 10_000, 1, 200_000);
const pool = makePool();
console.log(`bounce-recovery-recheck: ${targetOf()}${COMMIT ? "" : " (dry run)"}`);

let runId = null;
const counts = {};
try {
  const sw = await readSwitch(pool);
  if (!sw.present) throw new Error("enrich_settings has no 'bounce_recovery' row: apply migration 151 first");
  const max = argOf(argv, "max") === null ? sw.recheckMaxPerRun : intArg(argv, "max", 0, 1, 1_000_000);
  if (COMMIT && !sw.enabled) throw new Error("the 'bounce_recovery' switch is off: nothing queued (dry runs work while it is off)");

  // Read-only, in slices: the breakdown, and the addresses to queue now.
  const fmt = (x) => x.toLocaleString("en-US");
  const { summary, picked, slices } = await recheckPick(pool, {
    max,
    slice: SLICE,
    onSlice: (p) => {
      if (p.slices % 10 === 0) console.log(`  read ${fmt(p.read)} addresses in ${fmt(p.slices)} slices: ${fmt(p.toQueue)} to queue so far`);
    },
  });
  Object.assign(counts, { ttlDays: TTL_DAYS, priority: sw.recheckPriority, max, slice: SLICE, slices, addresses: summary, queuedNow: 0 });
  console.log(JSON.stringify({ switchOn: sw.enabled, ...counts, wouldQueue: picked.length }, null, 1));
  if (!COMMIT) {
    console.log("dry run: nothing written (add --commit to queue them)");
  } else {
    runId = await startRun(pool, "recheck", { ...sw, ttlDays: TTL_DAYS, max, slice: SLICE });
    for (let i = 0; i < picked.length; i += 5000) {
      const chunk = picked.slice(i, i + 5000);
      const n = await tx(pool, (c) =>
        c
          .query(
            `INSERT INTO validation_queue (email, priority, source)
             SELECT e, $2, 'bounce-recovery' FROM unnest($1::text[]) AS e
             ON CONFLICT (email) DO UPDATE SET priority = least(validation_queue.priority, excluded.priority)`,
            [chunk, sw.recheckPriority]
          )
          .then((r) => r.rowCount)
      );
      counts.queuedNow += n;
    }
    await finishRun(pool, runId, counts);
    console.log(`run ${runId}: queued ${counts.queuedNow} address(es) for validation`);
  }
} catch (e) {
  if (runId !== null) await finishRun(pool, runId, counts, e.message).catch(() => {});
  console.error(`bounce-recovery-recheck: ${e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
