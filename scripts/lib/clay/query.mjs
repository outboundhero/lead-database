// The Clay queries of a client's Clay search, written from its lists (Clay's
// query language, the reference kept with the plan; values from ./fields.mjs).
// Pure: the caller reads the parts (linkedinSettingsFor, the geo names, the
// held identifiers) and stores what comes out on the pull.
//
// Where the lists come from (the default decided 2026-12-14, CLAUDE.md "Clay
// search"): the client's own Clay lists for the kind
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

import { clayFiltersOf } from "../aiark/clay-lists.mjs";
import { CLEANING_DEFAULTS, condensePhrases } from "../aiark/filters.mjs";
import { NOT_SEARCHED_FIX } from "../aiark/linkedin-settings.mjs";
import { CLAY_COMPANY_TYPES, clayIndustriesFor, clayIndustry, COMPANY_TYPES_LEFT_OUT, isClayCountry, sizeParts } from "./fields.mjs";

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
 * Clay's list; the state's full name); a place Clay can't be asked for goes
 * to `notSent` with why.
 *
 * @param {Array<{ country: string, state?: string, city?: string }>} entries
 * @param {{ countryName: Map<string, string>, stateName: Map<string, string> }} geo
 */
export function placeUnits(entries, geo) {
  /** @type {Array<{ country: string, state?: string, cities?: string[] }>} */
  const units = [];
  const notSent = [];
  const byKey = new Map();
  for (const e of entries ?? []) {
    const cc = clean(e?.country).toUpperCase();
    const country = geo.countryName.get(cc) ?? null;
    if (!country || !isClayCountry(country)) {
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
  // A query with no where yet takes the identifiers as its where.
  const joined = text.includes("\nwhere ") ? `${text}${JOIN}${fn}(${listOf(kept)})` : `${text}\nwhere ${fn}(${listOf(kept)})`;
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
