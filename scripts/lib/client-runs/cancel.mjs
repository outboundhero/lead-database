// Client runs (P4, step 3): a person cancels a lead run (POST
// /api/client-runs/cancel). Cancel means no new paid call, exactly as each
// engine's own Cancel on its tab means it:
//   - the AI Ark tab pulls the run started stop after the person in flight
//     (the statement of POST /api/aiark/runs/cancel); an export job AI Ark
//     already took would still be charged and read in (one-at-a-time pulls,
//     the only kind a run starts, never hold one);
//   - every part of its company pulls still queued or running stops, under the
//     client's pull lock that the worker's hand-off between parts takes too, so
//     no next part starts (the statement of POST /api/companies/runs/cancel);
//   - its people runs stop before their next paid call (cancelPeopleRun, the
//     people runs' own cancel);
//   - its Clay pulls (Find People and Find Companies from LinkedIn (Clay))
//     ask Clay nothing more after the page in flight, which is still written
//     (cancelClayRun, the Clay tab's own cancel: Clay counted that page);
// and their sources get their counts now, as those routes give them.
// Everything bought or pulled so far stays in the client's tables and is still
// worked.
//
// The run closes at once as cancelled: its steps that had not started are
// cancelled, the running ones end with the credits their engines spent so
// far, nothing stays held, and the note says who cancelled it. Leads added
// after this are not pushed by the run, and nothing more is counted for it.
// A manager's pull (trigger 'pull') is cancelled the same way: its people
// step's words say which of its two Clay pulls was going, or that run 2 was
// still waiting for the first pass (then it is never started: the engine's
// run-2 start locks the step and the run, in this order, and finds them
// cancelled).
// The worker moves only open runs, and every write it makes to a run or a step
// checks that it is still open or waiting (advance.mjs), so a look that was
// under way never starts or reopens anything. The steps are locked before the
// run, in the order the worker's step start takes them.
//
// Plain JavaScript: the route and the tests share it. Inside the caller's
// transaction; the run's numbers are counted once more after it commits
// (tally.mjs tallyRun, by the route).

import { CLAY_ENGINE, OPEN_STATUSES } from "./advance.mjs";
import { companyPartsOf } from "./tally.mjs";
import { cancelPeopleRun } from "../aiark/people-runs.mjs";
import { cancelClayRun } from "../clay/start.mjs";

const LOG_MAX = 50;
const fmt = (n) => Math.round(Number(n)).toLocaleString("en-US");
const uuids = (v) => (Array.isArray(v) ? v.map(String) : []);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** What a closed run's status says, for the refusal. */
const CLOSED_WORDS = { done: "done", stopped: "stopped", error: "over (it failed)", cancelled: "cancelled already", skipped: "skipped" };

/** A step's log with one more line, the newest LOG_MAX kept (as advance.mjs writes it). */
function logWith(log, text) {
  const list = Array.isArray(log) ? log : [];
  return JSON.stringify([...list, { at: new Date().toISOString(), text: String(text).slice(0, 500) }].slice(-LOG_MAX));
}

/** The credits a running step's engines have spent so far (a Clay pull spends Clay search results, no AI Ark credits). */
async function engineCredits(db, run, step) {
  if (step.engine === CLAY_ENGINE) return 0;
  if (step.engine === "aiark_company_runs") {
    return round2((await companyPartsOf(db, run, step.step)).reduce((n, x) => n + Number(x.credits_used ?? 0), 0));
  }
  const table = step.engine === "aiark_runs" ? "aiark_runs" : step.engine === "aiark_people_runs" ? "aiark_people_runs" : null;
  const ids = uuids(step.engine_ids);
  if (!table || !ids.length) return Number(step.credits_used ?? 0);
  const { rows: [r] } = await db.query(`SELECT coalesce(sum(credits_used), 0)::float8 AS n FROM ${table} WHERE id = ANY($1::uuid[])`, [ids]);
  return round2(r.n);
}

/** Why a step ended with the cancel, in plain words. */
function cancelReason(step, who, pull = false) {
  if (step.status !== "running") return `Cancelled ${who} before it started.`;
  // A pull's people step (advance.mjs): run 1, run 2's wait for the first pass, or run 2.
  const phase = pull && step.step === "people_linkedin" ? step.links?.pull?.phase : null;
  if (phase === "gate") return `Cancelled ${who} while run 2 waited for the new companies' first pass: run 2 was not started. What run 1 found stays and is still worked.`;
  if (phase === "run1") {
    return `Cancelled ${who} during run 1: its Clay pull was told to stop, so nothing more is asked of Clay (a page Clay already answered is still written), and run 2 was not started. What it found so far stays and is still worked.`;
  }
  if (phase === "run2") {
    return `Cancelled ${who} during run 2: its Clay pull was told to stop, so nothing more is asked of Clay (a page Clay already answered is still written). The companies it had not finished asking carry on in a later pull. What it found so far stays and is still worked.`;
  }
  switch (step.step) {
    case "push":
      return `Cancelled ${who}: new leads added after this are not pushed by the run.`;
    case "companies_maps":
      return `Cancelled ${who}: deliveries after this are not counted for the run.`;
    case "general_emails":
      return `Cancelled ${who}: general emails found after this are not counted for the run.`;
    default:
      return step.engine === CLAY_ENGINE
        ? `Cancelled ${who}: its Clay pull was told to stop, so nothing more is asked of Clay (a page Clay already answered is still written). What it found so far stays and is still worked.`
        : `Cancelled ${who}: its search was told to stop, so nothing more is bought. What it found so far stays and is still worked.`;
  }
}

/**
 * Cancels an open lead run inside the caller's transaction (see the note at
 * the top). Answers the run as it closed and the engine runs it stopped, or
 * why not: 404 no such run, 409 a run that is not open.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ runId: string, byName?: string | null }} opts  byName: who cancelled it, for the note
 * @returns {Promise<{ status: number, error: string }
 *   | { run: Record<string, any>, stopped: { pulls: string[], companyPulls: string[], peopleRuns: string[], clayPulls: string[] }, notes: string[] }>}
 */
export async function cancelClientRun(db, { runId, byName = null }) {
  const who = byName ? `by ${byName}` : "by a manager";
  // The steps, then the run: the order the worker's step start locks them in.
  const { rows: steps } = await db.query(`SELECT * FROM client_run_steps WHERE run_id = $1 ORDER BY position FOR UPDATE`, [runId]);
  const { rows: [run] } = await db.query(`SELECT * FROM client_runs WHERE id = $1 FOR UPDATE`, [runId]);
  if (!run) return { status: 404, error: "No such lead run" };
  const pull = run.trigger === "pull";
  if (!OPEN_STATUSES.includes(run.status)) {
    return { status: 409, error: `That ${pull ? "pull" : "lead run"} is not going: it is ${CLOSED_WORDS[run.status] ?? run.status}.` };
  }
  const tag = run.client_tag;
  const id = String(run.id);
  const notes = [];

  // The AI Ark tab pulls it started (POST /api/aiark/runs/cancel's statement).
  const { rows: pulls } = await db.query(
    `UPDATE aiark_runs
        SET status = 'cancelled',
            finished_at = CASE WHEN jsonb_typeof(progress->'job') = 'object' THEN finished_at ELSE now() END
      WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2 AND status IN ('queued', 'running')
      RETURNING id, pulled, source_id, jsonb_typeof(progress->'job') = 'object' AS holds_job`,
    [tag, id]
  );
  for (const p of pulls) {
    if (p.source_id) await db.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [p.source_id, p.pulled]);
  }
  if (pulls.some((p) => p.holds_job)) {
    notes.push("An AI Ark export this run asked for may already be with AI Ark: if AI Ark took it, it is still charged and its people are still read in, so nobody is lost.");
  }

  // Every part of its company pulls still going, under the client's pull lock (POST /api/companies/runs/cancel's statements).
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('aiark-company-run:' || $1))`, [tag]);
  const { rows: parts } = await db.query(
    `UPDATE aiark_company_runs
        SET status = 'cancelled', finished_at = coalesce(finished_at, now())
      WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2 AND status IN ('queued', 'running')
      RETURNING id, pulled, from_registry, source_id, registry_source_id, coalesce((progress->>'bought')::int, 0) AS returned`,
    [tag, id]
  );
  for (const r of parts) {
    const bought = Math.max(0, Number(r.pulled) - Number(r.from_registry));
    if (r.source_id) await db.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, Number(r.returned), bought]);
    if (r.registry_source_id) await db.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [r.registry_source_id, Number(r.from_registry)]);
  }

  // Its people runs: their own cancel.
  const { rows: going } = await db.query(
    `SELECT id FROM aiark_people_runs WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2 AND status IN ('queued', 'running', 'looked') ORDER BY created_at`,
    [tag, id]
  );
  const peopleRuns = [];
  for (const g of going) {
    const r = await cancelPeopleRun(db, { runId: g.id });
    if (r) peopleRuns.push(String(r.id));
  }

  // Its Clay pulls: the Clay tab's own cancel (under the client's Clay lock; the delivery gets its counts now). A
  // database without migration 158 has none.
  const { rows: [{ clay: hasClay }] } = await db.query(`SELECT to_regclass('public.clay_runs') IS NOT NULL AS clay`);
  const { rows: clayGoing } = hasClay
    ? await db.query(
        `SELECT id FROM clay_runs WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2 AND status IN ('queued', 'running') ORDER BY created_at`,
        [tag, id]
      )
    : { rows: [] };
  const clayPulls = [];
  for (const g of clayGoing) {
    const r = await cancelClayRun(db, { id: g.id });
    if (r) clayPulls.push(String(r.id));
  }

  // The steps: those not started are cancelled, the running ones end with what their engines spent.
  for (const s of steps.filter((x) => ["pending", "waiting", "running"].includes(x.status))) {
    const spent = s.status === "running" && s.engine ? await engineCredits(db, run, s) : Number(s.credits_used ?? 0);
    const reason = cancelReason(s, who, pull);
    await db.query(
      `UPDATE client_run_steps
          SET status = 'cancelled', reason_code = 'cancelled', reason = $2, next_try_at = NULL, credits_held = 0, credits_used = $3,
              finished_at = now(), log = $4::jsonb
        WHERE id = $1`,
      [s.id, reason, spent, logWith(s.log, reason)]
    );
  }

  const { rows: [{ used }] } = await db.query(`SELECT coalesce(sum(credits_used), 0)::float8 AS used FROM client_run_steps WHERE run_id = $1`, [id]);
  // Clay's search results its Clay pulls used (read, and possibly used by lost answers), when there were any.
  const { rows: [{ results }] } = hasClay
    ? await db.query(
        `SELECT coalesce(sum(fetched + lost_results), 0)::int AS results FROM clay_runs WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2`,
        [tag, id]
      )
    : { rows: [{ results: 0 }] };
  const clay = Number(results) > 0 ? ` ${fmt(results)} Clay search result${Number(results) === 1 ? "" : "s"} used.` : "";
  const note =
    run.mode === "preview"
      ? `Cancelled ${who}${run.status === "queued" ? " before the preview was planned" : ""}. Nothing was started.`
      : `Cancelled ${who}.${clay} ${fmt(used)} AI Ark credits spent.`;
  const { rows: [closed] } = await db.query(
    `UPDATE client_runs
        SET status = 'cancelled', reason_code = 'cancelled', stop_reason = $2, note = $3, held_credits = 0, used_credits = $4,
            finished_at = now(), paid_done_at = coalesce(paid_done_at, now()), next_check_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, `Cancelled ${who}`, note, round2(used)]
  );
  return { run: closed, stopped: { pulls: pulls.map((p) => String(p.id)), companyPulls: parts.map((p) => String(p.id)), peopleRuns, clayPulls }, notes };
}
