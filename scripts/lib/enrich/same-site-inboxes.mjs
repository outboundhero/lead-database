// held_general_email's third lookup (migration 171): the general inbox that
// another Companies row at the same website, in the same town, already found,
// when that address is a lead. One company's inbox is reused across clients
// (and within one), for website rows only:
//
//   the rows    any client's enrich_companies row but this one, whose domain
//               is this row's (bareDomain of its input domain) and whose city
//               and state are this row's (trimmed, any case; the state as its
//               code or its full name, as the same-company lookup takes it).
//               No domain, or no city or state: no lookup. C6's rule is the
//               same: one name, town and website are one company, while a
//               chain's other towns are other companies.
//   its domain  the summary's domain is the website chain's (use_domain),
//               else the input domain (project-company.mjs). The step can't
//               read use_domain: the website chain runs after it, behind
//               safe_to_run, which reads never_contact, which reads this step.
//               So this row's input domain meets the site the other rows were
//               worked under. A row with no input domain, or one the website
//               chain would move, is not looked up: it is searched, as before.
//   the site    only the business's own (company-key.mjs siteProblem with
//               keyLists): never free mail, a fit exclusion, a shared site (one
//               more than 3 names use), a directory, a website builder or a
//               link page, and none at all while the lists are not loaded
//   what counts an address that is a lead and not on the never-contact list
//               (neither is_suppressed nor in suppressed_emails): usable, or
//               bounced, which held_email searches past and excludes as it
//               does the other lookups' (option B); never a lead the promotion
//               of a taken-back Facebook contact made (the C8 fix's review, H1:
//               company-actions.mjs leaves it out of these hits as it does of
//               the other two lookups' finds). A never-contact address
//               found here is left out, so this lookup never sets held_email's
//               never_contact, which is all the people side reads of it
//               (safe_to_run, held_people, people_at_company, C#41, C#48,
//               C#56). It is still never sent to: if C#31 or C#32 find it, its
//               General row's own database check stops it. An address only in
//               the copy of Email Bison is not a lead, and is not counted.
//   its own     the addresses this row found itself never count, however many
//               other rows carry them (reviews R1, R1b, R1c and R1d): its
//               summary's general email unless that summary was found by the
//               database (found_by 'database'), held or not; every address its
//               own general contacts carry (enrich_contacts, kind 'general':
//               those listed under it, its duplicates' too, and those found
//               under it but listed under its own row, C6's moved_from) unless
//               the database supplied it (found_by 'database'); and every
//               address its own C#34 cell lists (enrich_cells, key
//               extract_urls_and_emails_from_text, find_emails_in_text's
//               { urlsAndEmails: [{ type, value, found_in }] }), or its own
//               Facebook check's cell lists (key facebook_email, C8: the
//               address it accepted, in the same shape, found_in 'facebook'; a
//               page it did not accept lists nothing), unless the database
//               supplied it (found_in 'database'). C#36 copies an
//               item's found_in to its General row, a contact's found_by is its
//               General row's found_in, and relist() writes the summary's
//               general_email and found_by from one of them, the first usable
//               general one (those not held first, then by row_id). C#34 says
//               'database' only for the address C#30 gave it, which is
//               held_email's; any other finder (claygent_1, claygent_2, aiark,
//               facebook), or none, is the row's own. Held is no sign of the
//               database (R1b): a contact, and so a summary, is held too when
//               the row's own search found an address that was already a lead,
//               or in the copy of Email Bison, by the time its General row
//               checked it. Nor is the summary's address the only one the row
//               found (R1c): a search can find several, and the summary names
//               one. Nor is every address it found a contact (R1d): C#36 writes
//               at most company_pipeline.inboxes_per_company of C#34's
//               addresses as General rows and only counts the rest, and a
//               General row has no contact until it is worked. C#34's cell
//               lists them all, and the Facebook check's cell the one address
//               the Facebook steps accepted (C#36's second compile writes its
//               General row from that cell, not from C#34's); the pass that
//               writes a General row saves the cell it was written from with it
//               (the worker before the write), so the row's next pass reads the
//               address whether that row is worked or not.
//               Otherwise row H, held through this lookup by row G's find,
//               carries that address in its summary (and so does a row that
//               found one of G's other addresses itself), and G's next pass
//               (people runs and Run 2 asks queue done rows again) is held by
//               its own find through H's copy: its C#31 and C#32 skipped, its
//               search's cell lost, its outcome rewritten. H's contact for that
//               address, and its C#34 item, were found by the database, so they
//               are kept and H's own passes stay held. The three are read after
//               the read, each only while an address is left to ask about: the
//               summary by its primary key (OWN_INBOX_SQL), then the contacts
//               through 125's and 164's indexes on enrich_contacts
//               (OWN_CONTACTS_SQL, a handful of rows), then the C#34 cell and the
//               Facebook check's cell in one read by their primary key
//               (OWN_FINDS_SQL, at most two rows; no cell, or a value of another
//               shape, lists nothing). The addresses are dropped after the read,
//               never in it: a filter on them there could carry the scan past
//               its bound, through the copies. The Facebook check's cell closes
//               the window C8 left open (review R1d's note): the address the
//               Facebook steps accepted, from the pass that writes its General
//               row until that row is worked (when its contact, found_by
//               facebook, is dropped like the others), was named by none of the
//               three. None of them names, so still counted: an address only an
//               earlier pass's C#34 or Facebook check listed, once a later pass
//               rewrote the cell (another answer; a held pass, which lists the
//               held address alone; a failed or waiting search, which lists
//               none; a check that no longer accepts the page, or a pass with
//               the Facebook steps switched off) and while no contact carries it
//               (one past the cap never does, another once its General row is
//               worked); and the addresses a pass wrote after losing its row to
//               another worker (whose cells it no longer saves), until their
//               General rows are worked or a later pass's cells list them.
//   the read    SITE_INBOX_SQL, through 171's index: at most SITE_INBOX_ROWS
//               rows, with no DISTINCT or sort before its LIMIT, so it stops
//               there however many rows a website has in a town. It runs only
//               while that index exists, valid and ready (siteIndexReady,
//               asked again every 5 minutes): without it the read would scan
//               the whole table for every row.
//   failures    sameSiteInboxes never throws. keyLists, the index check, the
//               read, the row's own summary, its own contacts, its own C#34 and
//               Facebook check cells or the addresses' lookup failing gives no
//               hits and says why (a cell of another shape is no failure); held_email then
//               gives the other two lookups' answer with "domain lookup
//               skipped: <why>" in its note. It is not an error, so the
//               engine's strict mode never carries it into never_contact and
//               the people side, and the row is not retried.
//
// company-actions.mjs calls it last, and only while the role-address and
// same-company lookups hold nothing usable and nothing never-contact (nothing,
// or only bounced addresses): a row held today keeps its address, and the
// read is spared. Its hits come after theirs, so a tie keeps theirs.

import { geoFor, heldAddresses } from "./client-checks.mjs";
import { siteProblem } from "./company-key.mjs";
import { keyLists } from "./company-key-lists.mjs";
import { bareDomain } from "./domain.mjs";

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

/** Migration 171's index. The read runs only while it exists, valid and ready. */
export const SITE_INBOX_INDEX = "enrich_companies_site_town_general_idx";
/** The most rows the read takes. */
export const SITE_INBOX_ROWS = 25;
/** How long the answer about the index is kept before it is asked again. */
export const SITE_INDEX_CHECK_MS = 5 * 60_000;
/** held_email's matched_on for an address found this way. */
export const SITE_INBOX_LABEL = "general inbox at the same website in this town";

/**
 * The read: other rows' general emails at this domain, city and state. Its
 * WHERE is 171's index (domain, lower(btrim(city)), upper(btrim(state)), where
 * general_email is set): keep the two the same, or the read scans the table.
 * $1 the bare domain, $2 the city, $3 the state's code, $4 its name (or the
 * code again), $5 this row's id (0 for none).
 */
export const SITE_INBOX_SQL = `
  SELECT general_email FROM enrich_companies
   WHERE domain = $1 AND lower(btrim(city)) = lower(btrim($2::text))
     AND upper(btrim(state)) IN (upper($3::text), upper($4::text))
     AND general_email IS NOT NULL AND row_id <> $5::bigint
   LIMIT ${SITE_INBOX_ROWS}`;

/**
 * An address this row found itself: its summary's general email unless that
 * summary was found by the database, held or not (see "its own" at the top); a
 * summary that names no finder counts as the row's own. The primary key, one
 * row at most. $1 this row's id.
 */
const OWN_INBOX_SQL = `SELECT general_email FROM enrich_companies WHERE row_id = $1::bigint AND found_by IS DISTINCT FROM 'database'`;

/**
 * Every address this row found itself (review R1c): those its own general
 * contacts carry, unless the database supplied them (see "its own" at the top);
 * a contact that names no finder counts as the row's own. The contacts listed
 * under the row (125's enrich_contacts_company_idx: company_row_id, kind), and
 * those found under it but listed under its own row (164's
 * enrich_contacts_moved_from_idx: C6 moves a duplicate's contacts there). A
 * handful of rows: C#36 writes at most company_pipeline.inboxes_per_company a
 * pass. $1 this row's id.
 */
const OWN_CONTACTS_SQL = `
  SELECT email FROM enrich_contacts WHERE company_row_id = $1::bigint AND kind = 'general' AND found_by IS DISTINCT FROM 'database'
  UNION ALL
  SELECT email FROM enrich_contacts WHERE moved_from = $1::bigint AND kind = 'general' AND found_by IS DISTINCT FROM 'database'`;

/**
 * The keys of the cells whose value lists addresses this row found itself, in C#36's items' shape ({ urlsAndEmails:
 * [{ type, value, found_in }] }): C#34's (company-template-v2.mjs, original-keys.mjs: every address the row's email
 * searches found) and the Facebook check's (C8, facebook-actions.mjs: the address the Facebook steps accepted, found_in
 * 'facebook', which C#36's second compile writes; a page not accepted lists nothing).
 */
export const OWN_FINDS_KEYS = Object.freeze(["extract_urls_and_emails_from_text", "facebook_email"]);

/**
 * Every address this row's own C#34 cell or Facebook check's cell lists (review R1d): those past C#36's cap, which
 * never become General rows, and those whose General row is not worked yet (see "its own" at the top). enrich_cells'
 * primary key (row_id, column_key), two rows at most. $1 this row's id.
 */
export const OWN_FINDS_SQL = `SELECT value FROM enrich_cells WHERE row_id = $1::bigint AND column_key IN (${OWN_FINDS_KEYS.map((k) => `'${k}'`).join(", ")})`;

/**
 * The addresses a C#34 or Facebook check cell's value lists (pipeline-actions.mjs find_emails_in_text and
 * facebook-actions.mjs facebook_email_check: { urlsAndEmails: [{ type, value, found_in }] }, C#36's items) that the
 * database did not supply: found_in anything but 'database', or none, as a contact's found_by is read. No value, a
 * value of another shape, or an item that is no object with a text value, lists nothing.
 *
 * @param {any} value
 * @returns {string[]}
 */
function ownFinds(value) {
  const items = value && typeof value === "object" && Array.isArray(value.urlsAndEmails) ? value.urlsAndEmails : [];
  return items.filter((x) => x && typeof x === "object" && typeof x.value === "string" && x.found_in !== "database").map((x) => x.value);
}

/** Is 171's index there, valid and ready? $1 its name, schema first. */
const INDEX_SQL = `
  SELECT coalesce(bool_and(i.indisvalid AND i.indisready), false) AS ready
    FROM pg_index i
   WHERE i.indexrelid = to_regclass($1::text) AND i.indrelid = to_regclass('public.enrich_companies')`;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {{ email: string, lead_id: string | null, is_bounced: boolean | null, bounce_type: string | null,
 *             is_suppressed: boolean | null, listed: boolean, reason: string | null, in_bison: boolean }} HeldRow
 */

const DEFAULT_DEPS = { keyLists: (/** @type {Db} */ db) => keyLists(db) };
let deps = { ...DEFAULT_DEPS };
/** For tests: the lists a site is checked against (company-key-lists.mjs keyLists), in place of the database's. */
export function setSameSiteDeps(next) {
  deps = { ...DEFAULT_DEPS, ...(next ?? {}) };
}

/** The last answer about the index, and when it was read (0: never). */
let indexCheck = { at: 0, ready: false };
/** @type {Promise<boolean> | null} the check under way, shared by every caller meanwhile */
let checking = null;

/**
 * Does migration 171's index exist, valid and ready (pg_index: indisvalid and
 * indisready)? The answer is kept SITE_INDEX_CHECK_MS and then read again, so
 * a worker started before 171 starts the lookup within 5 minutes of the index
 * being built, and stops it within 5 minutes of the index going. A failed read
 * keeps nothing, and throws.
 *
 * @param {Db} db
 * @param {{ maxAgeMs?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function siteIndexReady(db, { maxAgeMs = SITE_INDEX_CHECK_MS } = {}) {
  if (indexCheck.at && Date.now() - indexCheck.at < maxAgeMs) return indexCheck.ready;
  if (!checking) {
    checking = (async () => {
      const { rows: [r] } = await db.query(INDEX_SQL, [`public.${SITE_INBOX_INDEX}`]);
      indexCheck = { at: Date.now(), ready: r?.ready === true };
      return indexCheck.ready;
    })().finally(() => {
      checking = null;
    });
  }
  return checking;
}

/** For tests: forget the answer about the index, so the next lookup reads it again. */
export function resetSameSiteInboxes() {
  indexCheck = { at: 0, ready: false };
  checking = null;
}

/**
 * The general inboxes other rows at this website in this town found that are
 * leads off the never-contact list (see the top of this file), sorted by
 * address, leaving out those in `known` (the other lookups' finds) and the
 * addresses this row found itself. looked: what was read, for held_email's
 * note, or null when nothing was; skipped: why the lookup failed, or null.
 * Never throws.
 *
 * @param {Db} db
 * @param {{ domain: unknown, city: unknown, state: unknown, country?: unknown, rowId?: unknown, known?: Set<string> }} at
 * @returns {Promise<{ hits: HeldRow[], looked: string | null, skipped: string | null }>}
 */
export async function sameSiteInboxes(db, { domain, city, state, country = null, rowId = null, known = new Set() }) {
  const none = { hits: [], looked: null, skipped: null };
  try {
    const site = bareDomain(domain);
    const town = text(city);
    const st = text(state).toUpperCase();
    // A site the code's own lists rule out (a directory, a builder, a link page, an IP) needs no database list.
    if (!site || !town || !st || siteProblem(site, null) !== "unchecked") return none;
    if (siteProblem(site, await deps.keyLists(db)) !== null) return none;
    if (!(await siteIndexReady(db))) return none;
    const { geo } = await geoFor(db);
    const stateName = geo.stateName.get(`${text(country).toUpperCase()}|${st}`) ?? st;
    const own = /^[1-9][0-9]{0,18}$/.test(text(rowId)) ? text(rowId) : "0";
    const { rows } = await db.query(SITE_INBOX_SQL, [site, town, st, stateName, own]);
    let emails = [...new Set(rows.map((r) => text(r.general_email).toLowerCase()))].filter((e) => e && !known.has(e)).sort();
    // The addresses this row found itself never count, nor any other row's copy of them ("its own" at the top): its
    // summary's, then its own general contacts', then those its own C#34 cell and Facebook check's cell list, each read
    // only while something is left to ask about.
    let mine = 0;
    const drop = (/** @type {unknown[]} */ addresses) => {
      const ours = new Set(addresses.map((a) => text(a).toLowerCase()).filter(Boolean));
      const left = emails.filter((e) => !ours.has(e));
      mine += emails.length - left.length;
      emails = left;
    };
    if (emails.length && own !== "0") {
      const { rows: [me] } = await db.query(OWN_INBOX_SQL, [own]);
      drop([me?.general_email]);
    }
    if (emails.length && own !== "0") {
      const { rows: contacts } = await db.query(OWN_CONTACTS_SQL, [own]);
      drop(contacts.map((c) => c.email));
    }
    if (emails.length && own !== "0") {
      const { rows: cells } = await db.query(OWN_FINDS_SQL, [own]);
      drop(cells.flatMap((c) => ownFinds(c?.value)));
    }
    const held = /** @type {HeldRow[]} */ (await heldAddresses(db, emails));
    const hits = held.filter((r) => r.lead_id && !r.listed && !r.is_suppressed).sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
    const never = held.filter((r) => r.listed || r.is_suppressed).length;
    const looked = `general inboxes of other rows at ${site} in ${town}, ${st}` +
      (mine === 1 ? " (one is this row's own general email, not counted)" : mine > 1 ? ` (${mine} are this row's own general emails, not counted)` : "") +
      (never ? ` (${never} on the never-contact list, not counted here)` : "");
    return { hits, looked, skipped: null };
  } catch (e) {
    return { hits: [], looked: null, skipped: text(/** @type {any} */ (e)?.message).slice(0, 200) || "an unknown error" };
  }
}
