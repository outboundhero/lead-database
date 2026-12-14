// Clay's Public API: the calls the two Clay searches make ("Find Companies
// from LinkedIn (Clay)" and "Find People from LinkedIn (Clay)", migration 158),
// written from Clay's public docs and OpenAPI spec (developers.clay.com, read
// 2026-12-14). Not yet run against a live key: confirm each answer's shape on
// the first real call (the pilot).
//
//   base     https://api.clay.com/public/v0
//   key      the header "clay-api-key: <key>" (not Bearer). The key lives only
//            in the enrich-worker's environment (CLAY_API_KEY). It goes in that
//            header and nowhere else: never in a message, a log line, a stats
//            object or a database row. Every text this module builds from an
//            answer is scrubbed of it (scrub below), so even an answer that
//            quoted it could not carry it out.
//   free     GET /me (the key's workspace; read once at the worker's start)
//            and GET /credits/balance (the workspace's data credits; every 15
//            minutes at most): health.mjs. Neither spends anything. Both also
//            return the key owner's email and name: never kept.
//   create   POST /search/query-mode {query} answers {search_id, source_type}.
//            Making a search spends nothing.
//   run      POST /search/query-mode/{id}/run {limit 1-500, clamp_to_search_limit}
//            answers {data, has_more, source_type, exhaustion_reason?,
//            period_quota?, search_quota?}. Every result returned counts
//            against the workspace's period quota (results, not dollars). A
//            search reads forward only: no cursor, a page can't be asked for
//            again, and the next call gives the next page.
//
// One call at a time per client, at most `rps` calls a second (CLAY_RPS,
// default 1): Clay allows 300 requests a minute per workspace, shared by every
// key and by the CLI another session uses. clayFor() keeps one live client per
// process, so the worker's searches and its free reads share the one pace.
//
// What each answer means (Clay's errors page and the CLI's help; every
// failure is a ClayError whose `kind` the engine acts on):
//   429  rate      waited out in place for Retry-After (else 2, 4, 8 s, with
//                  a little jitter): at most 60 s a wait, 3 waits and 2 minutes
//                  in all (http.mjs RATE_LIMIT_RETRY), then given up as `rate`.
//                  A 429 is refused before Clay does anything, so it is never
//                  charged. Every wait ends at once when the caller's
//                  shouldStop() turns true (a worker being stopped): `stopped`.
//   400  bad_request  the query is wrong: Clay's message, nothing charged, not
//                  sent again.
//   401, 403  key  the key is missing, wrong or has no access.
//   402  quota     a limit was hit; Clay's message names it (quota.mjs
//                  quota402). One exception is handled here: a 402 that names
//                  the per-request limit is asked once more with 50 (Free and
//                  Trial allow 50 a request, paid plans 500), and the answer
//                  says so (requestMax). Any other 402 is the caller's to
//                  store and show, and it pauses Clay (quota.mjs).
//   404  expired   on a run: the search expired or is unknown; the engine
//                  makes it again. On a create: Clay found no workspace (key).
//   5xx  server    on a create: asked once more after 2 s (a create spends
//                  nothing). On a run: asked once more only because no data
//                  came back, and the failed call counts as possibly charged
//                  (possiblyCharged: a retry re-serves the same page and Clay
//                  may count it twice when the failure came after billing).
//                  The engine stops after 3 such pages in a row (quota.mjs
//                  lostPageStreak).
//   none network   no answer (a timeout or a dropped connection): as a 5xx.
//   A 200 with no list of results: the page was served and is gone, so it is
//   counted as possibly charged and not asked again (server).
//
// Plain JavaScript: the worker, the routes and the tests share it. The demo
// transport (./demo.mjs) stands in for the network on the same paths.

import { createHash } from "node:crypto";
import { askedWaitMs, RATE_LIMIT_RETRY } from "../enrich/http.mjs";
import { createClayDemoTransport, CLAY_DEMO_KEY } from "./demo.mjs";
import { periodQuotaOf, quota402, searchQuotaOf } from "./quota.mjs";

export const CLAY_BASE_URL = "https://api.clay.com/public/v0";
/** The most results one run call may ask for: 500 on paid plans. */
export const REQUEST_MAX = 500;
/** On Free and Trial plans: 50 a call (and 50 a search). A per-request 402 is asked once more with this. */
export const REQUEST_MAX_SMALL = 50;
/** The longest piece of Clay's own message kept (stored, shown, put in an error). */
export const MESSAGE_MAX = 500;
/** Calls a second, the default and the bounds (CLAY_RPS). */
export const CLAY_RPS_DEFAULT = 1;
const RPS_MIN = 0.2;
const RPS_MAX = 5;
const CALL_TIMEOUT_MS = 60_000; // a create or a run: Clay's meaning match can be slow
const READ_TIMEOUT_MS = 20_000; // the free reads
const RETRY_WAIT_MS = 2_000; // before the one retry after a server error or no answer
const WAIT_STEP_MS = 1_000; // a wait looks at shouldStop() at least this often

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (v) => (v == null ? "" : String(v).trim());
const neverStop = () => false;

/** At most `max` characters, cut between characters, with no lone half of a surrogate pair (Postgres refuses one in jsonb). */
export function clip(s, max) {
  const t = String(s ?? "").toWellFormed();
  if (t.length <= max) return t;
  const c = t.charCodeAt(max - 1);
  return t.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/**
 * Why this key can't be used, in plain words, or null. Clay's keys are
 * tokens: printable characters with no space. A key with a line break (a bad
 * paste) is refused here, before any request: Node's fetch would quote the
 * header's value in its own error.
 *
 * @param {unknown} key
 * @returns {string | null}
 */
export function keyProblem(key) {
  const k = typeof key === "string" ? key.trim() : "";
  if (!k) return "Needs CLAY_API_KEY (set on the enrich-worker only)";
  if (/[^\x21-\x7e]/.test(k)) return "CLAY_API_KEY has a space, a line break or another character a key can't hold";
  if (k.length > 512) return "CLAY_API_KEY is longer than any Clay key";
  return null;
}

/** A short, stable name for a key, so a cache can tell two keys apart without keeping either in a readable form. */
export function keyFingerprint(key) {
  return createHash("sha256").update(String(key), "utf8").digest("hex").slice(0, 12);
}

export class ClayError extends Error {
  /**
   * kind: key | bad_request | quota | expired | rate | server | network | stopped
   *
   * @param {string} kind
   * @param {string} message  plain words, with no key in them
   * @param {{ status?: number, clayMessage?: string | null, quota?: ReturnType<typeof quota402> | null,
   *           possiblyCharged?: number, lostAttempts?: number }} [extra]
   */
  constructor(kind, message, { status = 0, clayMessage = null, quota = null, possiblyCharged = 0, lostAttempts = 0 } = {}) {
    super(message);
    this.name = "ClayError";
    this.kind = kind;
    this.status = status;
    /** Clay's own words (scrubbed, at most MESSAGE_MAX): stored and shown for a 400 or a 402. */
    this.clayMessage = clayMessage;
    /** For a 402: which limit it names and until when (quota.mjs quota402). */
    this.quota = quota;
    /** Results a run call may have been charged for although no page came back (counted as used). */
    this.possiblyCharged = possiblyCharged;
    /** Run attempts that failed with no data. */
    this.lostAttempts = lostAttempts;
  }

  /** Worth trying again later without changing anything (the engine backs off). */
  get retryable() {
    return this.kind === "rate" || this.kind === "server" || this.kind === "network" || this.kind === "stopped";
  }
}

/** The real network. A transport answers { status, headers, text } and throws only when no answer came back. */
export async function fetchTransport({ method, url, headers, body, timeoutMs }) {
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** A calls-a-second setting as a number in bounds; anything else is the default. */
export function rpsOf(v) {
  const n = Number(v);
  if (v === undefined || v === null || v === "" || !Number.isFinite(n) || n <= 0) return CLAY_RPS_DEFAULT;
  return Math.max(RPS_MIN, Math.min(RPS_MAX, n));
}

/** The page of a run answer, or null when the answer holds no list of results. */
function pageOf(json) {
  if (!json || typeof json !== "object" || Array.isArray(json) || !Array.isArray(json.data)) return null;
  const source = json.source_type === "people" || json.source_type === "companies" ? json.source_type : null;
  const reason = json.exhaustion_reason === "query_limit" || json.exhaustion_reason === "no_more_results" ? json.exhaustion_reason : null;
  return {
    data: json.data.filter((x) => x && typeof x === "object" && !Array.isArray(x)),
    // Anything but true ends the search: reading on after an unclear answer could only spend more.
    hasMore: json.has_more === true,
    sourceType: source,
    exhaustionReason: reason,
    // Missing (it is optional): null, and the caller keeps the last allowance it knew (quota.mjs).
    periodQuota: periodQuotaOf(json.period_quota),
    searchQuota: searchQuotaOf(json.search_quota),
  };
}

/**
 * A Clay client. `key` is the clay-api-key header's value: it is used there
 * and nowhere else. `transport` answers a request (fetchTransport, or the
 * demo's); `wait`, `random` and `now` are stand-ins for the tests.
 *
 * Every call takes `stop`: a function that turns true when the caller must
 * stop (the worker's shutdown). A wait ends at once when it does, and no new
 * request is sent after it.
 *
 * @param {{ key: string, transport?: typeof fetchTransport, rps?: number, wait?: (ms: number) => Promise<unknown>,
 *           random?: () => number, now?: () => number, shouldStop?: () => boolean }} opts
 */
export function createClay({ key, transport = fetchTransport, rps = CLAY_RPS_DEFAULT, wait = sleep, random = Math.random, now = Date.now, shouldStop = neverStop }) {
  const problem = keyProblem(key);
  if (problem) throw new Error(problem);
  const secret = String(key).trim();
  const gap = 1000 / rpsOf(rps);
  let lastStart = Number.NEGATIVE_INFINITY;
  let chain = Promise.resolve();
  const stats = {
    calls: 0,
    rate_limited: 0, // 429 answers
    rate_retries: 0, // the same request sent again after a 429 was waited out
    waited_ms: 0, // time spent waiting out 429s
    gave_up: 0, // 429s still there after the bounds
    server_errors: 0, // 5xx answers
    lost_answers: 0, // no answer at all
    possibly_charged: 0, // results run calls may have been charged for with no page back
    gap_ms: gap,
  };

  /** A text with the key replaced, whatever answer or error it came from. */
  const scrub = (s) => (secret.length >= 4 ? String(s).split(secret).join("[key]") : String(s));
  /** Clay's message from an answer, scrubbed and cut. */
  const clayMessageOf = (r) => clip(scrub(text(r?.json?.message) || text(r?.text).slice(0, 200)), MESSAGE_MAX) || null;
  const said = (m) => (m ? ` Clay said: "${m}"` : "");

  /** One call at a time: each waits for the one before it to end, answered or failed. */
  function exclusive(fn) {
    const run = chain.then(fn);
    chain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  /** Waits `ms`, looking at stop() every second at most. False when told to stop. */
  async function waitUnless(ms, stop) {
    let left = Math.max(0, ms);
    while (left > 0) {
      if (stop()) return false;
      const step = Math.min(WAIT_STEP_MS, left);
      await wait(step);
      left -= step;
    }
    return !stop();
  }

  const stopped = (status = 0) =>
    new ClayError("stopped", "Stopped before Clay was asked: the worker is stopping. Nothing was asked or charged.", { status });

  /**
   * One request, with its 429s waited out in place. Answers { status, json, headers, text } for every other
   * status; throws network (no answer), rate (still limited after the waits) or stopped.
   */
  async function send(method, path, body, { stop, timeoutMs }) {
    const req = {
      method,
      url: `${CLAY_BASE_URL}${path}`,
      headers: { "clay-api-key": secret, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs,
    };
    const waits = { retries: 0, waited_ms: 0 };
    for (;;) {
      if (stop()) throw stopped();
      const at = Math.max(now(), lastStart + gap);
      if (at > now() && !(await waitUnless(at - now(), stop))) throw stopped();
      lastStart = now();
      stats.calls++;
      let res;
      try {
        res = await transport(req);
      } catch (e) {
        stats.lost_answers++;
        const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
        // Never e.message: Node's own error for a bad header quotes the header's value.
        const code = text(e?.cause?.code);
        const why = timeout ? `no answer within ${Math.round(timeoutMs / 1000)}s` : /^[A-Z0-9_]{2,40}$/.test(code) ? code : "the request failed";
        throw new ClayError("network", `Clay did not answer (${why}).`);
      }
      let json = null;
      try {
        json = res.text ? JSON.parse(res.text) : null;
      } catch {
        /* not JSON */
      }
      if (res.status !== 429) return { status: res.status, json, headers: res.headers, text: res.text ?? "" };
      stats.rate_limited++;
      let ms = null;
      if (waits.retries < RATE_LIMIT_RETRY.retries) {
        const asked = askedWaitMs({ headers: res.headers, json }) ?? 2_000 * 2 ** waits.retries;
        ms = Math.min(RATE_LIMIT_RETRY.waitMaxMs, Math.max(RATE_LIMIT_RETRY.waitMinMs, asked) + Math.floor(random() * RATE_LIMIT_RETRY.jitterMs));
        if (waits.waited_ms + ms > RATE_LIMIT_RETRY.totalMaxMs) ms = null;
      }
      if (ms === null) {
        stats.gave_up++;
        throw new ClayError("rate", "Clay kept answering that we were asking too fast (429), so it is asked again later. Nothing was charged.", { status: 429 });
      }
      const ok = await waitUnless(ms, stop);
      waits.retries++;
      waits.waited_ms += ms;
      stats.rate_retries++;
      stats.waited_ms += ms;
      if (!ok) throw new ClayError("stopped", "Stopped while waiting out Clay's rate limit (429). Nothing was charged.", { status: 429 });
    }
  }

  /** The error for an answer that is not a success, a 429 or a server error. */
  function refusal(r, op, extra = {}) {
    const s = r.status;
    const m = clayMessageOf(r);
    if (s === 400 || s === 409 || s === 422) {
      return new ClayError("bad_request", `Clay refused the ${op === "run" ? "page" : op === "create" ? "query" : "request"} (${s}), so nothing was charged.${said(m)}`, {
        status: s, clayMessage: m, ...extra,
      });
    }
    if (s === 401) return new ClayError("key", "Clay refused the key (401): CLAY_API_KEY is missing, wrong or deleted.", { status: s, ...extra });
    if (s === 403) return new ClayError("key", `The Clay key has no access to this workspace or to search (403).${said(m)}`, { status: s, ...extra });
    if (s === 402) {
      const quota = quota402(m, { now: now() });
      return new ClayError("quota", `Clay said a limit was reached (402).${said(m)}`, { status: s, clayMessage: m, quota, ...extra });
    }
    if (s === 404 && op === "run") {
      return new ClayError("expired", "Clay no longer has this search (404): it expired or is unknown, so it is made again.", { status: s, ...extra });
    }
    if (s === 404 && op === "create") return new ClayError("key", `Clay found no workspace for this key (404).${said(m)}`, { status: s, ...extra });
    if (s >= 500) return new ClayError("server", `Clay had an error (${s}).${said(m)}`, { status: s, clayMessage: m, ...extra });
    return new ClayError("bad_request", `Clay answered ${s}.${said(m)}`, { status: s, clayMessage: m, ...extra });
  }

  /**
   * A call that spends nothing (a read or a create): a server error or no answer is asked once more after 2 s.
   * Answers the 2xx answer; throws a ClayError otherwise.
   */
  async function freeCall(method, path, body, op, { stop, timeoutMs }) {
    for (let attempt = 1; ; attempt++) {
      let r;
      try {
        r = await send(method, path, body, { stop, timeoutMs });
      } catch (e) {
        if (e instanceof ClayError && e.kind === "network" && attempt === 1 && (await waitUnless(RETRY_WAIT_MS, stop))) continue;
        throw e;
      }
      if (r.status >= 200 && r.status < 300) return r;
      if (r.status >= 500) {
        stats.server_errors++;
        if (attempt === 1 && (await waitUnless(RETRY_WAIT_MS, stop))) continue;
      }
      throw refusal(r, op);
    }
  }

  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

  return {
    stats,
    /** The text with this client's key replaced: for any line built from an answer or an error. */
    scrub,

    /**
     * The key's workspace (GET /me). Free. Only the workspace's id and name
     * are kept: the answer's user (email, name, role) never leaves here.
     *
     * @param {{ stop?: () => boolean }} [opts]
     * @returns {Promise<{ workspaceId: string, workspaceName: string | null }>}
     */
    me({ stop = shouldStop } = {}) {
      return exclusive(async () => {
        const r = await freeCall("GET", "/me", undefined, "read", { stop, timeoutMs: READ_TIMEOUT_MS });
        const id = clip(scrub(text(r.json?.workspace?.id)), 64);
        if (!id) throw new ClayError("server", "Clay's answer about the key named no workspace.", { status: r.status });
        return { workspaceId: id, workspaceName: clip(scrub(text(r.json?.workspace?.name)), 200) || null };
      });
    },

    /**
     * The workspace's data credits (GET /credits/balance). Free. Kept: the
     * balance, the actions left (not on legacy plans), and the key owner's
     * monthly credit limit and what is left of it (null when none is set),
     * which say which limit a 402 hit. Never the owner's email or name.
     *
     * @param {{ stop?: () => boolean }} [opts]
     */
    credits({ stop = shouldStop } = {}) {
      return exclusive(async () => {
        const r = await freeCall("GET", "/credits/balance", undefined, "read", { stop, timeoutMs: READ_TIMEOUT_MS });
        const j = r.json ?? {};
        const balance = num(j.balance);
        if (balance === null) throw new ClayError("server", "Clay's credit balance had no number.", { status: r.status });
        return {
          balance,
          actionBalance: num(j.action_execution_balance),
          userLimit: num(j.user?.limit),
          userBalance: num(j.user?.balance),
          message: clip(scrub(text(j.display_message)), 300) || null,
        };
      });
    },

    /**
     * The query language's reference (GET /search/query-mode/reference). Free.
     *
     * @param {string[]} sections  e.g. ["grammar", "people-fields"]
     * @param {{ stop?: () => boolean }} [opts]
     */
    reference(sections, { stop = shouldStop } = {}) {
      const list = (Array.isArray(sections) ? sections : []).map((s) => text(s)).filter((s) => /^[a-z][a-z-]{0,40}$/.test(s));
      const qs = list.length ? `?sections=${encodeURIComponent(list.join(","))}` : "";
      return exclusive(async () => {
        const r = await freeCall("GET", `/search/query-mode/reference${qs}`, undefined, "read", { stop, timeoutMs: READ_TIMEOUT_MS });
        return r.json ?? r.text;
      });
    },

    /**
     * Makes a search from a query (POST /search/query-mode). Spends nothing,
     * so a server error or no answer is asked once more after 2 s.
     *
     * @param {string} query
     * @param {{ stop?: () => boolean }} [opts]
     * @returns {Promise<{ searchId: string, sourceType: "people" | "companies" }>}
     */
    create(query, { stop = shouldStop } = {}) {
      const q = text(query);
      if (!q) return Promise.reject(new ClayError("bad_request", "The Clay query is empty, so nothing was asked."));
      return exclusive(async () => {
        const r = await freeCall("POST", "/search/query-mode", { query: q }, "create", { stop, timeoutMs: CALL_TIMEOUT_MS });
        const id = clip(text(r.json?.search_id), 200);
        const source = r.json?.source_type;
        if (!id || (source !== "people" && source !== "companies")) {
          throw new ClayError("server", "Clay made the search but its answer had no search id.", { status: r.status });
        }
        return { searchId: id, sourceType: source };
      });
    },

    /**
     * The next page of a search (POST /search/query-mode/{id}/run). Every
     * result returned counts against the period quota.
     *
     * A server error or no answer is asked once more (only because no data
     * came back), and the failed call counts as possibly charged: a retry
     * re-serves the same page, and Clay may count it twice when the failure
     * came after billing. A per-request 402 with more than 50 asked is asked
     * once more with 50 (refused before billing, so nothing was charged).
     *
     * @param {string} searchId
     * @param {{ limit: number, clamp?: boolean, stop?: () => boolean }} opts
     *   clamp: Clay answers what is left of the per-search allowance instead of refusing
     * @returns {Promise<{ data: any[], hasMore: boolean, sourceType: "people" | "companies" | null,
     *   exhaustionReason: "query_limit" | "no_more_results" | null, periodQuota: ReturnType<typeof periodQuotaOf>,
     *   searchQuota: ReturnType<typeof searchQuotaOf>, asked: number, possiblyCharged: number, lostAttempts: number,
     *   requestMax: number | null }>}
     */
    run(searchId, opts) {
      const { limit, clamp = true, stop = shouldStop } = opts ?? /** @type {{ limit: number }} */ ({ limit: 0 });
      const id = text(searchId);
      if (!id) return Promise.reject(new ClayError("expired", "There is no Clay search to read: it is made again."));
      if (!Number.isInteger(limit) || limit < 1 || limit > REQUEST_MAX) {
        return Promise.reject(new RangeError(`A Clay page asks for 1 to ${REQUEST_MAX} results, not ${String(limit).slice(0, 20)}`));
      }
      return exclusive(async () => {
        let ask = limit;
        let possiblyCharged = 0;
        let lostAttempts = 0;
        let retried = false;
        let shrunk = false;
        /** @type {number | null} */
        let requestMax = null;
        const charged = (n) => {
          possiblyCharged += n;
          lostAttempts++;
          stats.possibly_charged += n;
        };
        for (;;) {
          let r;
          try {
            r = await send("POST", `/search/query-mode/${encodeURIComponent(id)}/run`, { limit: ask, clamp_to_search_limit: clamp === true }, { stop, timeoutMs: CALL_TIMEOUT_MS });
          } catch (e) {
            if (!(e instanceof ClayError) || e.kind !== "network") {
              if (e instanceof ClayError) Object.assign(e, { possiblyCharged, lostAttempts });
              throw e;
            }
            // No answer: Clay may have served and counted the page.
            charged(ask);
            if (!retried && !stop()) {
              retried = true;
              if (await waitUnless(RETRY_WAIT_MS, stop)) continue;
            }
            throw Object.assign(e, { possiblyCharged, lostAttempts });
          }
          const s = r.status;
          if (s >= 200 && s < 300) {
            const page = pageOf(r.json);
            if (!page) {
              // Clay answered, so the page was served and is gone: counted, never asked again.
              charged(ask);
              throw new ClayError("server", "Clay's answer had no list of results. That page counts as used and can't be read again.", {
                status: s, possiblyCharged, lostAttempts,
              });
            }
            return { ...page, asked: ask, possiblyCharged, lostAttempts, requestMax };
          }
          if (s >= 500) {
            stats.server_errors++;
            charged(ask);
            if (!retried && !stop()) {
              retried = true;
              if (await waitUnless(RETRY_WAIT_MS, stop)) continue;
            }
            throw refusal(r, "run", { possiblyCharged, lostAttempts });
          }
          if (s === 402 && !shrunk && ask > REQUEST_MAX_SMALL && quota402(clayMessageOf(r), { now: now() }).kind === "per_request") {
            shrunk = true;
            ask = REQUEST_MAX_SMALL;
            requestMax = REQUEST_MAX_SMALL;
            continue;
          }
          throw refusal(r, "run", { possiblyCharged, lostAttempts });
        }
      });
    },
  };
}

// ── The client for a mode ───────────────────────────────────────────────────

let live = null; // { fingerprint, rate, client }: one per process, so every caller shares its pace
let demo = null; // { transport, client }

/**
 * The Clay client for a search's mode, or why there is none.
 *   live  CLAY_API_KEY (the enrich-worker's; never the web's), at CLAY_RPS a second
 *   demo  the stand-in (./demo.mjs), only when CLAY_DEMO=1: nothing leaves the machine
 *
 * @param {"live" | "demo"} mode
 * @param {{ env?: Record<string, string | undefined>, shouldStop?: () => boolean }} [opts]
 * @returns {{ client: ReturnType<typeof createClay> | null, why?: string, demo?: boolean }}
 */
export function clayFor(mode, { env = process.env, shouldStop = neverStop } = {}) {
  if (mode === "demo") {
    if (env.CLAY_DEMO !== "1") return { client: null, why: "Demo Clay searches are off (CLAY_DEMO=1 turns them on)" };
    if (!demo) {
      const transport = createClayDemoTransport({ latencyMs: 0 });
      demo = { transport, client: createClay({ key: CLAY_DEMO_KEY, transport, rps: RPS_MAX, shouldStop }) };
    }
    return { client: demo.client, demo: true };
  }
  if (mode !== "live") return { client: null, why: `A Clay search is live or demo, not ${String(mode).slice(0, 20)}` };
  const key = typeof env.CLAY_API_KEY === "string" ? env.CLAY_API_KEY.trim() : "";
  const problem = keyProblem(key);
  if (problem) return { client: null, why: problem };
  const rate = rpsOf(env.CLAY_RPS);
  const fingerprint = keyFingerprint(key);
  if (!live || live.fingerprint !== fingerprint || live.rate !== rate) {
    live = { fingerprint, rate, client: createClay({ key, rps: rate, shouldStop }) };
  }
  return { client: live.client };
}

/** For tests: forget the clients clayFor() made. */
export function resetClayClients() {
  live = null;
  demo = null;
}
