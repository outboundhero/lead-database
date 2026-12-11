#!/usr/bin/env node
// Checks for the scraper cards job (migration 143): scripts/lib/enrich/scraper-cards.mjs,
// its setting (scripts/lib/enrich/settings.mjs) and the Clay tab's Inbound URLs
// route (src/app/api/enrich/inbound/route.ts). LOCAL DATABASE ONLY: it makes
// made-up clients (SCTEST_*), one with the made-up Clay originals as its own
// variant, and drives the job against a stand-in scraper app held in memory
// and a stand-in Test. Everything it makes is removed at the end, and the
// setting is put back.
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-scraper-cards.mjs
//
// Stop the enrichment worker first: it refuses to run while a worker's
// heartbeat is fresh. Migration 143 must be in the local database. Nothing
// here reaches a network: fetch is replaced and refuses every address, and the
// REST client and the Test are driven with stand-ins.
//
//   P. one card's plan and a held client's put-back (pure)
//   C. the setting, the configuration and safe text
//   A. the REST client (paging until an empty page, headers, bodies, errors without the key or an
//      address) and the Test of a URL (a 429, the intake busy, sent again after a short wait)
//   D. runs: off, not configured, a dry run (nothing changes, no Test), the due rule, apply (the Test
//      first, a failed Test changes nothing, URL made with its tables only when a card exists, the plan
//      kept before the first change, the note on each URL switched off), churned clients and a joined
//      tag with no status done like any other, a revoked URL left alone, a second and third apply,
//      a rotated URL, a held client put back, a pilot list, switching off mid-run, an unreadable
//      scraper app, a run still going, the records, the audit lines, no address kept, the real
//      Test answered 429 then 200 (the card changes) or 429 every time (today's error)
//   R. the route: the list's cards and summary, and the switch (admin only, Apply refused while the
//      worker can't run it safely, lists checked, audited)

import pg from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { checker, dropPaidKeys, installNet, localDatabaseUrl, routeLoader, seedFixtureVariant } from "./fixtures/test-support.mjs";
import { cleanScraperCards, scraperCardsFrom, settingsFrom } from "./lib/enrich/settings.mjs";
import {
  CARD_LABEL, cardsConfig, HELD_NOTE, intakeUrl, JOB_TEST_SOURCE, OFF_NOTE, planCard, planRestore, planText, probeUrl,
  publicOrigin, runScraperCards, safeText, SCRAPER_CARDS_CAPABILITY, ScraperApiError, scraperApi, tokenOf,
} from "./lib/enrich/scraper-cards.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
const net = installNet();
const count = checker();
const { check, section } = count;

const T_ = (s) => `SCTEST_${s}`;
const [A, B, C, D, E, F, G, H, N, P, Q, R] = ["A", "B", "C", "D", "E", "F", "G", "H", "N", "P", "Q", "R"].map(T_);
const PQ = `${P}&${Q}`;
const TAGS = [A, B, C, D, E, F, G, H, N, P, Q, R, PQ];
const VARIANTS = TAGS.map((t) => t.toLowerCase());
const SITE = "https://leads.sctest.example";
process.env.NEXT_PUBLIC_SITE_URL = SITE; // the route's own site address
const ENV = { NEXT_PUBLIC_SITE_URL: SITE, GMAPS_SUPABASE_URL: "https://scraper.sctest.example", GMAPS_SUPABASE_SERVICE_KEY: "sctest-service-key-not-real" };
const KEY = ENV.GMAPS_SUPABASE_SERVICE_KEY;

const pool = new pg.Pool({ connectionString: url, max: 6 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const token = () => randomBytes(32).toString("base64url");
const full = (t) => `${SITE}/api/enrich/intake/${t}`;
const noAddress = (v) => !/[a-z][a-z0-9+.-]*:\/\//i.test(JSON.stringify(v ?? null));

// ── A stand-in scraper app and Test ─────────────────────────────────────────

function standIn({ clients, hooks }) {
  const calls = { clients: 0, webhooks: 0, webhooksOf: 0, add: [], status: [], probe: [] };
  const fail = { addFor: null, reads: false, probeFor: null, statusFor: null };
  const on = { add: null };
  const copy = (h) => ({ ...h });
  const api = {
    async clients() {
      calls.clients++;
      if (fail.reads) throw new ScraperApiError(503, "the scraper app answered 503: down");
      return clients.map(copy);
    },
    async webhooks() {
      calls.webhooks++;
      if (fail.reads) throw new ScraperApiError(503, "the scraper app answered 503: down");
      return hooks.map(copy);
    },
    async webhooksOf(clientId) {
      calls.webhooksOf++;
      return hooks.filter((h) => h.client_id === clientId).map(copy);
    },
    async addWebhook({ clientId, url: u, label }) {
      if (on.add) await on.add(clientId);
      if (fail.addFor === clientId) throw new ScraperApiError(500, "the scraper app answered 500: insert failed at https://scraper.sctest.example/rest");
      if (hooks.some((h) => h.client_id === clientId && h.url === u)) throw new ScraperApiError(409, "the scraper app answered 409: duplicate");
      const row = { id: randomUUID(), client_id: clientId, url: u, label, status: "active", priority: 100, last_error: null };
      hooks.push(row);
      calls.add.push({ clientId, label });
      return copy(row);
    },
    async setStatus(id, status, lastError = null) {
      if (fail.statusFor === id) throw new ScraperApiError(500, "the scraper app answered 500: update failed");
      const h = hooks.find((x) => x.id === id);
      if (!h) throw new ScraperApiError(0, "the scraper app has no such URL row any more");
      h.status = status;
      h.last_error = lastError;
      calls.status.push({ id, status, lastError });
      return { id, status };
    },
  };
  const probe = async (u, tag) => {
    calls.probe.push(tag);
    if (fail.probeFor === tag) return { ok: false, why: "its Test answered 404" };
    return { ok: u.startsWith(SITE) && tokenOf(u) !== null, why: null };
  };
  return { api, probe, calls, fail, on, clients, hooks };
}

/**
 * A stand-in intake for the real Test (probeUrl): it answers these statuses in turn (the last one again after
 * that, 0 for no answer), a 200 naming the client the Test sent, and the waits are recorded instead of slept.
 */
function intakeAnswers(...statuses) {
  const s = { sends: 0, bodies: [], slept: [] };
  s.fetchImpl = async (to, init) => {
    s.bodies.push(init.body);
    const status = statuses[Math.min(s.sends++, statuses.length - 1)];
    if (status === 0) throw new TypeError("fetch failed");
    const body = status === 200 ? { ok: true, test: true, client_tag: JSON.parse(init.body).client } : { error: status === 429 ? "busy, try again shortly" : "made up" };
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  s.sleep = async (ms) => {
    s.slept.push(ms);
  };
  s.probe = (u, tag) => probeUrl(u, tag, { fetchImpl: s.fetchImpl, sleep: s.sleep });
  return s;
}

// ── Setup and cleanup ───────────────────────────────────────────────────────

let settingBefore;
let runsBefore = 0;
const t0 = new Date();

async function cleanup() {
  const tables = (await all(`SELECT id FROM enrich_tables WHERE client_tag = ANY($1::text[])`, [TAGS])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
  await pool.query(`DELETE FROM enrich_inbound_urls WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM enrich_scraper_cards WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM enrich_originals WHERE variant = ANY($1::text[])`, [VARIANTS]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM audit_logs WHERE created_at >= $1 AND (details LIKE '%SCTEST_%' OR action = 'scraper_cards')`, [t0]);
}

const tokens = {};
let S; // the stand-in scraper app
const card = {}; // scraper client id by tag
const hook = {}; // named card rows

async function setup() {
  const status = { [A]: "Active", [B]: "Active", [C]: "Paused", [D]: "Churned", [E]: "Active", [F]: "Active", [G]: "Good Terms",
    [H]: "Confirmed Churn", [N]: "Active", [P]: "Churned", [Q]: "Churned", [R]: "Active", [PQ]: null };
  for (const t of TAGS) await pool.query(`INSERT INTO client_tags (tag, name, status) VALUES ($1, $2, $3)`, [t, `Cards test ${t}`, status[t]]);
  await seedFixtureVariant(pool, B); // B's URL is made by the job, with its tables
  for (const t of [A, C, E, F, G, H]) {
    tokens[t] = token();
    await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token) VALUES ($1, 'companies', $2)`, [t, tokens[t]]);
  }
  // F also has an older URL, revoked, still on its card. R's only URL was revoked by a person (no replacement).
  tokens.F_OLD = token();
  await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token, revoked_at) VALUES ($1, 'companies', $2, now())`, [F, tokens.F_OLD]);
  tokens.R = token();
  await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token, revoked_at) VALUES ($1, 'companies', $2, now())`, [R, tokens.R]);

  const withCards = [A, B, C, D, F, G, H, R, PQ];
  for (const t of withCards) card[t] = randomUUID();
  const clients = [...withCards.map((t) => ({ id: card[t], name: t, slug: t.toLowerCase() })), { id: randomUUID(), name: "SCTEST_ZZ", slug: "sctest_zz" }];
  const row = (name, tag, u, status, label = "Clay") =>
    (hook[name] = { id: randomUUID(), client_id: card[tag], url: u, label, status, priority: 100, last_error: null });
  const hooks = [
    row("a1", A, "https://api.clay.com/v3/sources/webhook/sctest-a1", "active", "Clay https://api.clay.com/v3/x"),
    row("a2", A, "https://api.clay.com/v3/sources/webhook/sctest-a2", "full"),
    row("a3", A, "https://api.clay.com/v3/sources/webhook/sctest-a3", "disabled"),
    row("b1", B, "https://api.clay.com/v3/sources/webhook/sctest-b1", "active"),
    row("c1", C, full(tokens[C]), "active", CARD_LABEL),
    row("d1", D, "https://api.clay.com/v3/sources/webhook/sctest-d1", "active"),
    row("f1", F, full(tokens[F]), "disabled", "pasted by hand"),
    row("f2", F, full(tokens.F_OLD), "active", "old one"),
    row("f3", F, full(tokens[A]), "active", "wrong client"),
    row("g1", G, "https://api.clay.com/v3/sources/webhook/sctest-g1", "active"),
    row("h1", H, "https://api.clay.com/v3/sources/webhook/sctest-h1", "active"),
    row("r1", R, "https://api.clay.com/v3/sources/webhook/sctest-r1", "active"),
    row("pq1", PQ, "https://api.clay.com/v3/sources/webhook/sctest-pq1", "active"),
  ];
  S = standIn({ clients, hooks });
}

const cardRow = (tag) => one(`SELECT * FROM enrich_scraper_cards WHERE client_tag = $1`, [tag]);
const hooksOf = (tag) => S.hooks.filter((h) => h.client_id === card[tag]);
const rowOf = (name) => S.hooks.find((h) => h.id === hook[name].id);
const statusOf = (name) => rowOf(name)?.status;
const ours = (tag, t) => hooksOf(tag).filter((h) => h.url === full(t));
const setSetting = (v) => pool.query(`UPDATE enrich_settings SET value = $1 WHERE key = 'scraper_cards'`, [JSON.stringify(v)]);
/**
 * A run with the setting written to the database first (the job reads it again before each client). Written only
 * when it differs: a write moves updated_at, and a save makes the next run due at once, as on the Clay tab.
 */
async function run(mode, over = {}) {
  const value = { enabled: over.enabled ?? true, mode, every_minutes: over.every ?? 15, tags: over.tags ?? [], hold_tags: over.hold ?? [] };
  const stored = (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`))?.value;
  if (JSON.stringify(scraperCardsFrom(stored)) !== JSON.stringify(scraperCardsFrom(value))) await setSetting(value);
  return runScraperCards(pool, { settings: { scraper_cards: value }, env: over.env ?? ENV, api: S.api, probe: S.probe, onlyTags: TAGS, ...over.opts });
}
const clearRuns = () => pool.query(`DELETE FROM enrich_scraper_card_runs WHERE id > $1`, [runsBefore]);

// ── P. Plans ────────────────────────────────────────────────────────────────

function partP() {
  section("P. One card's plan and a held client's put-back (pure)");
  const live = full("x".repeat(43));
  const ownerOf = (u) => (tokenOf(u) === "x".repeat(43) || tokenOf(u) === "y".repeat(43) ? "T" : tokenOf(u) === "z".repeat(43) ? "OTHER" : null);
  const r = (id, u, status, label = null, last_error = null) => ({ id, url: u, status, label, last_error });
  check("no card: no_card, nothing to do", JSON.stringify(planCard({ tag: "T", card: null, rows: [], liveUrl: live, ownerOf })) === '{"state":"no_card","actions":[]}');
  check("only its own URL, on: ok", planCard({ tag: "T", card: { id: "c" }, rows: [r("1", live, "active")], liveUrl: live, ownerOf }).state === "ok");
  const p = planCard({ tag: "T", card: { id: "c" }, rows: [r("1", "https://clay/1", "active", "Clay https://clay/abc"), r("2", "https://clay/2", "full"), r("3", "https://clay/3", "disabled")], liveUrl: live, ownerOf });
  check("Clay URLs on: add first, then switch off each one not already off",
    p.state === "would_change" && JSON.stringify(p.actions.map((a) => [a.do, a.kind, a.id, a.status])) === JSON.stringify([["add", "this_url", null, null], ["switch_off", "other", "1", "active"], ["switch_off", "other", "2", "full"]]),
    JSON.stringify(p));
  check("... the added URL is labelled for the card; a label holding an address keeps the words only", p.actions[0].label === CARD_LABEL && p.actions[1].label === "Clay [address]");
  const q = planCard({ tag: "T", card: { id: "c" }, rows: [r("1", live, "disabled"), r("2", `https://old.host/api/enrich/intake/${"y".repeat(43)}`, "active"), r("3", `https://x/api/enrich/intake/${"z".repeat(43)}`, "full")], liveUrl: live, ownerOf });
  check("its own URL off: switched back on first; an old URL of its own and another client's URL switched off, by kind",
    JSON.stringify(q.actions.map((a) => [a.do, a.kind, a.id])) === JSON.stringify([["switch_on", "this_url", "1"], ["switch_off", "old_url", "2"], ["switch_off", "other_client_url", "3"]]), JSON.stringify(q));
  const n = planCard({ tag: "T", card: { id: "c" }, rows: [r("1", "https://clay/1", "active")], liveUrl: null, ownerOf });
  check("no URL yet (a dry run): make it, add it, switch the rest off", JSON.stringify(n.actions.map((a) => a.do)) === JSON.stringify(["make_url", "add", "switch_off"]));
  check("a URL with spaces around it still counts as its own", planCard({ tag: "T", card: { id: "c" }, rows: [r("1", ` ${live} `, "active")], liveUrl: live, ownerOf }).state === "ok");
  check("no plan keeps an address", [p, q, n].every((x) => noAddress(x)), JSON.stringify([p, q, n]));
  check("the plans in words", planText(n.actions) === "make the URL, add it to the card, switch off 1 other URL" && planText(q.actions) === "switch it back on, switch off 2 other URLs" && planText([]) === "",
    `${planText(n.actions)} | ${planText(q.actions)}`);
  const rows = [r("1", "https://clay/1", "disabled", "Clay", OFF_NOTE), r("2", "https://clay/2", "disabled", null, OFF_NOTE), r("3", "https://clay/3", "disabled", null, null),
    r("4", "https://clay/4", "active"), r("5", `https://old/api/enrich/intake/${"y".repeat(43)}`, "disabled", null, OFF_NOTE), r("6", live, "active", CARD_LABEL),
    r("7", "https://clay/7", "disabled", null, "Clay 404: gone"), r("8", "https://clay/8", "disabled", null, "Clay 429: slow down")];
  const entries = [{ id: "1", kind: "other", status_before: "active" }, { id: "2", kind: "other", status_before: "full" }, { id: "3", kind: "other", status_before: "active" },
    { id: "4", kind: "other", status_before: "active" }, { id: "5", kind: "old_url", status_before: "active" }, { id: "7", kind: "other", status_before: "active" },
    { id: "8", kind: "other", status_before: "active" }, { id: "9", kind: "other", status_before: "active" }];
  const back = planRestore({ rows, entries, liveUrl: live });
  check("put-back: the job's switch-offs still off come back to their status before, whatever their note (a forward may clear it), not one marked dead; its URL goes off",
    JSON.stringify(back.actions.map((a) => [a.do, a.id, a.to])) === JSON.stringify([["switch_on", "1", "active"], ["switch_on", "2", "full"], ["switch_on", "3", "active"], ["switch_on", "8", "active"], ["switch_off", "6", "disabled"]]) &&
    JSON.stringify(back.keep) === '["1","2","3","5","8"]' && back.ownStays === false, JSON.stringify(back));
  check("... an old URL of this database is never switched back on, a dead one is dropped", !back.actions.some((a) => a.id === "5" || a.id === "7") && !back.keep.includes("7"));
  check("... the put-back in words", planText(back.actions) === "switch 4 URLs back on, switch this URL off", planText(back.actions));
  const fullOnly = planRestore({ rows: [r("2", "https://clay/2", "disabled", null, OFF_NOTE), r("6", live, "active")], entries: [{ id: "2", kind: "other", status_before: "full" }], liveUrl: live });
  check("only a full URL comes back: this URL stays on, or the card would have nothing to send to",
    fullOnly.ownStays === true && JSON.stringify(fullOnly.actions.map((a) => [a.do, a.id, a.to])) === '[["switch_on","2","full"]]', JSON.stringify(fullOnly));
  const nothing = planRestore({ rows: [r("6", live, "active"), r("7", "https://clay/7", "disabled", null, "Clay 410: gone")], entries: [{ id: "7", kind: "other", status_before: "active" }], liveUrl: live });
  check("nothing to put back (a card moved by hand, or only dead URLs): no change, this URL stays on", nothing.actions.length === 0 && nothing.ownStays === true, JSON.stringify(nothing));
  // The scraper app's new wording (2026-12-11): "HTTP 404/410: ..." marks a dead URL exactly as "Clay 404/410: ..." did; any other status does not.
  const httpWords = planRestore({
    rows: [r("H4", "https://clay/h4", "disabled", null, "HTTP 404: gone"), r("H10", "https://clay/h10", "disabled", null, "HTTP 410: gone"),
      r("H29", "https://clay/h29", "disabled", null, "HTTP 429: busy"), r("6", live, "active")],
    entries: [{ id: "H4", kind: "other", status_before: "active" }, { id: "H10", kind: "other", status_before: "active" }, { id: "H29", kind: "other", status_before: "active" }],
    liveUrl: live,
  });
  check("the scraper app's new 'HTTP 404/410' wording marks a URL dead as 'Clay 404/410' does: never switched back on; an 'HTTP 429' one still comes back",
    JSON.stringify(httpWords.actions.map((a) => [a.do, a.id])) === JSON.stringify([["switch_on", "H29"], ["switch_off", "6"]]) && !httpWords.keep.includes("H4") && !httpWords.keep.includes("H10"),
    JSON.stringify(httpWords));
  const twice = planRestore({ rows: [r("R", "https://clay/r", "disabled", null, OFF_NOTE), r("6", live, "active")],
    entries: [{ id: "R", kind: "other", status_before: "active" }, { id: "R", kind: "other", status_before: "full" }], liveUrl: live });
  check("a row in the undo list twice comes back once, as its latest entry says, and decides alone",
    JSON.stringify(twice.actions.map((a) => [a.do, a.id, a.to])) === '[["switch_on","R","full"]]' && twice.ownStays === true, JSON.stringify(twice));
  const dbOnly = planRestore({ rows: [r("6", live, "active"), r("Z", `https://x/api/enrich/intake/${"z".repeat(43)}`, "active")], entries: [], liveUrl: live });
  check("another client's database URL on the card is not somewhere to send to: this URL stays on", dbOnly.actions.length === 0 && dbOnly.ownStays === true, JSON.stringify(dbOnly));
  const otherOn = planRestore({ rows: [r("6", live, "active"), r("4", "https://clay/4", "active")], entries: [], liveUrl: live });
  check("another URL already on: this URL goes off", JSON.stringify(otherOn.actions.map((a) => [a.do, a.id])) === '[["switch_off","6"]]' && !otherOn.ownStays);
}

// ── C. Setting, configuration, safe text ────────────────────────────────────

function partC() {
  section("C. The setting, the configuration and safe text");
  check("default: off, dry run, every 15 minutes, no lists", JSON.stringify(settingsFrom([]).scraper_cards) === '{"enabled":false,"mode":"dry_run","every_minutes":15,"tags":[],"hold_tags":[]}');
  check("a mode it does not know reads as dry run, never apply", scraperCardsFrom({ enabled: true, mode: "APPLY" }).mode === "dry_run" && scraperCardsFrom({ mode: "apply" }).mode === "apply");
  check("minutes outside 5 to 1440 read as 15", scraperCardsFrom({ every_minutes: 1 }).every_minutes === 15 && scraperCardsFrom({ every_minutes: 2000 }).every_minutes === 15);
  const ok = cleanScraperCards({ enabled: true, mode: "apply" }, { every_minutes: 30, tags: ["X1"], hold_tags: ["Y1"] });
  check("the switch as the sheet sends it: the rest kept when left out", JSON.stringify(ok.value) === '{"enabled":true,"mode":"apply","every_minutes":30,"tags":["X1"],"hold_tags":["Y1"]}', JSON.stringify(ok));
  const lists = cleanScraperCards({ enabled: false, mode: "dry_run", tags: [" sctest_a ", "SCTEST_A", "SCTEST_X&Y"], hold_tags: [] }, null);
  check("lists: trimmed, upper case, once each; a tag with & is fine", JSON.stringify(lists.value?.tags) === '["SCTEST_A","SCTEST_X&Y"]' && JSON.stringify(lists.value?.hold_tags) === "[]", JSON.stringify(lists));
  const bad = cleanScraperCards({ enabled: "yes", mode: "now", every_minutes: 3, tags: ["bad tag!"] }, null);
  check("refused: not a switch, a mode it does not know, too few minutes, a word that is not a tag", bad.value === null && bad.errors.length === 4, JSON.stringify(bad));
  check("refused: not an object", cleanScraperCards(null, null).value === null);
  check("configured: nothing missing, the origin public https", cardsConfig(ENV).missing.length === 0 && cardsConfig(ENV).origin === SITE && cardsConfig(ENV).base === ENV.GMAPS_SUPABASE_URL);
  check("nothing set: all three named", JSON.stringify(cardsConfig({}).missing) === JSON.stringify(["NEXT_PUBLIC_SITE_URL", "GMAPS_SUPABASE_URL", "GMAPS_SUPABASE_SERVICE_KEY"]));
  check("the site must be public https: http, localhost, a private address or a .local name count as missing",
    ["http://leads.sctest.example", "https://localhost:3000", "https://127.0.0.1", "https://10.0.0.5", "https://192.168.1.2", "https://172.20.0.1", "https://box.local", "https://app.localhost"]
      .every((s) => cardsConfig({ ...ENV, NEXT_PUBLIC_SITE_URL: s }).missing.includes("NEXT_PUBLIC_SITE_URL")) && publicOrigin("https://172.32.0.1") === "https://172.32.0.1");
  check("the scraper app's address must be https with no user name", cardsConfig({ ...ENV, GMAPS_SUPABASE_URL: "http://scraper.sctest.example" }).missing.includes("GMAPS_SUPABASE_URL") &&
    cardsConfig({ ...ENV, GMAPS_SUPABASE_URL: "https://u:p@scraper.sctest.example" }).missing.includes("GMAPS_SUPABASE_URL"));
  check("a blank key counts as missing", cardsConfig({ ...ENV, GMAPS_SUPABASE_SERVICE_KEY: "  " }).missing.includes("GMAPS_SUPABASE_SERVICE_KEY"));
  const partial = cleanScraperCards({ hold_tags: ["sctest_a"] }, { enabled: true, mode: "apply", every_minutes: 20, tags: ["X1"] });
  check("a save of the lists alone keeps the switch, its mode and its pace", JSON.stringify(partial.value) === '{"enabled":true,"mode":"apply","every_minutes":20,"tags":["X1"],"hold_tags":["SCTEST_A"]}', JSON.stringify(partial));
  check("safe text takes addresses out and keeps 200 characters", safeText("failed at https://a.example/x?key=1 and ftp://b") === "failed at [address] and [address]" && safeText("x".repeat(300)).length === 200);
  const t = "a".repeat(43);
  check("a token is read from the receiving route's path on any host, and only there",
    tokenOf(`https://any.host/api/enrich/intake/${t}`) === t && tokenOf(`https://any.host/api/enrich/intake/${t}/`) === t &&
    tokenOf(`https://any.host/api/other/${t}`) === null && tokenOf("https://any.host/api/enrich/intake/short") === null && tokenOf("not a url") === null);
  check("the full URL needs a site and a well-formed token", intakeUrl(SITE, t) === `${SITE}/api/enrich/intake/${t}` && intakeUrl(null, t) === null && intakeUrl(SITE, "bad") === null);
}

// ── A. The REST client and the Test ─────────────────────────────────────────

async function partA() {
  section("A. The REST client and the Test (stand-in fetch)");
  const answer = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const seen = [];
  const pageOf = (cap) => async (u, init) => {
    seen.push({ u: String(u), init });
    const p = new URL(u);
    const offset = Number(p.searchParams.get("offset"));
    const total = 1005;
    const n = Math.max(0, Math.min(cap, total - offset));
    if (p.pathname.endsWith("/clients")) return answer(200, Array.from({ length: n }, (_, i) => ({ id: `c${offset + i}`, name: "X", slug: `x${offset + i}` })));
    if (p.pathname.endsWith("/clay_webhooks") && init.method === "GET") return answer(200, offset ? [] : [{ id: "h1", client_id: "c1", url: "u", label: null, status: "active", priority: 100, last_error: null }]);
    if (p.pathname.endsWith("/clay_webhooks") && init.method === "POST") return answer(201, [{ id: "new", ...JSON.parse(init.body), status: "active" }]);
    if (p.pathname.endsWith("/clay_webhooks") && init.method === "PATCH") return answer(200, p.searchParams.get("id") === "eq.gone" ? [] : [{ id: "h1", status: JSON.parse(init.body).status }]);
    return answer(404, { message: "no" });
  };
  const api = scraperApi({ base: ENV.GMAPS_SUPABASE_URL, key: KEY, fetchImpl: pageOf(1000) });
  const clients = await api.clients();
  check("clients: pages until an empty page", clients.length === 1005 && seen.length === 3 &&
    seen[0].u === `${ENV.GMAPS_SUPABASE_URL}/rest/v1/clients?select=id,name,slug&order=slug.asc&limit=1000&offset=0` && seen[1].u.endsWith("offset=1000") && seen[2].u.endsWith("offset=1005"), seen.map((s) => s.u).join(" "));
  seen.length = 0;
  const capped = await scraperApi({ base: ENV.GMAPS_SUPABASE_URL, key: KEY, fetchImpl: pageOf(500) }).clients();
  check("... a server that caps a page at 500 still gives every row", capped.length === 1005 && seen.length === 4, String(seen.length));
  check("every call carries the key as apikey and Bearer", seen.every((s) => s.init.headers.apikey === KEY && s.init.headers.Authorization === `Bearer ${KEY}`));
  seen.length = 0;
  await api.webhooks();
  check("card URLs read with their status, priority and last error", seen[0].u.includes("select=id,client_id,url,label,status,priority,last_error"));
  await api.webhooksOf("c 1");
  check("one card's URLs read fresh, by its id", seen.at(-2).u.includes("&client_id=eq.c%201&order=id.asc"), seen.at(-2).u);
  const added = await api.addWebhook({ clientId: "c1", url: "https://leads/x", label: CARD_LABEL });
  const post = seen.at(-1);
  check("an add sends the card, the URL, the label and priority 100, and asks for the row back",
    post.init.method === "POST" && JSON.stringify(JSON.parse(post.init.body)) === JSON.stringify({ client_id: "c1", url: "https://leads/x", label: CARD_LABEL, priority: 100 }) &&
    post.init.headers.Prefer === "return=representation" && added.id === "new", post.init.body);
  const st = await api.setStatus("h1", "disabled", OFF_NOTE);
  check("a status change is a PATCH of that one row, with its note", seen.at(-1).init.method === "PATCH" && seen.at(-1).u.includes("clay_webhooks?id=eq.h1") && st.status === "disabled" &&
    JSON.stringify(JSON.parse(seen.at(-1).init.body)) === JSON.stringify({ status: "disabled", last_error: OFF_NOTE }));
  let e1 = null;
  try { await api.setStatus("gone", "disabled"); } catch (e) { e1 = e; }
  check("a status change that finds no row is an error", e1 instanceof ScraperApiError && /no such URL row/.test(e1.message));
  const leaky = scraperApi({ base: ENV.GMAPS_SUPABASE_URL, key: KEY, fetchImpl: async () => answer(401, { message: `Invalid API key ${KEY} for https://scraper.sctest.example/rest/v1` }) });
  let e2 = null;
  try { await leaky.clients(); } catch (e) { e2 = e; }
  check("an error answer: its status and message, with no address", e2?.status === 401 && /answered 401/.test(e2.message) && !/https?:/.test(e2.message), e2?.message);
  check("... and never the key, even when the answer repeats it", !e2?.message.includes(KEY) && e2?.message.includes("[key]"), e2?.message);
  const down = scraperApi({ base: ENV.GMAPS_SUPABASE_URL, key: "k", fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  let e4 = null;
  try { await down.clients(); } catch (e) { e4 = e; }
  check("no answer: could not be reached, status 0", e4?.status === 0 && /could not be reached/.test(e4.message));
  const slow = scraperApi({ base: ENV.GMAPS_SUPABASE_URL, key: "k", timeoutMs: 20, fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))) });
  let e5 = null;
  try { await slow.clients(); } catch (e) { e5 = e; }
  check("no answer in time: said so", /did not answer in time/.test(e5?.message ?? ""), e5?.message);
  const notList = scraperApi({ base: ENV.GMAPS_SUPABASE_URL, key: "k", fetchImpl: async () => answer(200, { not: "a list" }) });
  let e6 = null;
  try { await notList.clients(); } catch (e) { e6 = e; }
  check("an answer that is not a list is an error, never read as no clients", /not a list/.test(e6?.message ?? ""));

  // The Test.
  const u = full("t".repeat(43));
  let sent = null;
  const intake = (status, body) => async (to, init) => { sent = { to, init }; return answer(status, body); };
  const good = await probeUrl(u, "SCTEST_A", { fetchImpl: intake(200, { ok: true, test: true, client_tag: "SCTEST_A", name_check: { fits: true } }) });
  check("Test: sent as the intake's Test with the client's tag, no redirect followed; a 200 naming the client passes",
    good.ok && sent.to === u && JSON.parse(sent.init.body).test === true && JSON.parse(sent.init.body).client === "SCTEST_A" && sent.init.redirect === "manual");
  const cases = [
    [await probeUrl(u, "SCTEST_A", { fetchImpl: intake(404, { error: "x" }) }), /answered 404/],
    [await probeUrl(u, "SCTEST_A", { fetchImpl: intake(302, "") }), /answered 302/],
    [await probeUrl(u, "SCTEST_A", { fetchImpl: intake(200, "<html>ok</html>") }), /not as this database's intake/],
    [await probeUrl(u, "SCTEST_A", { fetchImpl: intake(200, { ok: true, test: true, client_tag: "SCTEST_B" }) }), /another client/],
    [await probeUrl(u, "SCTEST_A", { fetchImpl: intake(200, { ok: true, test: true, client_tag: "SCTEST_A", name_check: { fits: false } }) }), /does not fit/],
    [await probeUrl(u, "SCTEST_A", { fetchImpl: async () => { throw new TypeError("getaddrinfo ENOTFOUND https://leads.sctest.example"); } }), /could not be sent/],
  ];
  check("Test fails on another status, a redirect, a page that is not the intake, another client, a name that does not fit, no answer",
    cases.every(([r, re]) => !r.ok && re.test(r.why ?? "")), JSON.stringify(cases.map(([r]) => r.why)));
  check("... and its reasons hold no address", cases.every(([r]) => noAddress(r.why)));

  // The intake busy (2026-12-11): a 429 is sent again after 2 s, 4 s and 8 s; any other answer, or none, counts at once.
  const busyOnce = intakeAnswers(429, 200);
  const passed = await busyOnce.probe(u, "SCTEST_A");
  check("Test: a 429 (the intake busy), then a 200: the same Test sent again after 2 s, and it passes",
    passed.ok === true && passed.why === null && busyOnce.sends === 2 && JSON.stringify(busyOnce.slept) === "[2000]" && busyOnce.bodies[0] === busyOnce.bodies[1],
    JSON.stringify({ passed, sends: busyOnce.sends, slept: busyOnce.slept }));
  const busyAlways = intakeAnswers(429);
  const failed = await busyAlways.probe(u, "SCTEST_A");
  check("... 429 on every send: 4 sends in all, waits of 2, 4 and 8 s, then the same failure as before",
    JSON.stringify(failed) === JSON.stringify({ ok: false, why: "its Test answered 429" }) && busyAlways.sends === 4 &&
      JSON.stringify(busyAlways.slept) === "[2000,4000,8000]",
    JSON.stringify({ failed, sends: busyAlways.sends, slept: busyAlways.slept }));
  const once = [[intakeAnswers(500, 200), /^its Test answered 500$/], [intakeAnswers(404, 200), /^its Test answered 404$/], [intakeAnswers(0, 200), /could not be sent/]];
  const onceOut = [];
  for (const [s] of once) onceOut.push(await s.probe(u, "SCTEST_A"));
  check("... a 500, a 404 or no answer is not sent again: one send, no wait, the reason as before",
    once.every(([s, re], i) => !onceOut[i].ok && re.test(onceOut[i].why ?? "") && s.sends === 1 && s.slept.length === 0),
    JSON.stringify(onceOut.map((r, i) => [r.why, once[i][0].sends, once[i][0].slept])));
}

// ── D. Runs ─────────────────────────────────────────────────────────────────

async function partD() {
  section("D. Runs against the local database and a stand-in scraper app");
  const off = await run("apply", { enabled: false });
  check("off: nothing read, no run", off.idle === "off" && S.calls.clients === 0 && (await one(`SELECT count(*)::int AS n FROM enrich_scraper_card_runs WHERE id > $1`, [runsBefore])).n === 0);
  const nocfg = await run("apply", { env: { ...ENV, GMAPS_SUPABASE_SERVICE_KEY: "" } });
  check("on but not configured: names what is missing, reads nothing, no run", nocfg.idle === "config" && JSON.stringify(nocfg.missing) === '["GMAPS_SUPABASE_SERVICE_KEY"]' && S.calls.clients === 0);

  // A dry run.
  const dry = await run("dry_run");
  check("dry run: the counts it would do", dry.mode === "dry_run" && dry.urls_made === 3 && dry.cards_changed === 7 && dry.cards_ok === 1 && dry.no_card === 4 &&
    dry.skipped === 1 && dry.cards_held === 0 && dry.urls_added === 7 && dry.urls_switched_off === 9 && dry.errors === 0, JSON.stringify(dry));
  check("... the unlisted scraper client is noted, not touched", /1 scraper app client not in the client list/.test(dry.note ?? ""), dry.note);
  check("... nothing was changed in the scraper app, and no Test was sent", S.calls.add.length === 0 && S.calls.status.length === 0 && S.calls.probe.length === 0);
  check("... no URL was made (B, D, the joined tag and N still have none)", (await one(`SELECT count(*)::int AS n FROM enrich_inbound_urls WHERE client_tag = ANY($1::text[])`, [[B, D, PQ, N]])).n === 0);
  const dB = await cardRow(B);
  check("... B's plan: make the URL, add it, switch off its Clay URL", dB?.state === "would_change" && planText(dB.plan) === "make the URL, add it to the card, switch off 1 other URL", JSON.stringify(dB));
  check("... A, F and G would change, C is right, E and N have no card (N: its URL comes with its card)",
    (await cardRow(A))?.state === "would_change" && (await cardRow(F))?.state === "would_change" && (await cardRow(G))?.state === "would_change" &&
    (await cardRow(C))?.state === "ok" && (await cardRow(E))?.state === "no_card" && (await cardRow(N))?.state === "no_card" && /made once its card/.test((await cardRow(N))?.note ?? ""));
  const [dD, dH, dPQ] = [await cardRow(D), await cardRow(H), await cardRow(PQ)];
  check("... churned clients are planned like any other: D (Churned, no URL yet) make, add, switch off its Clay URL; H (Confirmed Churn) add, switch off",
    dD?.state === "would_change" && planText(dD.plan) === "make the URL, add it to the card, switch off 1 other URL" &&
    dH?.state === "would_change" && planText(dH.plan) === "add it to the card, switch off 1 other URL", JSON.stringify([dD, dH]));
  check("... the joined tag with no status too: make, add, switch off", dPQ?.state === "would_change" && planText(dPQ.plan) === "make the URL, add it to the card, switch off 1 other URL", JSON.stringify(dPQ));
  check("... churned P and Q have no card: no card, their URL comes with it", ["no_card", "no_card"].join() === [(await cardRow(P))?.state, (await cardRow(Q))?.state].join() &&
    /made once its card/.test((await cardRow(P))?.note ?? ""));
  check("... R's revoked URL: skipped, with why", (await cardRow(R))?.state === "skipped" && /revoked on the Clay tab/.test((await cardRow(R))?.note ?? ""));
  const dryRun = await one(`SELECT * FROM enrich_scraper_card_runs WHERE id = $1`, [dry.runId]);
  check("... the run is recorded, finished, with its counts", dryRun?.mode === "dry_run" && dryRun.finished_at !== null && dryRun.cards_changed === 7 && dryRun.skipped === 1 && dryRun.urls_switched_off === 9);

  // The due rule.
  const again = await run("dry_run");
  check("the same mode again within its minutes: not due, nothing read", again.idle === "not_due" && S.calls.clients === 1, JSON.stringify(again));

  // Apply: G's Test fails; the plan must be kept before the first change.
  S.fail.probeFor = G;
  let stateAtAdd = null;
  S.on.add = async (clientId) => {
    if (clientId === card[A]) stateAtAdd = (await cardRow(A))?.state ?? null;
  };
  const ap = await run("apply");
  S.on.add = null;
  check("a switch to apply runs at once: the counts it did", ap.mode === "apply" && ap.urls_made === 3 && ap.cards_changed === 6 && ap.urls_added === 6 &&
    ap.urls_switched_off === 8 && ap.cards_ok === 1 && ap.no_card === 4 && ap.skipped === 1 && ap.errors === 1, JSON.stringify(ap));
  check("the plan was kept as 'applying' before the first change", stateAtAdd === "applying", String(stateAtAdd));
  check("each card was read again before its change", S.calls.webhooksOf >= 8, String(S.calls.webhooksOf));
  check("a Test before each changed card, none for a card already right", JSON.stringify([...new Set(S.calls.probe)].sort()) === JSON.stringify([A, B, D, F, G, H, PQ].sort()), JSON.stringify(S.calls.probe));
  const bUrl = await one(`SELECT token FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [B]);
  const bTables = await all(`SELECT kind, template FROM enrich_tables WHERE client_tag = $1 ORDER BY kind`, [B]);
  check("B's URL was made, with its three pipeline tables", Boolean(bUrl?.token) && JSON.stringify(bTables.map((t) => t.template)) === '["companies_v2","inboxes_v1","people_v1"]', JSON.stringify(bTables));
  const made = {};
  for (const t of [D, PQ]) {
    made[t] = {
      url: await one(`SELECT token FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [t]),
      tables: (await all(`SELECT template FROM enrich_tables WHERE client_tag = $1 ORDER BY kind`, [t])).map((x) => x.template),
    };
  }
  check("churned D and the joined tag with no status: their URLs made, each with its three pipeline tables",
    [D, PQ].every((t) => Boolean(made[t].url?.token) && JSON.stringify(made[t].tables) === '["companies_v2","inboxes_v1","people_v1"]'), JSON.stringify(made));
  check("N (no card): no URL made, no tables", (await one(`SELECT count(*)::int AS n FROM enrich_inbound_urls WHERE client_tag = $1`, [N])).n === 0 &&
    (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE client_tag = $1`, [N])).n === 0);
  check("A's card: its URL added and on, both Clay URLs switched off with the job's note, the one already off left alone",
    ours(A, tokens[A]).length === 1 && ours(A, tokens[A])[0].status === "active" && ours(A, tokens[A])[0].label === CARD_LABEL &&
    statusOf("a1") === "disabled" && rowOf("a1").last_error === OFF_NOTE && statusOf("a2") === "disabled" && statusOf("a3") === "disabled" && rowOf("a3").last_error === null);
  check("B's card: its new URL added, its Clay URL switched off", ours(B, bUrl.token).length === 1 && statusOf("b1") === "disabled");
  check("C's card left as it was", statusOf("c1") === "active" && S.calls.status.every((x) => !hooksOf(C).some((h) => h.id === x.id)));
  check("churned clients' cards (D, H) and the joined tag's: the database URL added and on, the Clay URL switched off with the job's note",
    [[D, made[D].url?.token, "d1"], [H, tokens[H], "h1"], [PQ, made[PQ].url?.token, "pq1"]].every(([t, tok, name]) =>
      ours(t, tok).length === 1 && ours(t, tok)[0].status === "active" && statusOf(name) === "disabled" && rowOf(name).last_error === OFF_NOTE) &&
    ["changed", "changed", "changed"].join() === [(await cardRow(D))?.state, (await cardRow(H))?.state, (await cardRow(PQ))?.state].join());
  check("R (revoked): no new URL, its card untouched", statusOf("r1") === "active" && (await one(`SELECT count(*)::int AS n FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [R])).n === 0);
  check("F's card: its own URL switched back on, its old URL and another client's switched off",
    statusOf("f1") === "active" && rowOf("f1").last_error === null && statusOf("f2") === "disabled" && statusOf("f3") === "disabled");
  const gRow = await cardRow(G);
  check("G's Test failed: nothing on its card changed, recorded as error with no address",
    statusOf("g1") === "active" && hooksOf(G).length === 1 && gRow?.state === "error" && /Nothing was changed: the URL failed its Test answered 404/.test(gRow.last_error ?? "") &&
    noAddress(gRow.last_error) && gRow.changed_at === null, JSON.stringify(gRow));
  const aRow = await cardRow(A);
  check("A's record: changed, what was done, the two switched off with their status before, labels without addresses",
    aRow?.state === "changed" && aRow.changed_at !== null && planText(aRow.plan) === "add it to the card, switch off 2 other URLs" &&
    JSON.stringify(aRow.switched_off.map((s) => [s.id, s.kind, s.status_before, s.label])) === JSON.stringify([[hook.a1.id, "other", "active", "Clay [address]"], [hook.a2.id, "other", "full", "Clay"]]), JSON.stringify(aRow));
  const records = await all(`SELECT client_tag, note, plan, switched_off, last_error FROM enrich_scraper_cards WHERE client_tag = ANY($1::text[])`, [TAGS]);
  check("no record keeps an address", records.every((r) => noAddress(r)), JSON.stringify(records).slice(0, 300));
  const audits = (await all(`SELECT action, details FROM audit_logs WHERE created_at >= $1 AND details LIKE '%SCTEST_%' ORDER BY created_at`, [t0])).map((r) => `${r.action}: ${r.details}`);
  check("audit lines: the URLs made (B, D, the joined tag), and each changed card; none for G",
    [B, D, PQ].every((t) => audits.includes(`enrich_inbound_url: Inbound URL created for ${t} by the scraper cards job`)) &&
    audits.includes(`scraper_card: Scraper card for ${A}: database URL added, 2 other URLs switched off`) &&
    audits.includes(`scraper_card: Scraper card for ${B}: database URL added, 1 other URL switched off`) &&
    audits.includes(`scraper_card: Scraper card for ${F}: database URL added, 2 other URLs switched off`) &&
    [D, H, PQ].every((t) => audits.includes(`scraper_card: Scraper card for ${t}: database URL added, 1 other URL switched off`)) &&
    !audits.some((a) => a.includes(G)) && audits.every((a) => noAddress(a)), audits.join(" | "));

  // A second apply: only G left to do.
  S.fail.probeFor = null;
  await clearRuns();
  const ap2 = await run("apply");
  check("a second apply: G done now, the others already right, no URL made", ap2.cards_changed === 1 && ap2.cards_ok === 7 && ap2.urls_made === 0 && ap2.errors === 0, JSON.stringify(ap2));
  check("... G's card: its URL on, its Clay URL off", ours(G, tokens[G]).length === 1 && statusOf("g1") === "disabled" && (await cardRow(G))?.state === "changed");
  check("... no card holds a URL of ours twice", [A, B, C, D, F, G, H, PQ].every((t) => new Set(hooksOf(t).map((h) => h.url)).size === hooksOf(t).length));
  const statusCalls = S.calls.status.length;
  await clearRuns();
  const ap3 = await run("apply");
  check("a third apply changes nothing", ap3.cards_changed === 0 && ap3.cards_ok === 8 && S.calls.status.length === statusCalls && S.calls.add.length === 6, JSON.stringify(ap3));

  // A rotated URL.
  // A rotation as the Clay tab does it: revoke the live URL, add the new one, link the old to it.
  const old = await one(`SELECT id FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [A]);
  const newA = token();
  await pool.query(`UPDATE enrich_inbound_urls SET revoked_at = now() WHERE id = $1`, [old.id]);
  const { rows: [fresh] } = await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token) VALUES ($1, 'companies', $2) RETURNING id`, [A, newA]);
  await pool.query(`UPDATE enrich_inbound_urls SET replaced_by = $2 WHERE id = $1`, [old.id, fresh.id]);
  await clearRuns();
  const ap4 = await run("apply");
  check("A's URL rotated: the new one added, the old one switched off as an old URL of A's",
    ap4.cards_changed === 1 && ours(A, newA).length === 1 && ours(A, newA)[0].status === "active" && ours(A, tokens[A])[0].status === "disabled" &&
    (await cardRow(A)).switched_off.some((s) => s.id === ours(A, tokens[A])[0].id && s.kind === "old_url"), JSON.stringify(ap4));

  // Holding A puts its card back.
  await clearRuns();
  const hd = await run("dry_run", { hold: [A] });
  const hdA = await cardRow(A);
  check("held, dry run: the put-back planned, nothing changed", hd.cards_held === 1 && hdA?.state === "held" && planText(hdA.plan) === "switch 2 URLs back on, switch this URL off" &&
    statusOf("a1") === "disabled" && statusOf("a2") === "disabled", JSON.stringify(hdA));
  await clearRuns();
  const ha = await run("apply", { hold: [A] });
  const haA = await cardRow(A);
  check("held, apply: the Clay URLs back on to their status before, the database URL switched off with a note",
    ha.cards_held === 1 && statusOf("a1") === "active" && rowOf("a1").last_error === null && statusOf("a2") === "full" &&
    ours(A, newA)[0].status === "disabled" && ours(A, newA)[0].last_error === HELD_NOTE && ours(A, tokens[A])[0].status === "disabled", JSON.stringify(ha));
  check("... its record: held, put back, nothing left to put back", haA?.state === "held" && /put back/.test(haA.note ?? "") && haA.switched_off.length === 0 && haA.changed_at !== null, JSON.stringify(haA));
  check("... one audit line", (await all(`SELECT details FROM audit_logs WHERE created_at >= $1 AND details LIKE $2`, [t0, `Scraper card for ${A} put back (held)%`])).length === 1);
  await clearRuns();
  const hb = await run("apply", { hold: [A] });
  check("held again: its card left as it is", hb.cards_held === 1 && (await cardRow(A))?.state === "held" && /left as it is|leaves its card/.test((await cardRow(A))?.note ?? "") && statusOf("a1") === "active");

  // Held goes by the hold list alone, whatever the status: a churned client on Held is put back too.
  await pool.query(`UPDATE client_tags SET status = 'Confirmed Churn' WHERE tag = $1`, [B]);
  await clearRuns();
  const hc = await run("apply", { tags: [B], hold: [B] });
  const bLive = await one(`SELECT token FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [B]);
  check("a churned client on Held is put back: its Clay URL on again, its database URL off",
    hc.cards_held === 1 && statusOf("b1") === "active" && ours(B, bLive.token)[0].status === "disabled" && (await cardRow(B))?.state === "held", JSON.stringify(hc));
  await pool.query(`UPDATE client_tags SET status = 'Active' WHERE tag = $1`, [B]);

  // A pilot list.
  await clearRuns();
  const before = (await cardRow(B)).checked_at;
  const pl = await run("apply", { tags: [C] });
  check("a pilot list: only those clients are looked at", pl.cards_ok === 1 && pl.cards_changed === 0 && pl.skipped === 0 && pl.no_card === 0 && String((await cardRow(B)).checked_at) === String(before), JSON.stringify(pl));

  // Switching off mid-run: B's URL is rotated, and the setting goes off while B's card is being changed.
  const oldB = await one(`SELECT id FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [B]);
  await pool.query(`UPDATE enrich_inbound_urls SET revoked_at = now() WHERE id = $1`, [oldB.id]);
  const { rows: [freshB] } = await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token) VALUES ($1, 'companies', $2) RETURNING id`, [B, token()]);
  await pool.query(`UPDATE enrich_inbound_urls SET replaced_by = $2 WHERE id = $1`, [oldB.id, freshB.id]);
  const cBefore = (await cardRow(C)).checked_at;
  S.on.add = async (clientId) => {
    if (clientId === card[B]) await pool.query(`UPDATE enrich_settings SET value = value || '{"enabled": false}' WHERE key = 'scraper_cards'`);
  };
  await clearRuns();
  const mid = await run("apply");
  S.on.add = null;
  check("taken off Held: the next apply puts A's card back on the database URL", (await cardRow(A))?.state === "changed" && statusOf("a1") === "disabled" && statusOf("a2") === "disabled" &&
    ours(A, newA)[0].status === "active");
  check("switched off mid-run: the card being changed finishes, the run stops before the next client and says why",
    /stopped: the job was switched off/.test(mid.note ?? "") && (await cardRow(B))?.state === "changed" && String((await cardRow(C)).checked_at) === String(cBefore), JSON.stringify(mid));

  // A scraper app that can't be read.
  S.fail.reads = true;
  const bC = await cardRow(C);
  await clearRuns();
  const down = await run("apply");
  const aC = await cardRow(C);
  check("the scraper app can't be read: nothing changed anywhere, the run says why",
    down.errors === 1 && /nothing more was done: the scraper app answered 503/.test(down.note ?? "") && String(aC.checked_at) === String(bC.checked_at), JSON.stringify(down));
  S.fail.reads = false;

  // A run still going holds off the next one, of any mode.
  await clearRuns();
  await pool.query(`INSERT INTO enrich_scraper_card_runs (mode) VALUES ('apply')`);
  const held = await run("dry_run");
  check("a run still going (under 10 minutes): the next one of any mode waits", held.idle === "not_due");
  await pool.query(`UPDATE enrich_scraper_card_runs SET started_at = now() - interval '11 minutes' WHERE id > $1 AND finished_at IS NULL`, [runsBefore]);
  const later = await run("dry_run");
  check("... one left going over 10 minutes no longer holds it off", !later.idle && later.mode === "dry_run", JSON.stringify(later));

  // Stopping.
  await clearRuns();
  const stopped = await run("apply", { opts: { shouldStop: () => true } });
  check("told to stop: it ends before the next client and says so", /stopped early/.test(stopped.note ?? "") && stopped.cards_changed === 0);

  // A save of the setting makes the next run due at once, whatever every_minutes says.
  await clearRuns();
  const d1 = await run("dry_run");
  const d2 = await run("dry_run");
  await pool.query(`UPDATE enrich_settings SET updated_at = now() WHERE key = 'scraper_cards'`);
  const d3 = await run("dry_run");
  check("a save of the setting makes a run due at once", !d1.idle && d2.idle === "not_due" && !d3.idle, JSON.stringify([d1.idle, d2.idle, d3.idle]));

  // E gets a card with two Clay URLs; the second switch-off fails: the first is already in the undo list.
  card[E] = randomUUID();
  S.clients.push({ id: card[E], name: E, slug: E.toLowerCase() });
  const e1 = { id: randomUUID(), client_id: card[E], url: "https://api.clay.com/v3/sources/webhook/sctest-e1", label: "Clay", status: "active", priority: 100, last_error: null };
  const e2 = { id: randomUUID(), client_id: card[E], url: "https://api.clay.com/v3/sources/webhook/sctest-e2", label: "Clay", status: "active", priority: 100, last_error: null };
  S.hooks.push(e1, e2);
  S.fail.statusFor = e2.id;
  await clearRuns();
  const ef = await run("apply", { tags: [E] });
  S.fail.statusFor = null;
  const eRow = await cardRow(E);
  check("a switch-off that fails part way: the card's error is recorded, and the one already off is in the undo list",
    ef.errors === 1 && eRow?.state === "error" && /answered 500/.test(eRow.last_error ?? "") &&
    JSON.stringify(eRow.switched_off.map((x) => x.id)) === JSON.stringify([e1.id]) && S.hooks.find((h) => h.id === e2.id).status === "active", JSON.stringify(eRow));
  await clearRuns();
  const ef2 = await run("apply", { tags: [E] });
  check("... the next apply finishes it, the undo list holding both", ef2.cards_changed === 1 && S.hooks.find((h) => h.id === e2.id).status === "disabled" &&
    JSON.stringify((await cardRow(E)).switched_off.map((x) => x.id).sort()) === JSON.stringify([e1.id, e2.id].sort()));

  // A change of the client lists during a run stops it before the next client.
  const oldG = await one(`SELECT id FROM enrich_inbound_urls WHERE client_tag = $1 AND revoked_at IS NULL`, [G]);
  await pool.query(`UPDATE enrich_inbound_urls SET revoked_at = now() WHERE id = $1`, [oldG.id]);
  const { rows: [freshG] } = await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token) VALUES ($1, 'companies', $2) RETURNING id`, [G, token()]);
  await pool.query(`UPDATE enrich_inbound_urls SET replaced_by = $2 WHERE id = $1`, [oldG.id, freshG.id]);
  S.on.add = async (clientId) => {
    if (clientId === card[G]) await pool.query(`UPDATE enrich_settings SET value = value || '{"tags": ["${C}"]}' WHERE key = 'scraper_cards'`);
  };
  const hBefore = (await cardRow(R)).checked_at;
  await clearRuns();
  const lc = await run("apply", { tags: [G, R] });
  S.on.add = null;
  check("the client lists changed mid-run: the card being changed finishes, the run stops before the next client and says why",
    /client lists changed/.test(lc.note ?? "") && (await cardRow(G))?.state === "changed" && String((await cardRow(R)).checked_at) === String(hBefore), JSON.stringify(lc));

  // A card a run left 'applying': the URLs its plan switched off that are off now go into the undo list at the next look.
  const x1 = { id: randomUUID(), client_id: card[C], url: "https://api.clay.com/v3/sources/webhook/sctest-x1", label: "Clay", status: "disabled", priority: 100, last_error: OFF_NOTE };
  S.hooks.push(x1);
  await pool.query(
    `UPDATE enrich_scraper_cards SET state = 'applying', plan = $2::jsonb WHERE client_tag = $1`,
    [C, JSON.stringify([{ do: "switch_off", kind: "other", id: x1.id, label: "Clay", status: "active", to: "disabled" }])]
  );
  await clearRuns();
  await run("apply", { tags: [C] });
  const cRec = await cardRow(C);
  check("a card left 'applying' by a cut-off run: its switched-off URL is recovered into the undo list",
    cRec.switched_off.some((x) => x.id === x1.id && x.recovered === true && x.status_before === "active") && cRec.state === "ok", JSON.stringify(cRec));
  await clearRuns();
  await run("apply", { tags: [C], hold: [C] });
  check("... so holding that client puts it back", S.hooks.find((h) => h.id === x1.id).status === "active" && ours(C, tokens[C])[0].status === "disabled" && (await cardRow(C))?.state === "held");

  // A card left 'error' after a change part way: its switched-off URL is filed in the undo list even by a dry run.
  const y1 = { id: randomUUID(), client_id: card[G], url: "https://api.clay.com/v3/sources/webhook/sctest-y1", label: "Clay", status: "disabled", priority: 100, last_error: OFF_NOTE };
  S.hooks.push(y1);
  await pool.query(
    `UPDATE enrich_scraper_cards SET state = 'error', plan = $2::jsonb WHERE client_tag = $1`,
    [G, JSON.stringify([{ do: "switch_off", kind: "other", id: y1.id, label: "Clay", status: "active", to: "disabled" }])]
  );
  const statusCallsBefore = S.calls.status.length;
  await clearRuns();
  await run("dry_run", { tags: [G] });
  const gRec2 = await cardRow(G);
  check("a card left 'error' part way: a dry run files its switched-off URL in the undo list, and changes no card",
    gRec2.switched_off.some((x) => x.id === y1.id && x.recovered === true) && S.calls.status.length === statusCallsBefore, JSON.stringify(gRec2.switched_off));

  // The real Test against a busy intake (2026-12-11): E's card gets a new Clay URL on, so it has a change to make.
  const e3 = { id: randomUUID(), client_id: card[E], url: "https://api.clay.com/v3/sources/webhook/sctest-e3", label: "Clay", status: "active", priority: 100, last_error: null };
  S.hooks.push(e3);
  const busyOnce = intakeAnswers(429, 200);
  await clearRuns();
  const bo = await run("apply", { tags: [E], opts: { probe: busyOnce.probe } });
  const eBusy = await cardRow(E);
  check("the Test answered 429 (the intake busy), then 200: sent again after 2 s, and the card changes in this run",
    bo.cards_changed === 1 && bo.errors === 0 && busyOnce.sends === 2 && JSON.stringify(busyOnce.slept) === "[2000]" &&
      S.hooks.find((h) => h.id === e3.id).status === "disabled" && eBusy?.state === "changed" && eBusy.last_error === null,
    JSON.stringify({ bo, sends: busyOnce.sends, slept: busyOnce.slept, state: eBusy?.state, error: eBusy?.last_error }));
  const e4 = { ...e3, id: randomUUID(), url: "https://api.clay.com/v3/sources/webhook/sctest-e4", status: "active", last_error: null };
  S.hooks.push(e4);
  const busyAlways = intakeAnswers(429);
  await clearRuns();
  const ba = await run("apply", { tags: [E], opts: { probe: busyAlways.probe } });
  const eFail = await cardRow(E);
  check("... 429 on every send: 4 sends (waits of 2, 4 and 8 s), then today's error, and nothing on the card changed",
    ba.errors === 1 && ba.cards_changed === 0 && busyAlways.sends === 4 && JSON.stringify(busyAlways.slept) === "[2000,4000,8000]" &&
      S.hooks.find((h) => h.id === e4.id).status === "active" && eFail?.state === "error" &&
      eFail.last_error === "Nothing was changed: the URL failed its Test answered 429.",
    JSON.stringify({ ba, sends: busyAlways.sends, slept: busyAlways.slept, state: eFail?.state, error: eFail?.last_error }));

  // Access to the new tables and the run counter.
  const rls = await all(`SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('enrich_scraper_cards', 'enrich_scraper_card_runs')`);
  const priv = await one(
    `SELECT has_table_privilege('anon', 'public.enrich_scraper_cards', 'SELECT,INSERT,UPDATE,DELETE') AS t1,
            has_table_privilege('authenticated', 'public.enrich_scraper_card_runs', 'SELECT,INSERT,UPDATE,DELETE') AS t2,
            has_sequence_privilege('anon', 'public.enrich_scraper_card_runs_id_seq', 'USAGE,SELECT,UPDATE') AS s1,
            has_sequence_privilege('authenticated', 'public.enrich_scraper_card_runs_id_seq', 'USAGE,SELECT,UPDATE') AS s2`
  );
  check("server-only: RLS on both tables, no right for anon or authenticated, on the run counter either",
    rls.length === 2 && rls.every((r) => r.relrowsecurity) && !priv.t1 && !priv.t2 && !priv.s1 && !priv.s2, JSON.stringify({ rls, priv }));
}

// ── R. The route ────────────────────────────────────────────────────────────

async function partR() {
  section("R. The Inbound URLs route");
  const loader = routeLoader(randomUUID());
  const { T, route, call, heartbeat } = loader;
  const inbound = await route("enrich/inbound");
  const hb = heartbeat({ capabilities: ["held_release", SCRAPER_CARDS_CAPABILITY] });
  const worker = (cardsBlock, caps = ["held_release", SCRAPER_CARDS_CAPABILITY]) => ({ ...hb, info: { ...hb.info, capabilities: caps, scraper_cards: cardsBlock } });
  T.worker = worker({ missing: ["GMAPS_SUPABASE_SERVICE_KEY"], origin: SITE });
  T.role = "manager";
  const got = await call(inbound.GET, { query: { tag: R } });
  const cR = got.body?.clients?.[0];
  check("the list: R's card skipped, with why", got.status === 200 && cR?.tag === R && cR.card?.state === "skipped" && /revoked/.test(cR.card.note ?? ""), JSON.stringify(cR?.card));
  const gotA = await call(inbound.GET, { query: { tag: A } });
  const cA = gotA.body?.clients?.[0]?.card;
  check("A's card: right again, with the two URLs the job switched off (counted once each)", cA?.state === "ok" && cA.switched_off === 2, JSON.stringify(cA));
  const cs = got.body?.cards;
  check("the summary: the switch, its lists, the newest run, the worker able but missing a setting, its origin this site's",
    cs && typeof cs.enabled === "boolean" && Array.isArray(cs.tags) && Array.isArray(cs.hold_tags) && cs.every_minutes >= 5 && cs.last_run && "cards_held" in cs.last_run && "skipped" in cs.last_run &&
    cs.worker?.capable === true && JSON.stringify(cs.worker.missing) === '["GMAPS_SUPABASE_SERVICE_KEY"]' && cs.worker.origin === SITE && cs.worker.origin_matches === true, JSON.stringify(cs));
  T.worker = worker({ missing: [], origin: "https://elsewhere.sctest.example" });
  const other = await call(inbound.GET, { query: { tag: A } });
  check("a worker building on another address reads as not matching", other.body?.cards?.worker?.origin_matches === false);

  /** The version a sheet loaded now: the setting's updated_at, as GET gives it. */
  const versionNow = async () => (await one(`SELECT updated_at::text AS v FROM enrich_settings WHERE key = 'scraper_cards'`)).v;
  const set = async (cards) => call(inbound.POST, { body: { action: "card_settings", cards, version: await versionNow() } });
  T.audits.length = 0;
  const asManager = await set({ enabled: true, mode: "dry_run" });
  check("a manager can't change the switch (403), nothing written", asManager.status === 403 && T.audits.length === 0);
  T.role = "admin";
  await setSetting({ enabled: false, mode: "dry_run", every_minutes: 15, tags: [], hold_tags: [] });
  const gotV = await call(inbound.GET, { query: { tag: A } });
  check("the list carries the setting's version", typeof gotV.body?.cards?.version === "string" && gotV.body.cards.version === (await versionNow()));
  const noVersion = await call(inbound.POST, { body: { action: "card_settings", cards: { enabled: true, mode: "dry_run" } } });
  check("a save with no version: 400", noVersion.status === 400 && /version is required/.test(noVersion.body?.error ?? ""));
  const stale = await call(inbound.POST, { body: { action: "card_settings", cards: { tags: [] }, version: "2000-01-01 00:00:00+00" } });
  check("a save from a sheet loaded before someone else's change: 409, changed, nothing written",
    stale.status === 409 && stale.body?.changed === true && (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.enabled === false, JSON.stringify(stale.body));
  const unknown = await set({ hold_tags: [A, "SCTEST_NOSUCH"] });
  check("a list naming a client not in the client list: 400, named, nothing written",
    unknown.status === 400 && /Not in the client list: SCTEST_NOSUCH/.test(unknown.body?.error ?? "") &&
    JSON.stringify((await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.hold_tags) === "[]", JSON.stringify(unknown.body));
  const wrongOrigin = await set({ enabled: true, mode: "apply" });
  check("Apply refused while the worker builds on another address (409, the reason, nothing written)",
    wrongOrigin.status === 409 && /builds URLs on https:\/\/elsewhere/.test(wrongOrigin.body?.error ?? "") && (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.enabled === false, JSON.stringify(wrongOrigin.body));
  T.worker = worker({ missing: ["GMAPS_SUPABASE_URL"], origin: SITE });
  const missingCfg = await set({ enabled: true, mode: "apply" });
  check("Apply refused while the worker lacks a setting", missingCfg.status === 409 && /lacks GMAPS_SUPABASE_URL/.test(missingCfg.body?.error ?? ""));
  T.worker = worker({ missing: [], origin: SITE }, ["held_release"]);
  const oldWorker = await set({ enabled: true, mode: "apply" });
  check("Apply refused while the worker predates the job", oldWorker.status === 409 && /predates/.test(oldWorker.body?.error ?? ""));
  T.worker = null;
  const noWorker = await set({ enabled: true, mode: "apply" });
  check("Apply refused with no worker", noWorker.status === 409 && /No enrichment worker/.test(noWorker.body?.error ?? ""));
  const dryOk = await set({ enabled: true, mode: "dry_run" });
  check("Dry run is allowed even then", dryOk.status === 200);
  T.worker = worker({ missing: [], origin: SITE });
  const on = await set({ enabled: true, mode: "apply", tags: ["sctest_c"], hold_tags: [A] });
  const v = (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`))?.value ?? {};
  check("with the worker ready: Apply on, with its lists, minutes kept", on.status === 200 && v.enabled === true && v.mode === "apply" && v.every_minutes === 15 &&
    JSON.stringify(v.tags) === `["${C}"]` && JSON.stringify(v.hold_tags) === `["${A}"]`, JSON.stringify(v));
  const lines = T.audits.map((a) => a.details);
  check("... audit lines name each change", lines.includes("Scraper cards switched from off to dry run, every 15 minutes") &&
    lines.includes(`Scraper cards switched from dry run to apply, every 15 minutes; only these clients: ${C}; held clients: ${A}`), JSON.stringify(lines));
  const count0 = T.audits.length;
  const same = await set({ enabled: true, mode: "apply" });
  check("the same again (lists left out, so kept): no audit line", same.status === 200 && T.audits.length === count0 && JSON.stringify((await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.tags) === `["${C}"]`);
  T.worker = worker({ missing: ["GMAPS_SUPABASE_URL"], origin: SITE });
  const listsOnly = await set({ hold_tags: [A, B] });
  const v2 = (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`))?.value ?? {};
  check("with Apply on, a save of the lists alone goes through whatever the worker's state, and keeps the switch",
    listsOnly.status === 200 && v2.enabled === true && v2.mode === "apply" && JSON.stringify(v2.hold_tags) === JSON.stringify([A, B]) && JSON.stringify(v2.tags) === `["${C}"]`, JSON.stringify(v2));
  check("... with its own audit line", T.audits.at(-1)?.details === `Scraper cards held clients: ${A}, ${B}`, JSON.stringify(T.audits.at(-1)));
  T.worker = worker({ missing: [], origin: SITE });
  const bad = await set({ enabled: true, mode: "sometimes" });
  check("a mode it does not know: 400, nothing written", bad.status === 400 && /mode must be/.test(bad.body?.error ?? "") && (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.mode === "apply");
  const badTag = await set({ enabled: true, mode: "apply", tags: ["bad tag!"] });
  check("a word that is not a tag in a list: 400", badTag.status === 400 && /not a client tag/.test(badTag.body?.error ?? ""), JSON.stringify(badTag.body));
  const none = await call(inbound.POST, { body: { action: "card_settings", version: await versionNow() } });
  check("no switch sent: 400", none.status === 400);
  const offAgain = await set({ enabled: false, mode: "apply" });
  check("switched off: stored off, the mode kept", offAgain.status === 200 && (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.enabled === false);
  const listsWhileOff = await set({ tags: [] });
  check("a save of the lists while the job is off leaves it off (a sheet loaded under Apply can't turn it back on)",
    listsWhileOff.status === 200 && (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`)).value.enabled === false);

  // The intake answers the job's Test as any Test, and notes nothing; the scraper app's Test is noted as before.
  const intake = await route("enrich/intake/[token]");
  await pool.query(`UPDATE enrich_inbound_urls SET last_test_at = NULL, last_test_name = NULL WHERE token = $1`, [tokens[C]]);
  const jobTest = await call(intake.POST, { body: { test: true, source: JOB_TEST_SOURCE, client: C }, params: { token: tokens[C] } });
  const afterJob = await one(`SELECT last_test_at FROM enrich_inbound_urls WHERE token = $1`, [tokens[C]]);
  check("the job's Test: answered for its client, nothing noted", jobTest.status === 200 && jobTest.body?.client_tag === C && jobTest.body?.test === true && afterJob.last_test_at === null, JSON.stringify(jobTest.body));
  const appTest = await call(intake.POST, { body: { test: true, source: "gmaps-scraper" }, params: { token: tokens[C] } });
  const afterApp = await one(`SELECT last_test_at FROM enrich_inbound_urls WHERE token = $1`, [tokens[C]]);
  check("the scraper app's Test is still noted", appTest.status === 200 && afterApp.last_test_at !== null);
  T.role = "manager";
  const per = await call(inbound.POST, { body: { action: "create", tag: "NOT A TAG!" } });
  check("the per-client actions still check their tag", per.status === 400);
}

// ── Run ─────────────────────────────────────────────────────────────────────

const started = Date.now();
try {
  const ready = await one(`SELECT to_regclass('public.enrich_scraper_cards') IS NOT NULL AND to_regclass('public.enrich_scraper_card_runs') IS NOT NULL AS ok`);
  if (!ready.ok) throw new Error("migration 143 is not in this database");
  const live = await one(
    `SELECT count(*)::int AS n FROM enrich_worker_state WHERE last_seen > now() - interval '60 seconds' AND coalesce(info->>'stopped', 'false') <> 'true'`
  );
  if (live.n) throw new Error("an enrichment worker is running: stop it first");
  await cleanup();
  settingBefore = (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`))?.value ?? null;
  runsBefore = (await one(`SELECT coalesce(max(id), 0)::bigint AS id FROM enrich_scraper_card_runs`)).id;
  await setup();
  partP();
  partC();
  await partA();
  await partD();
  await partR();
  check("nothing tried to reach any address", Object.values(net.calls).every((n) => n === 0), JSON.stringify(net.calls));
} catch (e) {
  count.failed++;
  console.log(`  FAIL the run stopped: ${e?.stack ?? e}`);
} finally {
  await cleanup().catch((e) => console.log(`  cleanup: ${e.message}`));
  await pool.query(`DELETE FROM enrich_scraper_card_runs WHERE id > $1`, [runsBefore]).catch(() => {});
  if (settingBefore) await setSetting(settingBefore).catch(() => {});
  await pool.end();
}
console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - started) / 1000).toFixed(1)} s)`);
process.exit(count.failed ? 1 : 0);
