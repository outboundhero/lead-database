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
// A Clay person record (PublicApiPersonSearchResult; every field may be null):
// clay_profile_id, name, first_name, last_name, linkedin_url, location {name
// ("New York, New York, United States"), city, state_or_province} (no country
// of its own: read from the last part of name when Clay lists it as one), and
// matched_experiences [{company, title, location, start_date, end_date,
// company_domain, is_current}]: only the jobs the query matched (the query asks
// for the current one inside experiences.any(is_current = true ...)). No
// clay_company_id, no company LinkedIn address, no email, no seniority. The
// pilot probe of 2026-12-15 saw neither company_domain nor is_current on any
// of its 39 people: Clay names the job's company by name only.
//
// Its People (pipeline) row (key clay:<clay_profile_id>, held until the people
// release queues it), Find People from LinkedIn (Clay):
//   find_people_from_linkedin_company_url  P#1, the person source object the
//                originals read, as sourceObject() builds it from an AI Ark
//                person (check issue 2): { name, last_name,
//                latest_experience_title and latest_experience_company (the
//                current matched job's), url (the LinkedIn address),
//                location_name, domain (the job's company domain) }. Filled, the
//                paid Current Employer step (P#27) never runs: its condition
//                asks for no latest_experience_company.
//   written_city, written_state   the person's own place (Clay matched it)
//   person_city, person_state, person_country   the same, the country from location.name
//   company_website  https://<the job's company domain>
//   company_row      the company row (the engine adds it: the client's row with
//                    that domain from any source, else one built from the job)
//   found_by clay, stage found ("No email yet" until a finder finds one),
//   track and rank (the people tracks, as AI Ark people get them),
//   person_first_name, person_last_name, source, person_clay_id, clay_run
//
// The company row built from a person's job (key clay-co:<company key>), free:
// company, domain, website, offices (the job's place and the person's own, any
// of them counts: no hq_only), source "Find People from LinkedIn (Clay): their
// company", client_tag, clay_run (the pull's keywords are checked on it too).
//
// Run 2, "Find People from LinkedIn (Clay): at its companies" (query.mjs
// atCompaniesQueries): a query asks about a batch of the client's own company
// rows by their domains (T3: inside the job's block, with is_current = true),
// and each person is matched back to one of them (matchedJobAt) before
// anything is written: by the job's domain or its registrable domain when Clay
// sends one, else (as the probe saw every time) by the company's name, as our
// exact copy of Clay's normalize-company-name reads it, and only when exactly
// one company of the batch matches. A job Clay sends with no is_current is
// current when the query asked for the current job (the probe: Clay sends none);
// one marked not current, or with an end date, never is. The person goes under
// that row, with no company row built, and their People row differs from run
// 1's in four inputs only (clayPersonInputs' overrides; D13, as AI Ark's
// LinkedIn people runs wrote theirs: aiark/linkedin-people.mjs linkedinCells):
//   written_city, written_state  the row's office inside the client's area (its
//                office cell, officePlaceOf: its city and its state's name), so
//                in_area judges the office and the lead gets its place; the
//                person's own place when the cell no longer says the office is
//                inside
//   P#1's job    the matched job at that row: its title and company, and the
//                row's domain (P#1's place stays the person's own)
//   company_website  https://<the row's domain>
//   source       Find People from LinkedIn (Clay): at its companies
// person_city, person_state and person_country stay the person's own, so
// someone living in another country is still Outside the client's area.
//
// Plain JavaScript: the worker and the tests share it.

import { getDomain } from "tldts";
import { clip } from "./client.mjs";
import { isClayPersonCountry } from "./fields.mjs";
import { CLAY_FOUND_BY, CLAY_LABELS } from "./labels.mjs";
import { normalizeCompanyName } from "../enrich/clay-tools.mjs";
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

// ── Find People from LinkedIn (Clay) ────────────────────────────────────────

/**
 * A LinkedIn address as an exclusion identifier for a people query, from its
 * key (linkedinKey): "https://www." and the key. Which identifiers
 * clay.exclude_people_identifiers takes is not documented; a profile address
 * is the likely one (the pilot checks).
 */
export const linkedinUrlOf = (key) => (key ? `https://www.${key}` : null);

/**
 * The job a person record was matched on: the first matched experience Clay
 * marks current, else the first with no end date, else the first. Null when
 * Clay matched none (the query always asks for the current job, so a
 * well-formed answer has one).
 *
 * @param {Record<string, any> | null | undefined} record
 * @returns {{ company: string, title: string, location: string, domain: string | null } | null}
 */
export function currentJob(record) {
  const jobs = (Array.isArray(record?.matched_experiences) ? record.matched_experiences : []).filter((j) => j && typeof j === "object");
  const job = jobs.find((j) => j.is_current === true) ?? jobs.find((j) => !text(j.end_date)) ?? jobs[0] ?? null;
  if (!job) return null;
  return { company: text(job.company), title: text(job.title), location: text(job.location), domain: bareDomain(job.company_domain) ?? null };
}

/**
 * The parts of a place's text: "City, State, Country", "City, State" or
 * "State" (the last part dropped as the country when Clay lists it as a
 * person's country). Every part trimmed; empty when there is none.
 */
function placeParts(value) {
  const parts = text(value).split(",").map((p) => p.trim()).filter(Boolean);
  const country = parts.length > 1 && isClayPersonCountry(parts.at(-1)) ? /** @type {string} */ (parts.pop()) : "";
  return { city: parts.length >= 2 ? parts[0] : "", state: parts.length >= 2 ? parts[1] : parts[0] ?? "", country };
}

/**
 * The person's own place: Clay's city and state_or_province, else read from
 * location.name, with the country from the last part of location.name (Clay's
 * person record has no country field: an inference the pilot checks).
 *
 * @param {Record<string, any> | null | undefined} record
 * @returns {{ city: string, state: string, country: string, name: string }}
 */
export function personPlaceOf(record) {
  const loc = record?.location && typeof record.location === "object" ? record.location : {};
  const name = text(loc.name);
  const parsed = placeParts(name);
  return {
    city: text(loc.city) || parsed.city,
    state: text(loc.state_or_province ?? loc.state) || parsed.state,
    country: parsed.country,
    name,
  };
}

/**
 * The person source object (P#1's place, the find_people_from_linkedin_company_url
 * input) from a Clay person record, in the shape sourceObject()
 * (people-template.mjs) gives an AI Ark person: every field text, "" when
 * Clay has none. The title, company and domain are the current matched job's,
 * or `job`'s when given (run 2: the job matched at the company asked about,
 * with that company's domain); the place is always the person's own.
 *
 * @param {Record<string, any> | null | undefined} record
 * @param {{ job?: { company: string, title: string, domain: string | null } | null }} [opts]
 * @returns {import("../enrich/people-template.mjs").PersonSource}
 */
export function personSourceObject(record, { job: given = undefined } = {}) {
  const r = record ?? {};
  const job = given === undefined ? currentJob(r) : given;
  const place = personPlaceOf(r);
  return {
    name: text(r.name) || [text(r.first_name), text(r.last_name)].filter(Boolean).join(" "),
    last_name: text(r.last_name),
    latest_experience_title: job?.title ?? "",
    latest_experience_company: job?.company ?? "",
    url: text(r.linkedin_url),
    location_name: place.name || [place.city, place.state, place.country].filter(Boolean).join(", "),
    domain: job?.domain ?? "",
  };
}

/** A person's name as the dedupe keys it: its words, lower case, one space apart. */
const nameWords = (v) => (text(v).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");

/**
 * A person's name key: the name's words with their company's key (companyKey),
 * so the same name at another company is another person. Null without either.
 */
export function nameKey(name, companyKeyValue) {
  const n = nameWords(name);
  return n && companyKeyValue ? `${n.slice(0, 200)}|${companyKeyValue}` : null;
}

/** A person's first and last name: Clay's, else the name split at its first space. */
function namesOf(r) {
  const full = text(r?.name);
  const first = text(r?.first_name) || (full.includes(" ") ? full.slice(0, full.indexOf(" ")) : full);
  const last = text(r?.last_name) || (full.includes(" ") ? full.slice(full.indexOf(" ") + 1) : "");
  return { first, last };
}

/**
 * The input cells of one Clay person's People (pipeline) row, all but
 * company_row (the engine adds the company row's id): the source object as a
 * JSON object, every other value text (empty ones left out).
 *
 * Run 2 gives three overrides (D13): `job`, the job P#1 holds instead of the
 * current matched job (matchedJobAt's, at the company asked about); `written`,
 * the written city and state instead of the person's own (the company's office
 * inside the client's area, officePlaceOf; null keeps the person's own);
 * `website`, company_website instead of the job's domain. person_city,
 * person_state, person_country and P#1's place stay the person's own.
 *
 * @param {Record<string, any>} record
 * @param {{ runId: string, clientTag: string, track?: string | null, rank?: number | null, source?: string,
 *           job?: { company: string, title: string, domain: string | null } | null, written?: { city: string, state: string } | null,
 *           website?: string | null }} opts
 * @returns {Record<string, any>}
 */
export function clayPersonInputs(record, {
  runId, clientTag, track = null, rank = null, source = CLAY_LABELS.people, job = undefined, written = null, website = null,
}) {
  const r = record ?? {};
  const so = sane(personSourceObject(r, { job }));
  const place = personPlaceOf(r);
  const { first, last } = namesOf(r);
  const out = {
    client_tag: text(clientTag),
    company_website: website != null ? text(website) : so.domain ? `https://${so.domain}` : "",
    written_city: written ? text(written.city) : place.city,
    written_state: written ? text(written.state) : place.state,
    found_by: CLAY_FOUND_BY,
    stage: "found",
    track: text(track),
    rank: Number.isInteger(rank) ? String(rank) : "",
    person_first_name: first,
    person_last_name: last,
    person_city: place.city,
    person_state: place.state,
    person_country: place.country,
    source: text(source),
    person_clay_id: clayIdOf(r.clay_profile_id) ?? "",
    clay_run: text(runId),
  };
  const cells = Object.fromEntries(Object.entries(out).filter(([, v]) => v).map(([k, v]) => [k, clip(String(v).replace(/\u0000/g, ""), CELL_MAX)]));
  return { find_people_from_linkedin_company_url: so, ...cells };
}

/** Text a Clay person's row is found by in the Clay tab's search box, until the worker adds what it found. */
export function personSearchText(inputs) {
  const so = inputs?.find_people_from_linkedin_company_url ?? {};
  return clip([so.name, so.latest_experience_title, so.latest_experience_company, inputs?.person_city, inputs?.person_state]
    .filter(Boolean).join(" ").toLowerCase(), 2_000);
}

/**
 * The company row built from a person's job (free), when the client's
 * Companies table has no row with its domain: the company's name and domain,
 * its website, and as offices the job's place and the person's own (any of
 * them counts for the client's area: no hq_only, as a LinkedIn person's
 * company on AI Ark), the source, the table's own tag and the pull's id.
 * Every value text, empty ones left out.
 *
 * @param {Record<string, any>} record  the person (their current matched job)
 * @param {{ runId: string, clientTag: string }} opts
 * @returns {Record<string, string>}
 */
export function personCompanyInputs(record, { runId, clientTag }) {
  const job = currentJob(record);
  const own = personPlaceOf(record);
  const at = placeParts(job?.location);
  const offices = [];
  const add = (p) => {
    if (!p.state && !p.city) return;
    const o = { street: "", city: p.city, state: p.state, country: p.country || own.country, postal_code: "", hq: false };
    if (!offices.some((x) => x.city.toLowerCase() === o.city.toLowerCase() && x.state.toLowerCase() === o.state.toLowerCase())) offices.push(o);
  };
  add(at);
  add(own);
  const domain = job?.domain ?? "";
  const out = {
    company: job?.company ?? "",
    website: domain ? `https://${domain}` : "",
    domain,
    offices: offices.length ? JSON.stringify(offices) : "",
    office_count: offices.length ? String(offices.length) : "",
    source: CLAY_LABELS.peopleCompanies,
    client_tag: text(clientTag),
    clay_run: text(runId),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v).map(([k, v]) => [k, clip(v.replace(/\u0000/g, ""), CELL_MAX)]));
}

/** The key of the company row built from a person's job: clay-co: and its company key (its domain, else name:<its name>). */
export const personCompanyRowKey = (companyKeyValue) => `clay-co:${companyKeyValue}`;

// ── Run 2: a person matched back to the company asked about ─────────────────

/**
 * @typedef {{ row_id: number, domain: string, name?: string | null }} AtTarget
 *   a company a run-2 query asked about: its Companies (pipeline) row, the domain Clay was sent, its name
 * @typedef {{ company: string, title: string, location: string, domain: string | null }} ClayJob
 */

/** The tiers a run-2 person is matched back by, in the order tried (fix 9). */
export const MATCH_TIERS = Object.freeze(["domain", "registrable", "name"]);
/**
 * Why a run-2 person matched none of the batch's companies (other_company): a job at one of them that is not current
 * (past_job), two or more of them (tie), or none of them (none).
 */
export const MATCH_MISSES = Object.freeze(["past_job", "tie", "none"]);

/**
 * Does a query ask Clay for the current job (is_current = true)? Every run-2
 * query does, inside the job's block beside its company list (T3, query.mjs
 * atText), so a job Clay answers it with is the current one even when Clay
 * leaves is_current out, as the probe saw it do for every person.
 *
 * @param {unknown} query  the query's text
 */
export const asksCurrentJob = (query) => typeof query === "string" && /\bis_current\s*=\s*true\b/.test(query);

/**
 * Is a matched experience a job the person has now? Never one with an end
 * date, nor one Clay marks anything but current (is_current false); one Clay
 * marks current is; one Clay doesn't mark (is_current missing, as the pilot
 * probe saw on every person) is current only when the query asked for the
 * current job (`askedCurrent`: asksCurrentJob of its text), so Clay matched it
 * as current.
 *
 * @param {Record<string, any> | null | undefined} job
 * @param {{ askedCurrent?: boolean }} [opts]
 */
export function isCurrentJob(job, { askedCurrent = false } = {}) {
  if (!job || typeof job !== "object") return false;
  if (text(job.end_date)) return false;
  if (job.is_current === true) return true;
  return job.is_current == null && askedCurrent === true;
}

/**
 * A company name as the name tier compares it: Clay's normalize-company-name
 * (clay-tools.mjs, our exact copy: one suffix cut, its quirks kept), then its
 * words, lower case, one space apart. "" for no name.
 *
 * @param {unknown} name
 */
export function companyNameWords(name) {
  const n = text(name);
  return n ? nameWords(normalizeCompanyName(n).normalized_name) : "";
}

/** A bare domain's registrable domain (the public suffix list, tldts), or null. */
const registrableOf = (domain) => (domain ? getDomain(domain) ?? null : null);

/**
 * The company a run-2 person was found at, and the job that places them there
 * (fix 9; the check's issue 5 and the pilot probe on the current job). Clay's
 * matched experiences are tried against the batch the query asked about, tier
 * by tier, the first that places them wins:
 *   domain       the job's company_domain is a batch company's domain;
 *   registrable  its registrable domain is a batch company's (a job at
 *                us.<domain>);
 *   name         its company name is a batch company's, both by
 *                companyNameWords (Clay's normalize-company-name, our exact
 *                copy): the only tier the probe saw, as Clay sent no
 *                company_domain for anyone.
 * Only a current job counts (isCurrentJob: `askedCurrent` when the query asked
 * for it, so a job Clay doesn't mark is current; never one with an end date or
 * marked not current), and a tier places the person only when exactly one
 * batch company matches it, over all of their current jobs: two or more is a
 * tie, refused (a looser tier never settles it). A person no current job
 * places is not written (other_company), why: past_job (a job at a batch
 * company that is not current: never written at a company they left), tie, or
 * none.
 *
 * The job returned is what P#1 holds: the matched job's title and company (the
 * batch company's name when Clay gives none) and the batch company's domain;
 * jobDomain is the job's own as Clay gave it (null when Clay sent none). A
 * batch company with no usable domain, or a row id given twice, is left out of
 * the batch.
 *
 * @param {Record<string, any> | null | undefined} record
 * @param {AtTarget[]} batch
 * @param {{ askedCurrent?: boolean }} [opts]  askedCurrent: the query asked for the current job (asksCurrentJob)
 * @returns {{ target: AtTarget, job: ClayJob, tier: "domain" | "registrable" | "name", jobDomain: string | null, why: null }
 *   | { target: null, job: null, tier: null, jobDomain: null, why: "past_job" | "tie" | "none" }}
 */
export function matchedJobAt(record, batch, { askedCurrent = false } = {}) {
  /** @param {"past_job" | "tie" | "none"} why */
  const miss = (why) => ({ target: null, job: null, tier: null, jobDomain: null, why });
  const jobs = (Array.isArray(record?.matched_experiences) ? record.matched_experiences : []).filter((j) => j && typeof j === "object");
  const ids = new Set();
  /** @type {Array<{ t: AtTarget, domain: string, reg: string | null, words: string }>} */
  const targets = [];
  for (const t of Array.isArray(batch) ? batch : []) {
    const id = Number(t?.row_id);
    const domain = bareDomain(t?.domain);
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id) || !domain) continue;
    ids.add(id);
    targets.push({ t, domain, reg: registrableOf(domain), words: companyNameWords(t.name) });
  }
  if (!targets.length || !jobs.length) return miss("none");
  const factsOf = (/** @type {Record<string, any>} */ j) => {
    const domain = bareDomain(j.company_domain);
    return { j, domain, reg: registrableOf(domain), words: companyNameWords(j.company) };
  };
  /** @type {Record<string, (f: ReturnType<typeof factsOf>, t: (typeof targets)[number]) => boolean>} */
  const meets = {
    domain: (f, t) => Boolean(f.domain) && f.domain === t.domain,
    registrable: (f, t) => Boolean(f.reg && t.reg) && f.reg === t.reg,
    name: (f, t) => Boolean(f.words && t.words) && f.words === t.words,
  };
  const now = (/** @type {Record<string, any>} */ j) => isCurrentJob(j, { askedCurrent });
  const current = jobs.filter(now).map(factsOf);
  for (const tier of MATCH_TIERS) {
    /** @type {Map<number, ReturnType<typeof factsOf>>} a batch company (its index) -> the first current job there */
    const hits = new Map();
    for (const f of current) targets.forEach((t, i) => {
      if (!hits.has(i) && meets[tier](f, t)) hits.set(i, f);
    });
    if (hits.size > 1) return miss("tie");
    if (hits.size === 1) {
      const [[i, f]] = [...hits];
      const t = targets[i];
      return {
        target: t.t, tier: /** @type {"domain" | "registrable" | "name"} */ (tier), jobDomain: f.domain, why: null,
        job: { company: text(f.j.company) || text(t.t.name), title: text(f.j.title), location: text(f.j.location), domain: t.domain },
      };
    }
  }
  const left = jobs.filter((j) => !now(j)).map(factsOf);
  return miss(left.some((f) => targets.some((t) => MATCH_TIERS.some((tier) => meets[tier](f, t)))) ? "past_job" : "none");
}

/**
 * Where a run-2 person is written (D13): the company's office inside the
 * client's area, from its office cell (client_office, company-actions.mjs:
 * { inside, office: { city, state, state_name, country, ... } }): its city, and
 * its state's name as the lead database has it (a code two countries share,
 * such as WA, is never read as the other country's), else the state code.
 * Null when the cell does not say the office is inside: the person keeps
 * their own place.
 *
 * @param {unknown} value  the office cell's value (an object, or its JSON text)
 * @returns {{ city: string, state: string } | null}
 */
export function officePlaceOf(value) {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || v.inside !== true || !v.office || typeof v.office !== "object") return null;
  const city = text(v.office.city);
  const state = text(v.office.state_name) || text(v.office.state);
  return city || state ? { city, state } : null;
}
