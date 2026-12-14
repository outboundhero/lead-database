// What a Clay search's records become in our tables: a company record's input
// cells on the client's Companies (pipeline) table (Find Companies from
// LinkedIn (Clay)), and the keys the dedupe reads (domain, LinkedIn address,
// company key).
//
// A Clay company record (Clay's OpenAPI spec, PublicApiCompanySearchResult;
// every field may be null): clay_company_id, name, size (text), type, domain,
// country, industry, location (one text: Clay gives no separate city or
// state), description, linkedin_url, annual_revenue,
// total_funding_amount_range_usd.
//
// Its row (key clay:<clay_company_id>):
//   company      name                      linkedin   linkedin_url
//   domain       the bare domain           website    https://<domain>
//   industry     industry                  employees  size
//   company_type type                      description (at most 2,000 characters)
//   offices      the head office, read from location and country: Clay's search
//                asked for the head office (is_headquarters), so it is the one
//                office, marked hq
//   office_count "1" (with a location)     hq_only    "true": the office check judges
//                                                     the head office alone, as asked
//   client_tag   the table's own tag       source     Find Companies from LinkedIn (Clay)
//   clay_id      clay_company_id           clay_run   the pull's id: the client's exclusion
//                                                     check reads the pull's keywords
//
// The location's format is not documented ("San Diego, California, United
// States" is assumed: city, state, country); the pilot reads real rows. A
// location the office check can't place reads "Can't tell" and is never listed.
//
// Plain JavaScript: the worker and the tests share it.

import { clip } from "./client.mjs";
import { CLAY_LABELS } from "./labels.mjs";
import { bareDomain } from "../enrich/domain.mjs";

/** The most characters of a company's description kept, as AI Ark's rows keep. */
export const DESCRIPTION_MAX = 2_000;
/** The most characters of one input cell. */
const CELL_MAX = 5_000;

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

/**
 * A LinkedIn address as the dedupe keys it: lower case, no scheme, no "www."
 * (nor a country subdomain such as "uk."), no trailing slash, query or
 * fragment. Null for anything that is not a LinkedIn address.
 *
 * @param {unknown} url
 * @returns {string | null}
 */
export function linkedinKey(url) {
  let s = text(url).toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z]+:\/\//, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  s = s.replace(/^(?:www|[a-z]{2})\./, "");
  if (!/^linkedin\.(?:com|example)\/[^\s/]+\/[^\s]+$/.test(s)) return null;
  return s.slice(0, 300);
}

/** A company's key across the role queries of a people pull: its domain, else its name (lower case, spaces collapsed). */
export function companyKey(domain, name) {
  const d = bareDomain(domain);
  if (d) return d;
  const n = text(name).toLowerCase();
  return n ? `name:${n.slice(0, 200)}` : null;
}

/** A Clay id as clay_records keeps it, or null. */
export function clayIdOf(v) {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : text(v);
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : null;
}

/**
 * A company's head office from Clay's one location text and its country:
 * "City, State, Country" (the country dropped when it is the record's
 * country), "City, State", or a single part, read as the state (a city with
 * no state can't be placed either way). Null when there is nothing.
 *
 * @param {unknown} location
 * @param {unknown} country
 * @returns {{ street: string, city: string, state: string, country: string, postal_code: string, hq: true } | null}
 */
export function headOfficeOf(location, country) {
  const c = text(country);
  const parts = text(location).split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1 && c && parts.at(-1)?.toLowerCase() === c.toLowerCase()) parts.pop();
  let city = "";
  let state = "";
  if (parts.length >= 2) {
    city = parts[0];
    state = parts[1];
  } else if (parts.length === 1) state = parts[0];
  if (!city && !state && !c) return null;
  return { street: "", city, state, country: c, postal_code: "", hq: true };
}

/**
 * The input cells of one Clay company record (every value text, empty ones
 * left out). `runId` is the pull's id (clay_run), `clientTag` the table's own
 * tag (C#9).
 *
 * @param {Record<string, any>} record
 * @param {{ runId: string, clientTag: string, source?: string }} opts
 * @returns {Record<string, string>}
 */
export function clayCompanyInputs(record, { runId, clientTag, source = CLAY_LABELS.companies }) {
  const r = record ?? {};
  const domain = bareDomain(r.domain) ?? "";
  const office = headOfficeOf(r.location, r.country);
  const out = {
    company: text(r.name),
    clay_id: clayIdOf(r.clay_company_id) ?? "",
    website: domain ? `https://${domain}` : "",
    domain,
    linkedin: text(r.linkedin_url),
    industry: text(r.industry),
    employees: text(r.size),
    company_type: text(r.type),
    description: clip(text(r.description), DESCRIPTION_MAX),
    offices: office ? JSON.stringify([office]) : "",
    office_count: office ? "1" : "",
    hq_only: "true",
    source: text(source),
    client_tag: text(clientTag),
    clay_run: text(runId),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v).map(([k, v]) => [k, clip(v.replace(/\u0000/g, ""), CELL_MAX)]));
}

/** Text a Clay company row is found by in the Clay tab's search box, until the worker adds what it found. */
export function companySearchText(inputs) {
  return clip([inputs.company, inputs.domain, inputs.website].filter(Boolean).join(" ").toLowerCase(), 2_000);
}

/** Text with no lone half of a surrogate pair and no NUL, which Postgres refuses inside jsonb. */
export function sane(v) {
  if (typeof v === "string") return v.toWellFormed().replace(/\u0000/g, "");
  if (Array.isArray(v)) return v.map(sane);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sane(x)]));
  return v;
}
