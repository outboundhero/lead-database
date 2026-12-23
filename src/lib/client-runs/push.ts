import type { Pool, PoolClient } from "pg";
import { flagOn, normTag, settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import { scoringStatusFor } from "../../../scripts/lib/enrich/fit-push.mjs";
import { installRole } from "../../../scripts/lib/bison-groups.mjs";
import { loadQuestionSettings, questionSwitchOn } from "../../../scripts/lib/questions/settings.mjs";
import { copyTag } from "../../../scripts/lib/questions/names.mjs";
import { readCapSettings } from "../../../scripts/lib/campaign-cap.mjs";
import { leftToPlaceSql, placeLeads } from "../../../scripts/lib/lead-places.mjs";
import { CRON_LOCATION_BACKFILL } from "../../../scripts/lib/overlap-topup.mjs";
import { ADD_COLUMN } from "../../../scripts/lib/aiark/add.mjs";
import { keptOutLeadIds } from "../../../scripts/lib/keep-out.mjs";
import { clientRunsFrom, CLIENT_RUNS_SETTING_KEY } from "../../../scripts/lib/client-runs/settings.mjs";
import { overflowFor, readOverflowSettingsSafely } from "../../../scripts/lib/campaign-overflow.mjs";
import { PROMOTE_PUSH_OPTIONS, type CampaignReader } from "@/lib/companies/promote-push";
import { autoPickCampaigns, leftOutText, type PickableCampaign } from "@/lib/bison/campaign-autopick";
import { campaignLeadCount, isArchivedCampaign } from "@/lib/bison/campaign-meta";
import { searchClientCampaigns, type BisonCampaignRow } from "@/lib/bison/client-campaigns";
import { bisonInstances } from "@/lib/bison/keys";
import {
  checkPushCampaigns,
  groupToSave,
  selectedIdsError,
  sideAcrossInstalls,
  TARGET_MARKET_COLUMNS,
  type PushBatchCampaign,
} from "@/lib/bison/push-batch-core";
import { sidesOfLeads, stampCampaigns, type PushSide } from "@/lib/bison/push-stamp";
import { sharingTx } from "@/lib/sharing/db";

// Client runs (P4): what only TypeScript can do for a run, asked by the
// enrichment worker's Lead runs step (scripts/lib/client-runs/advance.mjs)
// through two worker-key routes under /api/client-runs/auto.
//
// campaignRoom: whether the client has campaigns a push can pick, and room in
// them under the 50K cap, before the run buys anything. The campaigns are the
// ones a push would pick, exactly as the export popup and the automatic push
// of promoted leads pick them (autoPickCampaigns over the client's campaigns
// that are not archived), and each picked campaign's lead count is Bison's own
// total_leads on the same read. Only the picked campaigns are measured
// (TASK-5B Step 2, the per-provider buckets): a campaign the pick leaves out
// takes no new lead (an old catch-all whose every bucket has a campaign of its
// own, such as an old "SEGs" next to the gateway campaigns; a SEGs campaign on
// a B2C install), so a full one no longer stops a run from buying. They are
// named in the answer (left_out). Full or missing campaigns: the run buys
// nothing and says why. With the overflow rule on for the client
// (scripts/lib/campaign-overflow.mjs), two campaigns of one role are no
// clash: the one under the cap is picked, so room is measured there (a full
// "Google + Custom" next to its empty "2" is not full). When the rule lacks a
// count or a status to decide, the answer is no_size (tried again), and
// pushRunLeads answers 409 (the add waits) instead of holding its leads.
//
// pushRunLeads: the new leads a run's AI Ark people search added (its pulls'
// adds, scripts/lib/aiark/add.mjs: each person's add_to_database cell holds
// the lead it made) into the client's campaigns, as one push batch per ask,
// the way promoted leads are pushed (src/lib/companies/promote-push.ts, whose
// push options are reused as they are): the same campaign pick (every campaign
// that takes a lead bucket, or none when two would take the same leads), the
// routing stamp worked out over every campaign the pick looked at, the ones it
// left out named in the answer (left_out) and the batch's audit line, the push
// route's own checks (src/lib/bison/push-batch-core.ts), each lead only to
// campaigns on its own side, Mimecast addresses held, a lead on the client's
// keep-out list (client_keep_out scope 'client', migration 173) or already in
// one of the client's pushes dropped, forced, skipAlreadySent, and the run
// named in push_options.client_run. Today these pulls' leads never reach campaigns.
//
//   - An add's leads go together, once the add has finished and its new leads
//     are placed: placed here first with the location job's own code (as
//     promotion places its own), or by a location run that started after the
//     add finished, or after the run's placement wait (time_limits).
//   - Each add is handled once: its id goes into the push step's
//     links.push.rounds in the same transaction as the push batch, with what
//     was pushed, held (and why) or dropped, so a second ask never pushes or
//     holds the same lead twice. Held leads are never taken again: the run
//     lists them as needing attention.
//   - Only for a live run that is open, whose push step is running, for a
//     client on Promotion and "Push into campaigns" (the same switch as the
//     automatic push of promoted leads). Otherwise 409 and nothing changes.
//
// Neither changes the push worker: the batch it queues is an ordinary
// selected-ids batch.

export interface CampaignRoomAnswer {
  tag: string;
  ok: boolean;
  /** ok, or why not: no_campaign and full need a person; search_error, no_size and no_bison_keys are tried again. */
  code: "ok" | "no_campaign" | "full" | "no_size" | "search_error" | "no_bison_keys" | "not_client";
  reason: string | null;
  /** The cap's limit (enrich_settings.campaign_cap, 50,000 by default) and whether the push worker enforces it. */
  limit: number;
  cap_on: boolean;
  campaigns: Array<{ id: string; name: string; instance_url: string; total_leads: number | null; room: number | null }>;
  /** The least room among the picked campaigns, or null. */
  room: number | null;
  /**
   * The client's campaigns the pick left out, with why (leftOutText,
   * src/lib/bison/campaign-autopick.ts). They take no new lead, so their room
   * is not measured. null when none was, or when nothing was picked (reason
   * names them then).
   */
  left_out: string | null;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const plural = (n: number, word: string) => `${fmt(n)} ${word}${n === 1 ? "" : "s"}`;
const sideName = (s: PushSide) => (s === "b2c" ? "B2C" : "B2B");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function readCampaignsSafely(readCampaigns: CampaignReader, tag: string) {
  try {
    return await readCampaigns(tag);
  } catch (e) {
    return { data: [] as BisonCampaignRow[], errors: [errText(e)] };
  }
}

/**
 * The client's pickable campaigns and their room under the cap (see the note
 * at the top). Never writes.
 *
 * @param pool the web app's pg pool
 * @param opts.tag the client's tag
 * @param opts.readCampaigns the live campaign read; tests pass a stand-in
 */
export async function campaignRoom(
  pool: Pool,
  { tag: rawTag, readCampaigns = searchClientCampaigns }: { tag: string; readCampaigns?: CampaignReader }
): Promise<CampaignRoomAnswer> {
  const tag = normTag(rawTag);
  const { client, cap } = await sharingTx(
    pool,
    async (c) => ({
      client: (await c.query(`SELECT tag, b2b_instance, b2c_instance FROM client_tags WHERE tag = $1`, [tag])).rows[0] ?? null,
      cap: await readCapSettings(c),
    }),
    { readOnly: true, timeoutMs: 15_000 }
  );
  const base = { tag, limit: cap.limit, cap_on: cap.enabled, campaigns: [] as CampaignRoomAnswer["campaigns"], room: null, left_out: null };
  if (!client) return { ...base, ok: false, code: "not_client", reason: `${tag} is not in the client list, so its campaigns can't be checked.` };
  if (bisonInstances().length === 0) {
    return { ...base, ok: false, code: "no_bison_keys", reason: "No Bison keys are configured on the web app (EMAILBISON_KEYS or EMAILBISON_API_KEY), so the campaigns can't be checked." };
  }
  const read = await readCampaignsSafely(readCampaigns, tag);
  if (read.errors.length) {
    return { ...base, ok: false, code: "search_error", reason: `The campaign search for ${tag} reported an error, so the room can't be checked now: ${read.errors.join("; ")}` };
  }
  // The campaigns a push would pick: only those are measured. The ones the pick leaves out take no new lead.
  const overflow = overflowFor(await readOverflowSettingsSafely(pool, { label: "client-runs/room" }), tag);
  const pick = autoPickCampaigns(read.data as unknown as Array<PickableCampaign & { workspace_name?: unknown }>, tag, client, overflow);
  if (!pick.picked.length && pick.undecided?.some((u) => u.transient)) {
    return { ...base, ok: false, code: "no_size", reason: `${pick.blocked ?? "No campaign could be picked"}, so the room under the cap can't be checked now.` };
  }
  const campaigns = pick.picked
    .filter((x) => !isArchivedCampaign(x))
    .map((x) => {
      const n = campaignLeadCount(x);
      return { id: String(x.id), name: String(x.name ?? ""), instance_url: String(x.instance_url ?? ""), total_leads: n, room: n == null ? null : cap.limit - n };
    });
  if (!campaigns.length) {
    return {
      ...base,
      ok: false,
      code: "no_campaign",
      reason: `No campaign of ${tag} could be picked (${pick.blocked ?? "none picked"}), so nothing is bought: the leads would have nowhere to go. Name one "${tag}: …", or remove a duplicate.`,
    };
  }
  const picked = { ...base, left_out: pick.left.length > 0 ? leftOutText(pick.left) : null };
  const unknown = campaigns.filter((x) => x.total_leads == null);
  if (unknown.length) {
    return {
      ...picked,
      campaigns,
      ok: false,
      code: "no_size",
      reason: `Bison gave no lead count for ${unknown.map((x) => x.name).join(", ")}, so the room under the cap can't be checked now.`,
    };
  }
  const room = Math.min(...campaigns.map((x) => x.room as number));
  const full = campaigns.filter((x) => (x.room as number) <= 0);
  if (full.length) {
    return {
      ...picked,
      campaigns,
      room,
      ok: false,
      code: "full",
      reason:
        `${full.map((x) => x.name).join(", ")} ${full.length === 1 ? "holds" : "hold"} ${fmt(cap.limit)} leads or more (the campaign cap), so nothing is bought: ` +
        `new leads would be held back. Add a campaign named "${tag}: …" or make room; the run carries on by itself when there is room.`,
    };
  }
  return { ...picked, campaigns, room, ok: true, code: "ok", reason: null };
}

// ── The push of a run's AI Ark leads ───────────────────────────────────────

export interface RunPushAnswer {
  run: string;
  tag: string;
  /** Leads queued into the push batch this ask made. */
  pushed: number;
  batch: string | null;
  campaigns: number;
  held: number;
  held_why: string | null;
  dropped: number;
  /** Adds handled by this ask, and adds still waiting (importing, or their leads not placed yet). */
  rounds: number;
  waiting: number;
  note: string | null;
  /**
   * The client's campaigns the pick left unticked, with why (leftOutText,
   * src/lib/bison/campaign-autopick.ts); null when none was, or when nothing
   * was picked (held_why names them then).
   */
  left_out: string | null;
}

export type RunPushResult = { status: 200; body: RunPushAnswer } | { status: 404 | 409; body: { error: string } };

/** What the push step keeps in links.push: written here, read by the worker for the run's counts and issues. */
export interface RunPushLinks {
  rounds: string[];
  batches: string[];
  pushed: number;
  dropped: number;
  held: Record<string, number>;
  samples: Record<string, string[]>;
}

const OPEN = ["queued", "running", "waiting", "finishing"];

function linksOf(v: unknown): RunPushLinks {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const obj = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
  return {
    rounds: Array.isArray(o.rounds) ? o.rounds.map(String) : [],
    batches: Array.isArray(o.batches) ? o.batches.map(String) : [],
    pushed: Number(o.pushed) || 0,
    dropped: Number(o.dropped) || 0,
    held: Object.fromEntries(Object.entries(obj(o.held)).map(([k, n]) => [k, Number(n) || 0])),
    samples: Object.fromEntries(Object.entries(obj(o.samples)).map(([k, ids]) => [k, Array.isArray(ids) ? ids.map(String).slice(0, 5) : []])),
  };
}

type RunRow = { id: string; client_tag: string; mode: string; status: string };
type Lead = { row_id: number; lead_id: string; round: string };

async function auditRow(c: PoolClient, action: string, details: string) {
  await c.query(`INSERT INTO audit_logs (action, performed_by, details) VALUES ($1, NULL, $2)`, [action, details]);
}

/** The question variable the client's pushes send (139), when its switch is on and a live one is chosen; else null. */
async function questionVariableOf(c: PoolClient, tag: string): Promise<string | null> {
  if (!questionSwitchOn(await loadQuestionSettings(c), tag)) return null;
  const { rows: [ready] } = await c.query(
    `SELECT to_regclass('public.client_question_settings') IS NOT NULL AND to_regclass('public.question_variables') IS NOT NULL AS ok`
  );
  if (!ready?.ok) return null;
  const { rows: [v] } = await c.query(
    `SELECT v.name FROM client_question_settings s JOIN question_variables v ON v.id = s.variable_id
      WHERE s.client_tag = $1 AND v.archived_at IS NULL`,
    [tag]
  );
  return v?.name ? String(v.name) : null;
}

/** The leads of these ids already in one of the client's pushes: queued and not gathered yet, or an item not failed or skipped. */
async function alreadyPushed(c: PoolClient, tag: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { rows } = await c.query(
    `SELECT DISTINCT ON (x.lead_id) x.lead_id::text AS lead_id, x.batch_id::text AS batch_id FROM (
       SELECT i.lead_id, i.batch_id FROM push_items i JOIN push_batches b ON b.id = i.batch_id
        WHERE i.lead_id = ANY($1::uuid[]) AND b.client_tag = $2 AND i.status IN ('pending', 'pushing', 'sent')
       UNION ALL
       SELECT u.lead_id, b.id FROM push_batches b CROSS JOIN LATERAL unnest(b.selected_ids) AS u(lead_id)
        WHERE b.client_tag = $2 AND b.status IN ('pending', 'scoring', 'gathering') AND b.selected_ids && $1::uuid[]
          AND u.lead_id = ANY($1::uuid[])
     ) x`,
    [ids, tag]
  );
  for (const r of rows) out.set(r.lead_id as string, r.batch_id as string);
  return out;
}

/** The run, its AI Ark people search's pulls and the push step, read; null when the run is not there. */
async function readRun(c: PoolClient, runId: string, { lock = false } = {}) {
  const { rows: [run] } = await c.query<RunRow>(`SELECT id::text AS id, client_tag, mode, status FROM client_runs WHERE id = $1`, [runId]);
  if (!run) return null;
  const { rows: steps } = await c.query(
    `SELECT id, step, status, engine_ids, links FROM client_run_steps WHERE run_id = $1 AND step IN ('people_aiark', 'push') ORDER BY step${lock ? " FOR UPDATE" : ""}`,
    [runId]
  );
  const people = steps.find((s) => s.step === "people_aiark") ?? null;
  const push = steps.find((s) => s.step === "push") ?? null;
  const pullIds = Array.isArray(people?.engine_ids) ? (people.engine_ids as unknown[]).map(String) : [];
  const { rows: pulls } = pullIds.length
    ? await c.query(`SELECT id::text AS id, table_id::text AS table_id, mode FROM aiark_runs WHERE id = ANY($1::uuid[])`, [pullIds])
    : { rows: [] as Array<{ id: string; table_id: string; mode: string }> };
  return { run, push, pulls: pulls as Array<{ id: string; table_id: string | null; mode: string }> };
}

/**
 * The adds of these pulls: each upload batch, finished or not, oldest first, with whether a location run started
 * after it finished and whether it finished more than `waitHours` ago.
 */
async function roundsOf(c: PoolClient, pullIds: string[], waitHours: number) {
  if (!pullIds.length) return [];
  const { rows } = await c.query(
    `SELECT b.id::text AS id, b.status, b.completed_at IS NOT NULL AND b.status IN ('complete', 'error') AS finished,
            (SELECT max(finished_run_started_at) FROM cron_runs WHERE name = $2) > b.completed_at AS location_ran,
            b.completed_at < now() - make_interval(hours => $3) AS waited_out
       FROM upload_batches b WHERE b.aiark_run_id = ANY($1::uuid[]) ORDER BY b.created_at, b.id`,
    [pullIds, CRON_LOCATION_BACKFILL, waitHours]
  );
  return rows as Array<{ id: string; status: string; finished: boolean; location_ran: boolean | null; waited_out: boolean | null }>;
}

/** The new leads these adds made, from the pulls' own tables (each person's add_to_database cell). */
async function leadsOf(c: PoolClient, tableIds: string[], rounds: string[]): Promise<Lead[]> {
  if (!tableIds.length || !rounds.length) return [];
  const { rows } = await c.query(
    `SELECT a.row_id::bigint AS row_id, a.value->>'lead_id' AS lead_id, a.value->>'batch_id' AS round
       FROM enrich_cells a
      WHERE a.table_id = ANY($1::uuid[]) AND a.column_key = $2 AND a.status = 'done'
        AND a.value->>'added' = 'true' AND a.value->>'batch_id' = ANY($3::text[]) AND (a.value->>'lead_id') IS NOT NULL`,
    [tableIds, ADD_COLUMN, rounds]
  );
  return rows.map((r) => ({ row_id: Number(r.row_id), lead_id: String(r.lead_id), round: String(r.round) }));
}

/** The leads of these ids the location job would still write (leftToPlaceSql). */
async function unplaced(c: PoolClient, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { rows } = await c.query(`SELECT l.id::text AS id FROM leads l WHERE l.id = ANY($1::uuid[]) AND ${leftToPlaceSql("l")}`, [ids]);
  return new Set(rows.map((r) => r.id as string));
}

/**
 * Pushes the new leads a client run's AI Ark people search added (see the
 * note at the top). One push batch per ask at most.
 *
 * @param pool the web app's pg pool
 * @param opts.runId the client run
 * @param opts.readCampaigns the live campaign read; tests pass a stand-in
 */
export async function pushRunLeads(
  pool: Pool,
  { runId, readCampaigns = searchClientCampaigns }: { runId: string; readCampaigns?: CampaignReader }
): Promise<RunPushResult> {
  // Before the campaign read: may it run, and which adds are ready? Their new leads are placed first, as promotion places its own.
  const first = await sharingTx(
    pool,
    async (c) => {
      const got = await readRun(c, runId);
      if (!got) return { status: 404 as const, error: "No such client run" };
      const { run, push, pulls } = got;
      if (run.mode !== "live") return { status: 409 as const, error: "A preview run pushes nothing." };
      if (!OPEN.includes(run.status)) return { status: 409 as const, error: `This run is ${run.status}, so nothing was pushed.` };
      if (!push || push.status !== "running") return { status: 409 as const, error: "This run's push step is not going, so nothing was pushed." };
      const { rows: srows } = await c.query(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [["promotion", CLIENT_RUNS_SETTING_KEY]]);
      const settings = settingsFrom(srows);
      if (!flagOn(settings, "promotion_push", run.client_tag)) {
        return {
          status: 409 as const,
          error: `The push into campaigns is off for ${run.client_tag} (Promotion and "Push into campaigns" on the Companies tab's settings), so nothing was pushed. The run's leads wait.`,
        };
      }
      const waitHours = clientRunsFrom(srows).time_limits.placement_wait_hours;
      const handled = new Set(linksOf((push.links as Record<string, unknown> | null)?.push).rounds);
      const live = pulls.filter((p) => p.mode === "live" && p.table_id);
      const all = await roundsOf(c, live.map((p) => p.id), waitHours);
      const open = all.filter((r) => !handled.has(r.id));
      const finished = open.filter((r) => r.finished);
      const leads = await leadsOf(c, live.map((p) => p.table_id as string), finished.map((r) => r.id));
      return { status: 200 as const, run, pulls: live, open, finished, leads, waitHours };
    },
    { readOnly: true, timeoutMs: 15_000 }
  );
  if (first.status !== 200) return { status: first.status, body: { error: first.error } };
  const { run } = first;
  const tag = normTag(run.client_tag);
  const answer = (o: Partial<RunPushAnswer>): RunPushResult => ({
    status: 200,
    body: { run: runId, tag, pushed: 0, batch: null, campaigns: 0, held: 0, held_why: null, dropped: 0, rounds: 0, waiting: 0, note: null, left_out: null, ...o },
  });
  if (!first.finished.length) {
    return answer({ waiting: first.open.length, note: first.open.length ? "the AI Ark people search's leads are still being added" : "nothing to push" });
  }

  // Placed here with the location job's own code; a lead the job would still write holds its add back for a while.
  const ids = [...new Set(first.leads.map((l) => l.lead_id))];
  let left: Set<string>;
  try {
    left = await sharingTx(
      pool,
      async (c) => {
        const todo = [...(await unplaced(c, ids))];
        if (todo.length) await placeLeads(c, todo);
        return unplaced(c, todo);
      },
      { timeoutMs: 60_000 }
    );
  } catch (e) {
    // A placement that failed leaves the add to the location job or the wait, as promotion's does.
    console.error(`[client-runs/push] placing the new leads of run ${runId} failed: ${errText(e)}`);
    left = await sharingTx(pool, (c) => unplaced(c, ids), { readOnly: true, timeoutMs: 15_000 });
  }
  const ready = first.finished.filter((r) => {
    const own = first.leads.filter((l) => l.round === r.id);
    return own.every((l) => !left.has(l.lead_id)) || r.location_ran === true || r.waited_out === true;
  });
  const notReady = first.open.length - ready.length;
  if (!ready.length) return answer({ waiting: notReady, note: "waiting for the location job to place the new leads" });

  const instances = bisonInstances();
  if (instances.length === 0) {
    return { status: 409, body: { error: "No Bison keys configured (EMAILBISON_KEYS or EMAILBISON_API_KEY), so nothing was pushed. The leads wait." } };
  }
  const read = await readCampaignsSafely(readCampaigns, tag);
  if (read.errors.length) {
    return { status: 409, body: { error: `The campaign search for ${tag} reported an error, so nothing was pushed this time (the leads wait): ${read.errors.join("; ")}` } };
  }
  // The overflow rule's switch, read on the pool (a failure reads as off, so the pick is today's).
  const overflow = overflowFor(await readOverflowSettingsSafely(pool, { label: "client-runs/push" }), tag);

  return sharingTx(
    pool,
    async (c): Promise<RunPushResult> => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('client-run-push:' || $1))`, [runId]);
      const got = await readRun(c, runId, { lock: true });
      if (!got || !OPEN.includes(got.run.status) || got.push?.status !== "running") {
        return { status: 409, body: { error: "This run's push step stopped meanwhile, so nothing was pushed." } };
      }
      const links = linksOf((got.push.links as Record<string, unknown> | null)?.push);
      const handledNow = new Set(links.rounds);
      const rounds = ready.map((r) => r.id).filter((id) => !handledNow.has(id));
      if (!rounds.length) return answer({ waiting: notReady, note: "nothing to push" });
      const leads = first.leads.filter((l) => rounds.includes(l.round));
      const outcomes = new Map<string, { state: "held" | "dropped"; leads: Lead[] }>();
      const out = (state: "held" | "dropped", why: string, l: Lead) => {
        const o = outcomes.get(why) ?? { state, leads: [] };
        o.leads.push(l);
        outcomes.set(why, o);
      };
      // retry: the overflow rule lacked a count or a status, so nothing is decided and the add waits (409).
      type Decided = { batch: string | null; campaigns: number; pushIds: string[]; leftOut: string | null; retry?: string };
      const none: Decided = { batch: null, campaigns: 0, pushIds: [], leftOut: null };

      const decide = async (): Promise<Decided> => {
        const holdAll = (why: string): Decided => {
          for (const l of leads) out("held", why, l);
          return none;
        };
        const { rows: [ct] } = await c.query(`SELECT tag, group_no, b2b_instance, b2c_instance FROM client_tags WHERE tag = $1`, [tag]);
        if (!ct) return holdAll(`${tag} is not in the client list (client_tags)`);
        const variable = await questionVariableOf(c, tag);
        if (variable) {
          return holdAll(
            `${tag}'s pushes send the question variable ${copyTag(variable)}, and these new leads have none written yet: ` +
              "write it for them and push them from Leads, Export"
          );
        }
        const pick = autoPickCampaigns(read.data as unknown as Array<PickableCampaign & { workspace_name?: unknown }>, tag, ct, overflow);
        if (!pick.picked.length && pick.undecided?.some((u) => u.transient)) {
          return { ...none, retry: `Nothing was pushed for ${tag} this time (the leads wait): ${pick.blocked ?? "no campaign could be picked"}` };
        }
        if (!pick.picked.length) return holdAll(`no campaign could be picked as the export popup picks them: ${pick.blocked ?? "none picked"}`);
        const leftOut = pick.left.length > 0 ? leftOutText(pick.left) : null;
        const sent = pick.picked
          .filter((x) => !isArchivedCampaign(x))
          .map((x) => ({ id: x.id, name: x.name, instance_url: x.instance_url, workspace_name: x.workspace_name, status: x.status }));
        const checked = checkPushCampaigns(sent, instances);
        if ("error" in checked) return holdAll(checked.error);
        const campaigns: PushBatchCampaign[] = checked.campaigns;
        // The routing over every campaign the pick looked at (the client's main campaigns that are not archived, on
        // its installs): the picked ones and the ones it left out, which take no lead.
        const saved = stampCampaigns(campaigns, ct, [...pick.picked, ...pick.left.map((l) => l.campaign)]);
        const sided = sideAcrossInstalls(campaigns, tag);
        if ("error" in sided) return holdAll(sided.error);

        // Each lead to its own side, as the automatic push of promoted leads sends them.
        const covered = new Set<PushSide>();
        for (const cp of campaigns) {
          const side = cp.side ?? (installRole(cp.instance_url) as { side: PushSide } | null)?.side ?? null;
          if (side) covered.add(side);
          else covered.add("b2b").add("b2c");
        }
        const leadIds = [...new Set(leads.map((l) => l.lead_id))];
        const sides = await sidesOfLeads(c, leadIds);
        const { rows: mime } = await c.query(`SELECT id::text AS id FROM leads WHERE id = ANY($1::uuid[]) AND esp = 'Mimecast'`, [leadIds]);
        const mimecast = new Set(mime.map((m) => m.id as string));
        const taken = await alreadyPushed(c, tag, leadIds);
        const keptOut = await keptOutLeadIds(c, tag, leadIds);
        const toPush: Lead[] = [];
        const seen = new Set<string>();
        for (const l of leads) {
          const side = sides.get(l.lead_id);
          if (seen.has(l.lead_id)) out("dropped", "the same lead was added twice", l);
          else if (!side) out("dropped", "the lead is gone or has no email", l);
          else if (keptOut.has(l.lead_id)) out("dropped", `on ${tag}'s keep-out list (client_keep_out)`, l);
          else if (taken.has(l.lead_id)) out("dropped", `it is in ${tag}'s push batch ${taken.get(l.lead_id)} already`, l);
          else if (mimecast.has(l.lead_id)) out("held", "a Mimecast address, which the Leads page and shares leave out unless an operator adds them", l);
          else if (!covered.has(side)) out("held", `no ${sideName(side)} campaign of ${tag} was picked, so its ${sideName(side)} leads stay out`, l);
          else toPush.push(l);
          seen.add(l.lead_id);
        }
        const pushIds = [...new Set(toPush.map((l) => l.lead_id))];
        if (!pushIds.length) return { ...none, leftOut };
        const idsError = selectedIdsError(pushIds);
        if (idsError) return holdAll(idsError);
        const status = await scoringStatusFor(c, tag);
        const { rows: [tm] } = await c.query(`SELECT ${TARGET_MARKET_COLUMNS} FROM client_targeting WHERE client_tag = $1`, [tag]);
        const options = { ...PROMOTE_PUSH_OPTIONS, client_run: { id: runId, step: "push" } };
        // Never an empty id list: with no filters the worker would gather the whole leads table.
        const { rows: [b] } = await c.query(
          `INSERT INTO push_batches (created_by, campaigns, filters, target_market, selected_ids, range_from, range_to, max_leads,
                                     client_tag, email_side, push_options, status)
           SELECT NULL, $1::jsonb, NULL, $2::jsonb, $3::uuid[], NULL, NULL, NULL, $4, NULL, $5::jsonb, $6
            WHERE cardinality($3::uuid[]) > 0
           RETURNING id::text AS id`,
          [JSON.stringify(campaigns), tm ? JSON.stringify(tm) : null, pushIds, tag, JSON.stringify(options), status]
        );
        const batch = (b?.id as string | undefined) ?? null;
        if (!batch) throw new Error("the push batch was not inserted");
        await auditRow(
          c,
          "bison_push_batch_queued",
          `Queued Bison push batch ${batch} to ${campaigns.length} campaign(s): ${campaigns.map((x) => x.name || x.id).join(", ")} ` +
            `(lead run ${runId}: ${plural(pushIds.length, "new lead")} ${tag}'s AI Ark people search added, forced${status === "scoring" ? ", waiting for fit scoring" : ""})` +
            (leftOut ? `. Left out: ${leftOut}` : "")
        );
        // The group these installs resolved, saved on the client as the push route saves it.
        const toSave = groupToSave({ group: (ct.group_no as number | null) ?? null, b2b: saved.b2b, b2c: saved.b2c }, sided.group);
        if (toSave) {
          await c.query(`UPDATE client_tags SET group_no = $2, b2b_instance = $3, b2c_instance = $4, source = 'push' WHERE tag = $1`, [
            tag,
            toSave.group,
            toSave.b2b,
            toSave.b2c,
          ]);
          await auditRow(c, "Client Group Set From Push", `${tag}: group ${toSave.group} (was ${toSave.previous ?? "none"}), from the installs of lead run push batch ${batch}`);
        }
        return { batch, campaigns: campaigns.length, pushIds, leftOut };
      };
      const decided = await decide();
      if (decided.retry) return { status: 409, body: { error: decided.retry } };
      const { batch, campaigns: campaignsUsed, pushIds, leftOut } = decided;

      // What the push step keeps: these adds handled, and what became of their leads.
      const next: RunPushLinks = {
        ...links,
        rounds: [...links.rounds, ...rounds],
        batches: batch ? [...links.batches, batch] : links.batches,
        pushed: links.pushed + pushIds.length,
        held: { ...links.held },
        samples: { ...links.samples },
        dropped: links.dropped,
      };
      for (const [why, o] of outcomes) {
        if (o.state === "dropped") {
          next.dropped += o.leads.length;
          continue;
        }
        next.held[why] = (next.held[why] ?? 0) + o.leads.length;
        next.samples[why] = [...new Set([...(next.samples[why] ?? []), ...o.leads.map((l) => l.lead_id)])].slice(0, 5);
      }
      await c.query(
        `UPDATE client_run_steps SET links = jsonb_set(coalesce(links, '{}'::jsonb), '{push}', $2::jsonb, true) WHERE id = $1`,
        [got.push.id, JSON.stringify(next)]
      );
      const held = [...outcomes].filter(([, o]) => o.state === "held");
      for (const [why, o] of held) {
        await auditRow(c, "client_run_push_held", `${tag}: ${plural(o.leads.length, "new lead")} of lead run ${runId} not pushed into its campaigns: ${why}`);
      }
      return answer({
        pushed: pushIds.length,
        batch,
        campaigns: campaignsUsed,
        held: held.reduce((n, [, o]) => n + o.leads.length, 0),
        held_why: held.length ? held.map(([why]) => why).join("; ") : null,
        dropped: [...outcomes.values()].filter((o) => o.state === "dropped").reduce((n, o) => n + o.leads.length, 0),
        rounds: rounds.length,
        waiting: notReady,
        left_out: leftOut,
      });
    },
    { timeoutMs: 120_000 }
  );
}
