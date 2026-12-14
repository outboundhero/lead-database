// Each client's own Clay search lists (migration 147): the job titles, the
// title match, titles left out, seniority, company sizes, industries to find
// and to leave out, and people a company, as the client's Clay "Find people" or
// "Find companies" search held them. A client's LinkedIn searches send these to
// AI Ark in place of the standard filters (user, 2026-12-05: "load them", so a
// LinkedIn pull finds the people Clay did), and since P3 (2026-12-12) so do its
// AI Ark searches while it is on the "Clay lists in AI Ark searches" switch.
// Both come after a save on the AI Ark tab in the one list order
// (standard-filters.mjs); client_people_filters is never written from here.
//
//   rebuildClaySearch()  a search's settings from the normalized Clay copy
//                        (normalized.json, version 3), as its how_to_read says:
//                        the profile's settings, then the search's delta, then
//                        clay_form.fields. Lists are the base list's items minus
//                        "remove" (matched trimmed, case-folded, spaces
//                        collapsed) followed by "add"; "@name" is the client's
//                        own list; {from_size_split} takes the sizes of the
//                        size split's part that is this search.
//   clayFiltersFrom()    those settings in AI Ark's people-filter shape
//                        (cleanPeopleFilters), plus people_per_company. What AI
//                        Ark can't take is listed in not_sent with why, never
//                        dropped silently: an industry AI Ark has no value for
//                        (industries.mjs), a seniority it has no level for,
//                        Clay's job functions and keywords to find.
//   clayFiltersOf()      the stored value (client_linkedin_settings.clay_filters)
//                        checked, for the resolvers, with a version of the
//                        lists it sends; null when there is none.
//
// The copy is read from outside this public repo (the seed refuses a file
// inside it); this code holds no client data.
//
// Plain JavaScript: the seed, the resolvers, the routes and the tests share it.

import { createHash } from "node:crypto";
import { cleanPeopleFilters, SENIORITY } from "./filters.mjs";
import { aiarkIndustry } from "./industries.mjs";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clean = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const norm = (v) => clean(v).toLowerCase();
const TEXT_MAX = 300;

/** People a company: the range the settings sheet allows for LinkedIn people runs. */
export const PER_COMPANY_MIN = 1;
export const PER_COMPANY_MAX = 100;

/** Clay's company size bands (their labels, commas and spaces taken out) as AI Ark ranges. */
const SIZE_BANDS = Object.freeze({
  "1": [1, 1],
  "2-10": [2, 10],
  "11-50": [11, 50],
  "51-200": [51, 200],
  "201-500": [201, 500],
  "501-1000": [501, 1000],
  "1001-5000": [1001, 5000],
  "5001-10000": [5001, 10000],
  "10001+": [10001, null],
});
const bandKey = (label) => String(label ?? "").replace(/[\s,]/g, "");

/** Clay's seniority levels as AI Ark's (filters.mjs SENIORITY). A level not here is not sent. */
const SENIORITY_MAP = Object.freeze({
  founder: "founder", owner: "owner", partner: "partner", "c-suite": "c_suite", "c suite": "c_suite", cxo: "c_suite",
  vp: "vp", director: "director", head: "head", manager: "manager", senior: "senior", entry: "entry", intern: "intern",
});

/** The items of a named list of the copy (lists.<name>: an array, or { items }), or null. */
function namedList(json, name) {
  const l = json?.lists?.[name];
  if (Array.isArray(l)) return l;
  if (isObject(l) && Array.isArray(l.items)) return l.items;
  return null;
}

/** A client's own list of the copy (clients.<tag>.lists.<name>), or null. */
function clientList(json, tag, name) {
  const l = json?.clients?.[tag]?.lists?.[name];
  if (Array.isArray(l)) return l;
  if (isObject(l) && Array.isArray(l.items)) return l.items;
  return null;
}

/** Base items minus `remove` (normalized match), followed by `add`. */
function edit(base, { add = [], remove = [] } = {}) {
  const gone = new Set((Array.isArray(remove) ? remove : []).map(norm));
  return [...base.filter((x) => !gone.has(norm(x))), ...(Array.isArray(add) ? add : [])];
}

/** Finds a search of the copy by its Clay source id: the client it belongs to and the search. */
export function findClaySearch(json, sourceId) {
  if (!sourceId) return null;
  for (const [tag, c] of Object.entries(json?.clients ?? {})) {
    for (const s of Array.isArray(c?.searches) ? c.searches : []) if (s?.source_id === sourceId) return { tag, search: s };
  }
  return null;
}

/**
 * A search's settings as Clay held them, rebuilt from the copy. Lists come out
 * as arrays, unset values as null. `unresolved` names the fields whose list
 * the copy does not hold (left unset).
 *
 * @param {object} json  the normalized copy
 * @param {string} sourceId  the search's Clay source id
 * @returns {{ tag: string, kind: string, profile: string | null, settings: Record<string, unknown>, unresolved: string[] } | null}
 */
export function rebuildClaySearch(json, sourceId) {
  const found = findClaySearch(json, sourceId);
  if (!found) return null;
  const { tag, search } = found;
  const profile = isObject(json?.profiles?.[search.profile]) ? json.profiles[search.profile] : null;
  const base = isObject(profile?.settings) ? profile.settings : {};
  const delta = isObject(search.delta) ? search.delta : {};
  const unresolved = [];
  const listOf = (field, v) => {
    if (v == null) return null;
    if (isObject(v) && typeof v.base === "string") {
      const items = namedList(json, v.base);
      if (!items) unresolved.push(field);
      return items ? [...items] : null;
    }
    return v;
  };
  const settings = {};
  for (const [field, v] of Object.entries(base)) settings[field] = listOf(field, v);
  for (const [field, d] of Object.entries(delta)) {
    if (d === null) settings[field] = null;
    else if (typeof d === "string" && d.startsWith("@")) {
      const items = clientList(json, tag, d.slice(1));
      if (!items) unresolved.push(field);
      settings[field] = items ? [...items] : null;
    } else if (isObject(d) && d.from_size_split) {
      const part = (Array.isArray(search.size_split?.parts) ? search.size_split.parts : []).find((p) => p?.source_id === search.source_id);
      if (!part) unresolved.push(field);
      settings[field] = Array.isArray(part?.sizes) ? [...part.sizes] : null;
      for (const f of ["min_employees", "max_employees"]) if (part && Object.hasOwn(part, f)) settings[f] = part[f];
    } else if (isObject(d) && ("base" in d || "add" in d || "remove" in d)) {
      const name = typeof d.base === "string" ? d.base : isObject(base[field]) && typeof base[field].base === "string" ? base[field].base : null;
      const items = name ? namedList(json, name) : [];
      if (!items) unresolved.push(field);
      settings[field] = edit(items ?? [], d);
    } else settings[field] = d;
  }
  const form = isObject(search.clay_form?.fields) ? search.clay_form.fields : {};
  for (const [field, v] of Object.entries(form)) settings[field] = v;
  return { tag, kind: String(search.kind ?? ""), profile: typeof search.profile === "string" ? search.profile : null, settings, unresolved: [...new Set(unresolved)] };
}

/** Clay size labels (and an employee range) as AI Ark ranges, touching ones joined. */
export function bandsFrom(sizes, { min = null, max = null } = {}) {
  const notSent = [];
  let ranges = [];
  for (const label of Array.isArray(sizes) ? sizes : []) {
    const r = SIZE_BANDS[bandKey(label)];
    if (r) ranges.push([...r]);
    else notSent.push({ field: "sizes", value: clean(label), why: "not one of Clay's company size bands" });
  }
  const lo = Number.isInteger(min) && min >= 1 ? min : null;
  const hi = Number.isInteger(max) && max >= 1 ? max : null;
  if (!ranges.length && (lo !== null || hi !== null)) ranges = [[lo ?? 1, hi]];
  else if (lo !== null || hi !== null) {
    ranges = ranges
      .map(([a, b]) => [Math.max(a, lo ?? a), hi === null ? b : b === null ? hi : Math.min(b, hi)])
      .filter(([a, b]) => b === null || a <= b);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  const joined = [];
  for (const [a, b] of ranges) {
    const last = joined.at(-1);
    if (last && last[1] !== null && a <= last[1] + 1) last[1] = b === null ? null : Math.max(last[1], b);
    else if (last && last[1] === null) continue;
    else joined.push([a, b]);
  }
  return { bands: joined.map(([a, b]) => ({ start: a, ...(b !== null ? { end: b } : {}) })), notSent };
}

const texts = (v) => (Array.isArray(v) ? v.map(clean).filter(Boolean) : []);

/**
 * A rebuilt search's settings in the shape client_linkedin_settings.clay_filters
 * stores: AI Ark's people filters, people_per_company, and what was not sent
 * (not_sent) or sent under AI Ark's name for the same industry (renamed).
 * A companies search carries sizes and industries only.
 *
 * @param {Record<string, unknown>} settings  rebuildClaySearch().settings
 * @param {{ kind: "people" | "companies" }} opts
 */
export function clayFiltersFrom(settings, { kind }) {
  const s = isObject(settings) ? settings : {};
  const notSent = [];
  const renamed = [];
  const out = { titles: [], title_mode: "SMART", exclude_titles: [], seniority: [], departments: [], employee_bands: [], industries: [], exclude_industries: [] };
  let perCompany = null;
  if (kind === "people") {
    out.titles = texts(s.titles);
    // Clay's smart match (or none set, which Clay runs as smart) is AI Ark's SMART; "contain" a whole-word match.
    out.title_mode = s.title_exact_keyword_match === true ? "STRICT" : norm(s.title_mode) === "contain" ? "WORD" : "SMART";
    out.exclude_titles = texts(s.exclude_titles);
    for (const level of texts(s.seniority)) {
      const m = SENIORITY_MAP[norm(level)];
      if (m && SENIORITY.includes(m)) out.seniority.push(m);
      else notSent.push({ field: "seniority", value: level, why: "AI Ark has no seniority of this name" });
    }
    for (const f of texts(s.job_functions)) notSent.push({ field: "job_functions", value: f, why: "Clay's job functions are not carried over" });
    const n = Number(s.limit_per_company);
    if (Number.isInteger(n) && n >= PER_COMPANY_MIN && n <= PER_COMPANY_MAX) perCompany = n;
  }
  for (const k of texts(s.keywords_include)) notSent.push({ field: "keywords_include", value: k, why: "Clay's keywords to find are not carried over" });
  const sized = bandsFrom(s.sizes, { min: s.min_employees, max: s.max_employees });
  out.employee_bands = sized.bands;
  notSent.push(...sized.notSent);
  for (const [field, target] of [["industries_include", "industries"], ["industries_exclude", "exclude_industries"]]) {
    for (const name of texts(s[field])) {
      const m = aiarkIndustry(name);
      if (!m) {
        notSent.push({ field, value: name, why: "AI Ark has no industry of this name (it uses LinkedIn's broader industries)" });
        continue;
      }
      if (!out[target].includes(m.value)) out[target].push(m.value);
      if (m.how === "renamed") renamed.push({ field, from: name, to: m.value });
    }
  }
  const checked = cleanPeopleFilters(out);
  return { ...checked.value, people_per_company: perCompany, not_sent: notSent, renamed, ...(checked.errors.length ? { errors: checked.errors } : {}) };
}

/**
 * The stored Clay lists checked for the resolvers: AI Ark's people filters
 * (cleanPeopleFilters), people a company, and what was not sent or renamed.
 * Null when there are none. `version` names the lists a search sends (the
 * first 16 of the sha256 of the checked value, whose keys cleanPeopleFilters
 * always writes in one order, so jsonb's key order never changes it): an AI
 * Ark count or pull sends it back, and a seed write that changes the lists
 * changes it.
 *
 * @param {unknown} stored  client_linkedin_settings.clay_filters
 * @returns {{ value: ReturnType<typeof cleanPeopleFilters>["value"], peoplePerCompany: number | null,
 *   notSent: Array<{ field: string, value: string, why: string }>, renamed: Array<{ field: string, from: string, to: string }>,
 *   version: string } | null}
 */
export function clayFiltersOf(stored) {
  if (!isObject(stored)) return null;
  const { value } = cleanPeopleFilters(stored);
  const n = Number(stored.people_per_company);
  const one = (x, keys) => Object.fromEntries(keys.map((k) => [k, clean(x?.[k]).slice(0, TEXT_MAX)]));
  return {
    value,
    peoplePerCompany: Number.isInteger(n) && n >= PER_COMPANY_MIN && n <= PER_COMPANY_MAX ? n : null,
    notSent: (Array.isArray(stored.not_sent) ? stored.not_sent : []).filter(isObject).map((x) => one(x, ["field", "value", "why"])),
    renamed: (Array.isArray(stored.renamed) ? stored.renamed : []).filter(isObject).map((x) => one(x, ["field", "from", "to"])),
    version: createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16),
  };
}
