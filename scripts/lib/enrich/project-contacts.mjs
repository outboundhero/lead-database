// The Companies tab's contacts (enrich_contacts, migration 125): one summary
// per row of a client's General (pipeline) and People (pipeline)
// tables, written by the worker when the row finishes, fenced on the row's
// claim token, and the listing of the company they belong to (2A.8).
//
// A company is listed when it passes the client's rules, is not on the
// never-contact list, is not in error, is not a duplicate of another row (C6,
// migration 164: enrich_companies.duplicate_of), and has at least one usable
// general email or usable person email (held ones included). The same company
// and office (company_key) is listed once. relist() recomputes it in one
// statement; projectCompanyV2() and projectContact() both call it, and the
// company's enrich_companies row lock orders them. relistFreedKey() lists a row
// that waited "Listed under another row" once the row listed on its key gives
// the key up (a duplicate does).
//
// Contacts follow the company's own row (C6, build stage 10): a contact found
// under a row marked "Duplicate of row N" (its company_row input) is listed
// under row N, the company's own row: company_row_id is row N, and
// enrich_contacts.moved_from the row it was found under (null for a contact
// under the row it was found under). So the duplicate's counts drop to 0, and
// the own row is listed, and promoted, with them. projectContact() puts a
// contact there when its row finishes (and reads the marks again after its
// write, for a mark written meanwhile); followOwnRows() moves the contacts of
// rows whose mark changed (the projection of a company row, with the rows
// marked under the company an own row holds; the backfill's --apply and
// --undo), back under the row they were found under once it is no longer a
// duplicate. Nothing is deleted.
//
// Nothing here reads or writes leads.

import { UPLOAD_FOUND_BY } from "./upload-people.mjs";

export const WAITING_OUTCOME = "Waiting for a key";
export const ERROR_OUTCOME = "Error";
/**
 * A Facebook General row whose address was taken back (the C8 fix, facebook-retract.mjs): its found_in input cell is
 * this mark, which no pass rewrites, so every later projection of the row writes the contact retracted.
 */
export const RETRACTED_FOUND_IN = "facebook_retracted";
/** A taken-back Facebook address's contact outcome: no verdict, not usable, not held, never promoted or counted. */
export const RETRACTED_OUTCOME = "Retracted: Facebook page not this location's";

/** enrich_contacts.verdict, as migration 125 allows it. */
export const CONTACT_VERDICTS = Object.freeze(["approved", "enrichley", "rejected", "unchecked", "held", "never_contact", "bounced"]);

/**
 * Each outcome's verdict (inbox_outcome, person_outcome). An outcome that is
 * about the client's rules, not the address, has none (null).
 */
export const VERDICT_BY_OUTCOME = Object.freeze({
  general: Object.freeze({
    "Approved": "approved",
    "Waiting for Enrichley": "enrichley",
    "Rejected by Enrichley": "rejected",
    "Rejected by Reoon": "rejected",
    "Already in the database": "held",
    "On the never-contact list": "never_contact",
    "Bounced": "bounced",
    "Not checked: a large company": "unchecked",
    "Not checked: not a qualified address": "unchecked",
    "Not checked: a role or junk address": "unchecked",
    [RETRACTED_OUTCOME]: null,
  }),
  person: Object.freeze({
    "Approved email": "approved",
    "Waiting for Enrichley": "enrichley",
    "Rejected by Enrichley": "rejected",
    "Rejected by Reoon": "rejected",
    "Not usable: a role or junk address": "rejected",
    "Already in the database": "held",
    "On the never-contact list": "never_contact",
    "Bounced": "bounced",
    "Not checked: a role or junk address": "unchecked",
    "No email (AI Ark found none)": "unchecked",
    "No email yet": "unchecked",
    "Outside the client's area": null,
    "Excluded by the client's rules": null,
  }),
});

const TRACK_VALUES = new Set(["operations", "facility_office", "ceo"]);
const STAGE_VALUES = new Set(["bought", "no_email", "copied", "found"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * @typedef {{ email: string | null, verdict: string | null, usable: boolean, held: boolean, held_lead_id: string | null,
 *             has_question: boolean, full_name: string | null, title: string | null, linkedin: string | null,
 *             track: string | null, found_by: string | null, stage: string | null, rank: number | null,
 *             city: string | null, state: string | null, outcome: string, company_row_id: number | null }} ContactSummary
 */

/**
 * What enrich_contacts holds for one inbox or People row, from the values
 * runRow worked out. usable: an approved address, or one already held as a
 * lead (neither bounced nor never contact). A row waiting on a key or in
 * error is never usable. A Facebook General row taken back (found_in
 * RETRACTED_FOUND_IN, the C8 fix) is RETRACTED_OUTCOME whatever its checks
 * said: no verdict, not usable, not held, found by facebook still.
 *
 * @param {"general" | "person"} kind
 * @param {Record<string, any>} values
 * @param {{ waiting?: boolean, failed?: boolean }} [state]
 * @returns {ContactSummary}
 */
export function contactSummary(kind, values, { waiting = false, failed = false } = {}) {
  const v = values ?? {};
  const retracted = kind === "general" && str(v.found_in) === RETRACTED_FOUND_IN;
  const own = kind === "general" ? str(v.inbox_outcome) : str(v.person_outcome);
  const outcome = retracted ? RETRACTED_OUTCOME : waiting ? WAITING_OUTCOME : failed ? ERROR_OUTCOME : own ?? "Not worked out";
  /** @type {Record<string, string | null>} */
  const verdicts = VERDICT_BY_OUTCOME[kind] ?? {};
  const verdict = retracted || waiting || failed ? null : verdicts[outcome] ?? null;
  const held = verdict === "held";
  const leadId = str(v.in_database?.lead_id);
  const companyRow = Number.parseInt(String(v.company_row ?? ""), 10);
  const rank = Number.parseInt(String(v.rank ?? ""), 10);
  const email =
    kind === "general"
      ? str(v.general_email)
      : str(v.use_work_email) ?? (held ? str(v.in_database?.address) : null) ?? str(v.email);
  return {
    email: email ? email.toLowerCase() : null,
    verdict,
    usable: verdict === "approved" || held,
    held,
    held_lead_id: held && leadId && UUID.test(leadId) ? leadId : null,
    has_question: Boolean(str(v.question)),
    full_name: kind === "person" ? str(v.full_name) : null,
    title: kind === "person" ? str(v.title) : null,
    linkedin: kind === "person" ? str(v.person_linkedin_url) : null,
    track: kind === "person" && TRACK_VALUES.has(v.track) ? v.track : null,
    found_by: kind === "general" ? (retracted ? "facebook" : str(v.found_in)) : str(v.found_by),
    stage: kind === "person" && STAGE_VALUES.has(v.stage) ? v.stage : null,
    rank: kind === "person" && Number.isInteger(rank) && rank >= 0 && rank <= 32_767 ? rank : null,
    city: str(v.city),
    state: str(v.state),
    outcome,
    company_row_id: Number.isInteger(companyRow) && companyRow > 0 ? companyRow : null,
  };
}

// The own row a contact found under row d is listed under (C6, build stage 10): row d's duplicate_of, when that row has
// a summary and is not a duplicate itself (a mark not yet settled, as after a takeover: the contact then waits under
// row d, never listed, until the rows' next passes move it). Null: under row d itself.
const OWN_ROW_JOIN = (/** @type {string} */ d) => `LEFT JOIN enrich_companies o ON o.row_id = ${d}.duplicate_of AND o.duplicate_of IS NULL`;

// The contact's row, fenced on its claim token. f: where it is listed (above); the summary of the row it was found
// under is locked FOR SHARE, so a mark of that row written after this write waits for it (and its followOwnRows then
// moves the contact with the rest). A mark written while this write waits for that lock is not seen whole: Postgres
// reads the locked row again (its new duplicate_of) but keeps the outer join's own row as it first read it (none), so
// the contact lands under the row it was found under; projectContact reads the marks again after the write (PLACE)
// and follows them. old: where it was listed before, to relist.
const UPSERT = `
  WITH ok AS (SELECT 1 FROM enrich_rows WHERE id = $1 AND claim_token = $2),
  x AS (
    SELECT * FROM jsonb_to_record($3::jsonb) AS x(
      company_row_id bigint, table_id uuid, client_tag text, kind text, email text, verdict text, usable boolean,
      held boolean, held_lead_id uuid, has_question boolean, full_name text, title text, linkedin text, track text,
      found_by text, stage text, rank smallint, city text, state text, outcome text)
  ),
  f AS (
    SELECT o.row_id AS own
      FROM x JOIN enrich_companies d ON d.row_id = x.company_row_id
      ${OWN_ROW_JOIN("d")}
       FOR SHARE OF d
  ),
  t AS (SELECT x.*, (SELECT own FROM f) AS own FROM x),
  old AS (SELECT company_row_id FROM enrich_contacts WHERE row_id = $1)
  INSERT INTO enrich_contacts AS c (
    row_id, company_row_id, moved_from, table_id, client_tag, kind, email, verdict, usable, held, held_lead_id, has_question,
    full_name, title, linkedin, track, found_by, stage, rank, city, state, outcome, updated_at)
  SELECT $1, coalesce(t.own, t.company_row_id), CASE WHEN t.own IS NOT NULL THEN t.company_row_id END, t.table_id, t.client_tag,
         t.kind, t.email, t.verdict, coalesce(t.usable, false), coalesce(t.held, false), t.held_lead_id,
         coalesce(t.has_question, false), t.full_name, t.title, t.linkedin, t.track, t.found_by, t.stage, t.rank, t.city,
         t.state, t.outcome, now()
    FROM t WHERE EXISTS (SELECT 1 FROM ok)
  ON CONFLICT (row_id) DO UPDATE
    SET company_row_id = EXCLUDED.company_row_id, moved_from = EXCLUDED.moved_from, table_id = EXCLUDED.table_id,
        client_tag = EXCLUDED.client_tag, kind = EXCLUDED.kind, email = EXCLUDED.email, verdict = EXCLUDED.verdict,
        usable = EXCLUDED.usable, held = EXCLUDED.held, held_lead_id = EXCLUDED.held_lead_id,
        has_question = EXCLUDED.has_question, full_name = EXCLUDED.full_name, title = EXCLUDED.title,
        linkedin = EXCLUDED.linkedin, track = EXCLUDED.track, found_by = EXCLUDED.found_by, stage = EXCLUDED.stage,
        rank = EXCLUDED.rank, city = EXCLUDED.city, state = EXCLUDED.state, outcome = EXCLUDED.outcome, updated_at = now()
  RETURNING company_row_id, moved_from, (SELECT company_row_id FROM old) AS was_under`;

// Where a contact found under row $1 belongs now, read in a statement of its own (OWN_ROW_JOIN): row $1's own row, else
// row $1 itself; no row when row $1 has no summary (the contact then stays where it is, as followOwnRows leaves it).
const PLACE = `SELECT coalesce(o.row_id, d.row_id)::text AS own FROM enrich_companies d ${OWN_ROW_JOIN("d")} WHERE d.row_id = $1`;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} Db
 */

/**
 * Writes one inbox or People row's summary, only while the worker still holds
 * the row, then lists or unlists its company. A row with no company_row input
 * is not written, and neither is an upload's row (found_by upload, migration
 * 130), whatever its inputs: its found email goes to leads through the
 * upload's own import, so promotion and the Companies tab never take it.
 *
 * C6 (build stage 10): a contact found under a row marked "Duplicate of row
 * N" is written under row N, the company's own row (moved_from: the row it
 * was found under), and both rows are relisted: the one it left (or was found
 * under) first, then the one it is under. Once written, the marks are read
 * again in a statement of their own (PLACE): a mark written while the write
 * waited for the found row's lock, or the own row marked meanwhile, would
 * leave the contact where the marks no longer put it, so it is followed
 * there (followOwnRows).
 *
 * @param {Db} db
 * @param {{ rowId: number | string, claimToken: string, tableId: string, clientTag: string, kind: "general" | "person",
 *           values: Record<string, any>, waiting?: boolean, failed?: boolean }} opts
 * @returns {Promise<{ written: boolean, listed: boolean | null, why?: string, companyRowId?: string, movedFrom?: string | null }>}
 *   listed: the listing of the company it is under after this write; companyRowId: that row; movedFrom: the row it was
 *   found under, when that is another (a duplicate's)
 */
export async function projectContact(db, { rowId, claimToken, tableId, clientTag, kind, values, waiting = false, failed = false }) {
  if (str(values?.found_by) === UPLOAD_FOUND_BY) return { written: false, listed: null, why: "An upload's row" };
  const s = contactSummary(kind, values, { waiting, failed });
  if (!s.company_row_id) return { written: false, listed: null, why: "The row has no company_row input" };
  const { rows } = await db.query(UPSERT, [rowId, claimToken, JSON.stringify({ ...s, table_id: tableId, client_tag: clientTag, kind })]);
  if (!rows[0]) return { written: false, listed: null, why: "The row is no longer held by this worker" };
  let under = String(rows[0].company_row_id);
  let movedFrom = rows[0].moved_from == null ? null : String(rows[0].moved_from);
  const was = rows[0].was_under == null ? null : String(rows[0].was_under);
  // The marks read again, in a statement of its own, once the write is in: a mark of the found row written while the
  // write waited for its lock (UPSERT's comment), or its own row marked meanwhile (this write locks only the found row),
  // leaves the contact where the marks no longer put it, and the projection that wrote the mark may already have
  // followed its contacts. followOwnRows then puts it where they say now; when they agree, as nearly always, nothing
  // more is done.
  const found = String(s.company_row_id);
  /** @type {{ left: string[], reached: string[] }} */
  let late = { left: [], reached: [] };
  const { rows: [now] } = await db.query(PLACE, [found]);
  if (now && now.own !== under) {
    late = await followOwnRows(db, [found]);
    const { rows: [c] } = await db.query(`SELECT company_row_id::text AS under, moved_from::text AS moved FROM enrich_contacts WHERE row_id = $1`, [rowId]);
    if (c) {
      under = c.under;
      movedFrom = c.moved ?? null;
    }
  }
  // The rows it left or was found under first (they only lose it), so a listing key one gives up is free for the row it
  // is under now; then any other row a late move reached.
  const freed = await relistLeft(db, [...new Set([was, movedFrom, ...late.left].filter((id) => id !== null && id !== under))]);
  const { listed } = await relist(db, under);
  for (const id of new Set(late.reached)) if (id !== under) await relist(db, id);
  for (const f of freed) await relistFreedKey(db, f);
  return { written: true, listed, companyRowId: under, movedFrom };
}

// The contacts found under these rows or listed under them, each put under the row it belongs under now: its own row
// when the row it was found under is marked "Duplicate of row N" (OWN_ROW_JOIN), else the row it was found under; one
// whose found row has no summary (deleted) stays where it is. Only the contacts that change are written (updated_at is
// left: a move is not a re-work, so promotion takes a held-back contact again only once its row is worked again).
const FOLLOW = `
  WITH k AS (
    SELECT c.row_id, c.kind, c.usable, c.held, c.company_row_id AS under, coalesce(c.moved_from, c.company_row_id) AS found
      FROM enrich_contacts c WHERE c.company_row_id = ANY($1::bigint[])
    UNION
    SELECT c.row_id, c.kind, c.usable, c.held, c.company_row_id, c.moved_from
      FROM enrich_contacts c WHERE c.moved_from IS NOT NULL AND c.moved_from = ANY($1::bigint[])
  ),
  t AS (
    SELECT k.*, CASE WHEN d.row_id IS NULL THEN k.under WHEN o.row_id IS NULL THEN k.found ELSE o.row_id END AS own
      FROM k
      LEFT JOIN enrich_companies d ON d.row_id = k.found
      ${OWN_ROW_JOIN("d")}
  ),
  m AS (
    UPDATE enrich_contacts c SET company_row_id = t.own, moved_from = nullif(t.found, t.own)
      FROM t
     WHERE c.row_id = t.row_id AND (c.company_row_id IS DISTINCT FROM t.own OR c.moved_from IS DISTINCT FROM nullif(t.found, t.own))
    RETURNING t.under, t.own, t.kind, t.usable, t.held
  )
  SELECT count(*)::int AS moved,
         count(*) FILTER (WHERE kind = 'general')::int AS general,
         count(*) FILTER (WHERE kind = 'person')::int AS people,
         count(*) FILTER (WHERE usable AND NOT held)::int AS usable_new,
         coalesce(array_agg(DISTINCT under::text) FILTER (WHERE under <> own), '{}') AS left_rows,
         coalesce(array_agg(DISTINCT own::text) FILTER (WHERE under <> own), '{}') AS reached
    FROM m`;

/**
 * C6 (build stage 10): the contacts of these company rows follow each row's
 * company. A contact found under a row marked "Duplicate of row N" is put
 * under row N, the company's own row (moved_from: the row it was found
 * under); one found under a row that is no longer a duplicate goes back under
 * it. A row's contacts are the ones found under it and the ones listed under
 * it. The own row must have a summary and not be a duplicate itself (a mark
 * not yet settled: the contact then waits under the row it was found under,
 * never listed, until the rows' next passes). One statement, writing only the
 * contacts that change, so a second call changes nothing. The rows are not
 * relisted here: the caller relists the rows contacts left first (relistLeft,
 * so a listing key one gives up is free), then the rows they reached, then
 * offers the freed keys (relistFreedKey).
 *
 * @param {Db} db  a pool, or a client inside the caller's transaction
 * @param {Iterable<number | string>} companyRowIds
 * @returns {Promise<{ moved: number, general: number, people: number, usableNew: number, left: string[], reached: string[] }>}
 *   usableNew: the moved ones usable and not already a lead; left, reached: the rows contacts left and the rows they went to
 */
export async function followOwnRows(db, companyRowIds) {
  const ids = [...new Set([...companyRowIds].map((x) => String(x ?? "").trim()).filter((x) => /^[1-9][0-9]{0,18}$/.test(x)))];
  if (!ids.length) return { moved: 0, general: 0, people: 0, usableNew: 0, left: [], reached: [] };
  const { rows: [r] } = await db.query(FOLLOW, [ids]);
  return {
    moved: r?.moved ?? 0, general: r?.general ?? 0, people: r?.people ?? 0, usableNew: r?.usable_new ?? 0,
    left: (r?.left_rows ?? []).map(String), reached: (r?.reached ?? []).map(String),
  };
}

/**
 * Relists company rows that lost contacts (a move, C6 build stage 10), and
 * returns the listing keys those that were listed and no longer are gave up,
 * for relistFreedKey once the rows that gained them are relisted.
 *
 * @param {Db} db
 * @param {Iterable<number | string>} ids
 * @returns {Promise<Array<{ clientTag: string, key: string, except: string }>>}
 */
export async function relistLeft(db, ids) {
  /** @type {Array<{ clientTag: string, key: string, except: string }>} */
  const freed = [];
  for (const id of new Set([...ids].map(String))) {
    const r = await relist(db, id);
    if (r.wasListed && r.listed === false && r.key && r.clientTag) freed.push({ clientTag: r.clientTag, key: r.key, except: id });
  }
  return freed;
}

/** What a listed company shows, by what it has (LISTED_OUTCOMES_V2), and a wanted company another row already lists. */
export const LISTED_WORDS = Object.freeze({
  both: "General and people emails",
  general: "Has a general email",
  people: "Has people emails",
  held: "Already in the database",
  taken: "Listed under another row",
});
const DERIVED = Object.values(LISTED_WORDS);

const RELIST = `
  WITH n AS (
    SELECT count(*) FILTER (WHERE kind = 'general' AND usable)::int                AS general_emails,
           count(*) FILTER (WHERE kind = 'general' AND usable AND NOT held)::int   AS general_new,
           count(*) FILTER (WHERE kind = 'general' AND verdict = 'enrichley')::int AS general_waiting,
           count(*) FILTER (WHERE kind = 'person' AND usable AND NOT held)::int    AS people_emails,
           count(*) FILTER (WHERE kind = 'person' AND usable AND held)::int        AS people_held,
           count(*) FILTER (WHERE kind = 'person')::int                            AS people_total,
           (array_agg(email ORDER BY held, row_id) FILTER (WHERE kind = 'general' AND usable))[1]    AS first_general,
           (array_agg(found_by ORDER BY held, row_id) FILTER (WHERE kind = 'general' AND usable))[1] AS first_found_by,
           coalesce(bool_and(held) FILTER (WHERE kind = 'general' AND usable), false)                AS general_held
      FROM enrich_contacts WHERE company_row_id = $1
  ),
  e AS (
    SELECT x.*, r.run_status,
           (SELECT c.value #>> '{}' FROM enrich_cells c
             WHERE c.row_id = x.row_id AND c.column_key = 'company_outcome' AND c.status = 'done') AS own_outcome
      FROM enrich_companies x JOIN enrich_rows r ON r.id = x.row_id
     WHERE x.row_id = $1
       FOR UPDATE OF x
  ),
  b AS (
    -- The company's own outcome: as the worker last wrote it, or, where a
    -- listing word replaced it, read again from its row.
    SELECT e.*, coalesce($2::text,
             CASE WHEN NOT (e.outcome = ANY($3::text[])) THEN e.outcome
                  WHEN e.run_status = 'waiting' THEN 'Waiting for a key'
                  WHEN e.run_status = 'error' THEN 'Error'
                  ELSE coalesce(e.own_outcome, e.outcome) END) AS base
      FROM e
  ),
  w AS (
    SELECT b.row_id, b.client_tag, b.company_key, b.base, b.listed AS was_listed, n.*,
           coalesce(b.passes, false) AND NOT b.never_contact AND b.base <> 'Error' AND b.duplicate_of IS NULL
             AND n.general_emails + n.people_emails + n.people_held > 0 AS wanted
      FROM b, n
  ),
  taken AS (
    SELECT 1 FROM enrich_companies c, w
     WHERE w.wanted AND w.company_key IS NOT NULL AND c.client_tag = w.client_tag
       AND c.company_key = w.company_key AND c.listed AND c.row_id <> w.row_id
     LIMIT 1
  )
  UPDATE enrich_companies x
     SET general_emails = w.general_emails, general_waiting = w.general_waiting,
         people_emails = w.people_emails, people_held = w.people_held, people_total = w.people_total,
         general_email = w.first_general, held = w.general_held, found_by = w.first_found_by,
         listed = w.wanted AND NOT EXISTS (SELECT 1 FROM taken),
         found_at = CASE WHEN w.wanted AND NOT EXISTS (SELECT 1 FROM taken) THEN coalesce(x.found_at, now()) ELSE x.found_at END,
         outcome = CASE
           WHEN w.wanted AND NOT EXISTS (SELECT 1 FROM taken) THEN
             CASE WHEN w.general_new > 0 AND w.people_emails > 0 THEN $4
                  WHEN w.general_new > 0 THEN $5
                  WHEN w.people_emails > 0 THEN $6
                  ELSE $7 END
           WHEN w.wanted THEN $8
           ELSE w.base END,
         updated_at = now()
    FROM w
   WHERE x.row_id = w.row_id
  RETURNING x.listed, x.outcome, w.was_listed, x.company_key, x.client_tag`;

/**
 * Recomputes a company's counts, listing and shown outcome from its contacts,
 * in one statement. A listed company shows what it has (LISTED_WORDS); an
 * unlisted one its own outcome (`base` when the worker gives it, else the one
 * it last wrote); a wanted company whose company and office another row
 * already lists shows "Listed under another row". Retried twice when two rows
 * race for the same company and office (the unique partial index on
 * client_tag, company_key where listed). { listed: null } when the company row
 * has no enrich_companies row yet.
 *
 * @param {Db} db
 * @param {number | string} companyRowId
 * @param {{ base?: string | null }} [opts]  base: the company row's own outcome, as projectCompanyV2 just wrote it
 * @returns {Promise<{ listed: boolean | null, outcome: string | null, wasListed: boolean | null, key: string | null,
 *   clientTag: string | null }>}  wasListed: before this relist; key: its listing key (company_key)
 */
export async function relist(db, companyRowId, { base = null } = {}) {
  const words = [LISTED_WORDS.both, LISTED_WORDS.general, LISTED_WORDS.people, LISTED_WORDS.held, LISTED_WORDS.taken];
  for (let tries = 0; ; tries++) {
    try {
      const { rows } = await db.query(RELIST, [companyRowId, base, DERIVED, ...words]);
      return rows[0]
        ? { listed: rows[0].listed === true, outcome: rows[0].outcome, wasListed: rows[0].was_listed === true, key: rows[0].company_key ?? null,
            clientTag: rows[0].client_tag ?? null }
        : { listed: null, outcome: null, wasListed: null, key: null, clientTag: null };
    } catch (e) {
      if (e?.code === "23505" && tries < 2) continue;
      throw e;
    }
  }
}

/**
 * A listing key given up (a duplicate that was listed is unlisted, C6): the
 * client's rows on that key that read "Listed under another row" are relisted,
 * oldest first, until one is listed (the key lists one row). Found through the
 * (client_tag, outcome) index. Returns how many were listed (0 or 1).
 *
 * @param {Db} db
 * @param {{ clientTag: string, key: string, except?: number | string | null }} opts
 */
export async function relistFreedKey(db, { clientTag, key, except = null }) {
  const { rows } = await db.query(
    `SELECT row_id FROM enrich_companies
      WHERE client_tag = $1 AND outcome = $2 AND company_key = $3 AND row_id <> coalesce($4::bigint, 0)
      ORDER BY row_id LIMIT 20`,
    [clientTag, LISTED_WORDS.taken, key, except]
  );
  for (const r of rows) {
    if ((await relist(db, r.row_id)).listed) return 1;
  }
  return 0;
}
