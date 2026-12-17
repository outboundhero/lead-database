// The Companies tab's rows (enrich_companies, migrations 124 and 125): one
// summary per row of a client's Companies (pipeline) table (companies_v2),
// written by the worker when the row finishes (scripts/enrich-worker.mjs),
// fenced on the row's claim token. Its source says where the row came from:
// an AI Ark pull, a LinkedIn pull, or a Google Maps place sent to the
// client's inbound URL (migration 129).
//
// The company row's own fields are written here: its office, domain and
// website, whether it passes the client's rules, whether it is on the
// never-contact list, and its own outcome (company_outcome, or "Waiting for a
// key" or "Error"). Whether it is listed, and its counts of usable general and
// person emails, are worked out by relist() (project-contacts.mjs) from its
// inboxes and people, here and each time one of them finishes.
//
// A row of phase 1's companies_v1 is never worked again (D24), so it is never
// projected either.
//
// C6 (migration 162): duplicate_of is the company's own row a duplicate is
// marked under (its "Duplicate of" cell), null for every other row. A
// duplicate is never listed (relist), and one that was listed gives its
// listing key up: a row of the same company and office that waited "Listed
// under another row" is listed in its place. Its contacts follow the company's
// own row (build stage 10, followOwnRows): each pass puts the contacts found
// under the row where its mark says, under the own row while it is a
// duplicate and back under itself once it is not. An own row's pass also
// takes the contacts that waited under the rows marked under its company
// while it was itself still marked (a takeover: keyDuplicateRows).
//
// Nothing here reads or writes leads.

import { isLinkedinSource, LINKEDIN_LABELS } from "../aiark/linkedin-labels.mjs";
import { CLAY_LABELS, isClaySource } from "../clay/labels.mjs";
import { listingKeyOf } from "./company-key.mjs";
import { DUPLICATE_COLUMN, keyDuplicateRows } from "./company-records.mjs";
import { COMPANY_TEMPLATE_V2, DUPLICATE_ROW_OUTCOME } from "./company-template-v2.mjs";
import { bareDomain } from "./domain.mjs";
import { MAPS_SOURCE } from "./maps-place.mjs";
import { ERROR_OUTCOME, followOwnRows, relist, relistFreedKey, relistLeft, WAITING_OUTCOME } from "./project-contacts.mjs";

export { DUPLICATE_ROW_OUTCOME, ERROR_OUTCOME, WAITING_OUTCOME };
/** A wanted company another row of the same company and office lists (relist's word); a duplicate is DUPLICATE_ROW_OUTCOME. */
export const DUPLICATE_OUTCOME = "Listed under another row";

/** The own row a "Duplicate of" cell names, or null. */
function duplicateOf(v) {
  const n = Number(v?.row_id);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
/** C#24 may answer "N/A", kept as Clay keeps it: never a website or a domain here. */
const NA = /^n\/?a\.?$/i;

/**
 * What enrich_companies holds for one Companies (pipeline) row, from the
 * values runRow worked out. `waiting`: a cell waits on a key or a day's cap
 * (the row is 'waiting'); `failed`: a cell ended in error. Either one is the
 * outcome until the row finishes.
 *
 * @param {Record<string, any>} values
 * @param {{ waiting?: boolean, failed?: boolean }} [state]
 */
export function companySummaryV2(values, { waiting = false, failed = false } = {}) {
  const v = values ?? {};
  const office = v.office?.office ?? {};
  const useDomain = str(v.use_domain);
  const domain = (useDomain && !NA.test(useDomain) ? bareDomain(useDomain) : null) ?? bareDomain(v.domain) ?? null;
  const site = str(v.use_website);
  const city = str(v.use_city) ?? str(office.city);
  const state = str(v.use_state) ?? str(office.state);
  const outcome = waiting ? WAITING_OUTCOME : failed ? ERROR_OUTCOME : str(v.company_outcome) ?? "Not worked out";
  const company = str(v.company);
  return {
    // A LinkedIn pull's row, or a LinkedIn person's company brought in (its source input says which): LinkedIn (AI Ark).
    // A Clay row (Find Companies from LinkedIn (Clay), migration 158): LinkedIn (Clay).
    // A Google Maps place (maps-place.mjs writes its source input): Google Maps.
    source: isLinkedinSource(v.source)
      ? LINKEDIN_LABELS.projection
      : isClaySource(v.source)
        ? CLAY_LABELS.projection
        : str(v.source) === MAPS_SOURCE ? MAPS_SOURCE : "AI Ark",
    template: COMPANY_TEMPLATE_V2,
    aiark_id: str(v.aiark_id),
    company,
    domain,
    website: site && !NA.test(site) ? site : null,
    city,
    state,
    country: str(office.country),
    address: str(v.use_address),
    phone: str(v.phone),
    industry: str(v.industry),
    employees: str(v.employees),
    passes: v.passes_filters === true,
    never_contact: v.never_contact === true,
    outcome,
    // The listing key (domain|STATE|cityKey), as before; the company key of C6 and C7 is another (company-key.mjs).
    company_key: listingKeyOf({ domain, state, city }),
    search_text: [company, domain, city, state].filter(Boolean).join(" ").toLowerCase().slice(0, 1_000),
    // C6: the own row this row is a duplicate of (its "Duplicate of" cell), or null.
    duplicate_of: duplicateOf(v[DUPLICATE_COLUMN]),
  };
}

// old: the row's listing as it was before this write, for a duplicate that gives its listing key up.
const UPSERT = `
  WITH ok AS (SELECT 1 FROM enrich_rows WHERE id = $1 AND claim_token = $2),
  old AS (SELECT listed, company_key FROM enrich_companies WHERE row_id = $1),
  x AS (
    SELECT * FROM jsonb_to_record($3::jsonb) AS x(
      table_id uuid, client_tag text, source text, template text, aiark_id text, company text, domain text, website text,
      city text, state text, country text, address text, phone text, industry text, employees text, passes boolean,
      never_contact boolean, outcome text, company_key text, search_text text, duplicate_of bigint)
  )
  INSERT INTO enrich_companies AS e (
    row_id, table_id, client_tag, source, template, aiark_id, company, domain, website, city, state, country, address, phone,
    industry, employees, passes, never_contact, outcome, listed, company_key, search_text, duplicate_of, updated_at)
  SELECT $1, x.table_id, x.client_tag, x.source, x.template, x.aiark_id, x.company, x.domain, x.website, x.city, x.state,
         x.country, x.address, x.phone, x.industry, x.employees, coalesce(x.passes, false), coalesce(x.never_contact, false),
         x.outcome, false, x.company_key, coalesce(x.search_text, ''), x.duplicate_of, now()
    FROM x WHERE EXISTS (SELECT 1 FROM ok)
  ON CONFLICT (row_id) DO UPDATE
    SET table_id = EXCLUDED.table_id, client_tag = EXCLUDED.client_tag, source = EXCLUDED.source,
        template = EXCLUDED.template, aiark_id = EXCLUDED.aiark_id, company = EXCLUDED.company, domain = EXCLUDED.domain,
        website = EXCLUDED.website, city = EXCLUDED.city, state = EXCLUDED.state, country = EXCLUDED.country,
        address = EXCLUDED.address, phone = EXCLUDED.phone, industry = EXCLUDED.industry, employees = EXCLUDED.employees,
        passes = EXCLUDED.passes, never_contact = EXCLUDED.never_contact, outcome = EXCLUDED.outcome,
        company_key = EXCLUDED.company_key, search_text = EXCLUDED.search_text, duplicate_of = EXCLUDED.duplicate_of,
        updated_at = now()
  RETURNING row_id, (SELECT listed FROM old) AS was_listed, (SELECT company_key FROM old) AS was_key`;

/**
 * Writes one Companies (pipeline) row's summary, only while the worker still
 * holds the row, then lists or unlists it from its contacts (relist). A
 * duplicate that was listed gives its listing key up to a row of the same
 * company and office that waited "Listed under another row" (relistFreedKey).
 * The contacts found under the row follow its company (C6 build stage 10,
 * followOwnRows), and so, for a row that is no duplicate, do those of the rows
 * marked under the company it holds (keyDuplicateRows: a duplicate projected
 * while this row was itself still marked left them waiting): the rows they
 * left are relisted before this one, the rows they reached after it, so a
 * listing key given up is free for them.
 * Returns { written, listed, outcome }: the outcome the tab shows; moved: the
 * contacts moved.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ rowId: number | string, claimToken: string, tableId: string, clientTag: string, values: object,
 *           waiting?: boolean, failed?: boolean }} opts
 * @returns {Promise<{ written: boolean, listed: boolean | null, outcome: string | null, moved?: number }>}
 */
export async function projectCompanyV2(db, { rowId, claimToken, tableId, clientTag, values, waiting = false, failed = false }) {
  const summary = { table_id: tableId, client_tag: clientTag, ...companySummaryV2(/** @type {any} */ (values), { waiting, failed }) };
  const { rows } = await db.query(UPSERT, [rowId, claimToken, JSON.stringify(summary)]);
  if (!rows[0]) return { written: false, listed: null, outcome: null };
  const self = String(rowId);
  // A row that is no duplicate also takes the contacts of the rows marked under the company it holds: one projected
  // while this row was itself still marked (a takeover, or a key given up and claimed again, before this pass ended)
  // left its contacts waiting under itself, and nothing else moves them once its own pass is over.
  const marked = summary.duplicate_of ? [] : await keyDuplicateRows(db, self);
  const moved = await followOwnRows(db, [self, ...marked]);
  const freed = await relistLeft(db, moved.left.filter((id) => id !== self));
  const { listed, outcome } = await relist(db, rowId, { base: summary.outcome });
  for (const id of moved.reached) if (id !== self) await relist(db, id);
  if (summary.duplicate_of && rows[0].was_listed === true && !listed && rows[0].was_key) {
    await relistFreedKey(db, { clientTag, key: rows[0].was_key, except: rowId });
  }
  for (const f of freed) await relistFreedKey(db, f);
  return { written: true, listed, outcome, moved: moved.moved };
}
