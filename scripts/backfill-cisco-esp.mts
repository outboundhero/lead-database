// backfill-cisco-esp.mts: label "Cisco" in leads.esp the B2B leads whose mail
// goes through Cisco's gateway (TASK-5B Step 2, the per-provider routing; the
// routing design §6 and its open question Q3).
//
//   npx tsx --env-file=.env.local scripts/backfill-cisco-esp.mts                    a dry run: writes nothing
//   npx tsx --env-file=.env.local scripts/backfill-cisco-esp.mts --apply            writes 'Cisco'
//   npx tsx --env-file=.env.local scripts/backfill-cisco-esp.mts --apply --fill-null
//
// WHY. Bison's own provider tag has no Cisco value, and an import in merge mode
// never overwrites an esp a lead already has. So a lead behind Cisco Secure
// Email (formerly IronPort; its hosted MX hosts end in iphmx.com) sits in
// leads.esp as 'Custom' (an MX lookup that matched nothing before Cisco was a
// label) or NULL (never looked up: bison-sync inserts every lead without one).
// Both route to Google + Custom. Under the per-provider routing a Cisco lead
// belongs in its client's Cisco campaign, or in the old SEGs catch-all until
// that campaign exists. Besides this script, only an upload writes 'Cisco':
// its own MX lookup (src/lib/uploads/esp-lookup.ts) or a file's own ESP column
// (normalizeEspLabel, src/lib/uploads/constants.ts).
//
// SCOPE. Leads with esp NULL or 'Custom', an email, and an address domain that
// is not a freemail domain: the B2B side, split as the emailSide filter splits
// it (split_part(lower(email), '@', 2) against freemail_domains). They are read
// page by page by id. Each distinct domain is looked up once, as an upload
// looks it up (lookupEspForDomains: 40 at a time, a 2.5 s timeout, the same
// labels).
//
// A DRY RUN (the default) writes nothing. It prints counts only, never an
// address, a domain or a lead id:
//   - the leads and distinct domains in scope;
//   - per detected label, the domains and the leads (NULL and Custom apart):
//     Cisco's are the ones an --apply writes; the NULLs' other labels are for
//     information only; and the leads whose domain nobody could resolve;
//   - the Cisco domains by the word their MX hosts carry (iphmx, ironport,
//     cisco), from a second lookup of those domains only, to confirm that
//     iphmx.com is the pattern Cisco's hosted gateway uses;
//   - per client, its Cisco leads sent for it by our pushes (a 'sent' push item
//     of one of its batches: they sit in its campaigns now, so Step 3 moves
//     them) and the ones tagged for it (leads.tags) that were never sent for it;
//   - whether an --apply would go ahead now (the precondition below).
// --apply writes 'Cisco', and nothing else, in chunks of 5,000 ids, each in a
// transaction of its own:
//   UPDATE leads SET esp = 'Cisco' WHERE id = ANY($1) AND (esp IS NULL OR esp = 'Custom')
// It is idempotent: a lead it wrote is out of scope for the next run.
// --fill-null (with --apply; off by default) also writes every other MX result
// into the NULLs of the scope (esp IS NULL only, never over a value). That
// moves leads between Google + Custom, Outlook and the gateway campaigns, so it
// is a decision of its own (the design's Q3), and it rewrites many rows (dead tuples
// and WAL): mind the database's disk before using it.
//
// THE PRECONDITION. Read-only, checked before the first write and again before
// every chunk; the run stops as soon as it fails. It looks at the open push
// batches whose campaigns carry a bucket or a routing stamp, of any source
// (popup, share, promote, client run, refill, swap, re-push), and refuses while
// any of them
//   - holds a lead that would change in a pending or pushing item, or lists one
//     in ids it has not gathered yet, whatever its client; or
//   - belongs to a client whose leads change (a client tagged on such a lead, or
//     with a push item of one) and still has pending or pushing items or has
//     not finished gathering.
// The worker reads a lead's ESP when it pushes the lead, so a change under such
// a batch can make it skip the lead: promote and client-run contacts are marked
// pushed when queued, a refill new lead is then locked out for 30 days, and a
// re-push contact is dropped. Wait for those batches to finish, then run again.
//
// IT GOES STALE. bison-sync inserts leads with no esp every 30 minutes; they
// stay NULL (Google + Custom) until this runs again. Run it after each Step 3
// wave.
//
// Env: DATABASE_URL, from the environment only; the script reads no file of
// its own and prints neither the URL nor any lead data. It reaches the
// database and DNS, nothing else. Every statement runs in a transaction of its
// own with SET LOCAL (never a session-level SET on the pooler), reads in READ
// ONLY ones, each retried on a transient error. The pure rules are exported for
// scripts/test-merge-location.mts.

import dns from "node:dns/promises";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { lookupEspForDomains } from "../src/lib/uploads/esp-lookup";

export const USAGE = `Usage:
  npx tsx --env-file=.env.local scripts/backfill-cisco-esp.mts                     (a dry run: writes nothing)
  npx tsx --env-file=.env.local scripts/backfill-cisco-esp.mts --apply             (writes 'Cisco')
  npx tsx --env-file=.env.local scripts/backfill-cisco-esp.mts --apply --fill-null (also fills NULLs with other MX results)
See the head of scripts/backfill-cisco-esp.mts.
`;

/** The label this script writes. */
export const CISCO = "Cisco";
/** Lead ids per write (and per read of their clients). */
export const CHUNK = 5000;
/** Leads per page of the scope's read. */
export const SCOPE_PAGE = 20_000;
/** MX lookups at a time, as an upload makes them (esp-lookup.ts). */
export const LOOKUP_CONCURRENCY = 40;
/** The batch statuses of an open push batch. */
export const OPEN_STATUSES = Object.freeze(["pending", "scoring", "gathering", "processing"]);

// ── The statements ───────────────────────────────────────────────────────────

/**
 * One page of the scope, by id after the last one read ($1; the first page has
 * no $1). The domain is split as the emailSide filter splits it, and a
 * freemail domain (the B2C side) is out of scope.
 */
export function scopePageSql(after: boolean): string {
  return `SELECT l.id::text AS id, split_part(lower(l.email), '@', 2) AS domain, l.esp IS NULL AS is_null
  FROM leads l
 WHERE ${after ? "l.id > $1::uuid\n   AND " : ""}(l.esp IS NULL OR l.esp = 'Custom')
   AND l.email IS NOT NULL AND l.email <> ''
   AND split_part(lower(l.email), '@', 2) NOT IN (SELECT domain FROM freemail_domains)
 ORDER BY l.id
 LIMIT ${after ? "$2" : "$1"}`;
}

/** The write: 'Cisco', only over NULL or 'Custom', so it never overwrites another value and can run again. */
export const WRITE_CISCO_SQL = "UPDATE leads SET esp = 'Cisco' WHERE id = ANY($1::uuid[]) AND (esp IS NULL OR esp = 'Custom')";
/** --fill-null's write: another MX result ($2), into NULLs only. */
export const WRITE_NULL_SQL = "UPDATE leads SET esp = $2 WHERE id = ANY($1::uuid[]) AND esp IS NULL";

/** The clients whose leads change: tagged on one of the leads ($1), or with a push item of one. */
export const AFFECTED_CLIENTS_SQL = `SELECT DISTINCT upper(btrim(t.tag)) AS tag
  FROM leads l CROSS JOIN LATERAL unnest(string_to_array(l.tags, ',')) AS t(tag)
 WHERE l.id = ANY($1::uuid[]) AND btrim(t.tag) <> ''
UNION
SELECT DISTINCT upper(b.client_tag) AS tag
  FROM push_items p JOIN push_batches b ON b.id = p.batch_id
 WHERE p.lead_id = ANY($1::uuid[]) AND b.client_tag IS NOT NULL`;

/**
 * The open push batches whose campaigns carry a bucket or a routing stamp (the
 * routing design's §7 gate), with what the precondition asks of each, for the
 * leads that change ($1): not gathered yet; with pending or pushing items; one
 * of the leads in such an item; one of the leads among ids not gathered yet.
 */
export const OPEN_ROUTED_SQL = `SELECT b.id::text AS id, b.status, b.client_tag, coalesce(b.push_options->>'source', '') AS source,
       b.status IN ('pending', 'scoring', 'gathering') AS ungathered,
       EXISTS (SELECT 1 FROM push_items p
                WHERE p.batch_id = b.id AND p.status IN ('pending', 'pushing') OFFSET 0) AS open_items,
       EXISTS (SELECT 1 FROM push_items p
                WHERE p.batch_id = b.id AND p.status IN ('pending', 'pushing') AND p.lead_id = ANY($1::uuid[]) OFFSET 0) AS holds_lead,
       (b.status IN ('pending', 'scoring', 'gathering') AND coalesce(b.selected_ids, '{}'::uuid[]) && $1::uuid[]) AS lists_lead
  FROM push_batches b
 WHERE b.status IN ('pending', 'scoring', 'gathering', 'processing')
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(b.campaigns) = 'array' THEN b.campaigns ELSE '[]'::jsonb END) c
                WHERE c ? 'bucket' OR c ? 'routing')`;

/**
 * Per client, of the leads given ($1): sent for it by our pushes (a 'sent'
 * item of a batch of that client), and tagged for it (client_tags) but never
 * sent for it.
 */
export const CLIENT_COUNTS_SQL = `WITH tagged AS (
  SELECT DISTINCT upper(ct.tag) AS tag, l.id
    FROM leads l
    CROSS JOIN LATERAL unnest(string_to_array(l.tags, ',')) AS t(tag)
    JOIN client_tags ct ON upper(ct.tag) = upper(btrim(t.tag))
   WHERE l.id = ANY($1::uuid[])
), sent AS (
  SELECT DISTINCT upper(b.client_tag) AS tag, p.lead_id AS id
    FROM push_items p JOIN push_batches b ON b.id = p.batch_id
   WHERE p.lead_id = ANY($1::uuid[]) AND p.status = 'sent' AND b.client_tag IS NOT NULL
)
SELECT coalesce(s.tag, t.tag) AS tag,
       count(*) FILTER (WHERE s.id IS NOT NULL)::int AS sent,
       count(*) FILTER (WHERE s.id IS NULL)::int AS not_sent
  FROM tagged t FULL JOIN sent s ON s.tag = t.tag AND s.id = t.id
 GROUP BY 1`;

/** Of the leads given ($1): how many no push of ours ever sent, and how many no client is tagged on. */
export const LEAD_TOTALS_SQL = `SELECT count(*)::int AS leads,
       count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM push_items p WHERE p.lead_id = l.id AND p.status = 'sent'))::int AS never_sent,
       count(*) FILTER (WHERE NOT EXISTS (
         SELECT 1 FROM unnest(string_to_array(l.tags, ',')) AS t(tag) JOIN client_tags ct ON upper(ct.tag) = upper(btrim(t.tag))))::int AS no_client_tag
  FROM leads l
 WHERE l.id = ANY($1::uuid[])`;

// ── The rules (pure) ─────────────────────────────────────────────────────────

export type Opts = { apply: boolean; fillNull: boolean; help: boolean };
/** One row of a scope page. */
export type ScopeRow = { id: string; domain: string; is_null: boolean };

/** The command line: { apply, fillNull, help } or { error }. --fill-null only goes with --apply. */
export function parseArgs(argv: readonly string[]): Opts | { error: string } {
  const opts: Opts = { apply: false, fillNull: false, help: false };
  for (const a of argv) {
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--apply") opts.apply = true;
    else if (a === "--fill-null") opts.fillNull = true;
    else if (/^--(apply|fill-null)=/.test(a)) return { error: `${a.slice(0, a.indexOf("="))} takes no value` };
    else return { error: a.startsWith("-") ? `unknown option ${a}` : `unknown argument ${a}` };
  }
  if (opts.fillNull && !opts.apply) return { error: "--fill-null writes only with --apply (a dry run always shows what it would write)" };
  return opts;
}

/** A scope row's domain as it is looked up: trimmed and lower case; null when it is no domain (no dot, or spaces inside). */
export function lookupDomain(raw: unknown): string | null {
  const d = String(raw ?? "").trim().toLowerCase();
  return d.includes(".") && !/\s/.test(d) && !d.startsWith(".") && !d.endsWith(".") ? d : null;
}

/** The word a Cisco domain's MX hosts carry: iphmx (Cisco's hosted gateway), else ironport, else cisco; null for none. */
export function ciscoMxWord(hosts: readonly unknown[]): "iphmx" | "ironport" | "cisco" | null {
  const joined = hosts.map((h) => String(h ?? "")).join(" ").toLowerCase();
  if (joined.includes("iphmx")) return "iphmx";
  if (joined.includes("ironport")) return "ironport";
  if (/\bcisco\b/.test(joined)) return "cisco";
  return null;
}

/** A list in pieces of at most `size`. */
export function chunks<T>(list: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** The label of leads whose domain could not be resolved (a timeout, no such domain, no MX) or is no domain. */
export const UNRESOLVED = "unresolved";

type LabelCount = { domains: number; leads: number; nulls: number; customs: number };
export type Tally = {
  leads: number;
  nulls: number;
  customs: number;
  domains: number;
  noDomain: number;
  byLabel: Map<string, LabelCount>;
  /** The leads to write 'Cisco' to (NULL or Custom). */
  cisco: string[];
  /** --fill-null's leads (NULL only), by the label each would get. */
  fill: Map<string, string[]>;
  /** The domains labelled Cisco, for the second lookup. */
  ciscoDomains: string[];
};

export function emptyTally(): Tally {
  return { leads: 0, nulls: 0, customs: 0, domains: 0, noDomain: 0, byLabel: new Map(), cisco: [], fill: new Map(), ciscoDomains: [] };
}

/**
 * One page of the scope into the tally, given each domain's label (a lookup's
 * answer: a label, or null when it could not be resolved). A domain is
 * counted under its label the first time it is met (`seen`). Each lead
 * counts under its domain's label; a Cisco one is kept for the write, and
 * with `fillNull` a NULL one with another label is kept for that label.
 * Mutates `tally` and `seen`.
 */
export function tallyPage(
  tally: Tally,
  rows: ReadonlyArray<{ id: string; domain: unknown; is_null: boolean }>,
  labelOf: ReadonlyMap<string, string | null>,
  seen: Set<string>,
  { fillNull = false }: { fillNull?: boolean } = {},
): void {
  const count = (label: string) => {
    if (!tally.byLabel.has(label)) tally.byLabel.set(label, { domains: 0, leads: 0, nulls: 0, customs: 0 });
    return tally.byLabel.get(label)!;
  };
  for (const r of rows) {
    tally.leads++;
    if (r.is_null) tally.nulls++;
    else tally.customs++;
    const domain = lookupDomain(r.domain);
    if (domain === null) tally.noDomain++;
    const label = (domain === null ? null : labelOf.get(domain) ?? null) ?? UNRESOLVED;
    if (domain !== null && !seen.has(domain)) {
      seen.add(domain);
      tally.domains++;
      count(label).domains++;
      if (label === CISCO) tally.ciscoDomains.push(domain);
    }
    const c = count(label);
    c.leads++;
    if (r.is_null) c.nulls++;
    else c.customs++;
    if (label === CISCO) tally.cisco.push(r.id);
    else if (fillNull && r.is_null && label !== UNRESOLVED) {
      if (!tally.fill.has(label)) tally.fill.set(label, []);
      tally.fill.get(label)!.push(r.id);
    }
  }
}

export type OpenBatch = {
  id: string; status: string; client_tag: string | null; source: string;
  ungathered: boolean; open_items: boolean; holds_lead: boolean; lists_lead: boolean;
};

/**
 * The open routed batches the precondition refuses, each with why: one that
 * holds a changing lead in a pending or pushing item, or lists one in ids not
 * yet gathered (whatever its client); and one of a client whose leads change
 * (`affected`, upper-case tags) that has not finished gathering or still has
 * pending or pushing items.
 */
export function blockingBatches(rows: readonly OpenBatch[], affected: ReadonlySet<string>): Array<OpenBatch & { why: string }> {
  return rows.flatMap((b) => {
    const tag = b.client_tag ? String(b.client_tag).trim().toUpperCase() : null;
    const why: string[] = [];
    if (b.holds_lead) why.push("a lead that changes is in one of its pending or pushing items");
    if (b.lists_lead) why.push("a lead that changes is among the ids it has not gathered yet");
    if (tag !== null && affected.has(tag) && (b.ungathered || b.open_items)) {
      why.push(`its client's leads change and it ${b.ungathered ? "has not finished gathering" : "has pending or pushing items"}`);
    }
    return why.length ? [{ ...b, why: why.join("; ") }] : [];
  });
}

/** The blocking batches as counts, one line per client, source, status and reason (no ids). */
export function blockingLines(blocking: ReadonlyArray<OpenBatch & { why: string }>): string[] {
  const groups = new Map<string, number>();
  for (const b of blocking) {
    const key = `${b.client_tag ? String(b.client_tag).toUpperCase() : "no client"}, ${b.source || "export"}, ${b.status}: ${b.why}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, n]) => `${n} ${n === 1 ? "batch" : "batches"} (${key})`);
}

const fmt = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${fmt(n)} ${n === 1 ? word : `${word}s`}`;
/** The labels in the order the report shows them: Cisco first, then by leads, unresolved last. */
export function labelOrder(byLabel: ReadonlyMap<string, LabelCount>): string[] {
  return [...byLabel.keys()].sort((a, b) => {
    const rank = (l: string) => (l === CISCO ? 0 : l === UNRESOLVED ? 2 : 1);
    return rank(a) - rank(b) || byLabel.get(b)!.leads - byLabel.get(a)!.leads || (a < b ? -1 : a > b ? 1 : 0);
  });
}

export type Summary = {
  apply: boolean;
  fillNull: boolean;
  tally: Tally;
  words: Map<string, number>;
  clients: Array<{ tag: string; sent: number; not_sent: number }>;
  totals: { leads: number; never_sent: number; no_client_tag: number };
  blocking: Array<OpenBatch & { why: string }>;
  checkedBatches: number;
};

/** The dry run's (and --apply's) report: counts only, never an address, a domain or a lead id. */
export function renderSummary(s: Summary): string {
  const t = s.tally;
  const L: string[] = [];
  const row = (label: string, value: string) => L.push(`  ${label.padEnd(34)}${value}`);
  L.push(`Cisco ESP backfill (TASK-5B Step 2): ${s.apply ? `--apply${s.fillNull ? " --fill-null" : ""}` : "a dry run, nothing written"}`);
  L.push("");
  L.push("SCOPE: esp NULL or 'Custom', an email, a business (not freemail) domain");
  row("leads", `${fmt(t.leads)} (NULL ${fmt(t.nulls)}, Custom ${fmt(t.customs)})`);
  row("distinct domains looked up", `${fmt(t.domains)}`);
  row("leads with no usable domain", `${fmt(t.noDomain)}`);
  L.push("");
  L.push("BY THE LABEL THE MX LOOKUP GIVES (domains, leads: NULL / Custom)");
  for (const label of labelOrder(t.byLabel)) {
    const c = t.byLabel.get(label)!;
    const note = label === CISCO ? "  <- written by --apply"
      : label === UNRESOLVED ? "  (left as they are)"
        : `  (NULLs: ${s.fillNull ? "written by --fill-null" : "information only"}; Custom ones left as they are)`;
    row(label, `${plural(c.domains, "domain")}, ${plural(c.leads, "lead")}: ${fmt(c.nulls)} / ${fmt(c.customs)}${note}`);
  }
  if (t.byLabel.size === 0) L.push("  none");
  L.push("");
  L.push(`CISCO: ${plural(t.cisco.length, "lead")} to write, on ${plural(t.ciscoDomains.length, "domain")}`);
  const words = ["iphmx", "ironport", "cisco", "none on a second lookup"];
  row("domains by the word of their MX", words.map((w) => `${w} ${fmt(s.words.get(w) ?? 0)}`).join(", "));
  const fill = [...t.fill].map(([label, ids]) => `${label} ${fmt(ids.length)}`).join(", ");
  if (s.fillNull) row("--fill-null writes into NULLs", fill || "nothing");
  L.push("");
  L.push("PER CLIENT (Cisco leads): sent for it by our pushes (Step 3 moves them) / tagged for it, never sent for it");
  for (const c of s.clients) row(c.tag, `${fmt(c.sent)} / ${fmt(c.not_sent)}`);
  if (s.clients.length === 0) L.push("  none");
  row("never sent by any push of ours", `${fmt(s.totals.never_sent)} of ${fmt(s.totals.leads)}`);
  row("tagged for no client", `${fmt(s.totals.no_client_tag)} of ${fmt(s.totals.leads)}`);
  L.push("");
  L.push(`THE PRECONDITION (open push batches with a bucket or a routing stamp: ${fmt(s.checkedBatches)})`);
  if (s.blocking.length === 0) L.push(`  holds: ${s.apply ? "the write may go ahead" : "an --apply could go ahead now"}`);
  else {
    L.push(`  refused: ${fmt(s.blocking.length)} ${s.blocking.length === 1 ? "batch" : "batches"} would be changed under; wait for ${s.blocking.length === 1 ? "it" : "them"} to finish`);
    for (const line of blockingLines(s.blocking)) L.push(`    ${line}`);
  }
  return `${L.join("\n")}\n`;
}

// ── The run ──────────────────────────────────────────────────────────────────

/** A local database (127.0.0.1, localhost) has no TLS; everything else does. */
const LOCAL_DB = (() => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(String(process.env.DATABASE_URL)).hostname);
  } catch {
    return false;
  }
})();

const TRANSIENT = /connection terminated|ECONNRESET|ETIMEDOUT|EPIPE|deadlock detected|statement timeout|canceling statement|could not serialize|terminating connection|Connection terminated/i;

function die(message: string): never {
  console.error(`backfill-cisco-esp: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) die(`${parsed.error}\n${USAGE}`);
  const opts = parsed;
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!process.env.DATABASE_URL) die("DATABASE_URL is required (from the environment)");

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, keepAlive: true, ssl: LOCAL_DB ? false : { rejectUnauthorized: false } });
  pool.on("error", (e) => console.error(`backfill-cisco-esp: the database pool: ${e.message}`));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Every statement in a transaction of its own with SET LOCAL: a session-level
  // SET over the pooler would reach the push-worker's next connection.
  const tq = async <R extends Record<string, unknown>>(sql: string, params: unknown[], { write = false, timeout = "120s" } = {}): Promise<{ rows: R[]; rowCount: number }> => {
    for (let attempt = 1; ; attempt++) {
      const db = await pool.connect();
      let failure: unknown = null;
      try {
        await db.query(write ? "BEGIN" : "BEGIN READ ONLY");
        await db.query(`SET LOCAL statement_timeout = '${timeout}'`);
        const res = await db.query(sql, params);
        await db.query("COMMIT");
        return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
      } catch (e) {
        failure = e ?? new Error("unknown error");
        await db.query("ROLLBACK").catch(() => {});
      } finally {
        // A connection that failed is closed, not handed to the next statement.
        db.release(failure !== null);
      }
      // A write that is tried again is the same idempotent statement.
      const message = failure instanceof Error ? failure.message : String(failure);
      if (attempt >= 3 || !TRANSIENT.test(message)) throw failure;
      console.error(`backfill-cisco-esp: ${message}; trying again (${attempt} of 3)`);
      await sleep(20_000 * attempt);
    }
  };

  try {
    // 1. The scope, page by page, each new domain looked up as the page brings it.
    const tally = emptyTally();
    const labels = new Map<string, string | null>();
    const seen = new Set<string>();
    let last: string | null = null;
    for (let page = 1; ; page++) {
      const params: unknown[] = last !== null ? [last, SCOPE_PAGE] : [SCOPE_PAGE];
      const read: { rows: ScopeRow[] } = await tq<ScopeRow>(scopePageSql(last !== null), params, { timeout: "300s" });
      const rows: ScopeRow[] = read.rows;
      if (rows.length === 0) break;
      const fresh: string[] = [...new Set(rows.map((r) => lookupDomain(r.domain)).filter((d): d is string => d !== null && !labels.has(d)))];
      if (fresh.length) {
        const found = await lookupEspForDomains(fresh, LOOKUP_CONCURRENCY);
        for (const d of fresh) labels.set(d, found.get(d) ?? null);
      }
      tallyPage(tally, rows, labels, seen, { fillNull: opts.fillNull });
      last = rows[rows.length - 1].id;
      console.error(`page ${page}: ${fmt(tally.leads)} leads in scope so far, ${fmt(tally.domains)} domains looked up, ${fmt(tally.cisco.length)} Cisco leads`);
      if (rows.length < SCOPE_PAGE) break;
    }

    // 2. The Cisco domains again, for the word of their MX hosts (counts only).
    const words = new Map<string, number>();
    let next = 0;
    const resolveOne = async (domain: string): Promise<string[] | null> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2500); });
      try {
        const mx = await Promise.race([dns.resolveMx(domain), timeout]);
        return mx ? mx.map((m) => m.exchange) : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, tally.ciscoDomains.length) }, async () => {
      while (next < tally.ciscoDomains.length) {
        const hosts = await resolveOne(tally.ciscoDomains[next++]);
        const word = hosts ? ciscoMxWord(hosts) ?? "none on a second lookup" : "none on a second lookup";
        words.set(word, (words.get(word) ?? 0) + 1);
      }
    }));

    // 3. Per client, and the totals, of the Cisco leads.
    const perClient = new Map<string, { tag: string; sent: number; not_sent: number }>();
    const totals = { leads: 0, never_sent: 0, no_client_tag: 0 };
    for (const ids of chunks(tally.cisco)) {
      const { rows } = await tq<{ tag: string; sent: number; not_sent: number }>(CLIENT_COUNTS_SQL, [ids]);
      for (const r of rows) {
        const c = perClient.get(r.tag) ?? { tag: r.tag, sent: 0, not_sent: 0 };
        c.sent += r.sent;
        c.not_sent += r.not_sent;
        perClient.set(r.tag, c);
      }
      const { rows: [t] } = await tq<{ leads: number; never_sent: number; no_client_tag: number }>(LEAD_TOTALS_SQL, [ids]);
      totals.leads += t?.leads ?? 0;
      totals.never_sent += t?.never_sent ?? 0;
      totals.no_client_tag += t?.no_client_tag ?? 0;
    }
    const clients = [...perClient.values()].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

    // 4. The precondition over every lead that would change.
    const writes: Array<[string, string[]]> = [[CISCO, tally.cisco], ...(opts.fillNull ? [...tally.fill] : [])];
    const precondition = async (ids: readonly string[]) => {
      const affected = new Set<string>();
      const open = new Map<string, OpenBatch>();
      for (const part of chunks(ids)) {
        for (const r of (await tq<{ tag: string }>(AFFECTED_CLIENTS_SQL, [part])).rows) if (r.tag) affected.add(r.tag);
        for (const b of (await tq<OpenBatch>(OPEN_ROUTED_SQL, [part])).rows) {
          const had = open.get(b.id);
          open.set(b.id, had ? { ...had, holds_lead: had.holds_lead || b.holds_lead, lists_lead: had.lists_lead || b.lists_lead } : b);
        }
      }
      if (ids.length === 0) for (const b of (await tq<OpenBatch>(OPEN_ROUTED_SQL, [[]])).rows) open.set(b.id, b);
      return { blocking: blockingBatches([...open.values()], affected), checked: open.size };
    };
    const all = writes.flatMap(([, ids]) => ids);
    const first = await precondition(all);
    process.stdout.write(renderSummary({
      apply: opts.apply, fillNull: opts.fillNull, tally, words, clients, totals, blocking: first.blocking, checkedBatches: first.checked,
    }));
    if (!opts.apply) return;
    // An exit code rather than process.exit: the report above is written out in full first.
    const refuse = (message: string) => {
      console.error(`backfill-cisco-esp: ${message}`);
      process.exitCode = 1;
    };
    if (first.blocking.length) return refuse("refused: the precondition does not hold (above); nothing was written");

    // 5. The writes, chunk by chunk, the precondition checked again before each.
    for (const [label, ids] of writes) {
      let written = 0;
      let skipped = 0;
      for (const ids5k of chunks(ids)) {
        const check = await precondition(ids5k);
        if (check.blocking.length) {
          for (const line of blockingLines(check.blocking)) console.error(`  ${line}`);
          return refuse(`refused before a chunk of ${label}: the precondition no longer holds; ${fmt(written)} leads were written to ${label}`
            + " before it, and the rest stays as it was (run it again once those batches finish)");
        }
        const { rowCount } = label === CISCO
          ? await tq(WRITE_CISCO_SQL, [ids5k], { write: true })
          : await tq(WRITE_NULL_SQL, [ids5k, label], { write: true });
        written += rowCount;
        skipped += ids5k.length - rowCount;
        console.error(`${label}: ${fmt(written)} written so far`);
      }
      console.log(`wrote ${label}: ${fmt(written)} leads${skipped ? ` (${fmt(skipped)} had changed since they were read and were left as they are)` : ""}`);
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

// Run only as a script: scripts/test-merge-location.mts imports the rules above.
const IS_MAIN = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (IS_MAIN) {
  main().catch((e) => die(e instanceof Error ? e.message : String(e)));
}
