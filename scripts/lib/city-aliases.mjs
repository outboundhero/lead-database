// Place names the geo reference does not hold the way leads and clients write
// them, read the same way by every path that turns a city in a state into a
// GeoNames place (migration 162, 2026-12-16), and the places an entry covers
// (migration 169, 2026-12-19):
//
//   aliases   "New York" in NY is New York City (5128581), "Bronx" in NY is
//             The Bronx (5110266). GeoNames calls them "New York City" and
//             "The Bronx"; its own "New York" and "Bronx" are small places in
//             other states, which keep their names: an alias holds in its own
//             state only. In that state it comes before the reference's key
//             (162 checks that no city there has the alias's key).
//   lead rule a lead whose city is "New York" in NY is in Manhattan (5125771)
//             when its ZIP is blank (NULL or spaces only) or one of
//             Manhattan's, and in New York City only with another ZIP (the
//             owner's answer, 2026-12-19: count a "New York" lead with no ZIP
//             for Manhattan; before, a blank ZIP left it on New York City).
//             "New York City" written out stays New York City whatever its
//             ZIP. Leads only: a client's place has no ZIP, so an entry "New
//             York" in NY still means the whole city (the alias). A person or
//             an office the pipeline judges has no ZIP: leadKeyIn
//             (scripts/lib/aiark/geo.mjs) reads it as Manhattan.
//   parts     an entry for New York City also covers its five boroughs
//             (Manhattan, Brooklyn, Queens, The Bronx, Staten Island; the
//             owner's answer, 2026-12-19), one level deep, in its own state
//             only: CITY_PARTS. Neighbourhood places inside the boroughs are no
//             parts. An excluded borough is an exclude entry, and exclusions
//             win as before.
//
// The aliases and the parts are in the database too (geo_city_aliases, seeded
// by 162; geo_city_parts, by 169): the send gate and every SQL lookup read
// them through fn_city_ids and fn_entry_city_ids. These lists are the same rows
// for the JavaScript that matches places without a read (the location job,
// judgePlace, AI Ark's office and entry keys, the names AI Ark and Clay are
// sent, the City chip, the places feed); test-client-location checks that the
// two are equal. Keys are city keys: accents folded, a-z only (cityKey in
// scripts/lib/aiark/geo.mjs, ck in scripts/lib/lead-places.mjs).

/**
 * Each alias: the key as written in its country and state, the place it names,
 * that place's own key and its name in the reference, and the alias as leads
 * write it (a lead the alias places keeps that text, any case: keptSpellings).
 */
export const CITY_ALIASES = Object.freeze([
  Object.freeze({ country: "US", state: "NY", alias: "newyork", id: 5128581, key: "newyorkcity", name: "New York City", spelling: "New York" }),
  Object.freeze({ country: "US", state: "NY", alias: "bronx", id: 5110266, key: "thebronx", name: "The Bronx", spelling: "Bronx" }),
]);

const BY_PLACE = new Map(CITY_ALIASES.map((a) => [`${a.country}|${a.state}|${a.alias}`, a]));

/**
 * The alias a city key has in its country and state (codes, upper case), or null.
 *
 * @param {string | null | undefined} country
 * @param {string | null | undefined} state
 * @param {string} key  a city key (cityKey)
 */
export function cityAlias(country, state, key) {
  return BY_PLACE.get(`${country}|${state}|${key}`) ?? null;
}

/** Manhattan's geoname id, and its own key in NY (the reference's name, "Manhattan"). */
export const MANHATTAN_ID = 5125771;
export const MANHATTAN_KEY = "manhattan";

/**
 * Manhattan's ZIP codes: every NY postal code whose county is New York in the
 * GeoNames postal codes (download.geonames.org/export/zip/US.zip, CC BY 4.0,
 * read 2026-12-16). 146 codes, all in 100xx-102xx: street ZIPs, PO boxes and
 * the single-building and firm ZIPs (10105, 10279 ...) leads carry. No other
 * New York county code exists.
 */
export const MANHATTAN_ZIPS = Object.freeze([
  "10001", "10002", "10003", "10004", "10005", "10006", "10007", "10008", "10009", "10010", "10011", "10012",
  "10013", "10014", "10016", "10017", "10018", "10019", "10020", "10021", "10022", "10023", "10024", "10025",
  "10026", "10027", "10028", "10029", "10030", "10031", "10032", "10033", "10034", "10035", "10036", "10037",
  "10038", "10039", "10040", "10041", "10043", "10044", "10045", "10055", "10060", "10065", "10069", "10075",
  "10080", "10081", "10087", "10090", "10101", "10102", "10103", "10104", "10105", "10106", "10107", "10108",
  "10109", "10110", "10111", "10112", "10113", "10114", "10115", "10116", "10117", "10118", "10119", "10120",
  "10121", "10122", "10123", "10124", "10125", "10126", "10128", "10129", "10130", "10131", "10132", "10133",
  "10138", "10150", "10151", "10152", "10153", "10154", "10155", "10156", "10157", "10158", "10159", "10160",
  "10161", "10162", "10163", "10164", "10165", "10166", "10167", "10168", "10169", "10170", "10171", "10172",
  "10173", "10174", "10175", "10176", "10177", "10178", "10179", "10185", "10199", "10203", "10211", "10212",
  "10213", "10242", "10249", "10256", "10258", "10259", "10260", "10261", "10265", "10268", "10269", "10270",
  "10271", "10272", "10273", "10274", "10275", "10276", "10277", "10278", "10279", "10280", "10281", "10282",
  "10285", "10286",
]);

const ZIPS = new Set(MANHATTAN_ZIPS);

/**
 * Does the lead rule read this place's ZIP (zipPlace)? Only a city keyed
 * "newyork" in US NY (New York City's alias); "New York City" written out
 * stays New York City whatever its ZIP.
 *
 * @param {string | null | undefined} country
 * @param {string | null | undefined} state
 * @param {string} key  a city key (cityKey)
 */
export function zipDecides(country, state, key) {
  return country === "US" && state === "NY" && key === "newyork";
}

/**
 * The lead rule: Manhattan's id when zipDecides and the postal code's first
 * five characters, spaces around it removed (SQL's left(btrim(postal_code), 5)),
 * are blank (no ZIP: NULL, "" or spaces only) or a Manhattan ZIP ("10013",
 * "10013-1234"); else null, and the alias puts the lead on New York City (a
 * ZIP outside Manhattan, "11201"). Before 2026-12-19 a blank ZIP gave null.
 *
 * @param {string | null | undefined} country
 * @param {string | null | undefined} state
 * @param {string} key
 * @param {unknown} postal  leads.postal_code
 * @returns {number | null}
 */
export function zipPlace(country, state, key, postal) {
  if (!zipDecides(country, state, key)) return null;
  const zip = String(postal ?? "").replace(/^ +| +$/g, "").slice(0, 5);
  return zip === "" || ZIPS.has(zip) ? MANHATTAN_ID : null;
}

/**
 * The lead rule as SQL, for a statement that places every lead of one "New
 * York", NY text at once (the Unresolved queue's save, the AI resolver): an
 * expression giving Manhattan's id for a lead whose ZIP (the column `postal`)
 * is blank or one of `zipsParam` (a text[] parameter holding MANHATTAN_ZIPS),
 * else New York City's. Only for leads zipDecides takes; it reads the ZIP as
 * zipPlace does (left(btrim(postal), 5), NULL as blank).
 *
 * @param {string} postal  the ZIP column, e.g. "postal_code"
 * @param {string} zipsParam  the parameter, e.g. "$9"
 */
export function leadPlaceSql(postal, zipsParam) {
  if (!/^[a-z_][a-z0-9_.]*$/i.test(postal) || !/^\$\d+$/.test(zipsParam)) throw new Error("leadPlaceSql: a column and a $n parameter");
  return ruleSql(`left(btrim(${postal}), 5)`, `${zipsParam}::text[]`);
}

/** New York City's id: the place of the alias the lead rule reads. */
const RULE_CITY_ID = CITY_ALIASES.find((a) => zipDecides(a.country, a.state, a.alias))?.id;
if (!Number.isInteger(RULE_CITY_ID)) throw new Error("city-aliases: the lead rule reads no alias");

/** The lead rule's CASE over `zip` (SQL for a ZIP's first five characters, spaces around it removed) and `zips` (a text[]). */
const ruleSql = (zip, zips) => `CASE WHEN coalesce(${zip}, '') = '' OR ${zip} = ANY(${zips}) THEN ${MANHATTAN_ID} ELSE ${RULE_CITY_ID} END`;

/** MANHATTAN_ZIPS as a SQL literal (five digits each, checked). */
const ZIPS_SQL = (() => {
  if (!MANHATTAN_ZIPS.every((z) => /^\d{5}$/.test(z))) throw new Error("city-aliases: a Manhattan ZIP that is not five digits");
  return `'{${MANHATTAN_ZIPS.join(",")}}'::text[]`;
})();

/**
 * The lead rule for a write that changes a stored lead's ZIP outside the
 * location job, which places only leads with no state code (an upload's merge
 * or replace, the leads API's upsert, the Bison import): the location_id to
 * set in that same statement. A lead on Manhattan or New York City (its codes
 * US and NY) whose city after the write keys "newyork" and whose ZIP the write
 * changes goes on the place zipPlace gives the new ZIP; any other lead keeps
 * its location_id. Only the place moves, as on a lead's ZIP edit (PATCH
 * /api/leads/edit): the codes, the texts, the status and location_source are
 * the write's. A lead the location job has not placed yet is left to it (it
 * reads the ZIP), and a write that changes a city or a state does not move a
 * lead here (no writer of these re-places a lead for that).
 *
 * @param {string} row  the stored row's alias, its columns as before the write: "l"; "leads" in INSERT ... ON CONFLICT DO UPDATE
 * @param {string} city  SQL for the city after the write, built in code, never from input ("l.city" when the write leaves it)
 * @param {string} postal  SQL for the ZIP after the write, built in code, never from input
 * @returns {string}
 */
export function zipChangeSql(row, city, postal) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(row) || !city || !postal) throw new Error("zipChangeSql: a table alias and two expressions");
  return `CASE WHEN ${row}.country_code = 'US' AND ${row}.state_code = 'NY' AND ${row}.location_id IN (${MANHATTAN_ID}, ${RULE_CITY_ID})
                 AND public.fn_city_key(${city}) = 'newyork' AND (${postal}) IS DISTINCT FROM ${row}.postal_code
            THEN ${ruleSql(`left(btrim(${postal}), 5)`, ZIPS_SQL)} ELSE ${row}.location_id END`;
}

/**
 * The city texts a lead on a place an alias or the lead rule reaches may hold,
 * whatever an entry for that place is spelled. Through an alias or the lead
 * rule the location job keeps a lead's city as written, so a "New York" lead
 * is on Manhattan (no ZIP, or a Manhattan ZIP) or New York City (another ZIP),
 * and a "Bronx" lead on The Bronx; a lead whose name matched holds the
 * reference's name ("New York City", "The Bronx"). A match on the city text
 * that must agree with the place (the Leads page's City chip next to the
 * client's pairs, src/lib/hooks/use-filters.ts) needs them all. Empty for any
 * other place. The common spelling only: the text is kept in any case ("New
 * york"), which a case-blind match covers, but a rarer form ("New-York") is
 * not listed.
 *
 * @param {string | null | undefined} country  code, upper case
 * @param {string | null | undefined} state  code, upper case
 * @param {string} key  the place's own key in its state (cityKeyIn: "New York City" and "New York" in NY are both "newyorkcity")
 * @returns {string[]}
 */
export function keptSpellings(country, state, key) {
  const out = CITY_ALIASES.filter((a) => a.country === country && a.state === state && a.key === key).flatMap((a) => [a.name, a.spelling]);
  const zipAlias = CITY_ALIASES.find((a) => zipDecides(a.country, a.state, a.alias));
  if (zipAlias && country === zipAlias.country && state === zipAlias.state && key === MANHATTAN_KEY) out.push(zipAlias.spelling);
  return [...new Set(out)];
}

// ── Parts (migration 169) ───────────────────────────────────────────────────

/**
 * The places a place covers, one level deep, in its own country and state:
 * the rows of geo_city_parts (169), each with the place it belongs to (its id,
 * its own key in its state and its name in the reference) and the part's id,
 * key and name. An entry for New York City, written "New York City" or "New
 * York" (the alias), also covers its five boroughs. Each part is the place the
 * location job gives a lead written with its name (169 checks it: Brooklyn's
 * is 5110302, the most populous of the three "Brooklyn" places in NY).
 */
export const CITY_PARTS = Object.freeze([
  Object.freeze({ country: "US", state: "NY", place: 5128581, placeKey: "newyorkcity", placeName: "New York City", id: 5125771, key: "manhattan", name: "Manhattan" }),
  Object.freeze({ country: "US", state: "NY", place: 5128581, placeKey: "newyorkcity", placeName: "New York City", id: 5110302, key: "brooklyn", name: "Brooklyn" }),
  Object.freeze({ country: "US", state: "NY", place: 5128581, placeKey: "newyorkcity", placeName: "New York City", id: 5133273, key: "queens", name: "Queens" }),
  Object.freeze({ country: "US", state: "NY", place: 5128581, placeKey: "newyorkcity", placeName: "New York City", id: 5110266, key: "thebronx", name: "The Bronx" }),
  Object.freeze({ country: "US", state: "NY", place: 5128581, placeKey: "newyorkcity", placeName: "New York City", id: 5139568, key: "statenisland", name: "Staten Island" }),
]);

/**
 * The parts of the place keyed `key` in a country and state (codes, upper
 * case), in CITY_PARTS' order; none for a place with no parts.
 *
 * @param {string | null | undefined} country
 * @param {string | null | undefined} state
 * @param {string} key  the place's own key in its state (cityKeyIn)
 */
export function placeParts(country, state, key) {
  return CITY_PARTS.filter((p) => p.country === country && p.state === state && p.placeKey === key);
}

const clean = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

/** Names once each, case aside, the first spelling kept; blanks dropped. */
function uniqueNames(names) {
  const seen = new Set();
  const out = [];
  for (const n of names.map(clean)) {
    if (!n || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase());
    out.push(n);
  }
  return out;
}

/**
 * The names one place goes by: its name in the reference when these lists know
 * it (an alias's place, a place with parts, a part), else as `written`, then
 * the texts keptSpellings gives it. New York City: "New York City", "New
 * York"; Manhattan: "Manhattan", "New York" (the lead rule's text); The Bronx:
 * "The Bronx", "Bronx"; any other city: as written. The place alone, not its
 * parts.
 *
 * @param {string | null | undefined} country  code, upper case
 * @param {string | null | undefined} state  code, upper case
 * @param {string} key  the place's own key in its state (cityKeyIn)
 * @param {string | null | undefined} written  the name as an entry writes it
 * @returns {string[]}
 */
export function placeNames(country, state, key, written) {
  const at = (p) => p.country === country && p.state === state;
  const known = CITY_ALIASES.find((a) => at(a) && a.key === key)?.name
    ?? CITY_PARTS.find((p) => at(p) && p.placeKey === key)?.placeName
    ?? CITY_PARTS.find((p) => at(p) && p.key === key)?.name
    ?? null;
  return uniqueNames([known ?? clean(written), ...keptSpellings(country, state, key)]);
}

/**
 * Every name an entry goes by, the places it covers too: placeNames of its
 * place (`own`), then those of each of its parts not already among them
 * (`parts`), once each, case aside. New York City: own "New York City", "New
 * York"; parts "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx",
 * "Staten Island". `leaveOut`: keys of parts not to cover (the client's
 * excluded boroughs). The names AI Ark and Clay are sent (citySpellings in
 * scripts/lib/aiark/geo.mjs) and the texts a lead on the entry's places may
 * hold (the City chip).
 *
 * @param {string | null | undefined} country  code, upper case
 * @param {string | null | undefined} state  code, upper case
 * @param {string} key  the entry's own key in its state (cityKeyIn)
 * @param {string | null | undefined} written  the city as the entry writes it
 * @param {{ leaveOut?: Iterable<string> }} [opts]
 * @returns {{ own: string[], parts: string[] }}
 */
export function entryNames(country, state, key, written, { leaveOut = [] } = {}) {
  const skip = new Set(leaveOut);
  const own = placeNames(country, state, key, written);
  const seen = new Set(own.map((n) => n.toLowerCase()));
  const parts = [];
  for (const p of placeParts(country, state, key)) {
    if (skip.has(p.key)) continue;
    for (const n of placeNames(country, state, p.key, p.name)) {
      if (seen.has(n.toLowerCase())) continue;
      seen.add(n.toLowerCase());
      parts.push(n);
    }
  }
  return { own, parts };
}
