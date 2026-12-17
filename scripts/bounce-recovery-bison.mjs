#!/usr/bin/env node
// bounce-recovery-bison.mjs — clears Bison's own "bounced" mark on the
// sending-side bounces our checker says are valid, so they can be emailed
// again, with an undo (migration 154).
//
// Bison keeps a contact "bounced" on the install where it bounced and loads it
// into no campaign there while that holds. About 98% of these addresses are
// not marked bounced in our database, so this is what brings them back. A
// contact is a candidate when:
//   - its address is not 'out' (no hard bounce on any install);
//   - the scan saw it "bounced" on this install and has its Bison id;
//   - our checker says valid, under the apply step's restore rule (a result
//     newer than the last bounce, or, when every bounce was on our side, one
//     from the last VALIDATION_REVALIDATE_DAYS);
//   - it is not never-contact, and no run looked at it before (a failed
//     attempt is tried again).
// Each contact is read first and changed only when it is still "bounced" and
// is the same address (unsubscribed, or anything else, is never touched):
// PATCH /api/leads/{id}/update-status {"status":"unverified"}. The campaign it
// bounced in keeps its own "bounced" row, so it is never emailed there again.
// Every contact looked at is logged in bounce_recovery_bison.
//
// Usage:
//   node --env-file=.env.local scripts/bounce-recovery-bison.mjs [--install <domain>] [--max N]
//        counts only (no Bison call, nothing written)
//   node --env-file=.env.local scripts/bounce-recovery-bison.mjs --max N --commit [--install <domain>] [--pace 300]
//        changes at most N contacts (N at most 20,000); needs the 'bounce_recovery' switch on and its bison_reset key true
//   node --env-file=.env.local scripts/bounce-recovery-bison.mjs --undo <run id> [--only-out] [--commit]
//        sets each contact that run changed, and that still reads "unverified", to "unsubscribed"
//        (Bison can't set "bounced" back, and loads no unsubscribed contact); an undo needs no switch.
//        --only-out takes back only the contacts whose address is 'out' NOW (a hard bounce on any install,
//        e.g. one a later read of older bounces found); the rest of the run stays reset.
import {
  TTL_DAYS, argOf, finishRun, intArg, makePool, readSwitch, startRun, targetOf, tx,
} from "./lib/bounce-recovery.mjs";
import {
  BREAKDOWN_SQL, CANDIDATES_SQL, RESET_MAX, bisonClient, bisonKeys, resetBison, undoBison, undoCandidates,
} from "./lib/bounce-recovery-bison.mjs";

const argv = process.argv.slice(2);
const KNOWN = new Set(["--commit", "--max", "--install", "--pace", "--undo", "--only-out"]);
for (const a of argv) if (a.startsWith("--") && !KNOWN.has(a)) throw new Error(`unknown option ${a}`);
const COMMIT = argv.includes("--commit");
const UNDO = argOf(argv, "undo");
const ONLY_OUT = argv.includes("--only-out");
if (ONLY_OUT && UNDO === null) throw new Error("--only-out goes with --undo <run id>");
const INSTALL = argOf(argv, "install");
const PACE = intArg(argv, "pace", 300, 0, 10_000);
const MAX = argOf(argv, "max") === null ? null : intArg(argv, "max", 0, 1, RESET_MAX);

const pool = makePool();
console.log(`bounce-recovery-bison: ${targetOf()}${UNDO ? ` undo of run ${UNDO}${ONLY_OUT ? " (only the contacts now 'out')" : ""}` : ""}${COMMIT ? "" : " (dry run: no Bison call, nothing written)"}`);
let runId = null;
const counts = {};
try {
  if (UNDO) await undo(Number(UNDO));
  else await reset();
} catch (e) {
  console.error(`bounce-recovery-bison: ${e?.message ?? e}`);
  if (runId) await finishRun(pool, runId, counts, e?.message ?? String(e)).catch(() => {});
  process.exitCode = 1;
} finally {
  await pool.end();
}

async function reset() {
  const sw = await readSwitch(pool);
  if (!sw.present) throw new Error("enrich_settings has no 'bounce_recovery' row: apply migration 151 first");
  if (COMMIT) {
    if (!sw.enabled) throw new Error("the 'bounce_recovery' switch is off: nothing changed (dry runs work while it is off)");
    if (!sw.bisonReset) throw new Error("the switch's bison_reset key is not true: no Bison contact changed");
    if (MAX === null) throw new Error(`--commit needs --max (at most ${RESET_MAX.toLocaleString("en-US")} contacts a run)`);
  }
  const { breakdown, todo } = await tx(
    pool,
    async (c) => {
      const b = await c.query(BREAKDOWN_SQL, [TTL_DAYS]);
      const t = await c.query(CANDIDATES_SQL, [TTL_DAYS, INSTALL, MAX ?? RESET_MAX]);
      /** @type {Record<string, Record<string, number>>} */
      const per = {};
      for (const r of b.rows) (per[r.instance_url] ??= {})[r.bucket] = r.n;
      return { breakdown: per, todo: t.rows };
    },
    { readOnly: true, timeout: "300s" }
  );
  Object.assign(counts, { ttlDays: TTL_DAYS, install: INSTALL, max: MAX, breakdown, thisRun: todo.length });
  console.log(JSON.stringify({ switchOn: sw.enabled, bisonReset: sw.bisonReset, ...counts }, null, 1));
  if (!COMMIT) {
    console.log("dry run: nothing changed (add --max N --commit to change contacts)");
    return;
  }
  const keys = bisonKeys();
  const missing = [...new Set(todo.map((c) => c.instance_url))].filter((d) => !keys[d]);
  if (missing.length) throw new Error(`no Bison key for ${missing.join(", ")}: nothing changed`);
  runId = await startRun(pool, "bison_reset", { ...sw, ttlDays: TTL_DAYS, install: INSTALL, max: MAX, pace: PACE });
  let last = 0;
  const done = await resetBison(pool, runId, todo, {
    client: bisonClient({ keys }),
    paceMs: PACE,
    onProgress: (k) => {
      const n = k.reset + k.skipped + k.gone + k.failed;
      if (n - last >= 500 || n === todo.length) {
        last = n;
        console.log(`  ${n} of ${todo.length}: reset ${k.reset}, skipped ${k.skipped}, gone ${k.gone}, failed ${k.failed}`);
      }
    },
  });
  Object.assign(counts, { runId, done });
  await finishRun(pool, runId, counts);
  console.log(JSON.stringify({ runId, done }, null, 1));
}

async function undo(ofRunId) {
  if (!Number.isInteger(ofRunId) || ofRunId < 1) throw new Error("--undo needs a run id");
  const { rows: [run] } = await pool.query("SELECT id, kind, status FROM bounce_recovery_runs WHERE id = $1", [ofRunId]);
  if (!run) throw new Error(`no run ${ofRunId}`);
  if (run.kind !== "bison_reset") throw new Error(`run ${ofRunId} is a ${run.kind} run, not a bison_reset run`);
  const rows = await undoCandidates(pool, ofRunId, { onlyOut: ONLY_OUT });
  Object.assign(counts, { undoOf: ofRunId, onlyOut: ONLY_OUT, contacts: rows.length });
  console.log(JSON.stringify(counts, null, 1));
  if (!COMMIT) {
    console.log("dry run: nothing changed (add --commit to undo)");
    return;
  }
  const keys = bisonKeys();
  runId = await startRun(pool, "bison_undo", { undoOf: ofRunId, onlyOut: ONLY_OUT, pace: PACE }, ofRunId);
  const done = await undoBison(pool, runId, rows, { client: bisonClient({ keys }), paceMs: PACE });
  Object.assign(counts, { runId, done });
  await finishRun(pool, runId, counts);
  console.log(JSON.stringify({ runId, done }, null, 1));
}
