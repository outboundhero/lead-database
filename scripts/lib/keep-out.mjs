// THE KEEP-OUT LIST (migration 173, table client_keep_out): addresses that one
// client's campaigns must never take again (scope 'client'), or that one
// campaign must never take again (scope 'campaign'). Per client: a row for
// one client never stops another client's push, since clients that share an
// install may mail the same leads (scripts/lib/push-attach.mjs).
//
// Where it is checked (CLAUDE.md, "The keep-out list"):
//   - the push worker, per target, before any Bison call for the lead
//     (scripts/push-worker.mjs, keepOutVerdict below): whatever the batch's
//     source, client tag (or none) and push options. A target is blocked when
//     a row of the lead's address is scope 'client' for the target campaign's
//     client (the tag its name starts with: "TAG: …", and "TAG …" as the
//     export popup reads it) or for the batch's client, or scope 'campaign'
//     for that very campaign (install and id: ids repeat across installs).
//     The item ends 'skipped' (or 'sent' with the partial note) with the
//     reason keepOutReason() writes;
//   - the worker's gather of a client's batch, and every selection that picks
//     leads for a client before the push (the refill, the swap, the share
//     step, the bounce re-push, queue-repush, promotion and client runs):
//     keptOutSql() for scope 'client', and keepOutVerdict() where a selection
//     has picked the one campaign a lead goes to;
//   - the synchronous push route (POST /api/bison/push).
// A missing table, or any failed read, is never read as "no rows": the push
// worker sends its claimed leads back untouched, its gather puts the batch
// back in the queue ungathered, and the other callers stop.
// Rows are written by scripts/client-keep-out-add.mjs (dry run by default),
// with the user's go; a row is lifted by deleting it.

/** The table. */
export const KEEP_OUT_TABLE = "client_keep_out";
/** client_keep_out.scope. */
export const KEEP_OUT_SCOPES = Object.freeze(["client", "campaign"]);

/** A client tag as the list stores it: trimmed, upper case; null for none. */
export function keepOutTag(v) {
  const t = String(v ?? "").trim().toUpperCase();
  return t || null;
}

/** An address as the list stores it: trimmed, lower case; null for none. */
export function keepOutEmail(v) {
  const e = String(v ?? "").trim().toLowerCase();
  return e || null;
}

/** An install as the list stores it: the bare domain, lower case; null for none. */
export function keepOutInstall(v) {
  const d = String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return d || null;
}

/**
 * The skip reason of one row, as the push worker records it per target.
 * @param {{ client_tag?: unknown, scope?: unknown, campaign_id?: unknown }} row
 */
export function keepOutReason(row) {
  const tag = keepOutTag(row?.client_tag) ?? "?";
  return row?.scope === "campaign"
    ? `kept out of campaign #${String(row?.campaign_id ?? "?")} for ${tag} (client_keep_out)`
    : `kept out for ${tag} (client_keep_out)`;
}

/** Every reason keepOutReason() writes, alone (the share settle reads it). */
export const KEEP_OUT_REASON_RE = /^kept out (?:of campaign #\d+ )?for \S+ \(client_keep_out\)$/;

/**
 * A row of the lead's address that keeps it out of every campaign of this
 * client (scope 'client'), as { row, reason }; null when none does. Pure.
 *
 * @param {any[] | null | undefined} rows  the list's rows of one address (any client)
 * @param {unknown} tag
 */
export function keptOutForClient(rows, tag) {
  const t = keepOutTag(tag);
  if (!t || !Array.isArray(rows)) return null;
  const row = rows.find((r) => r && (r.scope ?? "client") === "client" && keepOutTag(r.client_tag) === t);
  return row ? { row, reason: keepOutReason(row) } : null;
}

/**
 * Does this campaign name start with this client's tag, followed by a space,
 * a colon or nothing, in any case ("TAG: …", "TAG Main", "TAG - X: y")? The
 * export popup and the send preview count such a campaign as the client's
 * (^TAG[\s:], send-to-bison-wizard.tsx and send-preview/route.ts), so the list
 * does too, though campaignTag() reads only the "TAG: …" form. Pure.
 *
 * @param {unknown} name
 * @param {unknown} tag
 */
export function nameStartsWithTag(name, tag) {
  const t = keepOutTag(tag);
  if (!t || typeof name !== "string") return false;
  const n = name.trim().toUpperCase();
  return n.startsWith(t) && (n.length === t.length || /[\s:]/.test(n[t.length]));
}

/**
 * Does the list keep this lead out of this target campaign? Pure.
 *   rows        the list's rows of the lead's address (any client, any scope)
 *   target      { id, instance_url }: the campaign, on its install (resolved:
 *               the push worker passes the install a campaign with none is
 *               pushed to)
 *   targetName  the campaign's name: the client whose tag it starts with
 *               (nameStartsWithTag: "TAG: …", as campaignTag reads it, and
 *               "TAG …", as the export popup does) is the client it belongs
 *               to; null when not known
 *   batchTag    the batch's client tag (as stored, any case), or null
 * Blocked by a scope 'campaign' row for this install and id, else by a scope
 * 'client' row whose client is the campaign's (by its name) or the batch's.
 * A name read wrongly as a client's only blocks more, never less.
 * Returns { row, reason } or null.
 *
 * @param {{ rows: any[] | null | undefined, target: { id: unknown, instance_url?: unknown } | null | undefined,
 *           targetName?: unknown, batchTag?: unknown }} p
 */
export function keepOutVerdict({ rows, target, targetName = null, batchTag = null }) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  if (!list.length || !target) return null;
  const id = String(target.id ?? "").trim();
  const install = keepOutInstall(target.instance_url);
  if (id && install) {
    const row = list.find((r) => r.scope === "campaign" && String(r.campaign_id ?? "").trim() === id && keepOutInstall(r.instance_url) === install);
    if (row) return { row, reason: keepOutReason(row) };
  }
  // The campaign's client by its name. Every "TAG: …" name campaignTag reads starts with that tag and then a space or
  // a colon, so this one test covers it too.
  const named = list.find((r) => (r.scope ?? "client") === "client" && nameStartsWithTag(targetName, r.client_tag));
  if (named) return { row: named, reason: keepOutReason(named) };
  return keptOutForClient(list, batchTag);
}

/**
 * "This address is kept out for this client" (scope 'client') in SQL, through
 * the key on (client_tag, email): a selection adds AND NOT <it>, so the lead
 * is never picked. tagSql and emailSql are SQL expressions (a placeholder, a
 * column, or a quoted literal); both are normalized as the list stores them.
 *
 * @param {string} tagSql
 * @param {string} emailSql
 */
export function keptOutSql(tagSql, emailSql) {
  return `EXISTS (SELECT 1 FROM client_keep_out ko WHERE ko.scope = 'client' AND ko.client_tag = upper(btrim(${tagSql})) AND ko.email = lower(btrim(${emailSql})))`;
}

/** Every row of these addresses ($1, as the list stores them), any client. */
export const KEEP_OUT_ROWS_SQL =
  `SELECT client_tag, email, scope, instance_url, campaign_id FROM client_keep_out WHERE email = ANY ($1::text[])`;

/** Every row of these leads' addresses ($1, lead ids), any client, with the lead's id. */
export const KEEP_OUT_BY_LEAD_SQL =
  `SELECT l.id::text AS lead_id, ko.client_tag, ko.email, ko.scope, ko.instance_url, ko.campaign_id
     FROM leads l JOIN client_keep_out ko ON ko.email = lower(btrim(l.email))
    WHERE l.id = ANY ($1::uuid[])`;

/** Of these leads ($1), the ones whose address is kept out for this client ($2, scope 'client'). */
export const KEPT_OUT_LEADS_SQL =
  `SELECT l.id::text AS id FROM leads l WHERE l.id = ANY ($1::uuid[]) AND ${keptOutSql("$2", "l.email")}`;

const CHUNK = 10_000;

/**
 * The list's rows of these addresses, any client: Map address (as stored) ->
 * rows. Throws on any failure, a missing table included: the callers never
 * read a failed read as "no rows".
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {Iterable<unknown>} emails
 * @returns {Promise<Map<string, any[]>>}
 */
export async function readKeepOut(db, emails) {
  const want = [...new Set([...(emails ?? [])].map(keepOutEmail).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < want.length; i += CHUNK) {
    const { rows } = await db.query(KEEP_OUT_ROWS_SQL, [want.slice(i, i + CHUNK)]);
    for (const r of rows) {
      const k = keepOutEmail(r.email);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(r);
    }
  }
  return out;
}

/**
 * The list's rows of these leads' addresses, any client: Map lead id -> rows.
 * Throws on any failure, as readKeepOut.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {Iterable<unknown>} leadIds
 * @returns {Promise<Map<string, any[]>>}
 */
export async function readKeepOutByLead(db, leadIds) {
  const want = [...new Set([...(leadIds ?? [])].filter(Boolean).map(String))];
  const out = new Map();
  for (let i = 0; i < want.length; i += CHUNK) {
    const { rows } = await db.query(KEEP_OUT_BY_LEAD_SQL, [want.slice(i, i + CHUNK)]);
    for (const r of rows) {
      if (!out.has(r.lead_id)) out.set(r.lead_id, []);
      out.get(r.lead_id).push(r);
    }
  }
  return out;
}

/**
 * Of these leads, the ones kept out for this client (scope 'client'): a Set of
 * lead ids. Throws on any failure, as readKeepOut.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {unknown} tag
 * @param {Iterable<unknown>} leadIds
 * @returns {Promise<Set<string>>}
 */
export async function keptOutLeadIds(db, tag, leadIds) {
  const t = keepOutTag(tag);
  const want = [...new Set([...(leadIds ?? [])].filter(Boolean).map(String))];
  const out = new Set();
  if (!t) return out;
  for (let i = 0; i < want.length; i += CHUNK) {
    const { rows } = await db.query(KEPT_OUT_LEADS_SQL, [want.slice(i, i + CHUNK), t]);
    for (const r of rows) out.add(String(r.id));
  }
  return out;
}
