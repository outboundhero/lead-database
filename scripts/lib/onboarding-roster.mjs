// The client list: the "Onboarding Form Responses" tab of the onboarding workbook, the sheet every
// platform uses (user, 2026-12-04: "the client list and name are strictly from onboarding sheet across
// all the platforms"). The GMaps Scraper app builds its clients from the same tab the same way
// (gmaps-UI src/lib/google/sync.ts: splitClientTag, later rows win), so both apps hold the same
// clients under the same tags.
//
// One merge for both writers of client_tags: the 6-hourly client sync
// (scripts/sync-clients-from-sheet.mjs) and "Sync with sheet" (src/app/api/clients/sync-sheet/route.ts).
//
//   - Clients: the "Client Abbreviation" column, split as the scraper app splits it: on " & ", " / " or
//     " AND " (with the spaces), and only when both halves are at least 3 characters, so "AB&CD" and
//     "AB & CD" stay one client. A client on two rows (the form sent twice) takes the later row.
//   - Status ("Status"), type ("Client Type") and name ("Company Name"). A blank name becomes the tag
//     (as in the scraper app): the write keeps a row's old value wherever it gets null, so a blank
//     would keep a name from some other sheet.
//   - Nothing else adds a client. The client-groups sheet ("Sheet1") and the Groups tab only give the
//     Bison group of a client this tab lists, and the owner tab only its owner. The Client Tracker tab
//     is not read.
//   - A run that would remove more than MAX_REMOVALS clients is refused (a damaged or half-read sheet
//     must not empty the list). CLIENT_SYNC_MAX_REMOVALS on a service changes the number for its
//     writer; the script also takes --max-removals=N when that many is meant.

import { cleanTag } from "./bison-groups.mjs";

export const ONBOARDING_TAB = "Onboarding Form Responses";
/** Columns A to J: Client Abbreviation (A), Status (E), Client Type (F) and Company Name (J), found by header. */
export const ONBOARDING_RANGE = `'${ONBOARDING_TAB}'!A1:J3000`;
export const MAX_REMOVALS = 25;

/**
 * The scraper app's split, as it is there: the first separator whose halves are both 3+ characters.
 * @param {string} tag the cell, trimmed
 * @returns {string[]}
 */
export function splitClientTag(tag) {
  for (const sep of [" & ", " / ", " AND "]) {
    const i = tag.indexOf(sep);
    if (i === -1) continue;
    const left = tag.slice(0, i).trim();
    const right = tag.slice(i + sep.length).trim();
    if (left.length >= 3 && right.length >= 3) return [left, right];
  }
  return [tag];
}

/**
 * @typedef {{ tag: string, name: string, status: string | null, client_type: string | null, row: number }} RosterClient
 * @typedef {{ error: string } | { error?: undefined, clients: Map<string, RosterClient>, twice: string[], nameColumn: boolean }} Roster
 */

/**
 * The onboarding tab's rows (header row first) -> its clients, or { error }.
 * @param {unknown[][]} rows
 * @returns {Roster}
 */
export function parseOnboardingRoster(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return { error: `The ${ONBOARDING_TAB} tab returned no data rows.` };
  const header = (rows[0] ?? []).map((h) => String(h ?? "").replace(/\s+/g, " ").trim());
  const find = (re) => header.findIndex((h) => re.test(h));
  const tagCol = find(/abbrev/i);
  const statusCol = find(/^status$/i);
  const typeCol = find(/^client type$/i);
  const nameCol = find(/^company name\b/i);
  if (tagCol < 0 || statusCol < 0) {
    return {
      error: `Could not find the "Client Abbreviation" and "Status" columns in the ${ONBOARDING_TAB} tab; ` +
        `got: ${header.filter(Boolean).join(" | ").slice(0, 300)}`,
    };
  }
  /** @type {Map<string, RosterClient>} */
  const clients = new Map();
  const twice = [];
  for (let i = 1; i < rows.length; i++) {
    const row = Array.isArray(rows[i]) ? rows[i] : [];
    const cell = (col) => (col < 0 ? "" : String(row[col] ?? "").trim());
    const raw = cell(tagCol);
    if (!raw) continue;
    for (const part of splitClientTag(raw)) {
      const tag = cleanTag(part);
      if (!tag) continue;
      if (clients.has(tag) && !twice.includes(tag)) twice.push(tag);
      clients.set(tag, { tag, name: cell(nameCol) || tag, status: cell(statusCol) || null, client_type: cell(typeCol) || null, row: i + 1 });
    }
  }
  if (clients.size === 0) return { error: `0 clients parsed from the ${ONBOARDING_TAB} tab.` };
  return { clients, twice, nameColumn: nameCol >= 0 };
}

// A Sheet1 or owner-tab cell that is not a client tag: blank, a header fragment, or boolean junk.
const isSheetTag = (v) => !!v && !/^(true|false|missing in group|owner|status|notes)$/i.test(v) && !/^b2[bc]\b/i.test(v);

/**
 * @typedef {{ tag: string, group_no: number | null, b2b: string | null, b2c: string | null, owner: string | null,
 *   status: string | null, name: string, client_type: string | null, source: string }} ClientRow
 */

/**
 * The rows for client_tags, from what the sheets returned.
 *   roster     parseOnboardingRoster()'s clients: the only source of clients, status, type and name.
 *   sheet1     the client-groups sheet's Sheet1 rows (header first): group 1 in column A, group 2 in B;
 *              the first listing of a tag wins. Gives a group only to a client the roster has.
 *   owners     the owner tab's rows (header first; tag in A/F, owner in B/G), or null. Owner only.
 *   groupsTab  parseGroupsTab()'s answer when the Groups tab was read: its group wins over Sheet1's.
 *              Null when it could not be read: then NO group is written (every group field is null, and
 *              the write keeps each saved group instead of putting back Sheet1's old ones).
 *   groups     BISON_GROUPS (group -> { b2b, b2c }).
 * @param {{ roster: Map<string, RosterClient>, sheet1?: unknown[][] | null, owners?: unknown[][] | null,
 *   groupsTab?: { groups: Map<string, number> } | null, groups: Record<number, { b2b: string, b2c: string }> }} p
 * @returns {{ list: ClientRow[], notOnRoster: { sheet1: string[], groupsTab: string[] }, groupsTabOverrides: string[] }}
 */
export function buildClientList({ roster, sheet1 = null, owners = null, groupsTab = null, groups }) {
  /** @type {Map<string, ClientRow>} */
  const clients = new Map();
  for (const r of roster.values()) {
    clients.set(r.tag, { tag: r.tag, group_no: null, b2b: null, b2c: null, owner: null, status: r.status, name: r.name, client_type: r.client_type, source: "onboarding" });
  }
  const notOnRoster = { sheet1: [], groupsTab: [] };
  for (const row of (sheet1 ?? []).slice(1)) {
    for (const [col, group] of [[0, 1], [1, 2]]) {
      const tag = cleanTag(Array.isArray(row) ? row[col] : "");
      if (!isSheetTag(tag)) continue;
      const c = clients.get(tag);
      if (!c) { if (!notOnRoster.sheet1.includes(tag)) notOnRoster.sheet1.push(tag); continue; }
      if (c.group_no == null) Object.assign(c, { group_no: group, ...groups[group], source: "groups_sheet" });
    }
  }
  for (const row of (owners ?? []).slice(1)) {
    if (!Array.isArray(row)) continue;
    for (const [tCol, oCol] of [[0, 1], [5, 6]]) {
      const c = clients.get(cleanTag(row[tCol]));
      const owner = String(row[oCol] ?? "").trim();
      if (c && owner) c.owner = owner;
    }
  }
  const groupsTabOverrides = [];
  if (groupsTab) {
    for (const [tag, group] of groupsTab.groups) {
      const c = clients.get(tag);
      if (!c) { notOnRoster.groupsTab.push(tag); continue; }
      if (c.group_no != null && c.group_no !== group) groupsTabOverrides.push(`${tag} ${c.group_no}→${group}`);
      Object.assign(c, { group_no: group, ...groups[group], source: "groups_tab" });
    }
  } else {
    for (const c of clients.values()) { c.group_no = null; c.b2b = null; c.b2c = null; }
  }
  return { list: [...clients.values()].sort((a, b) => a.tag.localeCompare(b.tag)), notOnRoster, groupsTabOverrides };
}

/**
 * How many clients one run may remove: the script's --max-removals=N, else CLIENT_SYNC_MAX_REMOVALS,
 * else MAX_REMOVALS. A value that is not a whole number of 0 or more is ignored.
 * @param {Record<string, string | undefined>} [env]
 * @param {string | number | null} [arg]
 */
export function maxRemovalsFrom(env = {}, arg = null) {
  for (const v of [arg, env.CLIENT_SYNC_MAX_REMOVALS]) {
    if (v == null || String(v).trim() === "") continue;
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return MAX_REMOVALS;
}

/**
 * The saved tags a write would remove, and whether that is more than one run may remove.
 * @param {string[]} savedTags
 * @param {{ tag: string }[]} list
 * @param {number} [max]
 */
export function removals(savedTags, list, max = MAX_REMOVALS) {
  const keep = new Set(list.map((c) => c.tag));
  const remove = savedTags.filter((t) => !keep.has(t)).sort();
  return { remove, tooMany: remove.length > max, max };
}

/** The refusal both writers give when a run would remove too many clients. */
export function tooManyRemovalsMessage(r) {
  return `Refusing to remove ${r.remove.length} clients in one run (more than ${r.max}): ${r.remove.slice(0, 40).join(", ")}` +
    `${r.remove.length > 40 ? ", …" : ""}. Check the ${ONBOARDING_TAB} tab. If they really left it, run ` +
    `scripts/sync-clients-from-sheet.mjs with --max-removals=${r.remove.length}.`;
}
