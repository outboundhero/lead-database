// AnyAPI (getanyapi.com, C8): the one adapter the Facebook steps call it
// through (facebook-actions.mjs): google.search to find a location's page,
// facebook.page_contact to read the email a page shows. Built from AnyAPI's
// public docs and the answers seen live on the 2026-12-09 trial and the
// 2026-12-16 test; nothing here is AnyAPI's code or its SKILL.md.
//
// Only https://api.getanyapi.com is called: POST /v1/run/<api>?max_cost_usd=<cap>
// with a JSON body, the key as a Bearer header (ANYAPI_API_KEY on the worker,
// never in the repo, a note, an error or a run record: it is cut out of every
// answer kept), and one Idempotency-Key per request ("ohfb1-" and 40 hex of
// the sha256 of "<api>|<cap>|<body>"): the same request carries the same key
// whichever row or client sends it, so AnyAPI answers a retry, or a second
// row's read of a page in flight, from the first call (409 while it runs,
// then replayed, not billed again) for 24 hours. It holds a hash only.
//
// The per-call price caps are constants here, never settings, so no edit on
// the settings sheet can open AnyAPI's dearer lanes: $0.0009 for a search
// (the $0.44 per 1,000 lanes, the $0.90 one when they are busy; never the $2
// one) and $0.0012 for a page read (the $0.80 and $1.20 lanes; never $2.48 or
// $12). A dearer source is skipped; with none left AnyAPI refuses for free.
//
// Right before each request one of the day's AnyAPI calls is taken
// (spend.mjs takeVendorCall "anyapi", one cap for both APIs; 0, the default,
// allows no call and the cell waits). A 429 that is a rate limit is waited
// out in place (http.mjs paidHttpJson: AnyAPI's rate_limited,
// lane_capacity_full and provider_rate_limited, or a 429 with no billing
// word in it) and takes no second call. What AnyAPI says it charged
// (costUsd; the cap when it gives none; a 5xx's charged_undelivered amount)
// is added to the day's anyapi_usd, which has no cap. A replay is $0, unless
// it answers this cell's own send whose answer was lost (a timeout or a
// reset after AnyAPI ran it: the step passes lostSends, http.mjs
// lostSendCheck): AnyAPI billed that send, nothing counted it then, and its
// costUsd is counted now. Not counted: a 5xx with no payment block (a
// proxy's 502 or 504) whose call AnyAPI did run, as its retry's replay is
// $0; and a lost send whose request another row sent next (that row's
// replay is $0, and this row's retry then reads the shared memory).
//
// Pauses, in this worker's memory (a restart clears them): a 401 or 403 (the
// key refused) pauses every AnyAPI call for 60 minutes; a 402, or a 429 that
// is not a rate limit (the balance, the key's spend limit, a quota: a
// billing word in it), until the next UTC day; a refusal that no source is
// within the call's cap pauses that API for 15 minutes; an answer that cost
// more than its cap (the cap not applied) is used, and every AnyAPI call then
// pauses until the next UTC day. A paused call is never sent: its cell waits,
// noted "AnyAPI calls are paused until HH:MM UTC: <why>", and the waiting
// sweep (company-actions.mjs) queues the row again only once no pause is in
// force. When a pause runs out, one call tries again and the others wait for
// its answer (at most 5 minutes): a refusal pauses again, any other answer
// lifts the pause. The heartbeat shows the pause (anyApiInfo).

import { createHash } from "node:crypto";
import { answerWith, capped, paidHttpJson } from "./http.mjs";
import { addVendorUsd, takeVendorCall, vendorWaitNote } from "./spend.mjs";

/** The only host called. */
export const ANYAPI_HOST = "api.getanyapi.com";
/** The worker's environment variable that holds the key (pipeline-actions.mjs OPTIONAL_KEYS). */
export const ANYAPI_KEY_ENV = "ANYAPI_API_KEY";
/** The daily cap's vendor (settings.mjs VENDOR_CAP_KEYS: "anyapi", ledger kind anyapi_calls). */
export const ANYAPI_VENDOR = "anyapi";
/** The ledger kind of what AnyAPI charged, in dollars (no cap: shown in the heartbeat's spend_today). */
export const ANYAPI_USD_KIND = "anyapi_usd";
/** The two APIs and their per-call price caps (max_cost_usd), in dollars. */
export const ANYAPI_APIS = Object.freeze({
  search: Object.freeze({ api: "google.search", maxCostUsd: 0.0009 }),
  page: Object.freeze({ api: "facebook.page_contact", maxCostUsd: 0.0012 }),
});
/** A call's own timeout (the email finders' 60 s; the slowest page read seen on the test was 17.8 s). */
export const ANYAPI_TIMEOUT_MS = 60_000;
/** The pauses: a refused key 60 minutes, no source within the cap 15 minutes, and how long one call's retry holds the others. */
export const ANYAPI_PAUSE_MS = Object.freeze({ key: 60 * 60_000, noSource: 15 * 60_000, probe: 5 * 60_000 });
/** How every pause's note starts (the waiting sweep knows them by it). */
export const ANYAPI_PAUSED = "AnyAPI calls are paused";
/** The 429 codes of a plain rate limit (waited out in place). */
export const ANYAPI_RATE_CODES = Object.freeze(["rate_limited", "lane_capacity_full", "provider_rate_limited"]);

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

/**
 * The Idempotency-Key of a request: "ohfb1-" and the first 40 hex characters of sha256("<api>|<max_cost_usd>|<body JSON>").
 *
 * @param {string} api
 * @param {number} maxCostUsd
 * @param {Record<string, unknown>} body
 */
export function idempotencyKey(api, maxCostUsd, body) {
  return `ohfb1-${createHash("sha256").update(`${api}|${maxCostUsd}|${JSON.stringify(body)}`).digest("hex").slice(0, 40)}`;
}

/** The address of one API's run, with its price cap. */
export const anyApiUrl = (/** @type {{ api: string, maxCostUsd: number }} */ spec) => `https://${ANYAPI_HOST}/v1/run/${spec.api}?max_cost_usd=${spec.maxCostUsd}`;

/** The key cut out of anything kept. */
export function scrubKey(v, key) {
  if (!key) return v;
  if (typeof v === "string") return v.split(key).join("[key]");
  if (Array.isArray(v)) return v.map((x) => scrubKey(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubKey(x, key)]));
  return v;
}

/** AnyAPI's error code and words, from either of the shapes it answers with. */
function errorOf(json) {
  const j = json && typeof json === "object" ? json : {};
  const code = text(j.code ?? j.error?.code);
  const message = text(typeof j.error === "string" ? j.error : j.error?.message ?? j.message);
  return { code, message };
}

/**
 * Is this 429 a plain rate limit, waited out and sent again in place? AnyAPI's own rate codes, or a 429 that says
 * nothing of a balance, a payment, credits or a spend limit.
 *
 * @param {{ status: number, json: any, error?: string | null }} r
 */
export function anyApiRateLimited(r) {
  if (r?.status !== 429) return false;
  const { code, message } = errorOf(r.json);
  if (ANYAPI_RATE_CODES.includes(code)) return true;
  return !/balance|payment|insufficient|credit|spend|quota|billing/i.test(`${code} ${message} ${r.error ?? ""}`);
}

/** A refusal that no source can serve the call within its max_cost_usd (no charge), by its code or its words. */
export function noSourceRefusal(r) {
  if (![400, 402, 409, 422].includes(r?.status)) return false;
  const { code, message } = errorOf(r.json);
  return /max_cost|no_source|price_cap/i.test(code) || /max[_ ]cost|no (?:source|provider|lane)s?\b.*\b(?:within|under)\b|price cap/i.test(message);
}

/** What a 5xx's payment says was charged, in dollars (0 when nothing was, or it does not say). */
function chargedOf(json, cap) {
  const pay = json?.payment;
  if (!pay || typeof pay !== "object") return 0;
  const state = text(pay.settlementState);
  if (!state || /^(not_charged|uncharged|none|released|voided|refunded)$/i.test(state)) return 0;
  if (!/charged|indeterminate/i.test(state)) return 0;
  const amount = [pay.amountUsd, pay.chargedUsd, pay.costUsd, pay.amount].find((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  return amount ?? cap;
}

// ── Pauses ──────────────────────────────────────────────────────────────────

const deps = { now: () => Date.now() };
/** For tests: a stand-in clock. Returns the one in force before, to put back. */
export function setAnyApiDeps(next = {}) {
  const before = { ...deps };
  Object.assign(deps, next);
  return before;
}

/**
 * @typedef {{ kind: "key" | "balance" | "no_source" | "over_cap", until: number, why: string, since: number, probe?: boolean }} Pause
 * @type {Map<string, Pause>} "*" every API, else one API's name
 */
const pauses = new Map();

/** For tests: no pause. */
export function resetAnyApi() {
  pauses.clear();
}

const nextUtcDay = (now) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

/** A pause's note on a waiting cell: "AnyAPI calls are paused until 14:05 UTC: <why>" (and the API, when only one is). */
export const pauseNote = (/** @type {Pause & { api: string }} */ p) =>
  `${ANYAPI_PAUSED} until ${hhmm(p.until)} UTC${p.api !== "*" ? ` (${p.api})` : ""}: ${p.why}`;

/** Is this a pause's note (the waiting sweep clears it only once no pause is in force)? */
export const isAnyApiPauseNote = (/** @type {unknown} */ note) => typeof note === "string" && note.startsWith(ANYAPI_PAUSED);

function setPause(scope, kind, why, until, now) {
  pauses.set(scope, { kind, why, until, since: now });
}

/** The pause in force now (every API's first, then any one API's), or null. */
export function anyApiPauseNow(now = deps.now()) {
  for (const [api, p] of pauses) if (api === "*" && now < p.until) return { ...p, api };
  for (const [api, p] of pauses) if (now < p.until) return { ...p, api };
  return null;
}

/** For the heartbeat: { paused: { apis, until, why } | null }. */
export function anyApiInfo() {
  const p = anyApiPauseNow();
  return { paused: p ? { apis: p.api === "*" ? "all" : p.api, until: new Date(p.until).toISOString(), why: p.why } : null };
}

/**
 * May a call of this API go now? { wait } with the pause in force, or { probing }: the pauses over, which this call
 * tries again (they hold every other call for ANYAPI_PAUSE_MS.probe meanwhile).
 */
function gate(api, now) {
  const mine = ["*", api].map((k) => /** @type {[string, Pause | undefined]} */ ([k, pauses.get(k)])).filter(([, p]) => p);
  const inForce = mine.find(([, p]) => now < /** @type {Pause} */ (p).until);
  if (inForce) return { wait: { .../** @type {Pause} */ (inForce[1]), api: inForce[0] } };
  for (const [k, p] of mine) pauses.set(k, { .../** @type {Pause} */ (p), until: now + ANYAPI_PAUSE_MS.probe, probe: true });
  return { probing: mine.map(([k]) => k) };
}

/** A retry that sent nothing gives the turn back: the next call tries again at once. */
function giveBack(probing, now) {
  for (const k of probing) {
    const p = pauses.get(k);
    if (p?.probe) pauses.set(k, { ...p, until: now });
  }
}

/** A retry answered with no refusal: the pauses it tried lift. */
function lift(probing) {
  for (const k of probing) if (pauses.get(k)?.probe) pauses.delete(k);
}

// ── One call ────────────────────────────────────────────────────────────────

/**
 * @typedef {{ status: string, value?: any, display?: string, note?: string, retryable?: boolean, run?: any }} Cell
 * @typedef {{ ok: true, json: any, costUsd: number | null, lane: string | null, replayed: boolean, lostPaid: boolean, resultId: string | null, run: any }} Answer
 *   lostPaid: a replay of this cell's own lost send, whose charge was counted now
 * @typedef {{ refused: true, code: string, message: string, run: any }} Refused
 */

/**
 * One AnyAPI request for a step: the pause, then one of the day's calls, then the request with its retries for a
 * rate limit, its answer read. Returns the answer, a page's refusal (400 provider_rejected_request), or the cell to
 * write (a wait, an error). Never throws for an HTTP status; never puts the key anywhere. ctx.lostSends: this cell's
 * sends with no answer since its last answer (keyedAnyApi); with any, a replayed answer is their charge, counted.
 *
 * @param {{ env?: Record<string, string | undefined>, db?: any, settings?: any, lostSends?: number }} ctx
 * @param {"search" | "page"} which
 * @param {Record<string, unknown>} body
 * @returns {Promise<Answer | Refused | { cell: Cell }>}
 */
export async function anyApiRun(ctx, which, body) {
  const spec = ANYAPI_APIS[which];
  const key = text(ctx?.env?.[ANYAPI_KEY_ENV]);
  const lostBefore = Number(ctx?.lostSends ?? 0) > 0;
  const now = deps.now();
  const g = gate(spec.api, now);
  if ("wait" in g) return { cell: { status: "needs_key", note: pauseNote(g.wait) } };
  const taken = await takeVendorCall(ctx.db, ANYAPI_VENDOR, ctx.settings);
  if (taken !== "ok") {
    giveBack(g.probing, now);
    return { cell: { status: "needs_key", note: vendorWaitNote(ANYAPI_VENDOR, taken) } };
  }
  const idem = idempotencyKey(spec.api, spec.maxCostUsd, body);
  const request = { api: spec.api, body, max_cost_usd: spec.maxCostUsd, idempotency_key: idem };
  const r = await paidHttpJson(anyApiUrl(spec), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json", "idempotency-key": idem },
    body: JSON.stringify(body),
    timeoutMs: ANYAPI_TIMEOUT_MS,
  }, { isRateLimit: anyApiRateLimited });
  const json = scrubKey(r.json, key);
  const error = r.ok ? null : scrubKey(r.error, key);
  const { code, message } = errorOf(json);
  const costUsd = typeof json?.costUsd === "number" && Number.isFinite(json.costUsd) ? json.costUsd : null;
  const replayed = json?.replayed === true;
  // A replay that answers this cell's own lost send (no answer came, then this retry with the same Idempotency-Key):
  // AnyAPI billed that send and nothing counted it, so its cost is counted now.
  const lostPaid = replayed && lostBefore;
  const lane = text(json?.source?.name ?? json?.source?.id) || null;
  const resultId = text(json?.resultId ?? json?.requestId) || null;
  const extra = {
    ...(r.status === 200 ? { cost_usd: replayed && !lostPaid ? 0 : costUsd, lane, replayed, ...(lostPaid ? { lost_send_counted: true } : {}), result_id: resultId } : {}),
    ...(r.rate_limited ? { rate_limited: r.rate_limited } : {}),
  };
  const run = { request, response: capped(answerWith(json, extra)), http_status: r.status || null, error };
  const cap = `$${spec.maxCostUsd}`;
  const after = deps.now();
  const words = message ? `: ${message.slice(0, 160)}` : "";

  if (r.status === 0) {
    // No answer (a timeout, a reset): it may have run. Nothing is counted now. The row's retry sends the same
    // Idempotency-Key, so a lookup that did run is replayed, not billed again, and its charge is counted then
    // (lostPaid); the lost-send guard stops it after two such sends.
    return { cell: { status: "error", note: `AnyAPI: no answer (${String(error ?? "no answer").slice(0, 120)})`, retryable: true, run } };
  }
  if (r.status === 401 || r.status === 403) {
    const p = { kind: /** @type {const} */ ("key"), why: `AnyAPI refused ${ANYAPI_KEY_ENV} (HTTP ${r.status}${code ? ` ${code}` : ""})`, until: after + ANYAPI_PAUSE_MS.key };
    setPause("*", p.kind, p.why, p.until, after);
    return { cell: { status: "needs_key", note: pauseNote({ ...p, since: after, api: "*" }), run } };
  }
  if (noSourceRefusal(r)) {
    const p = { kind: /** @type {const} */ ("no_source"), why: `no AnyAPI source within ${cap} right now (no charge)`, until: after + ANYAPI_PAUSE_MS.noSource };
    setPause(spec.api, p.kind, p.why, p.until, after);
    lift(g.probing.filter((k) => k === "*"));
    return { cell: { status: "needs_key", note: pauseNote({ ...p, since: after, api: spec.api }), run } };
  }
  // A 402, or a 429 that is not a rate limit (a balance, spend-limit, quota or billing word: anyApiRateLimited, never
  // waited out in place): every AnyAPI call pauses until the next UTC day, before any pause this call tried lifts.
  if (r.status === 402 || (r.status === 429 && !anyApiRateLimited(r))) {
    const p = { kind: /** @type {const} */ ("balance"), why: `the balance or the key's spend limit is used up (HTTP ${r.status}${code ? ` ${code}` : ""})`, until: nextUtcDay(after) };
    setPause("*", p.kind, p.why, p.until, after);
    return { cell: { status: "needs_key", note: pauseNote({ ...p, since: after, api: "*" }), run } };
  }
  // Any other answer: the key was taken, so a pause this call tried again lifts.
  lift(g.probing);
  if (r.status === 200) {
    const charged = replayed && !lostPaid ? 0 : costUsd ?? spec.maxCostUsd;
    if (charged > 0) await addVendorUsd(ctx.db, ANYAPI_USD_KIND, charged).catch(() => {});
    if (costUsd != null && costUsd > spec.maxCostUsd + 1e-9) {
      // The cap was not applied: the answer is used, and every AnyAPI call stops for the day.
      setPause("*", "over_cap", `AnyAPI charged $${costUsd} for a call capped at ${cap} (max_cost_usd was not applied)`, nextUtcDay(after), after);
    }
    if (!json || typeof json !== "object") return { cell: { status: "error", note: "AnyAPI's answer was not JSON", retryable: true, run } };
    return { ok: true, json, costUsd, lane, replayed, lostPaid, resultId, run };
  }
  if (r.status === 400 && code === "provider_rejected_request" && which === "page") {
    return { refused: true, code, message, run };
  }
  if (r.status === 409) return { cell: { status: "error", note: `AnyAPI: the same request is still running (HTTP 409${code ? ` ${code}` : ""}), tried again later`, retryable: true, run } };
  if (r.status === 429) return { cell: { status: "error", note: `AnyAPI: rate limited (HTTP 429${code ? ` ${code}` : ""}), tried again later`, retryable: true, run } };
  if (r.status >= 500) {
    const charged = chargedOf(json, spec.maxCostUsd);
    if (charged > 0) await addVendorUsd(ctx.db, ANYAPI_USD_KIND, charged).catch(() => {});
    const paid = charged > 0 ? ` (charged $${charged}: its retry replays it)` : "";
    return { cell: { status: "error", note: `AnyAPI: HTTP ${r.status}${code ? ` ${code}` : ""}${words}${paid}`, retryable: true, run } };
  }
  return { cell: { status: "error", note: `AnyAPI refused the request (HTTP ${r.status}${code ? ` ${code}` : ""})${words}`, retryable: false, run } };
}
