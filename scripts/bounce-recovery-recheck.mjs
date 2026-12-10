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
// Usage:
//   node --env-file=.env.local scripts/bounce-recovery-recheck.mjs [--commit] [--max N]
// Without --commit nothing is written. --commit needs the 'bounce_recovery'
// switch on (enrich_settings, migration 151); --max defaults to the switch's
// recheck_max_per_run (20,000).
import { ADDRESSES_SQL, TTL_DAYS, argOf, finishRun, intArg, makePool, readSwitch, startRun, targetOf, tx } from "./lib/bounce-recovery.mjs";

const argv = process.argv.slice(2);
const COMMIT = argv.includes("--commit");
for (const a of argv) if (a.startsWith("--") && !["--commit", "--max"].includes(a)) throw new Error(`unknown option ${a}`);
const pool = makePool();
console.log(`bounce-recovery-recheck: ${targetOf()}${COMMIT ? "" : " (dry run)"}`);

let runId = null;
const counts = {};
try {
  const sw = await readSwitch(pool);
  if (!sw.present) throw new Error("enrich_settings has no 'bounce_recovery' row: apply migration 151 first");
  const max = argOf(argv, "max") === null ? sw.recheckMaxPerRun : intArg(argv, "max", 0, 1, 1_000_000);
  if (COMMIT && !sw.enabled) throw new Error("the 'bounce_recovery' switch is off: nothing queued (dry runs work while it is off)");

  // One read-only pass: the breakdown, and the addresses to queue now.
  const { summary, picked } = await tx(
    pool,
    async (c) => {
      const base = `
        WITH a AS (${ADDRESSES_SQL}),
        x AS (
          SELECT a.*,
                 l.is_bounced AS lead_bounced,
                 v.status AS v_status, v.validated_at AS v_at,
                 EXISTS (SELECT 1 FROM validation_queue q WHERE q.email = a.email) AS queued,
                 EXISTS (SELECT 1 FROM suppressed_emails s WHERE s.email = a.email) AS never_contact
            FROM a
            LEFT JOIN leads l ON l.email = a.email
            LEFT JOIN email_validations v ON v.email = a.email
           WHERE NOT a.is_out
        ),
        y AS (
          SELECT x.*,
                 CASE
                   WHEN never_contact THEN 'never-contact'
                   WHEN NOT (coalesce(lead_bounced, false) OR bounced_in_bison) THEN 'nothing to unlock'
                   WHEN v_at > now() - make_interval(days => $1) AND v_at > last_bounced_at THEN 'validated after the bounce'
                   WHEN v_at > now() - make_interval(days => $1) AND our_side_only THEN 'validated in the last ' || $1 || ' days'
                   WHEN v_at > now() - make_interval(days => $1) THEN 'waiting: last result predates the bounce'
                   WHEN queued THEN 'already queued'
                   ELSE 'to queue'
                 END AS bucket
            FROM x
        )`;
      const s = await c.query(`${base} SELECT bucket, count(*)::int AS n FROM y GROUP BY 1 ORDER BY 1`, [TTL_DAYS]);
      const p = await c.query(
        `${base} SELECT email FROM y WHERE bucket = 'to queue' ORDER BY our_side_only DESC, last_bounced_at DESC, email LIMIT $2`,
        [TTL_DAYS, max]
      );
      return { summary: Object.fromEntries(s.rows.map((r) => [r.bucket, r.n])), picked: p.rows.map((r) => r.email) };
    },
    { readOnly: true, timeout: "300s" }
  );
  Object.assign(counts, { ttlDays: TTL_DAYS, priority: sw.recheckPriority, max, addresses: summary, queuedNow: 0 });
  console.log(JSON.stringify({ switchOn: sw.enabled, ...counts, wouldQueue: picked.length }, null, 1));
  if (!COMMIT) {
    console.log("dry run: nothing written (add --commit to queue them)");
  } else {
    runId = await startRun(pool, "recheck", { ...sw, ttlDays: TTL_DAYS, max });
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
