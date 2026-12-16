// The transactions the bulk scripts of C6 and C7 run in (migration 162:
// scripts/recompile-pipeline-tables.mjs and scripts/mark-duplicate-companies.mjs,
// their rules in recompile.mjs and duplicate-backfill.mjs). Each opens a
// transaction of its own on a pool's client and sets its timeouts with SET
// LOCAL, never a session SET (a pooled connection would pass a session SET on
// to the next user of it). A write is tried again on a transient failure, as
// long jobs against production must be: a lock wait, a deadlock, a
// serialization failure, a timeout or a dropped connection.

/**
 * Is this failure worth trying again?
 *
 * @param {any} e
 */
export function transient(e) {
  const code = String(e?.code ?? "");
  return ["40P01", "40001", "55P03", "57014", "57P01", "53300"].includes(code) || code.startsWith("08") ||
    /Connection terminated|ECONNRESET|connection lost/i.test(String(e?.message ?? ""));
}

/**
 * Runs fn on a client inside a read-only transaction of its own.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {(c: any) => Promise<T>} fn
 * @param {{ statementTimeout?: string }} [opts]
 * @returns {Promise<T>}
 */
export async function readOnly(pool, fn, { statementTimeout = "120s" } = {}) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN READ ONLY");
    await c.query(`SET LOCAL statement_timeout = '${statementTimeout.replace(/[^0-9a-z]/g, "")}'`);
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Runs fn in a transaction of its own (lock_timeout 5 s, statement_timeout
 * 60 s unless given), tried up to 3 times on a transient failure, waiting
 * retryMs times the attempt between tries.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {(c: any) => Promise<T>} fn
 * @param {{ retryMs?: number, statementTimeout?: string }} [opts]
 * @returns {Promise<T>}
 */
export async function inTransaction(pool, fn, { retryMs = 5_000, statementTimeout = "60s" } = {}) {
  for (let attempt = 1; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout = '5s'");
      await c.query(`SET LOCAL statement_timeout = '${statementTimeout.replace(/[^0-9a-z]/g, "")}'`);
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      if (transient(e) && attempt < 3) {
        await new Promise((r) => setTimeout(r, retryMs * attempt));
        continue;
      }
      throw e;
    } finally {
      c.release();
    }
  }
}
