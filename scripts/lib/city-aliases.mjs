// Place names the geo reference does not hold the way leads and clients write
// them, read the same way by every path that turns a city in a state into a
// GeoNames place (migration 162, 2026-12-16):
//
//   aliases   "New York" in NY is New York City (5128581), "Bronx" in NY is
//             The Bronx (5110266). GeoNames calls them "New York City" and
//             "The Bronx"; its own "New York" and "Bronx" are small places in
//             other states, which keep their names: an alias holds in its own
//             state only. In that state it comes before the reference's key
//             (162 checks that no city there has the alias's key).
//   ZIP rule  a lead whose city is "New York" in NY and whose ZIP is one of
//             Manhattan's is in Manhattan (5125771), not just New York City.
//             Leads only: a client's place has no ZIP, so the send gate never
//             needs it, and the pipeline's leads come with no ZIP.
//
// The aliases are in the database too (geo_city_aliases, seeded by 162): the
// send gate and every SQL lookup read them through fn_city_ids. This list is
// the same rows for the JavaScript that matches places without a read (the
// location job, judgePlace, AI Ark's office keys); test-client-location
// checks that the two are equal. Keys are city keys: accents folded, a-z only
// (cityKey in scripts/lib/aiark/geo.mjs, ck in scripts/lib/lead-places.mjs).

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
 * Does the ZIP rule read this place's ZIP? Only a city keyed "newyork" in
 * US NY (New York City's alias); "New York City" written out stays New York
 * City whatever its ZIP.
 *
 * @param {string | null | undefined} country
 * @param {string | null | undefined} state
 * @param {string} key  a city key (cityKey)
 */
export function zipDecides(country, state, key) {
  return country === "US" && state === "NY" && key === "newyork";
}

/**
 * The ZIP rule: Manhattan's id when zipDecides and the postal code's first
 * five characters, spaces around it removed (SQL's left(btrim(postal_code), 5)),
 * are a Manhattan ZIP ("10013", "10013-1234"); else null.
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
  return ZIPS.has(zip) ? MANHATTAN_ID : null;
}

/**
 * The city texts a lead on a place an alias or the ZIP rule reaches may hold,
 * whatever an entry for that place is spelled. Through an alias or the ZIP rule
 * the location job keeps a lead's city as written, so a "New York" lead is on
 * New York City, or on Manhattan by its ZIP, and a "Bronx" lead on The Bronx;
 * a lead whose name matched holds the reference's name ("New York City", "The
 * Bronx"). A match on the city text that must agree with the place (the Leads
 * page's City chip next to the client's pairs, src/lib/hooks/use-filters.ts)
 * needs them all. Empty for any other place. The common spelling only: the
 * text is kept in any case ("New york"), which a case-blind match covers, but
 * a rarer form ("New-York") is not listed.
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
