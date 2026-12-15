// A stand-in for Clay's Public API that never leaves the machine: demo Clay
// searches (CLAY_DEMO=1) and every test use it. It answers the four calls the
// client makes (./client.mjs) with the documented shapes and errors: GET /me,
// GET /credits/balance, POST /search/query-mode and POST
// /search/query-mode/{id}/run, plus the reference. Its records are made up:
// every web address is under the reserved ".example" domain, every LinkedIn
// address under linkedin.example, and the same query always gives the same
// records in the same order.
//
// What it keeps, in this process only (`transport.state`): the searches and
// how far each was read, the period's allowance (limit, used, reset), the most
// a call may ask for (500, or 50 for plan "small"), a search's own allowance,
// and every call made (method, path, body, and whether the key header was the
// expected one: never the key itself).
//
// Faults, for the tests: `state.faults` is a queue of
//   { on: "run" | "create" | "me" | "credits" | "any", ... } taken by the
// first call they match, each one of:
//   { status: 429, retryAfter: "3" }      a rate limit, Retry-After in seconds
//   { status: 500, billed: true }         a server error after billing: the page
//                                         is counted, not moved past (a retry
//                                         re-serves it)
//   { status: 500 }                       a server error before billing
//   { lost: true, billed: true }          no answer, the page counted, not moved past
//   { lost: true, advanced: true }        no answer, the page counted and gone
//   { malformed: true }                   a 200 with no list (the page counted and gone)
//   { status: 400 | 401 | 402 | 403 | 404, message }   that answer, with Clay's words
//   { echoKey: true }                     a 400 whose message quotes the key sent
// `state.omitPeriodQuota` leaves period_quota out of run answers (it is
// optional in Clay's spec).
//
// Run 2 ("Find People from LinkedIn (Clay): at its companies", query.mjs
// atCompaniesQueries): a people query that lists companies by company.domain
// in ("a", ...) inside the job's block (T3) finds at most one person at each
// listed company (limit 1 by clay_company_id), in the list's order, each in
// the query's first title. Its records have Clay's real shape, as the probe
// of 2026-12-15 (a pilot client's companies) saw it on all 39 people: the
// matched job names its company and title, where, a start month ("2021-03")
// and an empty end date (""), and carries NO company_domain and NO
// is_current, so a person can be matched back to the company asked about
// only by the company's name. What each company gives is `state.atVariants`
// (DEMO_AT_VARIANTS unless a test sets it), taken in turn down the list:
//   name          the company named as demoCompanyName names it (the name
//                 the tests give its Companies row)
//   name_variant  the same name as Clay may write it ("<name>, LLC"), which
//                 normalizeCompanyName reads as the name
//   other_name    Clay's own name for the company, one no listed company has
//                 (demoOtherCompanyName): the person can't be matched back (as
//                 2 of the probe's 4 T3 people)
//   abroad        named, the person living in another country
//   out_of_state  named, the person living in another state
//   past_job      named, the job ended (an end month): never sent by Clay
//                 for a query asking is_current = true, there for a test of
//                 the current-job check (not in DEMO_AT_VARIANTS)
//   nobody        nobody there
// The same company and title always give the same person. A person the query
// leaves out (clay.exclude_people_identifiers) is not given: the company gives
// its next person instead (it has DEMO_AT_PEOPLE for each title), or nobody
// once every one of them is left out, as Clay would. The stand-in reads no
// other condition of the query (the place, the size, the keywords). A list of
// companies outside the job's block (clay.filter_to_companies, which run 2
// never sends) is not read: such a query is answered as run 1's are.
//
// `state.atByDomain` (empty unless a test sets it) gives a company its own
// variant whatever its place in the list (a batch split in two, or asked again
// by its next role, keeps it): "<domain>|<title>" first (one role's answer),
// then "<domain>", then the list's turn as above.
//
// Any create whose query holds more than DEMO_INLINE_IDS_MAX inline
// identifiers (the quoted values of its identifier calls and of
// company.domain in, together) is refused with Clay's words, 400 "Maximum
// 1000 inline identifiers allowed." (the probe: 1,001 refused).
//
// `state.refuse` (empty unless a test sets it) holds standing refusals, never
// used up: each { on: "create" | "run", match, status?, message? } refuses
// every create (on "create"), or every first page of a search (on "run"; the
// probe saw a validation error on a run), whose query holds the text `match`
// (a quoted domain or title), with `status` (400 unless set) and `message` as
// Clay's words. Faults (above) are taken first.
//
// Plain JavaScript; it imports nothing of the client, so the client can import it.

import { createHash } from "node:crypto";

export const CLAY_DEMO_KEY = "clay-demo-key";
export const DEMO_WORKSPACE = Object.freeze({ id: "demo", name: "Demo workspace (made up)" });
/** The made-up key owner GET /me and GET /credits/balance answer with: their email must never be kept. */
export const DEMO_OWNER = Object.freeze({ id: "demo-user-1", name: "Demo Person", email: "demo.person@clay-demo.example" });

/**
 * The stand-in's allowance resets as a legacy paid plan's does: on the next
 * 1 January (UTC) after `now`. So it is always ahead of the clock the engine
 * reads, whatever today's date (an allowance whose reset has passed reads as
 * not known, quota.mjs readClayQuota).
 *
 * @param {number} [now]
 */
export function nextYearStart(now = Date.now()) {
  return new Date(Date.UTC(new Date(now).getUTCFullYear() + 1, 0, 1)).toISOString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash32 = (s) => createHash("sha256").update(String(s), "utf8").digest().readUInt32BE(0);

const FIRST = ["Avery", "Blake", "Casey", "Devon", "Emery", "Finley", "Harper", "Jordan", "Kendall", "Morgan", "Parker", "Quinn", "Riley", "Sage", "Taylor"];
const LAST = ["Abbott", "Barlow", "Carver", "Dalton", "Ellison", "Fowler", "Garrett", "Holloway", "Ingram", "Jennings", "Keller", "Lawson", "Mercer", "Norris"];
const SIZES = ["2-10 employees", "11-50 employees", "51-200 employees", "201-500 employees", "501-1,000 employees"];
const INDUSTRIES = ["Facilities Services", "Real Estate", "Hospitals and Health Care", "Manufacturing", "Education Administration Programs"];

/** The first quoted value after a field name in a query: job_title is_similar_to ("Office Manager") gives Office Manager. */
function firstValue(query, field) {
  const m = new RegExp(`${field}\\s+(?:is_similar_to|contains|in|=)\\s*\\(?\\s*"([^"]{1,80})"`, "i").exec(query);
  return m ? m[1] : null;
}

/** A place a query names: a city and a state, else made-up ones. */
function placeOf(query) {
  return {
    city: firstValue(query, "(?:location_city|city)") ?? "Springfield",
    state: firstValue(query, "(?:location_state|state_or_province)") ?? "Illinois",
    country: firstValue(query, "(?:location_country|country_name)") ?? "United States",
  };
}

function makeCompany(search, i) {
  const n = (search.seed + i) % 1_000_000;
  const slug = `demo-company-${n}`;
  const p = search.place;
  return {
    clay_company_id: 900_000_000 + n,
    name: `Demo Company ${n}`,
    size: SIZES[n % SIZES.length],
    type: "Privately Held",
    domain: `${slug}.clay-demo.example`,
    country: p.country,
    industry: search.industry ?? INDUSTRIES[n % INDUSTRIES.length],
    location: `${p.city}, ${p.state}, ${p.country}`,
    description: `A made-up company in ${p.city} for demo Clay searches.`,
    linkedin_url: `https://linkedin.example/company/${slug}`,
    annual_revenue: "$1M-$10M",
    total_funding_amount_range_usd: null,
  };
}

function makePerson(search, i) {
  const n = (search.seed + i) % 1_000_000;
  const first = FIRST[n % FIRST.length];
  const last = LAST[Math.floor(n / FIRST.length) % LAST.length];
  const co = Math.floor(n / 3); // three people a company
  const p = search.place;
  return {
    clay_profile_id: 700_000_000 + n,
    name: `${first} ${last}`,
    first_name: first,
    last_name: last,
    linkedin_url: `https://linkedin.example/in/demo-person-${n}`,
    location: { name: `${p.city}, ${p.state}, ${p.country}`, city: p.city, state_or_province: p.state },
    matched_experiences: [
      {
        company: `Demo Company ${co}`,
        title: search.title ?? "Facilities Manager",
        location: `${p.city}, ${p.state}`,
        start_date: "2021-03-01",
        end_date: null,
        company_domain: `demo-company-${co}.clay-demo.example`,
        is_current: true,
      },
    ],
  };
}

/** What the person at each company a run-2 query lists looks like, in turn down the list (`state.atVariants`). */
export const DEMO_AT_VARIANTS = Object.freeze([
  "name", "name_variant", "name", "other_name", "name", "abroad", "name", "out_of_state", "name", "nobody",
]);
/** Every variant the stand-in knows. */
const AT_VARIANTS = new Set(["name", "name_variant", "other_name", "abroad", "out_of_state", "past_job", "nobody"]);
/** The people the stand-in has at a listed company for one title: the first not left out is the one given. */
export const DEMO_AT_PEOPLE = 3;
/** The most inline identifiers a query may hold before the stand-in refuses it, as Clay does. */
export const DEMO_INLINE_IDS_MAX = 1000;

/** The made-up name the stand-in gives the company at a domain: its first label's words, capitalized ("made-up-co-7.x.example": "Made Up Co 7"). */
export function demoCompanyName(domain) {
  const words = String(domain ?? "").toLowerCase().split(".")[0].split(/[^a-z0-9]+/).filter(Boolean);
  return words.length ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") : "Demo Company";
}

/** The made-up number of the k-th person (from 0) the stand-in has at a listed company for a title. */
const atNumber = (domain, title, k) => hash32(k ? `${domain}|${title}|${k}` : `${domain}|${title}`) % 1_000_000;
/** That person's LinkedIn address. */
export const demoAtPersonUrl = (n) => `https://linkedin.example/in/demo-at-person-${n}`;
/**
 * The k-th person (from 0) the stand-in has at a listed company for a title (the query's first title): their Clay id,
 * LinkedIn address and name, as a run-2 answer gives them (for the tests).
 *
 * @param {string} domain
 * @param {string} title
 * @param {number} [k]
 */
export function demoAtPerson(domain, title, k = 0) {
  const n = atNumber(String(domain).toLowerCase(), title, k);
  return { clay_profile_id: 720_000_000 + n, linkedin_url: demoAtPersonUrl(n), name: `${FIRST[n % FIRST.length]} ${LAST[Math.floor(n / FIRST.length) % LAST.length]}` };
}
/** A LinkedIn address as a key: lower case, no scheme, no www., nothing after the path, no trailing slash. */
const urlKey = (u) => String(u ?? "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").replace(/[?#].*$/, "").replace(/\/+$/, "");

/**
 * The quoted values of a list in a query (the first match of `re`, its list the first group: a call's fn((...)), or
 * an in (...)), in order and once each, lower case; null when it has none.
 */
function listedIn(query, re) {
  const m = re.exec(query);
  if (!m) return null;
  const out = [];
  for (const v of m[1].matchAll(/"([^"]*)"/g)) {
    const d = v[1].trim().toLowerCase();
    if (d && !out.includes(d)) out.push(d);
  }
  return out.length ? out : null;
}

/**
 * The companies a people query lists: company.domain in ("a", ...) inside the job's block (run 2's T3). Null when it
 * lists none (run 1's queries; a list outside the job's block is not read).
 */
const listedCompanies = (query) => listedIn(query, /experiences\.any\([^]*?\bcompany\.domain\s+in\s+\(([^()]*)\)/i);

/** How many inline identifiers a query holds: the quoted values of its identifier calls and of company.domain in. */
function inlineIds(query) {
  let n = 0;
  for (const m of query.matchAll(/clay\.\w+_(?:identifiers|companies)\(\(([^()]*)\)\)|company\.domain\s+in\s+\(([^()]*)\)/gi)) {
    n += ((m[1] ?? m[2]).match(/"[^"]*"/g) ?? []).length;
  }
  return n;
}

/** The LinkedIn addresses a people query leaves out (clay.exclude_people_identifiers), as keys. */
const leftOutPeople = (query) => new Set((listedIn(query, /clay\.exclude_people_identifiers\(\(([^()]*)\)\)/i) ?? []).map(urlKey));

/**
 * A run-2 query's companies that have someone, in the list's order: each listed company's variant (its own in
 * `byDomain`, "<domain>|<title>" then "<domain>", else the list's turn in `turns`), and the first of its people for the
 * title the query does not leave out (none: nobody there).
 *
 * @param {string} query
 * @param {string} title
 * @param {readonly string[]} turns
 * @param {Record<string, string>} [byDomain]
 */
function atSlots(query, title, turns, byDomain = {}) {
  const listed = listedCompanies(query);
  if (!listed) return null;
  const out = leftOutPeople(query);
  /** @type {Array<{ domain: string, variant: string, n: number }>} */
  const slots = [];
  listed.forEach((domain, i) => {
    const own = byDomain[`${domain}|${title}`] ?? byDomain[domain];
    const variant = typeof own === "string" && AT_VARIANTS.has(own) ? own : turns[i % turns.length];
    if (variant === "nobody") return;
    for (let k = 0; k < DEMO_AT_PEOPLE; k++) {
      const n = atNumber(domain, title, k);
      if (!out.has(urlKey(demoAtPersonUrl(n)))) {
        slots.push({ domain, variant, n });
        return;
      }
    }
  });
  return slots;
}

/** The name Clay gives a company no listed company has (variant other_name). */
export const demoOtherCompanyName = (n) => `Clay Named Employer ${n}`;

/**
 * A person at a listed company (run 2): `slot` is the company, what it gives (a DEMO_AT_VARIANTS name) and who. In
 * Clay's real shape (the pilot probe): the matched job has its company's name, the title, where, a start month and an
 * empty end date (an end month for past_job), and no company_domain and no is_current.
 */
function makeAtPerson(search, slot) {
  const { domain, variant, n } = slot;
  const title = search.title ?? "Facilities Manager";
  const first = FIRST[n % FIRST.length];
  const last = LAST[Math.floor(n / FIRST.length) % LAST.length];
  const here = search.place;
  const place = variant === "abroad"
    ? (here.country === "Canada" ? { city: "Springfield", state: "Illinois", country: "United States" } : { city: "Toronto", state: "Ontario", country: "Canada" })
    : variant === "out_of_state"
      ? { city: "Elsewhere", state: here.state === "Ohio" ? "Nevada" : "Ohio", country: here.country }
      : here;
  const named = demoCompanyName(domain);
  const company = variant === "name_variant" ? `${named}, LLC` : variant === "other_name" ? demoOtherCompanyName(n) : named;
  const job = { company, title, location: `${place.city}, ${place.state}`, start_date: "2021-03", end_date: variant === "past_job" ? "2024-06" : "" };
  return {
    clay_profile_id: 720_000_000 + n,
    name: `${first} ${last}`,
    first_name: first,
    last_name: last,
    linkedin_url: demoAtPersonUrl(n),
    location: { name: `${place.city}, ${place.state}, ${place.country}`, city: place.city, state_or_province: place.state },
    matched_experiences: [job],
  };
}

const json = (status, body, headers = {}) => ({
  status,
  headers: new Headers({ "content-type": "application/json", ...headers }),
  text: body === undefined ? "" : JSON.stringify(body),
});
const noAnswer = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });

/**
 * The stand-in transport. Options set its starting state; the tests change
 * `transport.state` as they go.
 *
 * @param {{ key?: string, latencyMs?: number, plan?: "paid" | "small", periodLimit?: number, periodUsed?: number,
 *           resetsAt?: string, matches?: number, searchLimit?: number | null }} [opts]
 *   matches: what a search finds unless its query ends with "limit N"; searchLimit: a search's own allowance
 *   (null: the period's, as on paid plans; plan "small" makes it 50, as Free and Trial)
 */
export function createClayDemoTransport({
  key = CLAY_DEMO_KEY,
  latencyMs = 0,
  plan = "paid",
  periodLimit = 1_000_000,
  periodUsed = 0,
  resetsAt = nextYearStart(),
  matches = 250,
  searchLimit = null,
} = {}) {
  const state = {
    key,
    requestMax: plan === "small" ? 50 : 500,
    searchLimit: plan === "small" ? 50 : searchLimit,
    period: { limit: periodLimit, used: periodUsed, resets_at: resetsAt },
    matches,
    noAccess: false,
    omitPeriodQuota: false,
    /** What each company a run-2 query lists gives, in turn down the list (DEMO_AT_VARIANTS' names). @type {readonly string[]} */
    atVariants: DEMO_AT_VARIANTS,
    /** A company's own variant, whatever its place in the list: "<domain>|<title>", else "<domain>". @type {Record<string, string>} */
    atByDomain: {},
    /** @type {Array<Record<string, any>>} */
    faults: [],
    /**
     * Standing refusals (never used up): a create (on "create") or a search's first page (on "run") whose query holds
     * `match` is answered `status` (400) with `message`. @type {Array<{ on: "create" | "run", match: string, status?: number, message?: string }>}
     */
    refuse: [],
    /**
     * slots: a run-2 query's companies that have someone, in its list's order, with who (null for any other query).
     * @type {Map<string, { id: string, query: string, kind: "people" | "companies", seed: number, total: number, limited: boolean, served: number, title: string | null, industry: string | null, place: { city: string, state: string, country: string }, expired: boolean, slots: Array<{ domain: string, variant: string, n: number }> | null }>}
     */
    searches: new Map(),
    /** @type {Array<{ method: string, path: string, body: any, keyOk: boolean }>} */
    calls: [],
    made: 0,
    credits: { balance: 4321, action_execution_balance: 100 },
  };

  const periodQuota = () => ({
    limit: state.period.limit,
    used: state.period.used,
    remaining: Math.max(0, state.period.limit - state.period.used),
    resets_at: state.period.resets_at,
    display_message: "Made-up search result allowance for demo Clay searches.",
  });

  /** The fault the next call of this kind takes, if any. */
  function takeFault(op) {
    const i = state.faults.findIndex((f) => (f.on ?? "any") === op || (f.on ?? "any") === "any");
    return i >= 0 ? state.faults.splice(i, 1)[0] : null;
  }

  /** The standing refusal a query meets on this call ("create", or "run" for a search's first page), as an answer; null for none. */
  function refusalOf(op, query) {
    const rule = (Array.isArray(state.refuse) ? state.refuse : []).find(
      (r) => r && r.on === op && typeof r.match === "string" && r.match && typeof query === "string" && query.includes(r.match)
    );
    return rule ? json(rule.status ?? 400, { message: rule.message ?? "Made-up refusal", error: "validation_error" }) : null;
  }

  /** How many results a run call would return now, or the 402 it gets. */
  function servable(search, limit, clamp) {
    if (limit > state.requestMax) {
      return { refuse: json(402, { message: `This request would exceed your plan's per-request result limit of ${state.requestMax} results.` }) };
    }
    let n = Math.min(limit, Math.max(0, search.total - search.served));
    if (state.searchLimit !== null) {
      const left = Math.max(0, state.searchLimit - search.served);
      if (!clamp && limit > left && search.total - search.served > left) {
        return { refuse: json(402, { message: `This request would exceed the per-search result limit of ${state.searchLimit} results.` }) };
      }
      n = Math.min(n, left);
    }
    const remaining = Math.max(0, state.period.limit - state.period.used);
    if (n > remaining || (remaining === 0 && search.total > search.served)) {
      return {
        refuse: json(402, {
          message: `Your workspace has used its period result limit of ${state.period.limit.toLocaleString("en-US")} results. The limit resets at ${state.period.resets_at}.`,
        }),
      };
    }
    return { n };
  }

  function page(search, n, { advance = true } = {}) {
    const make = search.slots ? (s, i) => makeAtPerson(s, s.slots[i]) : search.kind === "people" ? makePerson : makeCompany;
    const data = Array.from({ length: n }, (_, i) => make(search, search.served + i));
    state.period.used += n;
    if (advance) search.served += n;
    return data;
  }

  async function transport({ method, url, headers, body }) {
    if (latencyMs > 0) await sleep(latencyMs);
    const u = new URL(url);
    const path = u.pathname.replace(/^\/public\/v0/, "");
    let parsed = null;
    try {
      parsed = body ? JSON.parse(body) : null;
    } catch {
      parsed = null;
    }
    const sent = headers?.["clay-api-key"];
    state.calls.push({ method, path, body: parsed, keyOk: sent === state.key });
    const op = method === "GET" && path === "/me" ? "me"
      : method === "GET" && path === "/credits/balance" ? "credits"
      : method === "POST" && path === "/search/query-mode" ? "create"
      : method === "POST" && /^\/search\/query-mode\/[^/]+\/run$/.test(path) ? "run"
      : "other";

    const fault = takeFault(op);
    const runSearch = op === "run" ? state.searches.get(decodeURIComponent(path.split("/")[3])) : null;
    if (fault) {
      if (fault.status === 429) return json(429, { message: "Too many requests" }, fault.retryAfter === undefined ? {} : { "retry-after": String(fault.retryAfter) });
      if (fault.echoKey) return json(400, { message: `Invalid request with key ${sent}` });
      if (fault.malformed) {
        if (runSearch) page(runSearch, Math.min(parsed?.limit ?? 20, Math.max(0, runSearch.total - runSearch.served)));
        return json(200, { ok: true });
      }
      if (fault.lost) {
        if (runSearch && (fault.billed || fault.advanced)) {
          page(runSearch, Math.min(parsed?.limit ?? 20, Math.max(0, runSearch.total - runSearch.served)), { advance: fault.advanced === true });
        }
        throw noAnswer();
      }
      if (fault.status >= 500) {
        if (runSearch && fault.billed) page(runSearch, Math.min(parsed?.limit ?? 20, Math.max(0, runSearch.total - runSearch.served)), { advance: false });
        return json(fault.status, { message: fault.message ?? "Upstream error: the semantic query service timed out" });
      }
      return json(fault.status ?? 400, { message: fault.message ?? "Made-up refusal" });
    }

    if (sent !== state.key) return json(401, { message: "Unauthorized: invalid or missing API key" });
    if (state.noAccess) return json(403, { message: "This key has no access to the workspace" });

    if (op === "me") {
      return json(200, { user: { ...DEMO_OWNER, role: "workspace-admin", cli_onboarded: false }, workspace: { ...DEMO_WORKSPACE } });
    }
    if (op === "credits") {
      return json(200, {
        balance: state.credits.balance,
        action_execution_balance: state.credits.action_execution_balance,
        display_message: "Made-up credit balance.",
        user: { ...DEMO_OWNER, limit: null, balance: null },
      });
    }
    if (method === "GET" && path === "/search/query-mode/reference") {
      return json(200, { sections: (u.searchParams.get("sections") ?? "").split(",").filter(Boolean), text: "Made-up reference." });
    }
    if (op === "create") {
      const query = typeof parsed?.query === "string" ? parsed.query.trim() : "";
      if (!query) return json(400, { message: "query must not be empty" });
      const kind = /^select\s+from\s+people\b/i.test(query) ? "people" : /^select\s+from\s+companies\b/i.test(query) ? "companies" : null;
      if (!kind) return json(400, { message: "Only people and companies select queries are supported" });
      if (/\bcount\s*\(/i.test(query)) return json(400, { message: "Count queries are not supported" });
      if (inlineIds(query) > DEMO_INLINE_IDS_MAX) return json(400, { message: `Maximum ${DEMO_INLINE_IDS_MAX} inline identifiers allowed.` });
      const refused = refusalOf("create", query);
      if (refused) return refused;
      const lim = /\blimit\s+(\d+)\s*$/i.exec(query);
      const id = `search_demo_${++state.made}`;
      const title = firstValue(query, "job_title");
      // A run-2 query: at most one person at each listed company, as its variant in turn says (none for "nobody"), the
      // first of its people the query doesn't leave out. Any other query: `matches` records, as before.
      const variants = (Array.isArray(state.atVariants) ? state.atVariants : []).filter((v) => AT_VARIANTS.has(v));
      const byDomain = state.atByDomain && typeof state.atByDomain === "object" ? state.atByDomain : {};
      const slots = kind === "people" ? atSlots(query, title ?? "Facilities Manager", variants.length ? variants : DEMO_AT_VARIANTS, byDomain) : null;
      const found = slots ? Math.min(slots.length, state.matches) : state.matches;
      state.searches.set(id, {
        id,
        query,
        kind,
        seed: hash32(query) % 500_000,
        total: lim ? Math.min(Number(lim[1]), found) : found,
        limited: Boolean(lim) && Number(lim[1]) <= found,
        served: 0,
        title,
        industry: firstValue(query, "industry"),
        place: placeOf(query),
        expired: false,
        slots,
      });
      return json(200, { search_id: id, source_type: kind });
    }
    if (op === "run") {
      const limit = parsed?.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json(400, { message: "limit must be an integer from 1 to 500" });
      if (!runSearch || runSearch.expired) return json(404, { message: "Search not found or expired" });
      const refused = runSearch.served === 0 ? refusalOf("run", runSearch.query) : null;
      if (refused) return refused;
      const p = servable(runSearch, limit, parsed?.clamp_to_search_limit === true);
      if (p.refuse) return p.refuse;
      const data = page(runSearch, /** @type {number} */ (p.n));
      const searchLeft = state.searchLimit === null ? null : Math.max(0, state.searchLimit - runSearch.served);
      const more = runSearch.served < runSearch.total && searchLeft !== 0;
      return json(200, {
        data,
        has_more: more,
        source_type: runSearch.kind,
        ...(more ? {} : { exhaustion_reason: runSearch.limited && runSearch.served >= runSearch.total ? "query_limit" : "no_more_results" }),
        ...(state.omitPeriodQuota ? {} : { period_quota: periodQuota() }),
        ...(state.searchLimit === null
          ? {}
          : { search_quota: { limit: state.searchLimit, used: runSearch.served, remaining: Math.max(0, state.searchLimit - runSearch.served) } }),
      });
    }
    return json(404, { message: "Not found" });
  }

  transport.state = state;
  /** Makes a search expire (its next run answers 404). */
  transport.expire = (id) => {
    const s = state.searches.get(id);
    if (s) s.expired = true;
  };
  return transport;
}
