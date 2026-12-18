// State and country names for the AI Ark tab: AI Ark's location filters take
// names, client_targeting stores codes ({"city": "Armonk", "state": "NY",
// "country": "US"}). A place goes out as "Armonk, New York", with no country;
// AI Ark documents no format for a city with its state. Read from geo_admin1,
// supported_countries and location_aliases, the same reference the location
// resolver uses. A city an alias names goes out under both its names
// (citySpellings: "New York City, New York" and "New York, New York").

import { CITY_ALIASES, cityAlias } from "../city-aliases.mjs";

const clean = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const fold = (v) => clean(v).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// A state name or code more than one country has ("WA") belongs to the first of
// these, as in the location resolver.
const COUNTRY_ORDER = ["US", "CA", "AU", "NZ", "GB", "IE"];

// State spellings the CSV import turns into a code and geo_admin1 doesn't hold.
// Copied from src/lib/uploads/geography.ts, which plain node can't import.
const IMPORT_STATES = [
  ["US", "washington, d.c.", "DC"],
  ["CA", "newfoundland", "NL"],
  ["CA", "pei", "PE"],
];

/** @param db anything with query(sql) -> { rows } */
export async function loadGeo(db) {
  const [{ rows: states }, { rows: countries }, { rows: aliases }] = await Promise.all([
    db.query(`SELECT country_code, state_code, name FROM geo_admin1`),
    db.query(`SELECT code, name FROM supported_countries`),
    db.query(`SELECT alias_key, country_code FROM location_aliases WHERE level = 'country'`),
  ]);
  const stateName = new Map();
  const stateCode = new Map(); // country|folded name or code -> code
  for (const s of states) {
    stateName.set(`${s.country_code}|${s.state_code}`.toUpperCase(), s.name);
    stateCode.set(`${s.country_code}|${fold(s.name)}`, s.state_code);
    stateCode.set(`${s.country_code}|${fold(s.state_code)}`, s.state_code);
  }
  for (const [country, spelling, code] of IMPORT_STATES) stateCode.set(`${country}|${spelling}`, code);
  const countryName = new Map();
  const countryCode = new Map(); // cityKey of a name, code or alias ("U.S.A.") -> code
  for (const c of countries) {
    countryName.set(String(c.code).toUpperCase(), c.name);
    countryCode.set(cityKey(c.name), c.code);
    countryCode.set(cityKey(c.code), c.code);
  }
  for (const a of aliases) countryCode.set(a.alias_key, a.country_code);
  return { stateName, stateCode, countryName, countryCode };
}

/**
 * One client_targeting location entry as an AI Ark location string, or why it
 * can't be one. `value` is the entry as written ("Armonk, New York", a state or
 * a country): what the plans show and count, one place. `values` is every
 * string the entry goes out as: `[value]`, or for a city an alias names both
 * of its names (citySpellings), the reference's first.
 *
 * @returns {{ value: string, values: string[] } | { why: string }}
 */
export function placeString(entry, geo) {
  const country = clean(entry?.country).toUpperCase();
  const state = clean(entry?.state).toUpperCase();
  const city = clean(entry?.city);
  if (!country) return { why: "no country" };
  const countryName = geo.countryName.get(country);
  if (!countryName) return { why: `country ${country} is not a supported country` };
  if (!state) return city ? { why: "a city without a state" } : { value: countryName, values: [countryName] };
  const stateName = geo.stateName.get(`${country}|${state}`);
  if (!stateName) return { why: `unknown state ${state} in ${country}` };
  if (!city) return { value: stateName, values: [stateName] };
  return { value: `${city}, ${stateName}`, values: citySpellings(country, state, city).map((c) => `${c}, ${stateName}`) };
}

/**
 * The names a city in its state (codes, upper case) goes out under in an AI
 * Ark or Clay search: the city as written, or for a place an alias of that
 * state names (city-aliases.mjs) both of its names, the reference's first,
 * whichever the entry is written with: "New York City" and "New York" in NY,
 * "The Bronx" and "Bronx". AI Ark and Clay often write New York City "New
 * York, New York", which a search for "New York City" alone can miss (the
 * owner's call, 2026-12-19: send both). Only for a city: a state or a country
 * goes out as before. Matching is unchanged: cityKeyIn reads both names as
 * the one place.
 *
 * @param {string} country  code, upper case
 * @param {string} state  code, upper case
 * @param {string} city
 * @returns {string[]}
 */
export function citySpellings(country, state, city) {
  const key = cityKeyIn(country, state, city);
  const a = CITY_ALIASES.find((x) => x.country === country && x.state === state && x.key === key);
  return a ? [a.name, a.spelling] : [clean(city)];
}

/**
 * What a plan says of the places it sends under two names (citySpellings), or
 * null when none goes out so: each place's names as sent, the reference's
 * first, and that it is still one place.
 *
 * @param {string[][]} spelled  the names each place goes out under (a place with one is left out)
 * @param {string} to  who is sent them: "AI Ark" or "Clay"
 */
export function bothNamesNote(spelled, to) {
  const pairs = [...new Map(spelled.filter((v) => v.length > 1).map((v) => [v.join("|"), v])).values()];
  if (!pairs.length) return null;
  const q = (s) => `"${s}"`;
  const said = pairs.map((v, i) => `${q(v[0])} ${i ? "as" : "also goes out as"} ${v.slice(1).map(q).join(" and ")}`).join(", and ");
  return `${said}, the way ${to} often writes ${pairs.length === 1 ? "it: one place" : "them: one place each"}, searched or left out under both names.`;
}

/**
 * Where a state name or code is, the way the location resolver decides it: the
 * first country in its order that has it. It never reads the person's country.
 * @returns {{country: string, state: string} | null}
 */
export function findState(geo, s) {
  const key = fold(s);
  for (const country of COUNTRY_ORDER) {
    const state = geo.stateCode.get(`${country}|${key}`);
    if (state) return { country, state };
  }
  return null;
}

/**
 * A city name reduced to letters, exactly as the resolver does it and
 * geo_locations.city_key holds it: accents folded, everything but a-z dropped.
 * "St. Paul" and "Saint Paul" stay different keys, as they are to the resolver.
 */
export function cityKey(s) {
  return fold(s).replace(/[^a-z]/g, "");
}

/**
 * A city's key in its state (codes, upper case) as the location resolver and
 * the send gate match it (migration 162): cityKey, or the key of the place the
 * state's alias names ("New York" in NY is "newyorkcity", "Bronx" in NY
 * "thebronx"; scripts/lib/city-aliases.mjs). Two names match in a state when
 * their keys there are equal.
 */
export function cityKeyIn(country, state, s) {
  const key = cityKey(s);
  return cityAlias(country, state, key)?.key ?? key;
}

/**
 * A name reduced to a-z with no accent folding, as SQL's
 * regexp_replace(lower(x), '[^a-z]', '', 'g') reduces it: the Unresolved
 * queue's key (UNRESOLVED_KEY_SQL in scripts/lib/topup/free-first.mjs). Not a
 * place's key: the send gate folds accents since 162 (cityKey, cityKeyIn).
 */
export function entryKey(s) {
  return clean(s).toLowerCase().replace(/[^a-z]/g, "");
}
