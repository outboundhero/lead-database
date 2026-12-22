// Facebook emails (C8): the pure helpers of the Facebook steps on a Companies
// (pipeline) row (facebook-actions.mjs). No database, no network, no client
// data: what a Facebook page link is, which words of a name tell it apart,
// whether a text names a city followed by its state, the free rule that picks
// a location's page from a search's results, the Facebook page links in a
// page's HTML, and the location check of a page's contact details.
//
// Ported from the C8 test harness of 2026-12-16 (its link rules, name words,
// place check and the free name + city + state rule, "M3rule"), with two
// changes the build design makes: a page already seen in an earlier result is
// not looked at again, and the harness's list of national brand domains is
// left out (it names real companies; the company key's lists, siteProblem,
// do its job for the site links). The review of 2026-12-18 tightened it
// where it took another business or another town for the row's: a name's
// word counts inside a word written together only where that word starts or
// right after another of the name's words (never "rose" in "Primrose"); a
// page found by a search or linked from the company's site must also carry
// the company's trade word when its name has one ("Johnson Roofing" is not
// "Johnson Plumbing"); "West Springfield" or "South Portland" is never the
// row's Springfield or Portland; a state outside the US is matched as
// written ("Vancouver, BC" is not "Vancouver, WA"); "West Virginia" is never
// read as Virginia; and only facebook.com's page hosts and names that can be
// a page are links to a page.
//
// The C8 fix (rules 2, 2026-12-22), after the pilot's page review (14 of 102
// accepted pages another business's, 24 doubtful; all 14 from the search pick):
//   - the search pick (rulePick) reads a result's name strictly (strictName):
//     every word of the company's own (none generic; 4 or more: all but one),
//     abbreviations read out and plurals folded, a word never found inside
//     another; a name with at most one own word beside its place may not have
//     a word added ("Zqxfb Group" is not "Zqxfb Language Institute"); the
//     title's place label is cut first (stripLabel), and so is Google's
//     "Missing:" note from the snippet (cleanSnippet); posts and videos are
//     skipped without hiding their page; results are ranked, exact names
//     first; the row's phone or own site in a snippet relaxes the name
//     (relaxedName); a name with no word of its own is never searched;
//   - the check (checkPage) is a ladder: another state's or country's
//     address rejects; the location's own street accepts (streetCompare); a
//     local phone of the row's state accepts, but only a phone that is the
//     location's (rowPhoneIsLocation: never a head office's on an AI Ark
//     branch row, a toll-free number or a person-built row's); a search's page
//     must name the company strictly, and is rejected when it shows another
//     business's website or another street in the town; a page with no
//     address needs a local phone of the row's state; an AI Ark branch row, a
//     brand's location page (locationPage) or a pick placed by its title's
//     city alone needs the page's own address in the town;
//   - an address another business or location already holds is rejected
//     (holderVerdict: its leads, general contacts and pending General rows,
//     facebook-actions.mjs holdersOf).
// The review of the fix (2026-12-22): a street a block from the row's in
// another town is that town's, for the page and for a holder alike (H3); a
// holder must name the company strictly (namesEachOther), and a holder
// related to the page's name counts only for a page its street, the
// location's phone or the row's own link tie to the location (M3); a street's
// direction and every word of its name count, and a page at the row's street
// is accepted with no name check only when it shares a word of the company's
// own, shows the row's own site, or the row is a provider's listing (M4); a
// searched page with no address needs the location's own area code (M5); a
// row whose source is not known is judged strictly (L1). Its re-review: a
// town spelled like a state ("New York, NY", "Nevada, MO") or written after
// the street with no comma is a town too, New York read as the location job
// reads it, for the page and for a holder alike (townsIn, sameTown: F1); and a
// page at the row's street needs the company's trade word as well as a word
// of its own, so a tenant named after its mall never takes the mall's page
// (F4).

import { parse } from "tldts";
import { AREA_TO_STATE, TOLL_FREE_AREA_CODES } from "../area-codes.mjs";
import { cityAlias, MANHATTAN_ID, MANHATTAN_KEY, placeParts as partsOf, zipPlace } from "../city-aliases.mjs";
import { hostProblem } from "./domain.mjs";
import { streetCompare, streetTail } from "./company-street.mjs";

/** The per-client switch every Facebook column carries (settings.mjs FLAGS, flagOn). */
export const FACEBOOK_FLAG = "facebook_emails";
/** The worker's capability once it runs the Facebook steps (its heartbeat lists it; the recompile's --apply waits for it). */
export const FACEBOOK_CAPABILITY = "facebook_emails";
/** Where an address the Facebook steps found was found (the General row's found_in, the company's found_by). */
export const FACEBOOK_FOUND_IN = "facebook";
/** The version of the pick's and the check's rules: their values carry it (rules: 2). Read by the re-check and a person; no cache reads it. */
export const FACEBOOK_RULES_VERSION = 2;
/** The worker's capability once it runs rules 2 (the recompile's and the re-check's --apply wait for it). */
export const FACEBOOK_RULES_CAPABILITY = "facebook_rules_v2";
/**
 * The worker's capability once it reads the page search's own switch (facebook_emails.search, free links first: off
 * unless true, and while off nothing is searched). An older worker searches for every listed client: C8 is switched on
 * only while every running worker lists it (the deploy order; nothing refuses it).
 */
export const FACEBOOK_FREE_LINKS_CAPABILITY = "facebook_free_links";

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

// ── Links ───────────────────────────────────────────────────────────────────

/** First path parts that never name a page: shares, dialogs, posts' own viewers, search, login, groups, Facebook's people directory (public) and the like. */
const NOT_A_PAGE = new Set([
  "share", "sharer", "sharer.php", "share.php", "dialog", "plugins", "tr", "hashtag", "watch", "events", "photo.php", "photo",
  "story.php", "permalink.php", "login", "login.php", "home.php", "search", "marketplace", "business", "help", "privacy",
  "policies", "policy.php", "legal", "fb-answers", "notes", "media", "reel", "stories", "places", "pages_reaction_units",
  "ads", "l.php", "gaming", "about", "docs", "settings", "messages", "public",
]);

/** The hosts a page is read on: facebook.com and its www., m., web. and mbasic. hosts (never developers., graph., business. ...). */
const PAGE_HOST = /^(?:www\.|m\.|web\.|mbasic\.)?facebook\.com$/;

/** A path segment decoded, or as written when its escapes are broken (a bare %, a Latin-1 %E9, a %XX cut in half). */
function decodeSegment(p) {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** Is this address on facebook.com (any of its hosts), whatever it points at? */
export function onFacebook(raw) {
  let s = text(raw);
  if (!s) return false;
  if (!/^https?:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  try {
    const h = new URL(s).hostname.toLowerCase();
    return /(^|\.)facebook\.com$/.test(h) || h === "fb.me" || h === "fb.com" || h === "www.fb.com";
  } catch {
    return false;
  }
}

/**
 * A Facebook page link as { keys, canonical }, or { skip } when it is not a page that can be named. keys:
 * "slug:<lower-case name>" and/or "id:<digits>"; canonical: the address sent to AnyAPI (https://www.facebook.com/...,
 * ASCII as the URL parser writes it). Only facebook.com and its www., m., web. and mbasic. hosts are read (never
 * developers., graph. or business.); /pg/<name>, /pages/<name>/<id>, /p/, /people/ and profile.php?id=<digits> are
 * pages; a post or a section under a page names that page. Share links (share.php, sharer), groups, events, photos,
 * watch, login, search, marketplace, hashtags, about, docs, settings, messages, any other .php script, an API version
 * ("/v2.12/plugins/page.php"), a name shorter than a page's (5 characters; a number shorter than a page's 6 digits:
 * the "2008" of the xmlns:fb namespace), fb.me short links and l.facebook.com redirects are never pages. Nothing here
 * throws on a badly written link.
 *
 * @param {unknown} raw
 * @returns {{ keys: string[], canonical: string } | { skip: string }}
 */
export function normFb(raw) {
  let s = text(raw);
  if (!s || /^n\/?a\.?$/i.test(s) || /^(none|null|not found|unknown)$/i.test(s)) return { skip: "no link" };
  if (!/^https?:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return { skip: "not a URL" };
  }
  const host = u.hostname.toLowerCase();
  if (host === "fb.me" || host === "fb.com" || host === "www.fb.com") return { skip: "a short link (fb.me), not resolved" };
  if (host === "l.facebook.com" || host === "lm.facebook.com") return { skip: "a Facebook redirect, not a page" };
  if (!/(^|\.)facebook\.com$/.test(host)) return { skip: "not a Facebook link" };
  if (!PAGE_HOST.test(host)) return { skip: `a link on ${host}, not a page` };
  const rawParts = u.pathname.split("/").filter(Boolean); // percent-encoded, as the URL parser wrote them
  const parts = rawParts.map(decodeSegment);
  if (!parts.length) return { skip: "Facebook's home page, no page" };
  const first = parts[0].toLowerCase();
  if (first === "groups") return { skip: "a Facebook group, not a page" };
  if (first === "profile.php") {
    const id = u.searchParams.get("id");
    if (!id || !/^\d{5,}$/.test(id)) return { skip: "profile.php without an id" };
    return { keys: [`id:${id}`], canonical: `https://www.facebook.com/profile.php?id=${id}` };
  }
  if (NOT_A_PAGE.has(first)) return { skip: `a Facebook ${first} link, not a page` };
  if (first === "pg" && parts.length > 1) {
    parts.splice(0, 1);
    rawParts.splice(0, 1);
  }
  // /pages/<name>/<id>, /pages/category/<cat>/<name>-<id>, /p/<name>-<id>, /people/<name>/<id>
  if (["pages", "p", "people"].includes(parts[0].toLowerCase())) {
    const id = [...parts].reverse().map((p) => /(?:^|-)(\d{6,})$/.exec(p)?.[1]).find(Boolean);
    if (!id) return { skip: `a /${parts[0]}/ link without a page id` };
    const end = parts.findIndex((p) => p.endsWith(id)) + 1;
    return { keys: [`id:${id}`], canonical: `https://www.facebook.com/${rawParts.slice(0, end).join("/")}/` };
  }
  const slug = parts[0];
  // A script (share.php, policy.php; profile.php is read above) or an API version (/v2.12/plugins/page.php, a graph
  // link's /v2.8/) names no page.
  if (/\.php$/i.test(slug)) return { skip: `a Facebook ${slug.toLowerCase()} link, not a page` };
  if (/^v\d+(?:\.\d+)*$/i.test(slug)) return { skip: "a Facebook API version, not a page" };
  // A name ending in the page's number (older pages: Name-123456789012) is that page, whatever the name's letters.
  const tailId = /(?:^|-)(\d{6,})$/.exec(slug)?.[1];
  // A page name is letters, digits, "." and "-", 5 characters or more (a page's number, 6 digits or more): a "%" left
  // after decoding is a broken escape or a template's placeholder ("%%FACEBOOK%%"), and "home" or the "2008" of the
  // xmlns:fb namespace (http://www.facebook.com/2008/fbml) is not a page.
  const shortest = /^\d+$/.test(slug) ? 6 : 5;
  if (!tailId && (!/^[\p{L}\p{N}._-]+$/u.test(slug) || slug.length < shortest)) return { skip: "not a page name" };
  const keys = [`slug:${slug.toLowerCase()}`];
  if (tailId) keys.push(`id:${tailId}`);
  if (/^\d{6,}$/.test(slug)) keys.push(`id:${slug}`);
  return { keys: [...new Set(keys)], canonical: `https://www.facebook.com/${rawParts[0]}/` };
}

/**
 * A page's key: "id:<digits>" when the link carries the page's number, else "slug:<lower-case name>". What the page
 * read is remembered under (one read per page for a year), and how two links to one page are told apart.
 *
 * @param {{ keys?: string[] } | null | undefined} n  normFb's answer
 * @returns {string | null}
 */
export const pageKey = (n) => (n && Array.isArray(n.keys) ? n.keys.find((k) => k.startsWith("id:")) ?? n.keys[0] ?? null : null);

/** A page link's name (its slug), or "" when it is known by its number only. */
export const pageName = (n) => (n && Array.isArray(n.keys) ? (n.keys.find((k) => k.startsWith("slug:")) ?? "").slice(5) : "");

/**
 * The Facebook page links in a page's HTML (hrefs and bare addresses, its scripts and data too), each page once by
 * its key, in the order they appear, at most `max`: their canonical form. Share buttons, groups, posts' viewers and
 * the like are left out (normFb).
 *
 * @param {unknown} html
 * @param {{ max?: number }} [opts]
 * @returns {string[]}
 */
export function facebookLinksIn(html, { max = 5 } = {}) {
  const out = [];
  const seen = new Set();
  const re = /(?:https?:)?\/\/(?:[a-z0-9-]+\.)?facebook\.com\/[^\s"'<>\\)]+/gi;
  for (const m of String(html ?? "").matchAll(re)) {
    let u = m[0].replace(/&amp;/g, "&");
    if (u.startsWith("//")) u = `https:${u}`;
    const n = normFb(u);
    if ("skip" in n) continue;
    const key = pageKey(n);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(n.canonical);
    if (out.length >= max) break;
  }
  return out;
}

// ── Names ───────────────────────────────────────────────────────────────────

/** Legal and filler words: never a word that tells a business apart. */
const DROP = new Set(["inc", "llc", "co", "corp", "corporation", "company", "ltd", "the", "pc", "pllc", "lp", "llp", "and", "of", "a", "an", "at", "in", "dba", "usa", "us"]);

/** Words many unrelated businesses share: a match on these alone says nothing about which business it is. */
const GENERIC = new Set([
  "service", "services", "solution", "solutions", "group", "enterprise", "enterprises", "management", "cleaning", "cleaners",
  "clean", "janitorial", "commercial", "residential", "maintenance", "construction", "contractor", "contractors", "contracting",
  "plumbing", "roofing", "landscaping", "lawn", "care", "home", "homes", "realty", "real", "estate", "property", "properties",
  "agency", "center", "centre", "studio", "studios", "shop", "store", "salon", "spa", "auto", "repair", "restaurant", "cafe",
  "church", "school", "academy", "clinic", "dental", "medical", "health", "healthcare", "insurance", "law", "legal", "firm",
  "associates", "partners", "team", "international", "national", "america", "american", "pro", "pros", "professional",
  "professionals", "system", "systems", "disinfecting", "painting", "painters", "electric", "electrical", "hvac", "heating",
  "cooling", "air", "pest", "control", "moving", "movers", "storage", "transport", "transportation", "logistics", "trucking",
  "consulting", "marketing", "design", "designs", "fitness", "gym", "nails", "beauty", "supply", "supplies", "office",
  "official", "page", "facebook",
]);

/** Words of a name: accents dropped, "&" read as "and", initials written apart joined ("D.R." and "G & B" read "dr", "gb"). */
export function tokens(s) {
  const words = String(s ?? "")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\b([a-z])\s*&\s*(?=[a-z]\b)/g, "$1") // "g & b" -> "gb"
    .replace(/&/g, " and ").replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const out = [];
  let run = "";
  for (const w of words) {
    if (/^[a-z]$/.test(w)) {
      run += w;
      continue;
    }
    if (run) out.push(run);
    run = "";
    out.push(w);
  }
  if (run) out.push(run);
  return out.filter((t) => !DROP.has(t));
}

/** A name's words that tell it apart (generic words left out), or all its words when every one is generic. */
export function distinctive(company) {
  const all = [...new Set(tokens(company))];
  const own = all.filter((t) => !GENERIC.has(t));
  return own.length ? own : all;
}

/**
 * Which of `want` (words of the company's name) the other text holds: as one of its words; or, a word of 4 letters or
 * more, in its words written together where one of them starts, or right after another of the company's words (`all`)
 * found that way ("ZqxfbShine" holds "zqxfb", then "shine"), or anywhere in a text that is a single word (a link's name
 * written together). Never inside another word of a longer text: "Primrose Florist" does not hold "rose".
 *
 * @param {string[]} want
 * @param {string[]} all
 * @param {unknown} other
 * @returns {Set<string>}
 */
function wordsIn(want, all, other) {
  const toks = tokens(other);
  const joined = toks.join("");
  const found = new Set(want.filter((w) => toks.includes(w)));
  if (toks.length === 1) for (const w of want) if (w.length >= 4 && joined.includes(w)) found.add(w);
  // Where a word may start in the joined text: where one of the text's words does, then after each of the company's
  // words met at such a place.
  const starts = new Set();
  let at = 0;
  for (const t of toks) {
    starts.add(at);
    at += t.length;
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const w of all) {
      for (let i = joined.indexOf(w); i >= 0; i = joined.indexOf(w, i + 1)) {
        if (!starts.has(i)) continue;
        if (w.length >= 4 && want.includes(w) && !found.has(w)) found.add(w);
        if (!starts.has(i + w.length)) {
          starts.add(i + w.length);
          grew = true;
        }
      }
    }
  }
  return found;
}

/**
 * The share of the company name's distinctive words found in the other text, 0 to 1 (wordsIn: a word of 4 letters or
 * more also where a word written together starts, or right after another of the name's words, "ZqxfbShine").
 */
export function nameScore(company, other) {
  const a = distinctive(company);
  if (!a.length) return 0;
  const found = wordsIn(a, [...new Set(tokens(company))], other);
  return a.filter((t) => found.has(t)).length / a.length;
}

/** Does the other text name the company: at least 60% of its distinctive words? */
export const nameMatches = (company, other) => nameScore(company, other) >= 0.6;

/**
 * Does a page's name share any distinctive word with the company's? Weaker than nameMatches on purpose: a page the
 * row itself links (its listing, its redirect) is the business's own unless its name is another business's or a
 * person's.
 */
export const sharesName = (company, other) => nameScore(company, other) > 0;

/**
 * Generic words that never name a trade (namesTrade): Facebook's own words in a page's name, and the words that only
 * describe how a business is set up or who it serves ("Services", "Group", "Solutions", "Associates", "Commercial",
 * "Home"...). "Zqxfb Services LLC" names no trade, so its page "Zqxfb Cleaning Co." still names it; "Johnson Plumbing"
 * names one, so "Johnson Roofing" does not.
 */
const NOT_TRADE = new Set([
  "official", "page", "facebook",
  "service", "services", "solution", "solutions", "group", "enterprise", "enterprises", "management", "commercial",
  "residential", "home", "homes", "agency", "center", "centre", "studio", "studios", "shop", "store", "office", "firm",
  "associates", "partners", "team", "international", "national", "america", "american", "pro", "pros", "professional",
  "professionals", "system", "systems", "control",
]);

/** A word without its ending (-ing, -er, -or, -al with or without -s, -es, -s, -e; -ies read as -y): "cleaners" gives "clean". */
const stem = (w) => w.replace(/ies$/, "y").replace(/(?:ings?|ers?|ors?|als?|es|s|e)$/, "");

/** Are two words of one family: the same stem, or one stem starting the other, the shorter of 4 letters or more ("cleaning" and "cleaners", "dental" and "dentist")? */
function sameFamily(a, b) {
  const x = stem(a);
  const y = stem(b);
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && long.startsWith(short);
}

/**
 * Does one of the texts (a page's name, its link's name) carry the company's trade: when the company's name has generic
 * words ("Plumbing", "Cleaning Services"), one of them or a word of its family ("Cleaners" for "Cleaning") as a word
 * of the text, or anywhere in a text that is a single word ("johnsonplumbing")? Always yes for a name with none.
 *
 * @param {unknown} company
 * @param {...unknown} texts
 */
export function namesTrade(company, ...texts) {
  const trades = [...new Set(tokens(company))].filter((t) => GENERIC.has(t) && !NOT_TRADE.has(t));
  if (!trades.length) return true;
  return texts.some((txt) => {
    const toks = tokens(txt);
    return trades.some((w) => toks.some((t) => sameFamily(w, t)) || (toks.length === 1 && stem(w).length >= 4 && toks[0].includes(stem(w))));
  });
}

/**
 * Does a page a search found, or the company's site links, name this company: its name names the company
 * (nameMatches), and its name or its link's name carries the company's trade word when its name has one (namesTrade).
 * A shared word alone is not enough: "Johnson Roofing" does not name "Johnson Plumbing", nor "Elite Fitness" "Elite
 * Cleaning".
 *
 * @param {unknown} company
 * @param {unknown} title  the page's name (a search result's title, the page's own title)
 * @param {unknown} [slug]  its link's name (pageName)
 */
export const namesCompany = (company, title, slug = "") => nameMatches(company, title) && namesTrade(company, title, slug);

// ── Names, strictly (rules 2: the search's pick and its check) ─────────────

/** Words that join a name's words or say who it is for ("Music with Zqxfb"), and a person's titles ("Dr", "MD", "NP"): never a word of a name. */
const NAME_FILLER = new Set(["with", "by", "for", "on", "to", "from", "our", "your", "my", "mr", "mrs", "ms", "dr", "md", "phd", "dds", "dmd", "od", "pa", "np", "msn", "rn"]);
/** Abbreviations read out ("Intl" is "International"); "ac" is two words, air conditioning. */
const ABBREVIATIONS = new Map([
  ["dept", ["department"]], ["intl", ["international"]], ["assoc", ["associates"]], ["mgmt", ["management"]], ["svc", ["service"]],
  ["svcs", ["services"]], ["bros", ["brothers"]], ["ctr", ["center"]], ["natl", ["national"]], ["mfg", ["manufacturing"]],
  ["univ", ["university"]], ["ac", ["air", "conditioning"]],
]);
/** A page's own words that add nothing to its name: Facebook's, and its sections' ("Zqxfb - Photos"), folded as name words are. */
const PAGE_FILLER = new Set(["official", "page", "facebook", "home", "post", "about", "review", "photo", "video", "event", "mention", "reel"]);

/** A word with its plural folded: a final "ies" reads "y", a final single "s" goes (words of 4 letters or more); "saint" reads "st". */
const foldWord = (/** @type {string} */ w) =>
  w === "saint" ? "st" : w.length >= 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length >= 4 && /[^s]s$/.test(w) ? w.slice(0, -1) : w;
/** The generic words, folded as name words are. */
const GENERIC_WORDS = new Set([...GENERIC].map(foldWord));
/** The generic words that name no trade (NOT_TRADE), folded as name words are. */
const NOT_TRADE_WORDS = new Set([...NOT_TRADE].map(foldWord));

/**
 * A name's words for the strict rules: tokens() (legal words and "the", "and", "of" left out, initials joined), then
 * the joining words and a person's titles left out (NAME_FILLER), abbreviations read out, plurals folded, "Saint" read
 * as "St", and a letter written apart from its number joined ("A-1", "A 1" read "a1").
 *
 * @param {unknown} s
 * @returns {string[]}
 */
export function nameWords(s) {
  return tokens(String(s ?? "").replace(/\b([a-z])[\s-]+(\d+)\b/gi, "$1$2"))
    .filter((t) => !NAME_FILLER.has(t))
    .flatMap((t) => ABBREVIATIONS.get(t) ?? [t])
    .map(foldWord);
}

/** A row's place words (its city's words, its state's code and name), folded as name words are: what a name's own words are told apart from. */
export function placeWords(city, state) {
  const code = stateCode(state);
  const st = code ? [code.toLowerCase(), ...tokens(STATES[/** @type {keyof typeof STATES} */ (code)])] : tokens(state);
  return new Set([...tokens(city), ...st].map(foldWord));
}

/**
 * Is the company's word w in a text's words (toks): one of them; or two or more of them written together
 * ("Qwert Zqxfb" holds "qwertzqxfb"); or one of them is the name's words (all) written together with w among them
 * ("ZqxfbShine" holds "zqxfb" and "shine")? Never a word's prefix or a piece of a longer word: "music" is not in
 * "Musician", nor "rose" in "Primrose".
 *
 * @param {string} w
 * @param {string[]} toks
 * @param {string[]} all
 */
export function hasWord(w, toks, all) {
  if (toks.includes(w)) return true;
  for (let i = 0; i < toks.length; i++) {
    let acc = "";
    for (let j = i; j < toks.length && acc.length < w.length; j++) {
      acc += toks[j];
      if (acc === w && j > i) return true;
    }
  }
  for (const t of toks) {
    if (t === w || !t.includes(w)) continue;
    for (let i = 0; i < all.length; i++) {
      let acc = "";
      for (let j = i; j < all.length && acc.length < t.length; j++) {
        acc += all[j];
        if (acc === t && all.slice(i, j + 1).includes(w)) return true;
      }
    }
  }
  return false;
}

/**
 * A page's name (or the company's) without Google's place label and Facebook's words: "(@handle)" and a final
 * "- Facebook" or "| Facebook" go; the rest is cut at " | ", " - ", " – ", " — ", " · " and "/", and a part that is a
 * place label goes: one to four words and a US state's code, in capitals or after a comma, with no other comma
 * ("Springfield IL", "Palm Beach Gardens, FL"; never "Zqxfb Park, Springfield, IL", a name with its place), or the
 * row's own city (any way it is written) with or without its state. The only part is never dropped. "Qwerty Ice
 * Cream | Springfield IL" is "Qwerty Ice Cream"; "Zqxfb Movers/Springfield" is "Zqxfb Movers".
 *
 * @param {unknown} title
 * @param {unknown} city
 * @param {unknown} state
 */
export function stripLabel(title, city, state) {
  const t = text(title).replace(/\s*\(@[^)]*\)\s*/g, " ").replace(/\s*[|·–—-]\s*facebook\s*$/i, "").trim();
  const parts = t.split(/\s+[|·–—-]\s+|\s*\/\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return t;
  const own = cityForms(city);
  const code = stateCode(state);
  const stateName = code ? placeTokens(STATES[/** @type {keyof typeof STATES} */ (code)]) : placeTokens(state);
  const isCity = (/** @type {string[]} */ w) => w.length > 0 && own.includes(w.join(""));
  const kept = parts.filter((p) => {
    const words = placeTokens(p);
    if (!words.length) return false;
    // A place label: one to four words and a US state's code, in capitals or after a comma ("Springfield IL", "Springfield, il"),
    // with no other comma (a name with its place, "Zqxfb Park, Springfield, IL", is no label).
    const last = p.split(/\s+/).at(-1) ?? "";
    const label = Object.hasOwn(STATES, last.toUpperCase()) && (/^[A-Z]{2}$/.test(last) || /,\s*[A-Za-z]{2}$/.test(p)) && !/,.*,/.test(p);
    if (label && words.length <= 5) return false;
    // The row's own city, alone or with its state (its code or its name).
    if (isCity(words)) return false;
    if (code && words.at(-1) === code.toLowerCase() && isCity(words.slice(0, -1))) return false;
    const n = stateName.length;
    if (n && words.length > n && words.slice(-n).join(" ") === stateName.join(" ") && isCity(words.slice(0, -n))) return false;
    return true;
  });
  return kept.length ? kept.join(" ") : t;
}

/**
 * The strict name check of a search's page (rules 2): { ok, exact, why }. The company's own words are its name words
 * (nameWords, its own place label cut) that are not generic; none: refused, "no word of its own". Every one of them
 * must be in the page's name (its place label cut; hasWord), all but one when there are 4 or more. When the company
 * has at most one own word beside its place words (the city's, the state's), the page's name may add no word of its
 * own: a word not among the company's, not written together from them, and not Facebook's ("official", "page",
 * "home", "photos"...); a generic word counts as added too ("Zqxfb LLC" is not "Zqxfb Plumbing"), but for a company
 * whose name carries a trade word another trade word does not ("Zqxfb Dental" is "Zqxfb Dental Care"; never "Zqxfb
 * Family Dental", nor "Zqxfb Dental Group": a word such as group, partners or center tells businesses apart).
 * Exact: nothing added and every own word found. A place word the title keeps counts as added: "Springfield Zqxfb
 * Inc." is not "Zqxfb".
 *
 * @param {unknown} company
 * @param {unknown} title
 * @param {unknown} city
 * @param {unknown} state
 * @returns {{ ok: boolean, exact: boolean, why: string }}
 */
export function strictName(company, title, city, state) {
  const all = [...new Set(nameWords(stripLabel(company, city, state)))];
  const own = all.filter((t) => !GENERIC_WORDS.has(t));
  if (!own.length) return { ok: false, exact: false, why: "no word of its own" };
  const toks = nameWords(stripLabel(title, city, state));
  const found = own.filter((w) => hasWord(w, toks, all));
  const need = own.length >= 4 ? own.length - 1 : own.length;
  if (found.length < need) return { ok: false, exact: false, why: `${found.length} of its ${own.length} words` };
  const place = placeWords(city, state);
  const joined = all.join("");
  const extras = [...new Set(toks.filter((t) => !all.includes(t) && !PAGE_FILLER.has(t) && !hasWord(t, all, toks) && !joined.includes(t)))];
  const tradeWord = (/** @type {string} */ t) => GENERIC_WORDS.has(t) && !NOT_TRADE_WORDS.has(t);
  const added = all.some(tradeWord) ? extras.filter((t) => !tradeWord(t)) : extras;
  if (own.filter((t) => !place.has(t)).length <= 1 && added.length) {
    return { ok: false, exact: false, why: `a one-word name, and the page adds ${added.slice(0, 4).join(", ")}` };
  }
  return { ok: true, exact: !extras.length && found.length === own.length, why: "" };
}

/**
 * Do two names name each other (the holder check, rules 2 after the C8 fix's review, M3: an address's holder against
 * the company): either one names the other strictly (strictName, either way, the row's city and state as the place),
 * or they are one name written together ("ZqxfbQwert" and "Zqxfb Qwert"). A shared word alone is not enough: "The
 * Collision Co" and "Zqxfb Collision & Auto Care" do not.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @param {unknown} city
 * @param {unknown} state
 */
export function namesEachOther(a, b, city, state) {
  if (!text(a) || !text(b)) return false;
  return strictName(a, b, city, state).ok || strictName(b, a, city, state).ok || sameJoined(a, b, city, state);
}

/** Are two names one name written together, of 5 letters or more, the row's place words left out ("Zqxfb Qwert" and "ZqxfbQwert")? */
function sameJoined(a, b, city, state) {
  const place = placeWords(city, state);
  const ja = tokens(a).filter((t) => !place.has(foldWord(t))).join("");
  const jb = tokens(b).filter((t) => !place.has(foldWord(t))).join("");
  return ja.length >= 5 && ja === jb;
}

/**
 * Do two names belong together, loosely (the holder check, for the name of a page the location's own signals tie to
 * the row: its street, its own phone, the row's own link): they share a word of their own, neither generic nor one of
 * the row's place words, either way (hasWord), or are one name written together (sameJoined). A provider listing's
 * practice page and another provider's lead at that practice ("Zqxfb ENT & Allergy" and "Zqxfb ENT: Jane Qwert MD").
 *
 * @param {unknown} a
 * @param {unknown} b
 * @param {unknown} city
 * @param {unknown} state
 */
export function relatedNames(a, b, city, state) {
  const place = placeWords(city, state);
  const own = (/** @type {unknown} */ x) => [...new Set(nameWords(x))].filter((t) => !GENERIC_WORDS.has(t) && !place.has(t));
  const A = own(a);
  const B = own(b);
  if (!A.length || !B.length) return false;
  return A.some((w) => hasWord(w, nameWords(b), A)) || B.some((w) => hasWord(w, nameWords(a), B)) || sameJoined(a, b, city, state);
}

/** A provider's credential at the end of a listing's name ("…, MD", "… D.C.", "…, NP-C"; never a bare "PA", a law firm's). */
const CREDENTIAL_END =
  /(?:^|[\s,])(?:m\.?d|d\.?o|d\.?c|n\.?p(?:-?c)?|p\.?a-c|o\.?d|d\.?d\.?s|d\.?m\.?d|d\.?p\.?m|m\.?s\.?n|r\.?n|a\.?p\.?r\.?n|c\.?r\.?n\.?p|f\.?n\.?p(?:-?(?:c|bc))?|d\.?n\.?p|d\.?p\.?t|psy\.?d|ph\.?d|faad|facs)\.?\s*$/i;

/**
 * Is the row a provider's listing (a doctor's or a nurse practitioner's Google Maps place at a practice): a Google
 * Maps row whose name starts with "Dr" or "Doctor", or ends with a provider's credential, and holds no generic word
 * (a business named after its place, "Zqxfb Movers D.C.", is none). Its practice's page shares no word of its name,
 * so the street rule takes the street alone for it (the C8 fix's review, M4).
 *
 * @param {unknown} company
 * @param {unknown} source
 */
export function providerListing(company, source) {
  const name = text(company);
  if (!/google maps/i.test(text(source)) || !name) return false;
  if (!(/^(?:dr\.?|doctor)\s+\p{L}/iu.test(name) || CREDENTIAL_END.test(name))) return false;
  return !nameWords(name).some((t) => GENERIC_WORDS.has(t));
}

/**
 * Does a page's name share a word of the company's own (not generic, not one of the row's place words; hasWord)? The
 * street rule's tie (rules 2 after the C8 fix's review, M4): a page at the location's own street is accepted with no
 * name check only when it shares one, or shows the row's own site, or the row is a provider's listing; a mall's page
 * at its tenant's street is none of these.
 *
 * @param {unknown} company
 * @param {unknown} title
 * @param {unknown} city
 * @param {unknown} state
 */
export function sharesOwnWord(company, title, city, state) {
  const place = placeWords(city, state);
  const all = [...new Set(nameWords(company))];
  const own = all.filter((t) => !GENERIC_WORDS.has(t) && !place.has(t));
  if (!own.length) return false;
  const toks = nameWords(title);
  return own.some((w) => hasWord(w, toks, all));
}

/**
 * The relaxed name check, when something else ties the page to the row (the row's phone or own site in a search's
 * snippet; the page's website or email at the row's own site): the company's own words less its place words, one
 * found when it has one, more than half when it has more. The city's own word never counts, so "City of Springfield"
 * is not "Springfield Civic Center".
 *
 * @param {unknown} company
 * @param {unknown} title
 * @param {unknown} city
 * @param {unknown} state
 */
export function relaxedName(company, title, city, state) {
  const all = [...new Set(nameWords(stripLabel(company, city, state)))];
  const place = placeWords(city, state);
  const own = all.filter((t) => !GENERIC_WORDS.has(t) && !place.has(t));
  if (!own.length) return false;
  const toks = nameWords(stripLabel(title, city, state));
  const found = own.filter((w) => hasWord(w, toks, all)).length;
  return own.length === 1 ? found === 1 : found / own.length > 0.5;
}

/** A name's own words (nameWords, not generic): a name with none is never searched (facebook-actions.mjs searchableName). */
export const ownWords = (/** @type {unknown} */ company) => [...new Set(nameWords(company))].filter((t) => !GENERIC_WORDS.has(t));

// ── Places ──────────────────────────────────────────────────────────────────

const STATES = Object.freeze({
  AL: "alabama", AK: "alaska", AZ: "arizona", AR: "arkansas", CA: "california", CO: "colorado", CT: "connecticut",
  DE: "delaware", DC: "district of columbia", FL: "florida", GA: "georgia", HI: "hawaii", ID: "idaho", IL: "illinois",
  IN: "indiana", IA: "iowa", KS: "kansas", KY: "kentucky", LA: "louisiana", ME: "maine", MD: "maryland",
  MA: "massachusetts", MI: "michigan", MN: "minnesota", MS: "mississippi", MO: "missouri", MT: "montana", NE: "nebraska",
  NV: "nevada", NH: "new hampshire", NJ: "new jersey", NM: "new mexico", NY: "new york", NC: "north carolina",
  ND: "north dakota", OH: "ohio", OK: "oklahoma", OR: "oregon", PA: "pennsylvania", RI: "rhode island",
  SC: "south carolina", SD: "south dakota", TN: "tennessee", TX: "texas", UT: "utah", VT: "vermont", VA: "virginia",
  WA: "washington", WV: "west virginia", WI: "wisconsin", WY: "wyoming", PR: "puerto rico",
});
const STATE_BY_NAME = Object.freeze(Object.fromEntries(Object.entries(STATES).map(([k, v]) => [v.replace(/\s+/g, ""), k])));

/**
 * The provinces and territories of Canada and the states of Australia, by code, with the names Facebook and Google
 * spell them out with ("Vancouver, British Columbia"). NT is both Canada's Northwest Territories and Australia's
 * Northern Territory (the row's country is not known here).
 */
const NON_US_STATES = Object.freeze({
  AB: ["alberta"], BC: ["british columbia"], MB: ["manitoba"], NB: ["new brunswick"], NL: ["newfoundland and labrador", "newfoundland"],
  NS: ["nova scotia"], NT: ["northwest territories", "northern territory"], NU: ["nunavut"], ON: ["ontario"], PE: ["prince edward island"],
  QC: ["quebec"], SK: ["saskatchewan"], YT: ["yukon"],
  NSW: ["new south wales"], VIC: ["victoria"], QLD: ["queensland"], SA: ["south australia"], TAS: ["tasmania"], ACT: ["australian capital territory"],
});

/**
 * The ways a state outside the US is written, each joined into one string: as the row writes it, and for a Canadian
 * province or territory or an Australian state its code and its names ("BC" gives "bc" and "britishcolumbia";
 * "British Columbia" the same). Null with no state.
 *
 * @param {unknown} state
 * @returns {string[] | null}
 */
function otherStateForms(state) {
  const written = placeTokens(state).join("");
  if (!written) return null;
  const forms = new Set([written]);
  for (const [code, names] of Object.entries(NON_US_STATES)) {
    const joined = names.map((n) => n.replace(/\s+/g, ""));
    if (code.toLowerCase() === written || joined.includes(written)) {
      forms.add(code.toLowerCase());
      for (const j of joined) forms.add(j);
    }
  }
  return [...forms];
}

/** All words of a place or an address, none dropped ("in" and "co" are states here). */
function placeTokens(s) {
  return String(s ?? "")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
}

/** A US state's two-letter code ("TX", "Texas" and "tx." all give "TX"), or null. */
export function stateCode(s) {
  const t = placeTokens(s).join("");
  if (!t) return null;
  if (t.length === 2 && STATES[/** @type {keyof typeof STATES} */ (t.toUpperCase())]) return t.toUpperCase();
  return STATE_BY_NAME[t] ?? null;
}

const SWAP = Object.freeze({ saint: ["st"], st: ["saint"], fort: ["ft"], ft: ["fort"], mount: ["mt"], mt: ["mount"] });

/** The city written each way people write it (Saint/St, Fort/Ft, Mount/Mt), each joined into one string. */
function cityForms(city) {
  let forms = [[]];
  for (const w of placeTokens(city)) {
    const alts = [w, ...(SWAP[/** @type {keyof typeof SWAP} */ (w)] ?? [])];
    forms = forms.flatMap((f) => alts.map((a) => [...f, a])).slice(0, 32);
  }
  return [...new Set(forms.map((f) => f.join("")))].filter(Boolean);
}

/** If the words from index i spell one of the forms (spaces ignored: "De Soto" = "DeSoto"), the index after it; else -1. */
function spellsAt(toks, i, forms) {
  const max = Math.max(...forms.map((f) => f.length));
  let acc = "";
  for (let j = i; j < toks.length && acc.length < max; j++) {
    acc += toks[j];
    if (forms.includes(acc)) return j + 1;
  }
  return -1;
}

/** Words that start another town's name built on a city's ("West Springfield", "South Portland", "New Brunswick", "Fort Myers"). */
const PLACE_PREFIXES = new Set(["north", "south", "east", "west", "n", "s", "e", "w", "new", "port", "fort", "ft", "mount", "mt", "lake", "upper", "lower", "old"]);

/**
 * A text's place words (placeTokens), and the indexes of those that start one of its parts: the text cut at commas,
 * semicolons, bars, slashes, brackets, colons, bullets, dashes and a hyphen between spaces. So in "100 Main St S,
 * Springfield" the "s" ends the street and does not start the city's name.
 */
function placeParts(txt) {
  /** @type {string[]} */
  const toks = [];
  const starts = new Set();
  for (const part of String(txt ?? "").split(/[,;|/()[\]{}:·•–—]|\s-\s/)) {
    const t = placeTokens(part);
    if (t.length) starts.add(toks.length);
    toks.push(...t);
  }
  return { toks, starts };
}

/**
 * Does the text name this city as the business's city: the city with its state right after it ("Springfield, IL",
 * "Saint Paul, Minnesota")? A street ("Springfield Ave"), another city's name or the same name in another state
 * ("Springfield, MO") does not count, nor another town built on the city's name: the word right before it, in the same
 * part of the text, starts a place's name ("West Springfield, MA", "South Portland, ME", "North Las Vegas"), unless the
 * row's own city starts with that word. A US state is matched as its code or its name; any other state or province as
 * written, and a Canadian province or territory or an Australian state also as its code or its name ("Vancouver, BC"
 * and "Vancouver, British Columbia" are a BC row's city; "Vancouver, WA" is not). With no state given, the city alone is
 * enough.
 *
 * @param {unknown} city
 * @param {unknown} txt
 * @param {unknown} [state]
 */
export function cityIn(city, txt, state = null) {
  const forms = cityForms(city);
  if (!forms.length) return false;
  const { toks, starts } = placeParts(txt);
  const code = state ? stateCode(state) : null;
  const stateForms = code ? [code.toLowerCase(), STATES[/** @type {keyof typeof STATES} */ (code)].replace(/\s+/g, "")] : state ? otherStateForms(state) : null;
  const first = placeTokens(city)[0] ?? "";
  const ownStart = new Set([first, ...(SWAP[/** @type {keyof typeof SWAP} */ (first)] ?? [])]);
  for (let i = 0; i < toks.length; i++) {
    const end = spellsAt(toks, i, forms);
    if (end < 0) continue;
    if (i > 0 && !starts.has(i) && PLACE_PREFIXES.has(toks[i - 1]) && !ownStart.has(toks[i - 1])) continue;
    if (!stateForms) return true;
    if (spellsAt(toks, end, stateForms) > 0) return true;
  }
  return false;
}

/**
 * The US state an address names, as its code, or null: the code written in capitals before a ZIP ("..., IL 62701")
 * or at the end ("..., IL"), else the full state name that ends last in it, and of two that end together the longer
 * ("West Virginia", never the "Virginia" in it). A two-letter word in lower case is never read as a state ("in",
 * "or", "me").
 *
 * @param {unknown} address
 * @returns {string | null}
 */
export function addressState(address) {
  const s = text(address);
  if (!s) return null;
  const codes = [...s.matchAll(/\b([A-Z]{2})\b(?=\s*(?:\d{5}(?:-\d{4})?\b|,?\s*(?:US|USA|United States)?\.?\s*$))/g)]
    .map((m) => m[1]).filter((c) => Object.hasOwn(STATES, c));
  if (codes.length) return codes.at(-1) ?? null;
  const lower = ` ${placeTokens(s).join(" ")} `;
  let best = null;
  let end = -1;
  let size = 0;
  for (const [code, name] of Object.entries(STATES)) {
    const i = lower.lastIndexOf(` ${name} `);
    if (i < 0) continue;
    const e = i + name.length;
    if (e > end || (e === end && name.length > size)) {
      end = e;
      size = name.length;
      best = code;
    }
  }
  return best;
}

/** "City, ST" as an address names it ("100 Oak St, Shelbyville, IL 62565" gives "Shelbyville, IL"), or null. */
export function addressPlace(address) {
  const s = text(address);
  const m = /([A-Za-z][A-Za-z .'-]{1,40}),\s*([A-Z]{2})\b(?:\s+\d{5}(?:-\d{4})?)?\s*(?:,\s*(?:US|USA|United States))?\.?\s*$/.exec(s);
  if (!m || !Object.hasOwn(STATES, m[2])) return null;
  const city = m[1].split(",").at(-1)?.trim() ?? "";
  return city ? `${city}, ${m[2]}` : null;
}

// ── Phones and addresses ────────────────────────────────────────────────────

/** A phone's last 10 digits, or "" when it has fewer than 10. */
export function phoneDigits(v) {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
}

/** Do two phones match on their last 10 digits (both must have 10)? */
export const samePhone = (a, b) => Boolean(phoneDigits(a)) && phoneDigits(a) === phoneDigits(b);

/** An address as the email finders take one (email-vendors.mjs): lower case, nothing masked, or null. */
export function emailOf(v) {
  const s = text(v).toLowerCase();
  return /^[^\s@*]+@[^\s@*]+\.[a-z]{2,}$/.test(s) ? s : null;
}

// ── Phones (rules 2) ────────────────────────────────────────────────────────

/** Toll-free area codes as a set. */
const TOLL_FREE = new Set(TOLL_FREE_AREA_CODES);

/**
 * What a phone number says about a place: "none" (fewer than 10 digits), "foreign" ("+" and a country code other
 * than 1, or 11 digits or more not starting with 1), "tollfree" (800, 833, 844, 855, 866, 877, 888), "us" (a US area
 * code: its state), "ca" (a Canadian one: its province, or none for a code two provinces share), or "unknown" (no
 * place's area code). An extension at the end ("ext. 12", "x12") is left out.
 *
 * @param {unknown} raw
 * @returns {{ kind: "none" | "foreign" | "tollfree" | "us" | "ca" | "unknown", state?: string | null }}
 */
export function phoneRegion(raw) {
  const s = text(raw).replace(/\s*(?:ext\.?|extension|x)\s*\d{1,6}\s*$/i, "");
  const d = s.replace(/\D/g, "");
  if (d.length < 10) return { kind: "none" };
  if (/^\+\s*[02-9]/.test(s) || d.length > 11 || (d.length === 11 && d[0] !== "1")) return { kind: "foreign" };
  const area = d.slice(-10, -7);
  if (TOLL_FREE.has(area)) return { kind: "tollfree" };
  const at = AREA_TO_STATE.get(area);
  if (!at) return { kind: "unknown" };
  return at.country === "US" ? { kind: "us", state: at.state } : { kind: "ca", state: at.state };
}

/** Is the phone a local number of this US state? */
const localTo = (/** @type {unknown} */ phone, /** @type {unknown} */ state) => {
  const r = phoneRegion(phone);
  const code = stateCode(state);
  return Boolean(code) && r.kind === "us" && r.state === code;
};

/** The sources AI Ark rows carry (its pulls, its copies, its LinkedIn pulls). */
const AI_ARK_SOURCE = /AI Ark|^Copied from an earlier pull/i;
/** The source of a company a Clay people pull built from a person's job: its city is a person's. */
const PERSON_BUILT_SOURCE = "Find People from LinkedIn (Clay): their company";

/** Is this an AI Ark row whose chosen office is a branch (not the head office): its phone and website are the head office's. */
export const isBranchRow = (/** @type {unknown} */ source, /** @type {unknown} */ hq) => AI_ARK_SOURCE.test(text(source)) && hq === false;

/**
 * Is the row's phone the location's own (rules 2, the review's causes 4 and 7)? A local number of the row's state,
 * and: a Google Maps row's always; an AI Ark row's only when its chosen office is the head office (hq true: else it
 * is the head office's number, not the branch's); a Find Companies from LinkedIn (Clay) row's (Clay gave the head
 * office); a company a Find People from LinkedIn (Clay) pull built from a person's job never (its city is the
 * person's). A toll-free number is nobody's place. A row whose source is not known (a table compiled before rules 2
 * gives the check no source) never: a missing input only makes the check stricter.
 *
 * @param {{ phone: unknown, state: unknown, source: unknown, hq: unknown }} row
 */
export function rowPhoneIsLocation({ phone, state, source, hq }) {
  if (!localTo(phone, state)) return false;
  const src = text(source);
  if (!src || src.startsWith(PERSON_BUILT_SOURCE)) return false;
  if (AI_ARK_SOURCE.test(src)) return hq === true;
  return true;
}

// ── Sites (rules 2) ─────────────────────────────────────────────────────────

/**
 * A website's registrable domain when it is a site of its own, else null: not a directory, a booking or review site,
 * social media, a website builder or a link page (domain.mjs hostProblem; a host under a business's own domain is
 * still its own), and not C#29's "N/A".
 *
 * @param {unknown} url
 * @returns {string | null}
 */
export function ownSite(url) {
  const s = text(url).toLowerCase();
  if (!s || /^n\/?a\.?$/.test(s)) return null;
  const host = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^/@]*@/, "").split(/[/?#\s]/)[0].replace(/:\d+$/, "").replace(/^www\d?\./, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  const domain = parse(host).domain;
  if (!domain) return null;
  const problem = hostProblem(host);
  return problem && problem !== "subdomain" ? null : domain;
}

/** An address's registrable domain ("info@mail.zqxfb.example" gives "zqxfb.example"), or null. */
export function emailSite(email) {
  const at = text(email).toLowerCase().split("@")[1];
  return at ? parse(at).domain ?? null : null;
}

/** Path parts of a brand's page for one location ("/clubs/...", "/locations/...", "/find-a-store/..."). */
const LOCATION_PATH = /^(?:locations?|stores?|clubs?|branch(?:es)?|offices?|gyms?|find-an?-[a-z-]+|near-me)$/;
/** Query keys naming one location of a brand ("?clubid=9017"). */
const LOCATION_QUERY = new Set(["club_id", "clubid", "store_id", "storeid", "location_id", "locationid", "loc_id", "branch_id", "site_id", "office_id"]);

/**
 * Is the row's website one location's page under a brand's site (rules 2, the review's cause 8)? A path part
 * "location(s)", "store(s)", "club(s)", "branch(es)", "office(s)", "gym(s)", "find-a-..." or "near-me", or a query key
 * naming a club, store, location, branch, site or office id.
 *
 * @param {unknown} url
 */
export function locationPage(url) {
  const s = text(url);
  if (!s) return false;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return false;
  }
  if (u.pathname.toLowerCase().split("/").some((p) => LOCATION_PATH.test(p))) return true;
  return [...u.searchParams.keys()].some((k) => LOCATION_QUERY.has(k.toLowerCase()));
}

// ── The rule over a search's results ────────────────────────────────────────

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "Springfield, IL", as a why names the row's place. */
export const placeText = (city, state) => [text(city), stateCode(state) ?? text(state)].filter(Boolean).join(", ");

/**
 * A search result's snippet without Google's note of the query's words it lacks ("... Missing: Springfield IL",
 * "Must include: ..."), which names no place of the result's: cut from the note to the end. Google writes the note
 * with a capital, so a snippet's own "missing:" ("Dog missing: ... Springfield, IL") is kept.
 *
 * @param {unknown} snippet
 */
export function cleanSnippet(snippet) {
  return text(snippet).split(/(?:^|[\s·…|\u200b-\u200f\u2060\ufeff])(?:Missing|Must include)\s*:/)[0].trim();
}

/** Path parts after a page that make a result a post of it, not the page: its title is the post's text. */
const POST_PARTS = new Set(["posts", "videos", "video", "reel", "reels", "permalink.php", "permalink", "story.php", "story", "live", "live_videos", "watch"]);

/**
 * What a search result's link is: "page" (a page, its albums, photos or about included), "post" (a post, a video or
 * a reel of a page: its title is the post's text) or "notpage".
 *
 * @param {unknown} link
 * @returns {"page" | "post" | "notpage"}
 */
export function resultKind(link) {
  const l = text(link);
  if (!onFacebook(l) || "skip" in normFb(l)) return "notpage";
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(l) ? l : `https://${l}`);
  } catch {
    return "notpage";
  }
  const parts = u.pathname.split("/").filter(Boolean).map((p) => p.toLowerCase());
  if (parts[0] === "pg") parts.shift();
  let rest;
  if (["pages", "p", "people"].includes(parts[0])) {
    const end = parts.findIndex((p) => /(?:^|-)\d{6,}$/.test(p));
    rest = end >= 0 ? parts.slice(end + 1) : [];
  } else rest = parts[0] === "profile.php" ? [] : parts.slice(1);
  return rest.length && POST_PARTS.has(rest[0]) ? "post" : "page";
}

/** Phone numbers in a text (runs of digits with the usual separators), as their last 10 digits. */
const phonesIn = (/** @type {string} */ s) => (s.match(/\+?\d[\d\s().-]{8,}\d/g) ?? []).map(phoneDigits).filter(Boolean);

/**
 * Does a part of the title, cut at "/", "|", brackets and dashes, name the row's city alone ("Zqxfb Movers/
 * Springfield")? Only an exact name is placed this way, and its page must then show an address in the town.
 */
function titleCityPart(title, city) {
  const forms = cityForms(city);
  if (!forms.length) return false;
  return text(title).replace(/\s*[|·–—-]\s*facebook\s*$/i, "").split(/\s*[/|()]\s*|\s+[-–—·]\s+/).some((p) => forms.includes(placeTokens(p).join("")));
}

/**
 * The free rule over a google.search answer (rules 2). Every result that is a Facebook page (posts and videos
 * skipped: their title is a post's text, and they never hide their page's own result) is read once per page:
 *   - its name: strictName on its title, and the company's trade word in the title or the link's name (namesTrade);
 *     else, when its snippet holds the row's phone or own site, relaxedName;
 *   - its place: the row's city followed by its state in the title or the snippet (cityIn), Google's "Missing:" note
 *     cut (cleanSnippet); else, for an exact name only, a part of the title that is the row's city alone (place
 *     "city-part": the check then needs the page's own address in the town).
 * Of those that pass, an exact name first, then the search's order. { url: null, why } when none passes. The value
 * carries the title, whether the name is exact, the place and rules: 2.
 *
 * @param {{ company: unknown, city: unknown, state: unknown, results: Array<{ position?: number, title?: string, link?: string, snippet?: string }>,
 *           phone?: unknown, website?: unknown, domain?: unknown }} p
 * @returns {{ url: string, link: string, page_key: string, position: number, title: string, exact: boolean, place: "title" | "city-part",
 *             why: string, rules: number } | { url: null, why: string, rules: number }}
 */
export function rulePick({ company, city, state, results, phone = null, website = null, domain = null }) {
  const list = Array.isArray(results) ? results : [];
  const place = placeText(city, state);
  if (list.length && !ownWords(stripLabel(company, city, state)).length) {
    return { url: null, why: `The company's name ('${text(company).slice(0, 80)}') has no word of its own, so no result can name it`, rules: FACEBOOK_RULES_VERSION };
  }
  const rowPhone = phoneDigits(phone);
  const rowSite = ownSite(website) ?? ownSite(domain);
  const seen = new Set();
  const n = { pages: 0, posts: 0, notPage: 0, noName: 0, noPlace: 0 };
  /** @type {Array<{ url: string, link: string, page_key: string, position: number, title: string, exact: boolean, place: "title" | "city-part", by: string }>} */
  const passed = [];
  for (const [i, r] of list.entries()) {
    const link = text(r?.link);
    if (!onFacebook(link)) continue;
    const kind = resultKind(link);
    if (kind === "notpage") {
      n.notPage++;
      continue;
    }
    if (kind === "post") {
      n.posts++;
      continue;
    }
    const f = /** @type {{ keys: string[], canonical: string }} */ (normFb(link));
    const key = /** @type {string} */ (pageKey(f));
    if (seen.has(key)) continue;
    seen.add(key);
    n.pages++;
    const title = text(r?.title);
    const snippet = cleanSnippet(r?.snippet);
    const strict = strictName(company, title, city, state);
    let by = "";
    if (strict.ok && namesTrade(company, title, pageName(f))) by = "name";
    else if (((rowPhone && phonesIn(snippet).includes(rowPhone)) || (rowSite && snippet.toLowerCase().includes(rowSite))) && relaxedName(company, title, city, state)) by = "snippet";
    if (!by) {
      n.noName++;
      continue;
    }
    const exact = by === "name" && strict.exact;
    const where = cityIn(city, `${title} ${snippet}`, state) ? "title" : exact && titleCityPart(title, city) ? "city-part" : null;
    if (!where) {
      n.noPlace++;
      continue;
    }
    const position = Number.isInteger(r?.position) && /** @type {number} */ (r.position) > 0 ? /** @type {number} */ (r.position) : i + 1;
    passed.push({ url: f.canonical, link, page_key: key, position, title, exact, place: where, by });
  }
  passed.sort((a, b) => Number(b.exact) - Number(a.exact) || a.position - b.position);
  const best = passed[0];
  if (best) {
    const named = best.by === "snippet" ? "its snippet holds the row's phone or site and its title names the company" : best.exact ? "its title is the company's name" : "its title names the company";
    const at = best.place === "city-part" ? `its title names '${text(city)}' alone` : `it names '${place}'`;
    const { by, ...pick } = best;
    void by;
    return { ...pick, why: `Search result ${best.position} of ${list.length}: ${named}, and ${at}`, rules: FACEBOOK_RULES_VERSION };
  }
  if (!list.length) return { url: null, why: "The search found nothing", rules: FACEBOOK_RULES_VERSION };
  if (!n.pages && !n.notPage && !n.posts) return { url: null, why: `No Facebook page in the ${plural(list.length, "search result")}`, rules: FACEBOOK_RULES_VERSION };
  const parts = [
    n.noName ? `${n.noName} ${n.noName === 1 ? "does" : "do"} not name the company` : "",
    n.noPlace ? `${n.noPlace} ${n.noPlace === 1 ? "names" : "name"} the company but not '${place}'` : "",
    n.posts ? `${n.posts} ${n.posts === 1 ? "is a post or a video" : "are posts or videos"}` : "",
    n.notPage ? `${n.notPage} ${n.notPage === 1 ? "is" : "are"} not a page` : "",
  ].filter(Boolean);
  return { url: null, why: `${plural(n.pages + n.posts + n.notPage, "Facebook link")} in the results: ${parts.join(", ")}`, rules: FACEBOOK_RULES_VERSION };
}

// ── The location check of a page's contact details ──────────────────────────

/** The sources whose page the row itself links: its website on record (a Maps listing's), or the page its website redirects to. */
export const OWN_SOURCES = Object.freeze(["listing", "redirect"]);

/** Countries (and provinces) an address may name with no US state: a page outside the US. Read with accents dropped. */
const COUNTRY = /\b(?:mexico|canada|brazil|brasil|colombia|united kingdom|spain|espana|india|philippines|australia|germany|france|italy|peru|chile|argentina|venezuela|dominican republic|guatemala|honduras|el salvador|costa rica|panama|ecuador|jalisco|ontario|quebec|british columbia|alberta)\b/i;
/** Does an address name a country outside the US (and no US state)? */
const foreignAddress = (/** @type {string} */ address) => !addressState(address) && COUNTRY.test(address.normalize("NFKD").replace(/[\u0300-\u036f]/g, ""));

/** Does an address name a place: a US state, "City, ST", a country, or "..., town, xx"? */
const namesPlace = (/** @type {string} */ address) =>
  Boolean(addressState(address) || addressPlace(address) || foreignAddress(address) || /,\s*[a-z .'-]+,\s*[a-z]{2}\b/i.test(address));

/** A part of an address that names the US ("United States", "USA", "U.S."): no town. */
const US_PART = /^(?:u\.?\s?s\.?(?:\s?a\.?)?|united states(?: of america)?)$/i;
/** A US state's name ending a text ("... Peoria Illinois", "... New York"), the longest first ("West Virginia", never its "Virginia"). */
const STATE_NAME_END = new RegExp(
  `(?:^|[\\s,.])(${Object.values(STATES).sort((a, b) => b.length - a.length).map((n) => n.replace(/ /g, "\\s+")).join("|")})$`,
  "i"
);

/**
 * A text with the place that ends it cut off: a country ("USA"), a ZIP, then a US state, its code in capitals or
 * (names) its name. "Peoria IL 61602" gives { lead: "Peoria", state: "IL", zip: "61602" }; "New York 10001" gives
 * { lead: "", state: "NY", zip: "10001" }.
 *
 * @param {unknown} s
 * @param {{ names?: boolean }} [opts]
 * @returns {{ lead: string, state: string | null, zip: string | null }}
 */
function cutPlace(s, { names = true } = {}) {
  let lead = text(s).replace(/[\s,]+(?:u\.?\s?s\.?(?:\s?a\.?)?|united states(?: of america)?)\.?$/i, "");
  let zip = null;
  const z = /(?:^|[\s,])(\d{5})(?:-\d{4})?$/.exec(lead);
  if (z) {
    zip = z[1];
    lead = lead.slice(0, z.index);
  }
  lead = lead.replace(/[\s,.]+$/, "");
  let state = null;
  const code = /(?:^|[\s,])([A-Z]{2})$/.exec(lead);
  const name = names ? STATE_NAME_END.exec(lead.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")) : null;
  if (code && Object.hasOwn(STATES, code[1])) {
    state = code[1];
    lead = lead.slice(0, code.index);
  } else if (name) {
    state = stateCode(name[1]);
    lead = lead.slice(0, name.index);
  }
  return { lead: lead.replace(/[\s,.-]+$/, "").trim(), state, zip };
}

/** Is a part of an address a state with or without its ZIP ("NY", "NY 10001", "New York 10001", "Illinois"), or a ZIP alone? */
const statePart = (/** @type {string} */ p) => {
  const c = cutPlace(p);
  return (!c.lead && Boolean(c.state || c.zip)) || Boolean(stateCode(c.lead));
};

/**
 * The towns an address names, each as written with the ZIP that follows it (rules 2 after the C8 fix's review, H3,
 * and its re-review, F1): a part (cut at commas) with letters and no digit that is no state ("IL", "Illinois") and no
 * country; a part named like a state or a country that a state or a ZIP follows ("New York, NY", "Nevada, MO 64772",
 * "Peru, IL"); the words before the state and ZIP that end a part ("Peoria IL 61602"); and, in an address that names
 * a state (addressState, or a part of its own after the first), the words after a street's type in its own part
 * (company-street.mjs streetTail: "150 Main St Peoria, IL 61602", "150 Main Street Peoria Illinois"; a street with no
 * type word names no town this way). "150 Main St, IL 62701" names none, nor does a state's name that ends an address
 * ("..., NY, United States, New York").
 *
 * @param {unknown} address
 * @returns {Array<{ name: string, zip: string | null }>}
 */
function townsIn(address) {
  const s = text(address);
  const parts = s.split(/[,;]/).map((p) => p.trim()).filter(Boolean);
  const stated = Boolean(addressState(s)) || parts.some((p, i) => i > 0 && statePart(p));
  const zipFrom = (/** @type {number} */ i) => parts.slice(i).map((p) => cutPlace(p).zip).find(Boolean) ?? null;
  /** @type {Array<{ name: string, zip: string | null }>} */
  const towns = [];
  /** A town's words: the run with no digit that ends them ("Fl 2 Peoria" gives "Peoria"). */
  const add = (/** @type {string} */ words, /** @type {string | null} */ zip) => {
    const run = [];
    for (const w of words.split(/\s+/).reverse()) {
      if (/[\d#]/.test(w)) break;
      run.unshift(w);
    }
    const name = run.join(" ").trim();
    if (/\p{L}{2,}/u.test(name)) towns.push({ name, zip });
  };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (US_PART.test(p)) continue;
    // A state's name right before a state or a ZIP is a town's ("New York, NY"), in a part of its own or ending one.
    const nextState = i + 1 < parts.length && statePart(parts[i + 1]);
    if (/\d/.test(p)) {
      if (/^\d/.test(p)) {
        if (stated) add(cutPlace(streetTail(p).join(" "), { names: !nextState }).lead, cutPlace(p).zip ?? zipFrom(i + 1));
      } else {
        const cut = cutPlace(p, { names: !nextState });
        if ((cut.state || cut.zip) && !/\d/.test(cut.lead)) add(cut.lead, cut.zip ?? zipFrom(i + 1));
      }
      continue;
    }
    if (!/\p{L}{2,}/u.test(p)) continue;
    const stateLike = Boolean(stateCode(p)) || COUNTRY.test(p);
    if (!stateLike || (nextState && p.replace(/[^\p{L}]/gu, "").length > 2)) towns.push({ name: p, zip: zipFrom(i + 1) });
  }
  return towns;
}

/**
 * Is a town an address names the row's town: its name the row's city (cityForms, either way: Saint/St, Fort/Ft,
 * Mount/Mt), or in New York one place by the location job's rules (city-aliases.mjs, migrations 162 and 169: the lead
 * rule reads "New York" as Manhattan with no ZIP or a Manhattan ZIP, and as New York City with another; New York City
 * covers its five boroughs). So "New York, NY 11201" is a Brooklyn row's town, and "New York, NY" or "New York, NY
 * 10001" is not (Facebook may write a borough's business either way; only its ZIP tells).
 *
 * @param {{ name: string, zip: string | null }} town
 * @param {unknown} city
 * @param {unknown} state
 */
function sameTown(town, city, state) {
  const t = placeTokens(town.name).join("");
  const c = placeTokens(city).join("");
  if (!t || !c) return false;
  if (cityForms(city).includes(t) || cityForms(town.name).includes(c)) return true;
  const code = stateCode(state);
  if (!code) return false;
  const key = (/** @type {unknown} */ name, /** @type {string | null} */ zip) => {
    const k = placeTokens(name).join("").replace(/[^a-z]/g, "");
    return zipPlace("US", code, k, zip) === MANHATTAN_ID ? MANHATTAN_KEY : (cityAlias("US", code, k)?.key ?? k);
  };
  const a = key(town.name, town.zip);
  const b = key(city, null);
  const covers = (/** @type {string} */ x, /** @type {string} */ y) => partsOf("US", code, x).some((p) => p.key === y);
  return a === b || covers(a, b) || covers(b, a);
}

/** A phone's area code (the first 3 of its last 10 digits, an extension at the end left out), or "". */
const areaOf = (/** @type {unknown} */ phone) => {
  const d = text(phone).replace(/\s*(?:ext\.?|extension|x)\s*\d{1,6}\s*$/i, "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10, -7) : "";
};

/** A US state's name, for a why ("a California number"). */
const stateName = (/** @type {string | null | undefined} */ code) =>
  code && Object.hasOwn(STATES, code) ? STATES[/** @type {keyof typeof STATES} */ (code)].replace(/\b[a-z]/g, (c) => c.toUpperCase()) : "another place's";

/** Why a page with no address and a phone of this kind is rejected. */
function phoneWords(reg) {
  switch (reg.kind) {
    case "none":
      return "no phone either";
    case "tollfree":
      return "its phone is toll-free";
    case "foreign":
      return "its phone is outside the US";
    case "us":
      return `its phone is a ${stateName(reg.state)} number`;
    case "ca":
      return "its phone is a Canadian number";
    default:
      return "its phone's area code is no place's";
  }
}

/**
 * The location check of one page (rules 2, a ladder; the first step that decides, decides):
 *   1. no page: no_page; not found, refused, no email: no_email (as before);
 *   2. the row's own link: a listing (its website on record is this page) is rejected only for an address in another
 *      US state; a redirect also needs to share a word of the name, or the row's street, or the location's phone;
 *   3. an address in another US state, or in another country: rejected;
 *   4. the location's own street (streetCompare "same", the address naming the row's town or no town: townsIn,
 *      sameTown), the page's name sharing a word of the company's own and carrying its trade (namesTrade), the page
 *      showing the row's own site, or the row a provider's listing (providerListing): accepted (a provider listing and
 *      its practice's page; never a mall's page at its tenant's street, the tenant named after it or not);
 *   5. the location's own phone (rowPhoneIsLocation, the same 10 digits): accepted;
 *   6. the name: a search's page must name the company strictly (strictName on the page's name or the pick's title,
 *      with the trade word), or relaxedName with the page's website or email at the row's own site; a site-linked
 *      page namesCompany, or sharesName with that site identity; else rejected;
 *   7. a search's page showing a website of its own that is not the row's own site (and an email not at it), or at
 *      another street in the row's town: rejected; a brand's location row: another street rejects too;
 *   8. an address that names a place must name the row's city followed by its state (cityIn), or be at the row's
 *      street naming no other town, or within a block of it naming no town at all: accepted, else rejected (a block
 *      away in another town is that town's);
 *   9. an address naming no place (none, or a street alone): the row's own street accepts; an AI Ark branch row, a
 *      brand's location row, a pick placed by its title's city alone or a row whose source is not known (a table not
 *      recompiled) is rejected; else a local phone of the row's state accepts, and for a search's page only one of
 *      the location's own area code (the row's phone being the location's); any other (toll-free, another state's,
 *      foreign, none) rejects.
 * Step 10, whether another business or location already holds the address, reads the database: the action's
 * (facebook-actions.mjs). Missing inputs (a table not yet recompiled) read as empty, which only makes it stricter.
 * An accepted page's answer says whether a signal other than its name ties it to the location (located: its street,
 * the location's own phone, the row's own link; the holder check then also reads a holder related to the page's
 * name as the same location).
 *
 * @param {{ company: unknown, city: unknown, state: unknown, phone?: unknown, street?: unknown, website?: unknown, domain?: unknown,
 *           source?: unknown, hq?: unknown,
 *           page: { url?: string | null, source?: string, why?: string, title?: string, place?: string } | null | undefined,
 *           contact: { found?: boolean, refused?: boolean, title?: string, email?: string, phone?: string, address?: string,
 *                      website?: string } | null | undefined }} p
 * @returns {{ verdict: "no_page" | "no_email" | "rejected", why: string } | { verdict: "email", email: string, why: string, located: boolean }}
 */
export function checkPage({ company, city, state, phone = null, street = null, website = null, domain = null, source = null, hq = null, page, contact }) {
  if (!page?.url) return { verdict: "no_page", why: text(page?.why) || "No Facebook page was chosen" };
  if (!contact || contact.found !== true) {
    return { verdict: "no_email", why: contact?.refused ? "AnyAPI refused the link: not a business page (no charge)" : "Facebook has no such page (no charge)" };
  }
  const email = emailOf(contact.email);
  if (!email) return { verdict: "no_email", why: "No email on the page" };
  const title = text(contact.title);
  const address = text(contact.address);
  const src = text(page.source);
  const place = placeText(city, state);
  const st = stateCode(state);
  const addrSt = addressState(address);
  const otherState = Boolean(addrSt) && addrSt !== st;
  const where = addressPlace(address);
  const street1 = streetCompare(street, address);
  const locationPhone = rowPhoneIsLocation({ phone, state, source, hq }) && samePhone(phone, contact.phone);
  const inCity = Boolean(address) && cityIn(city, address, state);
  const hasPlace = Boolean(address) && namesPlace(address);
  // The towns the address names, when it does not name the row's city followed by its state: a street of another town
  // is that town's (the review's H3), its name spelled like a state ("New York, NY") or written after the street with
  // no comma included (the re-review's F1); a block away counts only in an address that names no town at all.
  const towns = hasPlace && !inCity ? townsIn(address) : [];
  const otherTown = towns.some((t) => !sameTown(t, city, state));
  const atStreet = street1 === "same" && !otherTown;
  const nearStreet = street1 === "near" && !towns.length;
  const rowSite = ownSite(website) ?? ownSite(domain);
  const pageSite = ownSite(contact.website);
  const mailSite = emailSite(email);
  const siteId = Boolean(rowSite && (pageSite === rowSite || mailSite === rowSite));
  // The page is the location's by a signal that is not its name (its street, the location's own phone, the row's own
  // link): the holder check may then read the page's name as the location's business (holderVerdict).
  const located = atStreet || locationPhone || OWN_SOURCES.includes(src);
  const ok = (/** @type {string} */ why) => ({ verdict: /** @type {const} */ ("email"), email, why, located });
  const no = (/** @type {string} */ why) => ({ verdict: /** @type {const} */ ("rejected"), why });

  // 2. The row's own link.
  if (OWN_SOURCES.includes(src)) {
    if (otherState) return no(`The page's address is in ${addrSt}, not ${place}`);
    if (src === "redirect" && !sharesName(company, title) && !atStreet && !locationPhone) {
      return no(`The page's name ('${title || "none"}') does not name the company ('${text(company)}'), nor is it at the location's street or phone`);
    }
    return ok(src === "listing" ? "the row's own link" : "the page the row's website redirects to");
  }
  // 3. Another state or country.
  if (otherState) return no(`The page's address is in ${addrSt}, not ${place}`);
  if (st && address && foreignAddress(address)) return no(`The page's address ('${address.slice(0, 120)}') is outside the US, not ${place}`);
  // 4. The location's own street, the page tied to the company by a word of its own name and its trade, or by the row's
  // own site, or the row a provider's listing (its practice's page names the practice). A mall's or a plaza's page at
  // its tenant's street is none of these, whether or not the tenant is named after it (the re-review's F4).
  const slug = pageName(normFb(page.url));
  if (atStreet && (siteId || providerListing(company, source) || (sharesOwnWord(company, title, city, state) && namesTrade(company, title, slug)))) {
    return ok("at the location's own street");
  }
  // 5. The location's own phone.
  if (locationPhone) return ok("its phone is the location's own");
  // 6. The name.
  const pickTitle = text(page.title);
  if (src === "search") {
    const strict = strictName(company, title, city, state);
    const strictPick = pickTitle ? strictName(company, pickTitle, city, state) : null;
    const named = (strict.ok || Boolean(strictPick?.ok)) && namesTrade(company, title, slug, pickTitle);
    const relaxed = siteId && (relaxedName(company, title, city, state) || (Boolean(pickTitle) && relaxedName(company, pickTitle, city, state)));
    if (!named && !relaxed) {
      return no(`The page's name ('${title || "none"}') does not name the company ('${text(company)}'): ${strict.why || strictPick?.why || "not its trade"}`);
    }
    // 7. Another business's website, or another street in the town.
    if (rowSite && pageSite && pageSite !== rowSite && mailSite !== rowSite) {
      return no(`The page's website (${pageSite}) is another business's: the company's own site is ${rowSite}`);
    }
  } else {
    const named = (nameMatches(company, title) && namesTrade(company, title, slug)) || (siteId && sharesName(company, title));
    if (!named) return no(`The page's name ('${title || "none"}') does not name the company ('${text(company)}')`);
  }
  const brand = locationPage(website);
  if (street1 === "conflict" && inCity && (src === "search" || brand)) {
    return no(`The page is at another street in ${place} ('${address.slice(0, 120)}'), not the location's ('${text(street).slice(0, 80)}'): another office or business`);
  }
  // 8. An address naming a place: the row's town, or (naming no other town) the row's street or a block from it.
  if (hasPlace) {
    if (inCity) return ok(`its address is in ${place}`);
    if (atStreet) return ok("at the location's own street");
    if (nearStreet) return ok("its address is within a block of the location's street");
    return no(where ? `The page's address is in ${where}, not ${place}: another location's page` : `The page's address ('${address.slice(0, 120)}') is not in ${place}: another location's page`);
  }
  // 9. No place in the address (none, or a street alone).
  if (atStreet) return ok("at the location's own street");
  const strictPlace = isBranchRow(source, hq)
    ? "An AI Ark branch row"
    : brand
      ? "A brand's location page"
      : text(page.place) === "city-part"
        ? "Picked by its title's city alone"
        : !text(source)
          ? "The row's source is not known (its table is not recompiled yet)"
          : "";
  if (strictPlace) return no(`${strictPlace}: the page gives no address in ${place}`);
  const reg = phoneRegion(contact.phone);
  if (!(reg.kind === "us" && reg.state === st)) return no(`No address, and ${phoneWords(reg)}: nothing places the page in ${place}`);
  // A searched page with no address: a local number of the state is not enough (a franchise of the next town, the
  // review's M5), nor is the row's own site (a franchise's pages share the brand's domain); its area code must be the
  // location's own.
  const rowArea = rowPhoneIsLocation({ phone, state, source, hq }) ? areaOf(phone) : "";
  if (src === "search" && !(rowArea && areaOf(contact.phone) === rowArea)) {
    return no(`No address, and its phone's area code (${areaOf(contact.phone)}) is not the location's${rowArea ? ` (${rowArea})` : ""}: nothing places the searched page in ${place}`);
  }
  return ok(`no address, and its phone is a local ${st} number`);
}

// ── Who already holds the address (rules 2, the review's cause 5) ───────────

/**
 * One holder of an address (facebook-actions.mjs holdersOf): a lead, a general contact (with its company row's name
 * and address), or a General row a write-to made that has no contact yet.
 *
 * @typedef {{ kind: "lead" | "contact" | "general" | "rejudged", id: string, company: string | null, city: string | null,
 *             state: string | null, street: string | null }} Holder
 */

const sameCity = (/** @type {unknown} */ a, /** @type {unknown} */ b) => {
  const x = placeTokens(a).join("");
  return Boolean(x) && cityForms(b).includes(x);
};
const sameState = (/** @type {unknown} */ a, /** @type {unknown} */ b) => {
  const x = stateCode(a) ?? text(a).toUpperCase();
  const y = stateCode(b) ?? text(b).toUpperCase();
  return Boolean(x) && x === y;
};

/**
 * Is a holder at the row's street (st "same") or a block from it (st "near") in the row's town: its state (when
 * given) the row's, its city (when given) the row's, and its address naming no other state, and either the row's city
 * followed by its state (cityIn) or, at the row's street, no other town, a block away no town at all (townsIn, as the
 * page's address is read)? A street at or a block from the row's in another town is not the row's (the C8 fix's
 * review, H3; its re-review, F1: "100 Main St, New York, NY 10001" is not a Brooklyn row's).
 *
 * @param {Holder} h
 * @param {{ city: unknown, state: unknown }} row
 * @param {"same" | "near"} st
 */
function holderInTown(h, row, st) {
  if (text(h.state) && !sameState(h.state, row.state)) return false;
  if (text(h.city) && !sameCity(h.city, row.city)) return false;
  const address = text(h.street);
  const code = stateCode(row.state);
  const ast = addressState(address);
  if (ast && code && ast !== code) return false;
  if (!address || cityIn(row.city, address, row.state)) return true;
  const towns = townsIn(address);
  return st === "near" ? !towns.length : towns.every((t) => sameTown(t, row.city, row.state));
}

/**
 * Which other holder makes the address not this location's (rules 2), or null when none does. A holder is the same
 * location when its street (a lead's address, a contact's company row's address, a General row's company address) is
 * the row's or within a block of it (streetCompare) in the row's town (holderInTown); or when it is in the same place
 * (for a contact or a General row the same city and state; for a lead the same state, or none: a lead's city is often
 * missing or another spelling) and its company names the row's company (namesEachOther: strictly, either way) or,
 * only for a page the location's own signals tie to the row (pageIsLocation: its street, the location's own phone,
 * the row's own link), is related to the page's name (relatedNames: a shared word of their own; a provider listing's
 * practice page and another provider's lead at the practice). A page accepted by its name alone names nothing of the
 * location's, so a holder sharing a word with it, or with a one-word company, is another business (the C8 fix's
 * review, M3: "The Collision Co" and the lead "Zqxfb Collision & Auto Care"). Any other holder: another business's
 * address, or another location's.
 *
 * @param {{ company: unknown, city: unknown, state: unknown, street?: unknown }} row
 * @param {unknown} pageTitle
 * @param {Holder[]} holders
 * @param {{ pageIsLocation?: boolean }} [opts]
 * @returns {Holder | null}
 */
export function holderVerdict(row, pageTitle, holders, { pageIsLocation = false } = {}) {
  for (const h of holders ?? []) {
    const st = h.street ? streetCompare(row.street, h.street) : null;
    if ((st === "same" || st === "near") && holderInTown(h, row, st)) continue;
    const named = namesEachOther(row.company, h.company, row.city, row.state) || (pageIsLocation && relatedNames(pageTitle, h.company, row.city, row.state));
    const placed = h.kind === "lead" ? !text(h.state) || sameState(h.state, row.state) : sameCity(h.city, row.city) && sameState(h.state, row.state);
    if (!(named && placed)) return h;
  }
  return null;
}

/** The why of a holder that makes the address not this location's. */
export function holderWords(email, h) {
  const where = placeText(h.city, h.state) || "no place given";
  return `${email} is already the general email of '${text(h.company) || "a company with no name"}' (${where}): another business's or another location's address`;
}
