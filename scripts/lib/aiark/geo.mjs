// State and country names for the AI Ark tab: AI Ark's location filters take
// names, client_targeting stores codes ({"city": "Armonk", "state": "NY",
// "country": "US"}). A place goes out as "Armonk, New York", with no country;
// AI Ark documents no format for a city with its state. Read from geo_admin1,
// supported_countries and location_aliases, the same reference the location
// resolver uses. A city goes out under every name it goes by, and those of the
// places it covers (citySpellings: "New York City, New York" also as "New
// York, New York" and as its five boroughs; migration 169).

import { cityAlias, entryNames, MANHATTAN_ID, MANHATTAN_KEY, placeParts, zipPlace } from "../city-aliases.mjs";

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
 * string the entry goes out as: `[value]`, or for a city every name it goes by
 * and those of the places it covers (citySpellings), the reference's first;
 * `parts` the strings of `values` that are its parts' names alone (none for a
 * place with no parts).
 *
 * @returns {{ value: string, values: string[], parts: string[] } | { why: string }}
 */
export function placeString(entry, geo) {
  const country = clean(entry?.country).toUpperCase();
  const state = clean(entry?.state).toUpperCase();
  const city = clean(entry?.city);
  if (!country) return { why: "no country" };
  const countryName = geo.countryName.get(country);
  if (!countryName) return { why: `country ${country} is not a supported country` };
  if (!state) return city ? { why: "a city without a state" } : { value: countryName, values: [countryName], parts: [] };
  const stateName = geo.stateName.get(`${country}|${state}`);
  if (!stateName) return { why: `unknown state ${state} in ${country}` };
  if (!city) return { value: stateName, values: [stateName], parts: [] };
  const n = cityNames(country, state, city);
  const at = (c) => `${c}, ${stateName}`;
  return { value: at(city), values: [...n.own, ...n.parts].map(at), parts: n.parts.map(at) };
}

/**
 * The names a city in its state (codes, upper case) goes by (city-aliases.mjs
 * entryNames): `own`, its place's (the reference's name first: "New York City"
 * and "New York" in NY, written either way; "Manhattan" and "New York", the
 * lead rule's text; "The Bronx" and "Bronx"; any other city as written), and
 * `parts`, those of the places it covers that are not among them (New York
 * City's boroughs, 169: "Manhattan", "Brooklyn", "Queens", "The Bronx",
 * "Bronx", "Staten Island").
 *
 * @param {string} country  code, upper case
 * @param {string} state  code, upper case
 * @param {string} city
 * @returns {{ own: string[], parts: string[] }}
 */
export function cityNames(country, state, city) {
  return entryNames(country, state, cityKeyIn(country, state, city), city);
}

/**
 * The names a city in its state (codes, upper case) goes out under in an AI
 * Ark or Clay search: every name it goes by, then those of the places it
 * covers (cityNames). New York City: "New York City", "New York", "Manhattan",
 * "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island" (the owner's
 * calls, 2026-12-19: both names of the city, and its boroughs); Manhattan:
 * "Manhattan", "New York" (a "New York" person or office with no ZIP is
 * Manhattan's: leadKeyIn); The Bronx: "The Bronx", "Bronx"; any other city as
 * written. AI Ark and Clay often write New York City "New York, New York",
 * which a search for "New York City" alone can miss. Only for a city: a state
 * or a country goes out as before. A search leaves out of these every name a
 * place the client excludes goes out under (placesFor in filters.mjs,
 * placeUnits in scripts/lib/clay/query.mjs).
 *
 * @param {string} country  code, upper case
 * @param {string} state  code, upper case
 * @param {string} city
 * @returns {string[]}
 */
export function citySpellings(country, state, city) {
  const n = cityNames(country, state, city);
  return [...n.own, ...n.parts];
}

/**
 * What a plan says of the places it sends under more than one name, or null
 * when none goes out so: each such place's names as sent, its own first, then
 * the places it covers, and that each entry is still one place.
 *
 * @param {Array<{ names: string[], parts?: string[] }>} spelled  each place's names as sent (a place with one is
 *   left out), and which of them are the names of places it covers (its parts)
 * @param {string} to  who is sent them: "AI Ark" or "Clay"
 */
export function namesNote(spelled, to) {
  const places = [...new Map(spelled.filter((p) => p.names.length > 1).map((p) => [p.names.join("|"), p])).values()];
  if (!places.length) return null;
  const q = (s) => `"${s}"`;
  const list = (xs) => (xs.length === 1 ? q(xs[0]) : `${xs.slice(0, -1).map(q).join(", ")} and ${q(xs[xs.length - 1])}`);
  const said = places.map((p) => {
    const parts = new Set(p.parts ?? []);
    const other = p.names.slice(1).filter((n) => !parts.has(n));
    const covered = p.names.slice(1).filter((n) => parts.has(n));
    const bits = [];
    if (other.length) bits.push(`as ${list(other)}, the way ${to} often writes it`);
    if (covered.length) bits.push(`${other.length ? "and " : ""}with the places it covers: ${list(covered)}`);
    return `${q(p.names[0])} also goes out ${bits.join(", ")}.`;
  });
  return `${said.join(" ")} Each is one place of the client's, searched or left out under all of its names.`;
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
 * the send gate match an entry (migration 162): cityKey, or the key of the
 * place the state's alias names ("New York" in NY is "newyorkcity", "Bronx" in
 * NY "thebronx"; scripts/lib/city-aliases.mjs). Two names match in a state when
 * their keys there are equal. An entry's key: an entry "New York" in NY is the
 * whole city. A lead's, a person's or an office's: leadKeyIn.
 */
export function cityKeyIn(country, state, s) {
  const key = cityKey(s);
  return cityAlias(country, state, key)?.key ?? key;
}

/**
 * A lead's, a person's or an office's city key in its state (codes, upper
 * case), with the lead rule and no ZIP (zipPlace): "New York" in NY is
 * "manhattan" (a "New York" lead with no ZIP is Manhattan's, the owner's
 * answer of 2026-12-19); anything else as cityKeyIn reads it ("New York City"
 * stays "newyorkcity"). For what the pipeline judges with no ZIP: promotion
 * writes a person's city and state only, so judgePlace and AI Ark's office
 * keys read none, even when AI Ark gives an office's.
 */
export function leadKeyIn(country, state, s) {
  const key = cityKey(s);
  return zipPlace(country, state, key, null) === MANHATTAN_ID ? MANHATTAN_KEY : (cityAlias(country, state, key)?.key ?? key);
}

/**
 * Every city key an entry matches in its state (codes, upper case): its own
 * (cityKeyIn), then those of the places it covers (migration 169: New York
 * City's "manhattan", "brooklyn", "queens", "thebronx", "statenisland"). A
 * lead's key (leadKeyIn) is inside the entry when it is one of them.
 *
 * @returns {string[]}
 */
export function entryKeysIn(country, state, s) {
  const key = cityKeyIn(country, state, s);
  return [key, ...placeParts(country, state, key).map((p) => p.key)];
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
