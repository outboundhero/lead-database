// A local stand-in for AnyAPI (C8), for the tests: a fetch handler the suites
// plug into their own globalThis.fetch stubs (test-support.mjs installNet,
// test-companies.mjs), as they stub OpenAI and Reoon, and that a spawned
// worker gets through WORKER_PRELOAD. Nothing here reaches a network, and
// nothing in it is a real company, page or key: every company is named with
// the marker Zqxfb, every page and address is made up (.example), and the key
// is a made-up one.
//
// What it accepts: POST https://api.getanyapi.com/v1/run/google.search and
// /v1/run/facebook.page_contact only (anything else: 404), with
// max_cost_usd in the query string (a lane priced above it is refused, with
// no charge: 402 max_cost_exceeded, the refusal no source fits the cap) and
// "authorization: Bearer <its key>" (else 401; its body never repeats the
// key unless echoKey asks it to, to prove the adapter cuts it out).
//
// Idempotency, as AnyAPI documents it: every idempotency-key is recorded; the
// same key while its first call runs answers 409 idempotency_in_progress, and
// afterwards the stored answer again with replayed: true, not billed again.
//
// Answers in AnyAPI's envelope as seen live on 2026-12-16: output.found,
// output.data.results[] ({ position, title, link, snippet, sourceName, ... })
// for a search, output.data.items[] ({ title, url, id, email, phone, website,
// address, category, ... }) for a page, not found as found: false, reason
// "not_found", costUsd 0; then costUsd, replayed, items, provider, source
// { id, name, kind } and resultId. The lanes' names here are made up.
//
// Faults, set per call (the nth call of an API, `times` in a row) or per
// page (pages[key].fault): any status with AnyAPI's code (400
// provider_rejected_request, 401, 402 insufficient_balance, 403, 409, 429
// lane_capacity_full with Retry-After, or with its own code and words, as
// for a spend limit, 502 provider_failure, 502 with
// payment.settlementState charged_undelivered), drop (ECONNRESET), timeout (a
// TimeoutError, as fetch throws one), each before the call runs or, with
// ran, after it ran and was billed (its answer kept for the key's replay),
// costUsd (a lane above the cap that answers anyway), and noSource (the
// refusal for no source within the cap).
//
// What it keeps (state): every request (api, query string, body, headers
// without the key, the idempotency key), the calls per API, what it billed,
// and each idempotency key's stored answer.

import { createHash } from "node:crypto";

export const ANYAPI_TEST_KEY = "zqxfb-anyapi-test-key-0000";
const HOST = "api.getanyapi.com";
const LANES = Object.freeze({
  search: Object.freeze({ id: "lane-search-a", name: "Search Lane A", kind: "brand", artworkKey: "" }),
  page: Object.freeze({ id: "lane-page-a", name: "Page Lane A", kind: "anonymous", artworkKey: "" }),
});

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const uuid = (s) => {
  const h = createHash("sha256").update(String(s)).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** A Facebook page link's key as the adapter's helpers make it (a slug lower case, or the page's number). */
export function standinPageKey(link) {
  try {
    const u = new URL(String(link));
    const first = u.pathname.split("/").filter(Boolean)[0] ?? "";
    if (first === "profile.php") return `id:${u.searchParams.get("id")}`;
    const id = /(?:^|-)(\d{6,})$/.exec(decodeURIComponent(first))?.[1];
    return id ? `id:${id}` : `slug:${decodeURIComponent(first).toLowerCase()}`;
  } catch {
    return "";
  }
}

/**
 * The made-up world most suites share: companies named with the marker Zqxfb in made-up towns, each with its search
 * results (the location's page, the brand page, another city's page, a directory link, a post under the page, a share
 * link) and pages (with an email, without one, with no address, at another address, a phone that matches).
 *
 * @returns {{ searches: Record<string, Array<{ title: string, link: string, snippet: string }>>, pages: Record<string, any> }}
 */
export function madeUpWorld() {
  const fb = (slug) => `https://www.facebook.com/${slug}/`;
  const searches = {
    // The location's page is the third result; the brand page and another city's come first, a directory, a post and a
    // share link around them.
    "zqxfb shine cleaning northfield il facebook": [
      { title: "Zqxfb Shine Cleaning | Facebook", link: fb("zqxfb.shine.brand"), snippet: "Zqxfb Shine Cleaning. 98,765 likes. Cleaning across the country." },
      { title: "Zqxfb Shine Cleaning - Southfield, IL | Facebook", link: fb("zqxfb.shine.southfield"), snippet: "Zqxfb Shine Cleaning in Southfield, Illinois." },
      { title: "Zqxfb Shine Cleaning - Northfield, IL | Facebook", link: fb("zqxfb.shine.northfield"), snippet: "Zqxfb Shine Cleaning, Northfield, IL. 512 likes." },
      { title: "Zqxfb Shine Cleaning - Listings", link: "https://listings.example/biz/zqxfb-shine-northfield", snippet: "Reviews and hours." },
      { title: "Zqxfb Shine Cleaning - Northfield, IL | Facebook", link: `${fb("zqxfb.shine.northfield")}posts/123456789`, snippet: "A post." },
      { title: "Share on Facebook", link: "https://www.facebook.com/sharer/sharer.php?u=https%3A%2F%2Flistings.example%2F", snippet: "" },
    ],
    // Only another city's page and the brand page: no page is chosen.
    "zqxfb harbor janitorial eastport il facebook": [
      { title: "Zqxfb Harbor Janitorial | Facebook", link: fb("zqxfb.harbor"), snippet: "Zqxfb Harbor Janitorial. Offices everywhere." },
      { title: "Zqxfb Harbor Janitorial - Westport, IL | Facebook", link: fb("zqxfb.harbor.westport"), snippet: "Westport, IL." },
    ],
    // The location's page, which shows no email.
    "zqxfb maple maids lakeview il facebook": [
      { title: "Zqxfb Maple Maids - Lakeview, IL | Facebook", link: fb("zqxfb.maple.lakeview"), snippet: "Zqxfb Maple Maids, Lakeview, IL." },
    ],
    // The location's page by its title, but its address is another city's.
    "zqxfb cedar care hillsdale il facebook": [
      { title: "Zqxfb Cedar Care - Hillsdale, IL | Facebook", link: fb("zqxfb.cedar.care"), snippet: "Zqxfb Cedar Care, Hillsdale, IL." },
    ],
    // A page whose name is another business's.
    "zqxfb birch office birchton il facebook": [
      { title: "Zqxfb Birch Office - Birchton, IL | Facebook", link: fb("zqxfb.birch.office"), snippet: "Birchton, IL." },
    ],
    // No results at all.
    "zqxfb quiet co stillwater il facebook": [],
  };
  const pages = {
    "slug:zqxfb.shine.northfield": {
      title: "Zqxfb Shine Cleaning - Northfield", email: "hello@zqxfb-shine.example", phone: "(217) 555-0142",
      address: "100 Main St, Northfield, IL 60093", website: "https://zqxfb-shine.example/", category: "Cleaning service",
    },
    "slug:zqxfb.shine.southfield": { title: "Zqxfb Shine Cleaning - Southfield", email: "south@zqxfb-shine.example", address: "9 Elm St, Southfield, IL 60094" },
    "slug:zqxfb.shine.brand": { title: "Zqxfb Shine Cleaning", email: "brand@zqxfb-shine.example", address: "" },
    "slug:zqxfb.maple.lakeview": { title: "Zqxfb Maple Maids", email: "", phone: "", address: "5 Lake Rd, Lakeview, IL 60095" },
    "slug:zqxfb.cedar.care": { title: "Zqxfb Cedar Care", email: "office@zqxfb-cedar.example", phone: "(217) 555-0177", address: "40 Oak Ave, Rivermouth, IL 60096" },
    "slug:zqxfb.birch.office": {
      title: "Zqxfb Unrelated Bakery", email: "bake@zqxfb-bakery.example", phone: "(217) 555-0199", address: "1 Birch St, Birchton, IL 60097",
      website: "https://zqxfb-bakery.example/",
    },
    // A Google Maps listing's own page: the right business, a freemail address, the row's phone.
    "slug:zqxfb.listing.page": { title: "Zqxfb Listing Cleaners", email: "zqxfb.listing@freemail.example", phone: "(217) 555-0100", address: "" },
    "slug:zqxfb.gone.page": { found: false },
    "slug:zqxfb.place.page": { refused: true },
  };
  return { searches, pages };
}

/**
 * The stand-in. fetch(input, init) answers a request to api.getanyapi.com (a Response, or a thrown fetch error for a
 * dropped connection or a timeout); any other host is not its business (null). prices: each lane's price (a search
 * $0.00044, a page read $0.0008 unless given). faults: [{ api: "search" | "page", nth, times = 1, status, code,
 * message, retryAfter, payment, costUsd, drop, timeout, ran, noSource, echoKey }].
 *
 * @param {{ key?: string, world?: { searches?: Record<string, any[]>, pages?: Record<string, any> }, prices?: { search?: number, page?: number },
 *           faults?: Array<Record<string, any>>, echoKey?: boolean }} [cfg]
 */
export function createAnyApiStandin(cfg = {}) {
  const key = cfg.key ?? ANYAPI_TEST_KEY;
  const world = { searches: { ...(cfg.world?.searches ?? {}) }, pages: { ...(cfg.world?.pages ?? {}) } };
  const prices = { search: cfg.prices?.search ?? 0.00044, page: cfg.prices?.page ?? 0.0008 };
  const state = {
    calls: { search: 0, page: 0, other: 0 },
    billed: 0,
    /** @type {Array<{ api: string, maxCost: string | null, body: any, headers: Record<string, string>, idem: string, status: number | string }>} */
    requests: [],
    /** @type {Map<string, { status: "running" | "done", response?: any, charged?: number, replays: number }>} */
    idem: new Map(),
    faults: [...(cfg.faults ?? [])],
  };
  const faultFor = (api, n) => state.faults.find((f) => f.api === api && n >= f.nth && n < f.nth + (f.times ?? 1)) ?? null;

  function searchOutput(query) {
    const list = world.searches[text(query).toLowerCase()] ?? [];
    const results = list.map((r, i) => ({
      currency: null, link: r.link, position: i + 1, price: null, publishedUtc: null, sitelinks: null, snippet: r.snippet ?? "",
      sourceName: "Made-up source", title: r.title,
    }));
    return { found: true, data: { aiOverview: "", nextCursor: "", peopleAlsoAsk: [], query: text(query), relatedSearches: [], results } };
  }

  function pageOutput(page) {
    const k = standinPageKey(page);
    const p = world.pages[k];
    if (!p || p.found === false) return { output: { found: false, data: null, reason: "not_found" }, cost: 0 };
    const item = {
      about: "", adLibraryPageId: "", adStatus: "", address: p.address ?? "", category: p.category ?? "", coverPhotoUrl: "", createdUtc: 0,
      email: p.email ?? "", followers: 120, id: p.id ?? String(100000000000 + (parseInt(createHash("sha256").update(k).digest("hex").slice(0, 8), 16) % 899999999)),
      image: "", links: [], phone: p.phone ?? "", priceRange: "", rating: "", services: "", title: p.title ?? "", url: page, website: p.website ?? "",
    };
    return { output: { found: true, data: { items: [item] } }, cost: p.price ?? prices.page };
  }

  async function fetch(input, init = {}) {
    const u = new URL(typeof input === "string" ? input : input.url);
    if (u.hostname !== HOST) return null;
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const presented = (headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const m = /^\/v1\/run\/(google\.search|facebook\.page_contact)$/.exec(u.pathname);
    const which = m ? (m[1] === "google.search" ? "search" : "page") : null;
    let body = null;
    try {
      body = init.body ? JSON.parse(init.body) : null;
    } catch {
      body = null;
    }
    const idem = headers["idempotency-key"] ?? "";
    const kept = { ...headers };
    delete kept.authorization;
    const req = { api: m?.[1] ?? u.pathname, maxCost: u.searchParams.get("max_cost_usd"), body, headers: kept, idem, status: /** @type {number | string} */ (0) };
    state.requests.push(req);
    if (!which || (init.method ?? "GET").toUpperCase() !== "POST") {
      state.calls.other++;
      req.status = 404;
      return json(404, { error: "unknown path", code: "not_found" });
    }
    const n = ++state.calls[which];
    const requestId = uuid(`${which}:${n}:${idem}`);
    const echo = cfg.echoKey ? ` (key ${presented})` : "";
    if (presented !== key) {
      req.status = 401;
      return json(401, { error: `Invalid API key${echo}`, code: "unauthorized", requestId });
    }
    const maxCost = Number(u.searchParams.get("max_cost_usd"));
    if (!u.searchParams.has("max_cost_usd") || !Number.isFinite(maxCost)) {
      req.status = 400;
      return json(400, { error: "max_cost_usd is required by this stand-in", code: "bad_request", requestId });
    }
    const prev = idem ? state.idem.get(idem) : null;
    if (prev?.status === "running") {
      req.status = 409;
      return json(409, { error: "A request with this Idempotency-Key is still running", code: "idempotency_in_progress", requestId });
    }
    if (prev?.status === "done") {
      prev.replays++;
      req.status = "replayed";
      return json(200, { ...prev.response, replayed: true });
    }
    const pageFault = which === "page" ? world.pages[standinPageKey(body?.page)]?.fault ?? null : null;
    const f = faultFor(which, n) ?? pageFault;
    if ((f?.drop || f?.timeout) && f.ran) {
      // The call ran and was billed; its answer is lost on the way back. The same key is replayed from now on.
      const ran = which === "search" ? { output: searchOutput(body?.query), cost: prices.search } : pageOutput(body?.page);
      const response = envelope(which, ran.output, ran.cost, requestId);
      if (idem) state.idem.set(idem, { status: "done", response, charged: response.costUsd, replays: 0 });
      state.billed = round6(state.billed + response.costUsd);
    }
    if (f?.drop) {
      req.status = "dropped";
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }
    if (f?.timeout) {
      req.status = "timeout";
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }
    const keyEcho = f?.echoKey ? ` (key ${presented})` : echo;
    // The answer this call would give, priced at its lane.
    let output;
    let cost;
    if (which === "search") {
      output = searchOutput(body?.query);
      cost = prices.search;
    } else {
      const p = world.pages[standinPageKey(body?.page)];
      if (p?.refused) {
        req.status = 400;
        return json(400, { error: "This Facebook page is an unofficial/place page and not a managed business page.", code: "provider_rejected_request", requestId });
      }
      ({ output, cost } = pageOutput(body?.page));
    }
    if (f?.noSource || (f?.costUsd == null && cost > maxCost + 1e-12)) {
      req.status = 402;
      return json(402, { error: "No source can serve this request within max_cost_usd", code: "max_cost_exceeded", requestId });
    }
    if (f?.status) {
      req.status = f.status;
      if (f.status === 409) {
        // The first call of this key is still running: it finishes meanwhile, so the retry is a replay.
        if (idem) state.idem.set(idem, { status: "done", response: envelope(which, output, cost, requestId), charged: cost, replays: 0 });
        state.billed = round6(state.billed + cost);
        return json(409, { error: "A request with this Idempotency-Key is still running", code: "idempotency_in_progress", requestId });
      }
      if (f.status === 429) {
        const words = f.message ?? "this API is at capacity right now and nothing was charged; it is safe to retry after a short wait";
        return json(429, { error: words, code: f.code ?? "lane_capacity_full", requestId }, { "retry-after": String(f.retryAfter ?? 1) });
      }
      if (f.status === 402) return json(402, { error: `This API key has reached its spend limit${keyEcho}`, code: f.code ?? "insufficient_balance", requestId });
      if (f.status === 401) return json(401, { error: `Invalid API key${keyEcho}`, code: "unauthorized", requestId });
      if (f.status === 403) return json(403, { error: `This key's access level does not allow this call${keyEcho}`, code: "forbidden", requestId });
      if (f.status === 400) return json(400, { error: `This Facebook page is an unofficial/place page and not a managed business page.${keyEcho}`, code: f.code ?? "provider_rejected_request", requestId });
      if (f.payment) {
        const charged = /charged/i.test(f.payment.settlementState ?? "") && !/^not_charged$/i.test(f.payment.settlementState ?? "") ? f.payment.amountUsd ?? cost : 0;
        state.billed = round6(state.billed + charged);
        if (idem && charged) state.idem.set(idem, { status: "done", response: envelope(which, output, cost, requestId), charged, replays: 0 });
        return json(f.status, { error: `all providers failed${keyEcho}`, code: f.code ?? "provider_failure", requestId, payment: f.payment });
      }
      return json(f.status, { error: `all providers failed${keyEcho}`, code: f.code ?? "provider_failure", requestId });
    }
    if (f?.costUsd != null) cost = f.costUsd; // a lane above the cap that answers anyway (the cap not applied)
    const response = envelope(which, output, cost, requestId);
    if (idem) state.idem.set(idem, { status: "done", response, charged: response.costUsd, replays: 0 });
    state.billed = round6(state.billed + response.costUsd);
    req.status = 200;
    return json(200, response);
  }

  function envelope(which, output, cost, requestId) {
    const items = which === "search" ? output.data?.results?.length ?? 0 : output.data?.items?.length ?? 0;
    return { output, provider: "AnyAPI", costUsd: output.found === false ? 0 : cost, items, replayed: false, source: LANES[which], resultId: requestId };
  }

  return {
    key,
    state,
    world,
    fetch,
    /** Adds faults (the nth call of an API from now counts from the calls made so far). */
    fault(...list) {
      state.faults.push(...list);
    },
    /** Forgets the faults, keeps the rest. */
    clearFaults() {
      state.faults.length = 0;
    },
    /** The requests to one API ("google.search" or "facebook.page_contact"). */
    sent: (api) => state.requests.filter((r) => r.api === api),
  };
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}
