// The bulk write limit (migration 164): every production write step the C6
// and C7 scripts offer (mark-duplicate-companies.mjs --apply,
// seed-search-ledger.mjs --apply, recompile-pipeline-tables.mjs --apply)
// refuses to start while the database and its WAL take
// company_pipeline.bulk_write_limit_gib or more (118 GiB unless set), and
// prints the numbers. Their dry runs never call checkHeadroom to refuse:
// they always work.
//
// The size is pg_database_size(current_database()) plus the files in pg_wal
// (pg_ls_waldir(), which needs pg_monitor or the owner's rights), in GiB of
// 1024^3 bytes, as the disk watcher reads them. A size that can't be read
// refuses too: no write starts on a guess.
//
// One plain SELECT each (no SET), so it is fine on a pool, or on a client
// outside a transaction; inside one, a refused pg_ls_waldir() would abort it.

/** Bytes in a GiB. */
export const GIB = 1024 ** 3;

/** 2 decimals, as the disk watcher prints them. */
const gib = (/** @type {number} */ bytes) => (bytes / GIB).toFixed(2);
const limitText = (/** @type {number} */ n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/**
 * @typedef {{ ok: boolean, dbBytes: number | null, walBytes: number | null, totalBytes: number | null, limitGib: number,
 *             headroomGib: number | null, text: string }} Headroom
 *   ok:    false at or over the limit, or when the size could not be read
 *   text:  the line a script prints, before it starts or as it refuses
 */

/**
 * The verdict for sizes already read: under the limit, or not.
 *
 * @param {{ dbBytes: number | null, walBytes: number | null, error?: string | null }} size
 * @param {number} limitGib  company_pipeline.bulk_write_limit_gib (settingsFrom reads it, 118 by default)
 * @returns {Headroom}
 */
export function headroomVerdict({ dbBytes, walBytes, error = null }, limitGib) {
  const limit = Number(limitGib);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error("headroomVerdict needs a limit in GiB above 0");
  const known = (/** @type {unknown} */ n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (error || !known(dbBytes) || !known(walBytes)) {
    return {
      ok: false, dbBytes: known(dbBytes) ? /** @type {number} */ (dbBytes) : null, walBytes: known(walBytes) ? /** @type {number} */ (walBytes) : null,
      totalBytes: null, limitGib: limit, headroomGib: null,
      text: `Stopped: the database's size could not be read (${error ?? "no number"}), so no bulk write starts. Nothing written.`,
    };
  }
  const db = /** @type {number} */ (dbBytes);
  const wal = /** @type {number} */ (walBytes);
  const total = db + wal;
  const headroom = limit - total / GIB;
  const sum = `the database ${gib(db)} GiB + its WAL ${gib(wal)} GiB = ${gib(total)} GiB`;
  if (total >= limit * GIB) {
    return {
      ok: false, dbBytes: db, walBytes: wal, totalBytes: total, limitGib: limit, headroomGib: headroom,
      text: `Stopped: ${sum}, at or over the limit of ${limitText(limit)} GiB (company_pipeline.bulk_write_limit_gib). Nothing written.`,
    };
  }
  return {
    ok: true, dbBytes: db, walBytes: wal, totalBytes: total, limitGib: limit, headroomGib: headroom,
    text: `Room to write: ${sum}, under the limit of ${limitText(limit)} GiB by ${headroom.toFixed(2)} GiB.`,
  };
}

/**
 * Reads the database's size and its WAL's (two plain SELECTs). A part that
 * can't be read is null, with the reason.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @returns {Promise<{ dbBytes: number | null, walBytes: number | null, error: string | null }>}
 */
export async function databaseSize(db) {
  const msg = (/** @type {any} */ e) => String(e?.message ?? e).slice(0, 200);
  let dbBytes = null;
  let walBytes = null;
  try {
    const { rows: [r] } = await db.query(`SELECT pg_database_size(current_database())::text AS bytes`);
    dbBytes = Number(r?.bytes);
  } catch (e) {
    return { dbBytes: null, walBytes: null, error: `pg_database_size: ${msg(e)}` };
  }
  try {
    const { rows: [r] } = await db.query(`SELECT coalesce(sum(size), 0)::text AS bytes FROM pg_ls_waldir()`);
    walBytes = Number(r?.bytes);
  } catch (e) {
    return { dbBytes, walBytes: null, error: `pg_ls_waldir: ${msg(e)}` };
  }
  return { dbBytes, walBytes, error: null };
}

/**
 * Is there room for a bulk write? Reads the size now and compares it with
 * the limit (company_pipeline.bulk_write_limit_gib). A script's --apply calls
 * this before its first write, prints `text`, and stops unless `ok`.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ limitGib: number }} opts  settingsFrom(rows).company_pipeline.bulk_write_limit_gib
 * @returns {Promise<Headroom>}
 */
export async function checkHeadroom(db, { limitGib }) {
  return headroomVerdict(await databaseSize(db), limitGib);
}
