// Facebook emails (C8): the actions of the six Facebook columns of a
// Companies (pipeline) row (company-template-v2.mjs), registered in ACTIONS
// (actions.mjs). For a company that passed its client's rules and for which
// the whole email chain wrote no address, they find that location's own
// Facebook page, read the email it shows and check the page is the
// location's; the sixth column (C#36 compiled again) hands the address to the
// General table, where it is checked like every other general address.
// Cheapest first:
//
//   facebook_link         free    a Facebook page the row already points at:
//                                 its website on record (a Google Maps
//                                 listing's), the page its website redirects
//                                 to (C#27), or a link the email searches' page
//                                 read found on the company's own site
//   anyapi_google_search  AnyAPI  only with no free link and a usable company
//                                 name: "<company> <city> <ST> facebook", at
//                                 most $0.0009; and only while the client's
//                                 page searches are on (facebook_emails.search,
//                                 off unless true: free links first). Off, the
//                                 engine holds it back (searchHeldBack): no
//                                 call, no saved or remembered answer read, the
//                                 row ends with "No free Facebook link", and a
//                                 free link's page read is the one AnyAPI call
//   facebook_page_pick    free    the free link, else the best result that is a
//                                 Facebook page whose title names the company
//                                 strictly (rules 2, facebook.mjs rulePick: every
//                                 word of its own, its trade word, nothing added
//                                 to a one-word name; exact names first) and the
//                                 city followed by its state
//   anyapi_page_contact   AnyAPI  that one page's contact details, at most
//                                 $0.0012; Facebook's "no such page" and
//                                 AnyAPI's refusal of a link cost nothing and
//                                 are kept like a found page
//   facebook_email_check  free    the location check (facebook.mjs checkPage, a
//                                 ladder: another state, the location's street,
//                                 its phone, the name, the website, the town, a
//                                 local phone for a page with no address), then
//                                 whether another business or location already
//                                 holds the address (holdersOf: a lead, a
//                                 finished General row's contact, or a General
//                                 row a write-to made and not yet finished;
//                                 nothing of an address taken back, neither as
//                                 a holder nor as the row's own; facebook.mjs
//                                 holderVerdict)
//
// The two AnyAPI steps run only with ANYAPI_API_KEY on the worker (without it
// they are skipped, "Needs ANYAPI_API_KEY (not held)", read as empty, and the
// row never waits), after the lost-send guard, through anyapi.mjs (pauses,
// the day's calls, the price caps, the Idempotency-Key, and the charge of a
// lost send counted when its retry is replayed). Each run() resolves to
// { status, value, display, note, retryable, run } as in actions.mjs; no
// note or record ever carries the key.

import { ANYAPI_KEY_ENV, anyApiRun } from "./anyapi.mjs";
import { keyName, siteProblem } from "./company-key.mjs";
import { keyLists } from "./company-key-lists.mjs";
import { bareDomain } from "./domain.mjs";
import {
  checkPage, FACEBOOK_FOUND_IN, FACEBOOK_RULES_VERSION, holderVerdict, holderWords, normFb, onFacebook, ownWords, pageKey, pageName, rulePick, sharesName,
} from "./facebook.mjs";
import { lostSendCheck } from "./http.mjs";
import { PAGE_READ_COLUMNS } from "./page-read.mjs";
import { absentKeyNote } from "./pipeline-actions.mjs";
import { RETRACTED_FOUND_IN, RETRACTED_OUTCOME } from "./project-contacts.mjs";
import { flagOn } from "./settings.mjs";

const text = (v) => (v == null || typeof v === "object" ? "" : String(v).replace(/\s+/g, " ").trim());
const cut = (v, n) => text(v).slice(0, n);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The most search results kept in the cell (titles to 200 characters, snippets to 300). */
export const SEARCH_RESULTS_KEPT = 10;
/** The email searches (C#31, C#32) whose page read records the Facebook links of the company's own site. */
const SITE_COLUMNS = Object.freeze(Object.keys(PAGE_READ_COLUMNS));

const DEFAULT_DEPS = { keyLists: (db) => keyLists(db) };
let deps = { ...DEFAULT_DEPS };
/** For tests: the lists a site is checked against (company-key-lists.mjs keyLists), in place of the database's. */
export function setFacebookDeps(next) {
  deps = { ...DEFAULT_DEPS, ...(next ?? {}) };
}

/** A page link the row holds, as a page, or why not. */
function asPage(raw) {
  if (!onFacebook(raw)) return null;
  const n = normFb(raw);
  return "skip" in n ? { skip: n.skip } : { url: n.canonical, link: text(raw), page_key: /** @type {string} */ (pageKey(n)), n };
}

/** A site problem (company-key.mjs siteProblem) in words. */
function siteWords(problem, site) {
  switch (problem) {
    case "none":
      return "it has no website of its own";
    case "ip":
    case "not_a_domain":
      return `${site} is not a website of its own`;
    case "directory":
      return `${site} is a directory`;
    case "builder":
      return `${site} is a website builder's site`;
    case "link_page":
      return `${site} is a link page`;
    case "freemail":
      return `${site} is a freemail domain`;
    case "excluded":
      return `${site} is an excluded domain`;
    case "shared":
      return `${site} is a shared site`;
    default:
      return `${site} can't be checked yet (the list of shared websites is not loaded)`;
  }
}

// ── facebook_link (free) ────────────────────────────────────────────────────

/**
 * The Facebook links the email searches' page reads (C#31, C#32) recorded for this row (aiWeb's run record,
 * request.pages.facebook: only for a client on the switch): the newest read that found any, else the newest that
 * found none ([]), or null when no read recorded them. A read that failed (a timeout, a 403 challenge on C#32's second
 * read of the same site seconds after C#31's) records [] too, so it never hides the links an earlier read found. By
 * enrich_cell_runs_cell_idx (a row's few run records of the two columns).
 */
async function siteLinksOf(db, rowId) {
  const id = Number(rowId);
  if (!db || !Number.isInteger(id) || id <= 0) return null;
  const { rows: [r] } = await db.query(
    `SELECT column_key, request -> 'pages' -> 'facebook' AS links
       FROM enrich_cell_runs
      WHERE row_id = $1 AND column_key = ANY($2::text[]) AND jsonb_typeof(request -> 'pages' -> 'facebook') = 'array'
      ORDER BY jsonb_array_length(request -> 'pages' -> 'facebook') > 0 DESC, id DESC
      LIMIT 1`,
    [id, SITE_COLUMNS]
  );
  return r ? (Array.isArray(r.links) ? r.links : []) : null;
}

/**
 * The first free Facebook page link the row already points at: its website on record (on a Google Maps row, the
 * place's own listing), the page its website redirects to, or a link the email searches' page read found on the
 * company's own site, used only when that site is the business's own (siteProblem: not shared, a directory, a site
 * builder, a link page, freemail or excluded) and the link names a word of the company, or is the only one. Empty,
 * with what was looked at, when there is none.
 */
async function facebookLink({ inputs, row, db }) {
  const company = text(inputs.company);
  const looked = [];
  const listing = asPage(inputs.website);
  if (listing && "url" in listing) {
    const maps = /google maps/i.test(text(inputs.source));
    const why = maps ? "The place's Google Maps listing links this page" : "The company's website on record is this page";
    return { status: "done", value: { url: listing.url, link: listing.link, page_key: listing.page_key, source: "listing", why }, display: listing.url, note: why };
  }
  looked.push(listing ? `its website on record is ${listing.skip}` : "its website on record is not a Facebook page");
  const redirect = asPage(inputs.redirect);
  if (redirect && "url" in redirect) {
    const why = "The company's website redirects to this page";
    return { status: "done", value: { url: redirect.url, link: redirect.link, page_key: redirect.page_key, source: "redirect", why }, display: redirect.url, note: why };
  }
  looked.push(redirect ? `its website redirects to ${redirect.skip}` : "its website leads to no Facebook page");
  const links = await siteLinksOf(db, row?.id);
  const pages = [];
  for (const l of links ?? []) {
    const p = asPage(l);
    if (p && "url" in p && !pages.some((x) => x.page_key === p.page_key)) pages.push(p);
  }
  if (links === null) looked.push("no page read of its site recorded Facebook links");
  else if (!pages.length) looked.push("its site's pages hold no Facebook page link");
  else {
    const site = bareDomain(inputs.domain) || text(inputs.domain);
    let lists = null;
    try {
      lists = await deps.keyLists(db);
    } catch {
      lists = null; // the site can't be checked: its links are not used
    }
    const problem = siteProblem(site, lists);
    if (problem) looked.push(`${plural(pages.length, "Facebook link")} on its site, not used: ${siteWords(problem, site)}`);
    else {
      const pick = pages.find((p) => sharesName(company, pageName(p.n))) ?? (pages.length === 1 ? pages[0] : null);
      if (pick) {
        const why = `The company's own site ${site} links this page`;
        return { status: "done", value: { url: pick.url, link: pick.link, page_key: pick.page_key, source: "site", why }, display: pick.url, note: why };
      }
      looked.push(`${plural(pages.length, "Facebook link")} on ${site}'s pages, none naming the company`);
    }
  }
  return { status: "empty", note: `No free Facebook link: ${looked.join("; ")}` };
}

// ── anyapi_google_search (AnyAPI) ───────────────────────────────────────────

/** The results AnyAPI's google.search answered (output.data.results, as seen live), or null when the answer has none. */
function resultsOf(json) {
  const out = json?.output;
  if (out?.found === false) return [];
  const raw = out?.data?.results;
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((x) => x && typeof x === "object" && text(x.link ?? x.url))
    .slice(0, SEARCH_RESULTS_KEPT)
    .map((x, i) => ({
      position: Number.isInteger(x.position) && x.position > 0 ? x.position : i + 1,
      title: cut(x.title, 200),
      link: cut(x.link ?? x.url, 500),
      snippet: cut(x.snippet, 300),
    }));
}

/** The Facebook pages among the results, each page once. */
function facebookPagesIn(results) {
  const keys = new Set();
  for (const r of results) {
    const p = asPage(r.link);
    if (p && "url" in p) keys.add(p.page_key);
  }
  return keys.size;
}

/**
 * What one paid answer cost, in dollars, as counted in anyapi_usd: a replay costs nothing, unless it answers this
 * cell's own send whose answer was lost (anyapi.mjs lostPaid: AnyAPI billed that send, and it is counted now).
 */
const costOf = (a) => (a.replayed && !a.lostPaid ? 0 : a.costUsd);
/** What one paid answer cost, for a cell's note. */
const costWords = (a) =>
  a.replayed
    ? a.lostPaid
      ? `replayed: the lost send's ${a.costUsd != null ? `$${a.costUsd}` : "charge"} counted now`
      : "replayed, no charge"
    : a.costUsd != null
      ? `$${a.costUsd}`
      : "cost not given";

/**
 * Can a search result name this company: its name is not a placeholder ("N/A", "Unknown": company-key.mjs keyName)
 * and has a word of its own that is not generic (facebook.mjs ownWords), not only legal, filler and generic words
 * ("The Company LLC", "The Repair Center", "Plumbing Services Co": rules 2, the pick could take no page for them)?
 */
export const searchableName = (company) => Boolean(keyName(company)) && ownWords(company).length > 0;

/**
 * The words of a page search held back while the client's page searches are off (facebook_emails.search, free links
 * first): its run condition was met, so the row has no free link.
 */
export const SEARCH_OFF_NOTE = "No free Facebook link, and page searches are off (free links only), so nothing was searched";

/**
 * Whether the page search is held back for this table's client (engine.mjs impl.heldBack): its words while the
 * client's page searches are off (flagOn "facebook_search": facebook_emails on for the client and its search key true;
 * a missing key, or any other value, is off), else null. Asked once the search's run condition is met (the row is
 * eligible, named and has no free link), before the cell cache and the shared memory: off, no AnyAPI call is made and
 * no saved or remembered search is read, so the page pick, the page read and the check never run on a searched page.
 *
 * @param {{ settings?: any, table?: { client_tag?: string } | null }} ctx
 * @returns {string | null}
 */
export function searchHeldBack({ settings, table }) {
  let on = false;
  try {
    on = Boolean(settings) && flagOn(settings, "facebook_search", text(table?.client_tag));
  } catch {
    on = false;
  }
  return on ? null : SEARCH_OFF_NOTE;
}

/**
 * The page search: AnyAPI google.search for "<company> <city> <ST> facebook" (the template builds the query), the
 * first 10 results kept. No results is an answer too: { results: [] }. Never sent for a row with no usable name
 * (searchableName): the rule over the results could not pick a page for it. Never sent while the client's page searches
 * are off either (searchHeldBack, which the engine asks first; checked here again, failing closed).
 */
async function googleSearch(ctx) {
  const held = searchHeldBack({ settings: ctx.settings, table: ctx.table });
  if (held) return { status: "skipped", note: held };
  const query = text(ctx.inputs?.query);
  if (!searchableName(ctx.inputs?.company)) {
    const name = cut(ctx.inputs?.company, 80);
    return { status: "empty", note: `${name ? `No usable company name ('${name}')` : "No company name"} to search with, so nothing was sent: no result could name it` };
  }
  if (!query) return { status: "empty", note: "No company, city and state to search with, so nothing was sent" };
  const r = await anyApiRun(ctx, "search", { query });
  if ("cell" in r) return r.cell;
  if ("refused" in r) return { status: "error", note: `AnyAPI refused the search (${r.code})`, retryable: false, run: r.run };
  const results = resultsOf(r.json);
  if (!results) return { status: "error", note: "AnyAPI's search answer had no results list, so nothing was kept", retryable: false, run: r.run };
  const fb = facebookPagesIn(results);
  return {
    status: "done",
    value: { query, results, facebook_pages: fb, cost_usd: costOf(r), lane: r.lane },
    display: `${plural(results.length, "result")}, ${plural(fb, "Facebook page")}`,
    note: `Searched (${costWords(r)}${r.lane ? `, ${r.lane}` : ""})`,
    run: r.run,
  };
}

// ── facebook_page_pick (free) ───────────────────────────────────────────────

/**
 * The page to read: the free link, else the rule over the search's results (facebook.mjs rulePick, rules 2: the row's
 * phone and own site in a snippet relax the name); { url: null, why } when no result passes, so the check can say "No
 * Facebook page found". The value carries rules: 2, and a search's pick its title, whether the name is exact and how
 * it was placed (a pick placed by its title's city alone needs the page's own address in the town).
 */
async function facebookPagePick({ inputs }) {
  const link = inputs.link && typeof inputs.link === "object" ? inputs.link : null;
  if (link?.url) {
    const value = {
      url: text(link.url), link: text(link.link) || text(link.url), page_key: text(link.page_key), source: text(link.source), why: text(link.why),
      rules: FACEBOOK_RULES_VERSION,
    };
    return { status: "done", value, display: value.url, note: value.why };
  }
  const search = inputs.search && typeof inputs.search === "object" ? inputs.search : null;
  if (!search) return { status: "empty", note: "No free link and no search" };
  const pick = rulePick({
    company: inputs.company, city: inputs.city, state: inputs.state, results: search.results, phone: inputs.phone, website: inputs.website, domain: inputs.domain,
  });
  if (!pick.url) return { status: "done", value: { url: null, why: pick.why, rules: FACEBOOK_RULES_VERSION }, display: "No page", note: pick.why };
  const value = {
    url: pick.url, link: pick.link, page_key: pick.page_key, source: "search", position: pick.position, title: pick.title, exact: pick.exact,
    place: pick.place, why: pick.why, rules: FACEBOOK_RULES_VERSION,
  };
  return { status: "done", value, display: pick.url, note: pick.why };
}

// ── anyapi_page_contact (AnyAPI) ────────────────────────────────────────────

/** The fields kept of AnyAPI's page record (output.data.items[0], as seen live). */
const PAGE_FIELDS = Object.freeze(["title", "url", "id", "email", "phone", "website", "address", "category"]);

/**
 * One page's contact details: AnyAPI facebook.page_contact on the page's canonical link. Facebook's "no such page"
 * ({ found: false }) and AnyAPI's refusal of the link ({ found: false, refused: true }, a 400 provider_rejected_request)
 * cost nothing and are answers too, kept like a found page so the link is never sent again.
 */
async function pageContact(ctx) {
  const n = normFb(ctx.inputs?.page);
  if ("skip" in n) return { status: "empty", note: `Not a Facebook page link (${n.skip}), so nothing was sent` };
  const r = await anyApiRun(ctx, "page", { page: n.canonical });
  if ("cell" in r) return r.cell;
  if ("refused" in r) {
    const reason = r.message || r.code;
    return { status: "done", value: { found: false, refused: true, reason, cost_usd: 0 }, display: "Refused", note: "AnyAPI refused the link: not a business page (no charge)", run: r.run };
  }
  const out = r.json?.output;
  const cost = costOf(r);
  if (out?.found === false) {
    const value = { found: false, reason: text(out.reason) || "not_found", cost_usd: cost, lane: r.lane, replayed: r.replayed };
    return { status: "done", value, display: "Not found", note: `Facebook has no such page (${cost ? `$${cost}` : "no charge"})`, run: r.run };
  }
  const item = out?.found === true && Array.isArray(out?.data?.items) ? out.data.items[0] : null;
  if (!item || typeof item !== "object") {
    return { status: "error", note: "AnyAPI's page answer had no found page record, so nothing was kept", retryable: false, run: r.run };
  }
  /** @type {Record<string, any>} */
  const value = { found: true };
  for (const k of PAGE_FIELDS) value[k] = cut(item[k], k === "address" || k === "category" ? 300 : 500);
  Object.assign(value, { cost_usd: cost, lane: r.lane, replayed: r.replayed });
  return {
    status: "done",
    value,
    display: value.email || "No email",
    note: `${value.email ? "Email on the page" : "No email on the page"} (${costWords(r)}${r.lane ? `, ${r.lane}` : ""})`,
    run: r.run,
  };
}

// ── facebook_email_check (free) ─────────────────────────────────────────────

/** Where the page came from, after the address in the why. */
function sourceWords(page) {
  switch (text(page?.source)) {
    case "listing":
      return "its listing's link";
    case "redirect":
      return "its website's redirect";
    case "site":
      return "a link on its own site";
    case "search":
      return `search result ${page.position ?? "?"}`;
    default:
      return text(page?.source) || "its page";
  }
}

/**
 * Who holds an address now (rules 2, the review's cause 5), in one statement of at most 50 rows: its leads (by the
 * unique leads_email_key; with the company rows of the Facebook contacts whose lead it is, fb_rows), its general
 * contacts (enrich_contacts_email_idx; with their company row's name and address), and the General rows a write-to
 * made that have no contact yet (their row_key "w:<company row>:<email>", found through 122's trigram index
 * enrich_rows_search_trgm, as their search text starts with the address; their company, city, state and company
 * address cells). A taken-back address is nobody's: its contact or General row is no holder (RETRACTED_OUTCOME,
 * RETRACTED_FOUND_IN), and neither is a lead the promotion of a taken-back contact made (promote_state 'added', by
 * enrich_contacts_lead_idx), so the business it really belongs to can take it.
 * own: this row already holds it (its contact, found under it or moved from it by C6, or a General row of its own),
 * never through a contact or General row taken back: an address taken back is judged again like anyone's (the C8
 * fix's review, M1), never kept as the row's own.
 *
 * Known gap: a write-to makes its General row right after this check, in the same pass (the next column, tens of
 * milliseconds). Two locations of one brand whose checks both fall inside that moment (worked side by side, as in a
 * backlog batch) both accept the address, as they did before the unfinished rows were read.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {string} email
 * @param {unknown} rowId
 * @returns {Promise<{ own: boolean, holders: Array<import("./facebook.mjs").Holder & { company_row_id: number | null, moved_from: number | null,
 *   found: string | null, fb_rows: number[] }> }>}
 */
export async function holdersOf(db, email, rowId) {
  const id = Number(rowId);
  const own = Number.isInteger(id) && id > 0 ? id : 0;
  const like = `%${email.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const { rows } = await db.query(
    `WITH g AS (
       SELECT g.id, g.row_key, gf.value #>> '{}' AS found_in FROM enrich_rows g
         LEFT JOIN enrich_cells gf ON gf.row_id = g.id AND gf.column_key = 'found_in'
        WHERE g.search_text LIKE $2 AND starts_with(g.row_key, 'w:') AND right(g.row_key, length($1::text) + 1) = ':' || $1::text
     )
     (SELECT 'own'::text AS kind, NULL::text AS id, NULL::text AS company, NULL::text AS city, NULL::text AS state, NULL::text AS street,
             NULL::bigint AS company_row_id, NULL::bigint AS moved_from, NULL::text AS found, NULL::bigint[] AS fb_rows
       WHERE EXISTS (SELECT 1 FROM enrich_contacts c WHERE c.email = $1 AND c.kind = 'general' AND (c.company_row_id = $3 OR c.moved_from = $3)
                        AND c.outcome IS DISTINCT FROM $5)
          OR EXISTS (SELECT 1 FROM g WHERE g.row_key = $4 AND coalesce(g.found_in, '') <> $6))
     UNION ALL
     (SELECT 'lead', l.id::text, l.company, l.city, coalesce(l.state_code, l.state), l.address, NULL, NULL, NULL,
             (SELECT coalesce(array_agg(k.company_row_id), '{}') FROM enrich_contacts k WHERE k.lead_id = l.id AND k.found_by = 'facebook')
        FROM leads l
       WHERE l.email = $1
         AND NOT EXISTS (SELECT 1 FROM enrich_contacts k WHERE k.lead_id = l.id AND k.outcome = $5 AND k.promote_state = 'added')
       LIMIT 10)
     UNION ALL
     (SELECT 'contact', c.row_id::text, x.company, c.city, c.state, x.address, c.company_row_id, c.moved_from, c.found_by, NULL
        FROM enrich_contacts c LEFT JOIN enrich_companies x ON x.row_id = c.company_row_id
       WHERE c.email = $1 AND c.kind = 'general' AND c.outcome IS DISTINCT FROM $5 LIMIT 20)
     UNION ALL
     (SELECT 'general', g.id::text, gn.value #>> '{}', gc.value #>> '{}', gs.value #>> '{}', ga.value #>> '{}',
             CASE WHEN split_part(g.row_key, ':', 2) ~ '^[0-9]{1,18}$' THEN split_part(g.row_key, ':', 2)::bigint END, NULL, g.found_in, NULL
        FROM g
        LEFT JOIN enrich_cells gn ON gn.row_id = g.id AND gn.column_key = 'company'
        LEFT JOIN enrich_cells gc ON gc.row_id = g.id AND gc.column_key = 'city'
        LEFT JOIN enrich_cells gs ON gs.row_id = g.id AND gs.column_key = 'state'
        LEFT JOIN enrich_cells ga ON ga.row_id = g.id AND ga.column_key = 'company_address'
       WHERE NOT EXISTS (SELECT 1 FROM enrich_contacts k WHERE k.row_id = g.id) AND coalesce(g.found_in, '') <> $6
       LIMIT 20)`,
    [email, like, own, `w:${own}:${email}`, RETRACTED_OUTCOME, RETRACTED_FOUND_IN]
  );
  const num = (/** @type {unknown} */ v) => (v == null ? null : Number(v));
  return {
    own: rows.some((r) => r.kind === "own"),
    holders: rows.filter((r) => r.kind !== "own").map((r) => ({
      kind: r.kind, id: String(r.id), company: r.company ?? null, city: r.city ?? null, state: r.state ?? null, street: r.street ?? null,
      company_row_id: num(r.company_row_id), moved_from: num(r.moved_from), found: r.found ?? null, fb_rows: (r.fb_rows ?? []).map(Number),
    })),
  };
}

/**
 * The holders that count for this row: never its own (a contact under it or moved from it, a General row of its own);
 * in a re-check (rejudge), never the Facebook steps' own outputs for the rows being judged again (scope: their
 * Facebook contacts and General rows, and the leads promotion made from those contacts), and the addresses the
 * re-check accepted earlier in its pass (kept) in their place.
 *
 * @param {Awaited<ReturnType<typeof holdersOf>>["holders"]} holders
 * @param {{ rowId: number, scope?: Set<number> | null, kept?: import("./facebook.mjs").Holder[] }} opts
 */
export function countingHolders(holders, { rowId, scope = null, kept = [] }) {
  const inScope = (/** @type {number | null} */ r) => r != null && (scope ? scope.has(r) : false);
  const out = holders.filter((h) => {
    if (h.kind === "contact" && (h.company_row_id === rowId || h.moved_from === rowId)) return false;
    if (h.kind === "general" && h.company_row_id === rowId) return false;
    if (!scope) return true;
    if (h.kind === "contact" && h.found === FACEBOOK_FOUND_IN && (inScope(h.company_row_id) || inScope(h.moved_from))) return false;
    if (h.kind === "general" && h.found === FACEBOOK_FOUND_IN && inScope(h.company_row_id)) return false;
    if (h.kind === "lead" && h.fb_rows.some((r) => inScope(r))) return false;
    return true;
  });
  return [...out, ...kept];
}

const VERDICT_WORDS = Object.freeze({ email: "Email", no_email: "No email", rejected: "Not this location's", no_page: "No page" });

/**
 * The location check (rules 2): checkPage's ladder (no page, no email on it, another state's or country's address,
 * the location's street or phone, the name, another business's website or street, the town, a local phone for a page
 * with no address), then whether another business or location already holds the address (holdersOf, holderVerdict;
 * the first location to find an address keeps it: a row that already holds it is never judged against the others).
 * Else the address, as C#34 gives one (urlsAndEmails, found_in "facebook"), for the C#36 instance to write. Nothing
 * is judged beyond the syntax and the place: whether the address is usable is the General checks' (Reoon, Enrichley,
 * the database). The value carries rules: 2.
 *
 * The re-check (facebook-recheck.mjs) runs it with rejudge: { scope, kept } (the rows being judged again, and the
 * addresses it accepted earlier in its pass) and its own holders reader (holders: email => holdersOf's answer).
 */
async function facebookEmailCheck({ inputs, row, db, rejudge = null, holders = null }) {
  const page = inputs.page && typeof inputs.page === "object" ? inputs.page : null;
  const contact = inputs.contact && typeof inputs.contact === "object" ? inputs.contact : null;
  const c = checkPage({
    company: inputs.company, city: inputs.city, state: inputs.state, phone: inputs.phone, street: inputs.street, website: inputs.website,
    domain: inputs.domain, source: inputs.source, hq: inputs.hq, page, contact,
  });
  const at = page?.url ? { page_url: text(page.url), source: text(page.source) } : {};
  if (c.verdict !== "email") {
    return { status: "done", value: { verdict: c.verdict, ...at, why: c.why, rules: FACEBOOK_RULES_VERSION }, display: VERDICT_WORDS[c.verdict], note: c.why };
  }
  const rowId = Number(row?.id);
  /** @type {import("./facebook.mjs").Holder | null} */
  let other = null;
  try {
    const read = holders ? await holders(c.email) : db ? await holdersOf(db, c.email, rowId) : { own: false, holders: [] };
    if (!read.own || rejudge) {
      const counting = countingHolders(read.holders, { rowId, scope: rejudge?.scope ?? null, kept: rejudge?.kept?.get(c.email) ?? [] });
      other = holderVerdict({ company: inputs.company, city: inputs.city, state: inputs.state, street: inputs.street }, contact?.title ?? "", counting, {
        pageIsLocation: c.located === true,
      });
    }
  } catch (e) {
    return { status: "error", note: `The address's holders could not be read: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 200)}`, retryable: true };
  }
  if (other) {
    const why = holderWords(c.email, other);
    return { status: "done", value: { verdict: "rejected", email: c.email, ...at, why, rules: FACEBOOK_RULES_VERSION }, display: VERDICT_WORDS.rejected, note: why };
  }
  const title = text(contact?.title);
  const address = text(contact?.address);
  const why = `${c.email} from ${text(page?.url)} (${sourceWords(page)}): named '${title || "no name"}'${address ? `, at '${address}'` : ", no address"}; ${c.why}`;
  return {
    status: "done",
    value: { verdict: "email", email: c.email, ...at, why, urlsAndEmails: [{ type: "email", value: c.email, found_in: FACEBOOK_FOUND_IN }], rules: FACEBOOK_RULES_VERSION },
    display: c.email,
    note: why,
  };
}

// ── The keyed wrapper and the registry ──────────────────────────────────────

/**
 * A paid AnyAPI step: skipped without its key, refused after two sends with no answer (unless forced), else the step
 * (anyapi.mjs makes one call an attempt), told how many of this cell's sends got no answer since its last answer
 * (lostSends): a replay of such a send is the charge AnyAPI made for it, which anyapi.mjs then counts.
 */
function keyedAnyApi(step) {
  return async (/** @type {any} */ ctx) => {
    if (!text(ctx?.env?.[ANYAPI_KEY_ENV])) return { status: "skipped", note: absentKeyNote(ANYAPI_KEY_ENV) };
    const { stop, lost } = await lostSendCheck(ctx);
    if (stop) return stop;
    return step({ ...ctx, lostSends: lost });
  };
}

export const FACEBOOK_ACTIONS = {
  facebook_link: { run: facebookLink, cache: false },
  anyapi_google_search: { run: keyedAnyApi(googleSearch), cache: true, heldBack: searchHeldBack },
  facebook_page_pick: { run: facebookPagePick, cache: false },
  anyapi_page_contact: { run: keyedAnyApi(pageContact), cache: true },
  facebook_email_check: { run: facebookEmailCheck, cache: false },
};
