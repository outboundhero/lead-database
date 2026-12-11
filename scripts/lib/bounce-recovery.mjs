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
