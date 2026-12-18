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

/** The per-client switch every Facebook column carries (settings.mjs FLAGS, flagOn). */
export const FACEBOOK_FLAG = "facebook_emails";
/** The worker's capability once it runs the Facebook steps (its heartbeat lists it; the recompile's --apply waits for it). */
export const FACEBOOK_CAPABILITY = "facebook_emails";
/** Where an address the Facebook steps found was found (the General row's found_in, the company's found_by). */
export const FACEBOOK_FOUND_IN = "facebook";

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

// ── Links ───────────────────────────────────────────────────────────────────

/** First path parts that never name a page: shares, dialogs, posts' own viewers, search, login, groups and the like. */
const NOT_A_PAGE = new Set([
  "share", "sharer", "sharer.php", "share.php", "dialog", "plugins", "tr", "hashtag", "watch", "events", "photo.php", "photo",
  "story.php", "permalink.php", "login", "login.php", "home.php", "search", "marketplace", "business", "help", "privacy",
  "policies", "policy.php", "legal", "fb-answers", "notes", "media", "reel", "stories", "places", "pages_reaction_units",
  "ads", "l.php", "gaming", "about", "docs", "settings", "messages",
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

// ── The rule over a search's results ────────────────────────────────────────

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "Springfield, IL", as a why names the row's place. */
export const placeText = (city, state) => [text(city), stateCode(state) ?? text(state)].filter(Boolean).join(", ");

/**
 * The free rule over a google.search answer: the first result, in the search's order, that is a Facebook page link
 * whose title names the company (namesCompany: nameMatches, and the company's trade word in the title or the link's
 * name when its name has one) and whose title or snippet names the row's city followed by its state (cityIn). A page
 * already seen in an earlier result is not looked at again. The test's M3rule (2026-12-16: 20 right pages and 5 wrong
 * on 43 clean known rows), but for that and the review's tightening (2026-12-18, the file's header).
 *
 * @param {{ company: unknown, city: unknown, state: unknown, results: Array<{ position?: number, title?: string, link?: string, snippet?: string }> }} p
 * @returns {{ url: string, link: string, page_key: string, position: number, title: string, why: string } | { url: null, why: string }}
 */
export function rulePick({ company, city, state, results }) {
  const list = Array.isArray(results) ? results : [];
  const place = placeText(city, state);
  const seen = new Set();
  const n = { pages: 0, notPage: 0, noName: 0, noPlace: 0 };
  for (const [i, r] of list.entries()) {
    const link = text(r?.link);
    if (!onFacebook(link)) continue;
    const f = normFb(link);
    if ("skip" in f) {
      n.notPage++;
      continue;
    }
    const key = /** @type {string} */ (pageKey(f));
    if (seen.has(key)) continue;
    seen.add(key);
    n.pages++;
    const title = text(r?.title);
    if (!namesCompany(company, title, pageName(f))) {
      n.noName++;
      continue;
    }
    if (!cityIn(city, `${title} ${text(r?.snippet)}`, state)) {
      n.noPlace++;
      continue;
    }
    const position = Number.isInteger(r?.position) && /** @type {number} */ (r.position) > 0 ? /** @type {number} */ (r.position) : i + 1;
    return {
      url: f.canonical, link, page_key: key, position, title,
      why: `Search result ${position} of ${list.length}: its title names the company and '${place}'`,
    };
  }
  if (!list.length) return { url: null, why: "The search found nothing" };
  if (!n.pages && !n.notPage) return { url: null, why: `No Facebook page in the ${plural(list.length, "search result")}` };
  const parts = [
    n.noName ? `${n.noName} ${n.noName === 1 ? "does" : "do"} not name the company` : "",
    n.noPlace ? `${n.noPlace} ${n.noPlace === 1 ? "names" : "name"} the company but not '${place}'` : "",
    n.notPage ? `${n.notPage} ${n.notPage === 1 ? "is" : "are"} not a page` : "",
  ].filter(Boolean);
  return { url: null, why: `${plural(n.pages + n.notPage, "Facebook link")} in the results: ${parts.join(", ")}` };
}

// ── The location check of a page's contact details ──────────────────────────

/** The sources whose page the row itself links: its website on record (a Maps listing's), or the page its website redirects to. */
export const OWN_SOURCES = Object.freeze(["listing", "redirect"]);

/**
 * The location check of one page (3.6, steps 1 to 4): no page, no email, not this business, or another place's
 * page; else the address it shows. Step 5 (the address already another city's company's) reads the database and is
 * the action's (facebook-actions.mjs). Phones match on their last 10 digits and pass steps 3 and 4. A page the row
 * itself links (OWN_SOURCES) need only share a word of the name and be in the row's state; a search's or a site's
 * page must name the company (namesCompany, its link's name too) and its address or name must name the row's city
 * followed by its state (cityIn).
 *
 * @param {{ company: unknown, city: unknown, state: unknown, phone?: unknown,
 *           page: { url?: string | null, source?: string, why?: string } | null | undefined,
 *           contact: { found?: boolean, refused?: boolean, title?: string, email?: string, phone?: string, address?: string } | null | undefined }} p
 * @returns {{ verdict: "no_page" | "no_email" | "rejected", why: string } | { verdict: "email", email: string, why: string }}
 */
export function checkPage({ company, city, state, phone, page, contact }) {
  if (!page?.url) return { verdict: "no_page", why: text(page?.why) || "No Facebook page was chosen" };
  if (!contact || contact.found !== true) {
    return { verdict: "no_email", why: contact?.refused ? "AnyAPI refused the link: not a business page (no charge)" : "Facebook has no such page (no charge)" };
  }
  const email = emailOf(contact.email);
  if (!email) return { verdict: "no_email", why: "No email on the page" };
  const title = text(contact.title);
  const address = text(contact.address);
  const phoneOk = samePhone(phone, contact.phone);
  const own = OWN_SOURCES.includes(text(page.source));
  const named = own ? sharesName(company, title) : namesCompany(company, title, pageName(normFb(page.url)));
  if (!named && !phoneOk) {
    return { verdict: "rejected", why: `The page's name ('${title || "none"}') does not name the company ('${text(company)}')` };
  }
  if (!phoneOk && address) {
    const place = placeText(city, state);
    if (own) {
      const st = addressState(address);
      if (st && st !== stateCode(state)) return { verdict: "rejected", why: `The page's address is in ${st}, not ${place}` };
    } else if (!cityIn(city, `${address} ${title}`, state)) {
      const there = addressPlace(address);
      return {
        verdict: "rejected",
        why: there ? `The page's address is in ${there}, not ${place}: another location's page` : `The page's address ('${address.slice(0, 120)}') is not in ${place}: another location's page`,
      };
    }
  }
  return { verdict: "email", email, why: "" };
}
