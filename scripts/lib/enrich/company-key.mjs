// The company key (C6 and C7, migration 164): one function for every reader.
// Inside each client's Companies table, the key is a row's base: its cleaned
// name plus its city and state; it never reads the street. Since the street
// rule (C6 option B, 2026-12-18) a company is one street of its base: rows at
// two or more different streets are different companies, and the key alone is
// not the company. The street rule's own module reads the street beside the
// key and gives each street's company a record of its own (K|a<street key>),
// so the "Duplicate of" step and its backfill (C6) key a row here and decide
// its company there. The 3-month general email rule and its seed (C7), the
// Clay cell panel and the Companies tab key a row here as before: C7's
// records stay one per key, so one per base. Every record is stored as
// (client_tag, key), so a key never crosses clients.
//
// The forms (the rules of 12-16, decisions 1 to 4):
//   n1|<name>|<ST>|<city>   rule 1: a row with a name, a city and a state
//   s1|<site>|<ST>|<city>   rule 2: no name, its own website, a city and a state
//   ns1|<name>|<site>       rule 4: a name and its own website, but no city or
//                           no state (never the name alone)
//   no key                  anything else: never matched
// C7's record alone (never a C6 match) falls back to
//   r1|<row key>|<ST>|<city>|<site>  (each part "-" when the row has none)
// so a row searched with no company key is still recorded; a moved office or
// a new website gives a new key.
//
// A reviewer's "not the same company" (enrich_company_splits, 164) splits a
// group: the whole key (every row its own company), or one row taken out of
// it. A split row keys as "<key>|r<row id>", which no other row shares; the
// claim, the backfill and C7 all read it through companyKeyOf, so none of them
// merges what a reviewer split.
//
//   name   NFC, lower case, then only letters, accents (marks) and digits:
//          punctuation and spaces go, no word is dropped or changed
//          ("Q. Fizzlewick Company" = "QFizzlewick Company"; "Café" is not "Cafe").
//          A name that cleans to nothing, or to a placeholder ("N/A", "None",
//          "Unknown"), counts as no name. Over 200 characters, it is cut and a
//          hash of the whole name ends it, so keys fit 164's length checks.
//   city   cityKey (../aiark/geo.mjs): accents folded, a-z only, as the listing
//          and the geo resolver read it ("St. Louis" -> "stlouis"; "Saint
//          Louis" stays another city). Pinned to cityKey, not cityKeyIn.
//   state  the office's state code, upper case (letters and digits only).
//   site   bareDomain of the row's input domain cell, known before any paid
//          step (the website C#24 finds later never changes a key). It makes a
//          key only when it is the business's own: never a directory, social,
//          review or booking page, a website builder, a link page, an IP
//          address (domain.mjs), a free-mail or fit-exclusion domain, or a
//          domain more than 3 different names use (enrich_shared_sites). Those
//          lists come in `lists` (company-key-lists.mjs keyLists); without
//          them, or before the shared sites are first refreshed, no site makes
//          a key (rule 1 still does).
//   phone  never read.
//
// listingKeyOf is the Companies tab's listing key, unchanged:
// domain|STATE|cityKey(city) (enrich_companies.company_key).
//
// Plain JavaScript with no database code and no node imports: it reads only
// cityKey and the host helpers (domain.mjs, tldts), so the worker, the scripts
// and the web all share it.

import { cityKey } from "../aiark/geo.mjs";
import { bareDomain, hostProblem, onList } from "./domain.mjs";

/** The most characters a key keeps of each part; longer, a part is cut and a hash of it ends it. */
export const KEY_PART_MAX = Object.freeze({ name: 200, city: 100, state: 20, site: 253, rowKey: 200 });

/** The longest keys 164's checks take: a company record, and the search record (r1 keys too). */
export const KEY_MAX = Object.freeze({ record: 600, ledger: 800 });

/** What each form means, in words (the "Duplicate of" notes and the review file say these). */
export const KEY_RULES = Object.freeze({
  n1: "the same name, city and state",
  s1: "no name, and the same website, city and state",
  ns1: "the same name and the same website (no city or state)",
  r1: "no company key: this row's own key, with its city, state and website",
});

/** Names that are not a name: a row with one of these (cleaned) counts as having no name. */
const PLACEHOLDER_NAMES = new Set(["na", "none", "null", "nil", "unknown", "undefined"]);

/** A missing part of an r1 key. Never a real part: states are A-Z0-9, cities a-z, sites hold a dot. */
const NONE = "-";

const text = (v) => (v == null ? "" : String(v));

/**
 * A 53-bit hash of a text (cyrb53: two 32-bit multiply-xor lanes, mixed),
 * as 14 hex characters. Not for security: it only keeps a cut part unique.
 * No node import, so the web can share this module.
 *
 * @param {string} s
 */
function hash14(s) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

/**
 * A key part of at most `max` characters (code points, as Postgres' length
 * counts them): longer, its first characters, "~" and a hash of the whole
 * part. "~" is in no cleaned name, city, state code or domain, so a cut part
 * never equals a whole one.
 *
 * @param {string} s
 * @param {number} max
 */
function capped(s, max) {
  const points = Array.from(s);
  if (points.length <= max) return s;
  const h = hash14(s);
  return `${points.slice(0, max - h.length - 1).join("")}~${h}`;
}
export { capped as capKeyPart };

/**
 * A company name cleaned for the key: NFC, lower case, then only letters,
 * accents (marks) and digits. Punctuation and spaces go; no word is dropped
 * or changed. Not cut: see keyName.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function cleanCompanyName(name) {
  return text(name).normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
}

/**
 * The name part of a key: cleaned and cut to KEY_PART_MAX.name; "" for no
 * name (or a placeholder). The shared sites count names this way too.
 *
 * @param {unknown} company
 * @returns {string}
 */
export function keyName(company) {
  const n = cleanCompanyName(company);
  return !n || PLACEHOLDER_NAMES.has(n) ? "" : capped(n, KEY_PART_MAX.name);
}

/** The state part: the office's state code, upper case, letters and digits only. */
function keyState(state) {
  const s = text(state).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s ? capped(s, KEY_PART_MAX.state) : "";
}

/** The city part: cityKey (accents folded, a-z only). */
function keyCity(city) {
  const c = cityKey(text(city));
  return c ? capped(c, KEY_PART_MAX.city) : "";
}

/** A row id as text, or null unless it is a whole number from 1 (in-memory rows, id 0, are never keyed). */
function rowIdText(rowId) {
  const s = text(rowId).trim();
  return /^[1-9][0-9]{0,18}$/.test(s) ? s : null;
}

/** A client tag as client_tags holds it: trimmed, upper case (settings.mjs normTag; no import, to stay a leaf). */
const tagOf = (tag) => text(tag).trim().toUpperCase();

/**
 * @typedef {{ has: (s: string) => boolean }} DomainSet
 *
 * The lists a site is checked against (company-key-lists.mjs keyLists):
 *   freemail  freemail_domains (lower case)
 *   excluded  fit_domain_exclusions
 *   shared    enrich_shared_sites: domains more than 3 cleaned names use; null until the first refresh, and then no
 *             site makes a key (a missing list never reads as "nothing is shared")
 *   splits    enrich_company_splits, by client tag: keys split whole (`keys`) and rows taken out of a key ("<key>#<row id>"
 *             in `rows`); null when none could be read
 * @typedef {{ freemail?: DomainSet | null, excluded?: DomainSet | null, shared?: DomainSet | null,
 *             splits?: Map<string, { keys: Set<string>, rows: Set<string> }> | null }} KeyLists
 *
 * What a row is keyed from. company, city, state, domain: its name input, its chosen office's city and state
 * (use_city, use_state) and its input domain cell. rowId and clientTag: needed for a split (enrich_company_splits);
 * rowKey: C7's r1 fallback only. Phone is never read.
 * @typedef {{ company?: unknown, city?: unknown, state?: unknown, domain?: unknown, rowId?: unknown, clientTag?: unknown,
 *             rowKey?: unknown }} KeyInput
 *
 * A row's company key. base: the key before a split (the group a reviewer split); split: the key is "<base>|r<row id>".
 * @typedef {{ key: string, rule: "n1" | "s1" | "ns1", name: string, site: string | null, state: string, city: string,
 *             split: boolean, base: string }} CompanyKey
 */

/**
 * Why a website can't make a key, or null when it is the business's own:
 *   none          no website (nothing bareDomain reads as one)
 *   ip, not_a_domain, directory, builder, link_page
 *                 the code lists (domain.mjs hostProblem; a subdomain is fine)
 *   freemail, excluded, shared
 *                 freemail_domains, fit_domain_exclusions, enrich_shared_sites (the host or a parent of it)
 *   unchecked     the lists are not loaded (lists null, or the shared sites not refreshed yet)
 *
 * @param {unknown} domain
 * @param {KeyLists | null} [lists]
 * @returns {"none" | "ip" | "not_a_domain" | "directory" | "builder" | "link_page" | "freemail" | "excluded" | "shared" | "unchecked" | null}
 */
export function siteProblem(domain, lists = null) {
  const site = bareDomain(domain);
  if (!site) return "none";
  const listed = hostProblem(site);
  if (listed && listed !== "subdomain") return listed;
  if (!lists) return "unchecked";
  if (lists.freemail && onList(site, lists.freemail)) return "freemail";
  if (lists.excluded && onList(site, lists.excluded)) return "excluded";
  if (!lists.shared) return "unchecked";
  if (onList(site, lists.shared)) return "shared";
  return null;
}

/** A site problem in words, after "and" ("no name, and facebook.com is a shared site"). */
function siteWords(problem, site) {
  if (problem === "none" || !site) return "no website of its own";
  if (problem === "unchecked") return `${site} can't be checked yet: the list of shared websites is not loaded`;
  if (problem === "ip" || problem === "not_a_domain") return `${site} is not a website of its own`;
  return `${site} is a shared site`;
}

/**
 * Is this key split for this row: the whole group (every row its own company)
 * or this row taken out of it (enrich_company_splits)?
 *
 * @param {KeyLists | null | undefined} lists
 * @param {unknown} clientTag
 * @param {string} key  the key before any split
 * @param {unknown} rowId
 */
export function isSplit(lists, clientTag, key, rowId) {
  const s = lists?.splits?.get(tagOf(clientTag));
  if (!s) return false;
  const id = rowIdText(rowId);
  return s.keys.has(key) || (id !== null && s.rows.has(`${key}#${id}`));
}

/**
 * The key and its parts, or why there is none.
 *
 * @param {KeyInput} input
 * @param {KeyLists | null} lists
 * @returns {{ found: CompanyKey } | { why: string }}
 */
function keyOrWhy(input, lists) {
  const v = input ?? {};
  const name = keyName(v.company);
  const state = keyState(v.state);
  const city = keyCity(v.city);
  const placed = Boolean(state && city);
  /** @type {{ rule: "n1" | "s1" | "ns1", base: string, site: string | null } | null} */
  let k = null;
  if (placed && name) {
    k = { rule: "n1", base: `n1|${name}|${state}|${city}`, site: null };
  } else {
    const rawSite = bareDomain(v.domain);
    const problem = siteProblem(v.domain, lists);
    const site = rawSite ? capped(rawSite, KEY_PART_MAX.site) : null;
    if (problem === null && site) {
      k = placed ? { rule: "s1", base: `s1|${site}|${state}|${city}`, site } : name ? { rule: "ns1", base: `ns1|${name}|${site}`, site } : null;
    }
    if (!k) {
      if (!name && !placed) return { why: "no name, and no city or state." };
      if (!name) return { why: `no name, and ${siteWords(problem, rawSite)}.` };
      return { why: `no city or state, and ${siteWords(problem, rawSite)} (a name alone is never matched).` };
    }
  }
  const split = isSplit(lists, v.clientTag, k.base, v.rowId);
  if (split) {
    const id = rowIdText(v.rowId);
    if (!id) return { why: "a reviewer marked this company's rows as different companies, and this row has no id." };
    return { found: { key: `${k.base}|r${id}`, rule: k.rule, name, site: k.site, state, city, split: true, base: k.base } };
  }
  return { found: { key: k.base, rule: k.rule, name, site: k.site, state, city, split: false, base: k.base } };
}

/**
 * A row's company key, or null when it has none (it is then never matched).
 * With lists null, only rule 1 (name, city and state) makes a key, and no
 * split is read: a reader that marks, gates or records passes keyLists' lists
 * and the row's clientTag and rowId.
 *
 * @param {KeyInput} input
 * @param {KeyLists | null} [lists]
 * @returns {CompanyKey | null}
 */
export function companyKeyOf(input, lists = null) {
  const r = keyOrWhy(input, lists);
  return "found" in r ? r.found : null;
}

/**
 * Why a row has no company key, in words ("no name, and no website of its
 * own."), or null when it has one. The "Duplicate of" cell's note reads
 * "Not checked for duplicates: " and this.
 *
 * @param {KeyInput} input
 * @param {KeyLists | null} [lists]
 * @returns {string | null}
 */
export function noKeyReason(input, lists = null) {
  const r = keyOrWhy(input, lists);
  return "why" in r ? r.why : null;
}

/**
 * C7's key for a row (the search record, enrich_search_ledger): its company
 * key, else r1|<row key>|<ST>|<city>|<site>, each missing part "-" (the site
 * only when it is the row's own, checked against the lists; "-" before the
 * shared sites are refreshed). Null with neither a company key nor a row key.
 * A "|" or "%" in the row key is written %7C or %25, so the parts never run
 * into each other.
 *
 * @param {KeyInput} input
 * @param {KeyLists | null} [lists]
 * @returns {{ key: string, rule: "n1" | "s1" | "ns1" | "r1", company: CompanyKey | null } | null}
 */
export function ledgerKeyOf(input, lists = null) {
  const company = companyKeyOf(input, lists);
  if (company) return { key: company.key, rule: company.rule, company };
  const v = input ?? {};
  const rowKey = text(v.rowKey).trim();
  if (!rowKey) return null;
  const site = siteProblem(v.domain, lists) === null ? capped(/** @type {string} */ (bareDomain(v.domain)), KEY_PART_MAX.site) : NONE;
  const part = capped(rowKey.replace(/%/g, "%25").replace(/\|/g, "%7C"), KEY_PART_MAX.rowKey);
  return { key: `r1|${part}|${keyState(v.state) || NONE}|${keyCity(v.city) || NONE}|${site}`, rule: "r1", company: null };
}

/**
 * The range of company records (enrich_company_records' primary key, key
 * COLLATE "C") holding rule-1 keys of a name: from <= key < to. With a state,
 * only that state's ("n1|<name>|<ST>|"). A row with no city or state looks
 * here for its company's own row by name before claiming its ns1 key. Split
 * keys ("...|r<row id>") fall in the range too: parseCompanyKey tells them
 * apart, and they are never a group to join. Null for no name.
 *
 * @param {unknown} company  the row's name input, as companyKeyOf takes it
 * @param {unknown} [state]
 * @returns {{ from: string, to: string } | null}
 */
export function noPlaceRange(company, state = null) {
  const name = keyName(company);
  if (!name) return null;
  const st = keyState(state);
  const from = st ? `n1|${name}|${st}|` : `n1|${name}|`;
  // "}" sorts right after "|" in the C collation: every key starting with `from` is below it.
  return { from, to: `${from.slice(0, -1)}}` };
}

/**
 * A key's parts, or null when it is not a key of these forms. splitRow: the
 * row id of a split key ("...|r<row id>"), else null; base: the key before it.
 *
 * @param {unknown} key
 * @returns {{ rule: "n1" | "s1" | "ns1" | "r1", name: string | null, site: string | null, state: string | null,
 *             city: string | null, rowKey: string | null, splitRow: string | null, base: string } | null}
 */
export function parseCompanyKey(key) {
  if (typeof key !== "string" || !key) return null;
  const parts = key.split("|");
  const rule = parts[0];
  if (rule === "r1") {
    if (parts.length !== 5 || parts.some((p) => !p)) return null;
    const [, rowKey, st, city, site] = parts;
    const opt = (x) => (x === NONE ? null : x);
    return { rule, name: null, site: opt(site), state: opt(st), city: opt(city), rowKey, splitRow: null, base: key };
  }
  const width = rule === "n1" || rule === "s1" ? 4 : rule === "ns1" ? 3 : 0;
  if (!width) return null;
  let splitRow = null;
  if (parts.length === width + 1 && /^r[1-9][0-9]{0,18}$/.test(parts[width])) splitRow = parts[width].slice(1);
  else if (parts.length !== width) return null;
  const p = parts.slice(0, width);
  if (p.some((x) => !x)) return null;
  const base = p.join("|");
  if (rule === "n1") return { rule, name: p[1], site: null, state: p[2], city: p[3], rowKey: null, splitRow, base };
  if (rule === "s1") return { rule, name: null, site: p[1], state: p[2], city: p[3], rowKey: null, splitRow, base };
  return { rule: "ns1", name: p[1], site: p[2], state: null, city: null, rowKey: null, splitRow, base };
}

/**
 * The Companies tab's listing key, unchanged (enrich_companies.company_key):
 * domain|STATE|cityKey(city), or null without a domain or a state. The values
 * are the summary's own (companySummaryV2: its bare domain, trimmed city and
 * state); nothing is cleaned here beyond what that key always did.
 *
 * @param {{ domain?: string | null, state?: string | null, city?: string | null }} v
 * @returns {string | null}
 */
export function listingKeyOf({ domain = null, state = null, city = null } = {}) {
  return domain && state ? `${domain}|${state.toUpperCase()}|${cityKey(city)}` : null;
}
