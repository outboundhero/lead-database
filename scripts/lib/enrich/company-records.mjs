// C6 (migration 162): the "Duplicate of" step. Inside each client's Companies
// (pipeline) table a company is its key (company-key.mjs: the cleaned name,
// city and state, with the no-name and no-place fallbacks). The first row of a
// company worked that passes the client's rules is the company's own row: it
// holds the company's record (enrich_company_records). A later row of the key
// is its duplicate: the cell reads "Duplicate of row N", the row is marked in
// enrich_company_duplicates, and the engine stops every paid step on it
// (engine.mjs, duplicateGate below). Nothing is deleted.
//
// Only a row that passes the client's rules holds a record (the review's
// "trim the records"): a row that doesn't pass never pays, so it only looks
// the company up. It is marked a duplicate when a passing row holds the
// company; otherwise it is neither. So a record's holder passed the client's
// rules at its last pass, and a holder that stops passing gives the company up.
//
// The claim (claimCompanyRecord), one or two small statements a pass:
//   read      the key's holder and its row's status, this row's mark, and
//             whether this row still holds another key, in one statement
//   no holder a row that passes inserts the record (ON CONFLICT DO NOTHING, so
//             two rows at once give one own row); one that doesn't holds nothing
//   this row  still its own row while it passes; a row that stops passing
//             gives the company up
//   another   this row is its duplicate, unless the holder's row was deleted or
//             is parked in error (or, on an older record, doesn't pass) and this
//             row passes: then this row takes over by compare-and-set, and the
//             earlier row is marked this row's duplicate and queued, so it marks
//             itself (fix a); one parked in error stays parked (below)
//   settle    one statement, only when something changed: the keys this row no
//             longer has are given up (an office or name change, a row that
//             stopped passing, a key it lost), and its mark is written, changed
//             or removed
// A row with no city or state (rule 4) first looks for the oldest own row with
// the same name and the same website (a range scan of the records' primary key,
// in the row's state when it has one; ties by claim time, then row id) and is
// its duplicate; only with none does it claim its ns1 key. It never takes a
// placed row's key. A placed row that newly holds its company queues the
// no-place row holding ns1|<name>|<site>, so that row marks itself.
//
// Takeovers and re-queues (should-fix a): the company must never be left with
// no worked or listed row, whatever order the worker takes rows in. When a key
// is given up, its duplicates are queued at once (done, waiting or error rows;
// a running one gets recheck_at). The worker's sweep (sweepCompanyDuplicates,
// every 5 minutes) queues the rest: a duplicate marked recheck_at once it is
// not running, a duplicate whose own row no longer holds its key, and a
// passing duplicate whose own row was deleted or is parked in error (it takes
// over). It also queues the rows of a key a reviewer split, and drops the
// marks of deleted rows. Held rows are never queued. A takeover queues the
// key's done or waiting rows only: a row parked in error, the earlier own row
// it took the company from included, stays parked (marked the new own row's
// duplicate) until a person retries it. So a company whose paid steps fail on
// every row never moves back and forth between its rows: each takeover hands
// the company to a row that has not failed yet (the review of 12-17).
//
// A reviewer's "not the same company" (fix d, enrich_company_splits): the
// claim reads the splits through companyKeyOf (keyLists), so a split row keys
// as <key>|r<row id> and holds a company of its own; the no-place lookup skips
// split keys and keys split for its row. addCompanySplit and
// removeCompanySplit write a verdict and queue the rows it concerns. A row
// taken out of a key also leaves the company's general email record (C7,
// enrich_search_ledger: its answers are another company's), and the key's own
// row that took one of them is queued, so it drops it (search-ledger.mjs);
// the sweep queues such an own row too, for a split written some other way.
//
// The company_record action (COMPANY_ACTIONS) runs the claim on every pass
// (free, never cached). In-memory rows (id 0) are never checked. A database
// error makes the cell an error that is retried, and the gate then keeps every
// paid step from running (it fails closed).
//
// Contacts follow the company's own row (build stage 10, project-contacts.mjs):
// a duplicate's General and People emails are listed under the row it is
// marked under (enrich_contacts.moved_from keeps the row they were found
// under), and go back once it is no longer a duplicate. relist() never lists
// a duplicate, and a duplicate that was listed hands its listing key to a row
// of the same company and office (project-company.mjs). An own row's
// projection also moves the contacts of the rows marked under its key
// (keyDuplicateRows) that waited while it was itself still marked.

import { companyKeyOf, isSplit, noKeyReason, noPlaceRange, parseCompanyKey } from "./company-key.mjs";
import { keyLists, resetKeyListsCache } from "./company-key-lists.mjs";
import { bareDomain } from "./domain.mjs";
// C7's names, from its words module: search-ledger.mjs imports this module, so it can't be imported here.
import { FIRST_SEARCH, GENERAL_SEARCH_KIND, SECOND_SEARCH } from "./search-ledger-words.mjs";

/** The column's key in the Companies (pipeline) template, and its switch (settings.mjs flagOn). */
export const DUPLICATE_COLUMN = "duplicate_of";
export const DUPLICATE_FLAG = "company_duplicates";
/** What the worker's heartbeat lists once it runs the step: the recompile and the backfill wait for it. */
export const COMPANY_RECORDS_CAPABILITY = "company_records";
/** The notes the engine's gate gives a paid step. */
export const DUPLICATE_CHECK_UNFINISHED = "Not run: the duplicate check has not finished for this row (tried again)";
export const duplicateGateNote = (/** @type {string | number} */ rowId) => `Not run: this row is a duplicate of row ${rowId}`;
/** How often the worker's sweep looks at the marks (sweepCompanyDuplicates). */
export const DUPLICATES_SWEEP_MS = 5 * 60_000;

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const msg = (e) => String(e?.message ?? e).slice(0, 300);
const tagOf = (t) => String(t ?? "").trim().toUpperCase();
/** A state as company-key.mjs keys it: upper case, letters and digits only. */
const stateCode = (s) => text(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** As the run route queues a row: due now, its attempts counted afresh. */
const REQUEUE = "run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now()";

/**
 * A saved row's id as text, or null (in-memory rows, id 0, are never checked).
 *
 * @param {unknown} v
 * @returns {string | null}
 */
export function savedRowId(v) {
  const s = String(v ?? "").trim();
  return /^[1-9][0-9]{0,18}$/.test(s) ? s : null;
}

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {import("./company-key.mjs").KeyLists} KeyLists
 * @typedef {"n1" | "s1" | "ns1"} Rule
 * @typedef {{ released: string[], requeued: { queued: number, marked: number } }} Settled
 *   released: the keys this row gave up; requeued: their duplicates queued, or marked to be once not running
 * @typedef {({ kind: "none", why: string }
 *   | { kind: "free", key: string, rule: Rule, site: string | null, gaveUp: boolean }
 *   | { kind: "own", key: string, rule: Rule, site: string | null, how: "first" | "held" | "freed" | "took_over",
 *       from: { row: string, why?: "gone" | "error" | "fails" } | null, nudged: number }
 *   | { kind: "duplicate", key: string, rule: Rule, site: string | null, holder: string, matched: "key" | "name_and_site" }) & Settled} Claim
 *   none: no company key (never matched); free: a row that doesn't pass and no passing row holds its company (gaveUp:
 *   it held the company until this pass); own: the company's own row (how: first claim, still held, claimed after the
 *   earlier own row gave it up, or taken over from a deleted, errored or failing one); duplicate: of the holder (matched:
 *   by its key, or a row with no city or state by name and website)
 */

const NO_CHANGE = Object.freeze({ released: [], requeued: Object.freeze({ queued: 0, marked: 0 }) });

/**
 * Queues rows again so their "Duplicate of" step runs: done, waiting or error
 * rows at once (as the run route queues them), or done and waiting ones only
 * with errorToo false (a takeover's: a row parked in error stays parked); a
 * running duplicate is marked recheck_at, and the sweep queues it once it is
 * not running. Held and queued rows are left as they are (they run the step
 * when they are worked).
 *
 * @param {Db} db
 * @param {Iterable<unknown>} ids
 * @param {{ errorToo?: boolean }} [opts]
 * @returns {Promise<{ queued: number, marked: number }>}
 */
export async function requeueRows(db, ids, { errorToo = true } = {}) {
  const list = [...new Set([...ids].map(savedRowId).filter((x) => x !== null))];
  if (!list.length) return { queued: 0, marked: 0 };
  const { rows: [r] } = await db.query(
    `WITH q AS (
       UPDATE enrich_rows SET ${REQUEUE}
        WHERE id = ANY($1::bigint[]) AND run_status = ANY($2::text[])
       RETURNING id
     ), m AS (
       UPDATE enrich_company_duplicates d SET recheck_at = now()
        WHERE d.row_id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM q WHERE q.id = d.row_id)
          AND EXISTS (SELECT 1 FROM enrich_rows x WHERE x.id = d.row_id AND x.run_status = 'running')
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM q)::int AS queued, (SELECT count(*) FROM m)::int AS marked`,
    [list, errorToo ? ["done", "waiting", "error"] : ["done", "waiting"]]
  );
  return { queued: r.queued, marked: r.marked };
}

/**
 * Queues the duplicates marked under these keys (requeueRows), but the rows
 * named in `except`.
 *
 * @param {Db} db
 * @param {Array<[string, string]>} pairs  [client tag, key]
 * @param {{ except?: string[], errorToo?: boolean }} [opts]
 */
async function requeueKeyDuplicates(db, pairs, { except = [], errorToo = true } = {}) {
  if (!pairs.length) return { queued: 0, marked: 0 };
  const { rows } = await db.query(
    `SELECT d.row_id::text AS row_id
       FROM enrich_company_duplicates d
       JOIN unnest($1::text[], $2::text[]) AS k(client_tag, key) ON d.client_tag = k.client_tag AND d.key = k.key
      WHERE NOT (d.row_id = ANY($3::bigint[]))`,
    [pairs.map((p) => p[0]), pairs.map((p) => p[1]), except]
  );
  return requeueRows(db, rows.map((r) => r.row_id), { errorToo });
}

/**
 * The rows marked duplicates under the company this row holds (its record's
 * key, through enrich_company_records' row index and then the marks' (client_tag,
 * key) index), but itself; none for a row that holds no company. Its
 * projection follows their contacts too (C6 build stage 10,
 * project-company.mjs): a duplicate projected while this row was itself still
 * marked (a takeover, or a key given up and claimed again, until this row's
 * pass ends) left its contacts waiting under itself, and its own pass may be
 * over.
 *
 * @param {Db} db
 * @param {unknown} rowId
 * @returns {Promise<string[]>}
 */
export async function keyDuplicateRows(db, rowId) {
  const id = savedRowId(rowId);
  if (!id) return [];
  const { rows } = await db.query(
    `SELECT d.row_id::text AS row_id
       FROM enrich_company_records r
       JOIN enrich_company_duplicates d ON d.client_tag = r.client_tag AND d.key = r.key
      WHERE r.row_id = $1::bigint AND d.row_id <> $1::bigint
      ORDER BY d.row_id`,
    [id]
  );
  return rows.map((r) => r.row_id);
}

// The key's holder and its row, this row's mark, and whether this row holds another key.
const READ = `
  SELECT r.row_id::text AS holder, r.passes AS holder_passes, x.run_status AS holder_status,
         (r.row_id IS NOT NULL AND x.id IS NULL) AS holder_gone,
         d.client_tag AS mark_tag, d.key AS mark_key, d.holder_row_id::text AS mark_holder, d.passes AS mark_passes,
         EXISTS (SELECT 1 FROM enrich_company_records o
                  WHERE o.row_id = $3::bigint AND NOT (o.client_tag = $1::text AND o.key = $2::text)) AS holds_other
    FROM (VALUES (1)) AS v(one)
    LEFT JOIN enrich_company_records r ON r.client_tag = $1::text AND r.key = $2::text
    LEFT JOIN enrich_rows x ON x.id = r.row_id
    LEFT JOIN enrich_company_duplicates d ON d.row_id = $3::bigint`;

// A first claim: one statement, so two rows of a company worked at once give one own row.
const CLAIM = `INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1::text, $2::text, $3::bigint, true)
               ON CONFLICT (client_tag, key) DO NOTHING RETURNING claimed_at`;

// A takeover, by compare-and-set on the holder this row read.
const TAKE_OVER = `UPDATE enrich_company_records SET row_id = $3::bigint, passes = true, claimed_at = now()
                    WHERE client_tag = $1::text AND key = $2::text AND row_id = $4::bigint RETURNING claimed_at`;

// The earlier own row, when its row is still there, is the new own row's duplicate.
const MARK_EARLIER = `
  INSERT INTO enrich_company_duplicates AS d (row_id, client_tag, key, holder_row_id, passes)
  SELECT $1::bigint, $2::text, $3::text, $4::bigint, $5::boolean WHERE EXISTS (SELECT 1 FROM enrich_rows WHERE id = $1::bigint)
  ON CONFLICT (row_id) DO UPDATE
     SET client_tag = EXCLUDED.client_tag, key = EXCLUDED.key, holder_row_id = EXCLUDED.holder_row_id, passes = EXCLUDED.passes,
         marked_at = now()`;

// The keys this row no longer has ($3: the one it keeps, or null) are given up, and its mark is written ($4: the key it
// is a duplicate under, $5 its own row, $6 whether it passes), changed, or removed ($4 null). An unchanged mark is not
// written again.
const SETTLE = `
  WITH rel AS (
    DELETE FROM enrich_company_records
     WHERE row_id = $1::bigint AND ($3::text IS NULL OR NOT (client_tag = $2::text AND key = $3::text))
    RETURNING client_tag, key
  ), unmark AS (
    DELETE FROM enrich_company_duplicates WHERE row_id = $1::bigint AND $4::text IS NULL
    RETURNING 1
  ), mark AS (
    INSERT INTO enrich_company_duplicates AS d (row_id, client_tag, key, holder_row_id, passes)
    SELECT $1::bigint, $2::text, $4::text, $5::bigint, $6::boolean WHERE $4::text IS NOT NULL
    ON CONFLICT (row_id) DO UPDATE
       SET client_tag = EXCLUDED.client_tag, key = EXCLUDED.key, holder_row_id = EXCLUDED.holder_row_id, passes = EXCLUDED.passes,
           marked_at = CASE WHEN d.client_tag = EXCLUDED.client_tag AND d.key = EXCLUDED.key AND d.holder_row_id = EXCLUDED.holder_row_id
                            THEN d.marked_at ELSE now() END
     WHERE (d.client_tag, d.key, d.holder_row_id, d.passes)
           IS DISTINCT FROM (EXCLUDED.client_tag, EXCLUDED.key, EXCLUDED.holder_row_id, EXCLUDED.passes)
    RETURNING 1
  )
  SELECT coalesce((SELECT json_agg(json_build_array(client_tag, key)) FROM rel), '[]'::json) AS released`;

/**
 * Gives up the keys this row no longer has, writes or removes its mark, and
 * queues the duplicates of every key given up.
 *
 * @param {Db} db
 * @param {{ id: string, tag: string, keep: string | null, mark: { key: string, holder: string, passes: boolean } | null }} p
 * @returns {Promise<Settled>}
 */
async function settle(db, { id, tag, keep, mark }) {
  const { rows: [r] } = await db.query(SETTLE, [id, tag, keep, mark?.key ?? null, mark?.holder ?? null, mark?.passes ?? false]);
  /** @type {Array<[string, string]>} */
  const released = Array.isArray(r?.released) ? r.released : [];
  const requeued = released.length ? await requeueKeyDuplicates(db, released, { except: [id] }) : { queued: 0, marked: 0 };
  return { released: released.map((p) => p[1]), requeued };
}

/**
 * Rule 4: the oldest own row (a rule-1 record) of the client with the same
 * name and the same input website, in the row's state when it has one; never
 * a split key, a key split for this row, or a holder deleted or in error.
 *
 * @param {Db} db
 * @param {{ tag: string, id: string, company: unknown, state: unknown, site: string | null, lists: KeyLists | null }} p
 * @returns {Promise<{ key: string, row_id: string } | null>}
 */
async function ownRowByNameAndSite(db, { tag, id, company, state, site, lists }) {
  const range = noPlaceRange(company, state);
  if (!range || !site) return null;
  const { rows } = await db.query(
    `SELECT r.key, r.row_id::text AS row_id, c.value #>> '{}' AS domain
       FROM enrich_company_records r
       JOIN enrich_rows x ON x.id = r.row_id AND x.run_status <> 'error'
       LEFT JOIN enrich_cells c ON c.row_id = r.row_id AND c.column_key = 'domain' AND c.status = 'done'
      WHERE r.client_tag = $1::text AND r.key >= $2::text AND r.key < $3::text AND r.row_id <> $4::bigint
      ORDER BY r.claimed_at, r.row_id
      LIMIT 200`,
    [tag, range.from, range.to, id]
  );
  for (const r of rows) {
    const p = parseCompanyKey(r.key);
    if (!p || p.rule !== "n1" || p.splitRow) continue;
    if (isSplit(lists, tag, r.key, id)) continue;
    if (bareDomain(r.domain) === site) return { key: r.key, row_id: r.row_id };
  }
  return null;
}

/**
 * A placed row that newly holds its company: the no-place row holding
 * ns1|<name>|<its own site> (same state, or none) is queued, so it marks itself
 * this row's duplicate. Returns how many were queued.
 *
 * @param {Db} db
 * @param {{ tag: string, id: string, company: unknown, domain: unknown, state: unknown, lists: KeyLists | null }} p
 */
async function nudgeNoPlaceHolder(db, { tag, id, company, domain, state, lists }) {
  const ns = companyKeyOf({ company, domain }, lists);
  if (!ns || ns.rule !== "ns1") return 0;
  const { rows } = await db.query(
    `SELECT r.row_id::text AS row_id, e.state
       FROM enrich_company_records r LEFT JOIN enrich_companies e ON e.row_id = r.row_id
      WHERE r.client_tag = $1::text AND r.key = $2::text AND r.row_id <> $3::bigint`,
    [tag, ns.key, id]
  );
  const st = stateCode(state);
  const ids = rows.filter((x) => !stateCode(x.state) || stateCode(x.state) === st).map((x) => x.row_id);
  return ids.length ? (await requeueRows(db, ids)).queued : 0;
}

/**
 * The claim of one saved row of a Companies (pipeline) table (see the top of
 * this file). companyKeyOf keys it with the lists (keyLists: the shared sites
 * and a reviewer's splits).
 *
 * @param {Db} db  a pool (each statement commits on its own)
 * @param {{ clientTag: unknown, rowId: unknown, company?: unknown, city?: unknown, state?: unknown, domain?: unknown,
 *           passes?: unknown, lists: KeyLists | null }} p
 *   company, city, state, domain: the row's name input, its chosen office's city and state (use_city, use_state), its
 *   input domain cell; passes: passes_filters
 * @returns {Promise<Claim>}
 */
export async function claimCompanyRecord(db, { clientTag, rowId, company, city, state, domain, passes, lists }) {
  const tag = tagOf(clientTag);
  const id = savedRowId(rowId);
  if (!tag || !id) throw new TypeError("claimCompanyRecord needs the table's client tag and a saved row's id");
  const pass = passes === true;
  const input = { company, city, state, domain, clientTag: tag, rowId: id };
  const k = companyKeyOf(input, lists);
  if (!k) {
    const s = await settle(db, { id, tag, keep: null, mark: null });
    return { kind: "none", why: noKeyReason(input, lists) ?? "no company key.", ...s };
  }
  const site = k.site;
  if (k.rule === "ns1") {
    const own = await ownRowByNameAndSite(db, { tag, id, company, state, site, lists });
    if (own) {
      const s = await settle(db, { id, tag, keep: null, mark: { key: own.key, holder: own.row_id, passes: pass } });
      return { kind: "duplicate", key: own.key, rule: "ns1", site, holder: own.row_id, matched: "name_and_site", ...s };
    }
  }
  const nudge = () => (k.rule === "n1" ? nudgeNoPlaceHolder(db, { tag, id, company, domain, state, lists }) : Promise.resolve(0));
  for (let tries = 0; tries < 4; tries++) {
    const { rows: [r] } = await db.query(READ, [tag, k.key, id]);
    /** Whether settling would change anything: another key held, or a mark to write, change or remove. */
    const unsettled = (/** @type {{ key: string, holder: string, passes: boolean } | null} */ mark) =>
      r.holds_other ||
      (mark
        ? !(r.mark_tag === tag && r.mark_key === mark.key && r.mark_holder === mark.holder && r.mark_passes === mark.passes)
        : r.mark_key != null);
    const own = async (/** @type {"first" | "held" | "freed" | "took_over"} */ how, /** @type {any} */ from = null) => {
      const s = unsettled(null) ? await settle(db, { id, tag, keep: k.key, mark: null }) : NO_CHANGE;
      const nudged = how === "held" ? 0 : await nudge();
      return /** @type {Claim} */ ({ kind: "own", key: k.key, rule: k.rule, site, how, from, nudged, ...s });
    };
    const free = async (/** @type {boolean} */ gaveUp) => {
      const s = gaveUp || unsettled(null) ? await settle(db, { id, tag, keep: null, mark: null }) : NO_CHANGE;
      return /** @type {Claim} */ ({ kind: "free", key: k.key, rule: k.rule, site, gaveUp, ...s });
    };

    if (!r.holder) {
      if (!pass) return free(false);
      const ins = await db.query(CLAIM, [tag, k.key, id]);
      if (!ins.rowCount) continue; // another row claimed it this moment: read again
      const before = r.mark_tag === tag && r.mark_key === k.key && r.mark_holder && r.mark_holder !== id ? r.mark_holder : null;
      return own(before ? "freed" : "first", before ? { row: before } : null);
    }
    if (r.holder === id) return pass ? own("held") : free(true);
    const why = r.holder_gone ? "gone" : r.holder_status === "error" ? "error" : r.holder_passes === false ? "fails" : null;
    if (why && pass) {
      const t = await db.query(TAKE_OVER, [tag, k.key, id, r.holder]);
      if (!t.rowCount) continue; // another row took it over first: read again
      if (!r.holder_gone) await db.query(MARK_EARLIER, [r.holder, tag, k.key, id, r.holder_passes === true]);
      const result = await own("took_over", { row: r.holder, why });
      // The earlier own row and the key's other duplicates are queued, so each names this row: done or waiting ones only.
      // A row parked in error (the earlier own row, taken over for it, included) stays parked until a person retries it,
      // so a company whose paid steps fail on every row never moves back and forth between its rows (the review of 12-17).
      const more = await requeueKeyDuplicates(db, [[tag, k.key]], { except: [id], errorToo: false });
      return { ...result, requeued: { queued: result.requeued.queued + more.queued, marked: result.requeued.marked + more.marked } };
    }
    // A deleted own row is no own row: a row that doesn't pass is then no one's duplicate.
    if (why === "gone") return free(false);
    const mark = { key: k.key, holder: r.holder, passes: pass };
    const s = unsettled(mark) ? await settle(db, { id, tag, keep: null, mark }) : NO_CHANGE;
    return { kind: "duplicate", key: k.key, rule: k.rule, site, holder: r.holder, matched: "key", ...s };
  }
  throw new Error("the company's record kept changing while it was read");
}

// ── The cell ────────────────────────────────────────────────────────────────

/** "the same name, city and state", by the form of the key. */
const SAME = Object.freeze({
  n1: "the same name, city and state",
  s1: "the same website, city and state (and no name)",
  ns1: "the same name and the same website",
});
const NO_PAID_STEP = " This row makes no paid step; nothing on it is deleted.";

/**
 * The cell the step gives for a claim: a duplicate is done with
 * { row_id, key, rule } (and, from a mark the backfill wrote under the same own
 * row, its `was` and `marked`), shown "Duplicate of row N"; every other row is
 * empty, its note saying why.
 *
 * @param {Claim} c
 * @param {{ company?: unknown, city?: unknown, state?: unknown }} inputs
 * @param {{ status?: string, value?: any } | null} [prev]  the cell as it was saved
 */
export function claimCell(c, inputs, prev = null) {
  if (c.kind === "none") return { status: "empty", note: `Not checked for duplicates: ${c.why}` };
  if (c.kind === "free") {
    return {
      status: "empty",
      note: `Not a duplicate: no row of this client that passes the client's rules has ${SAME[c.rule]} yet. This row doesn't pass them, so it is not the company's own row either.`,
    };
  }
  if (c.kind === "own") {
    const from = c.from?.row;
    const note =
      c.how === "first"
        ? `This row is the company's own row: no earlier row of this client has ${SAME[c.rule]}.`
        : c.how === "freed"
          ? `This row is now the company's own row: row ${from}, its own row before, gave it up (it stopped passing the client's rules, or its name or place changed).`
          : c.how === "took_over"
            ? `This row is now the company's own row: row ${from} ${c.from?.why === "gone" ? "was deleted" : c.from?.why === "error" ? "stopped with an error" : "does not pass the client's rules"}.`
            : `This row is the company's own row: later rows of this client with ${SAME[c.rule]} are marked as its duplicates.`;
    return { status: "empty", note };
  }
  const city = text(inputs.city);
  const state = text(inputs.state);
  const place = [city, state].filter(Boolean).join(", ");
  const note =
    c.rule === "s1"
      ? `Same company as row ${c.holder}: no name, and the same website, city and state (${c.site}, ${place}).${NO_PAID_STEP}`
      : c.rule === "ns1"
        ? `Same company as row ${c.holder}: the same name and the same website (${c.site}). This row has no ${!city && !state ? "city or state" : !city ? "city" : "state"}.${NO_PAID_STEP}`
        : `Same company as row ${c.holder}: the same name, city and state (${[text(inputs.company).slice(0, 120), place].filter(Boolean).join(", ")}), whatever the street.${NO_PAID_STEP}`;
  /** @type {Record<string, unknown>} */
  const value = { row_id: Number(c.holder), key: c.key, rule: c.rule };
  // The backfill's mark (stage 7) keeps the outcome it replaced (`was`), for its --undo: carried while the own row is the same.
  const old = prev?.status === "done" && prev.value && typeof prev.value === "object" ? prev.value : null;
  if (old && String(old.row_id) === c.holder && old.key === c.key) {
    for (const k of ["was", "marked"]) if (old[k] !== undefined) value[k] = old[k];
  }
  return { status: "done", value, display: `Duplicate of row ${c.holder}`, note };
}

/**
 * The "Duplicate of" step (action company_record, free, never cached). Its
 * inputs: company, city (use_city), state (use_state), domain (the input
 * domain) and passes (passes_filters).
 *
 * @param {{ inputs: Record<string, any>, row?: { id?: unknown } | null, table?: { client_tag?: string } | null, db: Db,
 *           prev?: { status?: string, value?: any } | null }} p
 */
async function companyRecord({ inputs, row, table, db, prev = null }) {
  if (!savedRowId(row?.id)) return { status: "empty", note: "Not checked for duplicates: this row is not saved (a run in memory)." };
  let claim;
  try {
    const lists = await keyLists(db);
    claim = await claimCompanyRecord(db, {
      clientTag: table?.client_tag, rowId: row?.id, company: inputs.company, city: inputs.city, state: inputs.state,
      domain: inputs.domain, passes: inputs.passes, lists,
    });
  } catch (e) {
    return { status: "error", note: `The duplicate check could not be done: ${msg(e)}`, retryable: true, run: { error: msg(e) } };
  }
  return claimCell(claim, inputs, prev);
}

export const COMPANY_RECORD_ACTIONS = Object.freeze({ company_record: Object.freeze({ run: companyRecord, cache: false }) });

// ── The engine's gate ───────────────────────────────────────────────────────

/**
 * What the engine does with a paid step (an action that is not free) on a row
 * of a table with the "Duplicate of" column, from that column's cell as this
 * pass put it: null, the step goes on (the company's own row, no key, the
 * switch off); { duplicateOf, note }, it is not run; { unfinished }, the check
 * errored, waits or has not run this pass, so the step is not run and the row
 * is tried again (it fails closed).
 *
 * @param {{ status?: string, value?: any } | undefined} cell
 * @returns {null | { duplicateOf: string, note: string } | { unfinished: string }}
 */
export function duplicateGate(cell) {
  if (!cell) return { unfinished: DUPLICATE_CHECK_UNFINISHED };
  if (cell.status === "done") {
    const id = savedRowId(cell.value?.row_id);
    return id ? { duplicateOf: id, note: duplicateGateNote(id) } : { unfinished: DUPLICATE_CHECK_UNFINISHED };
  }
  if (cell.status === "empty" || cell.status === "skipped") return null;
  return { unfinished: DUPLICATE_CHECK_UNFINISHED };
}

// ── The sweep ───────────────────────────────────────────────────────────────

// The marks of the clients on the switch that need their row worked again, in a table that has the column: one marked
// recheck_at that is not running, or a done or waiting one whose own row changed.
const SWEEP = `
  SELECT d.row_id::text AS row_id, x.run_status, d.recheck_at IS NOT NULL AS recheck,
         CASE WHEN r.row_id IS DISTINCT FROM d.holder_row_id THEN 'holder_changed'
              WHEN d.passes AND h.id IS NULL THEN 'holder_gone'
              WHEN d.passes AND h.run_status = 'error' THEN 'holder_error'
              WHEN d.passes AND NOT r.passes THEN 'holder_fails' END AS why
    FROM enrich_company_duplicates d
    JOIN enrich_rows x ON x.id = d.row_id
    LEFT JOIN enrich_company_records r ON r.client_tag = d.client_tag AND r.key = d.key
    LEFT JOIN enrich_rows h ON h.id = d.holder_row_id
   WHERE d.client_tag = ANY($1::text[])
     AND ((d.recheck_at IS NOT NULL AND x.run_status <> 'running')
          OR (x.run_status IN ('done', 'waiting')
              AND (r.row_id IS DISTINCT FROM d.holder_row_id
                   OR (d.passes AND (h.id IS NULL OR h.run_status = 'error' OR NOT r.passes)))))
     AND EXISTS (SELECT 1 FROM enrich_columns c WHERE c.table_id = x.table_id AND c.key = $2::text)
   ORDER BY d.row_id
   LIMIT $3`;

// The rows of a key a reviewer split that still hold it or are marked under it, and (C7) the key's own row when one of
// its general email searches holds an answer taken from a row taken out of the key ($3: the two searches' columns; its
// next pass drops it). Only the own row: a duplicate never reaches the searches (the gate keeps its saved answers).
const SPLIT_ROWS = `
  SELECT DISTINCT x.id::text AS row_id
    FROM enrich_company_splits s
    CROSS JOIN LATERAL (
      SELECT r.row_id FROM enrich_company_records r
       WHERE r.client_tag = s.client_tag AND r.key = s.key AND (s.row_id = 0 OR r.row_id = s.row_id)
      UNION ALL
      SELECT d.row_id FROM enrich_company_duplicates d
       WHERE d.client_tag = s.client_tag AND d.key = s.key AND (s.row_id = 0 OR d.row_id = s.row_id)
      UNION ALL
      SELECT r.row_id FROM enrich_company_records r
        JOIN enrich_cells v ON v.row_id = r.row_id AND v.column_key = ANY($3::text[])
       WHERE s.row_id <> 0 AND r.client_tag = s.client_tag AND r.key = s.key AND r.row_id <> s.row_id
         AND v.value -> 'reused_search' ->> 'row' = s.row_id::text
    ) a
    JOIN enrich_rows x ON x.id = a.row_id AND x.run_status IN ('done', 'waiting')
   WHERE s.client_tag = ANY($1::text[])
     AND EXISTS (SELECT 1 FROM enrich_columns c WHERE c.table_id = x.table_id AND c.key = $2::text)`;

/** The two general email searches' columns (C7), whose answers a split can make another company's. */
const SEARCH_COLUMNS = [FIRST_SEARCH, SECOND_SEARCH];

/**
 * The worker's sweep of the marks (every DUPLICATES_SWEEP_MS), for the
 * clients on the duplicate check, so no company is left without a worked or
 * listed row (fix a). It queues:
 *   - a duplicate marked recheck_at (its own row changed while it ran), once
 *     it is not running (an error row too, once); the mark is cleared;
 *   - a done or waiting duplicate whose own row no longer holds its key;
 *   - a done or waiting duplicate that passes, whose own row was deleted or is
 *     parked in error (or, on an older record, doesn't pass): it takes over;
 *   - the done or waiting rows of a key a reviewer split (fix d), and the
 *     key's own row whose email search took an answer from a row taken out
 *     of it (C7: its next pass drops that answer);
 * and drops the marks of rows that are gone, for every client. Neither the
 * sweep nor a takeover queues a row parked in error because of its own row's
 * state (the sweep queues one only for a recheck_at mark, once), so a company
 * whose paid steps keep failing never moves back and forth between its rows:
 * nothing loops.
 *
 * @param {Db} db
 * @param {{ settings: { company_pipeline?: { duplicates?: { enabled?: boolean, tags?: string[] } } } | null, limit?: number }} opts
 * @returns {Promise<{ queued: number, cleared: number, gone: number, split: number, why: Record<string, number> }>}
 */
export async function sweepCompanyDuplicates(db, { settings, limit = 5000 }) {
  const dup = settings?.company_pipeline?.duplicates;
  const tags = dup?.enabled === true && Array.isArray(dup.tags) ? [...new Set(dup.tags.map(tagOf).filter(Boolean))] : [];
  const g = await db.query(`DELETE FROM enrich_company_duplicates d WHERE NOT EXISTS (SELECT 1 FROM enrich_rows x WHERE x.id = d.row_id)`);
  const out = { queued: 0, cleared: 0, gone: g.rowCount ?? 0, split: 0, why: /** @type {Record<string, number>} */ ({}) };
  if (!tags.length) return out;
  const { rows } = await db.query(SWEEP, [tags, DUPLICATE_COLUMN, Math.max(1, limit)]);
  /** @type {Set<string>} */
  const queue = new Set();
  /** @type {string[]} */
  const clear = [];
  for (const r of rows) {
    if (r.recheck && r.run_status !== "running") {
      // One look each: a queued or held row runs the step when it is worked; done, waiting and error rows are queued.
      clear.push(r.row_id);
      if (["done", "waiting", "error"].includes(r.run_status)) {
        queue.add(r.row_id);
        out.why.recheck = (out.why.recheck ?? 0) + 1;
      }
      continue;
    }
    if (r.why && (r.run_status === "done" || r.run_status === "waiting")) {
      queue.add(r.row_id);
      out.why[r.why] = (out.why[r.why] ?? 0) + 1;
    }
  }
  const { rows: split } = await db.query(SPLIT_ROWS, [tags, DUPLICATE_COLUMN, SEARCH_COLUMNS]);
  for (const r of split) {
    if (!queue.has(r.row_id)) out.split++;
    queue.add(r.row_id);
  }
  if (clear.length) {
    const c = await db.query(`UPDATE enrich_company_duplicates SET recheck_at = NULL WHERE row_id = ANY($1::bigint[]) AND recheck_at IS NOT NULL`, [clear]);
    out.cleared = c.rowCount ?? 0;
  }
  if (queue.size) {
    const { rows: [q] } = await db.query(
      `WITH q AS (UPDATE enrich_rows SET ${REQUEUE} WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting', 'error') RETURNING 1)
       SELECT count(*)::int AS n FROM q`,
      [[...queue]]
    );
    out.queued = q.n;
  }
  return out;
}

// ── A reviewer's "not the same company" (fix d) ─────────────────────────────

/**
 * The key a split names: a company key of these forms, never a split one.
 *
 * @param {unknown} key
 */
function splitKeyOf(key) {
  const p = parseCompanyKey(key);
  if (!p || p.rule === "r1" || p.splitRow) throw new TypeError(`"${String(key).slice(0, 80)}" is not a company key a reviewer can split`);
  return /** @type {string} */ (key);
}

// A row taken out of a key (C7): its answers leave the company's general email record (enrich_search_ledger), so no row of
// the company takes them and the company's own searches are recorded again (the merge never lets a later nothing-found
// answer replace a fresh found one). The record's date becomes the newest search left; a record left with no answer is
// dropped. One statement, the record locked while it is read. $1 the client, $2 the key, $3 the row, $4 the kind.
const SPLIT_ANSWERS_OUT = `
  WITH e AS (
    SELECT l.kind, l.client_tag, l.key,
           (SELECT coalesce(jsonb_object_agg(x.k, x.v), '{}'::jsonb) FROM jsonb_each(l.answers) AS x(k, v)
             WHERE (x.v ->> 'row_id') IS DISTINCT FROM $3::text) AS kept
      FROM enrich_search_ledger l
     WHERE l.kind = $4::text AND l.client_tag = $1::text AND l.key = $2::text
       AND EXISTS (SELECT 1 FROM jsonb_each(l.answers) AS x(k, v) WHERE (x.v ->> 'row_id') = $3::text)
     FOR UPDATE
  ), dropped AS (
    DELETE FROM enrich_search_ledger l USING e
     WHERE l.kind = e.kind AND l.client_tag = e.client_tag AND l.key = e.key AND e.kept = '{}'::jsonb
    RETURNING 1
  ), kept AS (
    UPDATE enrich_search_ledger l
       SET answers = e.kept,
           searched_at = coalesce((SELECT max(greatest((x.v ->> 'at')::timestamptz, (x.v ->> 'nothing_since')::timestamptz))
                                     FROM jsonb_each(e.kept) AS x(k, v)), l.searched_at)
      FROM e
     WHERE l.kind = e.kind AND l.client_tag = e.client_tag AND l.key = e.key AND e.kept <> '{}'::jsonb
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM dropped)::int + (SELECT count(*) FROM kept)::int AS changed`;

// The key's own row whose general email search holds an answer taken from a row (C7's reused_search marker: a taken
// answer, or a first search that stepped aside for one). $1 the client, $2 the key, $3 the row, $4 the searches' columns.
const TOOK_FROM = `
  SELECT DISTINCT r.row_id::text AS row_id
    FROM enrich_company_records r
    JOIN enrich_cells v ON v.row_id = r.row_id AND v.column_key = ANY($4::text[])
   WHERE r.client_tag = $1::text AND r.key = $2::text AND r.row_id <> $3::bigint
     AND v.value -> 'reused_search' ->> 'row' = $3::text`;

/**
 * A reviewer's "not the same company" (enrich_company_splits): the whole key
 * (rowId 0, every row its own company) or one row taken out of it. Written once
 * (a second call changes nothing). The rows it concerns are queued so each
 * keys itself again (the key's own row and its duplicates for a whole key; the
 * row alone otherwise), and this process's lists are read again; other
 * workers see the split within 30 s (keyLists), and the sweep queues any row
 * still under the key after that. A row taken out also leaves the company's
 * general email record (C7; answers: the records changed, 0 or 1), and the
 * key's own row is queued when its email search took one of that row's
 * answers, so it drops it (search-ledger.mjs). A whole key split needs
 * neither: every row then keys apart, and no row keeps an answer taken under
 * the key it had.
 *
 * @param {Db} db
 * @param {{ clientTag: unknown, key: unknown, rowId?: unknown, note?: string | null }} p
 * @returns {Promise<{ added: boolean, queued: number, marked: number, answers: number }>}
 */
export async function addCompanySplit(db, { clientTag, key, rowId = 0, note = null }) {
  const tag = tagOf(clientTag);
  const k = splitKeyOf(key);
  const row = rowId === 0 || rowId === "0" ? "0" : savedRowId(rowId);
  if (!tag || row === null) throw new TypeError("addCompanySplit needs a client tag and a row id (0 for the whole key)");
  const ins = await db.query(
    `INSERT INTO enrich_company_splits (client_tag, key, row_id, note) VALUES ($1::text, $2::text, $3::bigint, $4::text)
     ON CONFLICT (client_tag, key, row_id) DO NOTHING RETURNING 1`,
    [tag, k, row, note == null ? null : String(note).slice(0, 500)]
  );
  resetKeyListsCache();
  let answers = 0;
  /** @type {string[]} */
  let took = [];
  if (row !== "0") {
    answers = (await db.query(SPLIT_ANSWERS_OUT, [tag, k, row, GENERAL_SEARCH_KIND])).rows[0]?.changed ?? 0;
    took = (await db.query(TOOK_FROM, [tag, k, row, SEARCH_COLUMNS])).rows.map((r) => r.row_id);
  }
  const { rows } = await db.query(
    `SELECT r.row_id::text AS row_id FROM enrich_company_records r
      WHERE r.client_tag = $1::text AND r.key = $2::text AND ($3::bigint = 0 OR r.row_id = $3::bigint)
     UNION
     SELECT d.row_id::text FROM enrich_company_duplicates d
      WHERE d.client_tag = $1::text AND d.key = $2::text AND ($3::bigint = 0 OR d.row_id = $3::bigint)`,
    [tag, k, row]
  );
  const q = await requeueRows(db, [...rows.map((r) => r.row_id), ...took]);
  return { added: (ins.rowCount ?? 0) > 0, ...q, answers };
}

/**
 * Takes a reviewer's split back: the rows keyed by it (<key>|r<row id>) are
 * queued, so they key as one company again.
 *
 * @param {Db} db
 * @param {{ clientTag: unknown, key: unknown, rowId?: unknown }} p
 * @returns {Promise<{ removed: boolean, queued: number, marked: number }>}
 */
export async function removeCompanySplit(db, { clientTag, key, rowId = 0 }) {
  const tag = tagOf(clientTag);
  const k = splitKeyOf(key);
  const row = rowId === 0 || rowId === "0" ? "0" : savedRowId(rowId);
  if (!tag || row === null) throw new TypeError("removeCompanySplit needs a client tag and a row id (0 for the whole key)");
  const del = await db.query(`DELETE FROM enrich_company_splits WHERE client_tag = $1::text AND key = $2::text AND row_id = $3::bigint`, [tag, k, row]);
  resetKeyListsCache();
  // The split keys sort right after "<key>|r" in the C collation ("s" follows "r").
  const { rows } = await db.query(
    `SELECT r.row_id::text AS row_id FROM enrich_company_records r
      WHERE r.client_tag = $1::text AND r.key >= $2::text AND r.key < $3::text AND ($4::bigint = 0 OR r.row_id = $4::bigint)`,
    [tag, `${k}|r`, `${k}|s`, row]
  );
  const q = await requeueRows(db, rows.map((r) => r.row_id));
  return { removed: (del.rowCount ?? 0) > 0, ...q };
}
