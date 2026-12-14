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
import { clayFiltersOf } from "../aiark/clay-lists.mjs";
import { CLEANING_DEFAULTS, condensePhrases } from "../aiark/filters.mjs";
import { NOT_SEARCHED_FIX } from "../aiark/linkedin-settings.mjs";
import { ROLE_ORDER, titlesByRole } from "../aiark/linkedin-requests.mjs";
import {
  CLAY_COMPANY_TYPES, clayIndustriesFor, clayIndustry, claySeniority, COMPANY_TYPES_LEFT_OUT, isClayCountry, isClayPersonCountry, sizeParts,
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
 * with why.
 *
 * @param {Array<{ country: string, state?: string, city?: string }>} entries
 * @param {{ countryName: Map<string, string>, stateName: Map<string, string> }} geo
 * @param {{ person?: boolean }} [opts]  person: the countries a person's location_country takes
 */
export function placeUnits(entries, geo, { person = false } = {}) {
  /** @type {Array<{ country: string, state?: string, cities?: string[] }>} */
  const units = [];
  const notSent = [];
  const byKey = new Map();
  const known = person ? isClayPersonCountry : isClayCountry;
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
    let u = byKey.get(`t|${cc}|${sc}`);
    if (!u) {
      u = { country, state, cities: [] };
      byKey.set(`t|${cc}|${sc}`, u);
      units.push(u);
    }
    if (!u.cities.includes(city)) u.cities.push(city);
  }
  // A whole country or state holds its own cities and states: those are not sent twice.
  const whole = (country, state = null) => units.some((u) => u.country === country && !u.cities && (state === null ? !u.state : !u.state || u.state === state));
  const kept = units.filter((u) => (u.cities ? !whole(u.country, u.state) : u.state ? !whole(u.country) : true));
  return { units: kept, notSent };
}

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
      u.cities ? `(state_or_province = ${clayValue(u.state)} and city in ${listOf(u.cities.map(clayValue))})` : `state_or_province = ${clayValue(u.state)}`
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
  const inc = placeUnits(search.include, geo);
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
    notes.push(`${fmt(search.replaced.length)} state or country ${search.replaced.length === 1 ? "place is" : "places are"} searched only where ${effective.tag}'s sending rules reach inside it.`);
  }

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
      u.cities ? `(location_state = ${clayValue(u.state)} and location_city in ${listOf(u.cities.map(clayValue))})` : `location_state = ${clayValue(u.state)}`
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
 *   keywords: { union: string[], inEveryQuery: string[], cut: string[], cannot: string[] },
 *   notSent: Array<{ field: string, value: string, why: string }>,
 *   blockers: string[], notes: string[], queryChars: number, excludeMax: number, heldOffered: number, perCompany: number, basesHash: string,
 * }}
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
  const inc = placeUnits(search.include, geo, { person: true });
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
    notes.push(`${fmt(search.replaced.length)} state or country ${search.replaced.length === 1 ? "place is" : "places are"} searched only where ${tag}'s sending rules reach inside it.`);
  }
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
    keywords: { union: [...(effective.keywords?.union ?? [])], inEveryQuery: inEvery, cut, cannot: kw.cannot },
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
