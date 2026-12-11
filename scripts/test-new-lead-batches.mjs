#!/usr/bin/env node
// New-lead batches (ask 1, step 3; migration 153): scripts/lib/new-leads/settings.mjs,
// migration 153, and the settings route's save of the switch (src/lib/companies/server.ts,
// PUT /api/companies/settings).
//
// LOCAL DATABASE ONLY. It applies 153 (idempotent) and leaves it applied. It
// saves every enrich_settings row the settings route reads before it starts and
// puts them back as they were at the end (the route rewrites the sheet's rows on
// every save). Nothing reaches a network: fetch and DNS are refused, the audit
// log is a stand-in, and no key is read.
//
//   node --env-file=.env.local scripts/test-new-lead-batches.mjs
//
//   A. pure: the defaults, reading a row, the save's checks, dollars into
//      credits, the next batch day
//   B. migration 153 applied twice, its row, a row already there left alone
//   C. the route: read, save, the switch's rules, first_batch, the audit line,
//      409, a save that leaves it out, unknown keys kept, refusals
//   Z. the settings back

import pg from "pg";
import dns from "node:dns";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";
import {
  NEW_LEAD_DAYS_MAX, NEW_LEAD_DEFAULTS, NEW_LEAD_SETTING_KEY, cleanNewLeadBatches, creditsFor, newLeadBatchesFrom, newLeadBudget,
  nextBatchDay,
} from "./lib/new-leads/settings.mjs";

const url = process.env.DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  console.error("Refusing to run: DATABASE_URL must point at the local database (127.0.0.1 / localhost).");
  process.exit(1);
}
for (const k of ["OPENAI_API_KEY", "REOON_API_KEY", "AIARK_API_KEY", "EMAILBISON_API_KEY", "EMAILBISON_KEYS", "ANTHROPIC_API_KEY"]) delete process.env[k];

let passed = 0;
let failed = 0;
function ok(name, cond, detail = "") {
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${!cond && detail ? ` : ${String(detail).slice(0, 900)}` : ""}`);
}
const sec = (s) => console.log(`\n${s}`);
const source = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysSorted = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, keysSorted(o[k])])) : o);
const sameObj = (a, b) => same(keysSorted(a), keysSorted(b));
const defaultsCopy = () => ({ ...NEW_LEAD_DEFAULTS, tags: [], exclude_tags: [], days: [...NEW_LEAD_DEFAULTS.days] });

// ── No network ──────────────────────────────────────────────────────────────

const net = { refused: 0, dns: 0 };
globalThis.fetch = async () => {
  net.refused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};
for (const name of ["resolveMx", "resolve", "resolve4", "resolve6", "resolveAny", "lookup"]) {
  dns.promises[name] = async () => {
    net.dns++;
    throw Object.assign(new Error("DNS refused: this test allows no network"), { code: "ECONNREFUSED" });
  };
}

// ── The route's TypeScript, compiled as it is imported ──────────────────────

const require = createRequire(import.meta.url);
const SRC = new URL("../src/", import.meta.url).href;
const STUBS = {
  "next/server": `export class NextRequest {}
export class NextResponse {
  static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; }
}`,
  "@/lib/enrich/auth": `import { NextResponse } from "next/server";
import { hasPermission } from "@/types/auth";
export async function requireRole(min) {
  const t = globalThis.__nlTest;
  if (!t.role) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!hasPermission(t.role, min)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { user: { id: t.userId }, role: t.role };
}`,
  "@/lib/api/log-audit": `export async function logAudit(entry) { globalThis.__nlTest.audits.push(entry); }`,
  "@/lib/enrich/queries": `export async function workerState() { return null; }`,
};
const HOOKS = `import { existsSync, readFileSync } from "node:fs";
let ts;
let src;
let stubs = {};
export async function initialize(data) {
  src = data.src;
  stubs = data.stubs;
  ts = (await import(data.typescript)).default;
}
const TS_FILE = /\\.tsx?$/;
function find(base) {
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const u = new URL(base + ext);
    if (existsSync(u)) return u.href;
  }
  return null;
}
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(stubs, specifier)) return { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  let hit = null;
  if (specifier.startsWith("@/")) hit = find(new URL(specifier.slice(2), src).href);
  else if (/^\\.\\.?\\//.test(specifier) && TS_FILE.test(context.parentURL ?? "") && !/\\.[cm]?[jt]sx?$/.test(specifier)) {
    hit = find(new URL(specifier, context.parentURL).href);
  }
  return hit ? { url: hit, shortCircuit: true } : next(specifier, context);
}
export async function load(url, context, next) {
  if (url.startsWith("file:") && TS_FILE.test(url)) {
    const out = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: url,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  }
  return next(url, context);
}`;
register(`data:text/javascript,${encodeURIComponent(HOOKS)}`, {
  data: { typescript: pathToFileURL(require.resolve("typescript")).href, src: SRC, stubs: STUBS },
});
const USER = "71000000-0000-4000-8000-0000000000aa";
const T = (globalThis.__nlTest = { role: null, userId: USER, audits: [] });
const srcModule = (p) => import(new URL(p, SRC).href);
async function call(handler, { body } = {}) {
  const res = await handler({ json: async () => body, nextUrl: new URL("http://new-leads.test/api"), headers: new Headers() });
  return { status: res.status, body: res.body };
}

// ── The database ────────────────────────────────────────────────────────────

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null;
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const ROUTE_KEYS = [
  "company_pipeline", "people_pipeline", "personalisation", "spend_caps", "models", "linkedin_sources", "promotion",
  "overlap_sharing", "weekly_topup", "never_contact_inboxes", "database_backfill", "question_variables", NEW_LEAD_SETTING_KEY,
];
let savedRows = null;
async function saveSettings() {
  savedRows = await all(`SELECT key, value, updated_by FROM enrich_settings WHERE key = ANY($1::text[])`, [ROUTE_KEYS]);
}
async function restoreSettings() {
  if (!savedRows) return;
  const had = new Set(savedRows.map((r) => r.key));
  for (const r of savedRows) {
    await pool.query(`UPDATE enrich_settings SET value = $2::jsonb, updated_by = $3 WHERE key = $1`, [r.key, JSON.stringify(r.value), r.updated_by]);
  }
  // A row this run made (153 adds new_lead_batches) is kept only as 153 seeds it.
  if (!had.has(NEW_LEAD_SETTING_KEY)) {
    await pool.query(`UPDATE enrich_settings SET value = $2::jsonb, updated_by = NULL WHERE key = $1`, [NEW_LEAD_SETTING_KEY, JSON.stringify(seeded())]);
  }
}
const seeded = () => JSON.parse(/'(\{"enabled": false[^']*\})'::jsonb/.exec(source("supabase/migrations/153_new_lead_batches.sql").replace(/\s+/g, " "))?.[1] ?? "null");

// ── A. Pure ─────────────────────────────────────────────────────────────────

function partA() {
  sec("A. Pure: the setting, its save, dollars into credits, the next batch day");
  const d = newLeadBatchesFrom([]);
  ok("a missing row reads as the defaults: off, preview, every client that can receive, $100, no price, $9,000, 10,000 credits, the 1st and 15th at 14:00",
    sameObj(d, defaultsCopy()) && d.enabled === false && d.usd_per_credit === null && same(d.days, [1, 15]) && d.start_hour_utc === 14, JSON.stringify(d));
  ok("... the same as 153 seeds it", sameObj(newLeadBatchesFrom([{ key: NEW_LEAD_SETTING_KEY, value: seeded() }]), defaultsCopy()) && sameObj(seeded(), defaultsCopy()), JSON.stringify(seeded()));
  const odd = newLeadBatchesFrom({
    enabled: "true", mode: "LIVE", clients: "all", tags: [" ab ", "AB", "*", 7, ""], exclude_tags: "x", usd_per_client: 0, usd_per_credit: 0.0000001,
    usd_batch_cap: 1e7, min_balance: 1.5, days: [0, 15], start_hour_utc: 24, first_batch: "2026-02-30",
  });
  ok("a field of the wrong type or out of range reads as its default (the price: none); tags trimmed, upper case, once each",
    odd.enabled === false && odd.mode === "preview" && odd.clients === "receivers" && same(odd.tags, ["AB"]) && same(odd.exclude_tags, []) &&
      odd.usd_per_client === 100 && odd.usd_per_credit === null && odd.usd_batch_cap === 9000 && odd.min_balance === 10000 && same(odd.days, [1, 15]) &&
      odd.start_hour_utc === 14 && odd.first_batch === null, JSON.stringify(odd));
  const good = newLeadBatchesFrom({
    enabled: true, mode: "live", clients: "listed", tags: ["x1"], exclude_tags: ["y1"], usd_per_client: 99.99, usd_per_credit: 0.025, usd_batch_cap: 8500.5,
    min_balance: 5000, days: [15, 1, 15], start_hour_utc: 0, first_batch: "2027-01-01",
  });
  ok("a good row reads as stored, its days in order and once each",
    good.enabled && good.mode === "live" && good.clients === "listed" && same(good.tags, ["X1"]) && same(good.exclude_tags, ["Y1"]) && good.usd_per_client === 99.99 &&
      good.usd_per_credit === 0.025 && good.usd_batch_cap === 8500.5 && good.min_balance === 5000 && same(good.days, [1, 15]) && good.start_hour_utc === 0 &&
      good.first_batch === "2027-01-01", JSON.stringify(good));

  // Dollars into credits: exact, rounded down.
  ok("$100 at $0.03 a credit is 3,333 credits", creditsFor(100, 0.03) === 3333);
  ok("$100 at $0.01 is 10,000 and $9,000 at $0.025 is 360,000", creditsFor(100, 0.01) === 10000 && creditsFor(9000, 0.025) === 360000);
  ok("$0.30 at $0.10 is 3, not the float's 2 (0.3 / 0.1 = 2.9999999999999996)", 0.3 / 0.1 < 3 && creditsFor(0.3, 0.1) === 3);
  ok("$1,000,000 at $0.000001 is 1,000,000,000,000 exactly", creditsFor(1_000_000, 0.000001) === 1_000_000_000_000);
  ok("a dollar at $3 a credit is 0 credits", creditsFor(1, 3) === 0);
  ok("no usable price or amount: null", creditsFor(100, 0) === null && creditsFor(100, null) === null && creditsFor(-1, 0.1) === null && creditsFor("100", 0.1) === null);
  const b = newLeadBudget({ usd_per_client: 100, usd_per_credit: 0.03, usd_batch_cap: 9000 });
  ok("the budget: 3,333 credits a client, 300,000 a batch, 90 clients paid in full", same(b, { clientCredits: 3333, batchCredits: 300000, clientsPaidInFull: 90 }), JSON.stringify(b));
  ok("... $9,000 over $99.99 a client pays 90 in full; $8,500 over $100 pays 85",
    newLeadBudget({ usd_per_client: 99.99, usd_per_credit: 0.03, usd_batch_cap: 9000 })?.clientsPaidInFull === 90 &&
      newLeadBudget({ usd_per_client: 100, usd_per_credit: 0.03, usd_batch_cap: 8500 })?.clientsPaidInFull === 85);
  ok("... no price: no budget (nothing may be bought)", newLeadBudget({ usd_per_client: 100, usd_per_credit: null, usd_batch_cap: 9000 }) === null);

  // The next batch day: the first batch start strictly after now.
  const next = (now, days, hour) => nextBatchDay(new Date(now), days, hour);
  ok("Dec 11 15:00 UTC: the 15th", next("2026-12-11T15:00:00Z", [1, 15], 14) === "2026-12-15");
  ok("the 15th at 13:59:59: that day (its batch is still to come)", next("2026-12-15T13:59:59Z", [1, 15], 14) === "2026-12-15");
  ok("the 15th at 14:00:00 or later: the next 1st (a batch that has started is not next)",
    next("2026-12-15T14:00:00Z", [1, 15], 14) === "2027-01-01" && next("2026-12-15T14:30:00Z", [1, 15], 14) === "2027-01-01");
  ok("New Year's Eve: Jan 1; Jan 1 at 13:00: Jan 1", next("2026-12-31T23:00:00Z", [1, 15], 14) === "2027-01-01" && next("2027-01-01T13:00:00Z", [1, 15], 14) === "2027-01-01");
  ok("the 28th in February, then March", next("2027-02-20T00:00:00Z", [28], 14) === "2027-02-28" && next("2027-02-28T15:00:00Z", [28], 14) === "2027-03-28");
  ok("hour 0: the 15th at midnight is the next month's 15th", next("2026-12-15T00:00:00Z", [15], 0) === "2027-01-15");
  ok("bad days or hour read as the defaults", next("2026-12-11T15:00:00Z", [0, 99], 14) === "2026-12-15" && next("2026-12-15T13:00:00Z", [1, 15], Number.NaN) === "2026-12-15");
  let threw = false;
  try {
    nextBatchDay("not a date");
  } catch {
    threw = true;
  }
  ok("not a date: it throws", threw);

  // The save's checks.
  const NOW = new Date("2026-12-11T15:00:00Z");
  const full = {
    enabled: false, mode: "preview", clients: "receivers", tags: ["nltest_a", " NLTEST_A "], exclude_tags: ["nltest_b"], usd_per_client: 100, usd_per_credit: null,
    usd_batch_cap: 9000, min_balance: 10000, days: [15, 1], start_hour_utc: 14,
  };
  const c1 = cleanNewLeadBatches(full, { now: NOW });
  ok("a good save: tags upper case and once each, days in order, no first batch while off",
    c1.value && same(c1.value.tags, ["NLTEST_A"]) && same(c1.value.exclude_tags, ["NLTEST_B"]) && same(c1.value.days, [1, 15]) && c1.value.first_batch === null, JSON.stringify(c1));
  const noPrice = cleanNewLeadBatches({ ...full, enabled: true }, { now: NOW });
  ok("switching on without a price per credit is refused, with the reason",
    noPrice.value === null && noPrice.errors.length === 1 && /can't be switched on without AI Ark's dollars per credit/.test(noPrice.errors[0]), JSON.stringify(noPrice.errors));
  const on = cleanNewLeadBatches({ ...full, enabled: true, usd_per_credit: 0.03, first_batch: "1999-01-01" }, { now: NOW });
  ok("switching on with a price sets the first batch to the next batch day (Dec 15), whatever the input says",
    on.value?.enabled === true && on.value.first_batch === "2026-12-15" && on.value.usd_per_credit === 0.03, JSON.stringify(on));
  const edit = cleanNewLeadBatches({ usd_per_credit: 0.025 }, { previous: on.value, now: new Date("2026-12-20T00:00:00Z") });
  ok("a later save while on keeps the first batch (Dec 15) and every field it leaves out",
    edit.value?.first_batch === "2026-12-15" && edit.value.usd_per_credit === 0.025 && same(edit.value.tags, ["NLTEST_A"]) && edit.value.enabled === true, JSON.stringify(edit));
  const handMade = cleanNewLeadBatches({ min_balance: 20000 }, { previous: { ...on.value, first_batch: null }, now: NOW });
  ok("on with no stored first batch (a hand-made row): the save sets the next batch day", handMade.value?.first_batch === "2026-12-15", JSON.stringify(handMade.value));
  const off = cleanNewLeadBatches({ enabled: false }, { previous: on.value, now: NOW });
  ok("switching off clears the first batch and keeps the rest", off.value?.enabled === false && off.value.first_batch === null && off.value.usd_per_credit === 0.03);
  const offNoPrice = cleanNewLeadBatches({ usd_per_credit: null }, { previous: off.value, now: NOW });
  ok("while off, the price may be emptied", offNoPrice.value?.usd_per_credit === null);
  const bad = cleanNewLeadBatches({
    enabled: "yes", mode: "always", clients: "all", tags: ["not a tag!"], exclude_tags: "NLTEST_B", usd_per_client: 0, usd_per_credit: 0.0123456,
    usd_batch_cap: 1.005, min_balance: 1.5, days: [0, 29], start_hour_utc: 24,
  }, { now: NOW });
  ok("every bad field is refused with its own reason (11 of them), nothing replaced",
    bad.value === null && bad.errors.length === 11 &&
      ["on or off", "mode must be preview or live", "clients must be", "not a client tag", "clients left out must be a list", "dollars per client",
        "dollars per credit must be a number with at most 6 decimals", "most dollars a batch", "lowest AI Ark balance", "start hour", "batch days must be"].every((w) => bad.error.includes(w)),
    JSON.stringify(bad.errors));
  const fiveDays = cleanNewLeadBatches({ ...full, days: [1, 8, 15, 22, 28] }, { now: NOW });
  ok(`more than ${NEW_LEAD_DAYS_MAX} batch days, or a day past the 28th, is refused`,
    fiveDays.value === null && /batch days must be 1 to 4/.test(fiveDays.error) && cleanNewLeadBatches({ ...full, days: [29] }, { now: NOW }).value === null &&
      cleanNewLeadBatches({ ...full, days: [] }, { now: NOW }).value === null);
  ok("a price given as text is refused", cleanNewLeadBatches({ ...full, usd_per_credit: "0.03" }, { now: NOW }).value === null);
  ok("not an object: refused", cleanNewLeadBatches(null).value === null && cleanNewLeadBatches([]).errors.length === 1);
}

// ── B. Migration 153 ────────────────────────────────────────────────────────

async function partB() {
  sec("B. Migration 153");
  const file = source("supabase/migrations/153_new_lead_batches.sql");
  const before = await one(`SELECT value FROM enrich_settings WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
  await pool.query(file);
  const first = await one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
  await pool.query(file);
  const second = await one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
  ok("153 writes the row switched off, as the defaults", first && sameObj(newLeadBatchesFrom([{ key: NEW_LEAD_SETTING_KEY, value: first.value }]), defaultsCopy()) &&
    (before ? sameObj(first.value, before.value) : sameObj(first.value, seeded())), JSON.stringify(first?.value));
  ok("... and applied again it changes nothing", second && sameObj(second.value, first.value) && second.at === first.at);
  await pool.query(`UPDATE enrich_settings SET value = value || '{"usd_per_credit": 0.05}'::jsonb WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
  await pool.query(file);
  const kept = await one(`SELECT value FROM enrich_settings WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
  ok("a row already there (someone's saved price) is left alone", kept?.value?.usd_per_credit === 0.05);
  await pool.query(`UPDATE enrich_settings SET value = $2::jsonb WHERE key = $1`, [NEW_LEAD_SETTING_KEY, JSON.stringify(first.value)]);
}

// ── C. The route ────────────────────────────────────────────────────────────

async function partC() {
  sec("C. The settings route");
  const settings = await srcModule("app/api/companies/settings/route.ts");
  const { settingsInputOf } = await srcModule("lib/companies/server.ts");
  const row = async () => (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [NEW_LEAD_SETTING_KEY]))?.value ?? null;

  T.role = "manager";
  ok("managers can't read or save the settings (403)", (await call(settings.GET)).status === 403 && (await call(settings.PUT, { body: { version: "x" } })).status === 403);
  T.role = "admin";
  let now = await call(settings.GET);
  ok("an admin reads new_lead_batches as stored (off, no price)",
    now.status === 200 && sameObj(now.body.value.new_lead_batches, newLeadBatchesFrom([{ key: NEW_LEAD_SETTING_KEY, value: await row() }])) &&
      now.body.value.new_lead_batches.enabled === false, JSON.stringify(now.body?.value?.new_lead_batches));
  const edit = (f = () => {}) => {
    const x = structuredClone(settingsInputOf(now.body.value));
    f(x);
    return { version: now.body.version, ...x };
  };
  ok("the sheet's body carries new_lead_batches", sameObj(settingsInputOf(now.body.value).new_lead_batches, now.body.value.new_lead_batches));

  const before = await row();
  const refused = await call(settings.PUT, { body: edit((x) => { x.new_lead_batches.enabled = true; }) });
  ok("switching on with no price is refused (400) with the reason, and nothing is written",
    refused.status === 400 && (refused.body.errors ?? []).some((e) => /can't be switched on without AI Ark's dollars per credit/.test(e)) && sameObj(await row(), before),
    JSON.stringify(refused.body));

  T.audits = [];
  const priced = await call(settings.PUT, { body: edit((x) => { x.new_lead_batches.usd_per_credit = 0.03; }) });
  const r1 = await row();
  ok("setting the price while off saves it, no first batch, and the audit line says so",
    priced.status === 200 && r1.usd_per_credit === 0.03 && r1.enabled === false && r1.first_batch === null &&
      (priced.body.changes ?? []).includes("AI Ark's dollars per credit not set to $0.03") && T.audits.some((a) => a.action === "enrich_settings" && /AI Ark's dollars per credit not set to \$0\.03/.test(a.details)),
    JSON.stringify({ status: priced.status, changes: priced.body?.changes }));
  ok("... answered with the saved settings and a new version", priced.body.value?.new_lead_batches?.usd_per_credit === 0.03 && priced.body.version !== now.body.version);
  const stale = await call(settings.PUT, { body: edit((x) => { x.new_lead_batches.min_balance = 1; }) });
  ok("a save over a newer version is refused (409) and changes nothing", stale.status === 409 && stale.body.changed === true && sameObj(await row(), r1));

  now = await call(settings.GET);
  const lo = nextBatchDay(new Date(), r1.days, r1.start_hour_utc);
  const switched = await call(settings.PUT, { body: edit((x) => { x.new_lead_batches.enabled = true; x.new_lead_batches.first_batch = "1999-01-01"; }) });
  const hi = nextBatchDay(new Date(), r1.days, r1.start_hour_utc);
  const r2 = await row();
  ok("switching on (price set) saves it with the first batch at the next batch day, not the input's",
    switched.status === 200 && r2.enabled === true && [lo, hi].includes(r2.first_batch) && (switched.body.changes ?? []).includes("new-lead batches off to on") &&
      (switched.body.changes ?? []).some((c) => c.startsWith("first new-lead batch none to ")), JSON.stringify({ r2, changes: switched.body?.changes }));

  now = await call(settings.GET);
  const left = await call(settings.PUT, { body: edit((x) => { delete x.new_lead_batches; }) });
  ok("a save that leaves new_lead_batches out keeps it as stored, and changes nothing", left.status === 200 && (left.body.changes ?? []).length === 0 && sameObj(await row(), r2));

  await pool.query(`UPDATE enrich_settings SET value = value || '{"note": "kept by the save"}'::jsonb WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
  now = await call(settings.GET);
  const listed = await call(settings.PUT, {
    body: edit((x) => {
      Object.assign(x.new_lead_batches, { mode: "live", clients: "listed", tags: ["nltest_a"], exclude_tags: ["nltest_b"], days: [15, 1, 8], start_hour_utc: 13 });
    }),
  });
  const r3 = await row();
  ok("mode, clients, lists, days and hour saved; the first batch kept while it stays on; a key the sheet doesn't know kept",
    listed.status === 200 && r3.mode === "live" && r3.clients === "listed" && same(r3.tags, ["NLTEST_A"]) && same(r3.exclude_tags, ["NLTEST_B"]) && same(r3.days, [1, 8, 15]) &&
      r3.start_hour_utc === 13 && r3.first_batch === r2.first_batch && r3.note === "kept by the save", JSON.stringify({ r3, changes: listed.body?.changes }));
  ok("... each change named in the audit line",
    ["new-lead batches' mode preview to live", "new-lead batches' clients every client that can receive leads to only the clients listed",
      "new-lead batches' client list no client to NLTEST_A", "clients left out of new-lead batches none to NLTEST_B", "new-lead batch days 1 and 15 to 1 and 8 and 15",
      "new-lead batches' start hour (UTC) 14 to 13"].every((c) => (listed.body.changes ?? []).includes(c)), JSON.stringify(listed.body?.changes));

  now = await call(settings.GET);
  const bad = await call(settings.PUT, { body: edit((x) => { Object.assign(x.new_lead_batches, { usd_per_client: 0, days: [30], mode: "sometimes" }); }) });
  ok("bad values are refused (400) with every reason, and nothing is written",
    bad.status === 400 && (bad.body.errors ?? []).length >= 3 && sameObj(await row(), r3), JSON.stringify(bad.body?.errors));

  now = await call(settings.GET);
  const offed = await call(settings.PUT, { body: edit((x) => { x.new_lead_batches.enabled = false; }) });
  const r4 = await row();
  ok("switching off clears the first batch", offed.status === 200 && r4.enabled === false && r4.first_batch === null && (offed.body.changes ?? []).includes("new-lead batches on to off"));
  T.role = null;
}

// ── Run ─────────────────────────────────────────────────────────────────────

const t0 = Date.now();
try {
  const ready = await one(`SELECT to_regclass('public.enrich_settings') IS NOT NULL AS ok`);
  if (!ready.ok) throw new Error("enrich_settings is missing: this database lacks migration 124");
  await saveSettings();
  partA();
  await partB();
  await partC();
} catch (e) {
  failed++;
  console.log(`  FAIL the run stopped: ${e?.stack ?? e}`);
} finally {
  await restoreSettings().catch((e) => console.log(`  FAIL putting the settings back: ${e?.message ?? e}`));
  const back = savedRows ? await all(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [savedRows.map((r) => r.key)]) : [];
  ok("Z. every settings row the route reads is back as it was", savedRows !== null && savedRows.every((r) => sameObj(back.find((b) => b.key === r.key)?.value, r.value)));
  ok("Z. nothing reached a network", net.refused === 0 && net.dns === 0, JSON.stringify(net));
  await pool.end();
}
console.log(`\n${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(failed ? 1 : 0);
