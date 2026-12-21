// Taking back a Facebook address (the C8 fix, 2026-12-22): when the location
// check no longer accepts a page it accepted before, the General row the
// Facebook write-to made for its address (facebook_email_write_to's rows) is
// taken back, so nothing is listed, counted, promoted or pushed from it again.
// Used by the re-check (facebook-recheck.mjs, scripts/recheck-facebook-emails.mjs
// --apply) and by the live guard (pipeline-actions.mjs: the Facebook write-to,
// when the check of a row still eligible no longer accepts its address).
//
// What a retraction writes, inside the caller's transaction (the General rows
// and their contacts locked here, FOR UPDATE; a General row being worked, or a
// contact a live promotion batch is importing, is left and said so):
//   - the General row's found_in input cell: "facebook_retracted"
//     (project-contacts.mjs RETRACTED_FOUND_IN). No pass rewrites an input cell,
//     and a write-to writing the same row key again inserts no cells for a row
//     that exists, so the mark holds through a forced re-run, a recompile and
//     the write-to running again: every later projection of the row writes its
//     contact retracted (contactSummary);
//   - its inbox_outcome cell, once: "Retracted: Facebook page not this
//     location's" (display only; a forced re-run shows the formula's answer
//     again in the General grid, while the contact stays retracted);
//   - its run status: queued, waiting or error becomes done (run_force
//     cleared), so no paid General check (Reoon, Enrichley) runs on it;
//   - its contact: no verdict, not usable, not held, held_lead_id cleared,
//     outcome RETRACTED_OUTCOME. A promoted one (promote_state 'added') still
//     queued or held for the automatic push is dropped (auto_push_state
//     'dropped', the note says why); a pushed one is left as it is and
//     reported. Its lead_id, when that lead no longer exists (the database
//     session may delete leads), is cleared, and the deleted id is noted on the
//     contact's auto_push_note and its General row's add_to_database note; a
//     lead that exists is kept and reported. leads is never written;
//   - its add_to_database cell's note gains the retraction's sentence (its
//     value, which only promotion writes, is kept).
// Each write is guarded by the state it changes, so a second call changes
// nothing. The caller relists after its commit (relistAfterRetraction): the
// rows each contact was listed and found under (C6 may have moved it to its
// company's own row), the freed listing keys, then the company row.
//
// restoreFacebookRows is its mirror for an address the rules accept again:
// found_in back to "facebook" and the General row queued, so its projection
// writes the contact again (its Reoon and Enrichley answers come from the cell
// cache: nothing is paid again). A dropped push is never queued again.

import { ADD_COLUMN, LIVE_BATCH_SQL } from "./promote.mjs";
import { relist, relistFreedKey, relistLeft, RETRACTED_FOUND_IN, RETRACTED_OUTCOME } from "./project-contacts.mjs";
import { FACEBOOK_FOUND_IN } from "./facebook.mjs";

/** The auto_push_note of a promoted contact whose push the retraction dropped. */
export const RETRACTED_PUSH_NOTE = "the Facebook page was not this location's";

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {{ row_id: string, company_row_id: string, moved_from: string | null, promote_state: string | null,
 *             auto_push_state: string | null, auto_push_batch_id: string | null, lead_id: string | null, lead_exists: boolean,
 *             was_usable: boolean, was_held: boolean, changed: boolean, dropped: boolean, pushed: boolean, lead_cleared: boolean }} RetractedContact
 */

const ids = (/** @type {Iterable<unknown>} */ xs) => [...new Set([...xs].map((x) => String(x ?? "").trim()).filter((x) => /^[1-9][0-9]{0,18}$/.test(x)))];

/**
 * Takes back these Facebook General rows (see the top of this file), inside the caller's transaction. Rows that are
 * not Facebook General rows (found_in neither facebook nor facebook_retracted) are left alone, and so are rows being
 * worked (run_status running, or locked by another transaction) and rows whose contact a live promotion batch is
 * importing: { left } names them, and nothing of theirs is written.
 *
 * @param {Db} c  a client inside the caller's transaction
 * @param {{ generalRowIds: Iterable<unknown>, why: string, day: string }} opts
 * @returns {Promise<{ retracted: string[], left: Array<{ id: string, why: string }>, contacts: RetractedContact[] }>}
 */
export async function retractFacebookRows(c, { generalRowIds, why, day }) {
  const want = ids(generalRowIds);
  if (!want.length) return { retracted: [], left: [], contacts: [] };
  const { rows: locked } = await c.query(
    `SELECT r.id::text AS id, r.run_status, f.value #>> '{}' AS found_in
       FROM enrich_rows r LEFT JOIN enrich_cells f ON f.row_id = r.id AND f.column_key = 'found_in'
      WHERE r.id = ANY($1::bigint[])
        FOR UPDATE OF r SKIP LOCKED`,
    [want]
  );
  /** @type {Array<{ id: string, why: string }>} */
  const left = [];
  const byId = new Map(locked.map((r) => [r.id, r]));
  const ok = [];
  for (const id of want) {
    const r = byId.get(id);
    if (!r) left.push({ id, why: "being worked (locked), or gone" });
    else if (r.run_status === "running") left.push({ id, why: "being worked" });
    else if (r.found_in !== FACEBOOK_FOUND_IN && r.found_in !== RETRACTED_FOUND_IN) left.push({ id, why: `not a Facebook General row (found in ${r.found_in ?? "nothing"})` });
    else ok.push(id);
  }
  if (!ok.length) return { retracted: [], left, contacts: [] };
  const { rows: contacts } = await c.query(
    `SELECT k.row_id::text AS row_id,
            EXISTS (SELECT 1 FROM upload_batches b WHERE b.id = k.batch_id AND k.promote_state = 'running' AND ${LIVE_BATCH_SQL}) AS promoting
       FROM enrich_contacts k WHERE k.row_id = ANY($1::bigint[])
        FOR UPDATE OF k`,
    [ok]
  );
  const busy = new Set(contacts.filter((k) => k.promoting).map((k) => k.row_id));
  for (const id of busy) left.push({ id, why: "a promotion batch is importing its contact" });
  const go = ok.filter((id) => !busy.has(id));
  if (!go.length) return { retracted: [], left, contacts: [] };
  const note = `Retracted ${day}: ${why}`.slice(0, 1000);
  // The mark, and the outcome shown in the General grid.
  await c.query(
    `INSERT INTO enrich_cells AS x (row_id, column_key, table_id, status, value, display, note, updated_at)
     SELECT r.id, k.key, r.table_id, 'done', to_jsonb(k.val), k.val, $4, now()
       FROM enrich_rows r CROSS JOIN (VALUES ('found_in', $2::text), ('inbox_outcome', $3::text)) AS k(key, val)
      WHERE r.id = ANY($1::bigint[])
     ON CONFLICT (row_id, column_key) DO UPDATE
        SET status = 'done', value = EXCLUDED.value, display = EXCLUDED.display, note = EXCLUDED.note, updated_at = now()
      WHERE x.status IS DISTINCT FROM 'done' OR x.value IS DISTINCT FROM EXCLUDED.value`,
    [go, RETRACTED_FOUND_IN, RETRACTED_OUTCOME, note]
  );
  // No paid General check on a taken-back address.
  await c.query(
    `UPDATE enrich_rows SET run_status = 'done', run_force = NULL, finished_at = coalesce(finished_at, now()), updated_at = now()
      WHERE id = ANY($1::bigint[]) AND run_status IN ('queued', 'waiting', 'error')`,
    [go]
  );
  // The contacts: their state before, then the guarded update.
  const { rows: before } = await c.query(
    `SELECT k.row_id::text AS row_id, k.company_row_id::text AS company_row_id, k.moved_from::text AS moved_from, k.promote_state,
            k.auto_push_state, k.auto_push_batch_id::text AS auto_push_batch_id, k.lead_id::text AS lead_id, k.usable, k.held, k.outcome,
            (k.lead_id IS NOT NULL AND EXISTS (SELECT 1 FROM leads l WHERE l.id = k.lead_id)) AS lead_exists
       FROM enrich_contacts k WHERE k.row_id = ANY($1::bigint[])`,
    [go]
  );
  const pushNote = `Retracted ${day}: ${RETRACTED_PUSH_NOTE}`;
  const { rows: changed } = await c.query(
    `UPDATE enrich_contacts k
        SET verdict = NULL, usable = false, held = false, held_lead_id = NULL, outcome = $2, updated_at = now(),
            auto_push_state = CASE WHEN k.auto_push_state IN ('queued', 'held') THEN 'dropped' ELSE k.auto_push_state END,
            auto_push_at = CASE WHEN k.auto_push_state IN ('queued', 'held') THEN now() ELSE k.auto_push_at END,
            auto_push_note = CASE
              WHEN k.auto_push_state IN ('queued', 'held') OR g.gone
                THEN left(concat_ws('; ', CASE WHEN k.auto_push_state IN ('queued', 'held') THEN $3 ELSE nullif(k.auto_push_note, '') END,
                                     CASE WHEN g.gone THEN 'its lead ' || k.lead_id::text || ' was deleted from the database' END), 1000)
              ELSE k.auto_push_note END,
            lead_id = CASE WHEN g.gone THEN NULL ELSE k.lead_id END
       FROM (SELECT x.row_id, (x.lead_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = x.lead_id)) AS gone
               FROM enrich_contacts x WHERE x.row_id = ANY($1::bigint[])) g
      WHERE k.row_id = g.row_id
        AND (k.outcome IS DISTINCT FROM $2 OR k.usable OR k.held OR k.verdict IS NOT NULL OR k.held_lead_id IS NOT NULL
             OR k.auto_push_state IN ('queued', 'held') OR g.gone)
      RETURNING k.row_id::text AS row_id, g.gone`,
    [go, RETRACTED_OUTCOME, pushNote]
  );
  const changedIds = new Map(changed.map((r) => [r.row_id, r.gone === true]));
  // The add_to_database note: why the address no longer counts (its value is promotion's and is kept).
  const sentences = before
    .filter((k) => changedIds.has(k.row_id))
    .map((k) => ({
      row_id: Number(k.row_id),
      sentence: `Retracted ${day}: ${RETRACTED_PUSH_NOTE}${changedIds.get(k.row_id) && k.lead_id ? `; its lead ${k.lead_id} was deleted from the database` : ""}.`,
    }));
  if (sentences.length) {
    await c.query(
      `UPDATE enrich_cells x SET note = left(btrim(concat_ws(' ', nullif(x.note, ''), s.sentence)), 1000), updated_at = now()
         FROM jsonb_to_recordset($1::jsonb) AS s(row_id bigint, sentence text)
        WHERE x.row_id = s.row_id AND x.column_key = $2 AND position(s.sentence IN coalesce(x.note, '')) = 0`,
      [JSON.stringify(sentences), ADD_COLUMN]
    );
  }
  /** @type {RetractedContact[]} */
  const out = before.map((k) => ({
    row_id: k.row_id, company_row_id: k.company_row_id, moved_from: k.moved_from, promote_state: k.promote_state ?? null,
    auto_push_state: k.auto_push_state ?? null, auto_push_batch_id: k.auto_push_batch_id ?? null, lead_id: k.lead_id ?? null,
    lead_exists: k.lead_exists === true, was_usable: k.usable === true, was_held: k.held === true, changed: changedIds.has(k.row_id),
    dropped: changedIds.has(k.row_id) && (k.auto_push_state === "queued" || k.auto_push_state === "held"),
    pushed: k.auto_push_state === "pushed", lead_cleared: changedIds.get(k.row_id) === true,
  }));
  return { retracted: go, left, contacts: out };
}

/**
 * The relists a retraction needs, after the caller's commit: the rows each taken-back contact was listed under or
 * found under (relistLeft: a listing key one gives up is then free), the company row with its new Outcome (base),
 * then the freed keys offered to the rows waiting "Listed under another row". Each step is tried again on a transient
 * failure by the caller's `again` when given.
 *
 * @param {Db} db
 * @param {{ companyRowId: unknown, contacts: Array<{ company_row_id: string | null, moved_from: string | null }>, base?: string | null,
 *           again?: <T>(fn: () => Promise<T>) => Promise<T> }} opts
 * @returns {Promise<{ listed: boolean | null, freed: number }>}
 */
export async function relistAfterRetraction(db, { companyRowId, contacts, base = null, again = (fn) => fn() }) {
  const company = String(companyRowId);
  const others = ids(contacts.flatMap((k) => [k.company_row_id, k.moved_from])).filter((id) => id !== company);
  const freedKeys = await again(() => relistLeft(db, others));
  const r = await again(() => relist(db, company, { base }));
  let freed = 0;
  for (const f of freedKeys) freed += await again(() => relistFreedKey(db, f));
  if (r.wasListed && r.listed === false && r.key && r.clientTag) freed += await again(() => relistFreedKey(db, { clientTag: r.clientTag, key: r.key, except: company }));
  return { listed: r.listed, freed };
}

/** The external id of the Facebook write-to's source in a General table (pipeline-actions.mjs writeToTable: "write_to:<column key>"). */
export const FACEBOOK_WRITE_SOURCE = "write_to:facebook_email_write_to";

/**
 * A company row's Facebook General rows that are not taken back (found in facebook, row key "w:<company row>:..."),
 * found from the General side and not from the write-to's cell alone (the C8 fix's review, H2): a pass that does not
 * end with the write-to done (a switched-off pass, an errored or waiting check) overwrites that cell and its list of
 * rows. Read in one statement: the General rows of the row's Facebook contacts (enrich_contacts_company_idx), the
 * rows keyed by the addresses given (this pass's page read and check: the General table's unique (table_id,
 * row_key)), and the ids given (the cell as saved). A contact C6 moved here from another row is another row's
 * acceptance (its key names that row) and is left out. Light enough for the live guard: two index reads.
 *
 * @param {Db} db
 * @param {{ companyRowId: unknown, generalTableId?: string | null, emails?: unknown[], ids?: Iterable<unknown> }} opts
 * @returns {Promise<string[]>}
 */
export async function liveFacebookRowsOf(db, { companyRowId, generalTableId = null, emails = [], ids: given = [] }) {
  const id = Number(companyRowId);
  if (!Number.isInteger(id) || id <= 0) return [];
  const prefix = `w:${id}:`;
  const keys = [...new Set(emails.map((e) => String(e ?? "").trim().toLowerCase()).filter((e) => /^[^\s@]+@[^\s@]+$/.test(e)))].map((e) => `${prefix}${e}`);
  const { rows } = await db.query(
    `WITH c AS (
       SELECT k.row_id AS id FROM enrich_contacts k WHERE k.company_row_id = $1 AND k.kind = 'general' AND k.found_by = $2
       UNION
       SELECT r.id FROM enrich_rows r WHERE $5::uuid IS NOT NULL AND r.table_id = $5::uuid AND r.row_key = ANY($4::text[])
       UNION
       SELECT unnest($6::bigint[])
     )
     SELECT r.id::text AS id FROM c JOIN enrich_rows r ON r.id = c.id
       JOIN enrich_cells f ON f.row_id = r.id AND f.column_key = 'found_in' AND f.value #>> '{}' = $2
      WHERE starts_with(r.row_key, $3)
      ORDER BY r.id`,
    [id, FACEBOOK_FOUND_IN, prefix, keys, generalTableId, ids(given)]
  );
  return rows.map((r) => r.id);
}

/**
 * Restores these taken-back Facebook General rows, inside the caller's transaction (the rules accept the address
 * again): found_in back to "facebook" (only on a row that carries the mark), and the row queued so its projection
 * writes its contact again (a row being worked is left; its next projection already reads the restored mark). The
 * contact's dropped push stays dropped: promotion settles it again on its own terms.
 *
 * @param {Db} c
 * @param {{ generalRowIds: Iterable<unknown>, day: string, why?: string }} opts
 * @returns {Promise<{ restored: string[] }>}
 */
export async function restoreFacebookRows(c, { generalRowIds, day, why = "the rules accept the address again" }) {
  const want = ids(generalRowIds);
  if (!want.length) return { restored: [] };
  const { rows } = await c.query(
    `UPDATE enrich_cells SET value = to_jsonb($2::text), display = $2, note = $3, updated_at = now()
      WHERE row_id = ANY($1::bigint[]) AND column_key = 'found_in' AND value #>> '{}' = $4
      RETURNING row_id::text AS id`,
    [want, FACEBOOK_FOUND_IN, `Restored ${day}: ${why}`.slice(0, 1000), RETRACTED_FOUND_IN]
  );
  const restored = rows.map((r) => r.id);
  if (restored.length) {
    await c.query(
      `UPDATE enrich_rows SET run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now()
        WHERE id = ANY($1::bigint[]) AND run_status <> 'running'`,
      [restored]
    );
  }
  return { restored };
}
