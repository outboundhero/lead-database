#!/usr/bin/env node
// bounce-recovery-apply.mjs — applies bounce recovery to leads, with an undo.
//
//   flag_out  an 'out' address (a hard bounce on any install, migration 150)
//             whose lead is not marked bounced: is_bounced = true, bounce_type
//             'hard', so it stops going into any install.
//   restore   an address that is not 'out', whose lead is marked bounced with no
//             verdict or 'unknown' (the July-August imports; a lead an older
//             check called 'hard' is left alone), and whose validation says
//             'valid' under the rules in lib/bounce-recovery.mjs: is_bounced =
//             false again, bounce_type = its latest bounce's verdict.
// Never-contact leads are never touched. Each lead is re-checked under a row
// lock before it changes, and every change is logged in
// bounce_recovery_changes with the bounce fields before and after.
//
// Usage:
//   node --env-file=.env.local scripts/bounce-recovery-apply.mjs [--commit]
//        [--only flag_out|restore] [--max 50000] [--batch 1000] [--pace 250]
//   node --env-file=.env.local scripts/bounce-recovery-apply.mjs --undo <run id> [--commit]
// Without --commit nothing is written. --commit needs the 'bounce_recovery'
// switch on (and its flag_out / restore keys); an undo does not, because it is
// the way back. An undo skips every lead whose bounce fields changed since.
import {
  ADDRESSES_SQL, REASON_MAX, SOURCE, TTL_DAYS, argOf, finishRun, intArg, makePool, readSwitch, startRun, targetOf, tx,
} from "./lib/bounce-recovery.mjs";

const argv = process.argv.slice(2);
const KNOWN = new Set(["--commit", "--only", "--max", "--batch", "--pace", "--undo"]);
for (const a of argv) if (a.startsWith("--") && !KNOWN.has(a)) throw new Error(`unknown option ${a}`);
const COMMIT = argv.includes("--commit");
const UNDO = argOf(argv, "undo");
const ONLY = argOf(argv, "only");
if (ONLY && !["flag_out", "restore"].includes(ONLY)) throw new Error("--only must be flag_out or restore");
const MAX = intArg(argv, "max", 50_000, 1, 10_000_000);
const BATCH = intArg(argv, "batch", 1000, 1, 5000);
const PACE = intArg(argv, "pace", 250, 0, 60_000);
const FIELDS = ["is_bounced", "bounce_type", "bounce_reason", "bounced_at", "bounce_checked_at", "bounce_source"];
const LEAD_COLS = `id, email, is_suppressed, ${FIELDS.join(", ")}`;
const iso = (d) => (d == null ? null : new Date(d).toISOString());
const snap = (r) => ({
  is_bounced: r.is_bounced, bounce_type: r.bounce_type ?? null, bounce_reason: r.bounce_reason ?? null,
  bounced_at: iso(r.bounced_at), bounce_checked_at: iso(r.bounce_checked_at), bounce_source: r.bounce_source ?? null,
});
const same = (a, b) => FIELDS.every((f) => (a?.[f] ?? null) === (b?.[f] ?? null));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UPDATE_LEADS = `
  UPDATE leads AS l
     SET is_bounced = u.is_bounced, bounce_type = u.bounce_type, bounce_reason = u.bounce_reason,
         bounced_at = u.bounced_at, bounce_checked_at = u.bounce_checked_at, bounce_source = u.bounce_source
    FROM jsonb_to_recordset($1::jsonb) AS u(id uuid, is_bounced boolean, bounce_type text, bounce_reason text,
                                            bounced_at timestamptz, bounce_checked_at timestamptz, bounce_source text)
   WHERE l.id = u.id`;

const pool = makePool();
console.log(`bounce-recovery-apply: ${targetOf()}${UNDO ? ` undo of run ${UNDO}` : ""}${COMMIT ? "" : " (dry run)"}`);
let runId = null;
const counts = {};
try {
  if (UNDO) await undo(Number(UNDO));
  else await apply();
} catch (e) {
  if (runId !== null) await finishRun(pool, runId, counts, e.message).catch(() => {});
  console.error(`bounce-recovery-apply: ${e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

async function apply() {
  const sw = await readSwitch(pool);
  if (!sw.present) throw new Error("enrich_settings has no 'bounce_recovery' row: apply migration 151 first");
  const actions = ["flag_out", "restore"].filter((a) => (!ONLY || ONLY === a));
  if (COMMIT) {
    if (!sw.enabled) throw new Error("the 'bounce_recovery' switch is off: nothing changed (dry runs work while it is off)");
    for (const a of actions) if ((a === "flag_out" && !sw.flagOut) || (a === "restore" && !sw.restore)) {
      throw new Error(`the switch has ${a === "flag_out" ? "flag_out" : "restore"} turned off`);
    }
  }

  // Read-only: the breakdown and the candidates, in lead id order (lock order).
  const { breakdown, cands } = await tx(
    pool,
    async (c) => {
      const out = await c.query(
        `WITH a AS (${ADDRESSES_SQL})
         SELECT CASE WHEN l.id IS NULL THEN 'not in our database' WHEN l.is_suppressed THEN 'never-contact'
                     WHEN l.is_bounced THEN 'already marked bounced' ELSE 'to flag' END AS bucket, count(*)::int AS n
           FROM a LEFT JOIN leads l ON l.email = a.email WHERE a.is_out GROUP BY 1`
      );
      const back = await c.query(
        `WITH a AS (${ADDRESSES_SQL}),
         x AS (SELECT a.*, l.is_suppressed, l.bounce_type, v.status, v.validated_at
                 FROM a JOIN leads l ON l.email = a.email LEFT JOIN email_validations v ON v.email = a.email
                WHERE NOT a.is_out AND l.is_bounced)
         SELECT CASE
                  WHEN is_suppressed THEN 'never-contact'
                  WHEN bounce_type IS NOT NULL AND bounce_type <> 'unknown' THEN 'an older check called it ' || bounce_type
                  WHEN status IS NULL THEN 'not validated yet'
                  WHEN status <> 'valid' THEN 'validated ' || status
                  WHEN validated_at > last_bounced_at
                    OR (our_side_only AND validated_at > now() - make_interval(days => $1)) THEN 'to restore'
                  WHEN our_side_only THEN 'valid, but older than ' || $1 || ' days'
                  ELSE 'valid, but from before the bounce (no clear reason)'
                END AS bucket, count(*)::int AS n
           FROM x GROUP BY 1`,
        [TTL_DAYS]
      );
      const cand = await c.query(
        `WITH a AS (${ADDRESSES_SQL})
         SELECT 'flag_out' AS action, l.id, a.email, a.last_bounced_at, a.latest_verdict, a.evidence,
                NULL::text AS v_status, NULL::timestamptz AS v_at
           FROM a JOIN leads l ON l.email = a.email
          WHERE a.is_out AND NOT l.is_bounced AND NOT l.is_suppressed
         UNION ALL
         SELECT 'restore', l.id, a.email, a.last_bounced_at, a.latest_verdict, a.evidence, v.status, v.validated_at
           FROM a JOIN leads l ON l.email = a.email JOIN email_validations v ON v.email = a.email
          WHERE NOT a.is_out AND l.is_bounced AND NOT l.is_suppressed
            AND (l.bounce_type IS NULL OR l.bounce_type = 'unknown')
            AND v.status = 'valid'
            AND (v.validated_at > a.last_bounced_at
                 OR (a.our_side_only AND v.validated_at > now() - make_interval(days => $1)))
          ORDER BY 2`,
        [TTL_DAYS]
      );
      return {
        breakdown: {
          out: Object.fromEntries(out.rows.map((r) => [r.bucket, r.n])),
          bouncedInOurDatabaseNotOut: Object.fromEntries(back.rows.map((r) => [r.bucket, r.n])),
        },
        cands: cand.rows.filter((r) => actions.includes(r.action)),
      };
    },
    { readOnly: true, timeout: "300s" }
  );
  const todo = cands.slice(0, MAX);
  Object.assign(counts, {
    ttlDays: TTL_DAYS, actions, max: MAX, breakdown,
    candidates: { flag_out: cands.filter((x) => x.action === "flag_out").length, restore: cands.filter((x) => x.action === "restore").length },
    changed: { flag_out: 0, restore: 0 }, skippedUnderLock: 0,
  });
  console.log(JSON.stringify({ switchOn: sw.enabled, ...counts, thisRun: todo.length }, null, 1));
  if (!COMMIT) {
    console.log("dry run: nothing written (add --commit to apply)");
    return;
  }

  runId = await startRun(pool, "apply", { ...sw, ttlDays: TTL_DAYS, only: ONLY, max: MAX, batch: BATCH });
  const runAt = new Date().toISOString();
  const day = runAt.slice(0, 10);
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const done = await tx(pool, async (c) => {
      const { rows } = await c.query(`SELECT ${LEAD_COLS} FROM leads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [batch.map((x) => x.id)]);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const changes = [];
      for (const cand of batch) {
        const r = byId.get(cand.id);
        // Re-check under the lock: the lead may have changed since the read.
        const okNow = r && !r.is_suppressed && (cand.action === "flag_out"
          ? !r.is_bounced
          : r.is_bounced && (r.bounce_type === null || r.bounce_type === "unknown"));
        if (!okNow) {
          counts.skippedUnderLock++;
          continue;
        }
        const before = snap(r);
        const after = cand.action === "flag_out"
          ? {
            is_bounced: true,
            bounce_type: "hard",
            bounce_reason: `[bounce recovery ${day}] no such mailbox (hard bounce in Bison): ${cand.evidence ?? ""}`.slice(0, REASON_MAX),
            bounced_at: [before.bounced_at, iso(cand.last_bounced_at)].filter(Boolean).sort().at(-1) ?? null,
            bounce_checked_at: runAt,
            bounce_source: SOURCE,
          }
          : {
            ...before,
            is_bounced: false,
            bounce_type: cand.latest_verdict,
            bounce_reason: `[bounce recovery ${day}] restored: ${cand.latest_verdict} bounce; address validated ${cand.v_status} on ${iso(cand.v_at).slice(0, 10)}`.slice(0, REASON_MAX),
            bounce_checked_at: runAt,
          };
        changes.push({ lead_id: r.id, email: r.email, action: cand.action, before, after });
      }
      if (changes.length) {
        await c.query(
          `INSERT INTO bounce_recovery_changes (run_id, lead_id, email, action, before, after)
           SELECT $1, (x->>'lead_id')::uuid, x->>'email', x->>'action', x->'before', x->'after'
             FROM jsonb_array_elements($2::jsonb) AS x`,
          [runId, JSON.stringify(changes)]
        );
        await c.query(UPDATE_LEADS, [JSON.stringify(changes.map((x) => ({ id: x.lead_id, ...x.after })))]);
      }
      return changes;
    });
    for (const ch of done) counts.changed[ch.action]++;
    if (PACE && i + BATCH < todo.length) await sleep(PACE);
  }
  await finishRun(pool, runId, counts);
  console.log(`run ${runId}: flagged ${counts.changed.flag_out}, restored ${counts.changed.restore}, skipped under lock ${counts.skippedUnderLock}`);
}

async function undo(target) {
  if (!Number.isSafeInteger(target) || target <= 0) throw new Error("--undo needs a run id");
  const { rows: [run] } = await pool.query("SELECT id, kind, status FROM bounce_recovery_runs WHERE id = $1", [target]);
  if (!run) throw new Error(`run ${target} does not exist`);
  if (run.kind !== "apply") throw new Error(`run ${target} is a ${run.kind} run; only apply runs can be undone`);
  const { rows: changes } = await pool.query(
    "SELECT id, lead_id, email, action, before, after FROM bounce_recovery_changes WHERE run_id = $1 AND undone_at IS NULL ORDER BY lead_id",
    [target]
  );
  Object.assign(counts, { undoOf: target, toUndo: changes.length, undone: 0, changedSince: 0, leadGone: 0 });
  if (!COMMIT) {
    // Read the leads now, to say how many would go back.
    for (let i = 0; i < changes.length; i += BATCH) {
      const batch = changes.slice(i, i + BATCH);
      const { rows } = await pool.query(`SELECT ${LEAD_COLS} FROM leads WHERE id = ANY($1::uuid[])`, [batch.map((x) => x.lead_id)]);
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const ch of batch) {
        const r = byId.get(ch.lead_id);
        if (!r) counts.leadGone++;
        else if (same(snap(r), ch.after)) counts.undone++;
        else counts.changedSince++;
      }
    }
    console.log(JSON.stringify({ ...counts, wouldUndo: counts.undone }, null, 1));
    console.log("dry run: nothing written (add --commit to undo)");
    return;
  }
  runId = await startRun(pool, "undo", { undoOf: target }, target);
  for (let i = 0; i < changes.length; i += BATCH) {
    const batch = changes.slice(i, i + BATCH);
    await tx(pool, async (c) => {
      const { rows } = await c.query(`SELECT ${LEAD_COLS} FROM leads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [batch.map((x) => x.lead_id)]);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const back = [];
      for (const ch of batch) {
        const r = byId.get(ch.lead_id);
        if (!r) counts.leadGone++;
        else if (!same(snap(r), ch.after)) counts.changedSince++;
        else back.push(ch);
      }
      if (back.length) {
        await c.query(UPDATE_LEADS, [JSON.stringify(back.map((x) => ({ id: x.lead_id, ...x.before })))]);
        await c.query("UPDATE bounce_recovery_changes SET undone_at = now(), undo_run_id = $2 WHERE id = ANY($1::bigint[])", [back.map((x) => x.id), runId]);
        counts.undone += back.length;
      }
    });
    if (PACE && i + BATCH < changes.length) await sleep(PACE);
  }
  await finishRun(pool, runId, counts);
  console.log(`undo run ${runId} of run ${target}: put back ${counts.undone}, changed since ${counts.changedSince}, lead gone ${counts.leadGone}`);
}
