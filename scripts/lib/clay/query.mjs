// The Clay queries of a client's Clay search, written from its lists (Clay's
// query language, the reference kept with the plan; values from ./fields.mjs).
// Pure: the caller reads the parts (linkedinSettingsFor, the geo names, the
// held identifiers) and stores what comes out on the pull.
//
// Where the lists come from (the default decided 2026-12-14, CLAUDE.md
// "LinkedIn pulls on Clay's search"): the client's own Clay lists for the kind
// (client_linkedin_settings.clay_filters, read with clayFiltersOf), else the
// standard lists (cleaning-filters.mjs). Never the AI Ark tab's saved filters:
// those are AI Ark's. The places and the excluded keywords come from the one
// resolver every LinkedIn search reads (linkedin-settings.mjs): the client's
// own places narrowed to its sending rules (override O2), and the keyword
// union (the standard keywords, the built-in competitors list, the client's
// own).
//
// Find Companies from LinkedIn (Clay), one query (or one per group of places,
// below):
//   select from companies
//   where locations.any(is_headquarters = true and (<places>))      head office in the places
//     and not locations.any(is_headquarters = true and (<places>))  the client's places left out
//     and industry in (...)                                          industries to find
//     and description contains (...)                                 Clay's keywords to find
//     and (company_size in (...) or (estimated_employee_count ...))  sizes
//     and (industry is_null or industry not_in (...))               industries left out
//     and (company_type is_null or company_type not_in (...))       Government Agency, Self Employed
//     and (description is_null or not (description contains (...)))  excluded keywords
//     and clay.exclude_company_identifiers((...))                    domains the client holds
// A city goes in under every name it goes by and those of the places it covers
// (city in ("New York City", "New York", "Manhattan", "Brooklyn", ...);
// placeUnits, citySpellings in ../aiark/geo.mjs), as Clay often writes them,
// less every name a place the client excludes goes out under; the plan lists
// each place once and says so in a note.
// A company with an empty field is kept (is_null), as AI Ark kept them: Clay
// does not document how not and not_in treat empty fields. `contains` is a
// whole-word match, so a keyword holding a shorter one already sent adds
// nothing and is left out (condensePhrases).
//
// The longest query (clay_search.query_chars, 8,000 characters until the pilot
// shows longer is safe). What gives way, in this order (the plan's check,
// issue 1):
//   1. the held identifiers (clay_search.exclude_max, 200): only as many as
//      fit in the room the rest leaves; the others are skipped after each page
//      (they still count as results);
//   2. the excluded keywords: as many as fit, in the union's order (standard,
//      competitors list, the client's own); every keyword of the union is
//      checked after the pull anyway (client_exclusions reads the pull's
//      keywords through clay_run), so one cut costs results, never a send;
//   3. the filters themselves never give way: when they don't fit, the places
//      are split into groups (a query each, read one after another), and a
//      pull is blocked only when one place's filters alone are too long.
//
// Plain JavaScript: the worker, the routes and the tests share it.

import { createHash } from "node:crypto";
import { getDomain } from "tldts";
import { clayFiltersOf } from "../aiark/clay-lists.mjs";
import { CLEANING_DEFAULTS, condensePhrases } from "../aiark/filters.mjs";
import { cityNames, namesNote } from "../aiark/geo.mjs";
import { NOT_SEARCHED_FIX } from "../aiark/linkedin-settings.mjs";
import { ROLE_ORDER, titlesByRole } from "../aiark/linkedin-requests.mjs";
import { hostProblem } from "./companies.mjs";
import {
  CLAY_COMPANY_SIZES, CLAY_COMPANY_TYPES, clayIndustriesFor, clayIndustry, claySeniority, COMPANY_TYPES_LEFT_OUT, isClayCountry, isClayPersonCountry, sizeParts,
} from "./fields.mjs";

/** The longest a query may be until the setting says otherwise (enrich_settings.clay_search.query_chars). */
export const QUERY_CHARS = 8000;
/** Held identifiers left out in a query at most, by default (enrich_settings.clay_search.exclude_max). */
export const EXCLUDE_MAX = 200;
/** A place group's filters take at most this share of the longest query once places must be split, leaving room for keywords. */
const GROUP_SHARE = 0.6;
/** The most queries one pull holds (clay_runs.queries takes 100). */
export const QUERIES_MAX = 100;
/** The longest value sent (a keyword, a city, a domain). */
const VALUE_MAX = 300;

const fmt = (n) => Number(n).toLocaleString("en-US");
const clean = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const JOIN = "\n  and ";

/**
 * A value as Clay's query takes it, in double quotes, or null when it can't
 * go: empty, too long, or holding a double quote, a backslash or a control
 * character (Clay documents no escaping; no stored value holds one today).
 */
export function clayValue(v) {
  const s = clean(v);
  if (!s || s.length > VALUE_MAX || /["\\\u0000-\u001f\u007f]/.test(s)) return null;
  return `"${s}"`;
}
/** Values in Clay's list form: ("a", "b"). Each must be clayValue()'s already. */
const listOf = (quoted) => `(${quoted.join(", ")})`;
/** Lower-cased words, as a whole-word match reads a phrase. */
const wordsOf = (s) => clean(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
function holds(outer, inner) {
  for (let i = 0; i + inner.length <= outer.length; i++) if (inner.every((w, j) => outer[i + j] === w)) return true;
  return false;
}
const uniq = (arr) => [...new Set(arr)];

/**
 * The lists a Clay search of this client and kind uses (the default: its own
 * Clay lists for the kind; else the standard lists; never the AI Ark tab's
 * saved filters), with what they could not send and a version a Start sends
 * back.
 *
 * @param {{ row?: { clay_filters?: unknown } | null }} effective  linkedinSettingsFor()'s value
 * @returns {{ from: "clay" | "standard", value: Record<string, any>, notSent: Array<{ field: string, value: string, why: string }>,
 *             renamed: Array<{ field: string, from: string, to: string }>, peoplePerCompany: number | null, version: string }}
 */
export function clayListsOf(effective) {
  const clay = effective?.row ? clayFiltersOf(effective.row.clay_filters) : null;
  if (clay) {
    return { from: "clay", value: clay.value, notSent: clay.notSent, renamed: clay.renamed, peoplePerCompany: clay.peoplePerCompany, version: `clay:${clay.version}` };
  }
  return { from: "standard", value: CLEANING_DEFAULTS, notSent: [], renamed: [], peoplePerCompany: null, version: "standard" };
}

/**
 * The industries a list sends to Clay, and those it can't: each stored value
 * as Clay's names (clayIndustriesFor), the renamed ones under the client's own
 * Clay name too, and the client's Clay industries AI Ark could not take
 * (not_sent) when Clay lists them.
 *
 * @param {string[]} values  stored industries (AI Ark's spelling)
 * @param {{ notSent: Array<{ field: string, value: string }>, renamed: Array<{ field: string, from: string, to: string }> }} lists
 * @param {"industries_include" | "industries_exclude"} field
 */
function industriesOf(values, lists, field) {
  const sent = [];
  const notSent = [];
  for (const v of values ?? []) {
    const names = clayIndustriesFor(v);
    for (const r of lists.renamed.filter((x) => x.field === field && x.to === v)) {
      const c = clayIndustry(r.from);
      if (c && !names.includes(c)) names.push(c);
    }
    if (names.length) sent.push(...names);
    else notSent.push({ field, value: v, why: "not one of Clay's industries" });
  }
  for (const n of lists.notSent.filter((x) => x.field === field)) {
    const c = clayIndustry(n.value);
    if (c) sent.push(c);
    else notSent.push({ field, value: n.value, why: "not one of Clay's industries" });
  }
  return { sent: uniq(sent), notSent };
}

/** The size conjunct, with the company. prefix for a people query, or null for any size. */
function sizeConjunct(bands, unknownToo, prefix = "") {
  const { buckets, ranges } = sizeParts(bands);
  const parts = [];
  if (buckets.length) parts.push(`${prefix}company_size in ${listOf(buckets.map((b) => `"${b}"`))}`);
  for (const r of ranges) {
    parts.push(r.end === null ? `${prefix}estimated_employee_count >= ${r.start}` : `(${prefix}estimated_employee_count >= ${r.start} and ${prefix}estimated_employee_count <= ${r.end})`);
  }
  if (!parts.length) return null;
  if (unknownToo) parts.unshift(`${prefix}company_size is_null`);
  return parts.length === 1 ? parts[0] : `(${parts.join(" or ")})`;
}

// ── Places ──────────────────────────────────────────────────────────────────

/**
 * The places as units a query holds whole: a whole country, a whole state, or
 * one state's cities (which may be split into smaller lists). Names in Clay's
 * spelling (the country from the geo reference's names, checked against
 * Clay's list: an office's countries for companies, a person's own for people;
 * the state's full name); a place Clay can't be asked for goes to `notSent`
 * with why. A city goes out under every name it goes by and those of the
 * places it covers (cityNames in ../aiark/geo.mjs: "New York City", "New
 * York", "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten
 * Island"; "Manhattan", "New York"; "The Bronx", "Bronx"), less every name a
 * city of `leaveOut` (the places left out) in the same state goes out under:
 * its unit lists it once as its entry writes it (what the plan shows),
 * `spellings` gives every name it is sent under and `covers` which of them
 * are its parts' (only on a unit holding a city sent under other names than
 * its own). A city left with no name is not sent (`notSent`: inside a place
 * left out).
 *
 * @param {Array<{ country: string, state?: string, city?: string }>} entries
 * @param {{ countryName: Map<string, string>, stateName: Map<string, string> }} geo
 * @param {{ person?: boolean, leaveOut?: Array<{ country: string, state?: string, city?: string }> }} [opts]
 *   person: the countries a person's location_country takes; leaveOut: the places left out
 */
export function placeUnits(entries, geo, { person = false, leaveOut = [] } = {}) {
  /** @type {Array<{ country: string, state?: string, cities?: string[], spellings?: Record<string, string[]>, covers?: Record<string, string[]> }>} */
  const units = [];
  const notSent = [];
  const byKey = new Map();
  const known = person ? isClayPersonCountry : isClayCountry;
  // The names each left-out city goes out under, by its country and state (lower case).
  const outNames = new Map();
  for (const e of leaveOut ?? []) {
    const cc = clean(e?.country).toUpperCase();
    const sc = clean(e?.state).toUpperCase();
    const city = clean(e?.city);
    if (!cc || !sc || !city) continue;
    const n = cityNames(cc, sc, city);
    const set = outNames.get(`${cc}|${sc}`) ?? new Set();
    for (const name of [...n.own, ...n.parts]) set.add(name.toLowerCase());
    outNames.set(`${cc}|${sc}`, set);
  }
  for (const e of entries ?? []) {
    const cc = clean(e?.country).toUpperCase();
    const country = geo.countryName.get(cc) ?? null;
    if (!country || !known(country)) {
      notSent.push({ field: "places", value: JSON.stringify(e), why: country ? `${country} is not one of Clay's countries` : `${cc || "?"} is not a supported country` });
      continue;
    }
    const sc = clean(e?.state).toUpperCase();
    if (!sc) {
      if (!byKey.has(`c|${cc}`)) {
        const u = { country };
        byKey.set(`c|${cc}`, u);
        units.push(u);
      }
      continue;
    }
    const state = geo.stateName.get(`${cc}|${sc}`) ?? null;
    if (!state || !clayValue(state)) {
      notSent.push({ field: "places", value: JSON.stringify(e), why: `${sc} is not a state of ${country} the lead database knows` });
      continue;
    }
    const city = clean(e?.city);
    if (!city) {
      if (!byKey.has(`s|${cc}|${sc}`)) {
        const u = { country, state };
        byKey.set(`s|${cc}|${sc}`, u);
        units.push(u);
      }
      continue;
    }
    if (!clayValue(city)) {
      notSent.push({ field: "places", value: JSON.stringify(e), why: "a city name Clay's query can't hold" });
      continue;
    }
    const out = outNames.get(`${cc}|${sc}`);
    const n = cityNames(cc, sc, city);
    const keep = (name) => !out?.has(name.toLowerCase());
    const names = [...n.own, ...n.parts].filter(keep);
    if (!names.length) {
      notSent.push({ field: "places", value: JSON.stringify(e), why: "inside a place left out" });
      continue;
    }
    let u = byKey.get(`t|${cc}|${sc}`);
    if (!u) {
      u = { country, state, cities: [] };
      byKey.set(`t|${cc}|${sc}`, u);
      units.push(u);
    }
    if (!u.cities.includes(city)) u.cities.push(city);
    if (names.length > 1 || names[0] !== city) {
      u.spellings = { ...u.spellings, [city]: names };
      u.covers = { ...u.covers, [city]: n.parts.filter(keep) };
    }
  }
  // A whole country or state holds its own cities and states: those are not sent twice.
  const whole = (country, state = null) => units.some((u) => u.country === country && !u.cities && (state === null ? !u.state : !u.state || u.state === state));
  const kept = units.filter((u) => (u.cities ? !whole(u.country, u.state) : u.state ? !whole(u.country) : true));
  return { units: kept, notSent };
}

/** A city unit's cities as its query sends them: each under every name it goes out as (placeUnits' spellings), once. */
const citiesOut = (u) => uniq((u.cities ?? []).flatMap((c) => u.spellings?.[c] ?? [c]));

/** The plan's note on the cities these units send under more than one name (namesNote), or null. */
const twiceNote = (units) =>
  namesNote(units.flatMap((u) => Object.entries(u.spellings ?? {}).map(([c, names]) => ({ names, parts: u.covers?.[c] ?? [] }))), "Clay");

/** One country's units as a predicate on an office (country_name, state_or_province, city). */
function officePredicate(units) {
  const byCountry = new Map();
  for (const u of units) {
    const list = byCountry.get(u.country) ?? [];
    list.push(u);
    byCountry.set(u.country, list);
  }
  const ors = [];
  for (const [country, list] of byCountry) {
    const c = `country_name = ${clayValue(country)}`;
    if (list.some((u) => !u.state)) {
      ors.push(c);
      continue;
    }
    const states = list.map((u) =>
      u.cities ? `(state_or_province = ${clayValue(u.state)} and city in ${listOf(citiesOut(u).map(clayValue))})` : `state_or_province = ${clayValue(u.state)}`
    );
    ors.push(states.length === 1 ? `${c} and ${states[0]}` : `${c} and (${states.join(" or ")})`);
  }
  if (!ors.length) return null;
  return ors.length === 1 ? ors[0] : ors.map((x) => `(${x})`).join(" or ");
}

/** The head office in these places (companies), or out of them. */
const hqIn = (units) => {
  const p = officePredicate(units);
  return p ? `locations.any(is_headquarters = true and (${p}))` : null;
};

/** A unit's text in plain words, for the plan. */
export const unitText = (u) => (u.cities ? `${u.cities.join(", ")} (${u.state}, ${u.country})` : u.state ? `${u.state}, ${u.country}` : u.country);

// ── Filling a query ─────────────────────────────────────────────────────────

/** The query's text from its conjuncts. */
const textOf = (entity, conjuncts, tail = "") => `select from ${entity}${conjuncts.length ? `\nwhere ${conjuncts.join(JOIN)}` : ""}${tail}`;

/**
 * As many values as fit in a conjunct `open + list + close` added to a query
 * of `used` characters, under `limit`: the values in order, stopping at the
 * first that does not fit (so the order is kept).
 */
function fill(values, used, limit, open, close) {
  const fixed = JOIN.length + open.length + close.length + 2; // the join, the wrapping and the list's parentheses
  let n = used + fixed;
  const kept = [];
  for (const v of values) {
    const add = v.length + (kept.length ? 2 : 0);
    if (n + add > limit) break;
    kept.push(v);
    n += add;
  }
  return kept;
}

/**
 * The held identifiers conjunct added to a query's text (companies: domains),
 * as many as fit under `limit`, at most `max`. Answers the text and how many
 * went in.
 *
 * @param {string} text  the query without identifiers
 * @param {string[]} ids  newest first
 * @param {{ limit: number, max: number, fn?: string }} opts
 */
export function withHeld(text, ids, { limit, max, fn = "clay.exclude_company_identifiers" }) {
  const quoted = [];
  for (const id of ids ?? []) {
    if (quoted.length >= max) break;
    const q = clayValue(id);
    if (q && !quoted.includes(q)) quoted.push(q);
  }
  const kept = fill(quoted, text.length, limit, `${fn}(`, ")");
  if (!kept.length) return { text, held: 0 };
  // A people query ends with its "limit N by clay_company_id": the identifiers go before it.
  const tail = /\nlimit \d+(?: by clay_company_id)?$/.exec(text);
  const head = tail ? text.slice(0, tail.index) : text;
  const end = tail ? tail[0] : "";
  // A query with no where yet takes the identifiers as its where.
  const joined = head.includes("\nwhere ") ? `${head}${JOIN}${fn}(${listOf(kept)})${end}` : `${head}\nwhere ${fn}(${listOf(kept)})${end}`;
  return { text: joined, held: kept.length };
}

/**
 * The excluded keywords a query is sent: condensed (a phrase holding a
 * shorter listed one adds nothing to a whole-word match), in the union's order
 * (the standard keywords, the competitors list's new terms, the client's own),
 * each a value Clay's query can hold.
 *
 * @param {{ union: string[], standard?: string[], list?: { added?: string[] } }} keywords  the resolver's keywords
 */
export function keywordsToSend(keywords) {
  const union = Array.isArray(keywords?.union) ? keywords.union : [];
  const standard = new Set((keywords?.standard ?? []).map((k) => k.toLowerCase()));
  const listed = new Set((keywords?.list?.added ?? []).map((k) => k.toLowerCase()));
  const ok = union.filter((k) => clayValue(k));
  const merged = condensePhrases(ok);
  const rank = (k) => (standard.has(k.toLowerCase()) ? 0 : listed.has(k.toLowerCase()) ? 1 : 2);
  const cannot = union.filter((k) => !clayValue(k));
  return { ordered: merged.map((k, i) => ({ k, i })).sort((a, b) => rank(a.k) - rank(b.k) || a.i - b.i).map((x) => x.k), cannot };
}

/** The keywords of the union no sent phrase covers (all are checked after the pull anyway). */
export function notCovered(union, sent) {
  const sentWords = sent.map(wordsOf);
  return (union ?? []).filter((k) => !sentWords.some((w) => w.length && holds(wordsOf(k), w)));
}

// ── Find Companies from LinkedIn (Clay) ─────────────────────────────────────

/**
 * The plan of a client's Find Companies from LinkedIn (Clay) pull: its
 * queries (one, or one per group of places when the filters alone would be
 * longer than the longest query), what each holds, what is not sent and why,
 * and the blockers.
 *
 * @param {{ effective: any, geo: { countryName: Map<string, string>, stateName: Map<string, string> },
 *           held?: string[], queryChars?: number, excludeMax?: number }} p
 *   effective: linkedinSettingsFor(db, { tag, kind: "companies" }); held: the client's held domains, newest first
 * @returns {{
 *   lists: ReturnType<typeof clayListsOf>,
 *   queries: Array<{ text: string, base: string, chars: number, places: string[], keywords: number, held: number }>,
 *   sent: { industries: string[], excludeIndustries: string[], sizes: { buckets: string[], ranges: Array<{ start: number, end: number | null }> },
 *           sizeUnknown: boolean, typesOut: string[], keywordsToFind: string[], places: string[], placesOut: string[] },
 *   keywords: { union: string[], inEveryQuery: string[], cut: string[], cannot: string[] },
 *   notSent: Array<{ field: string, value: string, why: string }>,
 *   blockers: string[], notes: string[], queryChars: number, excludeMax: number, heldOffered: number,
 * }}
 */
export function companyQueryPlan({ effective, geo, held = [], queryChars = QUERY_CHARS, excludeMax = EXCLUDE_MAX }) {
  if (effective?.kind !== "companies") throw new Error("companyQueryPlan needs the resolver's companies settings");
  const limit = Math.max(1000, Math.floor(Number(queryChars) || QUERY_CHARS));
  const max = Math.max(0, Math.floor(Number(excludeMax) || 0));
  const lists = clayListsOf(effective);
  const v = lists.value ?? {};
  const blockers = [...(effective.blockers ?? [])];
  const notes = [];
  const notSent = [];

  // The filters that go in every query.
  const inds = industriesOf(v.industries, lists, "industries_include");
  const outs = industriesOf(v.exclude_industries, lists, "industries_exclude");
  notSent.push(...inds.notSent, ...outs.notSent);
  const toFind = lists.notSent.filter((n) => n.field === "keywords_include").map((n) => n.value);
  const findQuoted = toFind.map(clayValue).filter(Boolean);
  for (const k of toFind.filter((x) => !clayValue(x))) notSent.push({ field: "keywords_include", value: k, why: "a keyword Clay's query can't hold" });
  const sizeUnknown = v.employee_size_unknown === true;
  const size = sizeConjunct(v.employee_bands, sizeUnknown);
  for (const n of lists.notSent.filter((x) => x.field === "sizes")) notSent.push({ field: "sizes", value: n.value, why: "not one of Clay's company sizes" });
  for (const n of lists.notSent.filter((x) => x.field === "job_functions" || x.field === "seniority")) {
    notSent.push({ field: n.field, value: n.value, why: "a people filter: a companies search has no field for it" });
  }
  const typesOut = COMPANY_TYPES_LEFT_OUT.filter((t) => CLAY_COMPANY_TYPES.includes(t));

  // Places: the resolver's, narrowed to the sending rules.
  const search = effective.search ?? { include: effective.own?.include_locations ?? [], exclude: effective.own?.exclude_locations ?? [], notSearched: [], replaced: [] };
  const inc = placeUnits(search.include, geo, { leaveOut: search.exclude });
  const exc = placeUnits(search.exclude, geo);
  notSent.push(...inc.notSent, ...exc.notSent.map((n) => ({ ...n, field: "places_left_out" })));
  if (!inc.units.length && !blockers.length) {
    blockers.push(
      `${effective.tag} has no places Clay can be asked for, so its search would reach companies everywhere. Add places on the AI Ark tab (LinkedIn settings), or to the client's rules.`
    );
  }
  if (search.notSearched?.length) {
    notes.push(`${fmt(search.notSearched.length)} of ${effective.tag}'s places are not searched: they are outside its sending rules. ${NOT_SEARCHED_FIX}`);
  }
  if (search.replaced?.length) {
    notes.push(`${fmt(search.replaced.length)} ${search.replaced.length === 1 ? "state, country or city with boroughs is" : "states, countries or cities with boroughs are"} searched only where ${effective.tag}'s sending rules reach inside ${search.replaced.length === 1 ? "it" : "them"}.`);
  }
  const twice = twiceNote([...inc.units, ...exc.units]);
  if (twice) notes.push(twice);

  const exclPlaces = hqIn(exc.units);
  const conjunctsFor = (units) =>
    [
      hqIn(units),
      exclPlaces ? `not ${exclPlaces}` : null,
      inds.sent.length ? `industry in ${listOf(inds.sent.map(clayValue))}` : null,
      findQuoted.length ? `description contains ${listOf(findQuoted)}` : null,
      size,
      outs.sent.length ? `(industry is_null or industry not_in ${listOf(outs.sent.map(clayValue))})` : null,
      typesOut.length ? `(company_type is_null or company_type not_in ${listOf(typesOut.map(clayValue))})` : null,
    ].filter(Boolean);
  const baseOf = (units) => textOf("companies", conjunctsFor(units));

  // One query when the filters fit; else groups of places, each at most GROUP_SHARE of the limit (a unit that can't
  // be that small alone gets a group of its own, up to the limit; a city list is split into smaller lists).
  /** @type {Array<Array<{ country: string, state?: string, cities?: string[] }>>} */
  let groups = [];
  if (!blockers.length) {
    if (baseOf(inc.units).length <= limit) groups = [inc.units];
    else {
      const target = Math.floor(limit * GROUP_SHARE);
      let current = [];
      const close = () => {
        if (current.length) groups.push(current);
        current = [];
      };
      const fits = (units, cap) => baseOf(units).length <= cap;
      for (const u of inc.units) {
        if (fits([...current, u], target)) {
          current.push(u);
          continue;
        }
        close();
        if (fits([u], target)) {
          current = [u];
          continue;
        }
        if (!u.cities) {
          if (fits([u], limit)) groups.push([u]);
          else blockers.push(`The filters alone for ${unitText(u)} are longer than Clay's longest query (${fmt(limit)} characters), so nothing can be asked. Fewer industries or places, or a longer query in the settings (Clay searches), would fit.`);
          continue;
        }
        // A city list: as many cities as fit in each part.
        let part = [];
        for (const city of u.cities) {
          const next = { ...u, cities: [...part, city] };
          if (fits([next], target) || (!part.length && fits([next], limit))) {
            part.push(city);
            continue;
          }
          if (!part.length) {
            blockers.push(`The filters alone for ${city} (${u.state}) are longer than Clay's longest query (${fmt(limit)} characters), so nothing can be asked. Fewer industries, or a longer query in the settings (Clay searches), would fit.`);
            break;
          }
          groups.push([{ ...u, cities: part }]);
          part = fits([{ ...u, cities: [city] }], limit) ? [city] : [];
          if (!part.length) {
            blockers.push(`The filters alone for ${city} (${u.state}) are longer than Clay's longest query (${fmt(limit)} characters), so nothing can be asked.`);
            break;
          }
        }
        if (part.length) groups.push([{ ...u, cities: part }]);
      }
      close();
      if (groups.length > QUERIES_MAX) {
        blockers.push(`These places need ${fmt(groups.length)} Clay queries, more than one pull holds (${QUERIES_MAX}). Fewer places, or a longer query in the settings (Clay searches), would fit.`);
      }
      if (!blockers.length) {
        notes.push(`The places are split into ${fmt(groups.length)} Clay queries: with them all, the filters alone would be longer than Clay's longest query (${fmt(limit)} characters). The queries are read one after another until the pull has its size.`);
      }
    }
  }

  // Keywords, then the held identifiers, in each query's room.
  const kw = keywordsToSend(effective.keywords);
  const quotedKw = kw.ordered.map(clayValue);
  const queries = [];
  let fewestKeywords = null;
  for (const units of blockers.length ? [] : groups) {
    const base = baseOf(units);
    const kept = fill(quotedKw, base.length, limit, "(description is_null or not (description contains ", "))");
    const keywordsText = kept.length ? `${JOIN}(description is_null or not (description contains ${listOf(kept)}))` : "";
    const withKeywords = `${base}${keywordsText}`;
    const h = withHeld(withKeywords, held, { limit, max });
    queries.push({ text: h.text, base: withKeywords, chars: h.text.length, places: units.map(unitText), keywords: kept.length, held: h.held });
    if (fewestKeywords === null || kept.length < fewestKeywords) fewestKeywords = kept.length;
  }
  const inEvery = kw.ordered.slice(0, fewestKeywords ?? 0);
  const cut = queries.length ? notCovered(effective.keywords?.union ?? [], inEvery) : [];
  if (queries.length && cut.length) {
    notes.push(
      `${fmt(cut.length)} of the ${fmt(effective.keywords?.union?.length ?? 0)} excluded keywords did not fit in ${queries.length === 1 ? "the query" : "every query"} (${fmt(limit)} characters at most). Every keyword is checked after the pull on each company's name, industry and description, and a match is Excluded before anything is spent on it; a company a keyword would have left out still counts as a result.`
    );
  }
  const heldIn = queries.length ? Math.min(...queries.map((q) => q.held)) : 0;
  if (queries.length && held.length && heldIn < Math.min(held.length, max)) {
    notes.push(
      `${fmt(heldIn)} of the ${fmt(Math.min(held.length, max))} newest domains ${effective.tag} already holds fit in the query; the rest are skipped after each page, and they count as results.`
    );
  }
  if (toFind.length) {
    notes.push("Clay's keywords to find are asked in the company description, together with the industries (a company must match both). Whether either should be enough is a question for the client.");
  }
  notes.push("Clay searches the head office only (is_headquarters), so the office check judges the head office alone (Head office only).");
  return {
    lists,
    queries,
    sent: {
      industries: inds.sent,
      excludeIndustries: outs.sent,
      sizes: sizeParts(v.employee_bands),
      sizeUnknown,
      typesOut,
      keywordsToFind: toFind,
      places: inc.units.map(unitText),
      placesOut: exc.units.map(unitText),
    },
    keywords: { union: [...(effective.keywords?.union ?? [])], inEveryQuery: inEvery, cut, cannot: kw.cannot },
    notSent,
    blockers,
    notes,
    queryChars: limit,
    excludeMax: max,
    heldOffered: Math.min(held.length, max),
  };
}

// ── Find People from LinkedIn (Clay) ────────────────────────────────────────
//
// One query per role (the people tracks' split of the titles, as the LinkedIn
// search on AI Ark goes out, ../aiark/linkedin-requests.mjs titlesByRole):
// facility and office first, then operations, then owner or CEO, then the
// other titles, read one after another until the pull has its size (on 12-07,
// one query with every title returned 92 founders, CEOs or owners in 100):
//   select from people
//   where (location_country = ... and (location_state = ... and location_city in (...)))   the person's own place
//     and not (<places left out>)
//     and experiences.any(                                     every condition about the current job, in ONE block,
//       is_current = true                                       so Clay returns the job it matched
//       and job_title is_similar_to (...)                       the role's titles: SMART is_similar_to, WORD contains, STRICT in
//       and not (job_title contains (...))                      titles left out
//       and seniority in (...)
//       and (company.company_size in (...) or (...))            sizes
//       and company.industry in (...)
//       and (company.industry is_null or company.industry not_in (...))
//       and (company.company_type is_null or company.company_type not_in ("Government Agency", "Self Employed"))
//       and company.description contains (...)                 Clay's keywords to find (inference: the employer's)
//       and (company.description is_null or not (company.description contains (...)))   excluded keywords
//       and (company_name is_null or not (company_name contains (...)))                 excluded keywords
//     )
//     and (headline is_null or not (headline contains (...)))  the standard keywords, on the person's own text,
//     and (about is_null or not (about contains (...)))        as the LinkedIn search on AI Ark sends them
//     and clay.exclude_people_identifiers((...))               the LinkedIn addresses the client holds
//   limit N by clay_company_id                                 people a company, in each query
// The longest query: as for companies, the held addresses give way first,
// then the excluded keywords (every one is checked after the pull), never the
// filters: a role whose filters are too long with every place is split, its
// titles into smaller lists and its places into groups (a query each), and a
// pull is blocked only when one title with one place doesn't fit.

/** The function a people query leaves out the client's held LinkedIn addresses with. */
export const PEOPLE_EXCLUDE_FN = "clay.exclude_people_identifiers";
/** People a company by default (enrich_settings.clay_search.people_per_company). */
export const PEOPLE_PER_COMPANY = 13;
const BLOCK_JOIN = "\n    and ";
const TITLE_OP = { SMART: "is_similar_to", WORD: "contains", STRICT: "in" };
/** What each role group is called in plain words. */
export const ROLE_WORDS = Object.freeze({
  facility_office: "facility and office", operations: "operations", ceo: "owner or CEO", other: "other titles", all: "every title",
});
const caseUniq = (arr) => {
  const out = [];
  const seen = new Set();
  for (const s of arr) {
    const k = s.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s);
    }
  }
  return out;
};

/**
 * Titles as Clay's whole-word match ("contain", WORD) sends them: Clay's
 * " (General)" suffix dropped and "A (B)" sent as A and B, so neither word in
 * the parentheses is required (an inference: Clay doesn't document how
 * parentheses are read), then condensed (a title holding a shorter one sent
 * adds nothing to a whole-word match).
 *
 * @param {string[]} titles
 */
export function wordTitles(titles) {
  const out = [];
  for (const t of titles ?? []) {
    const s = clean(t).replace(/\s*\(general\)\s*$/i, "");
    const m = /^(.*?)\s*\(([^()]+)\)$/.exec(s);
    for (const p of (m ? [m[1], m[2]] : [s]).map(clean).filter(Boolean)) out.push(p);
  }
  return condensePhrases(caseUniq(out));
}

/** The person's own place in these units (location_country, location_state, location_city), parenthesized; null for none. */
function personPredicate(units) {
  const byCountry = new Map();
  for (const u of units) {
    const list = byCountry.get(u.country) ?? [];
    list.push(u);
    byCountry.set(u.country, list);
  }
  const ors = [];
  for (const [country, list] of byCountry) {
    const c = `location_country = ${clayValue(country)}`;
    if (list.some((u) => !u.state)) {
      ors.push(c);
      continue;
    }
    const states = list.map((u) =>
      u.cities ? `(location_state = ${clayValue(u.state)} and location_city in ${listOf(citiesOut(u).map(clayValue))})` : `location_state = ${clayValue(u.state)}`
    );
    ors.push(states.length === 1 ? `${c} and ${states[0]}` : `${c} and (${states.join(" or ")})`);
  }
  if (!ors.length) return null;
  return ors.length === 1 ? `(${ors[0]})` : `(${ors.map((x) => `(${x})`).join(" or ")})`;
}

/**
 * A people query's text from its parts. `kw`, `std` and `ids` are quoted
 * values (clayValue's): the excluded keywords (the employer's description and
 * name), the standard ones (the person's headline and about) and the held
 * LinkedIn addresses.
 */
function peopleText({ outer, block, kw = [], std = [], ids = [], perCompany = null }) {
  const inner = [...block];
  if (kw.length) {
    inner.push(`(company.description is_null or not (company.description contains ${listOf(kw)}))`);
    inner.push(`(company_name is_null or not (company_name contains ${listOf(kw)}))`);
  }
  const conj = [...outer, `experiences.any(\n    ${inner.join(BLOCK_JOIN)}\n  )`];
  if (std.length) {
    conj.push(`(headline is_null or not (headline contains ${listOf(std)}))`);
    conj.push(`(about is_null or not (about contains ${listOf(std)}))`);
  }
  if (ids.length) conj.push(`${PEOPLE_EXCLUDE_FN}(${listOf(ids)})`);
  return `${textOf("people", conj)}${perCompany ? `\nlimit ${perCompany} by clay_company_id` : ""}`;
}

/**
 * Units packed into groups whose query (lenOf) is at most `cap` characters, in
 * order; a unit too long for the cap alone gets a group of its own when it fits
 * the limit, and a city list is split into smaller lists. `tooLong` names what
 * can't be asked even alone.
 *
 * @param {Array<{ country: string, state?: string, cities?: string[] }>} units
 * @param {(units: Array<{ country: string, state?: string, cities?: string[] }>) => number} lenOf
 * @param {{ cap: number, limit: number }} p
 */
function packUnits(units, lenOf, { cap, limit }) {
  /** @type {Array<Array<{ country: string, state?: string, cities?: string[] }>>} */
  const groups = [];
  const tooLong = [];
  let current = [];
  const close = () => {
    if (current.length) groups.push(current);
    current = [];
  };
  for (const u of units) {
    if (lenOf([...current, u]) <= cap) {
      current.push(u);
      continue;
    }
    close();
    if (lenOf([u]) <= cap) {
      current = [u];
      continue;
    }
    if (!u.cities) {
      if (lenOf([u]) <= limit) groups.push([u]);
      else tooLong.push(unitText(u));
      continue;
    }
    let part = [];
    for (const city of u.cities) {
      const next = { ...u, cities: [...part, city] };
      if (lenOf([next]) <= cap || (!part.length && lenOf([next]) <= limit)) {
        part.push(city);
        continue;
      }
      if (part.length) groups.push([{ ...u, cities: part }]);
      part = lenOf([{ ...u, cities: [city] }]) <= limit ? [city] : [];
      if (!part.length) tooLong.push(`${city} (${u.state})`);
    }
    if (part.length) groups.push([{ ...u, cities: part }]);
  }
  close();
  return { groups, tooLong };
}

/**
 * The plan of a client's Find People from LinkedIn (Clay) pull: its queries
 * (one per role, or more when a role's filters are too long with every place),
 * what each holds, what is not sent and why, and the blockers.
 *
 * @param {{ effective: any, geo: { countryName: Map<string, string>, stateName: Map<string, string> }, tracks?: any,
 *           held?: string[], queryChars?: number, excludeMax?: number, peoplePerCompany?: number }} p
 *   effective: linkedinSettingsFor(db, { tag, kind: "people" }); tracks: the people tracks (settings.people_tracks),
 *   which split the titles by role; held: the client's held LinkedIn addresses, newest first (linkedinUrlOf);
 *   peoplePerCompany: the setting's, used when the client's Clay lists name none
 * @returns {{
 *   lists: ReturnType<typeof clayListsOf>,
 *   queries: Array<{ role: string, text: string, base: string, chars: number, titles: number, places: string[], keywords: number, held: number }>,
 *   sent: { titleMode: string, roles: Array<{ role: string, label: string, titles: string[] }>, excludeTitles: string[], seniority: string[],
 *           industries: string[], excludeIndustries: string[], sizes: { buckets: string[], ranges: Array<{ start: number, end: number | null }> },
 *           sizeUnknown: boolean, typesOut: string[], keywordsToFind: string[], places: string[], placesOut: string[], perCompany: number },
 *   keywords: { union: string[], inEveryQuery: string[], cut: string[], cannot: string[], standard: string[] },
 *   notSent: Array<{ field: string, value: string, why: string }>,
 *   blockers: string[], notes: string[], queryChars: number, excludeMax: number, heldOffered: number, perCompany: number, basesHash: string,
 * }}
 *   keywords.standard: the standard keywords (condensed, in the union's order) a query sends on the person's headline
 *   and about, as many as fit; run 2 sends them there too (atCompaniesParts)
 */
export function peopleQueryPlan({ effective, geo, tracks = null, held = [], queryChars = QUERY_CHARS, excludeMax = EXCLUDE_MAX, peoplePerCompany = PEOPLE_PER_COMPANY }) {
  if (effective?.kind !== "people") throw new Error("peopleQueryPlan needs the resolver's people settings");
  const limit = Math.max(1000, Math.floor(Number(queryChars) || QUERY_CHARS));
  const max = Math.max(0, Math.floor(Number(excludeMax) || 0));
  const lists = clayListsOf(effective);
  const v = lists.value ?? {};
  const tag = effective.tag;
  const blockers = [...(effective.blockers ?? [])];
  const notes = [];
  const notSent = [];
  const own = Number(lists.peoplePerCompany);
  const fallback = Number(peoplePerCompany);
  const perCompany = Number.isInteger(own) && own >= 1 && own <= 100 ? own : Number.isInteger(fallback) && fallback >= 1 && fallback <= 100 ? fallback : PEOPLE_PER_COMPANY;

  // The titles, by role (the people tracks), each role's in the list's match.
  const mode = v.title_mode === "STRICT" ? "STRICT" : v.title_mode === "WORD" ? "WORD" : "SMART";
  const titlesOk = [];
  for (const t of caseUniq((Array.isArray(v.titles) ? v.titles : []).map(clean).filter(Boolean))) {
    if (clayValue(t)) titlesOk.push(t);
    else notSent.push({ field: "titles", value: t, why: "a title Clay's query can't hold" });
  }
  const split = titlesByRole(titlesOk, tracks) ?? (titlesOk.length ? [{ role: "all", titles: titlesOk }] : []);
  const roles = split.map((g) => ({ role: g.role, label: ROLE_WORDS[/** @type {keyof typeof ROLE_WORDS} */ (g.role)] ?? g.role, titles: mode === "WORD" ? wordTitles(g.titles) : g.titles }));
  const excludeTitles = condensePhrases(caseUniq((Array.isArray(v.exclude_titles) ? v.exclude_titles : []).map(clean).filter((t) => {
    if (!t) return false;
    if (clayValue(t)) return true;
    notSent.push({ field: "exclude_titles", value: t, why: "a title Clay's query can't hold" });
    return false;
  })));
  const seniority = [];
  for (const s of [...(Array.isArray(v.seniority) ? v.seniority : []), ...lists.notSent.filter((n) => n.field === "seniority").map((n) => n.value)]) {
    const c = claySeniority(s);
    if (c) {
      if (!seniority.includes(c)) seniority.push(c);
    } else notSent.push({ field: "seniority", value: String(s), why: "not one of Clay's seniority levels" });
  }
  for (const d of Array.isArray(v.departments) ? v.departments : []) notSent.push({ field: "departments", value: String(d), why: "Clay's search has no department field" });
  for (const n of lists.notSent.filter((x) => x.field === "job_functions")) notSent.push({ field: "job_functions", value: n.value, why: "Clay's search has no job function field" });
  if (!titlesOk.length && !seniority.length && !blockers.length) {
    blockers.push(`${tag}'s lists for people have no job titles or seniority Clay can be asked for, so its search would reach everyone at the matching companies.`);
  }

  // The employer: industries, sizes and types (company. inside the job's block).
  const inds = industriesOf(v.industries, lists, "industries_include");
  const outs = industriesOf(v.exclude_industries, lists, "industries_exclude");
  notSent.push(...inds.notSent, ...outs.notSent);
  const sizeUnknown = v.employee_size_unknown === true;
  const size = sizeConjunct(v.employee_bands, sizeUnknown, "company.");
  for (const n of lists.notSent.filter((x) => x.field === "sizes")) notSent.push({ field: "sizes", value: n.value, why: "not one of Clay's company sizes" });
  const typesOut = COMPANY_TYPES_LEFT_OUT.filter((t) => CLAY_COMPANY_TYPES.includes(t));
  const toFind = lists.notSent.filter((n) => n.field === "keywords_include").map((n) => n.value);
  const findQuoted = toFind.map(clayValue).filter(Boolean);
  for (const k of toFind.filter((x) => !clayValue(x))) notSent.push({ field: "keywords_include", value: k, why: "a keyword Clay's query can't hold" });

  // Places: the person's own, narrowed to the sending rules (the resolver's).
  const search = effective.search ?? { include: effective.own?.include_locations ?? [], exclude: effective.own?.exclude_locations ?? [], notSearched: [], replaced: [] };
  const inc = placeUnits(search.include, geo, { person: true, leaveOut: search.exclude });
  const exc = placeUnits(search.exclude, geo, { person: true });
  notSent.push(...inc.notSent, ...exc.notSent.map((n) => ({ ...n, field: "places_left_out" })));
  if (!inc.units.length && !blockers.length) {
    blockers.push(
      `${tag} has no places Clay can be asked for, so its search would reach people everywhere. Add places on the AI Ark tab (LinkedIn settings), or to the client's rules.`
    );
  }
  if (search.notSearched?.length) {
    notes.push(`${fmt(search.notSearched.length)} of ${tag}'s places are not searched: they are outside its sending rules. ${NOT_SEARCHED_FIX}`);
  }
  if (search.replaced?.length) {
    notes.push(`${fmt(search.replaced.length)} ${search.replaced.length === 1 ? "state, country or city with boroughs is" : "states, countries or cities with boroughs are"} searched only where ${tag}'s sending rules reach inside ${search.replaced.length === 1 ? "it" : "them"}.`);
  }
  const twice = twiceNote([...inc.units, ...exc.units]);
  if (twice) notes.push(twice);
  const exclPlaces = personPredicate(exc.units);

  const blockOf = (titles) =>
    [
      "is_current = true",
      titles.length ? `job_title ${TITLE_OP[mode]} ${listOf(titles.map(clayValue))}` : null,
      excludeTitles.length ? `not (job_title contains ${listOf(excludeTitles.map(clayValue))})` : null,
      seniority.length ? `seniority in ${listOf(seniority.map(clayValue))}` : null,
      size,
      inds.sent.length ? `company.industry in ${listOf(inds.sent.map(clayValue))}` : null,
      outs.sent.length ? `(company.industry is_null or company.industry not_in ${listOf(outs.sent.map(clayValue))})` : null,
      typesOut.length ? `(company.company_type is_null or company.company_type not_in ${listOf(typesOut.map(clayValue))})` : null,
      findQuoted.length ? `company.description contains ${listOf(findQuoted)}` : null,
    ].filter(Boolean);
  const outerOf = (units) => [personPredicate(units), exclPlaces ? `not ${exclPlaces}` : null].filter(Boolean);
  const textFor = (titles, units, extra = {}) => peopleText({ outer: outerOf(units), block: blockOf(titles), perCompany, ...extra });
  const lenOf = (titles, units) => textFor(titles, units).length;

  // Each role's queries: one when its filters fit with every place. Else its titles go in smaller lists and its places
  // in groups: the room a query leaves beyond the fixed filters (cap, at most GROUP_SHARE of the longest query, so the
  // excluded keywords still fit) is shared between the two, half each when both need more than half, which keeps the
  // queries (titles lists x place groups) fewest. When that needs more queries than a pull holds, the room grows (80%,
  // then the whole longest query: the keywords then mostly go to the check after the pull); a pull is blocked only when
  // one title with one place, or one place with the titles, doesn't fit at all, or the queries are still too many.
  /** @param {number} cap @returns {{ planned: Array<{ role: string, titles: string[], units: Array<{ country: string, state?: string, cities?: string[] }> }>, blocked: string[] }} */
  const planWith = (cap) => {
    const planned = [];
    const blocked = [];
    const fixed = lenOf([], []);
    const placesLen = lenOf([], inc.units) - fixed;
    const candidates = inc.units.flatMap((u) => (u.cities ? u.cities.map((city) => ({ ...u, cities: [city] })) : [u]));
    const smallest = candidates.reduce((a, b) => ((personPredicate([b]) ?? "").length < (personPredicate([a]) ?? "").length ? b : a), candidates[0]);
    for (const g of roles.length ? roles : [{ role: "all", label: ROLE_WORDS.all, titles: [] }]) {
      if (lenOf(g.titles, inc.units) <= limit) {
        planned.push({ role: g.role, titles: g.titles, units: inc.units });
        continue;
      }
      const titlesLen = lenOf(g.titles, []) - fixed;
      const room = Math.max(0, cap - fixed);
      const titleRoom = placesLen <= room / 2 ? room - placesLen : titlesLen <= room / 2 ? titlesLen : Math.floor(room / 2);
      const chunks = [];
      let cur = [];
      for (const t of g.titles) {
        if (!cur.length || lenOf([...cur, t], []) - fixed <= titleRoom) {
          cur.push(t);
          continue;
        }
        chunks.push(cur);
        cur = [t];
      }
      if (cur.length || !g.titles.length) chunks.push(cur);
      for (const chunk of chunks) {
        if (chunk.length && lenOf(chunk, [smallest]) > limit) {
          // One title at a time, each with the smallest place: still too long means it can't be asked.
          for (const t of chunk) {
            if (lenOf([t], [smallest]) > limit) {
              blocked.push(`The filters alone for the title "${t}" are longer than Clay's longest query (${fmt(limit)} characters), so nothing can be asked. Fewer titles left out, industries or places, or a longer query in the settings (Clay searches), would fit.`);
            }
          }
          if (blocked.length) continue;
        }
        if (lenOf(chunk, inc.units) <= limit) {
          planned.push({ role: g.role, titles: chunk, units: inc.units });
          continue;
        }
        const packed = packUnits(inc.units, (units) => lenOf(chunk, units), { cap: Math.max(cap, lenOf(chunk, [smallest])), limit });
        for (const t of packed.tooLong) {
          blocked.push(`The filters alone for ${t} are longer than Clay's longest query (${fmt(limit)} characters), so nothing can be asked. Fewer titles, industries or places, or a longer query in the settings (Clay searches), would fit.`);
        }
        for (const units of packed.groups) planned.push({ role: g.role, titles: chunk, units });
      }
    }
    return { planned, blocked };
  };
  /** @type {Array<{ role: string, titles: string[], units: Array<{ country: string, state?: string, cities?: string[] }> }>} */
  let planned = [];
  if (!blockers.length) {
    // The room a query leaves for the excluded keywords shrinks step by step only while the queries are more than one pull holds.
    let tried = planWith(Math.floor(limit * GROUP_SHARE));
    for (const share of [0.8, 1]) {
      if (tried.blocked.length || tried.planned.length <= QUERIES_MAX) break;
      tried = planWith(Math.floor(limit * share));
    }
    blockers.push(...new Set(tried.blocked));
    planned = tried.planned;
    if (!blockers.length && planned.length > QUERIES_MAX) {
      blockers.push(`These titles and places need ${fmt(planned.length)} Clay queries, more than one pull holds (${QUERIES_MAX}). Fewer titles or places, or a longer query in the settings (Clay searches), would fit.`);
    }
  }

  // Keywords (as many as fit, the standard ones on the person's own text too), then the held addresses, in each query.
  const kw = keywordsToSend(effective.keywords);
  const quotedKw = kw.ordered.map(clayValue);
  const standard = new Set((effective.keywords?.standard ?? []).map((k) => k.toLowerCase()));
  const leading = kw.ordered.findIndex((k) => !standard.has(k.toLowerCase()));
  const nStd = leading === -1 ? kw.ordered.length : leading;
  const queries = [];
  let fewestKeywords = null;
  for (const p of blockers.length ? [] : planned) {
    const at = (n) => textFor(p.titles, p.units, { kw: quotedKw.slice(0, n), std: quotedKw.slice(0, Math.min(n, nStd)) });
    let lo = 0;
    let hi = quotedKw.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (at(mid).length <= limit) lo = mid;
      else hi = mid - 1;
    }
    const base = at(lo);
    const h = withHeld(base, held, { limit, max, fn: PEOPLE_EXCLUDE_FN });
    queries.push({ role: p.role, text: h.text, base, chars: h.text.length, titles: p.titles.length, places: p.units.map(unitText), keywords: lo, held: h.held });
    if (fewestKeywords === null || lo < fewestKeywords) fewestKeywords = lo;
  }
  const inEvery = kw.ordered.slice(0, fewestKeywords ?? 0);
  const cut = queries.length ? notCovered(effective.keywords?.union ?? [], inEvery) : [];

  if (queries.length) {
    const byRole = roles.filter((r) => r.role !== "all");
    if (byRole.length > 1) {
      notes.push(
        `The search goes out by role, so each role's people come in queries of their own: ${byRole.map((r) => `${r.label} (${fmt(r.titles.length)} title${r.titles.length === 1 ? "" : "s"})`).join(", ")}. The ${fmt(queries.length)} queries are read one after another, in that order, until the pull has its size.`
      );
    } else if (queries.length > 1) {
      notes.push(`The titles and places are split into ${fmt(queries.length)} Clay queries: together the filters would be longer than Clay's longest query (${fmt(limit)} characters). The queries are read one after another until the pull has its size.`);
    }
    if (mode === "WORD") {
      notes.push("The titles are matched as whole words (Clay's \"contain\"): \" (General)\" is dropped from a title, and \"A (B)\" is sent as A and B, so neither is required.");
    }
    notes.push(`Clay matches each person's own location, as the LinkedIn search on AI Ark did. At most ${fmt(perCompany)} people a company in each query; across the queries the pull keeps at most ${fmt(perCompany)} a company, less the people ${tag}'s People table holds there (with a usable email, or still being worked).`);
    if (cut.length) {
      notes.push(
        `${fmt(cut.length)} of the ${fmt(effective.keywords?.union?.length ?? 0)} excluded keywords did not fit in ${queries.length === 1 ? "the query" : "every query"} (${fmt(limit)} characters at most). Every keyword is checked after the pull on each person's company, and a match is Excluded before an email finder is paid for; a person a keyword would have left out still counts as a result.`
      );
    }
    const heldIn = Math.min(...queries.map((q) => q.held));
    if (held.length && heldIn < Math.min(held.length, max)) {
      notes.push(`${fmt(heldIn)} of the ${fmt(Math.min(held.length, max))} newest LinkedIn addresses ${tag} already holds fit in the query; the rest are skipped after each page, and they count as results.`);
    }
    if (toFind.length) {
      notes.push("Clay's keywords to find are asked in the employer's description, with the titles and industries (an inference: whether the client's Clay search meant the person's own profile is a question for the client).");
    }
  }
  return {
    lists,
    queries,
    sent: {
      titleMode: mode,
      roles,
      excludeTitles,
      seniority,
      industries: inds.sent,
      excludeIndustries: outs.sent,
      sizes: sizeParts(v.employee_bands),
      sizeUnknown,
      typesOut,
      keywordsToFind: toFind,
      places: inc.units.map(unitText),
      placesOut: exc.units.map(unitText),
      perCompany,
    },
    keywords: { union: [...(effective.keywords?.union ?? [])], inEveryQuery: inEvery, cut, cannot: kw.cannot, standard: kw.ordered.slice(0, nStd) },
    notSent,
    blockers,
    notes,
    queryChars: limit,
    excludeMax: max,
    heldOffered: Math.min(held.length, max),
    perCompany,
    basesHash: createHash("sha256").update(queries.map((q) => q.base).join("\n\n")).digest("hex").slice(0, 16),
  };
}

/** The roles a stored people query plan holds, in the order they are read (for the panel). */
export const PEOPLE_ROLE_ORDER = Object.freeze([...ROLE_ORDER, "other", "all"]);

// ── Run 2: Find People from LinkedIn (Clay): at its companies ───────────────
//
// The client's own companies that have no good lead yet (companies.mjs
// atCompaniesFor: they passed its rules and their office is inside its area),
// asked about by domain: one query for each role and batch of them. The form
// is T3, as the probe of 2026-12-15 on a pilot client's companies chose (c3's
// fixes 1, 11 and 12, the check's issue 7, then the probe):
//   select from people
//   where ((location_country = "United States" and location_state in ("Texas", "Oklahoma"))
//          or (location_country = "Canada"))               where the person lives, per country as run 1's places
//                                                          are: the client's countries (its rules' countries, else
//                                                          its places' countries; neither blocks run 2), each kept
//                                                          to the client's own states (the state guard: its places
//                                                          at state level, so a person who commutes between its
//                                                          states still passes), or the whole country where its
//                                                          places hold all of it or it has none
//     and experiences.any(
//       is_current = true
//       and company.domain in ("a.example", ...)           the batch, by registrable domain, in the SAME job as
//                                                          the title: so the title is held at a company asked about
//       and job_title is_similar_to (...)                   the role's titles, in the list's match (as run 1)
//       and not (job_title contains (...))                  titles left out
//       and seniority in (...)
//       and (company.company_type is_null or company.company_type not_in ("Government Agency"))
//                                                          Self Employed is not left out: that label would be the
//                                                          asked company's own (fix 12)
//       and (company.company_size is_null or company.company_size in (...) or (...))
//                                                          the top of the client's sizes, never its lower end, by
//                                                          Clay's size buckets (fix 1, issue 7: sizeCap)
//     )
//     and (headline is_null or not (headline contains (...)))   the standard keywords on the person's own text,
//     and (about is_null or not (about contains (...)))         as run 1 sends them
//     and clay.exclude_people_identifiers((...))           held addresses: the batch's companies' people first
//                                                          (start.mjs heldPeopleAt)
//   limit 1 by clay_company_id                             one person a company
// Never clay.filter_to_companies at the top level (T1): in the probe, 14 of
// the 29 people T1 returned held the title at no company asked about (a side
// job or another employer, matched through some other job of theirs).
// Left out compared with run 1: the person's city, the client's industries, its
// keywords to find and the employer keyword exclusions. These companies already
// passed the client's rules, and every keyword is still checked after the pull:
// rule_match reads the pull's keyword union, which a run-2 pull keeps through
// clayRunFilters (start.mjs atCompaniesRunFilters).
//
// What the probe also settled:
//   - Clay's answer names the matched job's company by name only: none of the
//     39 people carried matched_experiences[].company_domain or is_current. A
//     person is matched back by company name, and the job is the current one
//     because the query asks for is_current = true in the job's own block.
//   - A subdomain host (bk.example.com) found nobody: every company is sent
//     by its registrable domain (tldts, as companies.mjs reads it). Two
//     companies of one call with the same registrable domain are both left out:
//     the shared-domain rule (a parent, a franchise or a portal), as
//     companies.mjs applies it across all of the client's rows. companies.mjs
//     itself never passes a host that is not its own registrable domain (it
//     leaves a subdomain host out), so the companies a pull asks about are
//     sent as they are; the stripping here is for any other caller.
//   - Clay refuses more than 1,000 inline identifiers in a query ("Maximum 1000
//     inline identifiers allowed."; the probe counted them in
//     clay.filter_to_companies, and nothing says company.domain in's values
//     count any less): a run-2 query holds at most 1,000 in all, its companies
//     and its held addresses together.
//   - Queries of 31,979 characters were taken: run 2's longest query is its own
//     setting, 12,000 by default (clay_search.at_companies.query_chars, 1,000
//     to 30,000); run 1 keeps clay_search.query_chars (8,000).
//   - More companies in a query left more people at none of them: 100 a query
//     by default, at most 500 (clay_search.at_companies.batch_ids).
//
// The longest query: the held addresses give way first, then the headline and
// about keywords; never the companies, the role's block or the guard. The
// companies are packed into batches instead (packCompanies): at most batch_ids
// companies each (the held addresses then fill at most the rest of the 1,000
// inline identifiers), the list at most 60% of the room the rest of the query
// leaves (80%, then all of it, only while the batches of every role still to
// ask would not fit the queries the pull has left). withHeld never packs the
// companies: given no room it returns the query unchanged, so a list it packed
// could be dropped without a word. A role whose block leaves no room for even
// one company blocks run 2, in plain words.

/** Run 2's company list: inside the job's block, beside the role's titles (T3). */
export const AT_COMPANIES_FIELD = "company.domain";
/** The form run 2's queries take (the pilot probe, 2026-12-15): the company list inside the job's block. Kept on the pull. */
export const AT_COMPANIES_TEMPLATE = "T3";
/** The most companies in one run-2 query unless the setting says otherwise (clay_search.at_companies.batch_ids). */
export const AT_COMPANIES_BATCH_IDS = 100;
/** The most the setting may hold. */
export const AT_BATCH_IDS_MAX = 500;
/** The most inline identifiers Clay takes in one query: run 2's companies and held addresses together. */
export const AT_INLINE_IDS_MAX = 1000;
/** Run 2's longest query unless the setting says otherwise (clay_search.at_companies.query_chars); run 1 keeps QUERY_CHARS. */
export const AT_COMPANIES_QUERY_CHARS = 12000;
/** The longest the setting may make it (the probe saw 31,979 characters taken). */
export const AT_QUERY_CHARS_MAX = 30000;
/** The company types run 2 leaves out: Government Agency only (fix 12). */
export const AT_COMPANIES_TYPES_LEFT_OUT = Object.freeze(["Government Agency"]);
/** The company list's share of the room a run-2 query leaves, grown only while the batches don't fit the queries left. */
const AT_SHARES = Object.freeze([0.6, 0.8, 1]);
/** A web address as run 2 reads it before its registrable domain is taken: bare and lower case. */
const AT_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** Why a host companies.mjs would never let through is left out here too (hostProblem's answers, but the subdomain). */
const AT_HOST_WHY = Object.freeze({
  ip: "an IP address, not a domain",
  directory: "a directory or listing site's host, not the company's own domain",
  builder: "a website builder's host, not the company's own domain",
  link_page: "a link page or short link, not the company's own domain",
});

/**
 * @typedef {{ role: string, label: string, titles: string[] }} AtRole
 * @typedef {{ country: string, states: string[] | null }} AtPlace
 *   states: the client's own states there (full names), or null for the whole country
 * @typedef {{
 *   template: "T3", roles: AtRole[], titleMode: "SMART" | "WORD" | "STRICT", excludeTitles: string[], seniority: string[],
 *   typesOut: string[], sizeTop: number | null, standard: string[], countries: string[], countriesFrom: "targeting" | "places" | null,
 *   places: AtPlace[], stateGuard: boolean, perCompany: 1, queryChars: number, batchIds: number, excludeMax: number,
 *   notSent: Array<{ field: string, value: string, why: string }>, blockers: string[], notes: string[],
 * }} AtCompaniesParts
 *   What run 2's queries are built from, kept on its pull (plain data), so each role's queries are built from the same.
 *   template: the form its queries take (T3: the company list inside the job's block), kept as a record of it
 * @typedef {{ row_id: number, domain: string, role?: string | null, roles_done?: string[] | null }} AtCompanyRow
 *   A company to ask about (companies.mjs atCompaniesFor's): its row, its domain, and, for one resuming its round, its
 *   next role and the roles asked so far
 * @typedef {{ role: string, batch: number, rows: number[], domains: string[], base: string, text: string, chars: number,
 *             keywords: number, held: number, titles: number, places: string[] }} AtCompaniesQuery
 *   batch: its number within the role (from 1); rows and domains: its Companies rows and the registrable domains sent,
 *   in order; base: the query with no held address (what a search made again starts from); keywords and held: how many
 *   went in
 */

/** Text values, cleaned, each one Clay's query can hold, once each (case aside), in order. */
const cleanValues = (/** @type {unknown} */ list) => caseUniq((Array.isArray(list) ? list : []).map(clean).filter((v) => v && clayValue(v)));

/** Run 2's longest query: a whole number of characters from 1,000 to AT_QUERY_CHARS_MAX, else the default (12,000). */
const atQueryChars = (/** @type {unknown} */ v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1000 && n <= AT_QUERY_CHARS_MAX ? n : AT_COMPANIES_QUERY_CHARS;
};

/**
 * The domain run 2 sends for a company's web address: its registrable domain (tldts, the public suffix list, as
 * companies.mjs reads hosts), since Clay found nobody at a subdomain host; or why it can't be sent: not a domain, or a
 * host companies.mjs never lets through (an IP, a directory, a website builder, a link page), so a subdomain of a
 * website builder is never sent as the builder's own domain.
 *
 * @param {string} host  bare and lower case
 * @returns {{ domain: string, why: null } | { domain: null, why: string }}
 */
function atDomainOf(host) {
  const notOne = { domain: null, why: "not a domain Clay's company filter can take" };
  if (!AT_HOST.test(host)) return notOne;
  // hostProblem reads the host and every parent of it (a builder's or a directory's subdomain is the builder's).
  const problem = hostProblem(host);
  if (problem && problem !== "subdomain") return { domain: null, why: AT_HOST_WHY[/** @type {keyof typeof AT_HOST_WHY} */ (problem)] ?? notOne.why };
  const domain = getDomain(host);
  if (!domain || !AT_HOST.test(domain) || !clayValue(domain)) return notOne;
  return { domain, why: null };
}

/**
 * The top of a client's size bands, each band read as sizeParts reads it (no start: 1; an end under its start: no
 * end); null when there is nothing to keep to: no bands, or a band with no upper end.
 *
 * @param {unknown} bands  the client's lists' employee_bands
 * @returns {number | null}
 */
export function sizeTopOf(bands) {
  /** @type {number | null} */
  let top = null;
  for (const b of Array.isArray(bands) ? bands : []) {
    const start = Number.isInteger(b?.start) && b.start >= 1 ? b.start : 1;
    const end = Number.isInteger(b?.end) && b.end >= start ? b.end : null;
    if (end === null) return null;
    top = top === null ? end : Math.max(top, end);
  }
  return top;
}

/**
 * Run 2's size cap at `top` employees, on the job's company, judged by Clay's size bucket (check issue 7: a company
 * Clay gives a bucket but no employee count is never lost for want of the count). A company with no size is kept;
 * every bucket wholly under the top is sizeConjunct's own form (the bands from 1 to the top: never the client's lower
 * end); the bucket the top falls inside, when it falls inside one, counts with its employee count at most the top or
 * not known. Null: no cap.
 *
 * @param {number | null} top
 * @returns {string | null}
 */
function sizeCap(top) {
  if (!Number.isInteger(top) || /** @type {number} */ (top) < 1) return null;
  const t = /** @type {number} */ (top);
  const inside = CLAY_COMPANY_SIZES.find((s) => s.start <= t && (s.end === null || s.end > t)) ?? null;
  if (!inside) return sizeConjunct([{ start: 1, end: t }], true, "company.");
  const whole = CLAY_COMPANY_SIZES.filter((s) => s.end !== null && s.end <= t).map((s) => `"${s.value}"`);
  const ors = ["company.company_size is_null"];
  if (whole.length) ors.push(`company.company_size in ${listOf(whole)}`);
  ors.push(`(company.company_size = "${inside.value}" and (company.estimated_employee_count is_null or company.estimated_employee_count <= ${t}))`);
  return `(${ors.join(" or ")})`;
}

/**
 * Where a run-2 person lives (location_country, location_state): each country with the client's states there, or the
 * whole country, as run 1's places are written (personPredicate): one country alone, or an or of them, parenthesized.
 * Null for none.
 *
 * @param {AtPlace[]} places
 * @returns {string | null}
 */
function livesIn(places) {
  if (!places.length) return null;
  const country = (/** @type {AtPlace} */ p) => /** @type {string} */ (clayValue(p.country));
  if (places.every((p) => !p.states)) {
    return places.length === 1 ? `location_country = ${country(places[0])}` : `location_country in ${listOf(places.map(country))}`;
  }
  const ors = places.map((p) =>
    p.states ? `location_country = ${country(p)} and location_state in ${listOf(p.states.map((s) => /** @type {string} */ (clayValue(s))))}` : `location_country = ${country(p)}`
  );
  return ors.length === 1 ? `(${ors[0]})` : `(${ors.map((x) => `(${x})`).join(" or ")})`;
}

/** Where run 2's people live, in words: "Texas, Oklahoma (United States)", "Canada". */
const placesWords = (/** @type {AtPlace[]} */ places) => places.map((p) => (p.states ? `${p.states.join(", ")} (${p.country})` : p.country));

/**
 * A run-2 query's text (T3): where the person lives, then the role's block, which holds the company list (quoted
 * registrable domains) beside the titles, so both are the same job; the standard keywords (quoted) on the headline and
 * about; one person a company. Never a company filter outside the job's block.
 *
 * @param {{ places: AtPlace[], titleMode: string, excludeTitles: string[], seniority: string[], typesOut: string[], sizeTop: number | null }} p
 * @param {AtRole} r
 * @param {string[]} ids  quoted domains
 * @param {string[]} std  quoted standard keywords
 */
function atText(p, r, ids, std) {
  const quoted = (/** @type {string[]} */ arr) => listOf(arr.map((v) => /** @type {string} */ (clayValue(v))));
  const conj = [];
  const guard = livesIn(p.places);
  if (guard) conj.push(guard);
  const inner = [
    "is_current = true",
    `${AT_COMPANIES_FIELD} in ${listOf(ids)}`,
    r.titles.length ? `job_title ${TITLE_OP[/** @type {keyof typeof TITLE_OP} */ (p.titleMode)] ?? TITLE_OP.SMART} ${quoted(r.titles)}` : null,
    p.excludeTitles.length ? `not (job_title contains ${quoted(p.excludeTitles)})` : null,
    p.seniority.length ? `seniority in ${quoted(p.seniority)}` : null,
    p.typesOut.length ? `(company.company_type is_null or company.company_type not_in ${quoted(p.typesOut)})` : null,
    sizeCap(p.sizeTop),
  ].filter(Boolean);
  conj.push(`experiences.any(\n    ${inner.join(BLOCK_JOIN)}\n  )`);
  if (std.length) {
    conj.push(`(headline is_null or not (headline contains ${listOf(std)}))`);
    conj.push(`(about is_null or not (about contains ${listOf(std)}))`);
  }
  return `${textOf("people", conj)}\nlimit 1 by clay_company_id`;
}

/**
 * Run 2's parts as a query is built from them, checked once more: a value Clay can't take is never sent, a place whose
 * states are all gone is left out rather than widened to its whole country, and each role once (atCompaniesQueries
 * and atCompaniesPiece build from the same).
 *
 * @param {AtCompaniesParts} parts
 */
function atChecked(parts) {
  const p = {
    titleMode: parts.titleMode === "STRICT" ? "STRICT" : parts.titleMode === "WORD" ? "WORD" : "SMART",
    excludeTitles: cleanValues(parts.excludeTitles),
    seniority: cleanValues(parts.seniority),
    typesOut: cleanValues(parts.typesOut),
    sizeTop: Number.isInteger(parts.sizeTop) && /** @type {number} */ (parts.sizeTop) >= 1 ? parts.sizeTop : null,
    places: /** @type {AtPlace[]} */ (
      parts.places
        .filter((x) => clayValue(x?.country) && isClayPersonCountry(clean(x.country)))
        .map((x) => ({ country: clean(x.country), states: Array.isArray(x.states) ? cleanValues(x.states) : null }))
        .filter((x) => x.states === null || x.states.length)
    ),
  };
  const std = cleanValues(parts.standard).map((k) => /** @type {string} */ (clayValue(k)));
  /** @type {AtRole[]} */
  const roles = [];
  for (const r of parts.roles) {
    const key = clean(r?.role);
    if (key && !roles.some((x) => x.role === key)) roles.push({ role: key, label: clean(r?.label) || key, titles: cleanValues(r?.titles) });
  }
  return { p, std, roles };
}

/**
 * A batch's query with no held address: the role's block holding the companies (quoted), and as many of the standard
 * keywords (quoted) as fit within `limit` beside them.
 *
 * @param {ReturnType<typeof atChecked>["p"]} p
 * @param {AtRole} r
 * @param {string[]} ids  quoted domains
 * @param {string[]} std  quoted standard keywords
 * @param {number} limit
 */
function atBase(p, r, ids, std, limit) {
  const textAt = (/** @type {number} */ m) => atText(p, r, ids, std.slice(0, m));
  let lo = 0;
  let hi = std.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textAt(mid).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { base: textAt(lo), keywords: lo };
}

/**
 * What run 2's queries are built from, kept on its pull: the people plan's roles and titles (run 1's order), title
 * match, titles left out and seniority, the company types left out (Government Agency only), the top of the client's
 * sizes, the standard keywords; where the people may live, from the client's rules (fix 11: its countries in Clay's
 * names, else its places' countries; each kept to the client's own states unless its places hold the country whole
 * or it has no places, or the state guard is off; check issue 7: per country); run 2's own longest query
 * (at_companies.query_chars, 12,000 unless set: never run 1's) and companies a query (at_companies.batch_ids, 100
 * unless set, at most 500), and the held addresses a query (clay_search.exclude_max). Run 1's own blockers (no
 * places, its queries too long) are not run 2's: run 2's are no titles or seniority, no country, and, given the
 * resolver's settings, the starter keywords not loaded for a client with no row of its own (the resolver's keyword
 * blocker, which a run-2 pull's after-pull check depends on as much as run 1's).
 *
 * A country of the client's with none of its places in it is left out when it has places (no company there is
 * inside its area, and run 2 asks only about companies inside it), and so is a place whose state the lead database
 * doesn't know; both are listed in notSent with why.
 *
 * @param {any} peoplePlan  the client's people plan (peopleQueryPlan's, as clayPlan makes it)
 * @param {any} targeting  the client's rules (client_targeting: countries, include_locations), or null
 * @param {{ countryName: Map<string, string>, stateName: Map<string, string> }} geo
 * @param {any} settings  settingsFrom()'s value (its clay_search is read), or that clay_search
 * @param {{ tag?: string | null, effective?: any }} [opts]
 *   effective: the resolver's people settings (linkedinSettingsFor), for the keyword blocker
 * @returns {AtCompaniesParts}
 */
export function atCompaniesParts(peoplePlan, targeting, geo, settings, { tag = null, effective = null } = {}) {
  const sent = peoplePlan?.sent;
  if (!sent || !Array.isArray(sent.roles)) throw new Error("atCompaniesParts needs the client's people plan (peopleQueryPlan)");
  const cs = settings?.clay_search ?? settings ?? {};
  const at = cs?.at_companies ?? {};
  const who = clean(tag ?? effective?.tag ?? targeting?.client_tag) || "The client";
  /** @type {string[]} */
  const blockers = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {Array<{ field: string, value: string, why: string }>} */
  const notSent = [];

  // Run 2's own longest query and companies a query (the probe's numbers unless set), never run 1's query_chars.
  const queryChars = atQueryChars(at?.query_chars);
  const em = Number(cs?.exclude_max ?? peoplePlan.excludeMax ?? EXCLUDE_MAX);
  const excludeMax = Number.isFinite(em) ? Math.max(0, Math.floor(em)) : EXCLUDE_MAX;
  const bi = Number(at?.batch_ids);
  const batchIds = Number.isInteger(bi) && bi >= 1 && bi <= AT_BATCH_IDS_MAX ? bi : AT_COMPANIES_BATCH_IDS;
  const stateGuard = at?.state_guard !== false;

  // The roles, in the order run 1 reads them, and the rest of the job's block.
  const titleMode = sent.titleMode === "STRICT" ? "STRICT" : sent.titleMode === "WORD" ? "WORD" : "SMART";
  /** @type {AtRole[]} */
  const roles = [];
  for (const r of sent.roles) {
    const role = clean(r?.role);
    const titles = cleanValues(r?.titles);
    if (!role || !titles.length || roles.some((x) => x.role === role)) continue;
    roles.push({ role, label: clean(r?.label) || ROLE_WORDS[/** @type {keyof typeof ROLE_WORDS} */ (role)] || role, titles });
  }
  const excludeTitles = cleanValues(sent.excludeTitles);
  const seniority = cleanValues(sent.seniority);
  if (!roles.length && seniority.length) roles.push({ role: "all", label: ROLE_WORDS.all, titles: [] });
  if (!roles.length) blockers.push(`${who}'s lists for people have no job titles or seniority Clay can be asked for, so run 2 would reach everyone at its companies.`);
  const typesOut = AT_COMPANIES_TYPES_LEFT_OUT.filter((t) => CLAY_COMPANY_TYPES.includes(t));
  const sizeTop = sizeTopOf(peoplePlan.lists?.value?.employee_bands);
  const standard = cleanValues(peoplePlan.keywords?.standard);

  // Where the people may live: the client's rules' countries, else its places' countries.
  const isEntry = (/** @type {unknown} */ v) => v !== null && typeof v === "object" && !Array.isArray(v);
  /** @type {any[]} */
  const includes = (Array.isArray(targeting?.include_locations) ? targeting.include_locations : []).filter(isEntry);
  const nameOf = (/** @type {string} */ cc) => {
    const n = geo?.countryName?.get(cc) ?? null;
    return n && isClayPersonCountry(n) && clayValue(n) ? n : null;
  };
  const notCountry = (/** @type {string} */ cc) => {
    const named = geo?.countryName?.get(cc);
    return named ? `${named} is not one of Clay's countries for where a person lives` : `${cc} is not a supported country`;
  };
  /** @type {string[]} */
  const codes = [];
  for (const c of Array.isArray(targeting?.countries) ? targeting.countries : []) {
    const cc = clean(c).toUpperCase();
    if (!cc || codes.includes(cc)) continue;
    if (nameOf(cc)) codes.push(cc);
    else notSent.push({ field: "countries", value: cc, why: notCountry(cc) });
  }
  /** @type {"targeting" | "places" | null} */
  let countriesFrom = codes.length ? "targeting" : null;
  if (!codes.length) {
    for (const e of includes) {
      const cc = clean(e.country).toUpperCase();
      if (!cc || codes.includes(cc)) continue;
      if (nameOf(cc)) codes.push(cc);
      else if (!notSent.some((n) => n.field === "countries" && n.value === cc)) notSent.push({ field: "countries", value: cc, why: notCountry(cc) });
    }
    if (codes.length) countriesFrom = "places";
  }
  // Each country's own states (a city's place counts as its state), or the whole country.
  /** @type {Map<string, { whole: boolean, states: string[], unknown: number }>} */
  const byCountry = new Map(codes.map((cc) => [cc, { whole: false, states: /** @type {string[]} */ ([]), unknown: 0 }]));
  for (const e of includes) {
    const cc = clean(e.country).toUpperCase();
    const slot = byCountry.get(cc);
    if (!slot) continue; // a place in none of the client's countries: nothing there is inside its area
    const sc = clean(e.state).toUpperCase();
    if (!sc) {
      slot.whole = true;
      continue;
    }
    const state = geo?.stateName?.get(`${cc}|${sc}`) ?? null;
    if (!state || !clayValue(state)) {
      slot.unknown++;
      notSent.push({ field: "places", value: JSON.stringify(e), why: `${sc} is not a state of ${nameOf(cc)} the lead database knows` });
      continue;
    }
    if (!slot.states.includes(state)) slot.states.push(state);
  }
  /** @type {AtPlace[]} */
  const places = [];
  for (const cc of codes) {
    const country = /** @type {string} */ (nameOf(cc));
    const slot = /** @type {{ whole: boolean, states: string[], unknown: number }} */ (byCountry.get(cc));
    if (!includes.length) {
      places.push({ country, states: null }); // the rules list no places: every place in its countries counts
      continue;
    }
    if (!slot.whole && !slot.states.length) {
      notSent.push({
        field: "countries",
        value: country,
        why: slot.unknown
          ? `none of ${who}'s places in ${country} names a state the lead database knows, so no company there is inside its area`
          : `none of ${who}'s places is in ${country}, so no company there is inside its area`,
      });
      continue;
    }
    places.push({ country, states: slot.whole || !stateGuard ? null : slot.states });
  }
  if (!places.length) {
    blockers.push(`${who}'s rules name no country Clay can be asked for (neither its countries nor its places' countries), so run 2 would reach people anywhere. Add the client's countries in its rules.`);
  }
  if (effective && !effective.row && effective.starter?.loaded === false) {
    blockers.push(`${who} has no LinkedIn people settings of its own, and the starter keyword list is not loaded yet, so run 2 would leave out nothing beyond the standard keywords. Save this client's own keywords on the AI Ark tab, or load the starter list first.`);
  }

  if (!blockers.length) {
    notes.push(
      `Run 2 asks Clay about ${who}'s companies that have no good lead yet, by their domain, ${roles.length > 1 ? `one role at a time in run 1's order (${roles.map((r) => r.label).join(", ")})` : "in one role"}, at most ${fmt(batchIds)} companies a query, and keeps one person a company.`
    );
    notes.push(
      "Each query names its companies inside the job it asks for, beside the role's titles, so a person is found only where they hold the title now. Clay names that job's company but not its domain, so each person is matched back to the company asked about by its name."
    );
    notes.push(
      `Where the people live: ${placesWords(places).join("; ")}. The countries are ${countriesFrom === "targeting" ? "the client's rules' countries" : "its places' countries (its rules list no countries)"}; ${stateGuard ? "each is kept to the client's own states unless its places hold the whole country" : "the state guard is off (the Clay searches settings), so every state of them counts"}. A person is placed at the office of the company asked about.`
    );
    notes.push(
      sizeTop !== null
        ? `Companies of at most ${fmt(sizeTop)} employees by Clay's size (the top of the client's sizes, not its lower end; a company Clay gives no size is kept).`
        : "Companies of any size: the client's sizes have no upper end."
    );
    notes.push(
      "Left out compared with run 1: the person's city, the client's industries, its keywords to find and the employer keyword exclusions, since these companies already passed the client's rules. Every keyword is still checked after the pull on each person's company. Government agencies are left out; a company labelled Self Employed is not."
    );
  }
  return {
    template: AT_COMPANIES_TEMPLATE,
    roles,
    titleMode,
    excludeTitles,
    seniority,
    typesOut,
    sizeTop,
    standard,
    countries: places.map((p) => p.country),
    countriesFrom,
    places,
    stateGuard,
    perCompany: 1,
    queryChars,
    batchIds,
    excludeMax,
    notSent,
    blockers,
    notes,
  };
}

/**
 * Companies packed into batches, in order: each batch's list (its quoted domains and the ", " between them) at most
 * `cap` characters and at most `batchIds` identifiers. A domain longer than the cap gets a batch of its own when the
 * query still fits the limit with it (`fixed`: the query's length with an empty list); one that doesn't fit even
 * alone is too long. Nothing here ever drops the company list: it is in every query's text (the job's block), never
 * added by withHeld.
 *
 * @param {string[]} quoted  the domains as clayValue quotes them, in order
 * @param {{ fixed: number, cap: number, limit: number, batchIds: number }} p
 * @returns {{ batchOf: number[], batches: number, tooLong: number[] }}  batchOf: each domain's batch (0, 1, ...), -1 when too long
 */
export function packCompanies(quoted, { fixed, cap, limit, batchIds }) {
  /** @type {number[]} */
  const batchOf = [];
  /** @type {number[]} */
  const tooLong = [];
  let b = -1;
  let used = 0;
  let n = 0;
  let closed = true;
  quoted.forEach((q, i) => {
    const len = q.length;
    if (fixed + len > limit) {
      batchOf.push(-1);
      tooLong.push(i);
      return;
    }
    if (!closed && n < batchIds && used + 2 + len <= cap) {
      used += 2 + len;
      n++;
      batchOf.push(b);
      return;
    }
    b++;
    used = len;
    n = 1;
    closed = len > cap; // longer than the cap alone: a batch of its own
    batchOf.push(b);
  });
  return { batchOf, batches: b + 1, tooLong };
}

/**
 * Run 2's queries for these companies (atCompaniesFor's, in its order): one for each role and batch. Given a role,
 * that role's only, for every company given (one whose round has asked that role already is left out); given none,
 * every role in the client's order (the plan's estimate), each company from its own next role on (a resuming
 * company's `role`, else the first its `roles_done` lacks): each company once a role. The companies asked are the most
 * whose batches, over every role still to ask (the given one and those after it), fit the queries the pull has left,
 * at most `size` of them; the rest wait for the next pull. The company list's share of a query grows from 60% to 80%,
 * then all of the room, only to fit. Every query is T3 (the companies inside the job's block, beside the titles), at
 * most the longest query, holds at most batch_ids companies, and at most AT_INLINE_IDS_MAX identifiers in all (its
 * companies and its held addresses); the held addresses give way first, then the keywords, never the companies.
 *
 * Each company is sent by its registrable domain (a subdomain host found nobody at Clay); a web address that is not a
 * domain, or is a host companies.mjs never lets through (an IP, a directory, a website builder, a link page), is left
 * out; the same row given twice is asked once; and two rows given with one registrable domain are both left out (the
 * shared-domain rule: a parent, a franchise or a portal, whose people can't be told apart by company).
 *
 * @param {{ parts: AtCompaniesParts, role?: string | null, rows: AtCompanyRow[],
 *           held?: string[] | ((batch: { role: string, batch: number, rows: number[], domains: string[] }) => string[]),
 *           queryChars?: number, batchIds?: number, excludeMax?: number, queriesLeft?: number, size?: number | null }} p
 *   held: LinkedIn addresses to leave out, newest first: one list for every batch, or each batch's own (as heldPeopleAt
 *   reads them; the engine, which reads them per batch, may also add them after, with withHeld on each base, keeping
 *   to AT_INLINE_IDS_MAX less the batch's companies); queryChars, batchIds and excludeMax: the parts' unless given;
 *   queriesLeft: the queries the pull may still add (a pull holds QUERIES_MAX); size: at most this many companies
 *   (null: no limit)
 * @returns {{ queries: AtCompaniesQuery[], asked: number[], waiting: number[], left: Array<{ row_id: number, domain: string, why: string }>,
 *             blockers: string[], notes: string[], share: number | null, queriesNeeded: number }}
 *   asked: the companies in the queries; waiting: those past the size or the queries left (the next pull); left: rows
 *   that can't be asked (not a domain, a host never sent, listed twice, a shared registrable domain, too long beside
 *   the role's filters, the role asked already), each with the web address it was given; queriesNeeded: the queries
 *   the asked companies need over every role still to ask
 */
export function atCompaniesQueries({ parts, role = null, rows, held = [], queryChars, batchIds, excludeMax, queriesLeft = QUERIES_MAX, size = null }) {
  if (!parts || !Array.isArray(parts.roles) || !Array.isArray(parts.places)) throw new Error("atCompaniesQueries needs run 2's parts (atCompaniesParts)");
  /** @type {Array<{ row_id: number, domain: string, why: string }>} */
  const left = [];
  /** @type {Array<{ row_id: number, host: string, domain: string, q: string, role: string | null, done: Set<string> }>} */
  const valid = [];
  // Each row given, in order, with the registrable domain it would be sent by or why it can't be; then the rows that
  // share one registrable domain are all left out (the shared-domain rule), and the rest are asked.
  /** @type {Array<{ id: number, host: string, domain: string | null, why: string | null, r: any }>} */
  const given = [];
  const seenRows = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    const id = Number(r?.row_id);
    const host = typeof r?.domain === "string" ? r.domain.trim().toLowerCase() : "";
    if (!Number.isSafeInteger(id) || id < 1) {
      given.push({ id, host, domain: null, why: "not a Companies row", r });
      continue;
    }
    const sent = atDomainOf(host);
    if (!sent.domain) given.push({ id, host, domain: null, why: sent.why, r });
    else if (seenRows.has(id)) given.push({ id, host, domain: null, why: "listed twice", r });
    else {
      seenRows.add(id);
      given.push({ id, host, domain: sent.domain, why: null, r });
    }
  }
  /** @type {Map<string, number>} */
  const holders = new Map();
  for (const g of given) if (g.domain) holders.set(g.domain, (holders.get(g.domain) ?? 0) + 1);
  for (const g of given) {
    const why = g.why ?? ((holders.get(/** @type {string} */ (g.domain)) ?? 0) > 1
      ? "its registrable domain is another company's given too (a parent, a franchise or a portal: the shared-domain rule)"
      : null);
    if (why || !g.domain) {
      left.push({ row_id: g.id, domain: g.host, why: why ?? "not a domain Clay's company filter can take" });
      continue;
    }
    const done = new Set((Array.isArray(g.r?.roles_done) ? g.r.roles_done : []).filter((/** @type {unknown} */ x) => typeof x === "string"));
    valid.push({ row_id: g.id, host: g.host, domain: g.domain, q: `"${g.domain}"`, role: typeof g.r?.role === "string" ? g.r.role : null, done });
  }
  const none = (/** @type {string[]} */ blockers) => ({ queries: [], asked: [], waiting: valid.map((c) => c.row_id), left, blockers, notes: [], share: null, queriesNeeded: 0 });
  if (parts.blockers?.length) return none([...parts.blockers]);

  const limit = atQueryChars(queryChars ?? parts.queryChars);
  const bi = Math.floor(Number(batchIds ?? parts.batchIds));
  const idsMax = Number.isInteger(bi) && bi >= 1 ? Math.min(bi, AT_BATCH_IDS_MAX) : AT_COMPANIES_BATCH_IDS;
  const em = Number(excludeMax ?? parts.excludeMax);
  const max = Number.isFinite(em) ? Math.max(0, Math.floor(em)) : EXCLUDE_MAX;
  const room = Math.max(0, Math.floor(Number(queriesLeft) || 0));

  const { p, std, roles } = atChecked(parts);
  if (!p.places.length) return none(["Run 2's places hold no country Clay can be asked for, so nothing was asked."]);
  if (!roles.length || (roles.some((r) => !r.titles.length) && !p.seniority.length)) {
    return none(["Run 2 has a role with no job titles and no seniority Clay can be asked for, so it would reach everyone at its companies."]);
  }
  const from = role == null ? 0 : roles.findIndex((r) => r.role === clean(role));
  if (from < 0) return none([`Run 2 has no role "${clean(role)}" now (the client's titles changed since the pull began), so it can't ask it.`]);
  const remaining = roles.slice(from);

  // Each company's first role (an index into roles): the one asked, given one; else its own next role.
  /** @type {Array<{ row_id: number, host: string, domain: string, q: string, start: number }>} */
  const ok = [];
  for (const c of valid) {
    let start = from;
    if (role != null) {
      if (c.done.has(roles[from].role)) {
        left.push({ row_id: c.row_id, domain: c.host, why: `its round has asked the role "${roles[from].label}" already` });
        continue;
      }
    } else {
      const own = c.role !== null ? roles.findIndex((r) => r.role === c.role) : -1;
      start = own >= 0 ? own : roles.findIndex((r) => !c.done.has(r.role));
      if (start < 0) {
        left.push({ row_id: c.row_id, domain: c.host, why: "its round has asked every role already" });
        continue;
      }
    }
    ok.push({ row_id: c.row_id, host: c.host, domain: c.domain, q: c.q, start });
  }

  // A role whose block leaves no room for even one company blocks run 2.
  const fixedOf = remaining.map((r) => atText(p, r, [], []).length);
  const shortest = ok.length ? Math.min(...ok.map((c) => c.q.length)) : `"a.co"`.length;
  const tooLong = remaining.filter((r, jj) => fixedOf[jj] + shortest > limit);
  if (tooLong.length) {
    return none(tooLong.map((r) =>
      `The filters alone for the role "${r.label}" are longer than run 2's longest query (${fmt(limit)} characters) with even one company, so run 2 can't ask Clay. Fewer titles or titles left out, or a longer run-2 query in the settings (Clay searches), would fit.`
    ));
  }
  const worst = Math.max(...fixedOf);
  const most = size == null ? Infinity : Math.max(0, Math.floor(Number(size) || 0));
  /** @type {typeof ok} */
  const usable = [];
  /** @type {typeof ok} */
  const overSize = [];
  for (const c of ok) {
    if (worst + c.q.length > limit) left.push({ row_id: c.row_id, domain: c.host, why: "its domain is too long to ask beside the role's filters" });
    else if (usable.length < most) usable.push(c);
    else overSize.push(c);
  }

  // Each remaining role's batches at a share of the room: at[jj][i] is usable[i]'s batch (from 0) in remaining[jj],
  // -1 when that role is not asked of it (it resumes past it). Batches are in the companies' order, so the first k
  // companies' batches are each role's first ones.
  const packAt = (/** @type {number} */ share) =>
    remaining.map((r, jj) => {
      const j = from + jj;
      const fixed = fixedOf[jj];
      const members = usable.map((c, i) => (c.start <= j ? i : -1)).filter((i) => i >= 0);
      const packed = packCompanies(members.map((i) => usable[i].q), { fixed, cap: Math.floor((limit - fixed) * share), limit, batchIds: idsMax });
      /** @type {number[]} */
      const of = new Array(usable.length).fill(-1);
      members.forEach((i, n) => {
        of[i] = packed.batchOf[n];
      });
      return of;
    });
  // The queries the first k companies need, over every remaining role.
  const neededOf = (/** @type {number[][]} */ at) => {
    const tops = at.map((of) => {
      let m = -1;
      return of.map((b) => (m = Math.max(m, b)));
    });
    return (/** @type {number} */ k) => (k ? tops.reduce((n, t) => n + t[k - 1] + 1, 0) : 0);
  };
  // The smallest share of the room that fits every company in the queries left (else the most companies that fit).
  /** @type {{ share: number, at: number[][], needed: (k: number) => number, k: number } | null} */
  let best = null;
  for (const share of AT_SHARES) {
    const at = packAt(share);
    const needed = neededOf(at);
    let k = 0;
    while (k < usable.length && needed(k + 1) <= room) k++;
    if (!best || k > best.k) best = { share, at, needed, k };
    if (k === usable.length) break;
  }
  const k = best?.k ?? 0;
  if (usable.length && !k) {
    return none([`There is no room for run 2's queries: the pull can add ${fmt(room)} more, and each company is asked by up to ${fmt(remaining.length)} role${remaining.length === 1 ? "" : "s"}.`]);
  }
  const askedRows = usable.slice(0, k);
  const waitingRows = [...usable.slice(k), ...overSize];

  /** @type {AtCompaniesQuery[]} */
  const queries = [];
  /** @type {number | null} */
  let fewestKeywords = null;
  const where = placesWords(p.places);
  const asking = role == null ? remaining.map((_, jj) => jj) : [0];
  for (const jj of asking) {
    const r = remaining[jj];
    const of = /** @type {number[][]} */ (best?.at ?? [])[jj] ?? [];
    /** @type {Array<typeof ok>} */
    const groups = [];
    askedRows.forEach((c, i) => {
      if (of[i] >= 0) (groups[of[i]] ??= []).push(c);
    });
    let n = 0;
    for (const g of groups) {
      if (!g?.length) continue;
      n++;
      const ids = g.map((c) => c.q);
      // As many standard keywords as fit beside the companies (the held addresses come after them).
      const { base, keywords: lo } = atBase(p, r, ids, std, limit);
      const batch = { role: r.role, batch: n, rows: g.map((c) => c.row_id), domains: g.map((c) => c.domain) };
      const offered = typeof held === "function" ? held(batch) : held;
      // Clay takes at most AT_INLINE_IDS_MAX identifiers in a query: the companies' and the held addresses' together.
      const heldMax = Math.max(0, Math.min(max, AT_INLINE_IDS_MAX - ids.length));
      const h = withHeld(base, Array.isArray(offered) ? offered : [], { limit, max: heldMax, fn: PEOPLE_EXCLUDE_FN });
      queries.push({ ...batch, base, text: h.text, chars: h.text.length, keywords: lo, held: h.held, titles: r.titles.length, places: where });
      if (fewestKeywords === null || lo < fewestKeywords) fewestKeywords = lo;
    }
  }

  const notes = [];
  if (overSize.length) {
    notes.push(`${fmt(overSize.length)} more ${overSize.length === 1 ? "company is" : "companies are"} past the pull's size (${fmt(most)}), so ${overSize.length === 1 ? "it waits" : "they wait"} for the next pull.`);
  }
  const outOfRoom = usable.length - k;
  if (outOfRoom > 0) {
    notes.push(`${fmt(outOfRoom)} ${outOfRoom === 1 ? "company waits" : "companies wait"} for the next pull: asked by every role still to come, ${outOfRoom === 1 ? "it" : "they"} would need more queries than the pull can add (${fmt(room)}).`);
  }
  const byParent = askedRows.filter((c) => c.host !== c.domain).length;
  if (byParent) {
    notes.push(`${fmt(byParent)} ${byParent === 1 ? "company is" : "companies are"} asked about by ${byParent === 1 ? "its" : "their"} registrable domain: Clay finds nobody at a subdomain or www. address.`);
  }
  if (best && best.share > AT_SHARES[0] && queries.length) {
    notes.push(`The companies take up to ${Math.round(best.share * 100)}% of each query's room so that they fit in the queries the pull can add; fewer keywords and held addresses fit beside them.`);
  }
  if (fewestKeywords !== null && fewestKeywords < std.length) {
    notes.push(`${fmt(std.length - fewestKeywords)} of the ${fmt(std.length)} standard keywords did not fit beside the companies in ${queries.length === 1 ? "the query" : "every query"} (${fmt(limit)} characters at most); every keyword is still checked after the pull.`);
  }
  return {
    queries,
    asked: askedRows.map((c) => c.row_id),
    waiting: waitingRows.map((c) => c.row_id),
    left,
    blockers: [],
    notes,
    share: queries.length ? best?.share ?? null : null,
    queriesNeeded: best ? best.needed(k) : 0,
  };
}

/**
 * The query for part of a batch: the same T3 text atCompaniesQueries writes for a batch, for the role given and these
 * domains (registrable, as the batch sent them), with as many standard keywords as fit and no held address (the caller
 * adds those with withHeld). The engine asks it when Clay refused a run-2 query and the batch is split in two (runs.mjs).
 * Null when the parts hold no such role, no place Clay can take or a role with neither titles nor seniority, a domain
 * is not one a batch could hold, or the query is longer than run 2's longest even with no keyword. Pure.
 *
 * @param {{ parts: AtCompaniesParts, role: string, domains: string[] }} p
 * @returns {{ base: string, keywords: number, titles: number, places: string[] } | null}
 */
export function atCompaniesPiece({ parts, role, domains }) {
  if (!parts || !Array.isArray(parts.roles) || !Array.isArray(parts.places)) return null;
  const list = Array.isArray(domains) ? domains.map((d) => (typeof d === "string" ? d.trim().toLowerCase() : "")) : [];
  if (!list.length || list.some((d) => !AT_HOST.test(d) || !clayValue(d))) return null;
  const { p, std, roles } = atChecked(parts);
  const r = roles.find((x) => x.role === clean(role));
  if (!r || !p.places.length || (!r.titles.length && !p.seniority.length)) return null;
  const limit = atQueryChars(parts.queryChars);
  const b = atBase(p, r, list.map((d) => `"${d}"`), std, limit);
  return b.base.length <= limit ? { ...b, titles: r.titles.length, places: placesWords(p.places) } : null;
}
