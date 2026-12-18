// Shared by scripts/bounce-recovery-recheck.mjs and scripts/bounce-recovery-apply.mjs.
//
// An ADDRESS is every bounce_recovery row with that email (one per install):
//   out            some row is 'out' (a hard bounce on any install, any date)
//   our side only  every row's latest verdict is sender, gateway, group or policy
//   last bounce    the newest bounce on any install
// Rules (client decisions 2026-08-06 and 2026-12-10):
//   - an 'out' address stays out; the apply step flags it in leads;
//   - any other address comes back once a validation says 'valid':
//       our side only: a result from the last TTL days counts, even one from
//                      before the bounce (that bounce says nothing about the address);
//       otherwise:     the result must be newer than the last bounce.
// TTL is the validation worker's own re-check age (VALIDATION_REVALIDATE_DAYS,
// default 90): the worker drops a queued address validated within it, so the
// re-check step never queues one.
import pg from "pg";

export const OUR_SIDE = ["sender", "gateway", "group", "policy"];
export const TTL_DAYS = (() => {
  const n = Number(process.env.VALIDATION_REVALIDATE_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 90;
})();
export const REASON_MAX = 500;
export const SOURCE = "bison_folder_scan";

// Per-address facts, as a CTE body over bounce_recovery.
export const ADDRESSES_SQL = `
  SELECT email,
         max(last_bounced_at) AS last_bounced_at,
         bool_or(address_class = 'out') AS is_out,
         bool_and(verdict IN ('sender', 'gateway', 'group', 'policy')) AS our_side_only,
         bool_or(bison_status = 'bounced') AS bounced_in_bison,
         (array_agg(verdict ORDER BY last_bounced_at DESC, last_reply_id DESC))[1] AS latest_verdict,
         (array_agg(evidence ORDER BY (verdict = 'hard') DESC, last_bounced_at DESC, last_reply_id DESC))[1] AS evidence
    FROM bounce_recovery
   GROUP BY email`;

/** The 'bounce_recovery' switch with defaults filled in. */
export async function readSwitch(db) {
  const { rows } = await db.query("SELECT value FROM enrich_settings WHERE key = 'bounce_recovery'");
  const v = rows[0]?.value ?? {};
  const int = (x, d, lo, hi) => (Number.isInteger(x) && x >= lo && x <= hi ? x : d);
  return {
    present: rows.length > 0,
    enabled: v.enabled === true,
    flagOut: v.flag_out !== false,
    restore: v.restore !== false,
    // Clearing Bison's "bounced" mark (scripts/bounce-recovery-bison.mjs) writes to Bison: off unless set true.
    bisonReset: v.bison_reset === true,
    // Putting the recovered contacts back into campaigns (scripts/bounce-recovery-repush.mjs): off unless set true.
    repush: v.repush === true,
    // Places the put-back leaves free in each target campaign, for new leads (a whole number, default 0).
    repushKeepFree: int(v.repush_keep_free, 0, 0, Number.MAX_SAFE_INTEGER),
    recheckPriority: int(v.recheck_priority, 2, 1, 4),
    recheckMaxPerRun: int(v.recheck_max_per_run, 20000, 1, 1_000_000),
  };
}

export function makePool() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  pool.on("error", () => {});
  return pool;
}

export function targetOf() {
  const u = new URL(process.env.DATABASE_URL);
  return `${u.hostname}:${u.port || 5432}${u.pathname}`;
}

const TRANSIENT = /deadlock|serializ|could not serialize|statement timeout|terminat|ECONNRESET|Connection terminated/i;
/** One transaction (BEGIN; SET LOCAL statement_timeout), retried on transient errors. */
export async function tx(pool, fn, { timeout = "120s", readOnly = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    const cl = await pool.connect();
    try {
      await cl.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
      await cl.query(`SET LOCAL statement_timeout = '${timeout}'`);
      const out = await fn(cl);
      await cl.query("COMMIT");
      return out;
    } catch (e) {
      await cl.query("ROLLBACK").catch(() => {});
      if (attempt >= 3 || !TRANSIENT.test(String(e.message))) throw e;
      await new Promise((r) => setTimeout(r, 5000 * attempt));
    } finally {
      cl.release();
    }
  }
}

export async function startRun(pool, kind, settings, undoOf = null) {
  return tx(pool, async (c) => {
    const { rows } = await c.query(
      "INSERT INTO bounce_recovery_runs (kind, settings, undo_of) VALUES ($1, $2, $3) RETURNING id",
      [kind, settings, undoOf]
    );
    return Number(rows[0].id);
  });
}

export async function finishRun(pool, id, counts, error = null) {
  await tx(pool, (c) =>
    c.query(
      "UPDATE bounce_recovery_runs SET status = $2, counts = $3, error = $4, finished_at = now() WHERE id = $1",
      [id, error ? "failed" : "done", counts, error ? String(error).slice(0, 2000) : null]
    )
  );
}

export function argOf(argv, name, def = null) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
}

export function intArg(argv, name, def, lo, hi) {
  const raw = argOf(argv, name, null);
  if (raw === null) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be a whole number from ${lo} to ${hi}`);
  return n;
}

// The re-check's read (scripts/bounce-recovery-recheck.mjs), one slice of addresses in email order: an index range
// scan of bounce_recovery, then a lookup per address. Each slice is its own short statement, so the read finishes
// however busy the database is (one read over all 1.1M addresses passed 5 minutes on 2026-12-18 and never finished).
// The buckets are the ones that single read used. Returns one row per address that is not 'out' (the email and
// order keys only for 'to queue'), each with the slice's size and last email; one row with a null bucket when the
// slice has only 'out' addresses. $1 = TTL days, $2 = the previous slice's last email ('' at first), $3 = slice size.
export const RECHECK_SLICE_SQL = `
  WITH a AS (SELECT * FROM (${ADDRESSES_SQL}) aa WHERE aa.email > $2 ORDER BY aa.email LIMIT $3),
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
  )
  SELECT m.last_email, m.n, y.bucket,
         CASE WHEN y.bucket = 'to queue' THEN y.email END AS email,
         CASE WHEN y.bucket = 'to queue' THEN y.our_side_only END AS our_side_only,
         CASE WHEN y.bucket = 'to queue' THEN (extract(epoch FROM y.last_bounced_at) * 1000000)::bigint::text END AS bounced_us
    FROM (SELECT max(email) AS last_email, count(*)::int AS n FROM a) m
    LEFT JOIN y ON true
   ORDER BY y.email`;

/**
 * The re-check's breakdown and the addresses to queue (at most `max`), read `slice` addresses at a time, each slice
 * in its own read-only transaction (5-minute limit, retried like every read here). Same buckets and same order as one
 * read over all addresses: our side only first, newest bounce first, then email as the database orders it (the
 * slices come in that order, so the running position is that order). `onSlice` hears { slices, read, toQueue }.
 */
export async function recheckPick(pool, { max, slice = 10_000, ttlDays = TTL_DAYS, onSlice = null } = {}) {
  const summary = {};
  const toQueue = [];
  let after = "";
  let slices = 0;
  let read = 0;
  for (;;) {
    const rows = await tx(pool, (c) => c.query(RECHECK_SLICE_SQL, [ttlDays, after, slice]).then((r) => r.rows), {
      readOnly: true,
      timeout: "300s",
    });
    const n = rows[0]?.n ?? 0;
    if (n === 0) break;
    slices++;
    read += n;
    for (const r of rows) {
      if (r.bucket === null) continue;
      summary[r.bucket] = (summary[r.bucket] ?? 0) + 1;
      if (r.bucket === "to queue") {
        toQueue.push({ email: r.email, ours: r.our_side_only, us: r.bounced_us === null ? null : BigInt(r.bounced_us), at: toQueue.length });
      }
    }
    if (onSlice) onSlice({ slices, read, toQueue: toQueue.length });
    if (n < slice) break;
    if (rows[0].last_email === after) throw new Error("re-check read: a slice did not move past where it started");
    after = rows[0].last_email;
  }
  // DESC as Postgres sorts it: NULLs first, then larger first.
  const desc = (p, q) => (p === q ? 0 : p === null ? -1 : q === null ? 1 : p > q ? -1 : 1);
  toQueue.sort((p, q) => desc(p.ours, q.ours) || desc(p.us, q.us) || p.at - q.at);
  const byName = Object.fromEntries(Object.entries(summary).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)));
  return { summary: byName, picked: toQueue.slice(0, max).map((x) => x.email), slices, read };
}
