// Run 2's companies: which of a client's Companies (pipeline) rows "Find
// People from LinkedIn (Clay): at its companies" asks Clay about, and how many
// are left out and why. Read only: nothing here writes, so the probe can
// import it by path on a read-only session. A run-2 Start and the Find People
// sheet's plan read it (start.mjs atCompaniesPlan, who "companies" on the Clay
// tab), and so do the one pull's plan and its run 2 (scripts/lib/client-runs/
// pull.mjs, advance.mjs); lead runs never ask run 2.
//
// A company row is counted (passing) when its summary (enrich_companies, in
// the client's companies_v2 table) passes the client's rules (passes: the
// Master Filter, C#17), is not on the never-contact list, its outcome is
// neither "Error" nor "Waiting for a key" (nor its row in error), and its
// office is inside the area (its in_area cell). A passing row is then left
// out under the first of these that applies, and asked about only when none
// does:
//   firstPass  its own first pass is not done: the row is queued, running,
//              held or waiting, or the database check (held_people) has not
//              answered. Asked in a later pull.
//   noDomain   no domain (the summary's: use_domain, else the domain input).
//              Clay's company filter can't reach it.
//   goodLead   a good person lead already: held_people counted someone (a
//              lead at this company name and state); a People row under it
//              with a usable email or waiting for Enrichley (enrich_contacts);
//              a People row at its domain with "Approved email", "Already in
//              the database" or "Waiting for Enrichley" (the AI Ark tab's
//              copies have no company_row); or an AI Ark tab person at its
//              domain "Ready to add" or "Already in the database". A general
//              inbox we hold does not count: this is about people.
//   inWork     a People row under it still held, queued, running or waiting.
//   overlap    another run has it: its row is stamped by an open client run
//              other than `runId` (enrich_rows.client_run_id), an open AI Ark
//              people run holds it (queued, running or looked), or an open
//              Clay pull is asking about it (its asks row's last pull).
//   recent     its asks row (clay_company_asks, this mode's: a demo ask never
//              blocks a live one) settled within recheckDays, or has had every
//              role of its round asked and is not settled yet (the worker's
//              sweep, asks.mjs, settles it once its people have been worked).
//   blocked    its host can't be asked (hostProblem: not a domain, an IP, a
//              directory or link page, a website builder, or a subdomain: a
//              host that is not its own registrable domain, by the public
//              suffix list, tldts), or its name, industry or description holds
//              one of the pull's excluded keywords (companyKeywordHit, as the
//              People row's rule_match would after the person was paid for).
//   shared     its registrable domain is held by 2 or more of the client's
//              Companies rows (every row, qualifying or not, with a summary or
//              still in its first pass): a parent, a franchise or a portal.
//   ready      the rest. resuming: those still "asking", which come back with
//              their next role; the others start a round (never asked, or
//              settled more than recheckDays ago).
// Order: resuming first, then the rest, lowest row id first.
//
// Domains are compared by registrable domain: a People row's or an AI Ark tab
// row's domain counts at every parent of its host, and so does each Companies
// row's for the shared count, so a host that is its own registrable domain
// (the only kind asked about) meets all of them.
//
// One read-only statement, through enrich_cells' primary key and
// enrich_cells_filter_idx (122), never a scan of enrich_cells or leads, under
// a 5 s statement timeout of its own: past it, nothing is counted (null). A
// savepoint keeps it inside the caller's transaction and puts the caller's
// timeout back after it; given a pool, or a client outside a transaction, it
// runs in a read-only transaction of its own. The pass after it, here, holds
// the host checks (tldts) and the keywords.
//
// Plain JavaScript: the worker, the routes and the tests share it.

import { parse } from "tldts";
import { linkedinSettingsFor } from "../aiark/linkedin-settings.mjs";
import { companyKeywordHit } from "../enrich/client-checks.mjs";
import { DIRECTORY_BLOCKLIST } from "../enrich/company-template.mjs";
import { companyDomainProblem } from "../enrich/domain.mjs";
import { normTag } from "../enrich/settings.mjs";

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 *
 * One company run 2 may ask about.
 *   row_id      the Companies (pipeline) row
 *   domain      the domain Clay is sent: the summary's, its own registrable domain
 *   company     its name (for matching a person back by name)
 *   resuming    still "asking" from an earlier pull: it comes back with its next role
 *   roles_done  the roles of its round asked so far, in the client's order (none for a new round)
 *   role        the role it is asked next: the first of `roles` not done, when `roles` was given; else null
 * @typedef {{ row_id: number, domain: string, company: string | null, resuming: boolean, roles_done: string[], role: string | null }} AtCompany
 *
 * The passing rows, each under the first reason that left it out, or ready; resuming is part of ready.
 * @typedef {{ passing: number, firstPass: number, noDomain: number, goodLead: number, inWork: number, overlap: number,
 *             recent: number, blocked: number, shared: number, ready: number, resuming: number }} AtCompaniesCounts
 *
 * @typedef {{ tag: string, demo?: boolean, recheckDays?: number, limit?: number | null, runId?: string | null,
 *             keywords?: string[] | null, roles?: string[] | null, timeoutMs?: number }} AtCompaniesOpts
 *   tag          the client
 *   demo         a demo pull's asks (the stand-in's), else a live pull's
 *   recheckDays  days after a company settles before it is asked again (clay_search.at_companies.recheck_days)
 *   limit        at most this many companies are listed (null: all); the counts are always of all
 *   runId        the client run asking (client_runs.id): its own rows are never another run's
 *   keywords     the pull's excluded keywords; left out, the client's people keywords (the union a people pull keeps)
 *   roles        the client's roles in order (role keys), to name each company's next role
 *   timeoutMs    the statement's own timeout (5 s; tests use a shorter one)
 */

/** How long the statement may run before it answers "not counted" (null). */
export const AT_COMPANIES_TIMEOUT_MS = 5_000;

/** The days before a settled company is asked again, when the setting isn't given (clay_search.at_companies). */
const RECHECK_DAYS = 90;

/** The reasons a passing row is left out, in the order they are tried. */
export const AT_COMPANIES_REASONS = Object.freeze(["firstPass", "noDomain", "goodLead", "inWork", "overlap", "recent", "blocked", "shared"]);

/**
 * Website builders and other shared hosts, by registrable domain: a site
 * there is the platform's, never the business's own domain (fix 1: the
 * generic hosts of the design's q13.sql, beside DIRECTORY_BLOCKLIST and the
 * link pages of companyDomainProblem).
 */
export const WEBSITE_BUILDERS = Object.freeze([
  "wixsite.com", "wix.com", "squarespace.com", "godaddysites.com", "weebly.com", "wordpress.com", "blogspot.com",
  "myshopify.com", "webflow.io", "ueniweb.com", "site123.me", "jimdosite.com", "business.site", "square.site", "carrd.co",
  "g.page", "fb.com",
]);
const DIRECTORIES = new Set(DIRECTORY_BLOCKLIST);
const BUILDERS = new Set(WEBSITE_BUILDERS);

/**
 * Is the host, or one of its parent domains, on the list?
 *
 * @param {string} host
 * @param {Set<string>} list
 */
function onList(host, list) {
  for (let h = host; h; h = h.includes(".") ? h.slice(h.indexOf(".") + 1) : "") {
    if (list.has(h)) return true;
  }
  return false;
}

/**
 * Why a company's host can't be sent to Clay's company filter, or null when
 * it can: not_a_domain (nothing the public suffix list reads as a domain), ip,
 * directory (DIRECTORY_BLOCKLIST, or a page under it), builder
 * (WEBSITE_BUILDERS), link_page (companyDomainProblem), or subdomain (its
 * registrable domain is not the host: agents.example-brand.com).
 *
 * @param {unknown} host  a bare domain (enrich_companies.domain)
 * @returns {"not_a_domain" | "ip" | "directory" | "builder" | "link_page" | "subdomain" | null}
 */
export function hostProblem(host) {
  const h = typeof host === "string" ? host.trim().toLowerCase() : "";
  if (!h) return "not_a_domain";
  const p = parse(h);
  if (p.isIp) return "ip";
  if (!p.domain) return "not_a_domain";
  if (onList(h, DIRECTORIES) || DIRECTORIES.has(p.domain)) return "directory";
  if (onList(h, BUILDERS) || BUILDERS.has(p.domain)) return "builder";
  if (companyDomainProblem(h)) return "link_page";
  if (p.domain !== h) return "subdomain";
  return null;
}

// A text naming a web address, reduced the way bareDomain (../enrich/domain.mjs)
// reduces it: lower case, no scheme, no user, nothing after the host, no port,
// no trailing dot, no "www."; HOST_OK then says whether what is left is a host.
const HOST_OF = (/** @type {string} */ v) =>
  `regexp_replace(regexp_replace(regexp_replace(substring(regexp_replace(regexp_replace(regexp_replace(lower(${v}), '^[[:space:]]+', ''), ` +
  `'^[a-z][a-z0-9+.-]*://', ''), '^[^/@]*@', '') from '^[^/?#[:space:]]*'), ':[0-9]+$', ''), '\\.+$', ''), '^www[0-9]?\\.', '')`;
const HOST_OK = (/** @type {string} */ h) => `${h} ~ '^[a-z0-9-]+(\\.[a-z0-9-]+)+$'`;
/** A host and each of its parent domains (not the last label alone): "a.b.example" gives itself and "b.example". */
const PARENTS = (/** @type {string} */ from) => `
    SELECT array_to_string(x.parts[i:], '.') AS sfx
      FROM (SELECT string_to_array(y.h, '.') AS parts FROM (SELECT ${HOST_OF("raw")} AS h FROM ${from}) y WHERE ${HOST_OK("y.h")}) x
      CROSS JOIN LATERAL generate_series(1, cardinality(x.parts) - 1) i`;

/**
 * The statement: every passing row of the client's Companies (pipeline)
 * table, with the first reason the database gives for leaving it out (null:
 * none, the host checks and the keywords are next), how many of the client's
 * rows hold its domain or a subdomain of it, its asks row, and, for a row with
 * no reason, its name, industry and description. $1 the client's tag, $2 demo,
 * $3 recheckDays, $4 the client run asking (uuid or null).
 *
 * Each cell of a row is read by enrich_cells' primary key (row_id,
 * column_key); a whole column of the People or AI Ark tab tables through
 * enrich_cells_filter_idx (table_id, column_key, status, row_id). Exported for
 * the EXPLAIN check (test-clay part P9).
 */
export const AT_COMPANIES_SQL = `
  WITH tb AS (
    SELECT (SELECT t.id FROM enrich_tables t WHERE t.client_tag = $1 AND t.kind = 'companies' AND t.template = 'companies_v2' ORDER BY t.created_at LIMIT 1) AS co,
           (SELECT t.id FROM enrich_tables t WHERE t.client_tag = $1 AND t.kind = 'people' AND t.template = 'people_v1' ORDER BY t.created_at LIMIT 1) AS pe,
           (SELECT coalesce(array_agg(t.id), '{}'::uuid[]) FROM enrich_tables t WHERE t.client_tag = $1 AND t.kind = 'ai_ark') AS ak
  ),
  -- The passing rows: the summary's rules, and the office inside the area (the in_area cell). Materialized here and
  -- below, so each row's cells are read once (an inlined CTE repeats a cell's lookup at every use).
  base AS MATERIALIZED (
    SELECT e.row_id, e.domain, e.company, e.industry, r.run_status, r.client_run_id,
           -- held_people's count (D11, D28): a number, or null when the check has not answered.
           (SELECT CASE WHEN jsonb_typeof(h.value -> 'count') = 'number' THEN (h.value ->> 'count')::numeric WHEN h.status = 'empty' THEN 0 END
              FROM enrich_cells h WHERE h.row_id = e.row_id AND h.column_key = 'held_people' AND h.status IN ('done', 'empty')) AS held
      FROM enrich_companies e
      JOIN enrich_rows r ON r.id = e.row_id
     WHERE e.client_tag = $1 AND e.table_id = (SELECT co FROM tb)
       AND coalesce(e.passes, false) AND NOT e.never_contact
       AND e.outcome NOT IN ('Error', 'Waiting for a key') AND r.run_status <> 'error'
       AND (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'in_area' AND c.status = 'done') = 'true'
  ),
  -- The company rows with a People row still in work under them (its company_row input; a row with none gives a null,
  -- which matches no company).
  in_work AS MATERIALIZED (
    SELECT DISTINCT (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = p.id AND c.column_key = 'company_row' AND c.status = 'done') AS company_row
      FROM enrich_rows p
     WHERE p.table_id = (SELECT pe FROM tb) AND p.run_status IN ('held', 'queued', 'running', 'waiting')
  ),
  -- Where a good person lead is: People rows (under a company row or not) by their use_domain, and the AI Ark tab's
  -- people by their company's domain.
  good AS MATERIALIZED (
    SELECT (SELECT d.value #>> '{}' FROM enrich_cells d WHERE d.row_id = o.row_id AND d.column_key = 'use_domain' AND d.status = 'done') AS raw
      FROM enrich_cells o
     WHERE o.table_id = (SELECT pe FROM tb) AND o.column_key = 'person_outcome' AND o.status = 'done'
       AND o.value #>> '{}' IN ('Approved email', 'Already in the database', 'Waiting for Enrichley')
    UNION ALL
    SELECT (SELECT d.value #>> '{}' FROM enrich_cells d WHERE d.row_id = o.row_id AND d.column_key = 'domain' AND d.status = 'done')
      FROM enrich_cells o
     WHERE o.table_id = ANY ((SELECT ak FROM tb)::uuid[]) AND o.column_key = 'outcome' AND o.status = 'done'
       AND o.value #>> '{}' IN ('Ready to add', 'Already in the database')
  ),
  good_sfx AS (SELECT DISTINCT g.sfx FROM (${PARENTS("good")}) g),
  -- Every host of the client's Companies rows: the summary's domain, else (a row still in its first pass) its domain input.
  hosts AS MATERIALIZED (
    SELECT e.domain AS raw FROM enrich_companies e WHERE e.client_tag = $1 AND e.table_id = (SELECT co FROM tb)
    UNION ALL
    SELECT (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'domain' AND c.status = 'done')
      FROM enrich_rows r
     WHERE r.table_id = (SELECT co FROM tb) AND NOT EXISTS (SELECT 1 FROM enrich_companies e WHERE e.row_id = r.id)
  ),
  host_rows AS (SELECT h.sfx, count(*)::int AS n FROM (${PARENTS("hosts")}) h GROUP BY h.sfx),
  -- Each passing row's first reason, worked out once (each use of an inlined one would work it out again).
  judged AS MATERIALIZED (
    SELECT b.row_id, b.domain, b.company, b.industry, hr.n AS host_rows, a.state AS ask_state, a.roles_done, CASE
      WHEN b.run_status IN ('queued', 'running', 'held', 'waiting') OR b.held IS NULL THEN 'firstPass'
      WHEN b.domain IS NULL OR b.domain = '' THEN 'noDomain'
      WHEN b.held > 0 OR g.sfx IS NOT NULL OR gp.found IS TRUE THEN 'goodLead'
      WHEN w.company_row IS NOT NULL THEN 'inWork'
      WHEN (b.client_run_id IS NOT NULL AND b.client_run_id IS DISTINCT FROM $4::uuid
            AND EXISTS (SELECT 1 FROM client_runs cr WHERE cr.id = b.client_run_id AND cr.status IN ('queued', 'running', 'waiting', 'finishing')))
        OR EXISTS (SELECT 1 FROM aiark_people_run_companies rc JOIN aiark_people_runs pr ON pr.id = rc.run_id
                    WHERE rc.company_row_id = b.row_id AND pr.status IN ('queued', 'running', 'looked'))
        -- IS NOT DISTINCT FROM: false, never null, with no asks row, so the pull is looked up only for an asking company.
        OR (a.state IS NOT DISTINCT FROM 'asking'
            AND EXISTS (SELECT 1 FROM clay_runs q WHERE q.id = a.last_run_id AND q.status IN ('queued', 'running'))) THEN 'overlap'
      WHEN (a.state = 'settled' AND a.settled_at > now() - make_interval(days => $3::int))
        OR (a.state = 'asking' AND cardinality(a.roles_done) >= a.roles_total) THEN 'recent'
    END AS reason
      FROM base b
      -- Its asks row of this mode, by the primary key (company_row_id, demo): LIMIT 1 keeps it one lookup a row, whatever
      -- the table's size, and the row id alone names the client's row (no client_tag here, so no other index fits).
      LEFT JOIN LATERAL (SELECT x.state, x.roles_done, x.roles_total, x.settled_at, x.last_run_id FROM clay_company_asks x
                          WHERE x.company_row_id = b.row_id AND x.demo = $2::boolean LIMIT 1) a ON true
      -- A People row under it with a usable email or waiting for Enrichley: one lookup a row through enrich_contacts'
      -- (company_row_id, kind) index, never a read of every client's contacts.
      LEFT JOIN LATERAL (SELECT true AS found FROM enrich_contacts k
                          WHERE k.company_row_id = b.row_id AND k.kind = 'person' AND (k.usable OR k.verdict = 'enrichley') LIMIT 1) gp ON true
      LEFT JOIN good_sfx g ON g.sfx = b.domain
      LEFT JOIN in_work w ON w.company_row = b.row_id::text
      LEFT JOIN host_rows hr ON hr.sfx = b.domain
  )
  SELECT j.row_id, j.domain, j.reason, j.host_rows, j.ask_state, j.roles_done,
         CASE WHEN j.reason IS NULL THEN j.company END AS company,
         CASE WHEN j.reason IS NULL THEN j.industry END AS industry,
         CASE WHEN j.reason IS NULL
              THEN (SELECT d.value #>> '{}' FROM enrich_cells d WHERE d.row_id = j.row_id AND d.column_key = 'description' AND d.status = 'done') END AS description
    FROM judged j
   ORDER BY j.row_id`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAVEPOINT = "clay_at_companies";

/** A pg Pool (it hands out clients), as against a client. */
const isPool = (/** @type {any} */ db) =>
  typeof db?.connect === "function" && typeof db?.release !== "function" && typeof db?.totalCount === "number";

/**
 * The statement's rows under its own statement timeout, or null when it ran
 * past it (or was cancelled). Inside the caller's transaction: a savepoint,
 * rolled back to after the read (it wrote nothing), which also puts the
 * caller's own timeout back. A pool, or a client outside any transaction: a
 * read-only transaction of its own. SET LOCAL only, never a session SET.
 *
 * @param {any} db
 * @param {string} sql
 * @param {unknown[]} params
 * @param {number} timeoutMs  a whole number of milliseconds, 1 or more (checked by the caller)
 * @returns {Promise<any[] | null>}
 */
async function rowsWithin(db, sql, params, timeoutMs) {
  const pooled = isPool(db);
  const c = pooled ? await db.connect() : db;
  try {
    let own = pooled;
    if (!own) {
      try {
        await c.query(`SAVEPOINT ${SAVEPOINT}`);
      } catch (e) {
        // 25P01: no transaction is open on this client, so it gets one of its own.
        if (/** @type {any} */ (e)?.code !== "25P01") throw e;
        own = true;
      }
    }
    if (own) await c.query("BEGIN READ ONLY");
    try {
      await c.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      const { rows } = await c.query(sql, params);
      return rows;
    } catch (e) {
      if (/** @type {any} */ (e)?.code === "57014") return null;
      throw e;
    } finally {
      if (own) await c.query("ROLLBACK").catch(() => {});
      else {
        await c.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
        await c.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
      }
    }
  } finally {
    if (pooled) c.release();
  }
}

/** Text values, trimmed, once each (anything else left out). @param {unknown} list @returns {string[]} */
const texts = (list) => [...new Set((Array.isArray(list) ? list : []).filter((k) => typeof k === "string").map((k) => k.trim()).filter(Boolean))];

/**
 * The client's companies run 2 may ask about, in order, the counts of every
 * passing row by why it is left out, and each row left out with its reason;
 * null when the statement ran past its timeout ("not counted").
 * atCompaniesFor and atCompaniesCounts are this one read, so the counts
 * always match the list.
 *
 * @param {Db} db  a pool, or a client (inside the caller's transaction or not)
 * @param {AtCompaniesOpts} opts
 * @returns {Promise<{ companies: AtCompany[], counts: AtCompaniesCounts, left: Array<{ row_id: number, reason: string }> } | null>}
 */
export async function atCompaniesRead(db, { tag, demo = false, recheckDays = RECHECK_DAYS, limit = null, runId = null, keywords = null, roles = null,
  timeoutMs = AT_COMPANIES_TIMEOUT_MS }) {
  const t = normTag(tag);
  if (!t) throw new Error("atCompaniesRead needs a client tag");
  if (runId != null && !(typeof runId === "string" && UUID.test(runId))) throw new Error("runId must be a client run's id (a uuid) or null");
  const n = Number(recheckDays);
  const days = Number.isFinite(n) ? Math.min(365, Math.max(0, Math.floor(n))) : RECHECK_DAYS;
  const most = limit == null ? Infinity : Math.max(0, Math.floor(Number(limit) || 0));
  const ms = Number(timeoutMs);
  const within = Number.isFinite(ms) && ms >= 1 ? Math.floor(ms) : AT_COMPANIES_TIMEOUT_MS;
  const order = texts(roles);
  // The pull's excluded keywords: the ones given, else the client's people keywords (what a people pull keeps in
  // filters.keywords.union, and what each of its rows' rule_match reads after the pull).
  const words = Array.isArray(keywords) ? texts(keywords) : texts((await linkedinSettingsFor(db, { tag: t, kind: "people" })).keywords?.union);

  const rows = await rowsWithin(db, AT_COMPANIES_SQL, [t, demo === true, days, runId ?? null], within);
  if (!rows) return null;

  /** @type {AtCompaniesCounts} */
  const counts = { passing: rows.length, firstPass: 0, noDomain: 0, goodLead: 0, inWork: 0, overlap: 0, recent: 0, blocked: 0, shared: 0, ready: 0, resuming: 0 };
  /** @type {AtCompany[]} */
  const ready = [];
  /** @type {Array<{ row_id: number, reason: string }>} */
  const left = [];
  for (const r of rows) {
    /** @type {string | null} */
    let reason = AT_COMPANIES_REASONS.includes(r.reason) ? r.reason : null;
    const domain = typeof r.domain === "string" ? r.domain : "";
    const resuming = r.ask_state === "asking";
    const done = resuming && Array.isArray(r.roles_done) ? r.roles_done.filter((/** @type {unknown} */ x) => typeof x === "string") : [];
    // Its next role: the first of the client's roles its round has not asked (a new round: the first).
    const role = order.length ? order.find((x) => !done.includes(x)) ?? null : null;
    // Every role the client has now was asked in this round: nothing is left to ask until it settles.
    if (!reason && order.length && !role) reason = "recent";
    if (!reason) {
      if (hostProblem(domain)) reason = "blocked";
      else if (words.length && companyKeywordHit({ company: r.company ?? "", industry: r.industry ?? "", description: r.description ?? "" }, words)) reason = "blocked";
      else if (Number(r.host_rows ?? 1) >= 2) reason = "shared";
    }
    if (reason) {
      counts[/** @type {keyof AtCompaniesCounts} */ (reason)]++;
      left.push({ row_id: Number(r.row_id), reason });
      continue;
    }
    counts.ready++;
    if (resuming) counts.resuming++;
    ready.push({ row_id: Number(r.row_id), domain, company: typeof r.company === "string" && r.company.trim() ? r.company.trim() : null, resuming, roles_done: done, role });
  }
  ready.sort((a, b) => Number(b.resuming) - Number(a.resuming) || a.row_id - b.row_id);
  return { companies: ready.slice(0, most), counts, left };
}

/**
 * The companies run 2 asks Clay about for a client, in order (resuming first,
 * then lowest row id), at most `limit`; null when the read ran past its 5 s
 * ("not counted": never read as "none ready").
 *
 * @param {Db} db
 * @param {AtCompaniesOpts} opts
 * @returns {Promise<AtCompany[] | null>}
 */
export async function atCompaniesFor(db, opts) {
  const read = await atCompaniesRead(db, opts);
  return read ? read.companies : null;
}

/**
 * How many of a client's passing company rows run 2 would ask about (ready,
 * resuming among them) and how many it leaves out, by the first reason that
 * applies; null when the read ran past its 5 s ("not counted").
 *
 * @param {Db} db
 * @param {AtCompaniesOpts} opts
 * @returns {Promise<AtCompaniesCounts | null>}
 */
export async function atCompaniesCounts(db, opts) {
  const read = await atCompaniesRead(db, { ...opts, limit: 0 });
  return read ? read.counts : null;
}
