#!/usr/bin/env node
// Checks for rate limits waited out in place (scripts/lib/enrich/http.mjs
// paidHttpJson): the AI columns' OpenAI calls (actions.mjs ai_web) and the
// email finders and Enrichley (email-vendors.mjs), plus the worker's wiring
// for the speed changes of 2026-11-26. No database and no network: fetch
// answers from the queues planned here, the waits are recorded instead of
// slept, and the steps run on a fake database that answers the spend, daily
// cap and lost-send queries.
//
//   node scripts/test-rate-limit-retry.mjs
//
//   R1. the wait a 429 asks for: retry-after-ms, Retry-After (seconds or a
//       date), the answer's own words, the x-ratelimit-reset headers, or none
//   R2. paidHttpJson: a 429 then a 200 is sent again and answered once;
//       Retry-After honoured; the caps (60 s a wait, 3 retries, 2 minutes in
//       all); the backoff with no hint; a refusal, a send with no answer and a
//       5xx are sent once
//   R3. ai_web: the 429 waited out with its cost counted once, the headers in
//       the run record and the heartbeat's latest per model; insufficient_quota
//       and quota words never sent again; the caps; the lost-send guard
//   R4. the finders and Enrichley: a 429 waited out with one of the day's
//       calls; out of credits never sent again; the caps; the lost-send guard;
//       a company domain that can't work sends nothing by name (2026-12-11)
//   R5. the worker: the 60-second block and the heartbeat beside the rows on a
//       pool of their own, a free slot claimed at once, the drain and the stop,
//       promotion every 2 minutes, the waiting sweep every 5 minutes
//   R6. AnyAPI (C8, the Facebook steps): a 429 waited out in place with one
//       of the day's calls taken; a 402, a 429 that is a spend limit and a
//       401 never sent again in place (the calls paused); the lost-send guard

import { readFileSync } from "node:fs";
import { checker } from "./fixtures/test-support.mjs";
import { askedWaitMs, durationMs, paidHttpJson, RATE_LIMIT_RETRY, rateLimitWaits, setRateLimitDeps } from "./lib/enrich/http.mjs";
import { ACTIONS, openAiRateLimited, openAiRateLimits, resetOpenAiRateLimits } from "./lib/enrich/actions.mjs";
import { ANYMAIL_TIMEOUT_MS, anymailFinder, enrichleyVerify, findymailByName, prospeoByName, vendorRateLimited } from "./lib/enrich/email-vendors.mjs";
import { companyDomainProblem, DOMAIN_PROBLEMS } from "./lib/enrich/domain.mjs";
import { runRow } from "./lib/enrich/engine.mjs";
import { settingsFrom } from "./lib/enrich/settings.mjs";
import { FACEBOOK_ACTIONS } from "./lib/enrich/facebook-actions.mjs";
import { resetAnyApi } from "./lib/enrich/anyapi.mjs";

const t0 = Date.now();
const count = checker();
const { check, section } = count;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Stand-ins ───────────────────────────────────────────────────────────────

/** What each host answers next, in order: { status, body, headers }, 0 for no answer at all, or "timeout" for a send dropped at its timeout. */
const answers = new Map();
/** Every request sent: { host, path, body }. */
let sent = [];
const plan = (host, ...list) => answers.set(host, list);
const sentTo = (host) => sent.filter((s) => s.host === host);
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  sent.push({ host: u.hostname, path: u.pathname, body: init.body ?? null });
  const next = answers.get(u.hostname)?.shift();
  if (next === undefined) throw Object.assign(new TypeError("fetch failed: nothing planned for this host"), { cause: { code: "ECONNREFUSED" } });
  if (next === 0) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  if (next === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: { "content-type": "application/json", ...(next.headers ?? {}) } });
};

/** The waits asked for, in ms, recorded instead of slept; no jitter unless a check sets one. */
let slept = [];
let jitter = 0;
setRateLimitDeps({ sleep: async (ms) => { slept.push(ms); }, random: () => jitter });

const fresh = () => {
  sent = [];
  slept = [];
  jitter = 0;
  answers.clear();
};

/**
 * A database that answers the steps' statements: today's spend (nothing yet),
 * the vendors' daily calls (always room), OpenAI's cost (added up), and the
 * lost-send count of enrich_cell_runs (`lost`).
 */
function fakeDb({ lost = 0 } = {}) {
  const db = {
    openaiSpend: [], // the dollars added, one entry per answered call
    vendorCalls: [], // the day's calls taken, by kind
    anyapiUsd: [], // what AnyAPI said it charged (C8)
    async query(sql, params = []) {
      if (/FROM enrich_cell_runs/.test(sql)) return { rows: [{ n: lost }] };
      if (/INSERT INTO enrich_spend_daily/.test(sql)) {
        if (params[0] === "anyapi_usd") {
          db.anyapiUsd.push(Number(params[1]));
          return { rows: [{ used: db.anyapiUsd.reduce((a, b) => a + b, 0) }] };
        }
        if (/\$2::numeric/.test(sql)) {
          db.openaiSpend.push(Number(params[1]));
          return { rows: [{ used: db.openaiSpend.reduce((a, b) => a + b, 0) }] };
        }
        db.vendorCalls.push(params[1]);
        return { rows: [{ used: db.vendorCalls.length }] };
      }
      return { rows: [] };
    },
  };
  return db;
}

const settings = settingsFrom([
  {
    key: "spend_caps",
    value: {
      openai_usd_per_day: { pipeline: 5, fit: 5 },
      vendor_calls_per_day: { findymail: 100, prospeo: 100, anymail_finder: 100, enrichley: 100, anyapi: 100 },
    },
  },
]);
const KEYS = {
  OPENAI_API_KEY: "made-up-openai-key-r1",
  FINDYMAIL_API_KEY: "made-up-findymail-key-r2",
  PROSPEO_API_KEY: "made-up-prospeo-key-r3",
  ANYMAIL_FINDER_API_KEY: "made-up-anymail-key-r4",
  ENRICHLEY_API_KEY: "made-up-enrichley-key-r5",
  ANYAPI_API_KEY: "made-up-anyapi-key-r6",
};
const OPENAI = "api.openai.com";
const answerOf = (text) => ({
  output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ response: text }) }] }],
  usage: { input_tokens: 900, output_tokens: 40 },
});
const limitHeaders = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`x-ratelimit-${k}`, String(v)]));
const tpmLimit = (wait) => ({
  error: {
    message: `Rate limit reached for gpt-test in organization org-madeup on tokens per min (TPM): Limit 30000, Used 29500, Requested 900. Please try again in ${wait}. Visit https://platform.openai.com/account/rate-limits to learn more.`,
    type: "tokens", param: null, code: "rate_limit_exceeded",
  },
});

// ── R1 ──────────────────────────────────────────────────────────────────────
section("R1. The wait a 429 asks for");
check("durationMs: OpenAI's forms and plain seconds; anything else is none",
  durationMs("20ms") === 20 && durationMs("1.5s") === 1500 && durationMs("6m0s") === 360_000 && durationMs("1h2m3s") === 3_723_000 &&
    durationMs("30") === 30_000 && durationMs(" 2S ") === 2000 && [null, undefined, "", "abc", "5x", "1s2", "-3", "s"].every((v) => durationMs(v) === null));
const ask = (headers, json = null, error = null, now) => askedWaitMs({ headers: new Headers(headers), json, error }, now);
const NOW = Date.parse("2026-11-26T10:00:00Z");
check("retry-after-ms first, then Retry-After in seconds",
  ask({ "retry-after-ms": "250", "retry-after": "9" }) === 250 && ask({ "retry-after": "7" }) === 7000 && ask({ "retry-after": "1.5" }) === 1500);
check("Retry-After as a date: the time until then, never below 0",
  ask({ "retry-after": new Date(NOW + 30_000).toUTCString() }, null, null, NOW) === 30_000 && ask({ "retry-after": new Date(NOW - 5_000).toUTCString() }, null, null, NOW) === 0);
check("the answer's own words come before the reset headers (OpenAI's message gives this request's wait)",
  ask(limitHeaders({ "reset-tokens": "6m0s", "remaining-tokens": 0 }), tpmLimit("1.5s")) === 1500 &&
    ask({}, { error: { message: "Please try again in 20ms." } }) === 20 && ask({}, null, "HTTP 429: Please retry after 20 seconds.") === 20_000 &&
    ask({}, { message: "Too many requests, retry after 30s" }) === 30_000);
check("the reset header of the limit used up (its remaining is 0)",
  ask(limitHeaders({ "remaining-requests": 0, "reset-requests": "120ms", "remaining-tokens": 5000, "reset-tokens": "6m0s" })) === 120 &&
    ask(limitHeaders({ "remaining-requests": 12, "reset-requests": "1s", "remaining-tokens": 0, "reset-tokens": "45s" })) === 45_000);
check("... else the longest reset; a plain x-ratelimit-reset in seconds or as a Unix time",
  ask(limitHeaders({ "reset-requests": "1s", "reset-tokens": "20s" })) === 20_000 && ask({ "x-ratelimit-reset": "30" }) === 30_000 &&
    ask({ "x-ratelimit-reset": String(Math.floor(NOW / 1000) + 12) }, null, null, NOW) === 12_000 &&
    ask({ "x-ratelimit-reset": String(NOW + 4_000) }, null, null, NOW) === 4_000);
check("nothing usable: none (the caller backs off on its own)",
  ask({}) === null && ask({ "retry-after": "soon" }) === null && askedWaitMs({ headers: null, json: null, error: null }) === null);

// ── R2 ──────────────────────────────────────────────────────────────────────
section("R2. paidHttpJson: a rate limit waited out and the same request sent again");
const HOST = "api.made-up-vendor.example";
const URL_ = `https://${HOST}/v1/find`;
const always = { isRateLimit: () => true };
const go = (rule = always, body = JSON.stringify({ name: "Pat Example" })) => paidHttpJson(URL_, { method: "POST", headers: { "content-type": "application/json" }, body }, rule);
const totals0 = rateLimitWaits();

fresh();
plan(HOST, { status: 429, body: { error: "slow down" }, headers: { "retry-after": "2" } }, { status: 200, body: { ok: 1 } });
const a1 = await go();
check("a 429 then a 200: sent twice, answered once with the 200", a1.ok && a1.status === 200 && a1.json?.ok === 1 && sentTo(HOST).length === 2, JSON.stringify({ status: a1.status, sent: sent.length }));
check("... the same request both times", sent[0]?.body === sent[1]?.body && sent[0]?.path === sent[1]?.path);
check("... after the 2 s Retry-After asked for, and the waits are on the answer", same(slept, [2000]) && same(a1.rate_limited, { retries: 1, waited_ms: 2000 }), JSON.stringify({ slept, rl: a1.rate_limited }));

fresh();
plan(HOST, { status: 200, body: { ok: 2 } });
const plain = await go();
check("a 200 at once: one send, no wait, rate_limited null", plain.ok && sent.length === 1 && slept.length === 0 && plain.rate_limited === null);

fresh();
plan(HOST, { status: 429, headers: { "retry-after": "600" } }, { status: 200 });
await go();
check("each wait at most 60 s: a Retry-After of 10 minutes waits 60 s", same(slept, [RATE_LIMIT_RETRY.waitMaxMs]) && RATE_LIMIT_RETRY.waitMaxMs === 60_000, JSON.stringify(slept));

fresh();
plan(HOST, ...Array(5).fill({ status: 429, headers: { "retry-after": "1" } }));
const a3 = await go();
check("at most 3 retries: a 429 that never ends is sent 4 times, then answered as the 429 it is",
  sentTo(HOST).length === 4 && a3.status === 429 && !a3.ok && same(slept, [1000, 1000, 1000]) && same(a3.rate_limited, { retries: 3, waited_ms: 3000 }) && RATE_LIMIT_RETRY.retries === 3,
  JSON.stringify({ sent: sent.length, slept, rl: a3.rate_limited }));

fresh();
plan(HOST, ...Array(5).fill({ status: 429, headers: { "retry-after": "50" } }));
const a4 = await go();
check("at most 2 minutes of waiting in all: two waits of 50 s, a third would pass 120 s, so 3 sends",
  sentTo(HOST).length === 3 && same(slept, [50_000, 50_000]) && a4.status === 429 && RATE_LIMIT_RETRY.totalMaxMs === 120_000, JSON.stringify({ sent: sent.length, slept }));

fresh();
plan(HOST, ...Array(5).fill({ status: 429 }));
await go();
check("no hint at all: 2 s, 4 s, 8 s", same(slept, [2000, 4000, 8000]), JSON.stringify(slept));

fresh();
plan(HOST, { status: 429, headers: { "retry-after": "0" } }, { status: 200 });
await go();
check("a wait of 0 still waits a quarter second", same(slept, [RATE_LIMIT_RETRY.waitMinMs]) && RATE_LIMIT_RETRY.waitMinMs === 250, JSON.stringify(slept));

fresh();
jitter = 0.999;
plan(HOST, { status: 429, headers: { "retry-after": "2" } }, { status: 429, headers: { "retry-after": "600" } }, { status: 200 });
await go();
check("a little jitter (under half a second) on top, never past the 60 s cap", slept[0] === 2499 && slept[1] === 60_000, JSON.stringify(slept));

fresh();
plan(HOST, { status: 429, body: { error_code: "INSUFFICIENT_CREDITS" } }, { status: 200 });
const refused = await go({ isRateLimit: () => false });
check("a 429 the caller calls a refusal: sent once, no wait, answered as it is", sent.length === 1 && slept.length === 0 && refused.status === 429 && refused.rate_limited === null);

fresh();
plan(HOST, 0, { status: 200 });
const lost = await go();
check("a send with no answer (status 0) is never sent again here: the lost-send guard counts it", sent.length === 1 && slept.length === 0 && lost.status === 0 && lost.error === "ECONNRESET");

fresh();
plan(HOST, { status: 503 }, { status: 200 });
const busy = await go();
check("a 5xx is answered at once, as before (the row's own retry takes it)", sent.length === 1 && slept.length === 0 && busy.status === 503);

fresh();
plan(HOST, { status: 429, headers: { "retry-after": "1" } }, 0);
const thenLost = await go();
check("a 429, then no answer: two sends, the lost one answered as lost", sent.length === 2 && thenLost.status === 0 && same(thenLost.rate_limited, { retries: 1, waited_ms: 1000 }));

const totals = rateLimitWaits();
check("the process's totals for the heartbeat: the sends made again, the time waited, the calls still limited after their waits",
  totals.retries - totals0.retries === 1 + 1 + 3 + 2 + 3 + 1 + 2 + 1 && totals.waited_ms - totals0.waited_ms === 2000 + 60_000 + 3000 + 100_000 + 14_000 + 250 + 2499 + 60_000 + 1000 &&
    totals.gave_up - totals0.gave_up === 3,
  JSON.stringify({ totals0, totals }));

// ── R3 ──────────────────────────────────────────────────────────────────────
section("R3. ai_web: OpenAI's rate limits");
const aiConfig = { model: "gpt-test", tool: "none", answer: { response: { type: "string", description: "" } }, user_location: false };
const aiRun = (db, { row = { id: 7, run_force: [] }, config = aiConfig } = {}) =>
  ACTIONS.ai_web.run({ inputs: { prompt: "Write one made-up line about Example Dental." }, config, env: KEYS, settings, db, row, column: { key: "zz_line" } });
resetOpenAiRateLimits();

fresh();
let db = fakeDb();
plan(OPENAI,
  { status: 429, body: tpmLimit("1.5s"), headers: limitHeaders({ "limit-tokens": 30000, "remaining-tokens": 0, "limit-requests": 500, "remaining-requests": 499, "reset-tokens": "6m0s", "reset-requests": "120ms" }) },
  { status: 200, body: answerOf("A made-up line."), headers: limitHeaders({ "limit-tokens": 30000, "remaining-tokens": 28100, "limit-requests": 500, "remaining-requests": 498, "reset-tokens": "1.6s", "reset-requests": "240ms" }) });
const r1 = await aiRun(db);
check("a 429 rate limit, then the answer: the cell is done, OpenAI was sent the request twice",
  r1.status === "done" && r1.value?.response === "A made-up line." && sentTo(OPENAI).length === 2 && sent[0].body === sent[1].body, JSON.stringify({ status: r1.status, note: r1.note, sent: sent.length }));
check("... after the 1.5 s its message asked for, not the 6 minutes of the tokens reset", same(slept, [1500]), JSON.stringify(slept));
check("... its cost counted once (a 429 is not billed)", db.openaiSpend.length === 1 && db.openaiSpend[0] > 0, JSON.stringify(db.openaiSpend));
const rl = r1.run?.response?.rate_limit;
check("the run record keeps the rate-limit headers of the answer, the limits as numbers",
  same(rl, { limit_requests: 500, remaining_requests: 498, limit_tokens: 30000, remaining_tokens: 28100, reset_requests: "240ms", reset_tokens: "1.6s" }) && r1.run.http_status === 200,
  JSON.stringify(r1.run?.response));
check("... and the wait, beside the answer, usage and cost as before",
  same(r1.run.response.rate_limited, { retries: 1, waited_ms: 1500 }) && r1.run.response.answer?.response === "A made-up line." && r1.run.response.usage?.input_tokens === 900 &&
    typeof r1.run.response.cost_usd === "number");
const latest = openAiRateLimits();
check("the heartbeat's latest, per model: the token and request limits and what was left, with when",
  Object.keys(latest).join() === "gpt-test" && latest["gpt-test"].limit_tokens === 30000 && latest["gpt-test"].remaining_tokens === 28100 &&
    latest["gpt-test"].limit_requests === 500 && !Number.isNaN(Date.parse(latest["gpt-test"].at)), JSON.stringify(latest));

fresh();
db = fakeDb();
plan(OPENAI,
  { status: 429, body: tpmLimit("2s"), headers: limitHeaders({ "limit-tokens": 30000, "remaining-tokens": 0 }) },
  { status: 200, body: answerOf("Another made-up line.") });
const ranRecords = [];
const changed = new Map();
const viaEngine = await runRow({
  row: { id: 8, created_at: new Date(), run_force: [] }, table: { id: "t-r3", client_tag: "RLTEST_A" }, cells: new Map(), env: KEYS, db, settings,
  columns: [{ key: "zz_line", name: "Made-up line", kind: "action", action: "ai_web", phase: 1, position: 1, inputs: { prompt: '"Write another made-up line."' }, config: aiConfig }],
  hooks: { changed: (k, c) => changed.set(k, c), ran: (x) => ranRecords.push(x) },
});
check("through the engine: one call, one run record (done, with its wait), the cell done, the row not retried",
  viaEngine.calls === 1 && ranRecords.length === 1 && ranRecords[0].status === "done" && ranRecords[0].http_status === 200 && same(ranRecords[0].response?.rate_limited, { retries: 1, waited_ms: 2000 }) &&
    changed.get("zz_line")?.status === "done" && !viaEngine.retryable && !viaEngine.errors && sentTo(OPENAI).length === 2,
  JSON.stringify({ calls: viaEngine.calls, runs: ranRecords.length, retryable: viaEngine.retryable, cell: changed.get("zz_line")?.status }));
check("... an answer that carries no rate-limit headers leaves the latest as they were", openAiRateLimits()["gpt-test"]?.remaining_tokens === 28100, JSON.stringify(openAiRateLimits()));

fresh();
db = fakeDb();
plan(OPENAI, { status: 429, body: { error: { code: "insufficient_quota", type: "insufficient_quota", message: "You exceeded your current quota (made up)." } } }, { status: 200, body: answerOf("never") });
const quota = await aiRun(db);
check("insufficient_quota is never sent again: one send, no wait, the billing note, not retried",
  sentTo(OPENAI).length === 1 && slept.length === 0 && quota.status === "error" && quota.retryable === false &&
    quota.note === "OpenAI refused for billing (insufficient_quota), so it is not sent again" && db.openaiSpend.length === 0, JSON.stringify({ note: quota.note, sent: sent.length }));

fresh();
db = fakeDb();
plan(OPENAI, { status: 429, body: { error: { code: "made_up_code", type: "made_up", message: "Your monthly quota is used up (made up)." } } }, { status: 200, body: answerOf("never") });
const words = await aiRun(db);
check("a 429 with no known code that speaks of a quota is not waited out either: one send, answered as before (the row's retry)",
  sentTo(OPENAI).length === 1 && slept.length === 0 && words.status === "error" && words.retryable === true && /^OpenAI: HTTP 429/.test(words.note ?? ""), JSON.stringify({ note: words.note }));
check("the rule itself: rate_limit_exceeded is a rate limit even when its message names billing; billing codes and quota words never",
  openAiRateLimited({ status: 429, json: { error: { code: "rate_limit_exceeded", message: "Add a payment method at https://platform.openai.com/account/billing (made up)." } } }) &&
    openAiRateLimited({ status: 429, json: null }) && openAiRateLimited({ status: 429, json: { error: { type: "requests", message: "made up" } } }) &&
    !openAiRateLimited({ status: 429, json: { error: { code: "insufficient_quota" } } }) && !openAiRateLimited({ status: 429, json: { error: { type: "insufficient_quota" } } }) &&
    !openAiRateLimited({ status: 429, json: { error: { code: "made_up_spend_limit_exceeded" } } }) && !openAiRateLimited({ status: 429, json: { error: { message: "billing hard limit (made up)" } } }) &&
    !openAiRateLimited({ status: 500, json: null }));

fresh();
db = fakeDb();
plan(OPENAI, ...Array(5).fill({ status: 429, body: tpmLimit("1s") }));
const capped4 = await aiRun(db);
check("a rate limit past the caps: 4 sends, then the row's retry as before (retryable), nothing billed",
  sentTo(OPENAI).length === 4 && same(slept, [1000, 1000, 1000]) && capped4.status === "error" && capped4.retryable === true && /^OpenAI: HTTP 429/.test(capped4.note ?? "") &&
    db.openaiSpend.length === 0, JSON.stringify({ sent: sent.length, slept, note: capped4.note }));
check("... its run record keeps OpenAI's answer and the waits", capped4.run?.http_status === 429 && capped4.run.response?.error?.code === "rate_limit_exceeded" &&
  same(capped4.run.response.rate_limited, { retries: 3, waited_ms: 3000 }), JSON.stringify(capped4.run?.response).slice(0, 300));

fresh();
db = fakeDb({ lost: 2 });
plan(OPENAI, { status: 200, body: answerOf("never") });
const guarded = await aiRun(db);
check("the lost-send guard as it was: sent twice with no answer, nothing is sent", sent.length === 0 && guarded.status === "error" && /Sent 2 times with no answer/.test(guarded.note ?? ""), guarded.note);

fresh();
db = fakeDb({ lost: 1 });
plan(OPENAI, 0, { status: 200, body: answerOf("never") });
const lostAi = await aiRun(db);
check("a send with no answer: once, no wait, tried again by the row (its record has no HTTP status, so the guard counts it)",
  sent.length === 1 && slept.length === 0 && lostAi.status === "error" && lostAi.retryable === true && lostAi.run?.http_status === null && db.openaiSpend.length === 0,
  JSON.stringify({ sent: sent.length, run: lostAi.run }));

// ── R4 ──────────────────────────────────────────────────────────────────────
section("R4. The email finders and Enrichley");
const FINDYMAIL = "app.findymail.com";
const PROSPEO = "api.prospeo.io";
const ENRICHLEY = "api.enrichley.io";
const ANYMAIL = "api.anymailfinder.com";
const ctx = (db, inputs, extra = {}) => ({ inputs, config: {}, env: KEYS, db, settings, row: { id: 9, run_force: [] }, column: { key: "find_work_email_findymail" }, ...extra });
const person = { full_name: "Pat Example", company_domain: "example-dental.example" };

fresh();
db = fakeDb();
plan(FINDYMAIL, { status: 429, body: { message: "Too many requests" }, headers: { "retry-after": "3" } }, { status: 200, body: { contact: { name: "Pat Example", domain: "example-dental.example", email: "pat@example-dental.example" } } });
const f1 = await findymailByName(ctx(db, person));
check("Findymail: a 429, then the address: found, sent twice, one of the day's calls taken",
  f1.status === "done" && f1.value?.email === "pat@example-dental.example" && sentTo(FINDYMAIL).length === 2 && same(db.vendorCalls, ["findymail_calls"]) && same(slept, [3000]),
  JSON.stringify({ status: f1.status, note: f1.note, calls: db.vendorCalls, slept }));
check("... its run record keeps the answer and the wait, never the key",
  f1.run?.response?.contact?.email === "pat@example-dental.example" && same(f1.run.response.rate_limited, { retries: 1, waited_ms: 3000 }) && f1.run.http_status === 200 &&
    !JSON.stringify(f1).includes(KEYS.FINDYMAIL_API_KEY));

fresh();
db = fakeDb();
plan(FINDYMAIL, { status: 402, body: { message: "No credits left" } }, { status: 200, body: {} });
const f402 = await findymailByName(ctx(db, person));
check("Findymail out of credits (402): one send, not retried", sentTo(FINDYMAIL).length === 1 && slept.length === 0 && f402.retryable === false && /out of credits/.test(f402.note ?? ""));

fresh();
db = fakeDb();
plan(FINDYMAIL, { status: 422, body: { message: "The domain field must be a valid domain." } }, { status: 200, body: {} });
const f422 = await findymailByName(ctx(db, person));
check("Findymail refusing the input (422, a domain it can't search): no email from Findymail, not an error, so the next finder runs; one send, no retry",
  f422.status === "empty" && /^Findymail could not use this input \(HTTP 422\)/.test(f422.note ?? "") && f422.retryable === undefined && sentTo(FINDYMAIL).length === 1 && slept.length === 0 &&
    f422.run?.http_status === 422 && same(db.vendorCalls, ["findymail_calls"]),
  JSON.stringify({ status: f422.status, note: f422.note, sent: sentTo(FINDYMAIL).length }));

fresh();
db = fakeDb();
plan(FINDYMAIL, { status: 400, body: { message: "Bad request" } }, { status: 200, body: {} });
const f400 = await findymailByName(ctx(db, person));
check("... any other 4xx (400) is still an error, as before", f400.status === "error" && f400.retryable === false && /refused the request \(HTTP 400\)/.test(f400.note ?? ""), JSON.stringify({ note: f400.note }));

// A company domain that can't work (2026-12-11): the by-name finders send nothing and take no call of the day.
check("companyDomainProblem: an IP address (v4 or v6, with a scheme or a port too), a link page or short link (a page on one too)",
  companyDomainProblem("192.0.2.10") === DOMAIN_PROBLEMS.ip && companyDomainProblem("http://192.0.2.10:8080/x") === DOMAIN_PROBLEMS.ip &&
    companyDomainProblem("[2001:db8::1]") === DOMAIN_PROBLEMS.ip && companyDomainProblem("linktr.ee") === DOMAIN_PROBLEMS.linkPage &&
    companyDomainProblem("https://pat.carrd.co") === DOMAIN_PROBLEMS.linkPage && companyDomainProblem("bit.ly/x1") === DOMAIN_PROBLEMS.linkPage);
check("... upper case, www. and http(s):// don't matter; a .co.uk domain, the tests' made-up .example ones, a made-up ending, a free-mail host, empty, or nothing read as a host, are left as before",
  companyDomainProblem("WWW.LINKTR.EE") === DOMAIN_PROBLEMS.linkPage && companyDomainProblem("HTTPS://BIT.LY/x1") === DOMAIN_PROBLEMS.linkPage &&
    companyDomainProblem("example-dental.co.uk") === null && companyDomainProblem("https://www.Example-Dental.CO.UK/about") === null && companyDomainProblem(person.company_domain) === null &&
    [null, undefined, "", "  ", "acme dental.com", "x.c0m", "HTTPS://X.C0M", "localhost", "N/A", "gmail.com", "https://www.Gmail.com/", "comcast.net"].every((d) => companyDomainProblem(d) === null));

fresh();
db = fakeDb();
const unusable = { "192.0.2.10": DOMAIN_PROBLEMS.ip, "linktr.ee": DOMAIN_PROBLEMS.linkPage };
const skipped = [];
for (const [d, why] of Object.entries(unusable)) {
  for (const find of [findymailByName, prospeoByName]) skipped.push({ why, r: await find(ctx(db, { full_name: "Pat Example", company_domain: d })) });
}
check("Findymail and Prospeo by name with an IP address or linktr.ee: nothing sent, no call of the day, no email from them, so the next finder runs",
  skipped.length === 4 && skipped.every(({ why, r }) => r.status === "empty" && r.note === `No company domain to search with (${why}), so nothing was sent`) &&
    sent.length === 0 && db.vendorCalls.length === 0,
  JSON.stringify({ notes: skipped.map((s) => s.r.note), sent: sent.length, calls: db.vendorCalls }));

fresh();
db = fakeDb();
plan(FINDYMAIL, { status: 200, body: {} }, { status: 200, body: {} });
plan(PROSPEO, { status: 400, body: { error: true, error_code: "NO_MATCH" } }, { status: 400, body: { error: true, error_code: "NO_MATCH" } });
const stillSent = [];
for (const d of ["x.c0m", "gmail.com"]) {
  for (const find of [findymailByName, prospeoByName]) stillSent.push(await find(ctx(db, { full_name: "Pat Example", company_domain: d })));
}
check("... a made-up ending (x.c0m) or a free-mail host (gmail.com) is still sent by name, as before: one send and one call of the day each",
  stillSent.every((r) => r.status === "empty" && / found no email$/.test(r.note ?? "")) && sentTo(FINDYMAIL).length === 2 && sentTo(PROSPEO).length === 2 &&
    same(sentTo(FINDYMAIL).map((x) => JSON.parse(x.body).domain), ["x.c0m", "gmail.com"]) &&
    same(db.vendorCalls, ["findymail_calls", "prospeo_calls", "findymail_calls", "prospeo_calls"]),
  JSON.stringify({ notes: stillSent.map((r) => r.note), sent: sent.length, calls: db.vendorCalls }));

fresh();
db = fakeDb();
plan(FINDYMAIL, { status: 200, body: { contact: { name: "Pat Example", domain: "example-dental.co.uk", email: "pat@example-dental.co.uk" } } });
plan(PROSPEO, { status: 200, body: { error: false, person: { full_name: "Pat Example", email: { status: "VERIFIED", revealed: true, email: "pat@example-dental.co.uk" } } } });
const fCo = await findymailByName(ctx(db, { full_name: "Pat Example", company_domain: "www.example-dental.co.uk" }));
const pCo = await prospeoByName(ctx(db, { full_name: "Pat Example", company_domain: "www.example-dental.co.uk" }));
check("... a normal domain is sent as before, as it was given, one call of the day each",
  fCo.status === "done" && pCo.status === "done" && sentTo(FINDYMAIL).length === 1 && sentTo(PROSPEO).length === 1 &&
    JSON.parse(sentTo(FINDYMAIL)[0].body).domain === "www.example-dental.co.uk" && JSON.parse(sentTo(PROSPEO)[0].body).data?.company_website === "www.example-dental.co.uk" &&
    same(db.vendorCalls, ["findymail_calls", "prospeo_calls"]),
  JSON.stringify({ f: fCo.note, p: pCo.note, calls: db.vendorCalls }));

const AM_NAME = (domain) => ({ url: `https://${ANYMAIL}/v5.1/find-email/person`, method: "POST", body: { full_name: "Pat Example", domain, company_name: "Example Dental" } });
fresh();
db = fakeDb();
const amIp = await anymailFinder(ctx(db, AM_NAME("192.0.2.10")));
check("Anymail Finder by name with an IP address: nothing sent, no call of the day",
  amIp.status === "empty" && amIp.note === `No company domain to search with (${DOMAIN_PROBLEMS.ip}), so nothing was sent` && sent.length === 0 && db.vendorCalls.length === 0,
  JSON.stringify({ ip: amIp.note, sent: sent.length }));

fresh();
db = fakeDb();
const amNotFound = { status: 200, body: { success: true, results: { email: null, validation: null } } };
plan(ANYMAIL, { status: 200, body: { success: true, results: { email: "pat@example-dental.example", validation: "valid" } } }, amNotFound, amNotFound);
const amLinkPage = await anymailFinder(ctx(db, AM_NAME("linktr.ee")));
const amMadeUp = await anymailFinder(ctx(db, AM_NAME("x.c0m")));
const amFreeMail = await anymailFinder(ctx(db, AM_NAME("gmail.com")));
check("... with linktr.ee, a made-up ending or gmail.com it is still sent, as before, one call of the day each",
  amLinkPage.status === "done" && amMadeUp.status === "empty" && amFreeMail.status === "empty" &&
    same(sentTo(ANYMAIL).map((x) => JSON.parse(x.body).domain), ["linktr.ee", "x.c0m", "gmail.com"]) && same(db.vendorCalls, Array(3).fill("anymail_finder_calls")),
  JSON.stringify({ link: amLinkPage.note, madeUp: amMadeUp.note, free: amFreeMail.note, sent: sentTo(ANYMAIL).length }));

fresh();
db = fakeDb();
plan(PROSPEO, { status: 429, body: { error: true, error_code: "INSUFFICIENT_CREDITS" } }, { status: 200, body: {} });
const p1 = await prospeoByName(ctx(db, person));
check("Prospeo's INSUFFICIENT_CREDITS on a 429 is never sent again: one send, no wait, out of credits",
  sentTo(PROSPEO).length === 1 && slept.length === 0 && p1.status === "error" && p1.retryable === false && p1.note === "Prospeo: the account is out of credits", JSON.stringify({ note: p1.note }));

fresh();
db = fakeDb();
plan(PROSPEO, { status: 429, body: { error: true, error_code: "RATE_LIMITED" } }, { status: 200, body: { error: false, person: { full_name: "Pat Example", email: { status: "VERIFIED", revealed: true, email: "pat@example-dental.example" } } } });
const p2 = await prospeoByName(ctx(db, person));
check("Prospeo's RATE_LIMITED: waited out (2 s with no hint) and found", p2.status === "done" && p2.value?.email === "pat@example-dental.example" && sentTo(PROSPEO).length === 2 && same(slept, [2000]));

fresh();
db = fakeDb();
plan(ENRICHLEY, { status: 429, body: { error: "Insufficient credits remaining (made up)" } }, { status: 200, body: { email: "pat@example-dental.example", valid: true, result: "ok" } });
const e1 = await enrichleyVerify(ctx(db, { email: "pat@example-dental.example" }));
check("Enrichley: a 429 that reads as out of credits is not waited out; answered as before",
  sentTo(ENRICHLEY).length === 1 && slept.length === 0 && e1.status === "error" && e1.note === "Enrichley: rate limited (HTTP 429), tried again later" && e1.retryable === true, JSON.stringify({ note: e1.note }));

fresh();
db = fakeDb();
plan(ENRICHLEY, ...Array(5).fill({ status: 429, body: { error: "Too many requests" } }));
const e2 = await enrichleyVerify(ctx(db, { email: "pat@example-dental.example" }));
check("Enrichley past the caps: 4 sends on one of the day's calls, then the row's retry as before",
  sentTo(ENRICHLEY).length === 4 && same(db.vendorCalls, ["enrichley_calls"]) && same(slept, [2000, 4000, 8000]) && e2.retryable === true && e2.note === "Enrichley: rate limited (HTTP 429), tried again later",
  JSON.stringify({ sent: sent.length, calls: db.vendorCalls, slept, note: e2.note }));

fresh();
db = fakeDb();
plan(ANYMAIL, { status: 429, body: { error: "rate_limited" }, headers: { "x-ratelimit-reset": "5" } }, { status: 200, body: { success: true, results: { email: "pat@example-dental.example", validation: "valid" } } });
const am = await anymailFinder(ctx(db, { url: `https://${ANYMAIL}/v5.1/find-email/person`, method: "POST", body: { full_name: "Pat Example", domain: "example-dental.example" } }));
check("Anymail Finder: the x-ratelimit-reset wait, then found", am.status === "done" && sentTo(ANYMAIL).length === 2 && same(slept, [5000]) && same(db.vendorCalls, ["anymail_finder_calls"]));

// Anymail Finder's refusals of an input, in the shape our run records hold (2026-12-10): no email from it, so the next step runs.
const AM_PERSON = { url: `https://${ANYMAIL}/v5.1/find-email/person`, method: "POST", body: { full_name: "Hana", domain: "example-dental.example" } };
fresh();
db = fakeDb();
plan(ANYMAIL, { status: 400, body: { error: "bad_request", input: { full_name: "Hana", not_found_error: false }, success: false, error_explained: 'The "full_name" should contain at least a first and last name.' } });
const amName = await anymailFinder(ctx(db, AM_PERSON));
check("Anymail Finder refusing a name (400 bad_request naming full_name): no email from Anymail Finder, not an error, so the next step runs; one send, no retry",
  amName.status === "empty" && /^Anymail Finder could not use this input \(HTTP 400\): The "full_name" should contain/.test(amName.note ?? "") && amName.retryable === undefined &&
    sentTo(ANYMAIL).length === 1 && slept.length === 0 && amName.run?.http_status === 400 && same(db.vendorCalls, ["anymail_finder_calls"]),
  JSON.stringify({ status: amName.status, note: amName.note, sent: sentTo(ANYMAIL).length }));

fresh();
db = fakeDb();
plan(ANYMAIL, { status: 400, body: { error: "bad_request", input: { linkedin_url: "https://www.linkedin.com/in/pat~example" }, success: false, error_explained: 'Please enter a valid "linkedin_url".' } });
const amLink = await anymailFinder(ctx(db, { url: `https://${ANYMAIL}/v5.1/find-email/linkedin-url`, method: "POST", body: { linkedin_url: "https://www.linkedin.com/in/pat~example" } }));
check("... a LinkedIn link it refuses (400 naming linkedin_url): no email from Anymail Finder",
  amLink.status === "empty" && /could not use this input \(HTTP 400\): Please enter a valid "linkedin_url"/.test(amLink.note ?? "") && sentTo(ANYMAIL).length === 1,
  JSON.stringify({ status: amLink.status, note: amLink.note }));

fresh();
db = fakeDb();
plan(ANYMAIL, { status: 400, body: { error: "bad_request", success: false, error_explained: "Something else is wrong with this request." } });
const amOther = await anymailFinder(ctx(db, AM_PERSON));
check("... any other 400 is still an error, not tried again, as before",
  amOther.status === "error" && amOther.retryable === false && /^Anymail Finder refused the request \(HTTP 400\)/.test(amOther.note ?? ""), JSON.stringify({ note: amOther.note }));

fresh();
db = fakeDb();
plan(ANYMAIL, { status: 401, body: { error: "unauthorized", error_explained: 'The "full_name" field (made up) and the key are wrong.' } });
const am401 = await anymailFinder(ctx(db, AM_PERSON));
check("... and a refused key (401) is the key's error, even when its text names an input",
  am401.status === "error" && am401.retryable === false && am401.note === "Anymail Finder refused ANYMAIL_FINDER_API_KEY (HTTP 401)", JSON.stringify({ note: am401.note }));

// Anymail Finder's slow answers reached the 60 s the others get (973 sends dropped in 14 days to 12-10): it alone waits 120 s.
fresh();
db = fakeDb();
plan(ANYMAIL, "timeout");
const amSlow = await anymailFinder(ctx(db, AM_PERSON));
plan(FINDYMAIL, "timeout");
const fSlow = await findymailByName(ctx(db, person));
check("Anymail Finder waits 120 s for an answer and Findymail still 60 s; a dropped send is tried again by the row, as before",
  ANYMAIL_TIMEOUT_MS === 120_000 && amSlow.status === "error" && amSlow.retryable === true && /no answer \(timed out after 120s\)/.test(amSlow.note ?? "") &&
    fSlow.status === "error" && fSlow.retryable === true && /no answer \(timed out after 60s\)/.test(fSlow.note ?? "") && slept.length === 0,
  JSON.stringify({ anymail: amSlow.note, findymail: fSlow.note }));

check("the vendors' rule: a plain 429 is a rate limit; credits, quota, billing or payment words never",
  vendorRateLimited({ status: 429, json: { message: "Too many requests" }, error: "HTTP 429: ..." }) && vendorRateLimited({ status: 429, json: null, error: null }) &&
    !vendorRateLimited({ status: 429, json: { error_code: "INSUFFICIENT_CREDITS" }, error: null }) && !vendorRateLimited({ status: 429, json: null, error: "HTTP 429: monthly quota reached" }) &&
    !vendorRateLimited({ status: 429, json: { message: "Payment required" }, error: null }) && !vendorRateLimited({ status: 402, json: null, error: null }));

fresh();
db = fakeDb({ lost: 2 });
plan(FINDYMAIL, { status: 200, body: { contact: { email: "pat@example-dental.example" } } });
const fg = await ACTIONS.findymail_find_work_email.run(ctx(db, person));
check("the keyed step's lost-send guard as it was: sent twice with no answer, nothing is sent and no call is taken",
  sent.length === 0 && db.vendorCalls.length === 0 && fg.status === "error" && /Sent 2 times with no answer/.test(fg.note ?? ""), JSON.stringify(fg));

fresh();
db = fakeDb();
plan(FINDYMAIL, 0, { status: 200, body: {} });
const fl = await findymailByName(ctx(db, person));
check("a finder's send with no answer: once, no wait, tried again by the row, no HTTP status kept",
  sent.length === 1 && slept.length === 0 && fl.retryable === true && fl.run?.http_status === null && /no answer/.test(fl.note ?? ""), JSON.stringify(fl));

// ── R5 ──────────────────────────────────────────────────────────────────────
section("R5. The worker");
const ws = readFileSync(new URL("./enrich-worker.mjs", import.meta.url), "utf8");
const mainSrc = ws.slice(ws.indexOf("async function main()"));
check("the housekeeping pool: its own, 3 connections, the same timeouts as the others",
  /const housekeepingPool = new pg\.Pool\(\{[^}]*max: 3,[^}]*connectionTimeoutMillis: 30_000,[^}]*query_timeout: 70_000,/.test(ws) &&
    /housekeepingPool\.on\("error"/.test(ws));
check("the 60-second block, unchanged in order, runs in the background function with its busy flag, the loop never awaiting it",
  /async function housekeeping\(\) \{\s*housekeepingBusy = true;\s*try \{\s*if \(Date\.now\(\) - lastSweep > 60_000\) \{\s*await reclaimStale\(\);\s*await releaseHeld\(\);\s*await moveUploads\(\);\s*await copyPulls\(\);\s*await releaseHeldPeople\(\);\s*await handBackPulls\(\);\s*await sweepDuplicates\(\);\s*lastSweep = Date\.now\(\);/.test(ws) &&
    mainSrc.includes("if (!housekeepingBusy) housekeepingInFlight = housekeeping();") && !/await (reclaimStale|releaseHeld|moveUploads|copyPulls|releaseHeldPeople|handBackPulls|sweepDuplicates)\(\)/.test(mainSrc));
check("... and so does the heartbeat, 10 s apart, a failure logged and never thrown",
  /async function beat\(\) \{\s*beatBusy = true;\s*try \{\s*if \(Date\.now\(\) - lastBeat > 10_000\) \{\s*try \{\s*await heartbeat\(\);\s*\} catch \(e\) \{\s*log\(`heartbeat: /.test(ws) &&
    mainSrc.includes("if (!beatBusy) beatInFlight = beat();") && !/await heartbeat\(\);/.test(mainSrc));
check("the block's steps and the heartbeat use the housekeeping pool, never a row slot's",
  ["releaseHeldRows(housekeepingPool)", "moveUploadRows(housekeepingPool, { settings, log })", "copyPullNoEmail(housekeepingPool, { settings, log })",
    "releaseHeldPeopleRows(housekeepingPool)", "handBackFound(housekeepingPool, { log })", "originalsSummary(housekeepingPool), spentToday(housekeepingPool)"].every((s) => ws.includes(s)) &&
    /async function reclaimStale\(\) \{\s*try \{\s*const \{ rowCount \} = await housekeepingPool\.query\(/.test(ws) && /await housekeepingPool\.query\(\s*`INSERT INTO enrich_worker_state/.test(ws));
check("a finished row's slot is claimed for at once: no fixed sleep while slots are free, POLL_MS only when nothing was claimable",
  mainSrc.includes("safeProcess(r).finally(rowFinished);") && mainSrc.includes("if (claimed.length && inFlight < CONCURRENCY) continue;") &&
    mainSrc.includes("const seen = wakes;") && mainSrc.includes("await untilWoken(seen, POLL_MS);") && !/sleep\(claimed\.length/.test(ws) &&
    /function wake\(\) \{\s*wakes\+\+;\s*wakeLoop\?\.\(\);\s*\}/.test(ws) && /function rowFinished\(\) \{\s*inFlight--;\s*wake\(\);\s*\}/.test(ws) &&
    /if \(wakes !== seen\) return Promise\.resolve\(\);/.test(ws));
check("... and a question job with more to do still takes its next step a quarter second after the last while rows are in flight",
  /\} finally \{\s*questionBusy = false;\s*(\/\/[^\n]*\n\s*)*if \(!questionState\.idle && inFlight > 0\) setTimeout\(wake, 250\)\.unref\(\);\s*\}/.test(ws));
check("a draining worker (ENRICH_ONCE) exits only after a claim that followed the last block",
  /if \(ONCE && !claimed\.length && inFlight === 0 && !housekeepingBusy && housekept === blocksBefore &&/.test(mainSrc) && /const blocksBefore = housekept;\s*const free = CONCURRENCY - inFlight;/.test(mainSrc));
check("a stopping worker waits for the block and the heartbeat in flight, writes the stopping heartbeat last, then closes their pool, then the main pool",
  /await housekeepingInFlight;\s*await beatInFlight;\s*await heartbeat\(\{ stopping: true \}\)\.catch\(\(\) => \{\}\);\s*await housekeepingPool\.end\(\)\.catch\(\(\) => \{\}\);[\s\S]*await pool\.end\(\)/.test(mainSrc));
check("promotion: at most one round per client every 2 minutes, timed from the check that asked",
  /const PROMOTE_EVERY_MS = 2 \* 60_000;/.test(ws) && /const checkedAt = Date\.now\(\);/.test(ws) &&
    /if \(checkedAt - \(promotedAt\.get\(tag\) \?\? 0\) < PROMOTE_EVERY_MS\) continue;\s*promotedAt\.set\(tag, checkedAt\);/.test(ws) && /const PROMOTE_CHECK_MS = 60_000;/.test(ws));
check("waiting rows are swept every 5 minutes", /const SWEEP_WAITING_MS = 5 \* 60_000;/.test(ws));
check("the heartbeat carries OpenAI's latest rate-limit headers and the waits",
  ws.includes("openai_rate_limits: openAiRateLimits(),") && ws.includes("rate_limit_waits: rateLimitWaits(),"));

// ── R6 ──────────────────────────────────────────────────────────────────────
section("R6. AnyAPI (C8, the Facebook steps)");
const ANYAPI = "api.getanyapi.com";
const SEARCH_OK = { output: { found: true, data: { results: [] } }, costUsd: 0.00044, replayed: false, source: { name: "Search Lane A" }, resultId: "r1" };
/**
 * The settings with company pulls, the Facebook switch and its page searches on for the client (free links first: the
 * search is held back for a client whose page searches are off).
 */
const FB_SETTINGS = settingsFrom([
  {
    key: "spend_caps",
    value: {
      openai_usd_per_day: { pipeline: 5, fit: 5 },
      vendor_calls_per_day: { findymail: 100, prospeo: 100, anymail_finder: 100, enrichley: 100, anyapi: 100 },
    },
  },
  { key: "company_pipeline", value: { enabled: true, tags: ["RLTEST_FB"] } },
  { key: "facebook_emails", value: { enabled: true, tags: ["RLTEST_FB"], search: true } },
]);
const fbCtx = (db, extra = {}) => ({
  inputs: { query: "Zqxfb Shine Cleaning Northfield IL facebook", company: "Zqxfb Shine Cleaning" }, config: {}, env: KEYS, db, settings: FB_SETTINGS,
  table: { client_tag: "RLTEST_FB" }, row: { id: 9, run_force: [] }, column: { key: "facebook_search" }, ...extra,
});
const search = (c) => FACEBOOK_ACTIONS.anyapi_google_search.run(c);

fresh();
resetAnyApi();
db = fakeDb();
plan(ANYAPI, { status: 429, body: { error: "this API is at capacity right now and nothing was charged; it is safe to retry after a short wait", code: "lane_capacity_full" }, headers: { "retry-after": "2" } }, { status: 200, body: SEARCH_OK });
const s1 = await search(fbCtx(db));
check("a 429 lane_capacity_full, then the answer: sent twice, waited as asked, one of the day's calls taken, its cost counted once",
  s1.status === "done" && sentTo(ANYAPI).length === 2 && same(db.vendorCalls, ["anyapi_calls"]) && same(slept, [2000]) && same(db.anyapiUsd, [0.00044]) &&
    same(s1.run?.response?.rate_limited, { retries: 1, waited_ms: 2000 }) && !JSON.stringify(s1).includes(KEYS.ANYAPI_API_KEY),
  JSON.stringify({ status: s1.status, note: s1.note, calls: db.vendorCalls, slept, usd: db.anyapiUsd }));

fresh();
resetAnyApi();
db = fakeDb();
plan(ANYAPI, { status: 402, body: { error: "This API key has reached its spend limit", code: "insufficient_balance" } }, { status: 200, body: SEARCH_OK }, { status: 200, body: SEARCH_OK });
const s402 = await search(fbCtx(db));
const s402b = await search(fbCtx(db, { inputs: { query: "another made-up query", company: "Zqxfb Another Cleaning" } }));
check("a 402: one send, never sent again in place; the cell waits and every AnyAPI call pauses (the next one sends nothing, takes no call)",
  sentTo(ANYAPI).length === 1 && slept.length === 0 && s402.status === "needs_key" && /^AnyAPI calls are paused until 00:00 UTC/.test(s402.note ?? "") &&
    s402b.status === "needs_key" && same(db.vendorCalls, ["anyapi_calls"]),
  JSON.stringify({ s402, s402b, calls: db.vendorCalls }));

fresh();
resetAnyApi();
db = fakeDb();
plan(ANYAPI, { status: 429, body: { error: "This API key has reached its daily spend limit", code: "spend_limit_reached" }, headers: { "retry-after": "2" } }, { status: 200, body: SEARCH_OK });
const sSpend = await search(fbCtx(db));
const sSpendNext = await search(fbCtx(db, { inputs: { query: "another made-up query", company: "Zqxfb Another Cleaning" } }));
check("a 429 that is the key's spend limit, not a rate limit: one send, never waited out in place (its Retry-After ignored); the cell waits and every AnyAPI call pauses until the next UTC day, as for a 402",
  sentTo(ANYAPI).length === 1 && slept.length === 0 && sSpend.status === "needs_key" &&
    /^AnyAPI calls are paused until 00:00 UTC: the balance or the key's spend limit is used up \(HTTP 429 spend_limit_reached\)$/.test(sSpend.note ?? "") &&
    sSpendNext.status === "needs_key" && same(db.vendorCalls, ["anyapi_calls"]),
  JSON.stringify({ sSpend, sSpendNext, calls: db.vendorCalls }));

fresh();
resetAnyApi();
db = fakeDb();
plan(ANYAPI, { status: 401, body: { error: "Invalid API key", code: "unauthorized" } }, { status: 200, body: SEARCH_OK });
const s401 = await search(fbCtx(db));
check("a 401: one send, never sent again in place; the cell waits (the calls paused 60 minutes)",
  sentTo(ANYAPI).length === 1 && slept.length === 0 && s401.status === "needs_key" && /AnyAPI refused ANYAPI_API_KEY \(HTTP 401 unauthorized\)/.test(s401.note ?? ""),
  JSON.stringify(s401));

fresh();
resetAnyApi();
db = fakeDb({ lost: 2 });
plan(ANYAPI, { status: 200, body: SEARCH_OK });
const sLost = await search(fbCtx(db));
check("the lost-send guard: a cell sent twice with no answer is not sent again (no call taken), until a person re-runs it",
  sentTo(ANYAPI).length === 0 && sLost.status === "error" && /Sent 2 times with no answer/.test(sLost.note ?? "") && db.vendorCalls.length === 0);
const sForced = await search(fbCtx(db, { row: { id: 9, run_force: ["facebook_search"] } }));
check("... a forced re-run sends it once more", sentTo(ANYAPI).length === 1 && sForced.status === "done");
resetAnyApi();

console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
