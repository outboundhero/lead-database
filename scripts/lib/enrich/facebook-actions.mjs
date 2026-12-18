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
//                                 most $0.0009
//   facebook_page_pick    free    the free link, else the first result that is
//                                 a Facebook page whose title names the company
//                                 (and its trade word, when its name has one)
//                                 and the city followed by its state
//   anyapi_page_contact   AnyAPI  that one page's contact details, at most
//                                 $0.0012; Facebook's "no such page" and
//                                 AnyAPI's refusal of a link cost nothing and
//                                 are kept like a found page
//   facebook_email_check  free    the location check (facebook.mjs checkPage),
//                                 then whether a company in another city
//                                 already has the address as its general email
//                                 (a finished General row's, or one a write-to
//                                 made and not yet finished)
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
import { checkPage, distinctive, FACEBOOK_FOUND_IN, normFb, onFacebook, pageKey, pageName, placeText, rulePick, sharesName } from "./facebook.mjs";
import { lostSendCheck } from "./http.mjs";
import { PAGE_READ_COLUMNS } from "./page-read.mjs";
import { absentKeyNote } from "./pipeline-actions.mjs";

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
 * and has a word of its own (distinctive), not only legal and filler words ("The Company LLC", "Inc.")?
 */
const searchableName = (company) => Boolean(keyName(company)) && distinctive(company).length > 0;

/**
 * The page search: AnyAPI google.search for "<company> <city> <ST> facebook" (the template builds the query), the
 * first 10 results kept. No results is an answer too: { results: [] }. Never sent for a row with no usable name
 * (searchableName): the rule over the results could not pick a page for it.
 */
async function googleSearch(ctx) {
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
 * The page to read: the free link, else the rule over the search's results (facebook.mjs rulePick); { url: null,
 * why } when no result passes, so the check can say "No Facebook page found".
 */
async function facebookPagePick({ inputs }) {
  const link = inputs.link && typeof inputs.link === "object" ? inputs.link : null;
  if (link?.url) {
    const value = { url: text(link.url), link: text(link.link) || text(link.url), page_key: text(link.page_key), source: text(link.source), why: text(link.why) };
    return { status: "done", value, display: value.url, note: value.why };
  }
  const search = inputs.search && typeof inputs.search === "object" ? inputs.search : null;
  if (!search) return { status: "empty", note: "No free link and no search" };
  const pick = rulePick({ company: inputs.company, city: inputs.city, state: inputs.state, results: search.results });
  if (!pick.url) return { status: "done", value: { url: null, why: pick.why }, display: "No page", note: pick.why };
  const value = { url: pick.url, link: pick.link, page_key: pick.page_key, source: "search", position: pick.position, why: pick.why };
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
 * Whether another company, in another city or state, already has this address as its general email (any client):
 * a finished General row's contact (enrich_contacts, through enrich_contacts_email_idx), or a General row a write-to
 * already made for another company row and not yet finished (its row_key "w:<company row>:<email>"; its search text
 * starts with the address, pipeline-actions.mjs SEARCH_CELLS, so 122's trigram index enrich_rows_search_trgm finds it;
 * its city and state cells, the ones its contact will hold). Never when this row already has it, as its own contact
 * or a General row of its own: the first location to find it keeps it.
 *
 * Known gap: a write-to makes its General row right after this check, in the same pass (the next column, tens of
 * milliseconds). Two locations of one brand whose checks both fall inside that moment (worked side by side, as in a
 * backlog batch) both accept the address, as they did before the unfinished rows were read.
 */
async function sharedElsewhere(db, email, rowId, city, state) {
  const id = Number(rowId);
  const own = Number.isInteger(id) && id > 0 ? id : 0;
  const like = `%${email.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const { rows: [r] } = await db.query(
    `WITH g AS (
       SELECT g.id, g.row_key FROM enrich_rows g
        WHERE g.search_text LIKE $5 AND starts_with(g.row_key, 'w:') AND right(g.row_key, length($1::text) + 1) = ':' || $1::text
     )
     SELECT EXISTS (SELECT 1 FROM enrich_contacts WHERE email = $1 AND kind = 'general' AND company_row_id = $2)
              OR EXISTS (SELECT 1 FROM g WHERE g.row_key = $6) AS own,
            coalesce(
              (SELECT jsonb_build_object('city', c.city, 'state', c.state) FROM enrich_contacts c
                WHERE c.email = $1 AND c.kind = 'general' AND c.company_row_id <> $2
                  AND NOT (lower(btrim(coalesce(c.city, ''))) = lower(btrim($3)) AND upper(btrim(coalesce(c.state, ''))) = upper(btrim($4)))
                LIMIT 1),
              (SELECT jsonb_build_object('city', gc.value #>> '{}', 'state', gs.value #>> '{}') FROM g
                 LEFT JOIN enrich_cells gc ON gc.row_id = g.id AND gc.column_key = 'city'
                 LEFT JOIN enrich_cells gs ON gs.row_id = g.id AND gs.column_key = 'state'
                WHERE g.row_key <> $6
                  AND NOT (lower(btrim(coalesce(gc.value #>> '{}', ''))) = lower(btrim($3)) AND upper(btrim(coalesce(gs.value #>> '{}', ''))) = upper(btrim($4)))
                LIMIT 1)) AS other`,
    [email, own, text(city), text(state), like, `w:${own}:${email}`]
  );
  return r?.own ? null : r?.other ?? null;
}

const VERDICT_WORDS = Object.freeze({ email: "Email", no_email: "No email", rejected: "Not this location's", no_page: "No page" });

/**
 * The location check (3.6): no page, no email on it, not this business, another place's page, an address already
 * another city's company's general email; else the address, as C#34 gives one (urlsAndEmails, found_in "facebook"),
 * for the C#36 instance to write. Nothing is judged beyond the syntax and the place: whether the address is usable is
 * the General checks' (Reoon, Enrichley, the database).
 */
async function facebookEmailCheck({ inputs, row, db }) {
  const page = inputs.page && typeof inputs.page === "object" ? inputs.page : null;
  const contact = inputs.contact && typeof inputs.contact === "object" ? inputs.contact : null;
  const c = checkPage({ company: inputs.company, city: inputs.city, state: inputs.state, phone: inputs.phone, page, contact });
  const at = page?.url ? { page_url: text(page.url), source: text(page.source) } : {};
  if (c.verdict !== "email") {
    return { status: "done", value: { verdict: c.verdict, ...at, why: c.why }, display: VERDICT_WORDS[c.verdict], note: c.why };
  }
  let other = null;
  try {
    other = db ? await sharedElsewhere(db, c.email, row?.id, inputs.city, inputs.state) : null;
  } catch (e) {
    return { status: "error", note: `The general emails held could not be read: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 200)}`, retryable: true };
  }
  if (other) {
    const where = placeText(other.city, other.state) || "another place";
    const why = `${c.email} is already the general email of a company in ${where}: a brand or head-office address`;
    return { status: "done", value: { verdict: "rejected", email: c.email, ...at, why }, display: VERDICT_WORDS.rejected, note: why };
  }
  const title = text(contact?.title);
  const address = text(contact?.address);
  const why = `${c.email} from ${text(page?.url)} (${sourceWords(page)}): named '${title || "no name"}'${address ? `, at '${address}'` : ", no address"}`;
  return {
    status: "done",
    value: { verdict: "email", email: c.email, ...at, why, urlsAndEmails: [{ type: "email", value: c.email, found_in: FACEBOOK_FOUND_IN }] },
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
  anyapi_google_search: { run: keyedAnyApi(googleSearch), cache: true },
  facebook_page_pick: { run: facebookPagePick, cache: false },
  anyapi_page_contact: { run: keyedAnyApi(pageContact), cache: true },
  facebook_email_check: { run: facebookEmailCheck, cache: false },
};
