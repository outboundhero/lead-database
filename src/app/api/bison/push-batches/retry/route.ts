import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getPool } from "@/lib/db/pool";
import { SHARE_PUSH_SOURCES } from "../../../../../../scripts/lib/overlap-topup.mjs";
import { REPUSH_SOURCE } from "../../../../../../scripts/lib/bounce-recovery-source.mjs";

// POST /api/bison/push-batches/retry
//   { batchId }   requeue that batch's failed contacts
//   { all: true } requeue failed contacts across EVERY finished batch
// Answers { requeued, batches, leftOut }: leftOut counts the failed contacts
// { all: true } left in routed pushes queued before the routing stamps (below).
//
// Share and top-up pushes (push_options.source "share" or "topup", overlap
// sharing) are left out: their leads are pushed again from the Sharing page
// (the Held tab), never by reopening the old batch here, so a share is only
// ever re-pushed from one place (the share step settles an ended share push
// once, scripts/lib/share/settle.mjs). { batchId } of one answers 409;
// { all: true } skips them. With sharing off no such batch exists, so the
// route behaves as before.
//
// The bounce recovery put-back's batches (source "bounce_recovery") are left
// out the same way: scripts/bounce-recovery-repush.mjs settles each of its
// contacts once (a refused one is dropped, a cancelled push goes back to
// waiting) and its undo cancels them; reopening one here would push contacts
// outside its log and its undo.
const NOT_HERE: readonly string[] = [...SHARE_PUSH_SOURCES, REPUSH_SOURCE];
//
// Routed pushes queued before the per-provider ESP routing (TASK-5B Step 2,
// commit B) are left out as well: a batch with an ESP bucket on a campaign but
// a routing stamp on none (ROUTED_BEFORE_STAMPS). Its buckets were read from
// the campaign names of the time, and a retry reuses the targets saved on its
// items (the requeue keeps target_campaigns, and scripts/push-worker.mjs
// reuses them). ReplyRouter renames campaigns for the per-provider set
// ("SEGs" becomes "Other SEGs"), so a retry could put leads into a campaign
// that no longer takes their bucket. { batchId } of one answers 409; { all:
// true } skips them and counts their failed contacts in leftOut. Their leads
// are pushed again from Leads, Export. A batch with no bucket at all (every
// lead to every campaign of its side) and one with routing stamps (queued
// from commit B on) are retried as before.
//
// Only status = 'failed' is requeued — a genuine error where a retry can
// succeed. 'skipped' is deliberately NEVER retried: those are leads Bison
// itself refused (already in another sequence, previously bounced there, or
// unsubscribed). Retrying them cannot succeed and would burn API calls against
// the per-instance rate limit; production holds ~37k skipped vs ~326 failed.
// 'sent' is obviously untouched, so a retry can never double-send.
//
// Reopening the batch to 'processing' is what makes the always-on push-worker
// pick the items up on its next poll (~4s).

/** The campaigns of push_batches row `b`, one per row; none when the column is not a list. */
const CAMPAIGNS_OF_B = `jsonb_array_elements(case when jsonb_typeof(b.campaigns) = 'array' then b.campaigns else '[]'::jsonb end)`;

/**
 * True for a push_batches row `b` routed before the routing stamps: a campaign
 * with a bucket, and none with a routing stamp. The worker reads a batch the
 * same way (scripts/lib/push-side.mjs, routeLead): a campaign with a routing
 * object makes it a stamped batch, else a campaign with a bucket a routed one.
 */
const ROUTED_BEFORE_STAMPS = `(exists (select 1 from ${CAMPAIGNS_OF_B} c where coalesce(c->>'bucket', '') <> '')
      and not exists (select 1 from ${CAMPAIGNS_OF_B} c where jsonb_typeof(c->'routing') = 'object'))`;

/** Why one batch of these is not retried here. */
const BEFORE_STAMPS_ERROR =
  "This push was queued before the per-provider ESP routing: its campaigns carry a bucket but no routing stamp, and a campaign " +
  "may have been renamed since, so its errors are not retried from here. Push those leads again from Leads, Export.";

export async function POST(request: NextRequest) {
  const server = await createClient();
  const { data: { user } } = await server.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: { batchId?: string; all?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const retryAll = body.all === true;
  const batchId = (body.batchId ?? "").trim();
  if (!retryAll && !/^[0-9a-f-]{36}$/i.test(batchId)) {
    return NextResponse.json({ error: "batchId (uuid) or all:true required" }, { status: 400 });
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    // One transaction so item requeues and batch counters can never disagree.
    await client.query("begin");

    if (!retryAll) {
      const { rows: [b] } = await client.query<{ source: string; before_stamps: boolean }>(
        `select coalesce(b.push_options->>'source', '') as source, ${ROUTED_BEFORE_STAMPS} as before_stamps
           from push_batches b where b.id = $1`,
        [batchId]
      );
      if (b && (SHARE_PUSH_SOURCES as readonly string[]).includes(b.source)) {
        await client.query("rollback");
        return NextResponse.json(
          { error: "This is a share push: its leads are pushed again from the Sharing page (Held tab), not from here." },
          { status: 409 }
        );
      }
      if (b && b.source === REPUSH_SOURCE) {
        await client.query("rollback");
        return NextResponse.json(
          { error: "This is a bounce recovery put-back: its contacts are put back by scripts/bounce-recovery-repush.mjs, not from here." },
          { status: 409 }
        );
      }
      if (b && b.before_stamps === true) {
        await client.query("rollback");
        return NextResponse.json({ error: BEFORE_STAMPS_ERROR }, { status: 409 });
      }
    }

    const scope = retryAll
      ? {
          where:
            `status = 'failed' and batch_id not in (select b.id from push_batches b ` +
            `where coalesce(b.push_options->>'source', '') = any($1::text[]) or ${ROUTED_BEFORE_STAMPS})`,
          params: [[...NOT_HERE]] as unknown[],
        }
      : { where: `batch_id = $1 and status = 'failed'`, params: [batchId] };

    // The failed contacts { all: true } leaves in routed pushes of before the
    // routing stamps, to say so (one index probe per such push).
    let leftOut = 0;
    if (retryAll) {
      const { rows: [l] } = await client.query<{ n: string }>(
        `select count(*)::text as n
           from push_batches b join push_items i on i.batch_id = b.id and i.status = 'failed'
          where not (coalesce(b.push_options->>'source', '') = any($1::text[])) and ${ROUTED_BEFORE_STAMPS}`,
        [[...NOT_HERE]]
      );
      leftOut = Number(l?.n ?? 0);
    }

    const { rows: touched } = await client.query<{ batch_id: string; n: string }>(
      `with requeued as (
         update push_items
            set status = 'pending', attempts = 0, error = null,
                claim_token = null, claimed_at = null
          where ${scope.where}
          returning batch_id
       )
       select batch_id, count(*)::text as n from requeued group by batch_id`,
      scope.params
    );

    const requeued = touched.reduce((n, r) => n + Number(r.n), 0);
    if (requeued === 0) {
      await client.query("rollback");
      return NextResponse.json(
        {
          error: !retryAll
            ? "No genuine errors to retry in this push. Contacts Bison refused (already in a sequence, bounced, or unsubscribed) can't be retried."
            : leftOut > 0
            ? `Nothing to retry here: ${leftOut.toLocaleString("en-US")} failed contact(s) are in pushes queued before the per-provider ESP ` +
              "routing, which are not retried from here. Push those leads again from Leads, Export."
            : "Nothing to retry — no genuine errors in any push.",
        },
        { status: 400 }
      );
    }

    // Reopen each affected batch and roll its counters back by what we requeued.
    for (const r of touched) {
      await client.query(
        `update push_batches
            set status = 'processing', completed_at = null,
                failed = greatest(0, failed - $2),
                processed = greatest(0, processed - $2),
                updated_at = now()
          where id = $1 and status in ('complete', 'error', 'cancelled')`,
        [r.batch_id, Number(r.n)]
      );
    }

    await client.query("commit");
    return NextResponse.json({ requeued, batches: touched.length, leftOut });
  } catch (e) {
    await client.query("rollback").catch(() => {});
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "retry failed" },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}
