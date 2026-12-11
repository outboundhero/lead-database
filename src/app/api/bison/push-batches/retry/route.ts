import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getPool } from "@/lib/db/pool";
import { SHARE_PUSH_SOURCES } from "../../../../../../scripts/lib/overlap-topup.mjs";
import { REPUSH_SOURCE } from "../../../../../../scripts/lib/bounce-recovery-source.mjs";

// POST /api/bison/push-batches/retry
//   { batchId }   requeue that batch's failed contacts
//   { all: true } requeue failed contacts across EVERY finished batch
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
// Only status = 'failed' is requeued — a genuine error where a retry can
// succeed. 'skipped' is deliberately NEVER retried: those are leads Bison
// itself refused (already in another sequence, previously bounced there, or
// unsubscribed). Retrying them cannot succeed and would burn API calls against
// the per-instance rate limit; production holds ~37k skipped vs ~326 failed.
// 'sent' is obviously untouched, so a retry can never double-send.
//
// Reopening the batch to 'processing' is what makes the always-on push-worker
// pick the items up on its next poll (~4s).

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
      const { rows: [b] } = await client.query<{ source: string }>(
        `select coalesce(push_options->>'source', '') as source from push_batches where id = $1`,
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
    }

    const scope = retryAll
      ? {
          where: `status = 'failed' and batch_id not in (select id from push_batches where coalesce(push_options->>'source', '') = any($1::text[]))`,
          params: [[...NOT_HERE]] as unknown[],
        }
      : { where: `batch_id = $1 and status = 'failed'`, params: [batchId] };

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
          error: retryAll
            ? "Nothing to retry — no genuine errors in any push."
            : "No genuine errors to retry in this push. Contacts Bison refused (already in a sequence, bounced, or unsubscribed) can't be retried.",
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
    return NextResponse.json({ requeued, batches: touched.length });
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
