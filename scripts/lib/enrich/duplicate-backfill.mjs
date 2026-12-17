// Today's duplicates (C6, migration 162, build stage 7): the rows of every
// client's Companies (pipeline) table already worked before the "Duplicate of"
// step was switched on, grouped by the company key and marked as the step
// would mark them. scripts/mark-duplicate-companies.mjs is its command; this
// module holds the rules, so the tests run them on their own.
//
// The scan (scanRows): every worked row (enrich_companies, companies_v2),
// paged by row id, with its row status, its domain input cell (the key's site
// is the input domain, as the step reads it), its Outcome and "Duplicate of"
// cells and its mark (enrich_company_duplicates). Each row is keyed in JS by
// companyKeyOf with the lists the worker uses (keyLists: the shared sites, a
// reviewer's splits), so there is no SQL copy of the rule. Rows not worked
// yet are left to the live step.
//
// The plan (planClient, pure; one client at a time, since keys never cross
// clients), the live step's rules applied to the rows as they are:
//   own row   only a row that passes the client's rules holds a company
//             (company-records.mjs): the row holding the key's record already
//             (a live or earlier claim wins) while it is still in the group and
//             passes; else, of the passing rows, one not in error first, the
//             listed one first (so as little as possible is unlisted), then the
//             lowest row id. A group with no passing row has no own row and
//             nothing in it is marked (the live step marks its rows only once a
//             passing row holds the company).
//   rule 4    a row with no city or state joins the oldest own row with the same
//             name and website, in its state when it has one, as the live
//             lookup orders them: the record's claim time (the backfill's own
//             claims all carry the time its claim step started), then the row
//             id, never a split key or a key split for this row, never a holder
//             in error, among the first 200. Else it groups with the other
//             no-place rows on its ns1 key.
//   marks     every other row of a group with an own row, when it is done,
//             waiting or in error. Queued, running and held rows are left to the
//             live step (they run it when they are worked). A row already marked
//             the same way is not written again, so a second run changes
//             nothing. A row marked earlier that the plan no longer marks (a
//             split, a key that changed) is queued, so the live step looks again.
//   claims    each own row's record, written before the switch goes on, with
//             INSERT ... ON CONFLICT DO NOTHING (live claims win); a record whose
//             holder is no longer its key's own row is replaced by compare-and-
//             set, or dropped when the group has no passing row any more; a
//             record held by a row the plan marks (a no-place row that now joins
//             a placed own row) is given up, as the live step gives it up.
//
// A mark writes, in one short transaction per page (the rows locked FOR UPDATE
// SKIP LOCKED, done, waiting or error only; each row keyed again and its own
// row read again first, so a row that changed since the scan is left to the
// live step):
//   - the "Duplicate of" cell: done, { row_id, key, rule, was, marked }, "Duplicate
//     of row N", its note naming the own row and the outcome it had before
//     ("was" is the Outcome cell's answer, for --undo; the live step keeps
//     was and marked while the own row and key stay the same);
//   - the Outcome cell, "Duplicate of another row", only on a done row that
//     passes the client's rules and is not on the never-contact list (the line
//     comes after the client's rules, so any other duplicate keeps its reason);
//   - its mark (enrich_company_duplicates) and enrich_companies.duplicate_of;
//   - its contacts (build stage 10): each General and People row's summary
//     found under it is put under the own row (enrich_contacts.company_row_id,
//     moved_from the duplicate: followOwnRows), so the own row is listed and
//     promoted with them and the duplicate's counts drop to 0;
//   - relist(row), on a row that passes: a done row with that outcome as its
//     base, a waiting or error row showing its status until it is worked again
//     (never listed: a duplicate is never wanted); on any other row whose
//     contacts moved, so its counts are right.
// After each page the marked rows' contacts are followed once more (a contact
// the worker wrote while the page's transaction held its row may have landed
// under that row; projectContact also reads the marks again after its write),
// then the rows other than the marked ones that lost contacts are relisted,
// then the own rows that gained contacts or waited "Listed under another
// row", then each listing key a listed duplicate gave up (relistFreedKey).
// Nothing is deleted: rows, cells, contacts, General and People rows and leads
// all stay.
//
// --undo switches the check off, puts each untouched mark of the backfill's
// back (the Outcome cell's answer and the relist base: no row is queued, so
// nothing is paid), moves every contact the marks moved back under the row it
// was found under (enrich_contacts.moved_from: exactly where it was), clears
// the marks and records of the clients, and queues the rows the live step
// marked (done or waiting), which then work as before the switch and may pay.
// It also queues each company's own row whose general email search holds
// another row's answer (C7 copies one only while the check is on): with the
// check off a row keeps only its own answers, so it then searches for itself
// and may pay.
//
// The review file (reviewSample, reviewCsv): 50 groups on a fixed seed,
// over-sampling the riskiest merges (should-fix d): two or more different
// websites of their own at two or more streets (10, half with two or more
// listed rows when there are), names made only of generic words (5), a
// client's name in 3 or more towns (5), rows with no city or state matched by
// name and website (5), then the design's strata (mixed sources, two-address
// and same-address pairs, 3 to 5, 6 to 20 and over 20 rows). Each line is one
// row of a group, with a blank "your_verdict": "no" takes that row out of its
// group, "all different" splits the whole group (enrich_company_splits, which
// the claim, this backfill and C7 all read through companyKeyOf);
// parseVerdicts reads them back for --apply --verdicts.
//
// SET LOCAL only, never a session SET. Reads run in read-only transactions.

import { companyKeyOf, isSplit, keyName, noPlaceRange, parseCompanyKey, siteProblem } from "./company-key.mjs";
import { countSharedSites, keyLists, refreshSharedSites, resetKeyListsCache } from "./company-key-lists.mjs";
import { addCompanySplit, DUPLICATE_COLUMN, savedRowId } from "./company-records.mjs";
import { DUPLICATE_ROW_OUTCOME } from "./company-template-v2.mjs";
import { bareDomain } from "./domain.mjs";
import { inTransaction, readOnly } from "./bulk-write.mjs";
import { followOwnRows, LISTED_WORDS, relist, relistFreedKey, relistLeft } from "./project-contacts.mjs";
import { FIRST_SEARCH, SECOND_SEARCH } from "./search-ledger.mjs";
import { normTag } from "./settings.mjs";

/** Rows the scan reads a page, and marks a page writes. */
export const SCAN_PAGE = 5_000;
export const MARK_PAGE = 200;
/** The review file's size and its fixed seed. */
export const REVIEW_SIZE = 50;
export const REVIEW_SEED = 20_261_217;
/** A client's name in this many towns or more is a chain's. */
export const CHAIN_TOWNS = 3;
/** The live rule-4 lookup reads this many candidates at most (company-records.mjs ownRowByNameAndSite). */
const NO_PLACE_CANDIDATES = 200;
/** The statuses a mark is written on: a row being worked, waiting its turn or held is left to the live step. */
const MARKABLE = new Set(["done", "waiting", "error"]);
/** The backfill's note starts so: --undo tells its untouched marks by it. */
export const BACKFILL_NOTE = "Marked on ";
/** What the "Duplicate of" step shows with the switch off (the engine's words). */
export const SWITCHED_OFF_NOTE = "Switched off: company_duplicates";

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

const SHORT = Object.freeze({
  n1: "same name, city and state",
  s1: "no name, and the same website, city and state",
  ns1: "same name and website; no city or state",
});

const text = (v) => (v == null ? "" : String(v));
/** A street or address compared loosely: lower case, letters and digits only. */
const addrKey = (v) => text(v).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const byNumber = (/** @type {{ n: number }} */ a, /** @type {{ n: number }} */ b) => a.n - b.n;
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
 *   state: string | null, key: string | null, rule: "n1" | "s1" | "ns1" | null, name: string, site: string | null,
 *   inputSite: string | null, ownSite: string | null, addr: string, src: string | null, passes: boolean, nc: boolean,
 *   listed: boolean, outcome: string | null, listingKey: string | null, dupOf: string | null, status: string,
 *   ownOutcome: string | null, dupCell: { status: string, rowId: string | null, key: string | null, untouched: boolean } | null,
 *   mark: { key: string, holder: string } | null }} Row
 *   n: the row id as a number (ordering); key, rule: its company key (null: none); site: the key's site (rule 2 and 4);
 *   inputSite: its domain input's bare domain (the live rule-4 lookup compares a holder's); ownSite: its website when it
 *   is its own (not shared), for the review's counts; addr: its address, compared loosely; dupCell: the "Duplicate of"
 *   cell (untouched: still the backfill's own mark)
 * @typedef {{ row_id: string, passes: boolean, at: number }} Rec  a company record (at: claimed_at in ms)
 * @typedef {{ row: Row, key: string, holder: string, rule: "n1" | "s1" | "ns1", matched: "key" | "name_and_site", rowKey: string }} Mark
 * @typedef {{ key: string, rule: "n1" | "s1" | "ns1", own: Row, dups: Row[], matched: Row[], kind: "placed" | "no_place",
 *   sites: number, addrs: number, srcs: number, listedRows: number, chain: boolean, generic: boolean, risky: boolean }} MergeGroup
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
         d.key AS mark_key, d.holder_row_id::text AS mark_holder
    FROM enrich_companies e
    JOIN enrich_rows r ON r.id = e.row_id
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
    key: k?.key ?? null, rule: k?.rule ?? null, name: k?.name ?? keyName(r.company), site: k?.site ?? null,
    inputSite: bareDomain(r.domain_input), ownSite: own && siteProblem(own, lists) === null ? own : null, addr: addrKey(r.address),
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
 * The company records of the clients (all when tags is null), by client.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null }} [opts]
 * @returns {Promise<Map<string, Map<string, Rec>>>}
 */
export async function readRecords(pool, { tags = null } = {}) {
  const rows = await readOnly(pool, (c) =>
    c.query(
      `SELECT client_tag, key, row_id::text AS row_id, passes, (extract(epoch FROM claimed_at) * 1000)::float8 AS at
         FROM enrich_company_records WHERE $1::text[] IS NULL OR client_tag = ANY($1::text[])`,
      [tags?.length ? tags : null]
    ).then((r) => r.rows)
  );
  /** @type {Map<string, Map<string, Rec>>} */
  const out = new Map();
  for (const r of rows) {
    let m = out.get(r.client_tag);
    if (!m) out.set(r.client_tag, (m = new Map()));
    m.set(r.key, { row_id: r.row_id, passes: r.passes === true, at: Number(r.at) });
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

/** The own row's order among a group's passing rows: not in error, listed, lowest id. */
function ownOrder(/** @type {Row} */ a, /** @type {Row} */ b) {
  return (a.status === "error" ? 1 : 0) - (b.status === "error" ? 1 : 0) || (a.listed ? 0 : 1) - (b.listed ? 0 : 1) || a.n - b.n;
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
  /** @type {Map<string, { key: string, rule: "n1" | "s1" | "ns1", rows: Row[] }>} */
  const groups = new Map();
  const add = (/** @type {Row} */ r) => {
    const g = groups.get(/** @type {string} */ (r.key));
    if (g) g.rows.push(r);
    else groups.set(/** @type {string} */ (r.key), { key: /** @type {string} */ (r.key), rule: /** @type {any} */ (r.rule), rows: [r] });
  };
  let noKey = 0;
  /** @type {Row[]} */
  const noPlace = [];
  for (const r of rows) {
    if (!r.key) noKey++;
    else if (r.rule === "ns1") noPlace.push(r);
    else add(r);
  }

  /** @type {Map<string, { own: Row | null, rec: Rec | null, at: number }>} */
  const owns = new Map();
  const choose = (/** @type {{ key: string, rows: Row[] }} */ g) => {
    const rec = recs.get(g.key) ?? null;
    const holder = rec ? byId.get(rec.row_id) : undefined;
    if (rec && holder && holder.key === g.key && holder.passes) {
      owns.set(g.key, { own: holder, rec, at: rec.at });
      return;
    }
    const own = g.rows.filter((r) => r.passes).sort(ownOrder)[0] ?? null;
    owns.set(g.key, { own, rec, at: claimAt });
  };
  for (const g of groups.values()) choose(g);

  // Rule 4: a no-place row joins the oldest own row (by claim time, then row id) with the same name and website. The
  // placed own rows are kept by name, each name's in that order, so a row reads only its own name's.
  /** @type {Map<string, Array<{ key: string, own: Row, at: number }>>} */
  const ownByName = new Map();
  const ownN1 = [...groups.values()]
    .filter((g) => g.rule === "n1" && owns.get(g.key)?.own)
    .map((g) => ({ key: g.key, own: /** @type {Row} */ (owns.get(g.key)?.own), at: /** @type {number} */ (owns.get(g.key)?.at) }))
    .sort((a, b) => a.at - b.at || a.own.n - b.own.n);
  for (const o of ownN1) {
    const name = parseCompanyKey(o.key)?.name;
    if (!name) continue;
    const list = ownByName.get(name);
    if (list) list.push(o);
    else ownByName.set(name, [o]);
  }
  /** @type {Mark[]} */
  const matched = [];
  for (const r of noPlace) {
    const range = noPlaceRange(r.company, r.state);
    let hit = null;
    if (range && r.site) {
      const firsts = (ownByName.get(r.name) ?? [])
        .filter((o) => o.key.startsWith(range.from) && o.own.status !== "error" && o.own.id !== r.id)
        .slice(0, NO_PLACE_CANDIDATES);
      hit = firsts.find((o) => !parseCompanyKey(o.key)?.splitRow && !isSplit(lists, tag, o.key, r.id) && o.own.inputSite === r.site) ?? null;
    }
    if (hit) matched.push({ row: r, key: hit.key, holder: hit.own.id, rule: "ns1", matched: "name_and_site", rowKey: /** @type {string} */ (r.key) });
    else add(r);
  }
  for (const g of groups.values()) if (g.rule === "ns1" && !owns.has(g.key)) choose(g);

  // Claims, and records that no longer stand.
  /** @type {Array<{ key: string, row: string, replace: string | null }>} */
  const claims = [];
  /** @type {Array<{ key: string, holder: string }>} */
  const releases = [];
  for (const g of groups.values()) {
    const o = /** @type {{ own: Row | null, rec: Rec | null }} */ (owns.get(g.key));
    if (o.own && (!o.rec || o.rec.row_id !== o.own.id)) claims.push({ key: g.key, row: o.own.id, replace: o.rec ? o.rec.row_id : null });
    else if (!o.own && o.rec) releases.push({ key: g.key, holder: o.rec.row_id });
  }
  for (const [key, rec] of recs) {
    if (groups.has(key)) continue;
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
  /** @type {Map<string, Mark[]>} */
  const matchedBy = new Map();
  for (const m of matched) {
    const l = matchedBy.get(m.key);
    if (l) l.push(m);
    else matchedBy.set(m.key, [m]);
  }
  let noOwn = 0;
  for (const g of groups.values()) {
    const own = owns.get(g.key)?.own ?? null;
    if (!own) {
      if (g.rows.length > 1) noOwn++;
      continue;
    }
    const dups = g.rows.filter((r) => r !== own);
    for (const r of dups) want({ row: r, key: g.key, holder: own.id, rule: g.rule, matched: "key", rowKey: g.key });
    const extra = matchedBy.get(g.key) ?? [];
    for (const m of extra) want(m);
    if (!dups.length && !extra.length) continue;
    const all = [own, ...dups, ...extra.map((m) => m.row)];
    const sites = new Set(all.map((r) => r.ownSite).filter(Boolean));
    const addrs = new Set(all.map((r) => r.addr).filter(Boolean));
    merges.push({
      key: g.key, rule: g.rule, own, dups, matched: extra.map((m) => m.row), kind: g.rule === "ns1" || (!dups.length && extra.length) ? "no_place" : "placed",
      sites: sites.size, addrs: addrs.size, srcs: new Set(all.map((r) => r.src).filter(Boolean)).size,
      listedRows: all.filter((r) => r.listed).length, chain: false, generic: genericName(own.company), risky: sites.size >= 2 && addrs.size >= 2,
    });
  }
  // A chain's name: the client has it in CHAIN_TOWNS towns or more.
  /** @type {Map<string, number>} */
  const towns = new Map();
  for (const g of groups.values()) if (g.rule === "n1") {
    const name = parseCompanyKey(g.key)?.name;
    if (name) towns.set(name, (towns.get(name) ?? 0) + 1);
  }
  for (const m of merges) {
    const name = parseCompanyKey(m.key)?.name;
    m.chain = Boolean(name) && (towns.get(/** @type {string} */ (name)) ?? 0) >= CHAIN_TOWNS;
  }
  // Marked earlier, not a duplicate now: the live step looks again.
  const stale = rows.filter((r) => (r.mark || r.dupOf) && !wanted.has(r.id));
  // A record held by a row the plan marks (a no-place row that now joins a placed own row, say) is given up, as the
  // live step gives it up when the row is marked.
  const claimed = new Set(claims.map((c) => c.key));
  const released = new Set(releases.map((x) => x.key));
  for (const [key, rec] of recs) {
    if (wanted.has(rec.row_id) && !claimed.has(key) && !released.has(key)) releases.push({ key, holder: rec.row_id });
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
          if (next.key && next.key === mg.key) relistOwn++;
          else relistOther++;
        }
      }
    }
  }

  const passingMarks = marks.filter((m) => m.row.passes).length;
  return {
    tag, groups: merges, marks, claims, releases, stale, matched,
    stats: {
      rows: rows.length, noKey, noOwnGroups: noOwn, groups: merges.length, marks: marks.length, already, passingMarks,
      listedMarks: marks.filter((m) => m.row.listed).length, listedGroups: merges.filter((g) => [...g.dups, ...g.matched].some((r) => r.listed)).length,
      noPlaceMatched: matched.length, noPlaceGrouped: [...groups.values()].filter((g) => g.rule === "ns1" && owns.get(g.key)?.own).reduce((n, g) => n + g.rows.length - 1, 0),
      left, claims: claims.filter((c) => !c.replace).length, replaced: claims.filter((c) => c.replace).length, releases: releases.length, stale: stale.length,
      riskyGroups: merges.filter((g) => g.risky).length, riskyListed: merges.filter((g) => g.risky && g.listedRows >= 2).length,
      unlisted, unlistedOwnOtherSite, unlistedOwnNoSite, relistOwn, relistOther,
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

/** The strata, in the order a group is assigned (its first match), with how many each takes. */
export const STRATA = Object.freeze([
  { kind: "different_websites", quota: 10, test: (/** @type {MergeGroup} */ g) => g.risky },
  { kind: "generic_name", quota: 5, test: (/** @type {MergeGroup} */ g) => g.generic && g.addrs >= 2 },
  { kind: "chain", quota: 5, test: (/** @type {MergeGroup} */ g) => g.chain && g.addrs >= 2 },
  { kind: "no_city_or_state", quota: 5, test: (/** @type {MergeGroup} */ g) => g.matched.length > 0 },
  { kind: "mixed_sources", quota: 4, test: (/** @type {MergeGroup} */ g) => g.srcs >= 2 },
  { kind: "two_addresses", quota: 5, test: (/** @type {MergeGroup} */ g) => 1 + g.dups.length + g.matched.length === 2 && g.addrs === 2 },
  { kind: "same_address", quota: 4, test: (/** @type {MergeGroup} */ g) => 1 + g.dups.length + g.matched.length === 2 && g.addrs <= 1 },
  { kind: "rows_3_to_5", quota: 4, test: (/** @type {MergeGroup} */ g) => { const n = 1 + g.dups.length + g.matched.length; return n >= 3 && n <= 5; } },
  { kind: "rows_6_to_20", quota: 4, test: (/** @type {MergeGroup} */ g) => { const n = 1 + g.dups.length + g.matched.length; return n >= 6 && n <= 20; } },
  { kind: "over_20_rows", quota: 4, test: (/** @type {MergeGroup} */ g) => 1 + g.dups.length + g.matched.length > 20 },
]);

/** Why a group was picked, in words (the review file's "why" column). */
function whyWords(/** @type {MergeGroup} */ g) {
  const n = 1 + g.dups.length + g.matched.length;
  return [
    `${n} rows`, `${g.addrs} ${g.addrs === 1 ? "address" : "addresses"}`, `${g.sites} ${g.sites === 1 ? "website" : "websites"} of their own`,
    g.listedRows ? `${g.listedRows} listed` : null, g.chain ? "a chain's name" : null, g.generic ? "a generic name" : null,
    g.srcs >= 2 ? `${g.srcs} sources` : null, g.matched.length ? `${g.matched.length} with no city or state` : null,
  ].filter(Boolean).join("; ");
}

/**
 * The review sample: REVIEW_SIZE groups on a fixed seed, stratum by stratum
 * (STRATA; the first, two or more websites at two or more streets, takes half
 * its quota from groups with two or more listed rows when it can), then any
 * groups left to fill it.
 *
 * @param {Array<MergeGroup & { tag: string }>} groups  every client's merge groups, each with its tag
 * @param {{ seed?: number, size?: number }} [opts]
 * @returns {Array<{ group: MergeGroup & { tag: string }, kind: string, why: string }>}
 */
export function reviewSample(groups, { seed = REVIEW_SEED, size = REVIEW_SIZE } = {}) {
  const rand = seeded(seed);
  const order = [...groups].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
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
    if (s.kind === "different_websites") {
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

/** The review file's columns, in order. */
export const REVIEW_COLUMNS = Object.freeze([
  "group", "kind", "why", "client", "cleaned_name", "city", "state", "key", "rows", "addresses", "websites", "sources", "passing", "listed",
  "row_id", "role", "match", "name", "address", "website", "source", "outcome_now", "listed_now", "passes", "status", "your_verdict",
]);

const csvCell = (/** @type {unknown} */ v) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The review file: one line per row of each sampled group (its own row
 * first), the group's columns repeated, and a blank your_verdict. details:
 * each row's name, address, website, city, state, source, outcome, listed,
 * passes and status as read for the file (by row id).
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
      state: ownD.state ?? p?.state ?? "", key: g.key, rows: all.length, addresses: g.addrs, websites: g.sites, sources: g.srcs,
      passing: all.filter((r) => r.passes).length, listed: all.filter((r) => r.listed).length,
    };
    for (const m of members) {
      const d = details.get(m.r.id) ?? {};
      const line = {
        ...group, row_id: m.r.id, role: m.role, match: m.match, name: d.company ?? m.r.company ?? "", address: d.address ?? "",
        website: d.website ?? d.domain ?? "", source: d.source ?? "", outcome_now: d.outcome ?? "", listed_now: d.listed ? "yes" : "no",
        passes: d.passes ? "yes" : "no", status: d.run_status ?? "", your_verdict: "",
      };
      lines.push(REVIEW_COLUMNS.map((c) => csvCell(/** @type {any} */ (line)[c])).join(","));
    }
  });
  return `${lines.join("\n")}\n`;
}

/**
 * The details the review file shows of some rows, by row id (read-only).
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
              coalesce(e.passes, false) AS passes, r.run_status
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
 * variants) takes that row out of its group (a split of the row), "all
 * different" splits the whole group (row 0); blank or "yes" changes nothing.
 * Any other word is refused, with its line, so nothing is guessed.
 *
 * @param {string} csv
 * @returns {{ splits: Array<{ clientTag: string, key: string, rowId: string, line: number, match: string }>, bad: string[] }}
 */
export function parseVerdicts(csv) {
  const [head, ...rows] = parseCsv(csv);
  const at = (/** @type {string} */ c) => (head ?? []).indexOf(c);
  const need = ["client", "key", "row_id", "match", "your_verdict"];
  const missing = need.filter((c) => at(c) < 0);
  if (missing.length) return { splits: [], bad: [`the file lacks the column(s) ${missing.join(", ")}`] };
  /** @type {Array<{ clientTag: string, key: string, rowId: string, line: number, match: string }>} */
  const splits = [];
  const bad = [];
  const seen = new Set();
  rows.forEach((r, i) => {
    const v = (r[at("your_verdict")] ?? "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[.!]$/, "");
    const tag = normTag(r[at("client")]);
    const key = (r[at("key")] ?? "").trim();
    const row = (r[at("row_id")] ?? "").trim();
    if (SAME.has(v)) return;
    const p = parseCompanyKey(key);
    if (!tag || !p || p.rule === "r1" || p.splitRow || !savedRowId(row)) {
      bad.push(`line ${i + 2}: the client, key or row id is not one the review file writes`);
      return;
    }
    let s;
    if (NOT_SAME.has(v)) s = { clientTag: tag, key, rowId: row, line: i + 2, match: (r[at("match")] ?? "").trim() };
    else if (ALL_DIFFERENT.has(v)) s = { clientTag: tag, key, rowId: "0", line: i + 2, match: "key" };
    else {
      bad.push(`line ${i + 2}: "${v.slice(0, 40)}" is not a verdict (blank or yes: the same company; no: this row is not; all different: no two rows are)`);
      return;
    }
    const k = `${s.clientTag}|${s.key}|${s.rowId}`;
    if (!seen.has(k)) {
      seen.add(k);
      splits.push(s);
    }
  });
  return { splits, bad };
}

/**
 * The lists with a reviewer's verdicts added to their splits, in memory (the
 * dry run shows what the verdicts would change before --apply writes them).
 *
 * @param {KeyLists} lists
 * @param {ReturnType<typeof parseVerdicts>["splits"]} splits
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
 * Writes the reviewer's splits (addCompanySplit, which also queues the rows
 * it concerns, and takes a row taken out of its company out of the company's
 * general email record). A row split is written only while the row is still
 * under that key (its own key; a row matched by name and website, under the
 * own row's), so a verdict on a row that has changed since the review is left
 * out.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {ReturnType<typeof parseVerdicts>["splits"]} splits
 * @param {{ lists: KeyLists }} opts
 * @returns {Promise<{ added: number, kept: number, skipped: Array<{ line: number, why: string }> }>}
 */
export async function writeVerdicts(pool, splits, { lists }) {
  const out = { added: 0, kept: 0, skipped: /** @type {Array<{ line: number, why: string }>} */ ([]) };
  const ids = splits.filter((s) => s.rowId !== "0").map((s) => s.rowId);
  const rows = ids.length
    ? (await pool.query(
        `SELECT e.row_id::text AS id, e.client_tag, e.company, e.city, e.state,
                (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input
           FROM enrich_companies e WHERE e.row_id = ANY($1::bigint[])`,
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
      }
    }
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
 * Drops the records of rows that are gone, then writes the plan's claims:
 * new records (ON CONFLICT DO NOTHING, so a live claim wins), replacements
 * (compare-and-set on the holder the plan read) and releases.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {Array<ReturnType<typeof planClient>>} plans
 * @param {{ claimAt: number, tags?: string[] | null, retryMs?: number }} opts
 * @returns {Promise<{ gone: number, claimed: number, replaced: number, released: number }>}
 */
export async function writeClaims(pool, plans, { claimAt, tags = null, retryMs }) {
  const out = { gone: 0, claimed: 0, replaced: 0, released: 0 };
  const g = await inTransaction(pool, (c) =>
    c.query(
      `DELETE FROM enrich_company_records r WHERE ($1::text[] IS NULL OR r.client_tag = ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM enrich_rows x WHERE x.id = r.row_id)`,
      [tags?.length ? tags : null]
    ), { retryMs });
  out.gone = g.rowCount ?? 0;
  const at = new Date(claimAt).toISOString();
  for (const p of plans) {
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
    const swaps = p.claims.filter((x) => x.replace);
    for (const x of swaps) {
      const r = await inTransaction(pool, (c) =>
        c.query(
          `UPDATE enrich_company_records SET row_id = $3::bigint, passes = true, claimed_at = $5::timestamptz
            WHERE client_tag = $1 AND key = $2 AND row_id = $4::bigint`,
          [p.tag, x.key, x.row, x.replace, at]
        ), { retryMs });
      out.replaced += r.rowCount ?? 0;
    }
    for (const x of p.releases) {
      const r = await inTransaction(pool, (c) =>
        c.query(`DELETE FROM enrich_company_records WHERE client_tag = $1 AND key = $2 AND row_id = $3::bigint`, [p.tag, x.key, x.holder]), { retryMs });
      out.released += r.rowCount ?? 0;
    }
  }
  return out;
}

// A page's rows as they are now (each keyed again before its mark is written).
const MARK_STATE_SQL = `
  SELECT e.row_id::text AS id, e.client_tag AS tag, e.table_id::text AS table_id, e.company, e.city, e.state,
         coalesce(e.passes, false) AS passes, coalesce(e.never_contact, false) AS never_contact, coalesce(e.listed, false) AS listed,
         e.outcome, e.company_key AS listing_key, r.run_status,
         (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input,
         (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'company_outcome' AND c.status = 'done') AS own_outcome
    FROM enrich_companies e JOIN enrich_rows r ON r.id = e.row_id
   WHERE e.row_id = ANY($1::bigint[])`;

const CELLS_SQL = `
  INSERT INTO enrich_cells AS e (row_id, column_key, table_id, status, value, display, note, input_hash, runs, updated_at)
  SELECT x.row_id, x.column_key, x.table_id, x.status, x.value, x.display, x.note, NULL, 0, now()
    FROM jsonb_to_recordset($1::jsonb) AS x(row_id bigint, column_key text, table_id uuid, status text, value jsonb, display text, note text)
  ON CONFLICT (row_id, column_key) DO UPDATE
    SET status = EXCLUDED.status, value = EXCLUDED.value, display = EXCLUDED.display, note = EXCLUDED.note,
        input_hash = NULL, updated_at = now()`;

/**
 * The marks of one client, written a page at a time (see the top of this
 * file), each marked row's contacts moved under its own row in the same
 * transaction (build stage 10), and followed once more after its commit (a
 * contact written meanwhile). Then the rows other than the marked ones that
 * lost contacts are relisted, then the own rows that gained contacts or waited
 * on a listing key a duplicate gave up, then each freed key (relistFreedKey).
 * checkRoom, when given, is asked between pages and stops the writes while it
 * answers false (the database grew past its bulk write limit).
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {ReturnType<typeof planClient>} plan
 * @param {{ lists: KeyLists, day: string, pageRows?: number, retryMs?: number, checkRoom?: () => Promise<boolean>,
 *           log?: (line: string) => void }} opts
 * @returns {Promise<{ marked: number, outcomes: number, unlisted: number, changed: number, busy: number, relisted: number,
 *   freedListed: number, contacts: number, general: number, people: number, usableNew: number, stopped: boolean }>}
 *   relisted: own rows listed that were not; contacts: moved (general, people; usableNew: usable and not already a lead)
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
        ids: /** @type {string[]} */ ([]),
      };
      const ids = page.map((m) => m.row.id);
      const { rows: locked } = await c.query(
        `SELECT id::text AS id FROM enrich_rows WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting', 'error') ORDER BY id FOR UPDATE SKIP LOCKED`,
        [ids]
      );
      const lockedIds = new Set(locked.map((x) => x.id));
      res.busy = ids.length - lockedIds.size;
      if (!lockedIds.size) return res;
      const { rows: state } = await c.query(MARK_STATE_SQL, [[...lockedIds]]);
      const now = new Map(state.map((s) => [s.id, s]));
      const keys = [...new Set(page.map((m) => m.key))];
      const { rows: recs } = await c.query(`SELECT key, row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 AND key = ANY($2::text[])`, [plan.tag, keys]);
      const holderOf = new Map(recs.map((x) => [x.key, x.row_id]));
      /** @type {any[]} */
      const cells = [];
      /** @type {any[]} */
      const dups = [];
      /** @type {Array<{ id: string, base: string | null }>} */
      const relists = [];
      for (const m of page) {
        if (!lockedIds.has(m.row.id)) continue;
        const s = now.get(m.row.id);
        const k = s ? companyKeyOf({ company: s.company, city: s.city, state: s.state, domain: s.domain_input, clientTag: s.tag, rowId: s.id }, lists) : null;
        const holder = holderOf.get(m.key);
        if (!s || k?.key !== m.rowKey || !holder || holder === m.row.id) {
          res.changed++;
          continue;
        }
        const outcome = s.run_status === "done" && s.passes && !s.never_contact;
        const why = SHORT[m.rule];
        cells.push({
          row_id: s.id, column_key: DUPLICATE_COLUMN, table_id: s.table_id, status: "done",
          value: { row_id: Number(holder), key: m.key, rule: m.rule, was: s.own_outcome ?? null, marked: day },
          display: `Duplicate of row ${holder}`,
          note: `${BACKFILL_NOTE}${day} with today's duplicates: same company as row ${holder} (${why}).` +
            `${s.outcome ? ` Its outcome before was '${s.outcome}'.` : ""} This row makes no paid step; nothing on it is deleted.`,
        });
        if (outcome) {
          cells.push({ row_id: s.id, column_key: "company_outcome", table_id: s.table_id, status: "done", value: DUPLICATE_ROW_OUTCOME, display: DUPLICATE_ROW_OUTCOME, note: null });
          res.outcomes++;
        }
        dups.push({ row_id: s.id, key: m.key, holder, passes: s.passes });
        if (s.passes) relists.push({ id: s.id, base: outcome ? DUPLICATE_ROW_OUTCOME : null });
        if (s.listed) {
          res.unlisted++;
          if (s.listing_key) res.freed.push({ key: s.listing_key, except: s.id });
        }
        res.owns.add(holder);
        res.marked++;
      }
      if (!dups.length) return res;
      await c.query(CELLS_SQL, [JSON.stringify(cells)]);
      await c.query(
        `INSERT INTO enrich_company_duplicates AS d (row_id, client_tag, key, holder_row_id, passes)
         SELECT x.row_id, $1::text, x.key, x.holder, x.passes FROM jsonb_to_recordset($2::jsonb) AS x(row_id bigint, key text, holder bigint, passes boolean)
         ON CONFLICT (row_id) DO UPDATE
            SET client_tag = EXCLUDED.client_tag, key = EXCLUDED.key, holder_row_id = EXCLUDED.holder_row_id, passes = EXCLUDED.passes,
                marked_at = CASE WHEN d.client_tag = EXCLUDED.client_tag AND d.key = EXCLUDED.key AND d.holder_row_id = EXCLUDED.holder_row_id
                                 THEN d.marked_at ELSE now() END`,
        [plan.tag, JSON.stringify(dups)]
      );
      await c.query(
        `UPDATE enrich_companies e SET duplicate_of = x.holder, updated_at = now()
           FROM jsonb_to_recordset($1::jsonb) AS x(row_id bigint, holder bigint) WHERE e.row_id = x.row_id`,
        [JSON.stringify(dups.map((d) => ({ row_id: d.row_id, holder: d.holder })))]
      );
      // Their contacts follow the company's own row (build stage 10), in this transaction.
      res.ids = dups.map((d) => String(d.row_id));
      res.moved = await followOwnRows(c, res.ids);
      // A duplicate is never wanted, so these only ever unlist (no listing key is taken here): the passing ones with
      // their outcome as base, then any other marked row whose contacts moved, so its counts drop to 0.
      const marked = new Set(dups.map((d) => String(d.row_id)));
      const relisted = new Set();
      for (const x of relists) {
        await relist(c, x.id, { base: x.base });
        relisted.add(String(x.id));
      }
      for (const id of res.moved.left) if (marked.has(id) && !relisted.has(id)) await relist(c, id);
      res.moved.left = res.moved.left.filter((id) => !marked.has(id));
      return res;
    }, { retryMs });
    // The marked rows' contacts followed once more after the commit (only what changes is written): a contact the worker
    // wrote while its row's mark was being written here waited for the row's lock and may have gone under the row it was
    // found under (projectContact reads the marks again after its write too; this narrows it from this side).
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
    const left = [...new Set([...r.moved.left, ...(late?.left ?? [])])];
    const reached = [...new Set([...r.moved.reached, ...(late?.reached ?? [])])];
    // Any other row that lost contacts first (a listing key it gives up is free), then the company's own rows that gained
    // contacts or waited on a freed listing key, then anyone else waiting on a freed key.
    const freedLeft = await relistLeft(pool, left);
    for (const id of new Set([...r.owns, ...reached])) {
      if (!reached.includes(id) && ownById.get(id)?.outcome !== LISTED_WORDS.taken) continue;
      const x = await relist(pool, id);
      if (x.listed && !x.wasListed) out.relisted++;
    }
    for (const f of r.freed) out.freedListed += await relistFreedKey(pool, { clientTag: plan.tag, key: f.key, except: f.except });
    for (const f of freedLeft) out.freedListed += await relistFreedKey(pool, f);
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

/**
 * The --apply steps after the checks: refresh the shared sites, write the
 * reviewer's splits, scan and plan, claim, switch on and wait, mark (each
 * marked row's contacts moved under its own row), and one catch-up pass over
 * what changed meanwhile (the same steps again: rows already marked are not
 * written twice). Returns each step's counts.
 * switchTags: the clients the check is switched on for (every client with a
 * Companies table in scope); left out, the clients scanned.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags: string[] | null, switchTags?: string[] | null, verdicts?: ReturnType<typeof parseVerdicts>["splits"], settleMs?: number,
 *           retryMs?: number, checkRoom?: () => Promise<boolean>, log?: (line: string) => void, now?: () => Date }} opts
 */
export async function applyBackfill(pool, { tags, switchTags = null, verdicts = [], settleMs = 35_000, retryMs = 5_000, checkRoom, log = () => {},
  now = () => new Date() }) {
  const result = { shared: 0, verdicts: /** @type {any} */ (null), passes: /** @type {any[]} */ ([]), switched: /** @type {any} */ (null), stopped: false };
  const refreshed = await refreshSharedSites(pool);
  result.shared = refreshed.domains;
  log(`Shared websites refreshed: ${refreshed.domains.toLocaleString("en-US")} domains used by more than 3 names.`);
  resetKeyListsCache();
  if (verdicts.length) {
    result.verdicts = await writeVerdicts(pool, verdicts, { lists: await keyLists(pool) });
    log(`The review's verdicts: ${result.verdicts.added} split(s) written, ${result.verdicts.kept} already there, ${result.verdicts.skipped.length} left out.`);
    resetKeyListsCache();
  }
  const day = now().toISOString().slice(0, 10);
  for (const pass of ["first", "catch-up"]) {
    const lists = await keyLists(pool);
    const scanned = await scanRows(pool, { tags, lists });
    const records = await readRecords(pool, { tags });
    const claimAt = now().getTime();
    const plans = [...scanned.entries()].map(([tag, rows]) => planClient({ tag, rows, records: records.get(tag) ?? null, lists, claimAt }));
    const claims = await writeClaims(pool, plans, { claimAt, tags, retryMs });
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
 * too, so every moved contact is where it was found. Rows being worked are
 * left, their contacts under their own row (run it again).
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
  const out = { switched, restored: 0, cleared: 0, queued: 0, copied: 0, busy: 0, records: 0, marksDropped: 0, contacts: 0, general: 0, people: 0 };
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
    const freed = await relistLeft(pool, m.left.filter((id) => !m.reached.includes(id)));
    await between();
    for (const id of m.reached) await reached(id);
    for (const f of freed) await relistFreedKey(pool, f);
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
        for (const x of r.relists) await relist(pool, x.id, { base: x.base });
      },
      reached: async (id) => {
        if (!restored.has(id) && !queued.has(id)) await relist(pool, id);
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
        await relist(pool, id);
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
  return out;
}

/** A path inside the repository (the review file names clients, and the repo is public). */
export function insideRepo(/** @type {string} */ file, /** @type {string} */ repo) {
  const norm = (/** @type {string} */ p) => p.replace(/\/+$/, "");
  const f = norm(file);
  const r = norm(repo);
  return f === r || f.startsWith(`${r}/`);
}
