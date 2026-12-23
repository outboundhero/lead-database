// C6 (migration 164): the "Duplicate of" step. Inside each client's Companies
// (pipeline) table a row's base is its key (company-key.mjs: the cleaned name,
// city and state, with the no-name and no-place fallbacks), and under the
// street rule (option B, the owner's decision of 2026-12-18) a company is one
// street of a base: rows at two or more different streets stay different
// companies. The first row of a company worked that passes the client's rules
// is the company's own row: it holds the company's record
// (enrich_company_records). A later row of the company is its duplicate: the
// cell reads "Duplicate of row N", the row is marked in
// enrich_company_duplicates, and the engine stops every paid step on it
// (engine.mjs, duplicateGate below). Nothing is deleted.
//
// Only a row that passes the client's rules holds a record (the review's
// "trim the records"): a row that doesn't pass never pays, so it only looks
// the company up. It is marked a duplicate when a passing row holds the
// company; otherwise it is neither. So a record's holder passed the client's
// rules at its last pass, and a holder that stops passing gives the company up.
//
// The street rule (company-street.mjs has the rule, its street key, the
// website and the decision table; this file reads and writes): a row's street
// is its chosen office's street (the column's street input,
// {{office}}?.office?.street), folded by streetKey; "" is no street (every
// Clay row, a place with only "City, ST", a PO box). A row's website is its
// input domain (the column's domain input), cleaned as companyKeyOf cleans a
// site (siteKeyOf): never C#24's later website, and "" for none or a shared
// site (a social, directory, builder or link page, a free-mail or excluded
// domain, a domain more than 3 names use; with the lists not loaded, no
// website joins anything). For an unsplit n1 or s1 key K (the base):
//   - a street is live while a row of K at that street passes; two live
//     streets are one company when a passing row at one and a passing row at
//     the other have the same website (the website refinement, the owner's
//     decision of 2026-12-18/19: "same name + town + website = one company,
//     whatever the street"); a company is a connected component of the live
//     streets, every row of K at its streets in it, passing or not, and its
//     own row holds the record of each of its streets (K|a<street key>); an
//     s1 base is never split (every row has the key's site);
//   - a row with no street belongs to K's only company; with none, or two or
//     more, the rows with no street are a company of their own on the bare
//     key K ("the company with no street");
//   - while K has exactly one company, K is held by that company's own row
//     too (its alias); a row with no street that is a street company's own
//     row (an adopter) holds that company's street records and K;
//   - a street row is marked under its own street's record, a row with no
//     street under K; a row that fails at a street that is not live is free.
// The read (BASES_READ_SQL, BASES_MARKS_SQL) gives the base's records with their
// holders' office cells and input domains, and the passing marks of its rows
// under its street keys by key and website, a record there or not: a mark
// under a key whose record was given up or dropped (its rows are queued to
// claim again) keeps that street live, with its website, unless its row is
// parked in error. A row unsure of a holder's street (it is being worked and
// holds K and a street record, or two or more street records, and the
// decision hangs on it) is that holder's duplicate for now: a street row
// marked under its own street's record, which it first adds for that holder
// when it is missing (a reservation: the next row at that street is unsure
// too, never a new own row, until the holder's pass is over). "a" sorts
// before "r" in COLLATE "C", so [K|a, K|b) holds a base's street records and
// never a split key (K|r<row id>).
//
// The claim of an unsplit n1 or s1 key (claimCompanyRecord, the street path)
// is one transaction on a client of its own (the worker's pool), under the
// base locks: every base the row touches (its own, and the bases of the
// records it holds and of its mark), pg_advisory_xact_lock(164,
// hashtext(tag|base)) in ascending order, one statement each (the two-int key
// space never meets the codebase's one-key locks). lock_timeout 5 s: a lock
// waited on longer, or a deadlock, makes the cell an error that is retried,
// and the gate then keeps every paid step from running. Under the locks it
// reads the row again (the bases changed: start again), reads the base's
// records with their holders' rows, office cells and input domains (BASES_READ_SQL)
// and its rows' passing marks under its street keys (BASES_MARKS_SQL: never a
// rule-4 row's mark, BASE_ROW_MARK), and decideBase decides. Its writes
// (claims, compare-and-sets, drops, the earlier rows' marks) must each change a
// row, else the base changed under it: it reads again, at most 4 times. A
// record taken from a deleted holder by compare-and-set takes that row's
// recorded general email answers with it (C7, below). Then SETTLE (the
// records it keeps, its mark), the queues (the
// duplicates of records given up, done, waiting or error rows; the rows
// decideBase names, done or waiting only; recheck_at on a running one), the
// nudge of a no-place holder (a row that newly owns, below), and the look at
// each locked base after the writes (baseCheck: K moved to the one company's
// own row, or every other holder queued when its own pass would change
// anything). The rows marked under a holder's records are queued with it only
// when this claim changed the base (a write, a record given up, its mark
// written, changed or removed): a claim that changed nothing gives the holders
// nothing new to see, and queueing them anyway had a company's duplicates
// queue each other for the whole of its own row's pass. A holder's office cell
// is read only when the holder is not being worked; while a holder is worked
// and its street can't be told, a row whose decision hangs on it is its
// duplicate for now and looks again (recheck_at).
//
// The other forms keep the single-key claim, one or two small statements a
// pass (no key: nothing; a split key K|r<row id>, and an ns1 key once rule 4
// found nothing):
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
//             itself (fix a); one parked in error stays parked (below); a
//             deleted one's recorded general email answers come with the
//             record, in the same statement (C7, below)
//   settle    one statement, only when something changed: the keys this row no
//             longer has are given up (an office or name change, a row that
//             stopped passing, a key it lost), and its mark is written, changed
//             or removed
// A row with no city or state (rule 4) first looks for the oldest own row with
// the same name and the same website (a range scan of the records' primary key,
// in the row's state when it has one; ties by claim time, then row id) and is
// its duplicate: marked under the bare base key when that row holds it too,
// else under the record it found (a street's); only with none does it claim
// its ns1 key. It never takes a placed row's key, and it is no row of that
// base: its mark never makes a street live (the base's reads leave out the
// mark of a row whose office cell is done with no city or no state; the
// worker writes a pass's cells before the claim, and gives a rule-4 row's
// mark up before it writes that row's office cell again, so the cell read is
// always the one the mark was made with: BASE_ROW_MARK). A placed row
// that newly holds its company queues the no-place row holding
// ns1|<name>|<site>, so that row marks itself: inside the street rule's
// transaction, so a failed queue fails the claim, which is tried again whole
// (after its commit, the retry would find the company held and queue nobody).
//
// Takeovers and re-queues (should-fix a): the company must never be left with
// no worked or listed row, whatever order the worker takes rows in. When a key
// is given up, its duplicates are queued at once (done, waiting or error rows;
// a running one gets recheck_at). The worker's sweep (sweepCompanyDuplicates,
// every 5 minutes) queues the rest: a duplicate marked recheck_at once it is
// not running, a duplicate whose own row no longer holds its key, and a
// passing duplicate whose own row was deleted or is parked in error (it takes
// over). It also queues the rows of a key a reviewer split, and drops the
// marks of deleted rows. For the street rule it looks at the bases where a
// holder (done or waiting) holds two or more of the base's records (a company
// of two or more streets, an adopter, an alias) or the bare K beside a street
// record another row holds: a base can change with no claim running (a
// deletion, a street's last passing row gone, the row whose website joined two
// streets gone, a website becoming shared), so every holder is queued when its
// own pass would change anything (sweepBase). That look walks the records in
// (client, key) order on the records' primary key, each sweep after the record
// the last one stopped at, at most `window` of them, and reads the bases of at
// most `limit` that match; it stops at whichever comes first, and the next look
// starts after the last record it walked (a match or not), back to the first
// once a look comes to the end: every record, so every base, is looked at in
// turn, however many match or how few (a fixed first `limit` read again each
// sweep would never reach the rest). Each record is tested on its own by index
// probes, so a look costs at most `window` records' probes and `limit` bases'
// reads, never a client's records compared with each other. Each statement of
// the sweep runs in a transaction of its own with SET LOCAL statement_timeout
// under the pool's query timeout, but the base look's statements share one,
// and so do the writes (the requeue, then the rechecks' clear: both or
// neither), and where the next look starts moves only once the writes are in.
// A failed look is counted and the sweep's
// other repairs go on. Two single-street companies a website joins only once
// it stops being shared (enrich_shared_sites' daily refresh) merge when one of
// their rows is worked again. Held rows are never queued. A takeover queues the
// key's done or waiting rows only: a row parked in error, the earlier own row
// it took the company from included, stays parked (marked the new own row's
// duplicate) until a person retries it. So a company whose paid steps fail on
// every row never moves back and forth between its rows: each takeover hands
// the company to a row that has not failed yet (the review of 12-17).
//
// A reviewer's "not the same company" (fix d, enrich_company_splits): the
// claim reads the splits through companyKeyOf (keyLists), so a split row keys
// as <key>|r<row id> and holds a company of its own, whatever its street; the
// no-place lookup skips split keys and keys split for its row. A split names
// a base (never a street record); the rows it concerns are those holding or
// marked under the base or its street records. addCompanySplit and
// removeCompanySplit write a verdict and queue the rows it concerns. A row
// taken out of a key also leaves the company's general email record (C7,
// enrich_search_ledger: its answers are another company's), and the key's own
// row that took one of them is queued, so it drops it (search-ledger.mjs);
// the sweep queues such an own row too, for a split written some other way.
//
// The company_record action (COMPANY_ACTIONS) runs the claim on every pass
// (free, never cached). In-memory rows (id 0) are never checked. A database
// error makes the cell an error that is retried, and the gate then keeps every
// paid step from running (it fails closed). So does a column compiled before
// the street rule (no street input): never the rule of 12-16, whose rows at
// different streets were one company (the recompile adds the input).
//
// C7 (search-ledger.mjs) keys its records as before (one record per name,
// city and state), so a record can hold the answers of different companies of
// one base: another row's answer is taken only between rows with the same own
// row here (the row holding a record, or the row its mark names). The record
// keeps one answer per search, so in a base with two or more live streets the
// companies' answers take each other's place, and a company whose answer was
// replaced searches again (and pays) inside the days. A deleted row has no own
// row: when a claim takes its record by compare-and-set (a takeover, a
// hand-over, K moved), its recorded answers are given to the new holder in the
// same transaction (row_id the new holder, searched_by the deleted row), so the
// company's next own row takes them rather than searching again (as 12-17 did).
// They go with the record of the company it searched for: a street record it
// held when it held one, else K (the re-review's NF2: an adopter's K goes to the
// company with no street once the base has two or more companies). A deleted
// row whose street records are dropped rather than taken keeps them, and its
// company's next own row searches again (NF3).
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
import { baseCheck, baseSnapshot, decideBase, goneAnswerMoves, homeKeyOf, parseRecordKey, siteKeyOf, streetKey, streetNote, sweepBase } from "./company-street.mjs";
import { bareDomain } from "./domain.mjs";
import { inTx } from "../share/db.mjs";
// C7's names, from its words module: search-ledger.mjs imports this module, so it can't be imported here.
import { FIRST_SEARCH, GENERAL_SEARCH_KIND, SECOND_SEARCH } from "./search-ledger-words.mjs";

/** The column's key in the Companies (pipeline) template, and its switch (settings.mjs flagOn). */
export const DUPLICATE_COLUMN = "duplicate_of";
export const DUPLICATE_FLAG = "company_duplicates";
/** What the worker's heartbeat lists once it runs the step: the recompile and the backfill wait for it. */
export const COMPANY_RECORDS_CAPABILITY = "company_records";
/**
 * What the worker's heartbeat lists once it runs the street rule (option B): the recompile (which adds the street
 * input) and the backfill (which plans by street) wait for it. A worker without it runs the rule of 12-16.
 */
export const COMPANY_STREET_CAPABILITY = "company_records_street";
/**
 * What the worker's heartbeat lists once it runs the street rule's website refinement (streets joined by a website of
 * their own): the backfill waits for it. A worker with the street rule but not the website would take a company of two
 * or more streets apart again (each street's row taking its record from the company's own row) and pay.
 */
export const COMPANY_SITE_CAPABILITY = "company_records_site";
/** The "Duplicate of" cell of a column compiled before the street rule (no street input): an error, retried. */
export const STREET_INPUT_MISSING =
  "The duplicate check needs the street input: run scripts/recompile-pipeline-tables.mjs --apply --kinds=companies";
/**
 * The street rule's base locks: pg_advisory_xact_lock(BASE_LOCK_SPACE, hashtext(client tag || '|' || base)). A
 * two-int key never meets the codebase's one-key hashtext locks.
 */
export const BASE_LOCK_SPACE = 164;
/** The notes the engine's gate gives a paid step. */
export const DUPLICATE_CHECK_UNFINISHED = "Not run: the duplicate check has not finished for this row (tried again)";
export const duplicateGateNote = (/** @type {string | number} */ rowId) => `Not run: this row is a duplicate of row ${rowId}`;
/** How often the worker's sweep looks at the marks (sweepCompanyDuplicates). */
export const DUPLICATES_SWEEP_MS = 5 * 60_000;
/**
 * Each transaction of the sweep (one a statement, but the base look's and the writes') runs with SET LOCAL
 * statement_timeout at this: under the housekeeping pool's 70 s query_timeout (enrich-worker.mjs), which only the client
 * keeps, so the server stops a statement the worker gives up on rather than running it on to the pooler's own limit
 * (2026-12-21/22: the street rule's base look ran each try for 120 s on three backends after the worker had given up at
 * 70 s). Never a session SET: the pool is the transaction pooler's.
 */
export const DUPLICATES_SWEEP_STATEMENT_TIMEOUT = "60s";
/**
 * How many records one look of the sweep at the street rule's bases walks at most (sweepCompanyDuplicates' `window`),
 * beside the `limit` of matching records whose bases it reads: a look's cost has a cap however few records match.
 */
export const BASES_WINDOW = 50_000;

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
 *   released: the keys this row gave up; requeued: their duplicates queued, or marked to be once not running (with
 *   the street rule, every row its claim queued)
 * @typedef {import("./company-street.mjs").Decision} Decision
 * @typedef {({ kind: "none", why: string }
 *   | { kind: "free", key: string, rule: Rule, site: string | null, gaveUp: boolean, decision?: Decision }
 *   | { kind: "own", key: string, rule: Rule, site: string | null, how: "first" | "held" | "freed" | "took_over" | "took_from_wrong",
 *       from: { row: string, why?: "gone" | "error" | "fails" | "elsewhere" } | null, nudged: number, decision?: Decision }
 *   | { kind: "duplicate", key: string, rule: Rule, site: string | null, holder: string, matched: "key" | "name_and_site",
 *       decision?: Decision }) & Settled} Claim
 *   none: no company key (never matched); free: a row that doesn't pass and no passing row holds its company (gaveUp:
 *   it held the company until this pass); own: the company's own row (how: first claim, still held, claimed after the
 *   earlier own row gave it up, taken over from a deleted, errored or failing one, or taken from a row of another
 *   company that held it); duplicate: of the holder (matched: by its key, or a row with no city or state by name and
 *   website). key: the record's key (K|a<street key> or K for the street rule; the mark's for a duplicate). decision:
 *   the street rule's (an unsplit n1 or s1 key), whose words the cell gives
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

/**
 * The statement giving a deleted row's recorded general email answers (C7, enrich_search_ledger: one record per company
 * key) to the row that took its company record over: each answer naming the deleted row names the new holder
 * (row_id), and keeps the row that searched (searched_by, kept through later moves). Under the street rule C7 takes
 * another row's answer only within one own row, and a deleted row has none: without this the company's next own row
 * would search again inside the days (12-17 took the answer). The compare-and-set from that row proves it was the
 * company's own row. Text parameters named by the caller: the client, the key, the deleted row, the new holder, the
 * record's kind.
 *
 * @param {{ tag: string, key: string, from: string, to: string, kind: string }} p
 */
const answersMovedSql = ({ tag, key, from, to, kind }) => `
  UPDATE enrich_search_ledger l
     SET answers = (SELECT jsonb_object_agg(x.k, CASE WHEN (x.v ->> 'row_id') = ${from}::bigint::text
                                                      THEN x.v || jsonb_build_object('row_id', ${to}::bigint,
                                                                                     'searched_by', coalesce(x.v -> 'searched_by', to_jsonb(${from}::bigint)))
                                                      ELSE x.v END)
                      FROM jsonb_each(l.answers) AS x(k, v))
   WHERE l.kind = ${kind}::text AND l.client_tag = ${tag}::text AND l.key = ${key}::text
     AND EXISTS (SELECT 1 FROM jsonb_each(l.answers) AS x(k, v) WHERE (x.v ->> 'row_id') = ${from}::bigint::text)`;

// The street rule's claim, inside its transaction: $1 the client, $2 the base, $3 the deleted row, $4 the new holder,
// $5 the record's kind.
const ANSWERS_OF_GONE = answersMovedSql({ tag: "$1", key: "$2", from: "$3", to: "$4", kind: "$5" });

// The single-key claim's takeover from a deleted holder: the record and that row's answers move in one statement. $1 the
// client, $2 the key, $3 this row, $4 the deleted holder, $5 the record's kind.
const TAKE_OVER_GONE = `
  WITH t AS (
    UPDATE enrich_company_records SET row_id = $3::bigint, passes = true, claimed_at = now()
     WHERE client_tag = $1::text AND key = $2::text AND row_id = $4::bigint RETURNING claimed_at
  ), a AS (${answersMovedSql({ tag: "$1", key: "$2", from: "$4", to: "$3", kind: "$5" })}
     AND EXISTS (SELECT 1 FROM t)
    RETURNING 1
  )
  SELECT claimed_at FROM t`;

/**
 * Gives a deleted row's recorded general email answers to the row that took its company record over (answersMovedSql;
 * the backfill can call it inside its own transaction). Returns how many records changed (0 or 1).
 *
 * @param {Db} db
 * @param {{ tag: string, key: string, from: string, to: string }} p  key: the company key (the base for the street rule)
 * @returns {Promise<number>}
 */
export async function moveGoneRowAnswers(db, { tag, key, from, to }) {
  const r = await db.query(ANSWERS_OF_GONE, [tagOf(tag), key, from, to, GENERAL_SEARCH_KIND]);
  return r.rowCount ?? 0;
}

// The earlier own row, when its row is still there, is the new own row's duplicate.
const MARK_EARLIER = `
  INSERT INTO enrich_company_duplicates AS d (row_id, client_tag, key, holder_row_id, passes)
  SELECT $1::bigint, $2::text, $3::text, $4::bigint, $5::boolean WHERE EXISTS (SELECT 1 FROM enrich_rows WHERE id = $1::bigint)
  ON CONFLICT (row_id) DO UPDATE
     SET client_tag = EXCLUDED.client_tag, key = EXCLUDED.key, holder_row_id = EXCLUDED.holder_row_id, passes = EXCLUDED.passes,
         marked_at = now()`;

// The keys this row no longer has ($3: the ones it keeps, none for an empty list) are given up, and its mark is written
// ($4: the key it is a duplicate under, $5 its own row, $6 whether it passes), changed, or removed ($4 null). An
// unchanged mark is not written again. marked: whether its mark was written, changed or removed.
const SETTLE = `
  WITH rel AS (
    DELETE FROM enrich_company_records
     WHERE row_id = $1::bigint AND NOT (client_tag = $2::text AND key = ANY($3::text[]))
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
  SELECT coalesce((SELECT json_agg(json_build_array(client_tag, key)) FROM rel), '[]'::json) AS released,
         (EXISTS (SELECT 1 FROM unmark) OR EXISTS (SELECT 1 FROM mark)) AS marked`;

/**
 * Gives up the keys this row no longer has, writes or removes its mark, and
 * queues the duplicates of every key given up. marked: whether its mark was
 * written, changed or removed (the street rule's claim reads it: did it change
 * the base?).
 *
 * @param {Db} db
 * @param {{ id: string, tag: string, keep: string[], mark: { key: string, holder: string, passes: boolean } | null }} p
 *   keep: the keys this row keeps (the street rule's own row may keep two: its street's record and K)
 * @returns {Promise<Settled & { marked: boolean }>}
 */
async function settleRow(db, { id, tag, keep, mark }) {
  const { rows: [r] } = await db.query(SETTLE, [id, tag, keep, mark?.key ?? null, mark?.holder ?? null, mark?.passes ?? false]);
  /** @type {Array<[string, string]>} */
  const released = Array.isArray(r?.released) ? r.released : [];
  const requeued = released.length ? await requeueKeyDuplicates(db, released, { except: [id] }) : { queued: 0, marked: 0 };
  return { released: released.map((p) => p[1]), requeued, marked: r?.marked === true };
}

/**
 * settleRow, as a claim's result carries it (what was given up and queued).
 *
 * @param {Db} db
 * @param {{ id: string, tag: string, keep: string[], mark: { key: string, holder: string, passes: boolean } | null }} p
 * @returns {Promise<Settled>}
 */
async function settle(db, p) {
  const { released, requeued } = await settleRow(db, p);
  return { released, requeued };
}

/**
 * Rule 4: the oldest own row (a rule-1 record: a base's bare key or one of its
 * street records) of the client with the same name and the same input
 * website, in the row's state when it has one; never a split key, a base split
 * whole or for this row, or a holder deleted or in error. The row is marked
 * under the base's bare key when that own row holds it too (a street company's
 * alias, or an adopter), else under the record found.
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
      ORDER BY r.claimed_at, r.row_id, r.key
      LIMIT 200`,
    [tag, range.from, range.to, id]
  );
  for (const r of rows) {
    const p = parseRecordKey(r.key);
    if (!p || p.rule !== "n1" || p.splitRow) continue;
    if (isSplit(lists, tag, p.base, id)) continue;
    if (bareDomain(r.domain) !== site) continue;
    if (p.street !== null) {
      const { rows: [b] } = await db.query(
        `SELECT EXISTS (SELECT 1 FROM enrich_company_records WHERE client_tag = $1::text AND key = $2::text AND row_id = $3::bigint) AS holds`,
        [tag, p.base, r.row_id]
      );
      if (b?.holds === true) return { key: p.base, row_id: r.row_id };
    }
    return { key: r.key, row_id: r.row_id };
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

// ── The street rule's claim (an unsplit n1 or s1 key) ───────────────────────

// The keys of the records a row holds and of its mark: the bases its claim touches.
const ROW_READ = `
  SELECT r.client_tag, r.key FROM enrich_company_records r WHERE r.row_id = $1::bigint
  UNION ALL
  SELECT d.client_tag, d.key FROM enrich_company_duplicates d WHERE d.row_id = $1::bigint`;

/** The office cell's column (the chosen office: its city, state and street), which the base's reads read for every row. */
export const OFFICE_COLUMN = "office";

/**
 * The condition on a mark (d) that leaves out a rule-4 row's (the C6 review's CC5): a row with no city or state, joined by
 * name and website, is marked under the record it matched, a street's record too, but is no row of K at that street:
 * counted, its mark would keep a street live that no row of the base keeps. A rule-4 row is one whose office cell is
 * done with no city or no state, as companyKeyOf reads them (a letter in the city, a letter or a digit in the state).
 * Every other mark counts: a row of the base whose office step failed after its claim (its cell in error) counts as its
 * last claim left it, and a row in its first pass counts (the cell it claimed with is there: below).
 *
 * The condition is exact, never a row's mark read by a cell its claim did not read (the review's NF1), because the
 * worker keeps two rules for every row on the check (enrich-worker.mjs, and the tests' workRow): it writes the cells a
 * pass worked out before the "Duplicate of" claim runs (engine.mjs hooks.flush), so a mark is never written beside an
 * office cell of an earlier pass or none; and before it writes a row's office cell again (a new place, a failed office
 * step) it gives that row's rule-4 mark up (giveUpNoPlaceMark), so a rule-4 row's mark never outlives the cell that made
 * it one. Before them a rule-4 row's mark counted until the pass's cells were written (a new row, or one that lost its
 * place), and for as long as it stayed parked after a failed office step: the model (BEFORE=1) found a duplicate paying
 * in 19 of 20,000 runs at '20000 12 0.15 0.8 0 0.2' and bases ending outside the rule. The backfill writes a rule-4 mark
 * only while the row's office cell is done with no city or no state (duplicate-backfill.mjs), and its base read uses
 * this condition too.
 */
export const BASE_ROW_MARK = `NOT ${noPlaceOffice("d.row_id")}`;

/**
 * SQL: the row whose id is the expression `rowId` has an office cell done with no city or no state (a row with no city
 * or state, rule 4, as companyKeyOf reads them). BASE_ROW_MARK, the mark given up below and the backfill's rule-4 marks
 * read it.
 *
 * @param {string} rowId  a column or parameter, e.g. "d.row_id"
 */
export function noPlaceOffice(rowId) {
  return `EXISTS (SELECT 1 FROM enrich_cells oc WHERE oc.row_id = ${rowId} AND oc.column_key = '${OFFICE_COLUMN}' AND oc.status = 'done'
                    AND NOT (coalesce(oc.value #>> '{office,city}', '') ~* '[a-z]' AND coalesce(oc.value #>> '{office,state}', '') ~* '[a-z0-9]'))`;
}

// A rule-4 row's mark given up before the worker writes the row's office cell again (BASE_ROW_MARK's second rule): only
// while the cell, as the database holds it, is done with no city or no state (a mark the base's reads leave out), and
// only while the worker still holds the row ($2 its claim token).
const NO_PLACE_MARK_GONE = `
  DELETE FROM enrich_company_duplicates d
   WHERE d.row_id = $1::bigint AND EXISTS (SELECT 1 FROM enrich_rows x WHERE x.id = d.row_id AND x.claim_token = $2)
     AND ${noPlaceOffice("d.row_id")}`;

/**
 * Gives a row's rule-4 mark up before the worker writes its office cell again (a new place, a failed office step): the
 * base's reads tell a rule-4 row's mark by that cell (BASE_ROW_MARK), so the mark must never stand beside a cell that is
 * not the one its claim read. The row's claim, when it runs in this pass, marks it again (the cell written first). A row
 * parked after a failed office step is no one's duplicate until it is retried (its "Duplicate of" cell is an error, so
 * the gate keeps every paid step from running all the same). Returns how many marks were given up (0 or 1); 0 while
 * migration 164 is not applied.
 *
 * @param {Db} db
 * @param {{ rowId: unknown, claimToken: unknown }} p  the row the worker holds, and its claim token
 * @returns {Promise<number>}
 */
export async function giveUpNoPlaceMark(db, { rowId, claimToken }) {
  const id = savedRowId(rowId);
  if (!id || claimToken == null) return 0;
  try {
    const r = await db.query(NO_PLACE_MARK_GONE, [id, String(claimToken)]);
    return r.rowCount ?? 0;
  } catch (e) {
    if (/** @type {any} */ (e)?.code === "42P01") return 0; // enrich_company_duplicates is missing: migration 164 is not applied
    throw e;
  }
}

// Some bases' records ($1 the clients, $2 the bases, pairwise): each base's bare key K and its street records [K|a, K|b)
// (COLLATE "C": never a split key, never another base), each with its holder's row, the holder's office cell and its
// input domain (its website, siteKeyOf in JS). The claim reads its base so, the look after a claim each base it
// locked, the sweep and the backfill theirs: every reader of the street rule reads the same.
export const BASES_READ_SQL = `
  SELECT b.client_tag, b.base, r.key, r.row_id::text AS row_id, r.passes, x.id IS NULL AS holder_gone, x.run_status,
         c.status AS office_status, c.value #>> '{office,street}' AS office_street, hd.value #>> '{}' AS holder_domain
    FROM unnest($1::text[], $2::text[]) AS b(client_tag, base)
    CROSS JOIN LATERAL (
      SELECT r0.key, r0.row_id, r0.passes FROM enrich_company_records r0 WHERE r0.client_tag = b.client_tag AND r0.key = b.base
      UNION ALL
      SELECT r1.key, r1.row_id, r1.passes FROM enrich_company_records r1
       WHERE r1.client_tag = b.client_tag AND r1.key >= (b.base || '|a') AND r1.key < (b.base || '|b')
    ) r
    LEFT JOIN enrich_rows x ON x.id = r.row_id
    LEFT JOIN enrich_cells c ON c.row_id = r.row_id AND c.column_key = '${OFFICE_COLUMN}'
    LEFT JOIN enrich_cells hd ON hd.row_id = r.row_id AND hd.column_key = 'domain' AND hd.status = 'done'
   ORDER BY b.client_tag, b.base, r.key`;

// The passing marks of those bases' own rows under their street keys ([K|a, K|b), a record there or not: a mark under a
// key whose record was given up or dropped keeps that street live, with its website, while its row is queued to claim
// again), by key, input domain and whether the row is parked in error, up to two row ids each (two are enough to tell
// whether a row other than any one row is marked); never a rule-4 row's (BASE_ROW_MARK). The marks' (client_tag, key)
// index serves the range. $1 the clients, $2 the bases (pairwise).
export const BASES_MARKS_SQL = `
  SELECT b.client_tag, b.base, m.key, m.domain, m.parked, m.rows
    FROM unnest($1::text[], $2::text[]) AS b(client_tag, base)
    CROSS JOIN LATERAL (
      SELECT d.key, dc.value #>> '{}' AS domain, (y.run_status = 'error') AS parked,
             (array_agg(d.row_id::text ORDER BY d.row_id))[1:2] AS rows
        FROM enrich_company_duplicates d
        JOIN enrich_rows y ON y.id = d.row_id
        LEFT JOIN enrich_cells dc ON dc.row_id = d.row_id AND dc.column_key = 'domain' AND dc.status = 'done'
       WHERE d.client_tag = b.client_tag AND d.key >= (b.base || '|a') AND d.key < (b.base || '|b') AND d.passes AND ${BASE_ROW_MARK}
       GROUP BY d.key, dc.value #>> '{}', (y.run_status = 'error')
    ) m
   ORDER BY b.client_tag, b.base, m.key, m.domain NULLS FIRST, m.parked`;

// A record moved to another row (compare-and-set on the holder read under the lock).
const MOVE = `UPDATE enrich_company_records SET row_id = $4::bigint, passes = true, claimed_at = now()
               WHERE client_tag = $1::text AND key = $2::text AND row_id = $3::bigint RETURNING 1`;
// A record dropped from its holder (a street record of a row K left: deleted, in error, or with no street).
const DROP = `DELETE FROM enrich_company_records WHERE client_tag = $1::text AND key = $2::text AND row_id = $3::bigint RETURNING 1`;

/** A write of the street rule found the base changed since it was read (read again). */
class BaseChanged extends Error {}

/** A client's base as "<tag>|<base>": the text its lock id hashes. */
const baseId = (/** @type {string} */ tag, /** @type {string} */ base) => `${tag}|${base}`;

/**
 * The bases a row touches: its own, and the bases of the records it holds and of its mark (an unsplit n1 or s1 key,
 * or one of its street records; never a split or ns1 key). Each once, in the order of their ids.
 *
 * @param {Array<{ client_tag: string, key: string }>} rows  ROW_READ's
 * @param {{ tag: string, base: string }} own  the row's own base
 * @returns {Array<{ tag: string, base: string, id: string }>}
 */
function touchedBases(rows, own) {
  /** @type {Map<string, { tag: string, base: string, id: string }>} */
  const out = new Map([[baseId(own.tag, own.base), { ...own, id: baseId(own.tag, own.base) }]]);
  for (const r of rows) {
    const p = parseRecordKey(r.key);
    if (!p || (p.rule !== "n1" && p.rule !== "s1") || p.splitRow) continue;
    const id = baseId(r.client_tag, p.base);
    if (!out.has(id)) out.set(id, { tag: r.client_tag, base: p.base, id });
  }
  return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Takes the street rule's base locks on a client inside a transaction: pg_advisory_xact_lock(BASE_LOCK_SPACE,
 * hashtext(tag || '|' || base)), their ids in ascending order, one statement each, so claims that touch the same bases
 * never wait on each other in a ring. Held until the transaction ends. The backfill's writes take the same locks (the
 * same ids, in the same order: duplicate-backfill.mjs lockBases).
 *
 * @param {Db} c  a client in a transaction (SET LOCAL lock_timeout first: a lock waited on longer throws)
 * @param {Array<{ tag: string, base: string }>} bases
 * @returns {Promise<number[]>} the lock ids taken
 */
async function lockBases(c, bases) {
  const texts = [...new Set(bases.map((b) => baseId(tagOf(b.tag), b.base)))];
  if (!texts.length) return [];
  const { rows } = await c.query(`SELECT DISTINCT hashtext(b) AS id FROM unnest($1::text[]) AS b ORDER BY 1`, [texts]);
  const ids = rows.map((r) => Number(r.id));
  for (const id of ids) await c.query(`SELECT pg_advisory_xact_lock(${BASE_LOCK_SPACE}, $1::int)`, [id]);
  return ids;
}

/**
 * Some bases as the street rule reads them (BASES_READ_SQL and BASES_MARKS_SQL), as decideBase, baseCheck and sweepBase
 * take them (baseSnapshot): each holder's street key from its office cell when that cell is done, folded with the
 * base's state; each holder's and marked row's website (siteKeyOf with the lists). By "<tag>|<base>".
 *
 * @param {Db} db
 * @param {Array<{ tag: string, base: string }>} pairs
 * @param {{ lists: KeyLists | null }} opts
 * @returns {Promise<Map<string, import("./company-street.mjs").BaseSnapshot>>}
 */
export async function readBaseSnapshots(db, pairs, { lists }) {
  /** @type {Map<string, { tag: string, base: string }>} */
  const want = new Map();
  for (const p of pairs) {
    const tag = tagOf(p.tag);
    want.set(baseId(tag, p.base), { tag, base: p.base });
  }
  if (!want.size) return new Map();
  const list = [...want.values()];
  const params = [list.map((p) => p.tag), list.map((p) => p.base)];
  const { rows } = await db.query(BASES_READ_SQL, params);
  const { rows: marks } = await db.query(BASES_MARKS_SQL, params);
  /** @type {Map<string, { recs: any[], marks: any[] }>} */
  const by = new Map(list.map((p) => [baseId(p.tag, p.base), { recs: [], marks: [] }]));
  for (const r of rows) by.get(baseId(r.client_tag, r.base))?.recs.push(r);
  for (const m of marks) by.get(baseId(m.client_tag, m.base))?.marks.push(m);
  return new Map(list.map((p) => {
    const id = baseId(p.tag, p.base);
    const got = /** @type {{ recs: any[], marks: any[] }} */ (by.get(id));
    return [id, baseSnapshot(p.base, got.recs, got.marks, { state: parseCompanyKey(p.base)?.state ?? null, lists })];
  }));
}

/**
 * One base as the street rule reads it (readBaseSnapshots).
 *
 * @param {Db} db
 * @param {{ tag: string, base: string, lists: KeyLists | null }} p
 * @returns {Promise<import("./company-street.mjs").BaseSnapshot>}
 */
async function readBase(db, { tag, base, lists }) {
  return /** @type {import("./company-street.mjs").BaseSnapshot} */ ((await readBaseSnapshots(db, [{ tag, base }], { lists })).get(baseId(tagOf(tag), base)));
}

/**
 * The writes of a decision or a base check, in order, on the client holding the base's lock. Each must change a row
 * (a claim or an add inserts, a move or a drop finds its holder, a mark finds its row); one that doesn't means the
 * base changed since it was read: BaseChanged.
 *
 * @param {Db} c
 * @param {string} tag
 * @param {import("./company-street.mjs").Write[]} writes
 */
async function applyWrites(c, tag, writes) {
  for (const w of writes) {
    let r;
    if (w.op === "claim" || w.op === "add") r = await c.query(CLAIM, [tag, w.key, w.holder]);
    else if (w.op === "cas") r = await c.query(MOVE, [tag, w.key, w.from, w.to]);
    else if (w.op === "drop") r = await c.query(DROP, [tag, w.key, w.holder]);
    else if (w.op === "markEarlier") r = await c.query(`${MARK_EARLIER} RETURNING 1`, [w.row, tag, w.key, w.holder, w.passes === true]);
    else throw new TypeError(`unknown write ${JSON.stringify(w).slice(0, 80)}`);
    if (!r.rowCount) throw new BaseChanged(`${w.op} on ${w.key} changed nothing`);
  }
}

/** Two counts of queued rows added up. */
const plus = (/** @type {{ queued: number, marked: number }} */ a, /** @type {{ queued: number, marked: number }} */ b) => ({
  queued: a.queued + b.queued, marked: a.marked + b.marked,
});

/**
 * The street rule's claim, inside one transaction under the base locks (see the top of this file): this row's
 * decision on its base (decideBase), its writes (a deleted holder's general email answers given to the row that took
 * the record of the company it searched for), SETTLE, the queues, the nudge of a no-place holder when this row newly
 * owns, and the look at every locked base after them (baseCheck; the rows marked under the holders' records are queued
 * only when this claim changed the base). db must be a pool (connect): the transaction needs a client of its own.
 *
 * @param {Db & { connect?: () => Promise<any> }} db
 * @param {{ tag: string, id: string, base: string, st: string, pass: boolean, site: string, lists: KeyLists | null,
 *   nudge?: ((c: Db) => Promise<number>) | null }} p
 *   site: this row's website (siteKeyOf of its input domain); lists: keyLists' lists (the other rows' websites);
 *   nudge: run on the transaction's client when this row newly owns (first, freed, took_over, took_from_wrong): how many
 *   rows it queued
 * @returns {Promise<{ decision: Decision, released: string[], requeued: { queued: number, marked: number }, nudged: number }>}
 */
async function claimStreet(db, { tag, id, base, st, pass, site, lists, nudge = null }) {
  if (typeof db?.connect !== "function") throw new TypeError("the street rule's claim needs a pool: it runs in a transaction of its own");
  const own = { tag, base };
  /** The bases' ids in one text, to compare two reads. */
  const ids = (/** @type {Array<{ id: string }>} */ l) => l.map((b) => b.id).join("\n");
  for (let tries = 0; tries < 4; tries++) {
    const c = await db.connect();
    /** @type {unknown} */
    let broken;
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout = '5s'");
      await c.query("SET LOCAL statement_timeout = '30s'");
      const bases = touchedBases((await c.query(ROW_READ, [id])).rows, own);
      await lockBases(c, bases);
      if (ids(touchedBases((await c.query(ROW_READ, [id])).rows, own)) !== ids(bases)) throw new BaseChanged("the row's bases changed while their locks were taken");

      const snapshot = await readBase(c, { tag, base, lists });
      const d = decideBase(snapshot, { id, st, passes: pass, site });
      await applyWrites(c, tag, d.writes);
      // A record taken from a deleted holder (a takeover, a hand-over, K moved): that row's recorded general email answers
      // go to the new holder (C7: a deleted row has no own row, so they would never be taken again), with the record of
      // the company it searched for: a street record it held when it held one, else K (goneAnswerMoves, NF2).
      for (const [from, to] of goneAnswerMoves(snapshot, d.writes)) await c.query(ANSWERS_OF_GONE, [tag, base, from, to, GENERAL_SEARCH_KIND]);
      const s = await settleRow(c, { id, tag, keep: d.keep, mark: d.mark ? { key: d.mark.key, holder: d.mark.holder, passes: pass } : null });
      // Whether this claim changed the base: a write, a record given up, its mark written, changed or removed.
      const changed = d.writes.length > 0 || s.released.length > 0 || s.marked;
      let requeued = s.requeued;
      if (d.queueKeys.length) {
        requeued = plus(requeued, await requeueKeyDuplicates(c, d.queueKeys.map((k) => [tag, k]), { except: [id], errorToo: false }));
      }
      if (d.queueRows.length) requeued = plus(requeued, await requeueRows(c, d.queueRows, { errorToo: false }));
      if (d.recheckSelf) await c.query(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1::bigint`, [id]);
      // Before the commit: a queue that fails fails the claim, which is tried again whole (after it, the retry would find
      // the company held and nudge nobody).
      const nudged = d.kind === "own" && d.how !== "held" && nudge ? await nudge(c) : 0;

      // Each locked base as it now is: K moved to its one company's own row, or every other holder queued when its own
      // pass would change anything (a base this row left included). The rows marked under a holder's records are queued
      // with it only when this claim changed the base, or the look moved K: a claim that changed nothing gives the
      // holders nothing new to see (queueing them anyway had a company's duplicates queue each other for the whole of its
      // own row's pass, each one's claim queueing the others).
      for (const b of bases) {
        const chk = baseCheck(await readBase(c, { ...b, lists }), { id, st, passes: pass, site, mark: d.mark });
        await applyWrites(c, b.tag, chk.writes);
        if (chk.queueRows.length) requeued = plus(requeued, await requeueRows(c, chk.queueRows, { errorToo: false }));
        if (chk.queueKeys.length && (changed || chk.kind === "merge")) {
          requeued = plus(requeued, await requeueKeyDuplicates(c, chk.queueKeys.map((k) => [b.tag, k]), { except: chk.except ? [chk.except] : [], errorToo: false }));
        }
      }
      await c.query("COMMIT");
      return { decision: d, released: s.released, requeued, nudged };
    } catch (e) {
      try {
        await c.query("ROLLBACK");
      } catch (r) {
        broken = r;
      }
      if (e instanceof BaseChanged) continue; // read again
      throw e;
    } finally {
      c.release(/** @type {any} */ (broken));
    }
  }
  throw new Error("the company's record kept changing while it was read");
}

/**
 * The claim of one saved row of a Companies (pipeline) table (see the top of
 * this file). companyKeyOf keys it with the lists (keyLists: the shared sites
 * and a reviewer's splits). An unsplit n1 or s1 key takes the street rule
 * (claimStreet: one transaction on a client of the pool, under the base
 * locks); a split key, and an ns1 key once rule 4 found nothing, the
 * single-key claim; no key, nothing.
 *
 * @param {Db & { connect?: () => Promise<any> }} db  a pool (the single-key claim's statements commit each on its own)
 * @param {{ clientTag: unknown, rowId: unknown, company?: unknown, city?: unknown, state?: unknown, domain?: unknown,
 *           street?: unknown, passes?: unknown, lists: KeyLists | null }} p
 *   company, city, state, domain: the row's name input, its chosen office's city and state (use_city, use_state), its
 *   input domain cell; street: its chosen office's street ({{office}}?.office?.street); passes: passes_filters
 * @returns {Promise<Claim>}
 */
export async function claimCompanyRecord(db, { clientTag, rowId, company, city, state, domain, street, passes, lists }) {
  const tag = tagOf(clientTag);
  const id = savedRowId(rowId);
  if (!tag || !id) throw new TypeError("claimCompanyRecord needs the table's client tag and a saved row's id");
  const pass = passes === true;
  const input = { company, city, state, domain, clientTag: tag, rowId: id };
  const k = companyKeyOf(input, lists);
  if (!k) {
    const s = await settle(db, { id, tag, keep: [], mark: null });
    return { kind: "none", why: noKeyReason(input, lists) ?? "no company key.", ...s };
  }
  const site = k.site;
  /** This row's website, as the street rule joins streets by it (its input domain, cleaned as the key's site is). */
  const web = siteKeyOf(domain, lists);
  /** @type {(on: Db) => Promise<number>} */
  const nudgeOn = (on) => (k.rule === "n1" ? nudgeNoPlaceHolder(on, { tag, id, company, domain, state, lists }) : Promise.resolve(0));
  const nudge = () => nudgeOn(db);
  if ((k.rule === "n1" || k.rule === "s1") && !k.split) {
    const st = streetKey(street, { state: k.state });
    const home = homeKeyOf(k.key, st);
    // The nudge runs inside the claim's transaction (claimStreet: before its commit).
    const { decision: d, released, requeued, nudged } = await claimStreet(db, {
      tag, id, base: k.key, st, pass, site: web, lists, nudge: k.rule === "n1" ? nudgeOn : null,
    });
    const settled = { released, requeued };
    if (d.kind === "duplicate" && d.mark) {
      return { kind: "duplicate", key: d.mark.key, rule: k.rule, site, holder: d.mark.holder, matched: "key", decision: d, ...settled };
    }
    if (d.kind !== "own") return { kind: "free", key: home, rule: k.rule, site, gaveUp: d.how === "gave_up", decision: d, ...settled };
    return { kind: "own", key: home, rule: k.rule, site, how: /** @type {any} */ (d.how), from: d.from, nudged, decision: d, ...settled };
  }
  if (k.rule === "ns1") {
    const own = await ownRowByNameAndSite(db, { tag, id, company, state, site, lists });
    if (own) {
      const s = await settle(db, { id, tag, keep: [], mark: { key: own.key, holder: own.row_id, passes: pass } });
      return { kind: "duplicate", key: own.key, rule: "ns1", site, holder: own.row_id, matched: "name_and_site", ...s };
    }
  }
  for (let tries = 0; tries < 4; tries++) {
    const { rows: [r] } = await db.query(READ, [tag, k.key, id]);
    /** Whether settling would change anything: another key held, or a mark to write, change or remove. */
    const unsettled = (/** @type {{ key: string, holder: string, passes: boolean } | null} */ mark) =>
      r.holds_other ||
      (mark
        ? !(r.mark_tag === tag && r.mark_key === mark.key && r.mark_holder === mark.holder && r.mark_passes === mark.passes)
        : r.mark_key != null);
    const own = async (/** @type {"first" | "held" | "freed" | "took_over"} */ how, /** @type {any} */ from = null) => {
      const s = unsettled(null) ? await settle(db, { id, tag, keep: [k.key], mark: null }) : NO_CHANGE;
      const nudged = how === "held" ? 0 : await nudge();
      return /** @type {Claim} */ ({ kind: "own", key: k.key, rule: k.rule, site, how, from, nudged, ...s });
    };
    const free = async (/** @type {boolean} */ gaveUp) => {
      const s = gaveUp || unsettled(null) ? await settle(db, { id, tag, keep: [], mark: null }) : NO_CHANGE;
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
      // A deleted holder's recorded general email answers move with its record, in the same statement (C7).
      const t = r.holder_gone
        ? await db.query(TAKE_OVER_GONE, [tag, k.key, id, r.holder, GENERAL_SEARCH_KIND])
        : await db.query(TAKE_OVER, [tag, k.key, id, r.holder]);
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
    const s = unsettled(mark) ? await settle(db, { id, tag, keep: [], mark }) : NO_CHANGE;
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
 * { row_id, key, rule } (key: the record it is marked under; and, from a mark
 * the backfill wrote under the same own row, its `was` and `marked`), shown
 * "Duplicate of row N"; every other row is empty, its note saying why. The
 * street rule's claims (an unsplit n1 or s1 key) say the street they count at
 * (company-street.mjs streetNote).
 *
 * @param {Claim} c
 * @param {{ company?: unknown, city?: unknown, state?: unknown, street?: unknown }} inputs
 * @param {{ status?: string, value?: any } | null} [prev]  the cell as it was saved
 */
export function claimCell(c, inputs, prev = null) {
  if (c.kind === "none") return { status: "empty", note: `Not checked for duplicates: ${c.why}` };
  if (c.decision) {
    const note = streetNote(c.decision, {
      rule: c.rule === "s1" ? "s1" : "n1", company: inputs.company, city: inputs.city, state: inputs.state, street: inputs.street, site: c.site,
    });
    if (c.kind !== "duplicate") return { status: "empty", note };
    return duplicateCell(c, note, prev);
  }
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
  // The single-key claim's duplicates: rule 4's (ns1), or a split key's own row (a split key is held by one row only).
  const city = text(inputs.city);
  const state = text(inputs.state);
  const place = [city, state].filter(Boolean).join(", ");
  const note =
    c.rule === "s1"
      ? `Same company as row ${c.holder}: no name, and the same website, city and state (${c.site}, ${place}).${NO_PAID_STEP}`
      : c.rule === "ns1"
        ? `Same company as row ${c.holder}: the same name and the same website (${c.site}). This row has no ${!city && !state ? "city or state" : !city ? "city" : "state"}.${NO_PAID_STEP}`
        : `Same company as row ${c.holder}: the same name, city and state (${[text(inputs.company).slice(0, 120), place].filter(Boolean).join(", ")}).${NO_PAID_STEP}`;
  return duplicateCell(c, note, prev);
}

/**
 * A duplicate's cell: done, { row_id, key, rule }, "Duplicate of row N". The backfill's mark (stage 7) keeps the
 * outcome it replaced (`was`) and when it marked (`marked`), for its --undo: carried while the own row and the key are
 * the same.
 *
 * @param {Extract<Claim, { kind: "duplicate" }>} c
 * @param {string} note
 * @param {{ status?: string, value?: any } | null} prev
 */
function duplicateCell(c, note, prev) {
  /** @type {Record<string, unknown>} */
  const value = { row_id: Number(c.holder), key: c.key, rule: c.rule };
  const old = prev?.status === "done" && prev.value && typeof prev.value === "object" ? prev.value : null;
  if (old && String(old.row_id) === c.holder && old.key === c.key) {
    for (const k of ["was", "marked"]) if (old[k] !== undefined) value[k] = old[k];
  }
  return { status: "done", value, display: `Duplicate of row ${c.holder}`, note };
}

/**
 * The "Duplicate of" step (action company_record, free, never cached). Its
 * inputs: company, city (use_city), state (use_state), domain (the input
 * domain), street (the chosen office's street) and passes (passes_filters). A
 * column compiled before the street rule has no street input: its cell is an
 * error, retried, so the gate keeps every paid step from running until the
 * recompile adds the input (never the rule of 12-16).
 *
 * @param {{ inputs: Record<string, any>, row?: { id?: unknown } | null, table?: { client_tag?: string } | null,
 *           column?: { inputs?: Record<string, unknown> | null } | null, db: Db & { connect?: () => Promise<any> },
 *           prev?: { status?: string, value?: any } | null }} p
 */
async function companyRecord({ inputs, row, table, column = null, db, prev = null }) {
  if (!savedRowId(row?.id)) return { status: "empty", note: "Not checked for duplicates: this row is not saved (a run in memory)." };
  if (!("street" in (column?.inputs ?? {}))) return { status: "error", note: STREET_INPUT_MISSING, retryable: true };
  let claim;
  try {
    const lists = await keyLists(db);
    claim = await claimCompanyRecord(db, {
      clientTag: table?.client_tag, rowId: row?.id, company: inputs.company, city: inputs.city, state: inputs.state,
      domain: inputs.domain, street: inputs.street, passes: inputs.passes, lists,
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
// recheck_at that is not running, or a done or waiting one whose own row changed. recheck_at as read, in text to the
// microsecond (a Date keeps the millisecond only), for the clear's compare.
const SWEEP = `
  SELECT d.row_id::text AS row_id, x.run_status, d.recheck_at IS NOT NULL AS recheck, d.recheck_at::text AS recheck_at,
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

// The rows of a key a reviewer split that still hold it or one of its street records, or are marked under one, and (C7)
// such a record's own row when one of its general email searches holds an answer taken from a row taken out of the key
// ($3: the two searches' columns; its next pass drops it). Only the own row: a duplicate never reaches the searches (the
// gate keeps its saved answers).
const SPLIT_ROWS = `
  SELECT DISTINCT x.id::text AS row_id
    FROM enrich_company_splits s
    CROSS JOIN LATERAL (
      SELECT r.row_id FROM enrich_company_records r
       WHERE r.client_tag = s.client_tag AND (r.key = s.key OR (r.key >= (s.key || '|a') AND r.key < (s.key || '|b')))
         AND (s.row_id = 0 OR r.row_id = s.row_id)
      UNION ALL
      SELECT d.row_id FROM enrich_company_duplicates d
       WHERE d.client_tag = s.client_tag AND (d.key = s.key OR (d.key >= (s.key || '|a') AND d.key < (s.key || '|b')))
         AND (s.row_id = 0 OR d.row_id = s.row_id)
      UNION ALL
      SELECT r.row_id FROM enrich_company_records r
        JOIN enrich_cells v ON v.row_id = r.row_id AND v.column_key = ANY($3::text[])
       WHERE s.row_id <> 0 AND r.client_tag = s.client_tag AND (r.key = s.key OR (r.key >= (s.key || '|a') AND r.key < (s.key || '|b')))
         AND r.row_id <> s.row_id AND v.value -> 'reused_search' ->> 'row' = s.row_id::text
    ) a
    JOIN enrich_rows x ON x.id = a.row_id AND x.run_status IN ('done', 'waiting')
   WHERE s.client_tag = ANY($1::text[])
     AND EXISTS (SELECT 1 FROM enrich_columns c WHERE c.table_id = x.table_id AND c.key = $2::text)`;

// The street rule's bases the sweep looks at (a base can change with no claim running: a deletion, a street's last
// passing row gone, the row whose website joined two streets gone, a website becoming shared): a record of an unsplit
// n1 or s1 base of the clients on the switch whose holder is done or waiting in a table with the column, when that holder
// holds another record of the base (a company of two or more streets, an adopter, an alias: one that can split with no
// claim running), or when it is the bare K beside a street record another row holds (one the company with no street can
// merge into). One look walks the clients' records after the record the last look stopped at ($4 the client, $5 the
// key: null for the first), in (client, key) order on the primary key, at most $6 of them (the window), and gives the
// first $3 that match (hit) and, when the walk gets there, the window's last record (n = $6, a match or not): the walk
// stops at the $3rd match or the window's last record, whichever comes first, and the next look starts after the last
// row given. Each record is tested on its own, in this order, each test an index probe in a subquery inside one CASE
// (so never turned into a join over all of a client's records: the semi join on the client alone, which compared every
// record with every record of its client, ran past the pool's query timeout from 2026-12-21, after the backfill): K
// held by the record's holder (one key), a street record of K held by the holder, or any for K itself (the range
// [K|a, K|b) of the primary key), then the holder (enrich_rows' primary key) and its table's column. base: the
// record's base (a street key never holds "|"). $1 the clients, $2 the column, $3 how many matches.
const BASES = `
  SELECT w.client_tag, w.key, w.base, w.hit, w.n
    FROM (
      SELECT r.client_tag, r.key, b.base, row_number() OVER (ORDER BY r.client_tag, r.key) AS n,
             CASE WHEN r.key !~ '^(n1|s1)\\|[^|]+\\|[^|]+\\|[^|]+(\\|a[^|]+)?$' THEN false
                  WHEN NOT EXISTS (SELECT 1 FROM enrich_company_records s
                                    WHERE s.client_tag = r.client_tag AND s.key = b.base AND s.key <> r.key AND s.row_id = r.row_id)
                   AND NOT EXISTS (SELECT 1 FROM enrich_company_records s
                                    WHERE s.client_tag = r.client_tag AND s.key >= (b.base || '|a') AND s.key < (b.base || '|b')
                                      AND s.key <> r.key AND (s.row_id = r.row_id OR r.key = b.base)) THEN false
                  ELSE coalesce((SELECT x.run_status IN ('done', 'waiting')
                                        AND EXISTS (SELECT 1 FROM enrich_columns c WHERE c.table_id = x.table_id AND c.key = $2::text)
                                   FROM enrich_rows x WHERE x.id = r.row_id), false)
             END AS hit
        FROM enrich_company_records r
        CROSS JOIN LATERAL (
          SELECT CASE WHEN r.key ~ '^(n1|s1)\\|[^|]+\\|[^|]+\\|[^|]+\\|a[^|]+$' THEN regexp_replace(r.key, '\\|a[^|]+$', '') ELSE r.key END AS base
        ) b
       WHERE r.client_tag = ANY($1::text[])
         AND (r.client_tag, r.key) > (coalesce($4::text, ''), coalesce($5::text, ''))
       ORDER BY r.client_tag, r.key
       LIMIT $6::int
    ) w
   WHERE w.hit OR w.n = $6::int
   ORDER BY w.client_tag, w.key
   LIMIT $3`;

/** The two general email searches' columns (C7), whose answers a split can make another company's. */
const SEARCH_COLUMNS = [FIRST_SEARCH, SECOND_SEARCH];

/**
 * Where the sweep's base look stopped (this process's: a restart starts from the first): the last record it walked (the
 * `limit`th match, or the window's last record), so the next look walks the records after it and every base is looked
 * at in turn however many or few match BASES (a fixed first `limit` read on every sweep would never reach the rest).
 * Null: from the first.
 * @type {{ tag: string, key: string } | null}
 */
let basesAfter = null;

/** For tests: where the sweep's next base look starts (null: from the first), and a reset to the first. */
export function sweepBasesState() {
  return { after: basesAfter ? { ...basesAfter } : null };
}
export function resetSweepBasesState() {
  basesAfter = null;
}

/**
 * The sweep's look at the street rule's bases (BASES): every holder that is done or waiting is queued when its own pass
 * would change anything (sweepBase: the base changed with no claim running). Walks at most `window` records after
 * `after` (where the last look stopped), reads the bases of at most `limit` of them that match, each base once
 * (BASES_READ_SQL, BASES_MARKS_SQL: as the claim reads a base), and says where the next look starts: after the last
 * record it walked, or from the first (null) when it came to the end. Returns the holders to queue and how many bases
 * it looked at; the caller moves the cursor (basesAfter) only once the look's transaction is over and the sweep's writes
 * are in, so a failed look, or a look whose holders failed to be queued, is tried again from where it was.
 *
 * @param {Db} db  a client, inside the look's transaction
 * @param {{ tags: string[], limit: number, window: number, after: { tag: string, key: string } | null, lists: KeyLists | null }} p
 * @returns {Promise<{ holders: string[], looked: number, next: { tag: string, key: string } | null }>}
 */
async function basesToQueue(db, { tags, limit, window, after, lists }) {
  const lim = Math.max(1, Math.floor(limit));
  const win = Math.max(1, Math.floor(window));
  const { rows } = await db.query(BASES, [tags, DUPLICATE_COLUMN, lim, after?.tag ?? null, after?.key ?? null, win]);
  // The walk stopped at the last row given when it found `limit` rows or reached the window's last record (n = win), so
  // the next look starts after it; a walk that came to the end of the records before either starts the next from the
  // first.
  const last = rows[rows.length - 1];
  const next = last && (rows.length >= lim || Number(last.n) >= win) ? { tag: String(last.client_tag), key: String(last.key) } : null;
  const found = rows.filter((r) => r.hit === true);
  if (!found.length) return { holders: [], looked: 0, next };
  /** @type {Map<string, { tag: string, base: string }>} */
  const bases = new Map();
  for (const r of found) bases.set(baseId(r.client_tag, r.base), { tag: String(r.client_tag), base: String(r.base) });
  const snaps = await readBaseSnapshots(db, [...bases.values()], { lists });
  /** @type {string[]} */
  const out = [];
  for (const [id, snap] of snaps) {
    if (!bases.has(id)) continue;
    let look;
    try {
      look = sweepBase(snap);
    } catch {
      continue; // a record the rule never writes (made by hand): left to the claims
    }
    out.push(...look.holders);
  }
  return { holders: [...new Set(out)], looked: bases.size, next };
}

/**
 * The worker's sweep of the marks (every DUPLICATES_SWEEP_MS), for the
 * clients on the duplicate check, so no company is left without a worked or
 * listed row (fix a). It queues:
 *   - a duplicate marked recheck_at (its own row changed while it ran), once
 *     it is not running (an error row too, once); the mark is cleared, unless
 *     it was set again after the sweep read it (kept for the next sweep);
 *   - a done or waiting duplicate whose own row no longer holds its key;
 *   - a done or waiting duplicate that passes, whose own row was deleted or is
 *     parked in error (or, on an older record, doesn't pass): it takes over;
 *   - the done or waiting rows of a key a reviewer split (fix d), and the
 *     key's own row whose email search took an answer from a row taken out
 *     of it (C7: its next pass drops that answer);
 *   - every holder (done or waiting) of a street rule base where a holder
 *     holds two or more of its records, or K sits beside a street record
 *     another row holds, when its own pass would change anything (why.base:
 *     a base changed with no claim running, a deletion, a street's last
 *     passing row gone, the row whose website joined two streets gone, a
 *     website become shared): each sweep walks at most `window` records
 *     after the record the last one stopped at and reads the bases of at
 *     most `limit` that match (bases: how many bases it looked at). A look
 *     that fails (an error, its statement timeout) is counted (baseError),
 *     queues nothing and leaves where the next look starts as it was: the
 *     repairs above are queued all the same;
 * and drops the marks of rows that are gone, for every client. Neither the
 * sweep nor a takeover queues a row parked in error because of its own row's
 * state (the sweep queues one only for a recheck_at mark, once), so a company
 * whose paid steps keep failing never moves back and forth between its rows:
 * nothing loops. Each statement runs in a transaction of its own (the reads
 * read-only, the base look's in one) on a client of the pool, with SET LOCAL
 * statement_timeout (statementTimeout, DUPLICATES_SWEEP_STATEMENT_TIMEOUT),
 * so the server stops one the worker gives up on; but the writes share one:
 * the requeue and then the rechecks' clear, written together or not at all,
 * and where the next base look starts moves only once they are in. A sweep
 * whose writes fail throws with neither the requeue nor the clear written
 * (the marks of deleted rows, dropped first in a transaction of their own,
 * stay dropped) and that start kept, so the next sweep finds the same rows
 * again.
 *
 * @param {Db & { connect: () => Promise<Db & { release: (err?: unknown) => void }> }} db  a pool
 * @param {{ settings: { company_pipeline?: { duplicates?: { enabled?: boolean, tags?: string[] } } } | null, limit?: number,
 *   window?: number, statementTimeout?: string }} opts
 * @returns {Promise<{ queued: number, cleared: number, gone: number, split: number, why: Record<string, number>, bases: number,
 *   baseError: string | null }>}
 */
export async function sweepCompanyDuplicates(db, { settings, limit = 5000, window = BASES_WINDOW, statementTimeout = DUPLICATES_SWEEP_STATEMENT_TIMEOUT }) {
  if (typeof db?.connect !== "function") throw new TypeError("the duplicates' sweep needs a pool: each statement runs in a transaction of its own");
  /** One statement, the base look or the writes, in a transaction of its own on a client of the pool, with the timeout. */
  const tx = (/** @type {(c: Db) => Promise<any>} */ fn, readOnly = false) => inTx(/** @type {any} */ (db), fn, { timeout: statementTimeout, readOnly });
  const dup = settings?.company_pipeline?.duplicates;
  const tags = dup?.enabled === true && Array.isArray(dup.tags) ? [...new Set(dup.tags.map(tagOf).filter(Boolean))] : [];
  const g = await tx((c) => c.query(`DELETE FROM enrich_company_duplicates d WHERE NOT EXISTS (SELECT 1 FROM enrich_rows x WHERE x.id = d.row_id)`));
  const out = {
    queued: 0, cleared: 0, gone: g.rowCount ?? 0, split: 0, why: /** @type {Record<string, number>} */ ({}), bases: 0,
    baseError: /** @type {string | null} */ (null),
  };
  if (!tags.length) return out;
  const { rows } = await tx((c) => c.query(SWEEP, [tags, DUPLICATE_COLUMN, Math.max(1, limit)]), true);
  /** @type {Set<string>} */
  const queue = new Set();
  /** @type {string[]} */
  const clear = [];
  /**
   * The recheck_at each mark of `clear` was read with (text, to the microsecond), in the same order.
   * @type {string[]}
   */
  const clearAt = [];
  for (const r of rows) {
    if (r.recheck && r.run_status !== "running") {
      // One look each: a queued or held row runs the step when it is worked; done, waiting and error rows are queued.
      clear.push(r.row_id);
      clearAt.push(r.recheck_at);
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
  const { rows: split } = await tx((c) => c.query(SPLIT_ROWS, [tags, DUPLICATE_COLUMN, SEARCH_COLUMNS]), true);
  for (const r of split) {
    if (!queue.has(r.row_id)) out.split++;
    queue.add(r.row_id);
  }
  // The street rule's base look on its own, in one read-only transaction (BASES, then the bases' reads): a failed one (an
  // error, its statement timeout) never stops the repairs above (takeovers, rechecks, splits), which are queued below all
  // the same. The lists are read first, on the pool, as a claim reads them (keyLists keeps them a while).
  /**
   * Where the next look starts, put in basesAfter only once the writes below are in; undefined after a failed look,
   * which leaves basesAfter as it was.
   * @type {{ tag: string, key: string } | null | undefined}
   */
  let next;
  try {
    const lists = await keyLists(db);
    const look = await tx((c) => basesToQueue(c, { tags, limit, window, after: basesAfter, lists }), true);
    next = look.next;
    out.bases = look.looked;
    for (const holder of look.holders) {
      if (queue.has(holder)) continue;
      queue.add(holder);
      out.why.base = (out.why.base ?? 0) + 1;
    }
  } catch (e) {
    out.baseError = msg(e);
  }
  // The writes in one transaction, the requeue first and then the rechecks' clear (so the marks stay locked only for the
  // clear's moment): the requeue and the clear are written together or not at all (a requeue the server stops at the
  // statement timeout clears no recheck, a clear it stops undoes the requeue), and where the next look starts moves only
  // once they are in (a failed write loses none of the holders a look found). The clear empties only a mark whose
  // recheck_at is still the very one SWEEP read (equal to it as read, text to the microsecond), so a recheck written
  // after that read stays for the next sweep, whatever wrote it (a claim, a reviewer's split through requeueRows) and
  // even when its transaction began before the read (now() is the transaction's start, so that recheck can be older
  // than the one read, and "at most the one read" would empty it); only a transaction begun in the very microsecond of
  // the one that wrote the value read would write that value again. A failure throws with neither of the two written
  // (the marks of deleted rows were dropped above, in a transaction of their own): the next sweep finds the same rows
  // again. This order can, rarely, deadlock with a claim that locks its own mark and then requeues another row (the
  // sweep holding that row, waiting for the mark): PostgreSQL aborts one side, a sweep that loses is logged and redone
  // at the next sweep with where the next look starts kept, and a claim that loses errors and is retried; the earlier
  // order, the clear first, had the mirror-image risk with requeueRows.
  if (clear.length || queue.size) {
    const w = await tx(async (c) => {
      const rq = queue.size
        ? await c.query(
          `WITH q AS (UPDATE enrich_rows SET ${REQUEUE} WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting', 'error') RETURNING 1)
       SELECT count(*)::int AS n FROM q`,
          [[...queue]]
        )
        : null;
      const cl = clear.length
        ? await c.query(
          `UPDATE enrich_company_duplicates d SET recheck_at = NULL
             FROM unnest($1::bigint[], $2::timestamptz[]) AS r(row_id, read_at)
            WHERE d.row_id = r.row_id AND d.recheck_at = r.read_at`,
          [clear, clearAt]
        )
        : null;
      return { cleared: cl?.rowCount ?? 0, queued: rq?.rows[0].n ?? 0 };
    });
    out.cleared = w.cleared;
    out.queued = w.queued;
  }
  if (next !== undefined) basesAfter = next;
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

// The own row of the key or of one of its street records whose general email search holds an answer taken from a row
// (C7's reused_search marker: a taken answer, or a first search that stepped aside for one). $1 the client, $2 the key,
// $3 the row, $4 the searches' columns.
const TOOK_FROM = `
  SELECT DISTINCT r.row_id::text AS row_id
    FROM enrich_company_records r
    JOIN enrich_cells v ON v.row_id = r.row_id AND v.column_key = ANY($4::text[])
   WHERE r.client_tag = $1::text AND (r.key = $2::text OR (r.key >= ($2::text || '|a') AND r.key < ($2::text || '|b')))
     AND r.row_id <> $3::bigint AND v.value -> 'reused_search' ->> 'row' = $3::text`;

/**
 * A reviewer's "not the same company" (enrich_company_splits): the whole key
 * (rowId 0, every row its own company) or one row taken out of it. Written once
 * (a second call changes nothing). The rows it concerns are queued so each
 * keys itself again (the own rows and the duplicates of the key and of its
 * street records for a whole key; the row alone otherwise; a split names a
 * base, never a street record), and this process's lists are read again; other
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
      WHERE r.client_tag = $1::text AND (r.key = $2::text OR (r.key >= ($2::text || '|a') AND r.key < ($2::text || '|b')))
        AND ($3::bigint = 0 OR r.row_id = $3::bigint)
     UNION
     SELECT d.row_id::text FROM enrich_company_duplicates d
      WHERE d.client_tag = $1::text AND (d.key = $2::text OR (d.key >= ($2::text || '|a') AND d.key < ($2::text || '|b')))
        AND ($3::bigint = 0 OR d.row_id = $3::bigint)`,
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
