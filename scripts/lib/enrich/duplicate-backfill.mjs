// Today's duplicates (C6, migration 164, build stage 7), under the street rule
// (option B, the owner's decision of 2026-12-18: rows at two or more different
// streets are different companies, unless rows at those streets share a
// website of their own: the website refinement, 2026-12-18/19): the rows of every client's Companies
// (pipeline) table already worked before the "Duplicate of" step was switched
// on, grouped into companies and marked as the step would mark them.
// scripts/mark-duplicate-companies.mjs is its command; this module holds the
// rules, so the tests run them on their own. The street rule itself (the
// street key, the record keys, the decision, the plan of one base) is
// company-street.mjs's, the same module the live claim decides with.
//
// The scan (scanRows): every worked row (enrich_companies, companies_v2),
// paged by row id, with its row status, its domain input cell (the key's site
// is the input domain, as the step reads it), its office cell (the street is
// the chosen office's, office.office.street, as the step's street input reads
// it; never enrich_companies.address), its Outcome and "Duplicate of" cells and
// its mark (enrich_company_duplicates). Each row is keyed in JS by companyKeyOf
// with the lists the worker uses (keyLists: the shared sites, a reviewer's
// splits), its street by streetKey and its website by siteKeyOf (its domain
// input cleaned as the key's site is, "" for none or a shared site), so there
// is no SQL copy of any rule.
// Rows not worked yet are left to the live step, and so is a row whose office
// cell is not done (its street is not known; for a row with no city or state,
// whether it has a place: its summary may be a failed pass's). A row in its first pass has no
// summary until the pass ends (the worker writes it then), so the scan never
// sees it, though its live claim may already hold a record: see "bases".
//
// The plan (planClient, pure; one client at a time, since keys never cross
// clients), the live step's rules applied to the rows as they are:
//   bases     the rows of one unsplit n1 or s1 key (a name, or a website, in a
//             town: the base K) are planned together (planBase): the streets
//             with a row that passes the client's rules are live, two of them
//             one company when passing rows at them share a website of their
//             own (a company is a connected component of the live streets; its
//             records K|a<street key>, one a street, all on its own row), every
//             row of K at its streets in it, passing or not; a row with no
//             street joins the base's only company, and with none or two or more
//             the rows with no street are a company of their own (record K),
//             worked only when one of them passes; a row that fails at a street
//             no passing row has is in no company (free: never marked). A
//             company's own row is one of its records' holders already (a live
//             or earlier claim wins: of those still members that pass, are not
//             in error and hold a record that passes, the first by the order
//             below), else, of the passing members, one not in error first, then
//             a done one (a row waiting, queued or running has paid steps still
//             to run: as the own row they would run, as a duplicate they are
//             skipped), the listed one first (so as little as possible is
//             unlisted), then the lowest row id. A street company with rows with
//             no street holds K too. Every other member is marked under its own
//             street's record (a row with no street under K). A base is left whole to the live
//             step, which decides it when that row is worked (the catch-up and
//             the next run look again), while a record of it is held by a row
//             whose office cell is not done, by a row the scan did not see (in
//             its first pass: the live claim gave it the record), or by a row
//             queued or being worked (its summary is its last pass's), and
//             while the plan would give a company to a row being worked (its
//             claim may have run already in this pass, on what it is now). So
//             a live claim the scan cannot judge always wins.
//   self-check every planned row of a base that is not in error is decided again
//             by decideBase against the planned records and marks: it must
//             write nothing, keep the planned records and give the planned mark,
//             else the base is left to the live step (expected never).
//   splits    a split row (<key>|r<row id>, a reviewer's) is a company of its
//             own, as before; the street is not read. The no-place rows grouped
//             on an ns1 key take their own row by the same order as a base's
//             companies (not in error, done, listed, lowest id).
//   rule 4    a row with no city or state joins the oldest company record of
//             the same name and website, in its state when it has one, as the
//             live lookup orders them: the record's claim time (the backfill's
//             own claims all carry the time its claim step started), then the
//             holder's row id, then the key, never a split key or a key split
//             for this row, never a holder in error, among the first 200 records,
//             over the records as the claims will leave them. It is marked under
//             the base's bare key K when the record's holder holds K, else under
//             the record's own key, and only while its office cell is done with
//             no city or no state (the base's reads tell a rule-4 row's mark by
//             that cell: company-records.mjs BASE_ROW_MARK). Else it groups with
//             the other no-place rows on its ns1 key, as before.
//   marks     every other row of a company with an own row, when it is done,
//             waiting or in error. Queued, running and held rows are left to the
//             live step (they run it when they are worked). A row already marked
//             the same way is not written again, so a second run changes
//             nothing. A row marked earlier that the plan no longer marks (a
//             split, a key or street that changed, a row now free) is queued, so
//             the live step looks again.
//   claims    each base's records as the plan has them, written before the
//             switch goes on, base by base under the base's lock (the live
//             claim's): the base's records read again first, and a base whose
//             records changed since the scan left to the live step and the
//             catch-up; then the records the plan drops, then new ones (ON
//             CONFLICT DO NOTHING) and holders replaced by compare-and-set. A
//             record whose holder's row is deleted is replaced the same way,
//             and that row's recorded general email answers (C7) go to the new
//             holder in the same transaction, as the live claim gives them
//             (company-records.mjs moveGoneRowAnswers: a deleted row has no own
//             row, so they would never be taken again); a deleted holder's
//             record the plan does not keep is dropped, and one of a base or
//             key the plan does not write is left to the live step. The other
//             keys (split rows, rows with no city or state) as before: a record
//             whose holder is no longer its key's own row is replaced (a
//             deleted holder's answers with it), or dropped when the group has
//             no passing row any more; a record held by a row the plan marks is
//             given up.
//
// A mark writes, in one short transaction per page (the page's bases locked as
// the live claim locks them, then its rows locked FOR UPDATE SKIP LOCKED, done,
// waiting or error only; each row keyed again and its street read again first;
// a street mark is written only when the row's decision on its base as it is
// now, decideBase, is that very duplicate and changes nothing, so a row or a
// base that changed since the scan is left to the live step; the marks of rows
// with no city or state as before, a mark under a base's record only while the
// row's office cell is still done with no city or no state):
//   - the "Duplicate of" cell: done, { row_id, key, rule, was, marked } (key: the
//     record key), "Duplicate of row N", its note naming the own row, why they
//     are one company (the street rule's words) and the outcome it had before
//     ("was" is the Outcome cell's answer, for --undo; on a row marked before,
//     whose Outcome cell already reads "Duplicate of another row", the was its
//     "Duplicate of" cell kept; the live step keeps was and marked while the own
//     row and key stay the same). A row whose Outcome reads "Duplicate of
//     another row" with no was kept (the live step marked it first) is marked
//     with neither was nor marked and a note that says so: its outcome before
//     the check is not known, so --undo queues it, as it queues the live step's;
//   - the Outcome cell, "Duplicate of another row", only on a done row that
//     passes the client's rules and is not on the never-contact list (the line
//     comes after the client's rules, so any other duplicate keeps its reason);
//   - its mark (enrich_company_duplicates) and enrich_companies.duplicate_of;
//   - its contacts (build stage 10): each General and People row's summary
//     found under it is put under the own row (enrich_contacts.company_row_id,
//     moved_from the duplicate: followOwnRows), so the own row is listed and
//     promoted with them and the duplicate's counts drop to 0.
// The locks (the bases' and the rows') are held for those decisions and writes
// only, a few statements: a live claim of those bases waits at most 5 s for its
// lock, and the relists, one statement a row, would hold them for seconds from
// a machine far from the database. After the page's commit, on the pool, each
// tried again on a transient failure: the marked rows' contacts are followed
// once more (a contact the worker wrote while the page's transaction held its
// row may have landed under that row; projectContact also reads the marks again
// after its write); relist(row) on each marked row that passes (a done row with
// its outcome as its base, a waiting or error row showing its status until it
// is worked again; never listed: a duplicate is never wanted) and on any other
// marked row whose contacts moved, so its counts are right; then the rows other
// than the marked ones that lost contacts; then the own rows that gained
// contacts or waited "Listed under another row"; then each listing key a listed
// duplicate gave up (relistFreedKey). Nothing is deleted: rows, cells,
// contacts, General and People rows and leads all stay.
//
// The listings are checked last, after the catch-up (repairListing; --undo
// too): a run stopped between a page's commit and its relists (Ctrl-C, a
// crash, a lost connection) left rows listed, or counted, as before, and the
// next run finds those rows marked already, so it would never relist them. It
// relists every Companies row of the clients whose listing no longer matches
// its contacts or its mark (a duplicate still listed; counts that are not its
// contacts'; a done row whose Outcome cell and shown outcome disagree about
// "Duplicate of another row"; never a row queued or being worked, whose pass
// ends with its own relist), then offers each listing key no row lists to the
// rows waiting "Listed under another row" on it. On rows that agree it writes
// nothing. Those are every such row of the clients, not only rows the run
// touched (a relist may list a row that qualifies), so the dry run counts them,
// read only, the same way (listingCheckDryRun: the re-review's NF4).
//
// --undo switches the check off, puts each untouched mark of the backfill's
// back (the Outcome cell's answer and the relist base: no row is queued, so
// nothing is paid), moves every contact the marks moved back under the row it
// was found under (enrich_contacts.moved_from: exactly where it was), clears
// the marks and records of the clients (street records too), and queues the
// rows the live step marked (done or waiting), which then work as before the
// switch and may pay. It also queues each company's own row whose general
// email search holds another row's answer (C7 copies one only while the check
// is on): with the check off a row keeps only its own answers, so it then
// searches for itself and may pay.
//
// The review file (reviewSample, reviewCsv): 55 companies of two or more rows
// on a fixed seed, over-sampling the riskiest of the street rule's merges
// (should-fix d): streets joined into one company by a website of their own
// (5: a chain's branches in one town would be joined so, the owner's first
// call), a street company joined by rows with no street, with two or
// more websites of their own (10, half with two or more listed rows when there
// are), a company with no street where the name has two or more companies (5),
// one street with two or more websites (5), names made only of generic words
// (5), rows with no city or state matched by name and website (5), then mixed
// sources, same-street pairs and the sizes (3 to 5, 6 to 20 and over 20 rows).
// Each line is one row of a company, with its street and street key, the
// company's record key ("company"), its streets and websites ("company_streets",
// "company_websites") and a blank "your_verdict": "no" takes that
// row out of its base (a row split), "all different" takes every row of that
// company out (a row split each, never a split of the whole key), so the claim,
// this backfill and C7 all read them through companyKeyOf (enrich_company_splits).
// parseVerdicts reads them back for --apply --verdicts, and refuses a file
// drawn before the street rule (it has no "company" column). Each verdict
// carries its line's company and street key: a verdict is written only while
// its row is still in that base at the street the reviewer saw (a row that has
// moved to another street since is another company now, never compared with
// it), and the command reads only the lines of its --client clients.
//
// SET LOCAL only, never a session SET. Reads run in read-only transactions.

import { companyKeyOf, isSplit, keyName, noPlaceRange, parseCompanyKey, siteProblem } from "./company-key.mjs";
import { countSharedSites, keyLists, refreshSharedSites, resetKeyListsCache } from "./company-key-lists.mjs";
import { addCompanySplit, BASE_LOCK_SPACE, DUPLICATE_COLUMN, moveGoneRowAnswers, noPlaceOffice, readBaseSnapshots, savedRowId } from "./company-records.mjs";
import { checkPlan, decideBase, markShort, parseRecordKey, planBase, siteKeyOf, streetKey } from "./company-street.mjs";
import { DUPLICATE_ROW_OUTCOME } from "./company-template-v2.mjs";
import { bareDomain } from "./domain.mjs";
import { inTransaction, readOnly, transient } from "./bulk-write.mjs";
import { followOwnRows, LISTED_WORDS, relist, relistFreedKey, relistLeft } from "./project-contacts.mjs";
import { FIRST_SEARCH, SECOND_SEARCH } from "./search-ledger.mjs";
import { normTag } from "./settings.mjs";

/** Rows the scan reads a page, and marks a page writes. */
export const SCAN_PAGE = 5_000;
export const MARK_PAGE = 200;
/** The bases whose records one claim transaction writes, under their locks. */
export const CLAIM_BASES = 200;
/** The review file's size and its fixed seed. */
export const REVIEW_SIZE = 55;
export const REVIEW_SEED = 20_261_217;
/** A client's name in this many towns or more is a chain's. */
export const CHAIN_TOWNS = 3;
/** The live rule-4 lookup reads this many candidates at most (company-records.mjs ownRowByNameAndSite). */
const NO_PLACE_CANDIDATES = 200;
/** The statuses a mark is written on: a row being worked, waiting its turn or held is left to the live step. */
const MARKABLE = new Set(["done", "waiting", "error"]);
/** A row queued or being worked: its summary is its last pass's, and its claim may run (or have run) on what it is now. */
const BEING_WORKED = new Set(["queued", "running"]);
/** The backfill's note starts so: --undo tells its untouched marks by it. */
export const BACKFILL_NOTE = "Marked on ";
/** What the "Duplicate of" step shows with the switch off (the engine's words). */
export const SWITCHED_OFF_NOTE = "Switched off: company_duplicates";
/** A review file without the "company" column was drawn before the street rule: its verdicts are never read. */
export const PRE_RULE_FILE = 'the file was drawn before the street rule; draw a new review file (it has no "company" column, so its groups are the 12-16 rule\'s)';

/** Words a name made only of is generic (the review file's sampling only, never the key). */
export const GENERIC_WORDS = Object.freeze(new Set((
  "a an and the of at in on for co company companies inc llc ltd corp corporation group firm services service center centre " +
  "office offices atm bank pharmacy drugstore drug store stores shop shops market supermarket grocery mart express depot supply " +
  "dentist dentists dental dentistry orthodontics orthodontist clinic clinics medical health wellness care urgent family hospital " +
  "chiropractic chiropractor physical therapy eye optometry optical vision vet veterinary animal pet pets " +
  "salon spa nails nail barber barbershop hair beauty tattoo gym fitness yoga parking garage lot storage self warehouse " +
  "school preschool daycare academy institute college university library church club community park plaza mall building tower suites " +
  "restaurant cafe coffee bar grill pizza deli bakery kitchen food foods liquor wine convenience hotel motel inn " +
  "laundromat laundry cleaners cleaning janitorial maintenance gas station car wash carwash auto repair tire tires lube oil body " +
  "collision towing plumbing electric electrical hvac heating cooling roofing construction contractor contractors landscaping lawn " +
  "moving movers rental rentals pawn check cashing loan loans credit union tax accounting notary insurance realty real estate law " +
  "lawyer lawyers attorney attorneys apartments apartment homes home house management property properties studio studios post usps"
).split(" ")));

/** A mark of a row with no city or state, in a few words (the street rule's marks say theirs with markShort). */
const NO_PLACE_SHORT = "same name and website; no city or state";

const text = (v) => (v == null ? "" : String(v));
const byNumber = (/** @type {{ n: number }} */ a, /** @type {{ n: number }} */ b) => a.n - b.n;
const byText = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);
const interned = new Map();
/** One copy of each repeated text (tags, statuses, outcomes, sources), so a large scan stays small. */
const intern = (/** @type {string | null} */ s) => {
  if (s == null) return null;
  const hit = interned.get(s);
  if (hit !== undefined) return hit;
  interned.set(s, s);
  return s;
};

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {import("./company-key.mjs").KeyLists} KeyLists
 * @typedef {{ id: string, n: number, tag: string, tableId: string, company: string | null, city: string | null,
 *   state: string | null, key: string | null, rule: "n1" | "s1" | "ns1" | null, split: boolean, name: string, site: string | null,
 *   inputSite: string | null, ownSite: string | null, website: string, st: string | null, src: string | null, passes: boolean, nc: boolean,
 *   listed: boolean, outcome: string | null, listingKey: string | null, dupOf: string | null, status: string,
 *   ownOutcome: string | null, dupCell: { status: string, rowId: string | null, key: string | null, untouched: boolean } | null,
 *   mark: { key: string, holder: string } | null }} Row
 *   n: the row id as a number (ordering); key, rule: its company key (null: none); split: the key is a reviewer's split
 *   (<base>|r<row id>); site: the key's site (rule 2 and 4); inputSite: its domain input's bare domain (the live rule-4
 *   lookup compares a holder's); ownSite: its website when it is its own (not shared), for the review's counts; website:
 *   its website as the street rule joins streets by it (siteKeyOf of its domain input, "" for none or shared); st: its
 *   street key (streetKey of its done office cell's street, with its key's state; "" for no street), null while the
 *   office cell is not done; dupCell: the "Duplicate of" cell (untouched: still the backfill's own mark)
 * @typedef {{ row_id: string, passes: boolean, at: number, gone?: boolean }} Rec  a company record (at: claimed_at in ms;
 *   gone: its holder's row is deleted)
 * @typedef {{ row: Row, key: string, holder: string, rule: "n1" | "s1" | "ns1", matched: "key" | "name_and_site", rowKey: string,
 *   base: string | null, company: string }} Mark
 *   key: the record it is marked under; rowKey: the row's own key when planned; base: the base of a street mark (decided
 *   again when written), null for the marks of rows with no city or state; company: its company's record key
 * @typedef {{ key: string, company: string, rule: "n1" | "s1" | "ns1", own: Row, dups: Row[], matched: Row[], kind: "placed" | "no_place",
 *   street: string, streets: number, companyStreets: string[], companySites: string[], noStreetRows: number, sites: number, srcs: number,
 *   listedRows: number, chain: boolean, generic: boolean, risky: boolean }} MergeGroup
 *   one planned company of two or more rows. key: its base (the review file's "key", what a verdict splits); company: its
 *   record key (its first street's K|a<street>, K, or an ns1 key); street: its first street's key ("" for none); streets:
 *   the base's street companies; companyStreets: its streets (two or more: joined by a website); companySites: the
 *   websites at its streets (the street rule's); noStreetRows: its rows with no street; risky: two or more websites of
 *   their own, or two or more streets joined by a website
 * @typedef {{ clientTag: string, key: string, rowId: string, line: number, match: string, why?: "no" | "all different", company?: string,
 *   street?: string }} Verdict
 *   a reviewer's row split from a review file's line: key the base it takes the row out of; company the line's company
 *   (its record key); street the line's street key (the row's street as the reviewer saw it, "" for none)
 * @typedef {{ key: string, row: string, replace: string | null, gone?: boolean }} Claim
 *   a record claimed for row (replace: the holder it is taken from by compare-and-set, null for a new record; gone: that
 *   holder's row is deleted, so its recorded general email answers go to row in the same transaction)
 * @typedef {{ base: string, seen: Array<{ key: string, holder: string, passes: boolean, gone: boolean }>,
 *   claims: Claim[], releases: Array<{ key: string, holder: string }> }} BaseWrite
 *   one base's records as the plan writes them; seen: its records as the scan read them, a deleted holder's included (a
 *   base whose records are no longer these is left)
 */

// ── The scan ────────────────────────────────────────────────────────────────

const SCAN_SQL = `
  SELECT e.row_id::text AS id, e.client_tag AS tag, e.table_id::text AS table_id, e.company, e.city, e.state, e.address,
         e.domain, e.source, coalesce(e.passes, false) AS passes, coalesce(e.never_contact, false) AS never_contact,
         coalesce(e.listed, false) AS listed, e.outcome, e.company_key AS listing_key, e.duplicate_of::text AS dup_of, r.run_status,
         (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input,
         (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'company_outcome' AND c.status = 'done') AS own_outcome,
         (SELECT jsonb_build_object('status', c.status, 'value', c.value, 'note', c.note) FROM enrich_cells c
           WHERE c.row_id = e.row_id AND c.column_key = '${DUPLICATE_COLUMN}') AS dup_cell,
         o.status AS office_status, o.value #>> '{office,street}' AS office_street,
         d.key AS mark_key, d.holder_row_id::text AS mark_holder
    FROM enrich_companies e
    JOIN enrich_rows r ON r.id = e.row_id
    LEFT JOIN enrich_cells o ON o.row_id = e.row_id AND o.column_key = 'office'
    LEFT JOIN enrich_company_duplicates d ON d.row_id = e.row_id
   WHERE e.row_id > $1::bigint AND e.template = 'companies_v2' AND ($3::text[] IS NULL OR e.client_tag = ANY($3::text[]))
   ORDER BY e.row_id
   LIMIT $2`;

/**
 * One scanned row, keyed and kept small.
 *
 * @param {any} r  a SCAN_SQL row
 * @param {KeyLists} lists
 * @returns {Row}
 */
export function rowOf(r, lists) {
  const k = companyKeyOf({ company: r.company, city: r.city, state: r.state, domain: r.domain_input, clientTag: r.tag, rowId: r.id }, lists);
  const cell = r.dup_cell && typeof r.dup_cell === "object" ? r.dup_cell : null;
  const v = cell?.value && typeof cell.value === "object" ? cell.value : null;
  const own = bareDomain(r.domain);
  return {
    id: String(r.id), n: Number(r.id), tag: /** @type {string} */ (intern(r.tag)), tableId: /** @type {string} */ (intern(r.table_id)),
    company: r.company ?? null, city: r.city ?? null, state: r.state ?? null,
    key: k?.key ?? null, rule: k?.rule ?? null, split: k?.split === true, name: k?.name ?? keyName(r.company), site: k?.site ?? null,
    inputSite: bareDomain(r.domain_input), ownSite: own && siteProblem(own, lists) === null ? own : null, website: siteKeyOf(r.domain_input, lists),
    // The street as the live step's street input reads it: the done office cell's, folded with the key's state.
    st: r.office_status === "done" ? streetKey(r.office_street, { state: k?.state ?? null }) : null,
    src: intern(r.source ?? null), passes: r.passes === true, nc: r.never_contact === true, listed: r.listed === true,
    outcome: intern(r.outcome ?? null), listingKey: r.listing_key ?? null, dupOf: r.dup_of ?? null,
    status: /** @type {string} */ (intern(r.run_status)), ownOutcome: intern(r.own_outcome ?? null),
    dupCell: cell
      ? {
          status: String(cell.status), rowId: savedRowId(v?.row_id), key: typeof v?.key === "string" ? v.key : null,
          untouched: cell.status === "done" && typeof v?.marked === "string" && text(cell.note).startsWith(BACKFILL_NOTE),
        }
      : null,
    mark: r.mark_key ? { key: r.mark_key, holder: String(r.mark_holder) } : null,
  };
}

/**
 * Every worked row of the clients (all when tags is null), paged by row id,
 * each page in a read-only transaction, keyed as it is read.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null, lists: KeyLists, pageRows?: number, onPage?: (n: number) => void }} opts
 * @returns {Promise<Map<string, Row[]>>}  by client tag, in row id order
 */
export async function scanRows(pool, { tags = null, lists, pageRows = SCAN_PAGE, onPage }) {
  /** @type {Map<string, Row[]>} */
  const out = new Map();
  let after = "0";
  let read = 0;
  for (;;) {
    const rows = await readOnly(pool, (c) => c.query(SCAN_SQL, [after, pageRows, tags?.length ? tags : null]).then((r) => r.rows));
    for (const r of rows) {
      const row = rowOf(r, lists);
      const list = out.get(row.tag);
      if (list) list.push(row);
      else out.set(row.tag, [row]);
    }
    read += rows.length;
    onPage?.(read);
    if (rows.length < pageRows) break;
    after = rows[rows.length - 1].id;
  }
  return out;
}

/**
 * The company records of the clients (all when tags is null), by client
 * (gone: the holder's row is deleted; the plan takes such a record over by
 * compare-and-set, with that row's answers, or drops it, or leaves it).
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null }} [opts]
 * @returns {Promise<Map<string, Map<string, Rec>>>}
 */
export async function readRecords(pool, { tags = null } = {}) {
  const rows = await readOnly(pool, (c) =>
    c.query(
      `SELECT r.client_tag, r.key, r.row_id::text AS row_id, r.passes, (extract(epoch FROM r.claimed_at) * 1000)::float8 AS at, x.id IS NULL AS gone
         FROM enrich_company_records r LEFT JOIN enrich_rows x ON x.id = r.row_id
        WHERE $1::text[] IS NULL OR r.client_tag = ANY($1::text[])`,
      [tags?.length ? tags : null]
    ).then((r) => r.rows)
  );
  /** @type {Map<string, Map<string, Rec>>} */
  const out = new Map();
  for (const r of rows) {
    let m = out.get(r.client_tag);
    if (!m) out.set(r.client_tag, (m = new Map()));
    m.set(r.key, { row_id: r.row_id, passes: r.passes === true, at: Number(r.at), gone: r.gone === true });
  }
  return out;
}

/**
 * The lists for the dry run: the worker's (keyLists), with the shared sites
 * counted now as --apply's refresh would count them, written nowhere.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @returns {Promise<KeyLists & { sharedCounted: number }>}
 */
export async function dryRunLists(pool) {
  const base = await keyLists(pool);
  const counted = await readOnly(pool, (c) => countSharedSites(c));
  return { ...base, shared: new Set(counted.domains), sharedCounted: counted.domains.length };
}

// ── The plan (pure) ─────────────────────────────────────────────────────────

/** A name made only of generic words, or of 4 characters or fewer. */
export function genericName(/** @type {unknown} */ company) {
  const words = text(company).normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const cleaned = words.join("");
  return Boolean(cleaned) && (cleaned.length <= 4 || words.every((w) => GENERIC_WORDS.has(w)));
}

/**
 * The own row's order among a split or ns1 group's passing rows, as planBase orders a base's (company-street.mjs): not in
 * error, then done (a row waiting, queued or running has paid steps still to run: as the own row they would run, as a
 * duplicate they are skipped, so a done row that has paid already is preferred), then listed, then the lowest id.
 */
function ownOrder(/** @type {Row} */ a, /** @type {Row} */ b) {
  return (a.status === "error" ? 1 : 0) - (b.status === "error" ? 1 : 0) || (a.status === "done" ? 0 : 1) - (b.status === "done" ? 0 : 1) ||
    (a.listed ? 0 : 1) - (b.listed ? 0 : 1) || a.n - b.n;
}

/** A base's key in the record key's space: the base of a street record or of a bare unsplit n1 or s1 key, else null. */
function baseOfRecord(/** @type {string} */ key) {
  const p = parseRecordKey(key);
  return p && (p.rule === "n1" || p.rule === "s1") && !p.splitRow ? p.base : null;
}

/**
 * One client's plan (see the top of this file). Pure: the rows as scanned,
 * the client's company records, the lists the rows were keyed with, and the
 * time the claims will carry.
 *
 * @param {{ tag: string, rows: Row[], records?: Map<string, Rec> | null, lists: KeyLists | null, claimAt: number }} p
 */
export function planClient({ tag, rows, records = null, lists, claimAt }) {
  const recs = records ?? new Map();
  /** @type {Map<string, Row>} */
  const byId = new Map(rows.map((r) => [r.id, r]));
  /** @type {Map<string, { key: string, rule: "n1" | "s1" | "ns1", rows: Row[] }>} the split rows and the no-place rows, by key */
  const groups = new Map();
  const add = (/** @type {Row} */ r) => {
    const g = groups.get(/** @type {string} */ (r.key));
    if (g) g.rows.push(r);
    else groups.set(/** @type {string} */ (r.key), { key: /** @type {string} */ (r.key), rule: /** @type {any} */ (r.rule), rows: [r] });
  };
  /** @type {Map<string, Row[]>} the unsplit n1 and s1 rows whose street is known, by base */
  const byBase = new Map();
  let noKey = 0;
  let noOffice = 0;
  /** @type {Row[]} */
  const noPlace = [];
  for (const r of rows) {
    if (!r.key) noKey++;
    // A row with no city or state whose office cell is not done is left to the live step too: whether it has a place is
    // not known (its summary may be a failed pass's), and its mark must stand beside the done office cell the base's
    // reads tell a rule-4 row by (company-records.mjs BASE_ROW_MARK, the review's NF1).
    else if (r.rule === "ns1") {
      if (r.st === null) noOffice++;
      else noPlace.push(r);
    } else if (r.split) add(r);
    else if (r.st === null) noOffice++;
    else {
      const list = byBase.get(r.key);
      if (list) list.push(r);
      else byBase.set(r.key, [r]);
    }
  }

  // The records as they stand, a base's (K and its street records) by base, the other keys' by key; a deleted holder's
  // apart (gone: the plan takes such a record over by compare-and-set, with that row's answers, or drops it).
  /** @type {Map<string, Map<string, Rec>>} */
  const baseRecs = new Map();
  /** @type {Map<string, Map<string, Rec>>} */
  const baseGone = new Map();
  /** @type {Map<string, Rec>} */
  const otherRecs = new Map();
  /** @type {Map<string, Rec>} */
  const otherGone = new Map();
  for (const [key, rec] of recs) {
    const base = baseOfRecord(key);
    if (!base) (rec.gone ? otherGone : otherRecs).set(key, rec);
    else {
      const into = rec.gone ? baseGone : baseRecs;
      const m = into.get(base);
      if (m) m.set(key, rec);
      else into.set(base, new Map([[key, rec]]));
    }
  }
  /** A base's records as the scan read them, a deleted holder's included (writeClaims compares them with the base now). */
  const seenOf = (/** @type {string} */ base) =>
    [...(baseRecs.get(base) ?? []), ...(baseGone.get(base) ?? [])].map(([key, rec]) => ({ key, holder: rec.row_id, passes: rec.passes, gone: rec.gone === true }));
  // A record the scan can't judge (the review's C-01): its holder was not scanned (a row in its first pass has no summary
  // until the pass ends, though its live claim holds the record) or is queued or being worked (its summary is its last
  // pass's). Its live claim wins: what holds such a record is left to the live step.
  const unseenHolder = (/** @type {Rec} */ rec) => {
    const h = byId.get(rec.row_id);
    return !h || BEING_WORKED.has(h.status);
  };

  // The bases, each planned by the street rule (planBase) and checked by its decision (checkPlan).
  /** @type {Map<string, { rows: Row[], plan: ReturnType<typeof planBase>, had: Map<string, Rec> }>} */
  const planned = new Map();
  /** @type {Set<string>} the bases left whole to the live step */
  const leftBases = new Set();
  let selfCheck = 0;
  let selfCheckBases = 0;
  let officeHeld = 0;
  /** @type {Set<string>} the bases left whole while a row the scan can't judge holds, or would get, one of their records */
  const busyBaseKeys = new Set();
  for (const [base, brows] of byBase) {
    const had = baseRecs.get(base) ?? new Map();
    // A row of the base whose office cell is not done holds one of its records: its street is not known, so the live step
    // decides the base when that row is worked.
    if ([...had.values()].some((rec) => byId.get(rec.row_id)?.key === base && byId.get(rec.row_id)?.st === null)) {
      officeHeld++;
      leftBases.add(base);
      continue;
    }
    // A row the scan can't judge holds one: dropping or moving that record would hand the company to a row of the scan,
    // queued as no longer a duplicate, which would pay again.
    if ([...had.values()].some(unseenHolder)) {
      busyBaseKeys.add(base);
      leftBases.add(base);
      continue;
    }
    const planRows = brows.map((r) => ({ id: r.id, key: base, st: /** @type {string} */ (r.st), website: r.website, passes: r.passes, status: r.status, listed: r.listed }));
    const plan = planBase(planRows, had);
    // The plan gives a company to a row being worked (none of the base's records is its: it would get a new one): its
    // claim may have run already in this pass, on what it is now, which the record would not follow (a row that ends
    // the pass failing would hold a record that says it passes).
    if (plan.companies.some((c) => byId.get(c.own)?.status === "running")) {
      busyBaseKeys.add(base);
      leftBases.add(base);
      continue;
    }
    const bad = checkPlan(planRows, plan);
    if (bad.length) {
      selfCheck += bad.length;
      selfCheckBases++;
      leftBases.add(base);
      continue;
    }
    planned.set(base, { rows: brows, plan, had });
  }
  /** @type {Map<string, string>} each planned row's company (its record key) */
  const companyOfRow = new Map();
  for (const { plan } of planned.values()) for (const c of plan.companies) for (const id of c.members) companyOfRow.set(id, c.key);

  // A base with records and no planned row (its rows moved, were split or are gone): a record whose holder is a row of
  // another key now is dropped; the rest (a row of this base whose office cell is not done) stay as they are, and so
  // does the whole base while a row the scan can't judge holds one of them. A deleted holder's record stays (the live
  // step takes it over, with that row's answers, when a row of the base is worked).
  /** @type {BaseWrite[]} */
  const baseWrites = [];
  /** @type {Map<string, Map<string, Rec>>} the records that stay, of the bases not planned */
  const staying = new Map();
  for (const [base, had] of baseRecs) {
    if (planned.has(base)) continue;
    if (leftBases.has(base) || [...had.values()].some(unseenHolder)) {
      staying.set(base, had);
      continue;
    }
    /** @type {BaseWrite} */
    const w = { base, seen: seenOf(base), claims: [], releases: [] };
    const kept = new Map();
    for (const [key, rec] of had) {
      const h = byId.get(rec.row_id);
      if (h && h.key !== base) w.releases.push({ key, holder: rec.row_id });
      else kept.set(key, rec);
    }
    if (w.releases.length) baseWrites.push(w);
    if (kept.size) staying.set(base, kept);
  }

  // The split rows' own rows (the no-place rows' come after rule 4): as before, but a key a row the scan can't judge holds,
  // or that would go to a row being worked, is left to the live step (left), as a base is.
  /** @type {Map<string, { own: Row | null, rec: Rec | null, at: number, left?: boolean }>} */
  const owns = new Map();
  let busyKeys = 0;
  const choose = (/** @type {{ key: string, rows: Row[] }} */ g) => {
    const rec = otherRecs.get(g.key) ?? null;
    if (rec && unseenHolder(rec)) {
      owns.set(g.key, { own: null, rec, at: rec.at, left: true });
      busyKeys++;
      return;
    }
    const holder = rec ? byId.get(rec.row_id) : undefined;
    if (rec && holder && holder.key === g.key && holder.passes) {
      owns.set(g.key, { own: holder, rec, at: rec.at });
      return;
    }
    const own = g.rows.filter((r) => r.passes).sort(ownOrder)[0] ?? null;
    if (own?.status === "running") {
      owns.set(g.key, { own: null, rec, at: claimAt, left: true });
      busyKeys++;
      return;
    }
    owns.set(g.key, { own, rec, at: claimAt });
  };
  for (const g of groups.values()) choose(g);

  // Rule 4: a no-place row joins the oldest rule-1 company record (by claim time, then holder id, then key) with the same
  // name and website, over the records as the claims will leave them. They are kept by name, each name's in that order,
  // so a row reads only its own name's. markKey: the bare base key when the record's holder holds it too.
  /** @type {Map<string, Array<{ key: string, base: string, holder: Row, at: number, markKey: string, company: string }>>} */
  const ownByName = new Map();
  const candidate = (/** @type {string} */ key, /** @type {string} */ base, /** @type {Row | undefined} */ holder, /** @type {number} */ at,
    /** @type {string} */ markKey, /** @type {string} */ company) => {
    const name = parseCompanyKey(base)?.name;
    if (!holder || !name || !base.startsWith("n1|")) return;
    const list = ownByName.get(name);
    const c = { key, base, holder, at, markKey, company };
    if (list) list.push(c);
    else ownByName.set(name, [c]);
  };
  for (const [base, { plan, had }] of planned) {
    const kHolder = plan.records.get(base)?.holder;
    for (const c of plan.companies) {
      for (const key of c.keys) {
        const holder = /** @type {string} */ (plan.records.get(key)?.holder);
        const old = had.get(key);
        candidate(key, base, byId.get(holder), old && old.row_id === holder && old.passes ? old.at : claimAt, kHolder === holder ? base : key, c.key);
      }
    }
  }
  for (const [base, kept] of staying) {
    const kHolder = kept.get(base)?.row_id;
    for (const [key, rec] of kept) candidate(key, base, byId.get(rec.row_id), rec.at, kHolder === rec.row_id ? base : key, key);
  }
  for (const g of groups.values()) {
    const o = owns.get(g.key);
    if (g.rule === "n1" && o?.own) candidate(g.key, /** @type {string} */ (parseCompanyKey(g.key)?.base), o.own, o.at, g.key, g.key);
  }
  for (const list of ownByName.values()) list.sort((a, b) => a.at - b.at || a.holder.n - b.holder.n || byText(a.key, b.key));
  /** @type {Mark[]} */
  const matched = [];
  for (const r of noPlace) {
    const range = noPlaceRange(r.company, r.state);
    let hit = null;
    if (range && r.site) {
      const firsts = (ownByName.get(r.name) ?? [])
        .filter((o) => o.key.startsWith(range.from) && o.holder.status !== "error" && o.holder.id !== r.id)
        .slice(0, NO_PLACE_CANDIDATES);
      hit = firsts.find((o) => !parseRecordKey(o.key)?.splitRow && !isSplit(lists, tag, o.base, r.id) && o.holder.inputSite === r.site) ?? null;
    }
    if (hit) {
      matched.push({ row: r, key: hit.markKey, holder: hit.holder.id, rule: "ns1", matched: "name_and_site", rowKey: /** @type {string} */ (r.key), base: null,
        company: hit.company });
      companyOfRow.set(r.id, hit.company);
    } else add(r);
  }
  for (const g of groups.values()) if (g.rule === "ns1" && !owns.has(g.key)) choose(g);

  // Claims, and records that no longer stand: each planned base's, key by key, under its lock (writeClaims). A deleted
  // holder's record the plan keeps is taken over by compare-and-set (gone: its answers go with it), else dropped ...
  for (const [base, { plan, had }] of planned) {
    const gone = baseGone.get(base) ?? new Map();
    /** @type {BaseWrite} */
    const w = { base, seen: seenOf(base), claims: [], releases: [] };
    for (const [key, rec] of [...had, ...gone]) if (!plan.records.has(key)) w.releases.push({ key, holder: rec.row_id });
    for (const [key, rec] of plan.records) {
      const old = had.get(key);
      const dead = gone.get(key);
      if (old) {
        if (old.row_id !== rec.holder || !old.passes) w.claims.push({ key, row: rec.holder, replace: old.row_id });
      } else if (dead) w.claims.push({ key, row: rec.holder, replace: dead.row_id, gone: true });
      else w.claims.push({ key, row: rec.holder, replace: null });
    }
    if (w.claims.length || w.releases.length) baseWrites.push(w);
  }
  // ... and the other keys' as before (a deleted holder's record taken over the same way).
  /** @type {Claim[]} */
  const claims = [];
  /** @type {Array<{ key: string, holder: string }>} */
  const releases = [];
  for (const g of groups.values()) {
    const o = /** @type {{ own: Row | null, rec: Rec | null, left?: boolean }} */ (owns.get(g.key));
    if (o.left) continue;
    const dead = o.rec ? null : otherGone.get(g.key) ?? null;
    if (o.own && (!o.rec || o.rec.row_id !== o.own.id)) {
      claims.push(dead ? { key: g.key, row: o.own.id, replace: dead.row_id, gone: true } : { key: g.key, row: o.own.id, replace: o.rec ? o.rec.row_id : null });
    } else if (!o.own && o.rec) releases.push({ key: g.key, holder: o.rec.row_id });
  }
  for (const [key, rec] of otherRecs) {
    if (groups.has(key) || unseenHolder(rec)) continue;
    const holder = byId.get(rec.row_id);
    if (holder && holder.key !== key) releases.push({ key, holder: rec.row_id });
  }

  // Marks.
  /** @type {Mark[]} */
  const marks = [];
  /** @type {Set<string>} */
  const wanted = new Set();
  const left = { queued: 0, running: 0, held: 0 };
  let already = 0;
  const want = (/** @type {Mark} */ m) => {
    wanted.add(m.row.id);
    const r = m.row;
    if (!MARKABLE.has(r.status)) {
      if (r.status in left) left[/** @type {"queued" | "running" | "held"} */ (r.status)]++;
      return;
    }
    const same = r.mark?.key === m.key && r.mark.holder === m.holder && r.dupOf === m.holder &&
      r.dupCell?.status === "done" && r.dupCell.rowId === m.holder && r.dupCell.key === m.key;
    if (same) already++;
    else marks.push(m);
  };
  /** @type {MergeGroup[]} */
  const merges = [];
  /** @type {Map<string, Mark[]>} the rows with no city or state, by the company they join */
  const matchedBy = new Map();
  for (const m of matched) {
    const l = matchedBy.get(m.company);
    if (l) l.push(m);
    else matchedBy.set(m.company, [m]);
  }
  const group = (/** @type {Omit<MergeGroup, "sites" | "srcs" | "listedRows" | "chain" | "generic" | "risky">} */ g) => {
    const all = [g.own, ...g.dups, ...g.matched];
    const sites = new Set(all.map((r) => r.ownSite).filter(Boolean));
    merges.push({
      ...g, sites: sites.size, srcs: new Set(all.map((r) => r.src).filter(Boolean)).size, listedRows: all.filter((r) => r.listed).length,
      chain: false, generic: genericName(g.own.company), risky: sites.size >= 2 || g.companyStreets.length >= 2,
    });
  };
  let noOwn = 0;
  const street = {
    streets: 0, streetCompanies: 0, joined: 0, noStreetCompanies: 0, apart: 0, free: 0, siteCompanies: 0, siteCompanyRows: 0, siteStreets: 0, siteBases: 0,
  };
  for (const [base, { rows: brows, plan }] of planned) {
    const rule = /** @type {"n1" | "s1"} */ (brows[0].rule);
    const rowOfId = new Map(brows.map((r) => [r.id, r]));
    const streets = plan.companies.filter((c) => c.street).length;
    street.streets += new Set(brows.filter((r) => r.st).map((r) => r.st)).size;
    street.streetCompanies += streets;
    street.free += plan.free.length;
    // The website refinement: companies of two or more streets (joined by a website of their own), their rows and streets,
    // and the bases a website made one company where option B (a company a street) would have kept two or more.
    const joinedBy = plan.companies.filter((c) => c.streets.length >= 2);
    street.siteCompanies += joinedBy.length;
    street.siteCompanyRows += joinedBy.reduce((n, c) => n + c.members.length, 0);
    street.siteStreets += joinedBy.reduce((n, c) => n + c.streets.length, 0);
    if (streets === 1 && joinedBy.length === 1) street.siteBases++;
    if (brows.length > 1 && !plan.companies.length) noOwn++;
    // The 12-16 rule made a base of two or more rows with a passing row one company; the street rule may keep it apart.
    if (brows.length > 1 && brows.some((r) => r.passes) && (plan.companies.length !== 1 || plan.free.length)) street.apart++;
    for (const r of brows) {
      const m = plan.marks.get(r.id);
      if (m) want({ row: r, key: m.key, holder: m.holder, rule, matched: "key", rowKey: base, base, company: /** @type {string} */ (companyOfRow.get(r.id)) });
    }
    for (const c of plan.companies) {
      const members = c.members.map((id) => /** @type {Row} */ (rowOfId.get(id)));
      const noStreet = members.filter((r) => !r.st).length;
      if (c.street) street.joined += noStreet;
      else if (streets >= 2) street.noStreetCompanies++;
      const own = /** @type {Row} */ (rowOfId.get(c.own));
      const dups = members.filter((r) => r !== own);
      const extra = (matchedBy.get(c.key) ?? []).map((m) => m.row);
      if (!dups.length && !extra.length) continue;
      group({ key: base, company: c.key, rule, own, dups, matched: extra, kind: dups.length ? "placed" : "no_place", street: c.street, streets,
        companyStreets: c.streets, companySites: c.sites, noStreetRows: noStreet });
    }
  }
  for (const g of groups.values()) {
    if (owns.get(g.key)?.left) continue;
    const own = owns.get(g.key)?.own ?? null;
    if (!own) {
      if (g.rows.length > 1) noOwn++;
      continue;
    }
    const dups = g.rows.filter((r) => r !== own);
    for (const r of [own, ...dups]) companyOfRow.set(r.id, g.key);
    for (const r of dups) want({ row: r, key: g.key, holder: own.id, rule: g.rule, matched: "key", rowKey: g.key, base: null, company: g.key });
    if (!dups.length) continue;
    group({ key: g.key, company: g.key, rule: g.rule, own, dups, matched: [], kind: g.rule === "ns1" ? "no_place" : "placed", street: "", streets: 0,
      companyStreets: [], companySites: [], noStreetRows: 0 });
  }
  for (const m of matched) want(m);
  // Passing rows' marks first: a failing row at a street counts as at a live street once a passing row there is marked
  // (decideBase reads the marks), so writeMarks meets them in that order.
  marks.sort((a, b) => Number(b.row.passes) - Number(a.row.passes) || a.row.n - b.row.n);
  // A chain's name: the client has it in CHAIN_TOWNS towns or more.
  /** @type {Map<string, Set<string>>} */
  const towns = new Map();
  for (const r of rows) {
    if (r.rule !== "n1" || !r.key) continue;
    const p = parseCompanyKey(r.key);
    if (!p?.name) continue;
    const s = towns.get(p.name);
    if (s) s.add(p.base);
    else towns.set(p.name, new Set([p.base]));
  }
  for (const m of merges) {
    const name = parseCompanyKey(m.key)?.name;
    m.chain = Boolean(name) && (towns.get(/** @type {string} */ (name))?.size ?? 0) >= CHAIN_TOWNS;
  }
  // Marked earlier, not a duplicate now: the live step looks again. Not the rows of a base or key left to the live step
  // because a row the scan can't judge holds it, or would: their marks are that live claim's.
  /** @type {Set<string>} */
  const busy = new Set([...busyBaseKeys, ...[...owns].filter(([, o]) => o.left).map(([k]) => k)]);
  const stale = rows.filter((r) => (r.mark || r.dupOf) && !wanted.has(r.id) && !(r.key && busy.has(r.key)));
  // A record of another key held by a row the plan marks (a no-place row that now joins a placed own row, say) is given
  // up, as the live step gives it up when the row is marked (never one a row the scan can't judge holds).
  const claimed = new Set(claims.map((c) => c.key));
  const released = new Set(releases.map((x) => x.key));
  for (const [key, rec] of otherRecs) {
    if (wanted.has(rec.row_id) && !claimed.has(key) && !released.has(key) && !unseenHolder(rec)) releases.push({ key, holder: rec.row_id });
  }

  // What the listing loses and gains (the review's counts): each listed duplicate's listing key is given up; the own row
  // that waited on it is listed first, else the oldest row waiting "Listed under another row" on it.
  const waiting = rows.filter((r) => r.outcome === LISTED_WORDS.taken && r.listingKey && !wanted.has(r.id));
  let unlisted = 0;
  let unlistedOwnOtherSite = 0;
  let unlistedOwnNoSite = 0;
  let relistOwn = 0;
  let relistOther = 0;
  const freed = new Set();
  for (const mg of merges) {
    for (const r of [...mg.dups, ...mg.matched]) {
      if (!r.listed || !MARKABLE.has(r.status)) continue;
      unlisted++;
      if (!mg.own.ownSite) unlistedOwnNoSite++;
      else if (r.ownSite && r.ownSite !== mg.own.ownSite) unlistedOwnOtherSite++;
      if (!r.listingKey || freed.has(r.listingKey)) continue;
      freed.add(r.listingKey);
      if (mg.own.outcome === LISTED_WORDS.taken && mg.own.listingKey === r.listingKey) relistOwn++;
      else {
        const next = waiting.filter((w) => w.listingKey === r.listingKey && w.id !== mg.own.id).sort(byNumber)[0];
        if (next) {
          if (companyOfRow.get(next.id) === mg.company) relistOwn++;
          else relistOther++;
        }
      }
    }
  }

  const baseClaims = baseWrites.flatMap((w) => w.claims);
  const passingMarks = marks.filter((m) => m.row.passes).length;
  return {
    tag, groups: merges, marks, claims, releases, bases: baseWrites, stale, matched,
    stats: {
      rows: rows.length, noKey, noOwnGroups: noOwn, groups: merges.length, marks: marks.length, already, passingMarks,
      listedMarks: marks.filter((m) => m.row.listed).length, listedGroups: merges.filter((g) => [...g.dups, ...g.matched].some((r) => r.listed)).length,
      noPlaceMatched: matched.length, noPlaceGrouped: [...groups.values()].filter((g) => g.rule === "ns1" && owns.get(g.key)?.own).reduce((n, g) => n + g.rows.length - 1, 0),
      left, claims: claims.filter((c) => !c.replace).length + baseClaims.filter((c) => !c.replace).length,
      replaced: claims.filter((c) => c.replace).length + baseClaims.filter((c) => c.replace).length,
      fromGone: claims.filter((c) => c.gone).length + baseClaims.filter((c) => c.gone).length,
      releases: releases.length + baseWrites.reduce((n, w) => n + w.releases.length, 0), stale: stale.length,
      riskyGroups: merges.filter((g) => g.risky).length, riskyListed: merges.filter((g) => g.risky && g.listedRows >= 2).length,
      unlisted, unlistedOwnOtherSite, unlistedOwnNoSite, relistOwn, relistOther,
      bases: planned.size, ...street, selfCheck, selfCheckBases, noOffice, officeHeld, busyBases: busyBaseKeys.size, busyKeys,
    },
  };
}

/** The stats of every client's plan added up. */
export function totals(/** @type {Array<ReturnType<typeof planClient>>} */ plans) {
  /** @type {Record<string, any>} */
  const t = {};
  for (const p of plans) {
    for (const [k, v] of Object.entries(p.stats)) {
      if (typeof v === "number") t[k] = (t[k] ?? 0) + v;
      else {
        t[k] ??= {};
        for (const [kk, vv] of Object.entries(v)) t[k][kk] = (t[k][kk] ?? 0) + vv;
      }
    }
  }
  return t;
}

// ── The contacts that follow the own row (build stage 10) ───────────────────

/**
 * @typedef {{ all: number, usable: number, usableNew: number, promoted: number, otherSite: number }} ContactCounts
 *   usableNew: usable and not already a lead (promotable under the company's own row once it is listed); promoted:
 *   promoted before (their leads exist); otherSite: of the usable new ones, those at the duplicate's own website when
 *   its own row has another website of its own (the review's count: they go under a company whose website differs)
 */

/**
 * The contacts --apply would move (dry run, read only): the General and People
 * rows' summaries under the rows the plans mark, by kind.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {Array<ReturnType<typeof planClient>>} plans
 * @param {{ pageRows?: number }} [opts]
 * @returns {Promise<{ general: ContactCounts, person: ContactCounts }>}
 */
export async function contactsToMove(pool, plans, { pageRows = SCAN_PAGE } = {}) {
  const zero = () => ({ all: 0, usable: 0, usableNew: 0, promoted: 0, otherSite: 0 });
  const out = { general: zero(), person: zero() };
  /** @type {Map<string, { site: string | null, ownSite: string | null }>} each row to mark: its own website, its own row's */
  const sites = new Map();
  for (const p of plans) {
    const ownSite = new Map(p.groups.map((g) => [g.own.id, g.own.ownSite]));
    for (const m of p.marks) sites.set(m.row.id, { site: m.row.ownSite, ownSite: ownSite.get(m.holder) ?? null });
  }
  const ids = [...sites.keys()];
  for (let i = 0; i < ids.length; i += pageRows) {
    const rows = await readOnly(pool, (c) =>
      c.query(
        `SELECT company_row_id::text AS row_id, kind, usable, held, promoted_at IS NOT NULL AS promoted, lower(split_part(email, '@', 2)) AS domain
           FROM enrich_contacts WHERE company_row_id = ANY($1::bigint[])`,
        [ids.slice(i, i + pageRows)]
      ).then((r) => r.rows)
    );
    for (const r of rows) {
      const k = r.kind === "person" ? out.person : out.general;
      k.all++;
      if (r.promoted) k.promoted++;
      if (!r.usable) continue;
      k.usable++;
      if (r.held) continue;
      k.usableNew++;
      const s = sites.get(r.row_id);
      if (s?.site && s.ownSite && s.site !== s.ownSite && r.domain && (r.domain === s.site || r.domain.endsWith(`.${s.site}`))) k.otherSite++;
    }
  }
  return out;
}

/**
 * The contacts --undo would move back (its dry run): those listed under
 * another row than the one they were found under, of the clients (all when
 * tags is null).
 *
 * @param {Db} pool
 * @param {{ tags?: string[] | null }} [opts]
 * @returns {Promise<{ general: number, person: number }>}
 */
export async function movedContacts(pool, { tags = null } = {}) {
  const { rows: [r] } = await pool.query(
    `SELECT count(*) FILTER (WHERE kind = 'general')::int AS general, count(*) FILTER (WHERE kind = 'person')::int AS person
       FROM enrich_contacts WHERE moved_from IS NOT NULL AND ($1::text[] IS NULL OR client_tag = ANY($1::text[]))`,
    [tags?.length ? tags : null]
  );
  return { general: r?.general ?? 0, person: r?.person ?? 0 };
}

// ── The review file ─────────────────────────────────────────────────────────

/** A seeded pseudo-random number generator (mulberry32): the same sample for the same seed and data. */
function seeded(/** @type {number} */ seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sizeOf = (/** @type {MergeGroup} */ g) => 1 + g.dups.length + g.matched.length;

/**
 * The strata, in the order a group is assigned (its first match), with how many each takes: the street rule's riskiest
 * merges first (streets joined by a website of their own into one company: a chain's branches in one town would be
 * joined so, the owner's first call; rows with no street joining a street company with two or more websites; the rows
 * with no street of a name at two or more companies; one street with two or more websites).
 */
export const STRATA = Object.freeze([
  { kind: "streets_joined_by_website", quota: 5, test: (/** @type {MergeGroup} */ g) => g.companyStreets.length >= 2 },
  { kind: "no_street_joined", quota: 10, test: (/** @type {MergeGroup} */ g) => Boolean(g.street) && g.noStreetRows > 0 && g.sites >= 2 },
  { kind: "no_street_company", quota: 5, test: (/** @type {MergeGroup} */ g) => g.rule !== "ns1" && !g.street && g.streets >= 2 },
  { kind: "one_street_websites", quota: 5, test: (/** @type {MergeGroup} */ g) => Boolean(g.street) && g.sites >= 2 },
  { kind: "generic_name", quota: 5, test: (/** @type {MergeGroup} */ g) => g.generic },
  { kind: "no_city_or_state", quota: 5, test: (/** @type {MergeGroup} */ g) => g.matched.length > 0 },
  { kind: "mixed_sources", quota: 4, test: (/** @type {MergeGroup} */ g) => g.srcs >= 2 },
  { kind: "same_street_pair", quota: 4, test: (/** @type {MergeGroup} */ g) => Boolean(g.street) && g.noStreetRows === 0 && sizeOf(g) === 2 },
  { kind: "rows_3_to_5", quota: 4, test: (/** @type {MergeGroup} */ g) => sizeOf(g) >= 3 && sizeOf(g) <= 5 },
  { kind: "rows_6_to_20", quota: 4, test: (/** @type {MergeGroup} */ g) => sizeOf(g) >= 6 && sizeOf(g) <= 20 },
  { kind: "over_20_rows", quota: 4, test: (/** @type {MergeGroup} */ g) => sizeOf(g) > 20 },
]);

/** Why a group was picked, in words (the review file's "why" column): its rows, its street and the base's streets, its websites. */
function whyWords(/** @type {MergeGroup} */ g) {
  const what = g.rule === "s1" ? "website" : "name";
  const where = g.rule === "ns1"
    ? null
    : g.street
      ? g.streets === 1 ? `the ${what}'s only company there` : `one of the ${what}'s ${g.streets} companies there`
      : g.streets >= 2 ? `no street, and the ${what} at ${g.streets} companies there` : "no street";
  return [
    `${sizeOf(g)} rows`, where, g.companyStreets.length >= 2 ? `${g.companyStreets.length} streets joined by the same website` : null,
    g.street && g.noStreetRows ? `${g.noStreetRows} with no street` : null,
    `${g.sites} ${g.sites === 1 ? "website" : "websites"} of their own`,
    g.listedRows ? `${g.listedRows} listed` : null, g.chain ? "a chain's name" : null, g.generic ? "a generic name" : null,
    g.srcs >= 2 ? `${g.srcs} sources` : null, g.matched.length ? `${g.matched.length} with no city or state` : null,
  ].filter(Boolean).join("; ");
}

/**
 * The review sample: REVIEW_SIZE groups on a fixed seed, stratum by stratum
 * (STRATA; rows with no street joining a street company with two or more
 * websites take half their quota from groups with two or more listed rows when
 * they can), then any groups left to fill it.
 *
 * @param {Array<MergeGroup & { tag: string }>} groups  every client's merge groups, each with its tag
 * @param {{ seed?: number, size?: number }} [opts]
 * @returns {Array<{ group: MergeGroup & { tag: string }, kind: string, why: string }>}
 */
export function reviewSample(groups, { seed = REVIEW_SEED, size = REVIEW_SIZE } = {}) {
  const rand = seeded(seed);
  const order = [...groups].sort((a, b) => byText(a.tag, b.tag) || byText(a.key, b.key) || byText(a.company ?? "", b.company ?? ""));
  const shuffle = (/** @type {any[]} */ xs) => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  /** @type {Map<string, Array<MergeGroup & { tag: string }>>} */
  const by = new Map(STRATA.map((s) => [s.kind, []]));
  /** @type {Array<MergeGroup & { tag: string }>} */
  const rest = [];
  for (const g of order) {
    const s = STRATA.find((x) => x.test(g));
    if (s) by.get(s.kind)?.push(g);
    else rest.push(g);
  }
  /** @type {Array<{ group: MergeGroup & { tag: string }, kind: string, why: string }>} */
  const out = [];
  const taken = new Set();
  const take = (/** @type {MergeGroup & { tag: string }} */ g, /** @type {string} */ kind) => {
    out.push({ group: g, kind, why: whyWords(g) });
    taken.add(g);
  };
  for (const s of STRATA) {
    const pool = /** @type {Array<MergeGroup & { tag: string }>} */ (by.get(s.kind));
    let quota = Math.min(s.quota, size - out.length);
    if (s.kind === "no_street_joined") {
      const listed = shuffle(pool.filter((g) => g.listedRows >= 2)).slice(0, Math.ceil(quota / 2));
      for (const g of listed) take(g, s.kind);
      quota -= listed.length;
    }
    for (const g of shuffle(pool.filter((g) => !taken.has(g))).slice(0, Math.max(0, quota))) take(g, s.kind);
  }
  if (out.length < size) {
    const left = shuffle([...STRATA.flatMap((s) => by.get(s.kind) ?? []), ...rest].filter((g) => !taken.has(g)));
    for (const g of left.slice(0, size - out.length)) take(g, "more");
  }
  return out.slice(0, size);
}

/**
 * The review file's columns, in order. key: the base (what a verdict splits); company: the company's record key (the
 * street rule's: its first street's K|a<street key>, K for the company with no street); streets: the base's street
 * companies; company_streets: the company's street keys (two or more: joined by a website of their own), and
 * company_websites: the websites at them (the street rule's, each row's input domain cleaned); websites: the rows'
 * websites of their own (the summary's, for the counts); street: each row's office street as read, street_key: as the
 * rule folds it.
 */
export const REVIEW_COLUMNS = Object.freeze([
  "group", "kind", "why", "client", "cleaned_name", "city", "state", "key", "company", "rows", "streets", "company_streets", "company_websites", "websites",
  "sources", "passing", "listed", "row_id", "role", "match", "name", "address", "street", "street_key", "website", "source", "outcome_now", "listed_now",
  "passes", "status", "your_verdict",
]);

const csvCell = (/** @type {unknown} */ v) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The review file: one line per row of each sampled group (its own row
 * first), the group's columns repeated, and a blank your_verdict. details:
 * each row's name, address, office street, website, city, state, source,
 * outcome, listed, passes and status as read for the file (by row id).
 *
 * @param {ReturnType<typeof reviewSample>} sample
 * @param {Map<string, Record<string, any>>} details
 * @returns {string}
 */
export function reviewCsv(sample, details) {
  const lines = [REVIEW_COLUMNS.join(",")];
  sample.forEach((s, i) => {
    const g = s.group;
    const members = [
      { r: g.own, role: "own row", match: "key" },
      ...g.dups.map((r) => ({ r, role: "duplicate", match: "key" })),
      ...g.matched.map((r) => ({ r, role: "no city or state", match: "name_and_site" })),
    ];
    const p = parseCompanyKey(g.key);
    const ownD = details.get(g.own.id) ?? {};
    const all = members.map((m) => m.r);
    const group = {
      group: i + 1, kind: s.kind, why: s.why, client: g.tag, cleaned_name: p?.name ?? "", city: ownD.city ?? p?.city ?? "",
      state: ownD.state ?? p?.state ?? "", key: g.key, company: g.company, rows: all.length, streets: g.streets,
      company_streets: g.companyStreets.join(" "), company_websites: g.companySites.join(" "), websites: g.sites, sources: g.srcs,
      passing: all.filter((r) => r.passes).length, listed: all.filter((r) => r.listed).length,
    };
    for (const m of members) {
      const d = details.get(m.r.id) ?? {};
      const line = {
        ...group, row_id: m.r.id, role: m.role, match: m.match, name: d.company ?? m.r.company ?? "", address: d.address ?? "", street: d.street ?? "",
        street_key: m.r.st ?? "", website: d.website ?? d.domain ?? "", source: d.source ?? "", outcome_now: d.outcome ?? "",
        listed_now: d.listed ? "yes" : "no", passes: d.passes ? "yes" : "no", status: d.run_status ?? "", your_verdict: "",
      };
      lines.push(REVIEW_COLUMNS.map((c) => csvCell(/** @type {any} */ (line)[c])).join(","));
    }
  });
  return `${lines.join("\n")}\n`;
}

/**
 * The details the review file shows of some rows, by row id (read-only):
 * street is the done office cell's street (the one the rule reads).
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {string[]} ids
 * @returns {Promise<Map<string, Record<string, any>>>}
 */
export async function reviewDetails(pool, ids) {
  if (!ids.length) return new Map();
  const rows = await readOnly(pool, (c) =>
    c.query(
      `SELECT e.row_id::text AS id, e.company, e.address, e.website, e.domain, e.city, e.state, e.source, e.outcome, e.listed,
              coalesce(e.passes, false) AS passes, r.run_status,
              (SELECT c.value #>> '{office,street}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'office' AND c.status = 'done') AS street
         FROM enrich_companies e JOIN enrich_rows r ON r.id = e.row_id WHERE e.row_id = ANY($1::bigint[])`,
      [ids]
    ).then((r) => r.rows)
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/** Splits a CSV text into rows of cells (quotes, doubled quotes and line breaks inside quotes). */
export function parseCsv(/** @type {string} */ s) {
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"' && s[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
    } else cur += ch;
  }
  if (cur !== "" || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const SAME = new Set(["", "yes", "y", "same", "same company", "the same", "ok"]);
const NOT_SAME = new Set(["no", "n", "different", "not same", "not the same", "not the same company", "different company"]);
const ALL_DIFFERENT = new Set(["all different", "split all", "none the same", "no two the same"]);

/**
 * A reviewer's verdicts read back from the review file: "no" (and its
 * variants) takes that row out of its base (a split of the row, on the key
 * column); "all different" on any line of a company (its client and its
 * "company" column) takes every row line of that company out, a row split
 * each (never a split of the whole key: the base's other companies stay as
 * they are); blank or "yes" changes nothing. A file without the "company"
 * column was drawn before the street rule and is refused whole (PRE_RULE_FILE).
 * Any other word, or a line whose client, key, company or row is not one the
 * file writes, is refused with its line, so nothing is guessed. Each split
 * carries its line's company and street key (the street the reviewer saw):
 * writeVerdicts writes it only while its row is still there (checkVerdicts).
 *
 * @param {string} csv
 * @returns {{ splits: Verdict[], bad: string[] }}
 */
export function parseVerdicts(csv) {
  const [head, ...rows] = parseCsv(csv);
  const at = (/** @type {string} */ c) => (head ?? []).indexOf(c);
  const need = ["client", "key", "row_id", "match", "your_verdict"];
  const missing = need.filter((c) => at(c) < 0);
  if (missing.length) return { splits: [], bad: [`the file lacks the column(s) ${missing.join(", ")}`] };
  if (at("company") < 0) return { splits: [], bad: [PRE_RULE_FILE] };
  if (at("street_key") < 0) return { splits: [], bad: ["the file lacks the column(s) street_key"] };
  const cell = (/** @type {string[]} */ r, /** @type {string} */ c) => (r[at(c)] ?? "").trim();
  const lines = rows.map((r, i) => ({
    line: i + 2, v: cell(r, "your_verdict").toLowerCase().replace(/\s+/g, " ").replace(/[.!]$/, ""), tag: normTag(r[at("client")]),
    key: cell(r, "key"), company: cell(r, "company"), row: cell(r, "row_id"), match: cell(r, "match"), street: cell(r, "street_key"),
  }));
  /** A line as the file writes it: its key a base (never a split), its company that base or one of its street records, a saved row. */
  const valid = (/** @type {typeof lines[number]} */ l) => {
    const p = parseCompanyKey(l.key);
    const c = parseRecordKey(l.company);
    return Boolean(l.tag && p && p.rule !== "r1" && !p.splitRow && c && !c.splitRow && c.base === l.key && savedRowId(l.row));
  };
  const allDifferent = new Set(lines.filter((l) => ALL_DIFFERENT.has(l.v)).map((l) => `${l.tag}|${l.company}`));
  /** @type {ReturnType<typeof parseVerdicts>["splits"]} */
  const splits = [];
  const bad = [];
  const seen = new Set();
  for (const l of lines) {
    /** @type {"no" | "all different"} */
    let why;
    if (NOT_SAME.has(l.v)) why = "no";
    else if (ALL_DIFFERENT.has(l.v) || (SAME.has(l.v) && allDifferent.has(`${l.tag}|${l.company}`))) why = "all different";
    else if (SAME.has(l.v)) continue;
    else {
      bad.push(`line ${l.line}: "${l.v.slice(0, 40)}" is not a verdict (blank or yes: the same company; no: this row is not; all different: no two rows are)`);
      continue;
    }
    if (!valid(l)) {
      bad.push(`line ${l.line}: the client, key, company or row id is not one the review file writes`);
      continue;
    }
    const k = `${l.tag}|${l.key}|${l.row}`;
    if (seen.has(k)) continue;
    seen.add(k);
    splits.push({ clientTag: l.tag, key: l.key, rowId: l.row, line: l.line, match: l.match, why, company: l.company, street: l.street });
  }
  return { splits, bad };
}

/**
 * The verdicts of some clients only (the command's --client: a file's lines of other clients are left out, in the dry
 * run and in --apply alike); all of them when tags is null or empty.
 *
 * @param {Verdict[]} splits
 * @param {string[] | null} tags
 */
export function verdictsOf(splits, tags) {
  if (!tags?.length) return { splits, other: 0 };
  const want = new Set(tags.map(normTag));
  const mine = splits.filter((s) => want.has(normTag(s.clientTag)));
  return { splits: mine, other: splits.length - mine.length };
}

/**
 * The lists with a reviewer's verdicts added to their splits, in memory (the
 * dry run shows what the verdicts would change before --apply writes them).
 *
 * @param {KeyLists} lists
 * @param {Array<{ clientTag: string, key: string, rowId: string }>} splits
 * @returns {KeyLists}
 */
export function withSplits(lists, splits) {
  /** @type {Map<string, { keys: Set<string>, rows: Set<string> }>} */
  const m = new Map();
  for (const [tag, s] of lists.splits ?? new Map()) m.set(tag, { keys: new Set(s.keys), rows: new Set(s.rows) });
  for (const s of splits) {
    let e = m.get(s.clientTag);
    if (!e) m.set(s.clientTag, (e = { keys: new Set(), rows: new Set() }));
    if (s.rowId === "0") e.keys.add(s.key);
    else e.rows.add(`${s.key}#${s.rowId}`);
  }
  return { ...lists, splits: m };
}

/**
 * The reviewer's splits that still fit the rows as they are now (read only;
 * the dry run shows them, writeVerdicts writes them). A row split fits while
 * its row is still the line's client's and in the line's base (its own key's
 * base; a row matched by name and website, under the own row's) and, on a
 * base of the street rule, at the street the reviewer saw (the line's street
 * key; its done office cell's street now): a row that has moved to another
 * street since is another company now, which the reviewer never compared, so
 * its line is left out (a split would make it a company of its own, and it
 * would pay). skipped: the lines left out, with why.
 *
 * @param {Db} pool
 * @param {Verdict[]} splits
 * @param {{ lists: KeyLists }} opts
 * @returns {Promise<{ ok: Verdict[], skipped: Array<{ line: number, why: string }> }>}
 */
export async function checkVerdicts(pool, splits, { lists }) {
  /** @type {{ ok: Verdict[], skipped: Array<{ line: number, why: string }> }} */
  const out = { ok: [], skipped: [] };
  const ids = splits.filter((s) => s.rowId !== "0").map((s) => s.rowId);
  const rows = ids.length
    ? (await pool.query(
        `SELECT e.row_id::text AS id, e.client_tag, e.company, e.city, e.state,
                (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input,
                o.status AS office_status, o.value #>> '{office,street}' AS office_street
           FROM enrich_companies e LEFT JOIN enrich_cells o ON o.row_id = e.row_id AND o.column_key = 'office'
          WHERE e.row_id = ANY($1::bigint[])`,
        [ids]
      )).rows
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const noSplits = { ...lists, splits: null };
  for (const s of splits) {
    if (s.rowId !== "0") {
      const r = byId.get(s.rowId);
      if (!r || normTag(r.client_tag) !== s.clientTag) {
        out.skipped.push({ line: s.line, why: "the row is gone, or is another client's" });
        continue;
      }
      if (s.match !== "name_and_site") {
        const k = companyKeyOf({ company: r.company, city: r.city, state: r.state, domain: r.domain_input }, noSplits);
        if (k?.base !== s.key) {
          out.skipped.push({ line: s.line, why: "the row's company key has changed since the review" });
          continue;
        }
        if ((k.rule === "n1" || k.rule === "s1") && typeof s.street === "string") {
          const st = r.office_status === "done" ? streetKey(r.office_street, { state: k.state }) : null;
          if (st !== s.street) {
            out.skipped.push({ line: s.line, why: st === null ? "the row's street is not known now (its office cell is not done)" : "the row's street has changed since the review" });
            continue;
          }
        }
      }
    }
    out.ok.push(s);
  }
  return out;
}

/**
 * Writes the reviewer's splits that still fit the rows (checkVerdicts):
 * addCompanySplit, which also queues the rows it concerns, and takes a row
 * taken out of its company out of the company's general email record.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {Verdict[]} splits
 * @param {{ lists: KeyLists }} opts
 * @returns {Promise<{ added: number, kept: number, skipped: Array<{ line: number, why: string }> }>}
 */
export async function writeVerdicts(pool, splits, { lists }) {
  const { ok, skipped } = await checkVerdicts(pool, splits, { lists });
  const out = { added: 0, kept: 0, skipped };
  for (const s of ok) {
    const a = await addCompanySplit(pool, { clientTag: s.clientTag, key: s.key, rowId: s.rowId, note: `review file, line ${s.line}` });
    if (a.added) out.added++;
    else out.kept++;
  }
  return out;
}

// ── The switch ──────────────────────────────────────────────────────────────

/**
 * Turns the duplicate check on for some clients (their tags added to
 * company_pipeline.duplicates.tags, enabled true), or off: for some clients
 * (their tags taken out) or for all (enabled false). One transaction, the
 * row locked, every other key of the row kept, an audit row written; nothing
 * is written when nothing changes.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ on: boolean, tags?: string[] | null, why: string }} p
 * @returns {Promise<{ changed: boolean, before: { enabled: boolean, tags: string[] }, after: { enabled: boolean, tags: string[] } }>}
 */
export async function setDuplicateSwitch(pool, { on, tags = null, why }) {
  const want = [...new Set((tags ?? []).map(normTag).filter(Boolean))];
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '5s'");
    await c.query("SET LOCAL statement_timeout = '30s'");
    const { rows: [r] } = await c.query(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline' FOR UPDATE`);
    if (!r || !r.value || typeof r.value !== "object" || Array.isArray(r.value)) throw new Error("enrich_settings has no company_pipeline row to switch");
    const cur = r.value.duplicates && typeof r.value.duplicates === "object" && !Array.isArray(r.value.duplicates) ? r.value.duplicates : {};
    const before = {
      enabled: cur.enabled === true,
      tags: [...new Set((Array.isArray(cur.tags) ? cur.tags : []).filter((t) => typeof t === "string").map(normTag).filter(Boolean))].sort(),
    };
    const after = on
      ? { enabled: true, tags: [...new Set([...before.tags, ...want])].sort() }
      : want.length
        ? { enabled: before.enabled, tags: before.tags.filter((t) => !want.includes(t)) }
        : { enabled: false, tags: before.tags };
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (!changed) {
      await c.query("ROLLBACK");
      return { changed, before, after };
    }
    await c.query(
      `UPDATE enrich_settings SET value = value || jsonb_build_object('duplicates', $1::jsonb), updated_by = NULL, updated_at = now()
        WHERE key = 'company_pipeline'`,
      [JSON.stringify({ ...cur, ...after })]
    );
    await c.query(`INSERT INTO audit_logs (action, performed_by, details) VALUES ('enrich_settings', NULL, $1)`, [
      `company_pipeline.duplicates ${after.enabled ? "on" : "off"} (${why}): ${after.tags.length} client(s) listed, ` +
        `${on ? "added" : "taken out"}: ${(on ? after.tags.filter((t) => !before.tags.includes(t)) : before.tags.filter((t) => !after.tags.includes(t))).join(", ") || (on ? "none" : "all, switched off")}`,
    ]);
    await c.query("COMMIT");
    return { changed, before, after };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ── --apply's writes ────────────────────────────────────────────────────────

/**
 * Takes the street rule's locks on some bases of a client, in the caller's
 * transaction, as the live claim takes them (company-records.mjs lockBases):
 * pg_advisory_xact_lock(BASE_LOCK_SPACE, hashtext(<tag>|<base>)), the same ids
 * in ascending order, so a claim and the backfill never wait on each other in
 * a ring. One statement for a page's bases (up to CLAIM_BASES of them, not a
 * round trip each): the ids go sorted into an array, and unnest WITH
 * ORDINALITY returns them, and so locks them, in that order (the planner knows
 * the scan is in ordinality order; were it to sort, a volatile select list is
 * computed after the sort). scripts/test-duplicate-backfill.mjs checks it.
 *
 * @param {Db} c  a client inside a transaction
 * @param {string} tag
 * @param {Iterable<string>} bases
 */
export async function lockBases(c, tag, bases) {
  const list = [...new Set(bases)];
  if (!list.length) return;
  const { rows } = await c.query(`SELECT DISTINCT hashtext($1::text || '|' || b) AS id FROM unnest($2::text[]) AS b`, [normTag(tag), list]);
  const ids = rows.map((r) => Number(r.id)).sort((a, b) => a - b);
  await c.query(`SELECT pg_advisory_xact_lock(${BASE_LOCK_SPACE}, x.id) FROM unnest($1::int[]) WITH ORDINALITY AS x(id, n) ORDER BY x.n`, [ids]);
}

// The records of some bases of a client ($2): each base's bare key K and its street records [K|a, K|b) (COLLATE "C":
// never a split key, never another base), with whether the holder's row is gone.
const BASE_RECORDS_SQL = `
  SELECT b.base, r.key, r.row_id::text AS row_id, r.passes, x.id IS NULL AS gone
    FROM unnest($2::text[]) AS b(base)
    CROSS JOIN LATERAL (
      SELECT key, row_id, passes FROM enrich_company_records WHERE client_tag = $1::text AND key = b.base
      UNION ALL
      SELECT key, row_id, passes FROM enrich_company_records WHERE client_tag = $1::text AND key >= b.base || '|a' AND key < b.base || '|b'
    ) r
    LEFT JOIN enrich_rows x ON x.id = r.row_id`;

/**
 * Some bases of a client as decideBase reads them, by base: the live claim's own reads (company-records.mjs
 * readBaseSnapshots: BASES_READ_SQL, the holders' rows, office cells and input domains; BASES_MARKS_SQL, the base's rows'
 * passing marks under its street keys by key and website, a record there or not, never a rule-4 row's), the websites
 * cleaned with the lists the rows were keyed with.
 *
 * @param {Db} c
 * @param {string} tag
 * @param {string[]} bases
 * @param {KeyLists | null} lists
 */
async function readBases(c, tag, bases, lists) {
  const list = [...new Set(bases)];
  const snaps = await readBaseSnapshots(c, list.map((base) => ({ tag, base })), { lists });
  return new Map(list.map((b) => [b, snaps.get(`${normTag(tag)}|${b}`)]));
}

/** A base's records read now are the ones the plan read: the same keys, holders and passes, and the same holders deleted. */
function sameRecords(/** @type {any[]} */ now, /** @type {BaseWrite["seen"]} */ seen) {
  if (now.length !== seen.length) return false;
  const m = new Map(seen.map((x) => [x.key, x]));
  return now.every((x) => {
    const s = m.get(x.key);
    return s?.holder === x.row_id && s.passes === (x.passes === true) && s.gone === (x.gone === true);
  });
}

/**
 * The records a compare-and-set just took from deleted holders (SWAP_SQL's rows with gone), as the live claim gives
 * those rows' general email answers (C7): each deleted holder's with the record of the company it searched for, the
 * first of its street records taken when it held one (heldStreet: the base's deleted holders that held a street record
 * as the plan read it), else K (the re-review's NF2: never with K alone from a row that held a street record, K being
 * the company with no street's once the base has two or more companies). Returns [deleted row, new holder] pairs, once
 * each.
 *
 * @param {Array<{ key: string, row: string, was: string, gone: boolean }>} taken
 * @param {string} base
 * @param {Set<string>} heldStreet
 * @returns {Array<[string, string]>}
 */
function goneAnswersTo(taken, base, heldStreet) {
  /** @type {Map<string, string>} */
  const to = new Map();
  for (const x of [...taken].filter((t) => t.gone).sort((a, b) => Number(a.key === base) - Number(b.key === base) || byText(a.key, b.key))) {
    if (x.key === base && heldStreet.has(String(x.was))) continue;
    if (!to.has(x.was)) to.set(x.was, x.row);
  }
  return [...to];
}

// The plan's replacements, by compare-and-set on the holder the plan read ($2 keys, $3 new holders, $4 the holders
// read), each returning whether the row it took the record from is deleted (its answers go with the record).
const SWAP_SQL = `
  UPDATE enrich_company_records r SET row_id = x.row_id, passes = true, claimed_at = $5::timestamptz
    FROM unnest($2::text[], $3::bigint[], $4::bigint[]) AS x(key, row_id, was)
   WHERE r.client_tag = $1::text AND r.key = x.key AND r.row_id = x.was
  RETURNING r.key, x.row_id::text AS row, x.was::text AS was, NOT EXISTS (SELECT 1 FROM enrich_rows y WHERE y.id = x.was) AS gone`;

/**
 * Writes the plan's claims. Each base's records (the street rule's),
 * CLAIM_BASES bases a transaction, under the bases' locks: the bases' records
 * read again, a base whose records changed since the scan left as it is (the
 * live step and the catch-up decide it), then the records the plan drops, new
 * records (ON CONFLICT DO NOTHING) and replacements (compare-and-set on the
 * holder the plan read). A record taken from a deleted holder takes that row's
 * recorded general email answers to its new holder in the same transaction
 * (moveGoneRowAnswers, as the live claim does: a deleted row has no own row,
 * so the company's next own row would search again). The other keys (split
 * rows, rows with no city or state) as before, a deleted holder's answers the
 * same way. skipped: the bases left; fromGone: records taken from deleted
 * holders; answersMoved: the search records whose answers went to the new
 * holder.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {Array<ReturnType<typeof planClient>>} plans
 * @param {{ claimAt: number, retryMs?: number }} opts
 * @returns {Promise<{ claimed: number, replaced: number, released: number, skipped: number, fromGone: number, answersMoved: number }>}
 */
export async function writeClaims(pool, plans, { claimAt, retryMs }) {
  const out = { claimed: 0, replaced: 0, released: 0, skipped: 0, fromGone: 0, answersMoved: 0 };
  const at = new Date(claimAt).toISOString();
  for (const p of plans) {
    for (let i = 0; i < p.bases.length; i += CLAIM_BASES) {
      const part = p.bases.slice(i, i + CLAIM_BASES);
      const r = await inTransaction(pool, async (c) => {
        await lockBases(c, p.tag, part.map((w) => w.base));
        /** @type {Map<string, any[]>} */
        const now = new Map(part.map((w) => [w.base, []]));
        for (const x of (await c.query(BASE_RECORDS_SQL, [p.tag, part.map((w) => w.base)])).rows) now.get(x.base)?.push(x);
        const ok = part.filter((w) => sameRecords(/** @type {any[]} */ (now.get(w.base)), w.seen));
        const drop = ok.flatMap((w) => w.releases);
        const fresh = ok.flatMap((w) => w.claims.filter((x) => !x.replace));
        const swaps = ok.flatMap((w) => w.claims.filter((x) => x.replace));
        const res = { claimed: 0, replaced: 0, released: 0, skipped: part.length - ok.length, fromGone: 0, answersMoved: 0 };
        if (drop.length) {
          res.released = (await c.query(
            `DELETE FROM enrich_company_records r USING unnest($2::text[], $3::bigint[]) AS x(key, row_id)
              WHERE r.client_tag = $1::text AND r.key = x.key AND r.row_id = x.row_id`,
            [p.tag, drop.map((x) => x.key), drop.map((x) => x.holder)]
          )).rowCount ?? 0;
        }
        if (fresh.length) {
          res.claimed = (await c.query(
            `INSERT INTO enrich_company_records (client_tag, key, row_id, passes, claimed_at)
             SELECT $1::text, x.key, x.row_id, true, $4::timestamptz FROM unnest($2::text[], $3::bigint[]) AS x(key, row_id)
             ON CONFLICT (client_tag, key) DO NOTHING`,
            [p.tag, fresh.map((x) => x.key), fresh.map((x) => x.row), at]
          )).rowCount ?? 0;
        }
        if (swaps.length) {
          const { rows: taken } = await c.query(SWAP_SQL, [p.tag, swaps.map((x) => x.key), swaps.map((x) => x.row), swaps.map((x) => x.replace), at]);
          res.replaced = taken.length;
          res.fromGone = taken.filter((x) => x.gone === true).length;
          /** @type {Map<string, any[]>} the base of each key taken */
          const byBase = new Map();
          const baseOfKey = new Map(ok.flatMap((w) => w.claims.map((x) => [x.key, w.base])));
          for (const x of taken) {
            const b = /** @type {string} */ (baseOfKey.get(x.key));
            const l = byBase.get(b);
            if (l) l.push(x);
            else byBase.set(b, [x]);
          }
          for (const [base, list] of byBase) {
            const w = /** @type {BaseWrite} */ (ok.find((x) => x.base === base));
            const heldStreet = new Set(w.seen.filter((x) => x.gone && x.key !== base).map((x) => x.holder));
            for (const [from, to] of goneAnswersTo(list, base, heldStreet)) res.answersMoved += await moveGoneRowAnswers(c, { tag: p.tag, key: base, from, to });
          }
        }
        return res;
      }, { retryMs });
      out.claimed += r.claimed;
      out.replaced += r.replaced;
      out.released += r.released;
      out.skipped += r.skipped;
      out.fromGone += r.fromGone;
      out.answersMoved += r.answersMoved;
    }
    const fresh = p.claims.filter((x) => !x.replace);
    for (let i = 0; i < fresh.length; i += 2_000) {
      const part = fresh.slice(i, i + 2_000);
      const r = await inTransaction(pool, (c) =>
        c.query(
          `INSERT INTO enrich_company_records (client_tag, key, row_id, passes, claimed_at)
           SELECT $1::text, x.key, x.row_id, true, $4::timestamptz FROM unnest($2::text[], $3::bigint[]) AS x(key, row_id)
           ON CONFLICT (client_tag, key) DO NOTHING`,
          [p.tag, part.map((x) => x.key), part.map((x) => x.row), at]
        ), { retryMs });
      out.claimed += r.rowCount ?? 0;
    }
    // Each replacement in a transaction of its own: a deleted holder's answers go with its record (its key: a split or
    // ns1 key is its own search record's key).
    const swaps = p.claims.filter((x) => x.replace);
    for (const x of swaps) {
      const r = await inTransaction(pool, async (c) => {
        const { rows: [t] } = await c.query(SWAP_SQL, [p.tag, [x.key], [x.row], [x.replace], at]);
        const moved = t?.gone === true ? await moveGoneRowAnswers(c, { tag: p.tag, key: x.key, from: t.was, to: t.row }) : 0;
        return { replaced: t ? 1 : 0, fromGone: t?.gone === true ? 1 : 0, moved };
      }, { retryMs });
      out.replaced += r.replaced;
      out.fromGone += r.fromGone;
      out.answersMoved += r.moved;
    }
    for (const x of p.releases) {
      const r = await inTransaction(pool, (c) =>
        c.query(`DELETE FROM enrich_company_records WHERE client_tag = $1 AND key = $2 AND row_id = $3::bigint`, [p.tag, x.key, x.holder]), { retryMs });
      out.released += r.rowCount ?? 0;
    }
  }
  return out;
}

// A page's rows as they are now (each keyed again, and its street read again, before its mark is written); dup_was: the
// "was" its "Duplicate of" cell keeps (the Outcome it had before a mark made it "Duplicate of another row").
const MARK_STATE_SQL = `
  SELECT e.row_id::text AS id, e.client_tag AS tag, e.table_id::text AS table_id, e.company, e.city, e.state,
         coalesce(e.passes, false) AS passes, coalesce(e.never_contact, false) AS never_contact, coalesce(e.listed, false) AS listed,
         e.outcome, e.company_key AS listing_key, r.run_status,
         (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input,
         (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'company_outcome' AND c.status = 'done') AS own_outcome,
         (SELECT c.value ->> 'was' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = '${DUPLICATE_COLUMN}' AND jsonb_typeof(c.value) = 'object') AS dup_was,
         o.status AS office_status, o.value #>> '{office,street}' AS office_street, ${noPlaceOffice("e.row_id")} AS no_place_office
    FROM enrich_companies e JOIN enrich_rows r ON r.id = e.row_id
    LEFT JOIN enrich_cells o ON o.row_id = e.row_id AND o.column_key = 'office'
   WHERE e.row_id = ANY($1::bigint[])`;

const CELLS_SQL = `
  INSERT INTO enrich_cells AS e (row_id, column_key, table_id, status, value, display, note, input_hash, runs, updated_at)
  SELECT x.row_id, x.column_key, x.table_id, x.status, x.value, x.display, x.note, NULL, 0, now()
    FROM jsonb_to_recordset($1::jsonb) AS x(row_id bigint, column_key text, table_id uuid, status text, value jsonb, display text, note text)
  ON CONFLICT (row_id, column_key) DO UPDATE
    SET status = EXCLUDED.status, value = EXCLUDED.value, display = EXCLUDED.display, note = EXCLUDED.note,
        input_hash = NULL, updated_at = now()`;

// Marks ($2: row_id, key, holder, passes), written or changed (marked_at kept while the key and holder stay the same).
const MARKS_SQL = `
  INSERT INTO enrich_company_duplicates AS d (row_id, client_tag, key, holder_row_id, passes)
  SELECT x.row_id, $1::text, x.key, x.holder, x.passes FROM jsonb_to_recordset($2::jsonb) AS x(row_id bigint, key text, holder bigint, passes boolean)
  ON CONFLICT (row_id) DO UPDATE
     SET client_tag = EXCLUDED.client_tag, key = EXCLUDED.key, holder_row_id = EXCLUDED.holder_row_id, passes = EXCLUDED.passes,
         marked_at = CASE WHEN d.client_tag = EXCLUDED.client_tag AND d.key = EXCLUDED.key AND d.holder_row_id = EXCLUDED.holder_row_id
                          THEN d.marked_at ELSE now() END`;

/** How many times a page decides its street marks again, each time reading the marks the last time wrote. */
const MARK_ROUNDS = 3;

/**
 * A step run on the pool after a commit (a relist: run twice, it gives the same result), tried again on a transient
 * failure (a lost connection, a lock or statement timeout: bulk-write.mjs transient), up to 3 times, waiting retryMs
 * times the attempt between tries, as inTransaction tries its transactions.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} [retryMs]
 * @returns {Promise<T>}
 */
async function again(fn, retryMs = 5_000) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!transient(e) || attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, retryMs * attempt));
    }
  }
}

/**
 * The marks of one client, written a page at a time (see the top of this
 * file), each marked row's contacts moved under its own row in the same
 * transaction (build stage 10). A street mark is written only when the row's
 * decision on its base as it now is (decideBase, under the base's lock) is
 * that duplicate and changes nothing; the page decides its street marks again
 * up to MARK_ROUNDS times, each reading the marks the last wrote (a failing
 * row's street is live through a passing row marked there). The page's
 * transaction holds the bases' and the rows' locks for those decisions and
 * writes only, a few statements (the review's C-02: a live claim waits at most
 * 5 s for a base's lock). After its commit, on the pool, each step tried again
 * on a transient failure: the marked rows' contacts followed once more (a
 * contact written meanwhile), the marked rows relisted (never listed: the
 * passing ones with their outcome as base, any other whose contacts moved),
 * then the other rows that lost contacts, then the own rows that gained
 * contacts or waited on a listing key a duplicate gave up, then each freed key
 * (relistFreedKey). A run stopped among those leaves listings that
 * repairListing puts right. checkRoom, when given, is asked between pages and
 * stops the writes while it answers false (the database grew past its bulk
 * write limit).
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {ReturnType<typeof planClient>} plan
 * @param {{ lists: KeyLists, day: string, pageRows?: number, retryMs?: number, checkRoom?: () => Promise<boolean>,
 *           log?: (line: string) => void }} opts
 * @returns {Promise<{ marked: number, outcomes: number, unlisted: number, changed: number, busy: number, relisted: number,
 *   freedListed: number, contacts: number, general: number, people: number, usableNew: number, stopped: boolean }>}
 *   relisted: own rows listed that were not; contacts: moved (general, people; usableNew: usable and not already a lead);
 *   changed: rows (or their bases) that changed since the scan, left to the live step
 */
export async function writeMarks(pool, plan, { lists, day, pageRows = MARK_PAGE, retryMs, checkRoom, log = () => {} }) {
  const out = {
    marked: 0, outcomes: 0, unlisted: 0, changed: 0, busy: 0, relisted: 0, freedListed: 0, contacts: 0, general: 0, people: 0, usableNew: 0, stopped: false,
  };
  /** @type {Map<string, Row>} each own row, by its id */
  const ownById = new Map(plan.groups.map((g) => [g.own.id, g.own]));
  for (let i = 0; i < plan.marks.length; i += pageRows) {
    if (checkRoom && !(await checkRoom())) {
      out.stopped = true;
      break;
    }
    const page = plan.marks.slice(i, i + pageRows);
    const r = await inTransaction(pool, async (c) => {
      const res = {
        marked: 0, outcomes: 0, unlisted: 0, changed: 0, busy: 0, freed: /** @type {Array<{ key: string, except: string }>} */ ([]),
        owns: /** @type {Set<string>} */ (new Set()), moved: { moved: 0, general: 0, people: 0, usableNew: 0, left: /** @type {string[]} */ ([]), reached: /** @type {string[]} */ ([]) },
        ids: /** @type {string[]} */ ([]), relists: /** @type {Array<{ id: string, base: string | null }>} */ ([]),
      };
      const ids = page.map((m) => m.row.id);
      // The page's bases first, in the order every claim takes them, then its rows.
      await lockBases(c, plan.tag, page.flatMap((m) => (m.base ? [m.base] : [])));
      const { rows: locked } = await c.query(
        `SELECT id::text AS id FROM enrich_rows WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting', 'error') ORDER BY id FOR UPDATE SKIP LOCKED`,
        [ids]
      );
      const lockedIds = new Set(locked.map((x) => x.id));
      res.busy = ids.length - lockedIds.size;
      if (!lockedIds.size) return res;
      const { rows: state } = await c.query(MARK_STATE_SQL, [[...lockedIds]]);
      const now = new Map(state.map((s) => [s.id, s]));
      // The marks of rows with no city or state, as before: the key's holder now.
      const keys = [...new Set(page.filter((m) => !m.base).map((m) => m.key))];
      const holderOf = new Map(keys.length
        ? (await c.query(`SELECT key, row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 AND key = ANY($2::text[])`, [plan.tag, keys])).rows
          .map((x) => [x.key, x.row_id])
        : []);
      // A street mark's row holds no record (its decision keeps none): one that still holds one is left to the live step.
      const holding = new Set((await c.query(`SELECT DISTINCT row_id::text AS id FROM enrich_company_records WHERE row_id = ANY($1::bigint[])`, [[...lockedIds]]))
        .rows.map((x) => x.id));
      /** @type {Array<{ m: Mark, s: any, holder: string, why: string, written: boolean }>} */
      const ok = [];
      /** @type {Array<{ m: Mark, s: any, st: string }>} */
      let pending = [];
      for (const m of page) {
        if (!lockedIds.has(m.row.id)) continue;
        const s = now.get(m.row.id);
        const k = s ? companyKeyOf({ company: s.company, city: s.city, state: s.state, domain: s.domain_input, clientTag: s.tag, rowId: s.id }, lists) : null;
        if (!s || !k || k.key !== m.rowKey) {
          res.changed++;
          continue;
        }
        if (m.base) {
          if (s.office_status !== "done" || holding.has(s.id)) res.changed++;
          else pending.push({ m, s, st: streetKey(s.office_street, { state: k.state }) });
          continue;
        }
        const holder = holderOf.get(m.key);
        // A rule-4 mark under a base's record only beside the row's office cell done with no city or no state, as the
        // base's reads tell a rule-4 row (BASE_ROW_MARK; the row's lock keeps the cell as it is until the commit).
        if (!holder || holder === m.row.id || (m.matched === "name_and_site" && s.no_place_office !== true)) {
          res.changed++;
          continue;
        }
        ok.push({ m, s, holder, why: NO_PLACE_SHORT, written: false });
      }
      for (let round = 0; pending.length && round < MARK_ROUNDS; round++) {
        const snaps = await readBases(c, plan.tag, pending.map((p) => /** @type {string} */ (p.m.base)), lists);
        /** @type {Array<{ p: typeof pending[number], d: ReturnType<typeof decideBase> }>} */
        const accepted = [];
        /** @type {typeof pending} */
        const next = [];
        for (const p of pending) {
          const d = decideBase(/** @type {any} */ (snaps.get(/** @type {string} */ (p.m.base))), {
            id: p.s.id, st: p.st, passes: p.s.passes === true, site: siteKeyOf(p.s.domain_input, lists),
          });
          const same = d.kind === "duplicate" && !d.writes.length && !d.recheckSelf && d.mark?.key === p.m.key && d.mark.holder === p.m.holder;
          if (same) accepted.push({ p, d });
          else next.push(p);
        }
        if (!accepted.length) break;
        // Written now, so the next round reads them.
        await c.query(MARKS_SQL, [plan.tag, JSON.stringify(accepted.map(({ p }) => ({ row_id: p.s.id, key: p.m.key, holder: p.m.holder, passes: p.s.passes })))]);
        for (const { p, d } of accepted) {
          const holderSt = d.holderSt ?? ownById.get(p.m.holder)?.st ?? p.st;
          const why = markShort(p.m.rule === "s1" ? "s1" : "n1", { st: p.st, holderSt, streets: d.streets ?? 1, site: d.site });
          ok.push({ m: p.m, s: p.s, holder: p.m.holder, why, written: true });
        }
        pending = next;
      }
      res.changed += pending.length;
      if (!ok.length) return res;
      /** @type {any[]} */
      const cells = [];
      for (const { m, s, holder, why } of ok) {
        const outcome = s.run_status === "done" && s.passes && !s.never_contact;
        // "was", the Outcome before the check (--undo puts it back): the Outcome cell's answer, or on a row marked before
        // (its Outcome already "Duplicate of another row") the was its "Duplicate of" cell kept. With none kept (the live
        // step marked it first) it is not known: the cell is then not this script's own mark, so --undo queues the row.
        const before = s.own_outcome === DUPLICATE_ROW_OUTCOME;
        const was = before ? (typeof s.dup_was === "string" && s.dup_was ? s.dup_was : null) : s.own_outcome ?? null;
        const shown = s.outcome === DUPLICATE_ROW_OUTCOME ? was : s.outcome;
        cells.push(!before || was !== null
          ? {
              row_id: s.id, column_key: DUPLICATE_COLUMN, table_id: s.table_id, status: "done",
              value: { row_id: Number(holder), key: m.key, rule: m.rule, was, marked: day },
              display: `Duplicate of row ${holder}`,
              note: `${BACKFILL_NOTE}${day} with today's duplicates: same company as row ${holder} (${why}).` +
                `${shown ? ` Its outcome before was '${shown}'.` : ""} This row makes no paid step; nothing on it is deleted.`,
            }
          : {
              row_id: s.id, column_key: DUPLICATE_COLUMN, table_id: s.table_id, status: "done",
              value: { row_id: Number(holder), key: m.key, rule: m.rule },
              display: `Duplicate of row ${holder}`,
              note: `Same company as row ${holder} (${why}): marked again with today's duplicates on ${day}. Its outcome before the duplicate ` +
                "check is not known, so --undo queues it. This row makes no paid step; nothing on it is deleted.",
            });
        if (outcome) {
          cells.push({ row_id: s.id, column_key: "company_outcome", table_id: s.table_id, status: "done", value: DUPLICATE_ROW_OUTCOME, display: DUPLICATE_ROW_OUTCOME, note: null });
          res.outcomes++;
        }
        if (s.passes) res.relists.push({ id: String(s.id), base: outcome ? DUPLICATE_ROW_OUTCOME : null });
        if (s.listed) {
          res.unlisted++;
          if (s.listing_key) res.freed.push({ key: s.listing_key, except: s.id });
        }
        res.owns.add(holder);
        res.marked++;
      }
      await c.query(CELLS_SQL, [JSON.stringify(cells)]);
      const rest = ok.filter((o) => !o.written);
      if (rest.length) await c.query(MARKS_SQL, [plan.tag, JSON.stringify(rest.map((o) => ({ row_id: o.s.id, key: o.m.key, holder: o.holder, passes: o.s.passes })))]);
      await c.query(
        `UPDATE enrich_companies e SET duplicate_of = x.holder, updated_at = now()
           FROM jsonb_to_recordset($1::jsonb) AS x(row_id bigint, holder bigint) WHERE e.row_id = x.row_id`,
        [JSON.stringify(ok.map((o) => ({ row_id: o.s.id, holder: o.holder })))]
      );
      // Their contacts follow the company's own row (build stage 10), in this transaction. The relists come after the
      // commit: one statement a row, they would hold the locks for seconds.
      res.ids = ok.map((o) => String(o.s.id));
      res.moved = await followOwnRows(c, res.ids);
      return res;
    }, { retryMs });
    // After the commit, on the pool. The marked rows' contacts followed once more (only what changes is written): a
    // contact the worker wrote while its row's mark was being written here waited for the row's lock and may have gone
    // under the row it was found under (projectContact reads the marks again after its write too; this narrows it from
    // this side).
    const late = r.ids.length ? await inTransaction(pool, (c) => followOwnRows(c, r.ids), { retryMs }) : null;
    out.marked += r.marked;
    out.outcomes += r.outcomes;
    out.unlisted += r.unlisted;
    out.changed += r.changed;
    out.busy += r.busy;
    out.contacts += r.moved.moved + (late?.moved ?? 0);
    out.general += r.moved.general + (late?.general ?? 0);
    out.people += r.moved.people + (late?.people ?? 0);
    out.usableNew += r.moved.usableNew + (late?.usableNew ?? 0);
    const marked = new Set(r.ids);
    const left = [...new Set([...r.moved.left, ...(late?.left ?? [])])];
    const reached = [...new Set([...r.moved.reached, ...(late?.reached ?? [])])];
    // The marked rows first: a duplicate is never wanted, so these only ever unlist (no listing key is taken here, and a
    // listed one's key is free once it is unlisted): the passing ones with their outcome as base, then any other marked
    // row whose contacts moved, so its counts drop to 0.
    const relisted = new Set();
    for (const x of r.relists) {
      await again(() => relist(pool, x.id, { base: x.base }), retryMs);
      relisted.add(x.id);
    }
    for (const id of left) {
      if (!marked.has(id) || relisted.has(id)) continue;
      await again(() => relist(pool, id), retryMs);
      relisted.add(id);
    }
    // Then any other row that lost contacts (a listing key it gives up is free), the company's own rows that gained
    // contacts or waited on a freed listing key, and anyone else waiting on a freed key.
    const freedLeft = await again(() => relistLeft(pool, left.filter((id) => !marked.has(id))), retryMs);
    for (const id of new Set([...r.owns, ...reached])) {
      if (!reached.includes(id) && ownById.get(id)?.outcome !== LISTED_WORDS.taken) continue;
      const x = await again(() => relist(pool, id), retryMs);
      if (x.listed && !x.wasListed) out.relisted++;
    }
    for (const f of r.freed) out.freedListed += await again(() => relistFreedKey(pool, { clientTag: plan.tag, key: f.key, except: f.except }), retryMs);
    for (const f of freedLeft) out.freedListed += await again(() => relistFreedKey(pool, f), retryMs);
    if (i + pageRows < plan.marks.length) log(`  ${plan.tag}: ${Math.min(i + pageRows, plan.marks.length)} of ${plan.marks.length} marks looked at`);
  }
  return out;
}

/**
 * Queues rows the plan no longer marks (a split, a key that changed), so the
 * live step looks again: done or waiting rows only.
 *
 * @param {Db} pool
 * @param {Row[]} rows
 */
export async function requeueStale(pool, rows) {
  if (!rows.length) return 0;
  const r = await pool.query(
    `UPDATE enrich_rows SET run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now()
      WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting')`,
    [rows.map((x) => x.id)]
  );
  return r.rowCount ?? 0;
}

// The clients' Companies rows, a page by row id ($3 the clients, all when null).
const LISTING_PAGE_SQL = `
  SELECT row_id::text AS id FROM enrich_companies
   WHERE row_id > $1::bigint AND template = 'companies_v2' AND ($3::text[] IS NULL OR client_tag = ANY($3::text[]))
   ORDER BY row_id LIMIT $2`;

// The rows of a page ($1) whose listing no longer matches their contacts or their mark: a duplicate still listed; counts
// that are not its contacts' (as relist counts them, project-contacts.mjs RELIST); a done row whose Outcome cell and
// shown outcome disagree, one of them "Duplicate of another row" ($3), the shown one not a listing word ($2): a mark's
// relist, or --undo's, that never ran. base: the Outcome cell's answer for such a row (relist's base), else null. A row
// queued or being worked is left: its pass ends with its own relist.
const LISTING_STALE_SQL = `
  SELECT e.row_id::text AS id, (e.duplicate_of IS NOT NULL AND e.listed) AS unlist,
         CASE WHEN r.run_status = 'done' AND NOT e.listed AND NOT (coalesce(e.outcome, '') = ANY($2::text[])) AND oc.v IS NOT NULL
                   AND oc.v IS DISTINCT FROM e.outcome AND (oc.v = $3::text OR e.outcome = $3::text)
              THEN oc.v END AS base
    FROM enrich_companies e
    JOIN enrich_rows r ON r.id = e.row_id
    LEFT JOIN LATERAL (SELECT c.value #>> '{}' AS v FROM enrich_cells c
                        WHERE c.row_id = e.row_id AND c.column_key = 'company_outcome' AND c.status = 'done') oc ON true
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE n.kind = 'general' AND n.usable)::int                AS general_emails,
             count(*) FILTER (WHERE n.kind = 'general' AND n.verdict = 'enrichley')::int AS general_waiting,
             count(*) FILTER (WHERE n.kind = 'person' AND n.usable AND NOT n.held)::int   AS people_emails,
             count(*) FILTER (WHERE n.kind = 'person' AND n.usable AND n.held)::int       AS people_held,
             count(*) FILTER (WHERE n.kind = 'person')::int                               AS people_total
        FROM enrich_contacts n WHERE n.company_row_id = e.row_id
    ) k
   WHERE e.row_id = ANY($1::bigint[]) AND r.run_status NOT IN ('queued', 'running')
     AND ((e.duplicate_of IS NOT NULL AND e.listed)
          OR e.general_emails <> k.general_emails OR e.general_waiting <> k.general_waiting OR e.people_emails <> k.people_emails
          OR e.people_held <> k.people_held OR e.people_total <> k.people_total
          OR (r.run_status = 'done' AND NOT e.listed AND NOT (coalesce(e.outcome, '') = ANY($2::text[])) AND oc.v IS NOT NULL
              AND oc.v IS DISTINCT FROM e.outcome AND (oc.v = $3::text OR e.outcome = $3::text)))`;

// The listing keys of the clients ($1, all when null) that rows wait on ("Listed under another row", $2) while no row
// lists them (through the (client_tag, outcome) index, then the listed key's).
const FREE_KEYS_SQL = `
  SELECT DISTINCT w.client_tag, w.company_key AS key
    FROM enrich_companies w
   WHERE w.outcome = $2::text AND w.company_key IS NOT NULL AND ($1::text[] IS NULL OR w.client_tag = ANY($1::text[]))
     AND NOT EXISTS (SELECT 1 FROM enrich_companies l WHERE l.client_tag = w.client_tag AND l.company_key = w.company_key AND l.listed)
   ORDER BY 1, 2`;

/**
 * The listings put right (the review's C-04), after --apply's passes and after --undo: a run stopped between a page's
 * commit and its relists (Ctrl-C, a crash, a lost connection) leaves rows listed or counted as before, and the next run
 * finds them marked already (or, for --undo, no longer marked), so nothing else would relist them. Every Companies row
 * of the clients (all when tags is null) whose listing no longer matches its contacts or its mark is relisted (the
 * duplicates still listed first; a done row whose Outcome cell and shown outcome disagree about "Duplicate of another
 * row" with its Outcome cell as base; never a row queued or being worked, whose pass ends with its own relist), then
 * each listing key rows wait on while no row lists it is offered to them (relistFreedKey). A row that agrees is not
 * written. Read a page at a time in read-only transactions; each relist on the pool, tried again on a transient failure.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null, pageRows?: number, retryMs?: number }} [opts]
 * @returns {Promise<{ looked: number, relisted: number, freedListed: number }>}
 *   looked: the rows read; relisted: the rows out of step, relisted; freedListed: rows listed on a key no row held
 */
export async function repairListing(pool, { tags = null, pageRows = SCAN_PAGE, retryMs } = {}) {
  const scope = tags?.length ? tags : null;
  const { stale, looked } = await listingsOutOfStep(pool, { tags: scope, pageRows });
  for (const x of stale) await again(() => relist(pool, x.id, { base: x.base }), retryMs);
  let freedListed = 0;
  const free = await readOnly(pool, (c) => c.query(FREE_KEYS_SQL, [scope, LISTED_WORDS.taken]).then((r) => r.rows));
  for (const f of free) freedListed += await again(() => relistFreedKey(pool, { clientTag: f.client_tag, key: f.key }), retryMs);
  return { looked, relisted: stale.length, freedListed };
}

/**
 * The Companies rows of the clients (all when tags is null) whose listing no longer matches their contacts or their mark
 * (LISTING_STALE_SQL; never a row queued or being worked), read a page at a time in read-only transactions: the rows
 * repairListing relists (the duplicates still listed first). Every such row of the clients, not only rows the run
 * touched: a relist puts a row's listing right whatever left it out of step, and may list a row that qualifies.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null, pageRows?: number }} [opts]
 * @returns {Promise<{ looked: number, stale: Array<{ id: string, unlist: boolean, base: string | null }> }>}
 */
async function listingsOutOfStep(pool, { tags = null, pageRows = SCAN_PAGE } = {}) {
  const scope = tags?.length ? tags : null;
  const words = [LISTED_WORDS.both, LISTED_WORDS.general, LISTED_WORDS.people, LISTED_WORDS.held, LISTED_WORDS.taken];
  /** @type {Array<{ id: string, unlist: boolean, base: string | null }>} */
  const stale = [];
  let looked = 0;
  for (let after = "0"; ;) {
    const page = await readOnly(pool, async (c) => {
      const ids = (await c.query(LISTING_PAGE_SQL, [after, pageRows, scope])).rows.map((x) => x.id);
      const rows = ids.length ? (await c.query(LISTING_STALE_SQL, [ids, words, DUPLICATE_ROW_OUTCOME])).rows : [];
      return { ids, rows };
    });
    looked += page.ids.length;
    stale.push(...page.rows.map((x) => ({ id: String(x.id), unlist: x.unlist === true, base: x.base ?? null })));
    if (page.ids.length < pageRows) break;
    after = page.ids[page.ids.length - 1];
  }
  stale.sort((a, b) => Number(b.unlist) - Number(a.unlist) || a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { looked, stale };
}

/**
 * The listing check's dry run (the re-review's NF4): how many of the clients' Companies rows (all when tags is null) are
 * out of step with their contacts or their mark now, read only, as repairListing reads them. --apply and --undo relist
 * every one of them after their passes, not only the rows they mark or put back, so the dry run prints this count: a
 * duplicate still listed (unlisted), a done row whose Outcome cell and shown outcome disagree about "Duplicate of
 * another row" (outcome), and the rest, stored counts that are not its contacts' (counts; such a relist may list a row
 * that qualifies). Also the listing keys rows wait on while no row lists them (freeKeys: offered to those rows).
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null, pageRows?: number }} [opts]
 * @returns {Promise<{ looked: number, rows: number, unlist: number, outcome: number, counts: number, freeKeys: number }>}
 */
export async function listingCheckDryRun(pool, { tags = null, pageRows = SCAN_PAGE } = {}) {
  const scope = tags?.length ? tags : null;
  const { stale, looked } = await listingsOutOfStep(pool, { tags: scope, pageRows });
  const free = await readOnly(pool, (c) => c.query(FREE_KEYS_SQL, [scope, LISTED_WORDS.taken]).then((r) => r.rows));
  const unlist = stale.filter((x) => x.unlist).length;
  const outcome = stale.filter((x) => !x.unlist && x.base !== null).length;
  return { looked, rows: stale.length, unlist, outcome, counts: stale.length - unlist - outcome, freeKeys: free.length };
}

/**
 * The --apply steps after the checks: refresh the shared sites, write the
 * reviewer's splits (those of the clients in tags only, and only while each
 * still fits its row: checkVerdicts), scan and plan, claim, switch on and
 * wait, mark (each marked row's contacts moved under its own row), and one
 * catch-up pass over what changed meanwhile (the same steps again: rows
 * already marked are not written twice), then the listings put right
 * (repairListing). Returns each step's counts.
 * switchTags: the clients the check is switched on for (every client with a
 * Companies table in scope); left out, the clients scanned.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags: string[] | null, switchTags?: string[] | null, verdicts?: Verdict[], settleMs?: number,
 *           retryMs?: number, checkRoom?: () => Promise<boolean>, log?: (line: string) => void, now?: () => Date }} opts
 */
export async function applyBackfill(pool, { tags, switchTags = null, verdicts = [], settleMs = 35_000, retryMs = 5_000, checkRoom, log = () => {},
  now = () => new Date() }) {
  const result = {
    shared: 0, verdicts: /** @type {any} */ (null), passes: /** @type {any[]} */ ([]), switched: /** @type {any} */ (null), stopped: false,
    listings: /** @type {Awaited<ReturnType<typeof repairListing>> | null} */ (null),
  };
  const refreshed = await refreshSharedSites(pool);
  result.shared = refreshed.domains;
  log(`Shared websites refreshed: ${refreshed.domains.toLocaleString("en-US")} domains used by more than 3 names.`);
  resetKeyListsCache();
  const mine = verdictsOf(verdicts, tags).splits;
  if (mine.length) {
    result.verdicts = await writeVerdicts(pool, mine, { lists: await keyLists(pool) });
    log(`The review's verdicts: ${result.verdicts.added} split(s) written, ${result.verdicts.kept} already there, ${result.verdicts.skipped.length} left out.`);
    for (const s of result.verdicts.skipped.slice(0, 20)) log(`  line ${s.line}: ${s.why}`);
    resetKeyListsCache();
  }
  const day = now().toISOString().slice(0, 10);
  for (const pass of ["first", "catch-up"]) {
    const lists = await keyLists(pool);
    const scanned = await scanRows(pool, { tags, lists });
    const records = await readRecords(pool, { tags });
    const claimAt = now().getTime();
    const plans = [...scanned.entries()].map(([tag, rows]) => planClient({ tag, rows, records: records.get(tag) ?? null, lists, claimAt }));
    const claims = await writeClaims(pool, plans, { claimAt, retryMs });
    log(`${pass === "first" ? "Company records" : "Catch-up: company records"}: ${claims.claimed.toLocaleString("en-US")} claimed, ` +
      `${claims.replaced.toLocaleString("en-US")} replaced, ${claims.released.toLocaleString("en-US")} dropped; ${claims.skipped.toLocaleString("en-US")} bases ` +
      "changed since the scan, left to the live step.");
    if (claims.fromGone) {
      log(`  ${claims.fromGone.toLocaleString("en-US")} of the records replaced were held by deleted rows; their general email answers went to the ` +
        `new holders (${claims.answersMoved.toLocaleString("en-US")} search records).`);
    }
    if (pass === "first") {
      const scope = switchTags?.length ? switchTags : tags?.length ? tags : [...scanned.keys()];
      result.switched = await setDuplicateSwitch(pool, { on: true, tags: scope, why: "mark-duplicate-companies --apply" });
      if (result.switched.changed && settleMs > 0) {
        log(`The duplicate check is on for ${scope.length} client(s); waiting ${Math.round(settleMs / 1000)} s for the worker to read it.`);
        await new Promise((r) => setTimeout(r, settleMs));
      }
    }
    const marks = { marked: 0, outcomes: 0, unlisted: 0, changed: 0, busy: 0, relisted: 0, freedListed: 0, contacts: 0, general: 0, people: 0, usableNew: 0 };
    let stale = 0;
    for (const p of plans) {
      const w = await writeMarks(pool, p, { lists, day, retryMs, checkRoom, log });
      for (const k of Object.keys(marks)) marks[/** @type {keyof typeof marks} */ (k)] += w[/** @type {keyof typeof marks} */ (k)];
      stale += await requeueStale(pool, p.stale);
      if (w.stopped) {
        result.stopped = true;
        break;
      }
    }
    result.passes.push({ pass, totals: totals(plans), claims, marks, stale });
    log(`${pass === "first" ? "Marked" : "Catch-up: marked"} ${marks.marked.toLocaleString("en-US")} row(s); ${marks.unlisted} unlisted, ` +
      `${marks.relisted + marks.freedListed} relisted; ${marks.contacts} contact(s) moved to their company's own row; ` +
      `${marks.busy} busy and ${marks.changed} changed since the scan, left to the live step.`);
    if (result.stopped) break;
  }
  // Stopped for the bulk write limit, it writes nothing more: the next run puts the listings right.
  if (!result.stopped) {
    result.listings = await repairListing(pool, { tags, retryMs });
    log(`Listings checked: ${result.listings.relisted.toLocaleString("en-US")} rows relisted (out of step with their contacts or their mark), ` +
      `${result.listings.freedListed.toLocaleString("en-US")} listed on a key no row held.`);
  }
  return result;
}

// ── --undo ──────────────────────────────────────────────────────────────────

// The companies' own rows (their records) of these clients ($1, all when null) whose general email search ($2: the two
// columns) holds another row's answer: C7's reused_search marker on a taken answer, or on a first search that stepped
// aside for one, naming a row that is not this one.
const COPIED_ANSWERS_SQL = `
  SELECT DISTINCT r.row_id::text AS id, x.run_status
    FROM enrich_company_records r
    JOIN enrich_rows x ON x.id = r.row_id
    JOIN enrich_cells c ON c.row_id = r.row_id AND c.column_key = ANY($2::text[])
   WHERE ($1::text[] IS NULL OR r.client_tag = ANY($1::text[]))
     AND (c.value -> 'reused_search' ->> 'row') IS NOT NULL
     AND (c.value -> 'reused_search' ->> 'row') <> r.row_id::text
   ORDER BY 1`;

/**
 * The own rows of the clients (all when tags is null) whose general email
 * search holds another row's answer (C7 takes one only while the duplicate
 * check is on), with their status. With the check off a row keeps only its
 * own answers (search-ledger.mjs), so --undo queues the done or waiting ones:
 * they then search for themselves, and may pay.
 *
 * @param {Db} pool
 * @param {{ tags?: string[] | null }} [opts]
 * @returns {Promise<Array<{ id: string, run_status: string }>>}
 */
export async function copiedAnswerRows(pool, { tags = null } = {}) {
  const { rows } = await pool.query(COPIED_ANSWERS_SQL, [tags?.length ? tags : null, [FIRST_SEARCH, SECOND_SEARCH]]);
  return rows;
}

/**
 * Undoes the marks of the clients (all when tags is null): switches the check
 * off (see setDuplicateSwitch) and waits for the worker to read it, then a page
 * at a time puts each untouched backfill mark back (the Outcome cell's answer
 * as it was, the relist base) and clears the rest, moves each marked row's
 * contacts back under it (build stage 10: the rows they leave are relisted
 * first, then the rows put back), queues the done or waiting rows the live
 * step marked and the done or waiting own rows whose email search holds
 * another row's answer (copied: they search for themselves), and drops the
 * clients' records. Last, any contact of the clients still under another row
 * than the one it was found under, whose row is no longer marked, goes back
 * too, so every moved contact is where it was found, and the listings are put
 * right (repairListing: a run stopped before a page's relists left its rows
 * as they were). Each relist on the pool is tried again on a transient
 * failure. Rows being worked are left, their contacts under their own row
 * (run it again).
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags: string[] | null, settleMs?: number, retryMs?: number, log?: (line: string) => void }} opts
 */
export async function undoBackfill(pool, { tags, settleMs = 35_000, retryMs = 5_000, log = () => {} }) {
  const switched = await setDuplicateSwitch(pool, { on: false, tags, why: "mark-duplicate-companies --undo" });
  if (switched.changed && settleMs > 0) {
    log(`The duplicate check is off${tags?.length ? ` for ${tags.length} client(s)` : ""}; waiting ${Math.round(settleMs / 1000)} s for the worker to read it.`);
    await new Promise((r) => setTimeout(r, settleMs));
  }
  const scope = tags?.length ? tags : null;
  const out = {
    switched, restored: 0, cleared: 0, queued: 0, copied: 0, busy: 0, records: 0, marksDropped: 0, contacts: 0, general: 0, people: 0,
    listings: /** @type {Awaited<ReturnType<typeof repairListing>> | null} */ (null),
  };
  /**
   * The contacts a move put back: counted; the rows they left relisted first (a listing key one gives up is free), then
   * `between` (the restored rows), then the rows they reached, then the freed keys offered to rows waiting on them.
   */
  const afterMove = async (
    /** @type {Awaited<ReturnType<typeof followOwnRows>>} */ m,
    /** @type {{ between?: () => Promise<void>, reached: (id: string) => Promise<void> }} */ { between = async () => {}, reached }
  ) => {
    out.contacts += m.moved;
    out.general += m.general;
    out.people += m.people;
    const freed = await again(() => relistLeft(pool, m.left.filter((id) => !m.reached.includes(id))), retryMs);
    await between();
    for (const id of m.reached) await reached(id);
    for (const f of freed) await again(() => relistFreedKey(pool, f), retryMs);
  };
  let after = "0";
  for (;;) {
    const { rows: ids } = await pool.query(
      `SELECT e.row_id::text AS id FROM enrich_companies e
        WHERE e.row_id > $1::bigint AND ($2::text[] IS NULL OR e.client_tag = ANY($2::text[]))
          AND (e.duplicate_of IS NOT NULL OR EXISTS (SELECT 1 FROM enrich_company_duplicates d WHERE d.row_id = e.row_id))
        ORDER BY e.row_id LIMIT $3`,
      [after, scope, MARK_PAGE]
    );
    if (!ids.length) break;
    after = ids[ids.length - 1].id;
    const r = await inTransaction(pool, async (c) => {
      const res = {
        restored: 0, cleared: 0, busy: 0, queue: /** @type {string[]} */ ([]), relists: /** @type {Array<{ id: string, base: string | null }>} */ ([]),
        moved: { moved: 0, general: 0, people: 0, usableNew: 0, left: /** @type {string[]} */ ([]), reached: /** @type {string[]} */ ([]) },
      };
      const { rows: locked } = await c.query(
        `SELECT r.id::text AS id, r.run_status, r.table_id::text AS table_id, coalesce(e.passes, false) AS passes,
                (SELECT jsonb_build_object('status', x.status, 'value', x.value, 'note', x.note) FROM enrich_cells x
                  WHERE x.row_id = r.id AND x.column_key = '${DUPLICATE_COLUMN}') AS dup_cell,
                (SELECT x.value #>> '{}' FROM enrich_cells x WHERE x.row_id = r.id AND x.column_key = 'company_outcome' AND x.status = 'done') AS outcome_cell
           FROM enrich_rows r JOIN enrich_companies e ON e.row_id = r.id
          WHERE r.id = ANY($1::bigint[]) AND r.run_status <> 'running' ORDER BY r.id FOR UPDATE OF r SKIP LOCKED`,
        [ids.map((x) => x.id)]
      );
      res.busy = ids.length - locked.length;
      if (!locked.length) return res;
      /** @type {any[]} */
      const cells = [];
      for (const l of locked) {
        const v = l.dup_cell?.value && typeof l.dup_cell.value === "object" ? l.dup_cell.value : null;
        const untouched = l.dup_cell?.status === "done" && typeof v?.marked === "string" && text(l.dup_cell.note).startsWith(BACKFILL_NOTE);
        cells.push({ row_id: l.id, column_key: DUPLICATE_COLUMN, table_id: l.table_id, status: "skipped", value: null, display: null, note: SWITCHED_OFF_NOTE });
        if (untouched) {
          const was = typeof v.was === "string" && v.was ? v.was : null;
          if (was && l.outcome_cell === DUPLICATE_ROW_OUTCOME) {
            cells.push({ row_id: l.id, column_key: "company_outcome", table_id: l.table_id, status: "done", value: was, display: was, note: null });
          }
          // A row not done shows its status (relist reads it) until it is worked again.
          if (l.passes) res.relists.push({ id: l.id, base: l.run_status === "done" ? was : null });
          res.restored++;
        } else {
          if (l.run_status === "done" || l.run_status === "waiting") res.queue.push(l.id);
          res.cleared++;
        }
      }
      await c.query(CELLS_SQL, [JSON.stringify(cells)]);
      await c.query(`UPDATE enrich_companies SET duplicate_of = NULL, updated_at = now() WHERE row_id = ANY($1::bigint[]) AND duplicate_of IS NOT NULL`, [locked.map((l) => l.id)]);
      await c.query(`DELETE FROM enrich_company_duplicates WHERE row_id = ANY($1::bigint[])`, [locked.map((l) => l.id)]);
      // Their contacts back under them (build stage 10), in this transaction.
      res.moved = await followOwnRows(c, locked.map((l) => l.id));
      if (res.queue.length) {
        await c.query(
          `UPDATE enrich_rows SET run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now()
            WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting')`,
          [res.queue]
        );
      }
      return res;
    }, { retryMs });
    out.restored += r.restored;
    out.cleared += r.cleared;
    out.busy += r.busy;
    out.queued += r.queue.length;
    // The rows the contacts left first (a listing key one gives up is free for the row put back), then each restored row
    // relisted once its mark is gone (on the pool: a relist that lists may meet another row's listing of the same key at
    // that moment, and tries again, which a transaction could not), then a row the contacts reached that is neither
    // restored nor queued (its next pass relists a queued one).
    const restored = new Set(r.relists.map((x) => String(x.id)));
    const queued = new Set(r.queue.map(String));
    await afterMove(r.moved, {
      between: async () => {
        for (const x of r.relists) await again(() => relist(pool, x.id, { base: x.base }), retryMs);
      },
      reached: async (id) => {
        if (!restored.has(id) && !queued.has(id)) await again(() => relist(pool, id), retryMs);
      },
    });
  }
  // Any contact still under another row than the one it was found under, whose row is no longer marked (a mark cleared
  // some other way): moved back too, so --undo leaves no moved contact behind. A row still marked (being worked, left
  // above) keeps its contacts under its own row until --undo runs again.
  for (let from = "0"; ;) {
    const { rows: found } = await pool.query(
      `SELECT DISTINCT moved_from AS id FROM enrich_contacts
        WHERE moved_from IS NOT NULL AND moved_from > $1::bigint AND ($2::text[] IS NULL OR client_tag = ANY($2::text[]))
        ORDER BY moved_from LIMIT $3`,
      [from, scope, MARK_PAGE]
    );
    if (!found.length) break;
    from = String(found[found.length - 1].id);
    const m = await inTransaction(pool, (c) => followOwnRows(c, found.map((x) => String(x.id))), { retryMs });
    await afterMove(m, {
      reached: async (id) => {
        await again(() => relist(pool, id), retryMs);
      },
    });
  }
  // The own rows whose general email search holds another row's answer, read while the records still name them: queued,
  // so each searches for itself with the check off (a running one keeps the copy until its next pass drops it).
  const copied = (await copiedAnswerRows(pool, { tags: scope })).filter((x) => x.run_status === "done" || x.run_status === "waiting").map((x) => x.id);
  if (copied.length) {
    const q = await inTransaction(pool, (c) =>
      c.query(
        `UPDATE enrich_rows SET run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now()
          WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting')`,
        [copied]
      ), { retryMs });
    out.copied = q.rowCount ?? 0;
  }
  // The marks left (of rows gone, or with no summary), and the clients' records: the check is off, so nothing reads
  // them until it is on again. While a row was being worked, only the marks of rows that are gone (run it again).
  const m = await inTransaction(pool, (c) =>
    c.query(`DELETE FROM enrich_company_duplicates d WHERE ($1::text[] IS NULL OR d.client_tag = ANY($1::text[]))
              AND ($2::boolean OR NOT EXISTS (SELECT 1 FROM enrich_rows x WHERE x.id = d.row_id))`, [scope, !out.busy]), { retryMs });
  out.marksDropped = m.rowCount ?? 0;
  if (!out.busy) {
    const recs = await inTransaction(pool, (c) =>
      c.query(`DELETE FROM enrich_company_records WHERE $1::text[] IS NULL OR client_tag = ANY($1::text[])`, [scope]), { retryMs });
    out.records = recs.rowCount ?? 0;
  }
  // The listings put right (an --undo stopped before a page's relists left its rows as the marks had them).
  out.listings = await repairListing(pool, { tags: scope, retryMs });
  return out;
}

/** A path inside the repository (the review file names clients, and the repo is public). */
export function insideRepo(/** @type {string} */ file, /** @type {string} */ repo) {
  const norm = (/** @type {string} */ p) => p.replace(/\/+$/, "");
  const f = norm(file);
  const r = norm(repo);
  return f === r || f.startsWith(`${r}/`);
}
