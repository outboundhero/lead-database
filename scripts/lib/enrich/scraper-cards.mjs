// The scraper cards job (migration 143): every client's card in the GMaps
// Scraper app (gmaps-UI) carries that client's inbound URL (migration 129) and
// nothing else, with no one pasting anything.
//
// The scraper app keeps a card's URLs in its own database (clay_webhooks:
// client_id, url, label, status active | full | disabled, last_error,
// priority) and sends a client's places to its active URLs in turn, lowest
// priority number first (gmaps-UI src/lib/clay-pool.ts orderWebhooks). Its add
// route needs a signed-in user, and its screens can't switch a disabled URL
// back on, so this job reaches the scraper app's database through its REST API
// (PostgREST) with the scraper app's service key, which only the enrichment
// worker holds. Nothing in the scraper app's code changes.
//
// A run, while enrich_settings.scraper_cards is on:
//   1. reads the scraper app's clients and every card URL; a run that can't
//      read them changes nothing anywhere;
//   2. for each client in client_tags (only those on scraper_cards.tags when
//      that list is set, plus held ones), before each one reading the switch
//      again from the database, so Off, a change of mode or a change of either
//      client list stops the run (a save of the setting also makes the next
//      run due at once):
//      - a client on scraper_cards.hold_tags, whatever its status, is put back
//        as the job found it (planRestore): the URLs the job switched off that
//        are not this database's, still on the card, still off and not marked
//        dead by the scraper app are switched back on to their status before,
//        and this database's URL is switched off when the card will have
//        another active URL;
//      - a churned client (a status holding "churn", as the rest of the app
//        reads it) or one with no status (a tag joined with "&" gets none from
//        the sheet sync) is left alone;
//      - a client whose newest URL was revoked on the Clay tab (revoked, not
//        replaced by a rotation) is left alone until someone makes a new one;
//      - its card is the scraper client whose slug is the tag in lower case;
//        a client with no card gets nothing (its URL is made once a card is
//        there), so a tag fragment from a sheet split never gets tables;
//      - the client gets its URL when it has none, with its three pipeline
//        tables, as the Clay tab's Create does (same per-client lock);
//      - the card is read again, and the change is planned from that read;
//      - the URL must answer the intake's Test for this client (a 200 naming
//        the tag) before anything on the card changes, so a wrong site address
//        can never take a card's working URLs off;
//      - the plan is recorded ('applying') before the first change; then the
//        URL is added to the card (label "Lead database"), or switched back
//        on, and only once that went through is every other URL on the card
//        switched off: status 'disabled' with OFF_NOTE in its last_error (the
//        card shows it), never deleted, each one written to the client's undo
//        list (switched_off) as soon as it is off. A URL this database made
//        for the client before (rotated or revoked), or for another client, is
//        switched off too. A card a run left 'applying' or 'error' has its
//        plan's switched-off URLs added to the undo list at the next look
//        (in either mode: that touches no card).
//   3. records each client's card (enrich_scraper_cards) and the run's counts
//      (enrich_scraper_card_runs), with an audit line for each URL it makes
//      and each card it changes.
// mode dry_run does step 1, plans step 2 and records it, and changes nothing:
// no URL is made, no Test is sent, no card is touched.
//
// What it never does: delete a row in the scraper app, touch a churned client
// or a scraper client that is not in client_tags, store or log a card's URL
// (a Clay webhook URL is a secret: plans keep kinds, labels with any address
// taken out, and statuses), or log the key.
//
// Plain JavaScript: the worker runs it, the tests drive it with a stand-in
// scraper app and a stand-in Test.

import { randomBytes } from "node:crypto";
import { ensurePipelineTables } from "./templates.mjs";
import { scraperCardsFrom } from "./settings.mjs";

/** The worker's heartbeat capability: the Clay tab warns while the worker running lacks it. */
export const SCRAPER_CARDS_CAPABILITY = "scraper_cards";
/** The label the job gives the URL it adds to a card. */
export const CARD_LABEL = "Lead database";
/** Written in last_error of each URL the job switches off: the card shows it, and a held client's put-back looks for it. */
export const OFF_NOTE = "Switched off by the lead database (scraper cards job)";
/** Written in last_error of this database's URL when a held client's card is put back. */
export const HELD_NOTE = "Switched off by the lead database: this client is held on its old URLs";
/** The environment the job needs: the site address (to build the URL) and the scraper app's database address and key. */
export const CARDS_ENV = Object.freeze(["NEXT_PUBLIC_SITE_URL", "GMAPS_SUPABASE_URL", "GMAPS_SUPABASE_SERVICE_KEY"]);
/** A run still going after this long counts as stopped, and the next one may start. */
export const RUN_LEASE_MINUTES = 10;
/** The source the job's Test carries: the intake answers it as any Test but notes nothing (the Clay tab's "Last Test" stays the scraper app's). */
export const JOB_TEST_SOURCE = "lead-database-scraper-cards";
/** last_error as the scraper app writes it when Clay says a URL is gone (gmaps-UI clay-pool.ts: "Clay 404: ..." or "Clay 410: ..."). */
const DEAD_MARK = /^Clay (404|410)\b/;

// As src/lib/enrich/inbound.ts (INTAKE_PATH, TOKEN_PATTERN): the receiving route's path and a token's shape.
const INTAKE_PATH = "/api/enrich/intake/";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PAGE = 1000;
const MAX_ROWS = 100_000;

export class ScraperApiError extends Error {
  /** @param {number} status  the HTTP status, 0 when no answer came */
  constructor(status, message) {
    super(message);
    this.name = "ScraperApiError";
    this.status = status;
  }
}

/** Text safe to keep or log: any address taken out (a card's URL is a secret), single spaces, at most 200 characters. */
export function safeText(v) {
  return String(v ?? "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** The site's origin, as src/lib/enrich/inbound.ts siteOrigin reads NEXT_PUBLIC_SITE_URL: http or https, no user name or password. */
export function siteOrigin(site) {
  const s = String(site ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * The site's origin when the scraper app could reach it: https, and not a
 * local or private host (localhost, *.localhost, *.local, *.internal, 127.*,
 * 10.*, 192.168.*, 172.16-31.*, 0.*, ::1). Null otherwise.
 */
export function publicOrigin(site) {
  const o = siteOrigin(site);
  if (!o) return null;
  const u = new URL(o);
  if (u.protocol !== "https:") return null;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || /\.(localhost|local|internal)$/.test(h)) return null;
  if (/^(127|10|0)\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return null;
  return o;
}

/** The full inbound URL of a token, or null without a site address or for a malformed token (as inbound.ts inboundUrl). */
export function intakeUrl(origin, token) {
  return origin && typeof token === "string" && TOKEN_PATTERN.test(token) ? `${origin}${INTAKE_PATH}${token}` : null;
}

/** The token in a URL whose path is the receiving route's, on any host; null otherwise. */
export function tokenOf(url) {
  try {
    const u = new URL(String(url ?? "").trim());
    if (!u.pathname.startsWith(INTAKE_PATH)) return null;
    const t = u.pathname.slice(INTAKE_PATH.length).replace(/\/+$/, "");
    return TOKEN_PATTERN.test(t) ? t : null;
  } catch {
    return null;
  }
}

/** The scraper app's database address: https only, no user name or password, no path; null otherwise. */
function scraperBase(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * What the job needs from the environment: the site's public origin, the
 * scraper app's database address and key, and the names of any that are
 * missing or unusable. The origin is not a secret (the heartbeat shows it);
 * the key never leaves this object.
 */
export function cardsConfig(env) {
  const origin = publicOrigin(env?.NEXT_PUBLIC_SITE_URL);
  const base = scraperBase(env?.GMAPS_SUPABASE_URL);
  const key = typeof env?.GMAPS_SUPABASE_SERVICE_KEY === "string" && env.GMAPS_SUPABASE_SERVICE_KEY.trim() ? env.GMAPS_SUPABASE_SERVICE_KEY.trim() : null;
  const missing = [];
  if (!origin) missing.push("NEXT_PUBLIC_SITE_URL");
  if (!base) missing.push("GMAPS_SUPABASE_URL");
  if (!key) missing.push("GMAPS_SUPABASE_SERVICE_KEY");
  return { origin, base, key, missing };
}

/** Is a client churned, as the rest of the app reads a status: it holds "churn" ("Churned", "Confirmed Churn"), in any case. */
export function isChurned(client) {
  return String(client?.status ?? "").trim().toLowerCase().includes("churn");
}

/**
 * Why the job leaves a client alone, or null when it may act on it: churned, or
 * no status at all (the sheet sync leaves a tag joined with "&" without one, so
 * whether it is a live client can't be told).
 */
export function leftAlone(client) {
  if (isChurned(client)) return "Churned: its card is left alone.";
  if (!String(client?.status ?? "").trim()) return "No status in the client list, so the job leaves its card alone. Give it a status, or do its card by hand.";
  return null;
}

/**
 * The scraper app's database through its REST API (PostgREST), with its
 * service key: its clients, card URLs, adding a URL to a card and changing a
 * URL's status. Errors carry the status and safeText of the answer's message
 * with the key taken out, never an address.
 *
 * @param {{ base: string, key: string, fetchImpl?: typeof fetch, timeoutMs?: number }} o
 */
export function scraperApi({ base, key, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
  /** An error text with the key taken out (an answer could echo it) and safeText's rules. */
  const clean = (v) => safeText(String(v ?? "").split(key).join("[key]"));
  async function call(method, path, body, prefer) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/rest/v1/${path}`, {
        method,
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(prefer ? { Prefer: prefer } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        let message = text;
        try {
          message = JSON.parse(text)?.message ?? text;
        } catch {
          /* not JSON: the text itself */
        }
        throw new ScraperApiError(res.status, `the scraper app answered ${res.status}${message ? `: ${clean(message)}` : ""}`);
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new ScraperApiError(res.status, "the scraper app's answer is not JSON");
      }
    } catch (e) {
      if (e instanceof ScraperApiError) throw e;
      throw new ScraperApiError(0, e?.name === "AbortError" ? "the scraper app did not answer in time" : `the scraper app could not be reached: ${clean(e?.message ?? e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // Pages until one comes back empty: a server that caps a page below PAGE still gives every row.
  async function all(table, select, order, filter = "") {
    const out = [];
    for (let offset = 0; ; ) {
      const rows = await call("GET", `${table}?select=${select}${filter}&order=${order}&limit=${PAGE}&offset=${offset}`);
      if (!Array.isArray(rows)) throw new ScraperApiError(0, `the scraper app's ${table} answer is not a list`);
      if (!rows.length) return out;
      out.push(...rows);
      offset += rows.length;
      if (out.length >= MAX_ROWS) throw new ScraperApiError(0, `the scraper app holds over ${MAX_ROWS} ${table} rows`);
    }
  }
  const HOOK_COLUMNS = "id,client_id,url,label,status,priority,last_error";

  return {
    /** @returns {Promise<Array<{ id: string, name: string, slug: string }>>} */
    clients: () => all("clients", "id,name,slug", "slug.asc"),
    /** Every card URL. @returns {Promise<Array<{ id: string, client_id: string, url: string, label: string | null, status: string, priority: number, last_error: string | null }>>} */
    webhooks: () => all("clay_webhooks", HOOK_COLUMNS, "id.asc"),
    /** One card's URLs, read fresh. */
    webhooksOf: (clientId) => all("clay_webhooks", HOOK_COLUMNS, "id.asc", `&client_id=eq.${encodeURIComponent(clientId)}`),
    /** Adds a URL to a card, at the scraper app's default priority, and returns its row. */
    async addWebhook({ clientId, url, label }) {
      const rows = await call("POST", `clay_webhooks?select=${HOOK_COLUMNS}`, { client_id: clientId, url, label, priority: 100 }, "return=representation");
      if (!Array.isArray(rows) || rows.length !== 1) throw new ScraperApiError(0, "the scraper app did not return the URL it added");
      return rows[0];
    },
    /** Sets one URL's status and its last_error (null clears it); the row must exist. */
    async setStatus(id, status, lastError = null) {
      const rows = await call("PATCH", `clay_webhooks?id=eq.${encodeURIComponent(id)}&select=id,status`, { status, last_error: lastError }, "return=representation");
      if (!Array.isArray(rows) || rows.length !== 1) throw new ScraperApiError(0, "the scraper app has no such URL row any more");
      return rows[0];
    },
  };
}

/**
 * Sends the intake's Test to a client's URL, as the scraper app's Test button
 * does, with the client's tag as its name: the URL works when the answer is a
 * 200 from this database's intake naming that client (and the name fits).
 * Never returns or logs the URL.
 *
 * @returns {Promise<{ ok: boolean, why: string | null }>}
 */
export async function probeUrl(url, tag, { fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ test: true, source: JOB_TEST_SOURCE, client: tag }),
      signal: ctl.signal,
      redirect: "manual",
    });
    const text = await res.text();
    let j = null;
    try {
      j = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (res.status !== 200) return { ok: false, why: `its Test answered ${res.status}` };
    if (!j || j.ok !== true || j.test !== true) return { ok: false, why: "its Test answered, but not as this database's intake" };
    if (j.client_tag !== tag) return { ok: false, why: "its Test answered for another client" };
    if (j.name_check && j.name_check.fits === false) return { ok: false, why: "its Test answered, but the client name does not fit" };
    return { ok: true, why: null };
  } catch (e) {
    return { ok: false, why: e?.name === "AbortError" ? "its Test got no answer in time" : `its Test could not be sent: ${safeText(e?.message ?? e)}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @typedef {{ do: "make_url" | "add" | "switch_on" | "switch_off", kind: string, id: string | null, label: string | null,
 *             status: string | null, to?: string }} CardAction
 */

/**
 * One card's plan: what makes it carry the client's URL and nothing else.
 * Pure. The client's own URL is added (or switched back on) first; then every
 * other URL not already switched off is switched off, each with its kind:
 * old_url (one this database made for the client before), other_client_url
 * (one this database made for another client) or other (a Clay webhook or
 * anything else). No address is kept in a plan, and labels go through safeText.
 *
 * @param {{ tag: string, card: { id: string } | null, rows: Array<{ id: string, url: string, label: string | null, status: string }>,
 *           liveUrl: string | null, ownerOf: (url: string) => string | null }} p
 *   liveUrl: the client's live inbound URL, or null when it has none yet (the plan then makes one first);
 *   ownerOf: the tag a URL of this database belongs to, or null when it is not one of ours
 * @returns {{ state: "ok" | "would_change" | "no_card", actions: CardAction[] }}
 */
export function planCard({ tag, card, rows, liveUrl, ownerOf }) {
  if (!card) return { state: "no_card", actions: [] };
  /** @type {CardAction[]} */
  const actions = [];
  const label = (r) => (r.label == null ? null : safeText(r.label) || null);
  const same = (r) => liveUrl !== null && String(r.url ?? "").trim() === liveUrl;
  const mine = rows.filter(same);
  if (liveUrl === null) actions.push({ do: "make_url", kind: "this_url", id: null, label: null, status: null });
  if (!mine.length) actions.push({ do: "add", kind: "this_url", id: null, label: CARD_LABEL, status: null });
  else if (!mine.some((r) => r.status === "active")) {
    const r = mine[0];
    actions.push({ do: "switch_on", kind: "this_url", id: r.id, label: label(r), status: r.status, to: "active" });
  }
  for (const r of rows) {
    if (same(r) || r.status === "disabled") continue;
    const owner = ownerOf(r.url);
    const kind = owner === null ? "other" : owner === tag ? "old_url" : "other_client_url";
    actions.push({ do: "switch_off", kind, id: r.id, label: label(r), status: r.status, to: "disabled" });
  }
  return { state: actions.length ? "would_change" : "ok", actions };
}

/**
 * A held client's put-back. Pure.
 *   - Each URL the job switched off that is not this database's (kind
 *     "other": Clay's and the like) and is still on the card, still off and
 *     not marked dead by the scraper app ("Clay 404" or "Clay 410") is switched
 *     back on to its status before. Its note may be gone: the scraper app
 *     clears last_error when a forward that was already on its way goes
 *     through, so the note is not required. An old URL of ours never comes
 *     back: it answers 404.
 *   - This database's URL is then switched off, but only when the card will
 *     have another active URL (one coming back as active, or one already on):
 *     otherwise the card would be left with nothing to send to, and it is left
 *     as it is.
 * `keep` is the entries still worth keeping: those whose row is still on the
 * card, still off and not dead (switched back on or not); entries for rows
 * gone, dead or switched on by someone else are dropped.
 *
 * @param {{ rows: Array<{ id: string, url: string, label: string | null, status: string, last_error?: string | null }>,
 *           entries: Array<{ id: string, kind?: string, label?: string | null, status_before?: string }>, liveUrl: string | null }} p
 * @returns {{ actions: CardAction[], keep: string[], ownStays: boolean }}
 *   ownStays: this database's URL is left on because nothing else would be active
 */
export function planRestore({ rows, entries, liveUrl }) {
  /** @type {CardAction[]} */
  const actions = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const keep = [];
  const label = (r) => (r.label == null ? null : safeText(r.label) || null);
  const isOwn = (r) => liveUrl !== null && String(r.url ?? "").trim() === liveUrl;
  // One entry a row, the latest: a row switched off twice (the scraper app marked it full in between) comes back once.
  const latest = new Map();
  for (const e of entries) if (e && e.id) latest.set(e.id, e);
  for (const e of latest.values()) {
    const r = byId.get(e.id);
    if (!r || r.status !== "disabled" || DEAD_MARK.test(String(r.last_error ?? ""))) continue;
    keep.push(r.id);
    if ((e.kind ?? "other") !== "other") continue;
    const to = e.status_before === "full" ? "full" : "active";
    actions.push({ do: "switch_on", kind: "other", id: r.id, label: label(r), status: "disabled", to });
  }
  const backOn = actions.some((a) => a.to === "active");
  // Another active URL counts only when it is not this database's: one of ours for another client is refused by
  // name, and an old one answers 404, so neither is somewhere for the client's places to go.
  const othersOn = rows.some((r) => !isOwn(r) && r.status === "active" && tokenOf(r.url) === null);
  const own = rows.filter((r) => isOwn(r) && r.status !== "disabled");
  const ownStays = own.length > 0 && !backOn && !othersOn;
  if (!ownStays) {
    for (const r of own) actions.push({ do: "switch_off", kind: "this_url", id: r.id, label: label(r), status: r.status, to: "disabled" });
  }
  return { actions, keep, ownStays };
}

/** A plan in words, for the Clay tab: "add it to the card, switch off 2 other URLs". */
export function planText(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const n = (k, kind) => list.filter((a) => a.do === k && (kind === undefined || (kind === "this" ? a.kind === "this_url" : a.kind !== "this_url"))).length;
  const off = n("switch_off", "others");
  const back = n("switch_on", "others");
  const parts = [
    n("make_url") ? "make the URL" : null,
    n("add") ? "add it to the card" : null,
    n("switch_on", "this") ? "switch it back on" : null,
    back ? `switch ${back} URL${back === 1 ? "" : "s"} back on` : null,
    off ? `switch off ${off} other URL${off === 1 ? "" : "s"}` : null,
    n("switch_off", "this") ? "switch this URL off" : null,
  ].filter(Boolean);
  return parts.join(", ");
}

/**
 * Starts a run when one is due, under a transaction lock. Not due while a run
 * of any mode started in the last RUN_LEASE_MINUTES is still going, or when a
 * run of this mode started in the last every_minutes and after the setting
 * was last saved. So a change of the switch or of its client lists is run at
 * the next look. Returns the run's id, or null when not due.
 */
async function startRun(pool, mode, everyMinutes) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('enrich-scraper-cards-run'))`);
    const { rows } = await c.query(
      `INSERT INTO enrich_scraper_card_runs (mode)
       SELECT $1
        WHERE NOT EXISTS (SELECT 1 FROM enrich_scraper_card_runs
                           WHERE mode = $1 AND started_at > now() - make_interval(mins => $2::int)
                             AND started_at >= coalesce((SELECT updated_at FROM enrich_settings WHERE key = 'scraper_cards'), '-infinity'::timestamptz))
          AND NOT EXISTS (SELECT 1 FROM enrich_scraper_card_runs
                           WHERE finished_at IS NULL AND started_at > now() - make_interval(mins => $3::int))
       RETURNING id`,
      [mode, everyMinutes, RUN_LEASE_MINUTES]
    );
    await c.query("COMMIT");
    return rows[0]?.id ?? null;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const sameList = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());

/**
 * Should the run go on? Read from the database, not a cache: null when the job
 * is still on in this mode with the same client lists, else why it stops.
 */
async function stillOn(pool, mode, run) {
  const { rows } = await pool.query(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`);
  const s = scraperCardsFrom(rows[0]?.value);
  if (!s.enabled || s.mode !== mode) return `stopped: the job was switched off or out of ${mode === "apply" ? "apply" : "dry run"}`;
  if (!sameList(s.tags, run.tags) || !sameList(s.hold_tags, run.hold_tags)) return "stopped: the client lists changed, and the next run uses the new ones";
  return null;
}

/**
 * Makes a client's inbound URL and its three pipeline tables, as the Clay
 * tab's Create does, under the same per-client lock, in one transaction with
 * its audit line. Returns the token, or null when the client has a live URL by
 * now. Throws what ensurePipelineTables throws (Clay originals not loaded, a
 * retired table), with nothing written.
 */
async function makeUrl(pool, tag) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('enrich-pipeline-tables:' || $1))`, [tag]);
    const { rows: live } = await c.query(
      `SELECT 1 FROM enrich_inbound_urls WHERE client_tag = $1 AND target = 'companies' AND revoked_at IS NULL`,
      [tag]
    );
    if (live.length) {
      await c.query("ROLLBACK");
      return null;
    }
    await ensurePipelineTables(c, tag);
    const token = randomBytes(32).toString("base64url");
    await c.query(`INSERT INTO enrich_inbound_urls (client_tag, target, token) VALUES ($1, 'companies', $2)`, [tag, token]);
    await c.query(`INSERT INTO audit_logs (action, details) VALUES ('enrich_inbound_url', $1)`, [
      `Inbound URL created for ${tag} by the scraper cards job`,
    ]);
    await c.query("COMMIT");
    return token;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Writes a client's card as the run left it. switched_off entries are added to
 * the ones kept before, or replace them (a held client's put-back).
 */
async function recordCard(pool, tag, { cardId = null, state, note = null, actions = [], switchedOff = [], replaceSwitchedOff = false, changed = false, error = null }) {
  await pool.query(
    `INSERT INTO enrich_scraper_cards (client_tag, scraper_client_id, state, note, plan, switched_off, checked_at, changed_at, last_error)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, now(), CASE WHEN $7 THEN now() END, $8)
     ON CONFLICT (client_tag) DO UPDATE SET
       scraper_client_id = coalesce(EXCLUDED.scraper_client_id, enrich_scraper_cards.scraper_client_id),
       state = EXCLUDED.state,
       note = EXCLUDED.note,
       plan = EXCLUDED.plan,
       switched_off = CASE WHEN $9 THEN EXCLUDED.switched_off ELSE enrich_scraper_cards.switched_off || EXCLUDED.switched_off END,
       checked_at = now(),
       changed_at = CASE WHEN $7 THEN now() ELSE enrich_scraper_cards.changed_at END,
       last_error = EXCLUDED.last_error`,
    [tag, cardId, state, note, JSON.stringify(actions), JSON.stringify(switchedOff), changed, error, replaceSwitchedOff]
  );
}

const audit = (pool, details) => pool.query(`INSERT INTO audit_logs (action, details) VALUES ('scraper_card', $1)`, [details]);
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * One run of the job, when it is on, configured and due (see the header).
 * Never throws for one client's trouble: that client is recorded as error (or
 * no_url) and the run goes on. A failure to read the scraper app ends the run
 * with nothing changed.
 *
 * @param {import("pg").Pool} pool
 * @param {{ settings: { scraper_cards: import("./settings.mjs").ScraperCards },
 *           env: Record<string, string | undefined>, log?: (s: string) => void, api?: ReturnType<typeof scraperApi>,
 *           fetchImpl?: typeof fetch, probe?: (url: string, tag: string) => Promise<{ ok: boolean, why: string | null }>,
 *           shouldStop?: () => boolean, onlyTags?: string[] | null }} o
 *   probe: the Test of a client's URL (probeUrl by default); onlyTags: look at these clients only (the tests); the worker passes none
 */
export async function runScraperCards(pool, { settings, env, log = () => {}, api: given = null, fetchImpl, probe = null, shouldStop = () => false, onlyTags = null }) {
  const s = settings?.scraper_cards;
  if (!s?.enabled) return { idle: "off" };
  const cfg = cardsConfig(env);
  if (cfg.missing.length) return { idle: "config", missing: cfg.missing };
  const mode = s.mode === "apply" ? "apply" : "dry_run";
  const apply = mode === "apply";
  const runId = await startRun(pool, mode, s.every_minutes);
  if (runId === null) return { idle: "not_due" };
  const test = probe ?? ((url, tag) => probeUrl(url, tag, { fetchImpl }));

  const counts = { urls_made: 0, cards_ok: 0, cards_changed: 0, urls_added: 0, urls_switched_off: 0, cards_held: 0, no_card: 0, skipped: 0, errors: 0 };
  const notes = [];
  try {
    const scraper = given ?? scraperApi({ base: /** @type {string} */ (cfg.base), key: /** @type {string} */ (cfg.key), fetchImpl });
    // The scraper app first: a run that can't read it changes nothing here either.
    const cards = await scraper.clients();
    const hooks = await scraper.webhooks();
    const bySlug = new Map(cards.map((c) => [String(c.slug ?? "").trim().toLowerCase(), c]));
    const rowsOf = new Map();
    for (const h of hooks) {
      if (!rowsOf.has(h.client_id)) rowsOf.set(h.client_id, []);
      rowsOf.get(h.client_id).push(h);
    }

    const { rows: clients } = await pool.query(`SELECT tag, status FROM client_tags ORDER BY tag`);
    const { rows: urls } = await pool.query(
      `SELECT client_tag, token, revoked_at IS NULL AS live, replaced_by IS NOT NULL AS replaced, created_at
         FROM enrich_inbound_urls WHERE target = 'companies' ORDER BY created_at`
    );
    const { rows: records } = await pool.query(`SELECT client_tag, state, plan, switched_off FROM enrich_scraper_cards`);
    const byTag = new Map(clients.map((c) => [String(c.tag).toUpperCase(), c]));
    const ownerByToken = new Map(urls.map((u) => [u.token, u.client_tag]));
    const liveToken = new Map(urls.filter((u) => u.live).map((u) => [u.client_tag, u.token]));
    const newest = new Map();
    for (const u of urls) newest.set(u.client_tag, u); // ordered by created_at, so the last one wins
    const recordOf = new Map(records.map((r) => [r.client_tag, r]));
    const entriesOf = (tag) => {
      const list = recordOf.get(tag)?.switched_off;
      return Array.isArray(list) ? list : [];
    };
    const ownerOf = (url) => {
      const t = tokenOf(url);
      return t ? ownerByToken.get(t) ?? null : null;
    };
    const strangers = cards.filter((c) => !byTag.has(String(c.slug ?? "").trim().toUpperCase())).length;
    if (strangers) notes.push(`${plural(strangers, "scraper app client")} not in the client list, left alone`);

    /** Adds entries to a client's switched_off at once, so the undo list never waits for the end of a card. */
    const addOff = (tag, list) =>
      list.length ? pool.query(`UPDATE enrich_scraper_cards SET switched_off = switched_off || $2::jsonb WHERE client_tag = $1`, [tag, JSON.stringify(list)]) : null;
    /**
     * A card a run left half done ('applying', or 'error' after a change part way): the URLs its plan switched off
     * that are off now and not yet in the undo list go into it, so a hold can still put them back. Run before any
     * new record of the client, in every mode: it changes nothing on a card, only fills in the undo list.
     */
    const recover = async (tag, rows, entries) => {
      const rec = recordOf.get(tag);
      if (!rec || (rec.state !== "applying" && rec.state !== "error") || !Array.isArray(rec.plan)) return entries;
      rec.state = "recovered"; // once a run
      const have = new Set(entries.map((e) => e.id));
      const byId = new Map(rows.map((r) => [r.id, r]));
      const found = rec.plan
        .filter((x) => x?.do === "switch_off" && x.kind !== "this_url" && x.id && !have.has(x.id) && byId.get(x.id)?.status === "disabled")
        .map((x) => ({ id: x.id, kind: x.kind, label: x.label ?? null, status_before: x.status, at: new Date().toISOString(), recovered: true }));
      await addOff(tag, found);
      return [...entries, ...found];
    };

    const only = Array.isArray(onlyTags) ? new Set(onlyTags.map((t) => String(t).trim().toUpperCase())) : null;
    const pilot = s.tags?.length ? new Set(s.tags) : null;
    const held = new Set(s.hold_tags ?? []);
    for (const client of clients) {
      const tag = String(client.tag);
      if (only && !only.has(tag.toUpperCase())) continue;
      if (pilot && !pilot.has(tag) && !held.has(tag)) continue;
      if (shouldStop()) {
        notes.push("stopped early: the worker is shutting down");
        break;
      }
      const stop = await stillOn(pool, mode, s);
      if (stop) {
        notes.push(stop);
        break;
      }
      const card = bySlug.get(tag.toLowerCase()) ?? null;
      const cardId = card?.id ?? null;
      try {
        const live = liveToken.get(tag) ?? null;
        const liveUrl = live === null ? null : intakeUrl(cfg.origin, live);

        // A held client (whatever its status): put back as the job found it, then left alone.
        if (held.has(tag)) {
          counts.cards_held++;
          if (!card) {
            await recordCard(pool, tag, { state: "held", note: "Held: it has no card in the scraper app." });
            continue;
          }
          const rows = apply ? await scraper.webhooksOf(card.id) : rowsOf.get(card.id) ?? [];
          const entries = await recover(tag, rows, entriesOf(tag));
          const back = planRestore({ rows, entries, liveUrl });
          const stays = back.ownStays ? " This URL stays on: nothing else on the card would be on." : "";
          if (!back.actions.length) {
            await recordCard(pool, tag, { cardId, state: "held", note: `Held: the job leaves its card as it is.${stays}` });
            continue;
          }
          if (!apply) {
            await recordCard(pool, tag, { cardId, state: "held", note: `Held (dry run): its card would be put back when the job is on Apply.${stays}`, actions: back.actions });
            continue;
          }
          await recordCard(pool, tag, { cardId, state: "applying", note: "Putting its card back (held).", actions: back.actions });
          const done = [];
          let error = null;
          try {
            for (const a of back.actions) {
              await scraper.setStatus(/** @type {string} */ (a.id), /** @type {string} */ (a.to), a.do === "switch_off" ? HELD_NOTE : null);
              done.push(a);
            }
          } catch (e) {
            error = safeText(e?.message ?? e);
          }
          const restored = new Set(done.filter((a) => a.do === "switch_on").map((a) => a.id));
          const keep = new Set(back.keep);
          const remaining = entries.filter((e) => keep.has(e.id) && (e.kind ?? "other") === "other" && !restored.has(e.id));
          if (done.length) {
            const on = restored.size;
            const ownOff = done.some((a) => a.do === "switch_off");
            await audit(pool, `Scraper card for ${tag} put back (held): ${[on ? `${plural(on, "URL")} switched on again` : null, ownOff ? "database URL switched off" : null].filter(Boolean).join(", ")}${error ? ` (stopped: ${error})` : ""}`);
          }
          if (error) counts.errors++;
          await recordCard(pool, tag, {
            cardId,
            state: error ? "error" : "held",
            note: error ? null : `Held: its card was put back as the job found it.${stays}`,
            actions: done,
            switchedOff: remaining,
            replaceSwitchedOff: true,
            changed: done.length > 0,
            error,
          });
          continue;
        }

        // Whatever follows rewrites the client's record: a half-done change is filed in the undo list first.
        if (card) await recover(tag, rowsOf.get(card.id) ?? [], entriesOf(tag));

        // Churned, or no status: left alone.
        const why = leftAlone(client);
        if (why) {
          counts.skipped++;
          if (isChurned(client)) {
            // Only a record already there is updated: churned clients are many, and most never had a card.
            await pool.query(
              `UPDATE enrich_scraper_cards SET state = 'skipped', note = $2, plan = '[]', checked_at = now(), last_error = NULL WHERE client_tag = $1`,
              [tag, why]
            );
          } else {
            await recordCard(pool, tag, { cardId, state: "skipped", note: why });
          }
          continue;
        }

        // A URL a person revoked stays revoked until someone makes a new one.
        const last = newest.get(tag);
        if (live === null && last && !last.live && !last.replaced) {
          counts.skipped++;
          await recordCard(pool, tag, { cardId, state: "skipped", note: "Its URL was revoked on the Clay tab: Create a new one there to bring it back." });
          continue;
        }
        if (!card) {
          counts.no_card++;
          await recordCard(pool, tag, { state: "no_card", note: live === null ? "Its URL is made once its card is in the scraper app." : null });
          continue;
        }

        let token = live;
        if (token === null && apply) {
          try {
            token = await makeUrl(pool, tag);
            if (token === null) {
              const { rows } = await pool.query(
                `SELECT token FROM enrich_inbound_urls WHERE client_tag = $1 AND target = 'companies' AND revoked_at IS NULL`,
                [tag]
              );
              token = rows[0]?.token ?? null;
            } else {
              counts.urls_made++;
              ownerByToken.set(token, tag);
            }
          } catch (e) {
            counts.errors++;
            await recordCard(pool, tag, { cardId, state: "no_url", error: `The URL could not be made: ${safeText(e?.message ?? e)}` });
            continue;
          }
          if (token === null) {
            counts.errors++;
            await recordCard(pool, tag, { cardId, state: "no_url", error: "The URL could not be made." });
            continue;
          }
        } else if (token === null) {
          counts.urls_made++; // a dry run counts the URL it would make
        }
        const url = token === null ? null : intakeUrl(cfg.origin, token);
        // Apply plans from the card as it is now, not as the run's first read saw it.
        const rows = apply ? await scraper.webhooksOf(card.id) : rowsOf.get(card.id) ?? [];
        await recover(tag, rows, entriesOf(tag));
        const plan = planCard({ tag, card, rows, liveUrl: url, ownerOf });
        if (plan.state === "ok") {
          counts.cards_ok++;
          await recordCard(pool, tag, { cardId, state: "ok" });
          continue;
        }
        const adds = plan.actions.filter((a) => a.do === "add" || a.do === "switch_on");
        const offs = plan.actions.filter((a) => a.do === "switch_off");
        if (!apply) {
          counts.cards_changed++;
          counts.urls_added += adds.length;
          counts.urls_switched_off += offs.length;
          await recordCard(pool, tag, { cardId, state: "would_change", actions: plan.actions });
          continue;
        }

        // Apply. First the URL must answer its Test for this client: nothing on the card changes otherwise.
        const tested = await test(/** @type {string} */ (url), tag);
        if (!tested.ok) {
          counts.errors++;
          await recordCard(pool, tag, { cardId, state: "error", actions: plan.actions, error: `Nothing was changed: the URL failed ${safeText(tested.why ?? "its Test")}.` });
          continue;
        }
        // The plan is kept before the first change, so a run cut off half way still shows what it meant to do.
        await recordCard(pool, tag, { cardId, state: "applying", actions: plan.actions });
        const done = [];
        let off = 0;
        let error = null;
        try {
          for (const a of adds) {
            if (a.do === "add") {
              const row = await scraper.addWebhook({ clientId: card.id, url: /** @type {string} */ (url), label: CARD_LABEL });
              done.push({ ...a, id: row?.id ?? null });
            } else {
              await scraper.setStatus(/** @type {string} */ (a.id), "active", null);
              done.push(a);
            }
            counts.urls_added++;
          }
          for (const a of offs) {
            await scraper.setStatus(/** @type {string} */ (a.id), "disabled", OFF_NOTE);
            done.push(a);
            off++;
            counts.urls_switched_off++;
            // Into the undo list at once: a run cut off after this still leaves it to put back.
            await addOff(tag, [{ id: a.id, kind: a.kind, label: a.label, status_before: a.status, at: new Date().toISOString() }]);
          }
        } catch (e) {
          error = safeText(e?.message ?? e);
        }
        if (done.length) {
          counts.cards_changed++;
          const added = done.some((a) => a.do === "add" || a.do === "switch_on");
          await audit(pool, `Scraper card for ${tag}: ${[added ? "database URL added" : null, off ? `${off} other URL${off === 1 ? "" : "s"} switched off` : null].filter(Boolean).join(", ")}${error ? ` (stopped: ${error})` : ""}`);
        }
        if (error) counts.errors++;
        await recordCard(pool, tag, { cardId, state: error ? "error" : "changed", actions: done, changed: done.length > 0, error });
      } catch (e) {
        counts.errors++;
        await recordCard(pool, tag, { cardId, state: "error", error: safeText(e?.message ?? e) }).catch(() => {});
      }
    }
  } catch (e) {
    counts.errors++;
    notes.push(`nothing more was done: ${safeText(e?.message ?? e)}`);
  } finally {
    await pool
      .query(
        `UPDATE enrich_scraper_card_runs SET finished_at = now(), urls_made = $2, cards_ok = $3, cards_changed = $4, urls_added = $5,
                urls_switched_off = $6, cards_held = $7, no_card = $8, skipped = $9, errors = $10, note = $11 WHERE id = $1`,
        [runId, counts.urls_made, counts.cards_ok, counts.cards_changed, counts.urls_added, counts.urls_switched_off, counts.cards_held,
          counts.no_card, counts.skipped, counts.errors, notes.length ? notes.join("; ").slice(0, 500) : null]
      )
      .catch((e) => log(`scraper cards: the run's counts could not be written (${safeText(e?.message)})`));
  }
  return { mode, runId, ...counts, note: notes.join("; ") || null };
}
