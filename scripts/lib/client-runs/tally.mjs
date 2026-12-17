// Client runs (P4): what each step of a run found, counted from the records
// that already hold it, never when a page loads. The worker's Lead runs step
// (advance.mjs) tallies an open run every few minutes, a step when it ends,
// and the run once more when it closes; then the numbers freeze with it.
// Counts only: no row per lead is copied anywhere.
//
// Where each number comes from:
//   people_aiark        its AI Ark tab pulls (aiark_runs: pulled, credits,
//                       bought before by any run, already in our database
//                       (the check before each buy), excluded by a keyword,
//                       the wrong size) and their adds (add.mjs addState:
//                       added as new leads, already in the database, waiting
//                       to be added, with no email)
//   companies_aiark     every part of its company pull (aiark_company_runs
//                       whose filters.client_run names the run and step:
//                       pulled, copied free from earlier pulls, bought before,
//                       credits) and the rows they wrote (enrich_rows by the
//                       parts' sources: in work, errors, passing the client's
//                       rules, each outcome)
//   decision_makers     its people runs (aiark_people_runs: companies,
//                       looked at, bought, copied free, held already,
//                       credits) and the People rows they wrote (good emails
//                       found, from enrich_contacts)
//   people_linkedin,    its Clay pulls (clay_runs, engine clay_runs: Find
//   companies_linkedin  People and Find Companies from LinkedIn (Clay)):
//                       Clay's results read, new rows written, already in
//                       the client's table, from an earlier Clay pull, past
//                       the people a company, skipped, possibly used by lost
//                       answers; then the rows they wrote, as the company pull's
//                       (companies) or the people runs' (people: in work, held
//                       for the people release, good emails, and the company
//                       rows built from their jobs). No AI Ark credits: their
//                       counts carry `clay: true` and no credits. A manager's
//                       pull's people step (trigger 'pull') holds run 1 and
//                       run 2: each is counted on its own too (`phases`:
//                       run 2's companies asked, found and at another
//                       company). (A run made
//                       before step 4 of the Clay work, whose LinkedIn steps
//                       started AI Ark engines, is still counted as those
//                       engines are.)
//   companies_maps      deliveries into the client's Companies table since
//                       the run started (enrich_sources kind maps: places,
//                       new rows, already in the table)
//   general_emails      the general inboxes found at the run's companies
//                       (enrich_contacts kind general found under the rows
//                       the run wrote, wherever they are listed since C6's
//                       stage 10), and how many are usable
//   push                the push batches the run queued (links.push.batches:
//                       leads, sent, failed, skipped at the cap or otherwise,
//                       new or reused from A3's marks) and what it held or
//                       dropped (links.push)
//
// Plain JavaScript with no writes but tallyRun's own: the worker and the
// tests share it.

import { addState } from "../aiark/add.mjs";
import { CAP_REASON } from "../campaign-cap.mjs";

/** How often an open run's numbers are counted again (a step that ends, and a run that closes, are counted at once). */
export const TALLY_EVERY_MS = 5 * 60_000;

const uuids = (v) => (Array.isArray(v) ? v.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : []);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} Db
 */

/** The parts of a step's company pull: every aiark_company_runs row the run started for that step, or whose chain it is. */
export async function companyPartsOf(db, run, step) {
  const { rows } = await db.query(
    `SELECT id, status, finished_at, pulled, from_registry, bought_before, credits_used::float8 AS credits_used, source_id, registry_source_id,
            stop_reason, last_error, size_requested, coalesce((progress->>'bought')::int, 0) AS returned, requests
       FROM aiark_company_runs
      WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2 AND filters->'client_run'->>'step' = $3
      ORDER BY created_at`,
    [run.client_tag, String(run.id), step]
  );
  return rows;
}

/** The rows a set of sources wrote, as the Companies table holds them now. */
async function companyRowsOf(db, sources) {
  if (!sources.length) return { rows: 0, in_work: 0, errors: 0, passing: 0, outcomes: {} };
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS rows,
            count(*) FILTER (WHERE r.run_status IN ('queued', 'running'))::int AS in_work,
            count(*) FILTER (WHERE r.run_status = 'error')::int AS errors,
            count(*) FILTER (WHERE e.passes)::int AS passing,
            coalesce((SELECT jsonb_object_agg(o.outcome, o.n) FROM (
               SELECT coalesce(e2.outcome, 'Not worked yet') AS outcome, count(*)::int AS n
                 FROM enrich_rows r2 LEFT JOIN enrich_companies e2 ON e2.row_id = r2.id
                WHERE r2.source_id = ANY($1::uuid[]) GROUP BY 1) o), '{}'::jsonb) AS outcomes
       FROM enrich_rows r LEFT JOIN enrich_companies e ON e.row_id = r.id
      WHERE r.source_id = ANY($1::uuid[])`,
    [sources]
  );
  return r;
}

/** The engine a Clay step starts (client_run_steps.engine; advance.mjs CLAY_ENGINE). */
const CLAY_ENGINE = "clay_runs";

/**
 * What a Clay step's pulls found (clay_runs by the step's engine ids), and the rows they wrote: a company pull's as the
 * company pulls' rows are counted; a people pull's People rows (in work, held for the people release, good emails)
 * and the company rows it built from their jobs.
 */
async function clayStepCounts(db, ids) {
  if (!ids.length) return {};
  const { rows: [p] } = await db.query(
    `SELECT count(*)::int AS pulls, min(kind) AS kind, coalesce(sum(fetched), 0)::int AS results, coalesce(sum(written), 0)::int AS written,
            coalesce(sum(already_held), 0)::int AS already_held, coalesce(sum(seen_before), 0)::int AS seen_before,
            coalesce(sum(over_room), 0)::int AS over_room, coalesce(sum(skipped), 0)::int AS skipped,
            coalesce(sum(lost_results), 0)::int AS lost_results,
            coalesce(sum(coalesce((progress ->> 'companies_made')::int, 0)), 0)::int AS companies_made,
            count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS going,
            coalesce(array_agg(source_id) FILTER (WHERE source_id IS NOT NULL), '{}') AS sources
       FROM clay_runs WHERE id = ANY($1::uuid[])`,
    [ids]
  );
  if (!p.pulls) return {};
  const base = {
    clay: true, pulls: p.pulls, results: p.results, written: p.written, already_held: p.already_held, seen_before: p.seen_before,
    over_room: p.over_room, skipped: p.skipped, lost_results: p.lost_results, going: p.going,
  };
  const sources = (p.sources ?? []).filter(Boolean);
  if (p.kind !== "people") return { ...base, ...(await companyRowsOf(db, sources)) };
  const phases = await clayPhaseCounts(db, ids);
  const { rows: [c] } = sources.length
    ? await db.query(
        `SELECT count(*)::int AS people_rows,
                count(*) FILTER (WHERE r.run_status IN ('queued', 'running'))::int AS in_work,
                count(*) FILTER (WHERE r.run_status = 'held')::int AS held,
                count(*) FILTER (WHERE k.usable)::int AS good_emails
           FROM enrich_rows r LEFT JOIN enrich_contacts k ON k.row_id = r.id
          WHERE r.source_id = ANY($1::uuid[])`,
        [sources]
      )
    : { rows: [{ people_rows: 0, in_work: 0, held: 0, good_emails: 0 }] };
  return { ...base, companies_made: p.companies_made, ...c, ...(phases ? { phases } : {}) };
}

/**
 * A manager's pull's people step holds two Clay pulls (advance.mjs): run 1 (people in the client's places) and run 2
 * (filters.phase at_companies: people at its companies with no good lead yet). Each one's own counts, when the step
 * has a run-2 pull (null otherwise, so a lead run's counts are as before): pulls, Clay's results read and possibly
 * used by lost answers, new rows written, those Clay returned at another company (run 2: not written, each still a
 * result), and for run 2 the companies asked, those someone new was found at, settled, and web addresses refused;
 * then the People rows each pull wrote (in work, held for the people release, good emails).
 *
 * @param {Db} db
 * @param {string[]} ids  the step's Clay pulls
 */
async function clayPhaseCounts(db, ids) {
  const { rows } = await db.query(
    `SELECT CASE WHEN filters ->> 'phase' = 'at_companies' THEN 'run2' ELSE 'run1' END AS phase,
            count(*)::int AS pulls, coalesce(sum(fetched), 0)::int AS results, coalesce(sum(lost_results), 0)::int AS lost_results,
            coalesce(sum(written), 0)::int AS written,
            coalesce(sum(CASE WHEN jsonb_typeof(progress #> '{skipped_why,other_company}') = 'number' THEN (progress #>> '{skipped_why,other_company}')::numeric::int ELSE 0 END), 0)::int AS other_company,
            coalesce(sum(CASE WHEN jsonb_typeof(filters #> '{companies,asked}') = 'number' THEN (filters #>> '{companies,asked}')::numeric::int ELSE 0 END), 0)::int AS companies,
            coalesce(sum(CASE WHEN jsonb_typeof(progress #> '{at,found}') = 'number' THEN (progress #>> '{at,found}')::numeric::int ELSE 0 END), 0)::int AS found,
            coalesce(sum(CASE WHEN jsonb_typeof(progress #> '{at,settled}') = 'number' THEN (progress #>> '{at,settled}')::numeric::int ELSE 0 END), 0)::int AS settled,
            coalesce(sum(CASE WHEN jsonb_typeof(progress #> '{at,refused}') = 'number' THEN (progress #>> '{at,refused}')::numeric::int ELSE 0 END), 0)::int AS refused,
            count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS going,
            coalesce(array_agg(source_id) FILTER (WHERE source_id IS NOT NULL), '{}') AS sources
       FROM clay_runs WHERE id = ANY($1::uuid[]) AND kind = 'people'
      GROUP BY 1`,
    [ids]
  );
  if (!rows.some((r) => r.phase === "run2")) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const r of rows) {
    const { sources, phase, ...counts } = r;
    const src = (sources ?? []).filter(Boolean);
    const { rows: [c] } = src.length
      ? await db.query(
          `SELECT count(*)::int AS people_rows,
                  count(*) FILTER (WHERE r.run_status IN ('queued', 'running'))::int AS in_work,
                  count(*) FILTER (WHERE r.run_status = 'held')::int AS held,
                  count(*) FILTER (WHERE k.usable)::int AS good_emails
             FROM enrich_rows r LEFT JOIN enrich_contacts k ON k.row_id = r.id
            WHERE r.source_id = ANY($1::uuid[])`,
          [src]
        )
      : { rows: [{ people_rows: 0, in_work: 0, held: 0, good_emails: 0 }] };
    out[phase] = phase === "run2" ? { ...counts, ...c } : { pulls: counts.pulls, results: counts.results, lost_results: counts.lost_results, written: counts.written, going: counts.going, ...c };
  }
  return out;
}

/** What one step found, as its records say now. */
export async function tallyStep(db, run, step) {
  const ids = uuids(step.engine_ids);
  if (step.engine === CLAY_ENGINE) return clayStepCounts(db, ids);
  switch (step.step) {
    case "people_aiark": {
      if (!ids.length) return {};
      const { rows: [p] } = await db.query(
        `SELECT count(*)::int AS pulls, coalesce(sum(pulled), 0)::int AS pulled, coalesce(sum(with_email), 0)::int AS with_email,
                coalesce(sum(credits_used), 0)::float8 AS credits, coalesce(sum(skipped_held), 0)::int AS bought_before,
                coalesce(sum((progress->>'db_skipped')::int), 0)::int AS already_in_database,
                coalesce(sum((progress->>'keyword_skipped')::int), 0)::int AS excluded_by_keyword,
                coalesce(sum((progress->>'size_skipped')::int), 0)::int AS wrong_size,
                count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS going,
                array_agg(table_id) FILTER (WHERE table_id IS NOT NULL) AS tables
           FROM aiark_runs WHERE id = ANY($1::uuid[])`,
        [ids]
      );
      const add = { added: 0, already_leads: 0, waiting_to_add: 0, adding: 0, add_failed: 0, no_email: 0, no_email_to_finders: 0 };
      for (const t of p.tables ?? []) {
        const s = await addState(db, t);
        add.added += num(s.added);
        add.already_leads += num(s.skipped);
        add.waiting_to_add += num(s.ready);
        add.adding += num(s.adding);
        add.add_failed += num(s.failed);
        add.no_email += num(s.pipeline);
        add.no_email_to_finders += num(s.sent);
      }
      return {
        pulls: p.pulls, pulled: p.pulled, with_email: p.with_email, credits: round2(p.credits), bought_before: p.bought_before,
        already_in_database: p.already_in_database, excluded_by_keyword: p.excluded_by_keyword, wrong_size: p.wrong_size, going: p.going, ...add,
      };
    }
    case "companies_aiark":
    case "companies_linkedin": {
      const parts = await companyPartsOf(db, run, step.step);
      if (!parts.length) return {};
      const sources = parts.flatMap((x) => [x.source_id, x.registry_source_id]).filter(Boolean);
      return {
        parts: parts.length,
        pulled: parts.reduce((n, x) => n + num(x.pulled), 0),
        copied_free: parts.reduce((n, x) => n + num(x.from_registry), 0),
        bought: parts.reduce((n, x) => n + num(x.returned), 0),
        bought_before: parts.reduce((n, x) => n + num(x.bought_before), 0),
        credits: round2(parts.reduce((n, x) => n + num(x.credits_used), 0)),
        going: parts.filter((x) => x.status === "queued" || x.status === "running").length,
        ...(await companyRowsOf(db, sources)),
      };
    }
    case "people_linkedin":
    case "decision_makers": {
      if (!ids.length) return {};
      const { rows: [p] } = await db.query(
        `SELECT count(*)::int AS runs, coalesce(sum(companies), 0)::int AS companies, coalesce(sum(looked), 0)::int AS looked,
                coalesce(sum(picked), 0)::int AS picked, coalesce(sum(bought), 0)::int AS bought, coalesce(sum(copied), 0)::int AS copied_free,
                coalesce(sum(with_email), 0)::int AS with_email, coalesce(sum(skipped_held), 0)::int AS companies_held_already,
                coalesce(sum(credits_used), 0)::float8 AS credits,
                count(*) FILTER (WHERE status IN ('queued', 'running', 'looked'))::int AS going,
                array_agg(source_id) FILTER (WHERE source_id IS NOT NULL) || array_agg(registry_source_id) FILTER (WHERE registry_source_id IS NOT NULL) AS sources
           FROM aiark_people_runs WHERE id = ANY($1::uuid[])`,
        [ids]
      );
      const sources = (p.sources ?? []).filter(Boolean);
      const { rows: [c] } = sources.length
        ? await db.query(
            `SELECT count(*)::int AS people_rows,
                    count(*) FILTER (WHERE r.run_status IN ('queued', 'running'))::int AS in_work,
                    count(*) FILTER (WHERE k.usable)::int AS good_emails
               FROM enrich_rows r LEFT JOIN enrich_contacts k ON k.row_id = r.id
              WHERE r.source_id = ANY($1::uuid[])`,
            [sources]
          )
        : { rows: [{ people_rows: 0, in_work: 0, good_emails: 0 }] };
      return {
        runs: p.runs, companies: p.companies, looked: p.looked, picked: p.picked, bought: p.bought, copied_free: p.copied_free, with_email: p.with_email,
        companies_held_already: p.companies_held_already, credits: round2(p.credits), going: p.going, ...c,
      };
    }
    case "companies_maps": {
      const { rows: [m] } = await db.query(
        `SELECT count(*)::int AS deliveries, coalesce(sum(s.received), 0)::int AS places, coalesce(sum(s.created), 0)::int AS new_rows,
                coalesce(sum(s.duplicates), 0)::int AS already_in_table
           FROM enrich_sources s JOIN enrich_tables t ON t.id = s.table_id
          WHERE t.client_tag = $1 AND t.template = 'companies_v2' AND s.kind = 'maps'
            AND s.created_at >= coalesce($2::timestamptz, $3::timestamptz) AND s.created_at <= coalesce($4::timestamptz, now())`,
        [run.client_tag, run.started_at, run.created_at, run.finished_at]
      );
      return m;
    }
    case "general_emails": {
      // Found at the run's companies: by the row each inbox was found under (C6 build stage 10: moved_from, while it is
      // listed under its company's own row), so a row marked a duplicate later takes nothing from the run that found it.
      const { rows: [g] } = await db.query(
        `SELECT count(*)::int AS found, count(*) FILTER (WHERE k.usable)::int AS usable
           FROM enrich_rows r
           CROSS JOIN LATERAL (
             SELECT c.usable FROM enrich_contacts c WHERE c.company_row_id = r.id AND c.kind = 'general' AND c.moved_from IS NULL
             UNION ALL
             SELECT c.usable FROM enrich_contacts c WHERE c.moved_from IS NOT NULL AND c.moved_from = r.id AND c.kind = 'general'
           ) k
          WHERE r.client_run_id = $1`,
        [String(run.id)]
      );
      return g;
    }
    case "push": {
      const p = step.links?.push ?? {};
      const batches = uuids(p.batches);
      const out = {
        handed_over: num(p.pushed),
        held: Object.values(p.held ?? {}).reduce((n, x) => n + num(x), 0),
        dropped: num(p.dropped),
        adds_handled: Array.isArray(p.rounds) ? p.rounds.length : 0,
        batches: batches.length,
        sent: 0,
        failed: 0,
        skipped: 0,
        held_at_cap: 0,
        waiting: 0,
        new_leads: 0,
        reused_leads: 0,
      };
      if (!batches.length) return out;
      const { rows } = await db.query(
        `SELECT i.status, i.origin, coalesce(strpos(i.error, $2) > 0, false) AS cap, count(*)::int AS n
           FROM push_items i WHERE i.batch_id = ANY($1::uuid[]) GROUP BY 1, 2, 3`,
        [batches, CAP_REASON]
      );
      for (const r of rows) {
        if (r.status === "sent") out.sent += r.n;
        else if (r.status === "failed") out.failed += r.n;
        else if (r.status === "skipped") {
          out.skipped += r.n;
          if (r.cap) out.held_at_cap += r.n;
        } else out.waiting += r.n;
        if (r.status === "sent" && r.origin === "new") out.new_leads += r.n;
        if (r.status === "sent" && r.origin === "reused") out.reused_leads += r.n;
      }
      return out;
    }
    default:
      return {};
  }
}

/**
 * The run's totals from its steps' counts: AI Ark credits the engines spent, Clay search results the Clay steps used
 * (read, and possibly used by lost answers), companies, people bought, people from Clay, good emails, new leads,
 * leads pushed and held. Pure. A Clay step's counts (`clay: true`) hold no credits, `written` for its new rows and no
 * `pulled` or `bought`; an older run's AI Ark LinkedIn steps are added up as before.
 *
 * @param {Array<{ step: string, counts: Record<string, any> }>} steps
 */
export function runTotals(steps) {
  const c = (key) => steps.find((s) => s.step === key)?.counts ?? {};
  const clay = (key) => (c(key).clay === true ? c(key) : {});
  const sum = (keys, field) => keys.reduce((n, k) => n + num(c(k)[field]), 0);
  const claySum = (field) => num(clay("people_linkedin")[field]) + num(clay("companies_linkedin")[field]);
  return {
    credits: round2(sum(["people_aiark", "people_linkedin", "companies_aiark", "companies_linkedin", "decision_makers"], "credits")),
    clay_results: claySum("results") + claySum("lost_results"),
    people_pulled: num(c("people_aiark").pulled),
    leads_added: num(c("people_aiark").added),
    companies: sum(["companies_aiark", "companies_linkedin"], "pulled") + num(clay("companies_linkedin").written) + num(c("companies_maps").new_rows),
    people_bought: sum(["people_linkedin", "decision_makers"], "bought"),
    clay_people: num(clay("people_linkedin").written),
    good_emails: sum(["people_linkedin", "decision_makers"], "good_emails") + num(c("general_emails").usable),
    pushed: num(c("push").sent),
    held: num(c("push").held) + num(c("push").held_at_cap),
    already_had: num(c("people_aiark").bought_before) + num(c("people_aiark").already_in_database) +
      sum(["companies_aiark", "companies_linkedin"], "copied_free") + sum(["people_linkedin", "decision_makers"], "copied_free") +
      claySum("already_held") + claySum("seen_before") + num(c("companies_maps").already_in_table),
  };
}

/**
 * Counts every step of a run again and writes the numbers: each step's counts
 * (and, for a step still going, the credits its engines have spent so far),
 * and the run's totals and tallied_at. The steps given are those read before
 * (the caller's), else they are read here.
 *
 * @param {Db} db
 * @param {string} runId
 * @param {{ run?: any, steps?: any[] | null }} [opts]
 * @returns {Promise<Record<string, number>>} the totals
 */
export async function tallyRun(db, runId, { run = null, steps = null } = {}) {
  const r = run ?? (await db.query(`SELECT * FROM client_runs WHERE id = $1`, [runId])).rows[0];
  if (!r) return {};
  const list = steps ?? (await db.query(`SELECT * FROM client_run_steps WHERE run_id = $1 ORDER BY position`, [runId])).rows;
  const counted = [];
  for (const s of list) {
    const counts = await tallyStep(db, r, s);
    counted.push({ step: s.step, counts });
    const spent = s.status === "running" && Number.isFinite(Number(counts.credits)) ? Number(counts.credits) : null;
    // The credits so far only while the step is still running as it is written: a step that ended meanwhile (a
    // cancel, its engine's end) keeps the credits its end recorded.
    await db.query(
      `UPDATE client_run_steps SET counts = $2, credits_used = CASE WHEN $3::numeric IS NULL OR status <> 'running' THEN credits_used ELSE $3::numeric END
        WHERE id = $1`,
      [s.id, JSON.stringify(counts), spent]
    );
  }
  const totals = runTotals(counted);
  await db.query(`UPDATE client_runs SET totals = coalesce(totals, '{}'::jsonb) || $2::jsonb, tallied_at = now() WHERE id = $1`, [runId, JSON.stringify(totals)]);
  return totals;
}
