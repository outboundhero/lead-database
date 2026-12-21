// New clients join the pipeline lists (2026-12-16, no migration): the
// enrichment worker's sweep (scripts/enrich-worker.mjs, every 15 minutes) puts
// every new Active client on the five pipeline client lists, enrich_settings
// company_pipeline, people_pipeline, personalisation, promotion and
// clay_search, each at value.tags: the settings sheet's "Company pulls:
// clients", "People runs: clients", "Personalisation: clients", "Promotion into
// leads: clients" and "Clay searches: clients". A Non-Cleaning or OS client
// (client-types.mjs, 2026-12-21) joins every list but personalisation.
//
// Why: a client the roster sync adds to client_tags (the client-sync cron,
// scripts/sync-clients-from-sheet.mjs, and "Sync with sheet") joined no list,
// so its pulls were refused ("... is not on the company pipeline's client list,
// so nothing was started. An admin adds it in the settings.") until an admin
// edited five fields by hand. On 2026-12-16 four Active clients were missing
// from all five lists and were added by hand. The owner's decision, the same
// day: "give the go for auto-adding new clients"; "all the leads should go to
// campaign if there is space; this is universal". Promotion is one of the five,
// so a joined client's approved contacts are promoted and, with
// promotion.auto_push on, pushed into its campaigns.
//
// D46's one exception (CLAUDE.md, "Pipeline v2"): every other paid or send
// switch ships off and covers no client; this sweep is ON while its row,
// enrich_settings.new_client_lists, is missing. It never switches a list on
// (each list keeps its own enabled), never makes or repairs a list, and never
// changes anything of a list's row but its tags.
//
// Who joins: a client_tags row whose status is Active or Healthy by the code's
// own test (lower(btrim(status)), as the Clients page, fn_client_receive_block_of
// and isActiveStatus read it), whose tag the settings sheet takes (SHEET_TAG,
// after trim and upper case: any other tag would make every later sheet save
// fail with "is not a client tag", so it is never added and is reported), and
// which the sweep has not handled before. Each joins only the lists it is not on
// yet (an entry counts by normTag, as settingsFrom reads the lists), appended at
// the end. Personalisation is left out for a client whose client_type is one the
// question steps are not written for (client-types.mjs: Non-Cleaning or OS,
// 2026-12-21, Spencer's "cleaning-only Question AI"): the shared cleaning
// question text is never written for it, and promotion needs no question from
// it while it is off that list. It joins the other four, and its tag is kept in
// personalisation_skipped (below). An admin can still add it to personalisation
// by hand, with its own text: promotion then waits for its question again
// (promote.mjs questionRequired). A handled client is never added again (except
// one in personalisation_skipped whose type is no longer Non-Cleaning or OS: it
// joins personalisation, "A retype" below), so an admin's removal sticks, across
// churn and back to Active too. A client that is not Active is not marked, so
// one that becomes Active later (or is un-churned on the Clients page, which
// writes "Healthy") joins then.
//
// A retype (2026-12-21): the sweep reads a client's type when it handles it, and
// the roster sync may change the type later. So every sweep looks again at the
// handled clients in personalisation_skipped. One found on personalisation (an
// admin added it) just leaves it, Active or not, no list written. One not on
// personalisation, Active, whose type is no longer Non-Cleaning or OS joins
// personalisation only, as a joiner like any other (the same append, the list's
// 2,000, the holds, max_per_sweep, the audit row and the log line), and leaves
// personalisation_skipped. One not on personalisation that is not Active, or is
// still Non-Cleaning or OS, stays. This happens only while personalisation is
// one of the sweep's lists and usable. So an admin's removal from
// personalisation sticks: a handled client is in personalisation_skipped only
// while it is off personalisation, from the sweep that left it off until a
// sweep finds it there (an admin added it, the client Active or not) or adds it
// (a retype). The limit: a sweep sees the lists as they are when it runs, so an
// admin's add and removal both made between two sweeps (15 minutes; longer while
// the sweep is off, held or can't use a list, or leaves personalisation out of
// its lists) are not seen; the client stays in personalisation_skipped and joins
// personalisation once it is retyped and Active. A client of a cleaning type
// when it joined and retyped Non-Cleaning or OS later stays where it is: on
// personalisation, promotion keeps waiting for its question (an admin takes it
// off).
//
// The memory, enrich_settings.new_client_lists (not on the settings sheet: it is
// not in SETTING_KEYS, src/lib/companies/server.ts, so a sheet save never reads
// or writes it, and its seen writes never make an open sheet stale):
//   { enabled: true, lists: [the five], max_per_sweep: 20, max_held_rows: 2000,
//     seen: [tags handled], baseline_at, baseline_unlisted: [tags],
//     last_joined_at, personalisation_skipped: [tags] }
// newClientListsFrom() reads it. The first run (no seen: the row missing, or
// made without it) records every Active client as handled and adds nobody
// ("from now on"); baseline_unlisted names those then not on every list. Writes
// merge with ||, so a key this module doesn't know is kept.
// personalisation_skipped (2026-12-21; absent: none): the handled Non-Cleaning
// or OS clients the sweep left off personalisation, by normTag, once each,
// sorted, merged as seen is. A sweep writes it only when it changes; the first
// run never does.
//
// A sweep (sweepNewClients) is one transaction on a client of its own:
//   S1 BEGIN; SET LOCAL lock_timeout (5 s) and statement_timeout (15 s);
//   S2 the setting row and the five list rows locked in KEY ORDER, FOR UPDATE,
//      exactly as the settings sheet's save locks them (readPipelineSettings
//      with lock, src/lib/companies/server.ts: ORDER BY key FOR UPDATE), so the
//      two can never deadlock; read under the lock, so a save that committed
//      while the sweep waited is what it sees (no lost update). A wait past the
//      lock timeout gives up with nothing written ("locked"), tried again a
//      minute later;
//   S3 the Active roster; then, for the clients joining company pulls or people
//      runs, their held rows (S3b: in every table, paused ones too);
//   S4 the first run: the row written (INSERT, or a MERGE of seen into a row
//      without it) and one audit row;
//   S5 otherwise each list that gains tags appended in SQL from the locked row
//      (the JS never writes a list's value back), the statement checking that
//      nothing but tags changed and the list stays within 2,000 clients;
//   S6 seen merged (and personalisation_skipped, when it changes); S7 one
//      audit row when anyone joined (action enrich_settings, performed_by NULL,
//      as every worker's audit row); S8 COMMIT.
// Every outcome that writes nothing ends with ROLLBACK, which drops the locks.
// The list rows' updated_at moves (trg_enrich_settings_updated_at), so a
// settings sheet loaded before a join answers 409 on save: a stale sheet can't
// drop a joined client.
//
// Holds: more than max_per_sweep (20) clients needing to join at once (a
// broken roster sync could flip many) and none joins, nothing is written, until
// the roster is fixed, max_per_sweep is raised or some are marked handled; a
// list that is missing, not {tags: [...]}, or would pass 2,000 clients and
// nobody joins until it is fixed; a setting that can't be read and nothing is
// done.
//
// A held backlog waits (2026-12-16, the production review): joining company
// pulls releases every held Maps row of the client's Companies (pipeline) table
// at the next housekeeping minute (held.mjs: up to 100,000 a minute, never held
// again), and people runs its People (pipeline) table's held upload rows, and
// the daily caps are set far above such a backlog. So a client whose join would
// set more than max_held_rows (2,000) held rows to work, counted for the lists
// it would join and in every table, paused ones too (the release queues a
// paused table's held rows as well, and they run once it is unpaused), is not
// added and not marked: it waits, every sweep, for an admin to decide (add it
// on the settings sheet, so its held rows run; raise max_held_rows; or mark it
// handled). The others in the sweep join; a waiting client doesn't count toward
// max_per_sweep.
//
// Plain JavaScript with JSDoc, for the worker and the tests: no console, no pg.

import { questionExemptType } from "./client-types.mjs";
import { COMPANY_TEMPLATE_V2 } from "./company-template-v2.mjs";
import { PEOPLE_TEMPLATE } from "./people-template.mjs";
import { normTag, resetSettingsCache } from "./settings.mjs";

/** What the worker's heartbeat lists once it runs this sweep. */
export const NEW_CLIENT_LISTS_CAPABILITY = "new_client_lists";
/** The setting row (enrich_settings.key) that is the sweep's switch and memory. */
export const NEW_CLIENT_LISTS_KEY = "new_client_lists";
/** The five lists, in the settings sheet's order (also the audit text's). */
export const NEW_CLIENT_LISTS = Object.freeze([
  Object.freeze({ key: "company_pipeline", label: "company pulls" }),
  Object.freeze({ key: "people_pipeline", label: "people runs" }),
  Object.freeze({ key: "personalisation", label: "personalisation" }),
  Object.freeze({ key: "promotion", label: "promotion" }),
  Object.freeze({ key: "clay_search", label: "Clay searches" }),
]);
export const NEW_CLIENT_LIST_KEYS = Object.freeze(NEW_CLIENT_LISTS.map((l) => l.key));
/** How often the worker sweeps (the first sweep at once). */
export const NEW_CLIENTS_EVERY_MS = 15 * 60_000;
/** The next try after a lock wait or a raced first run. */
export const NEW_CLIENTS_RETRY_MS = 60_000;
/** The most clients one sweep adds; more at once and none is added (held). */
export const NEW_CLIENTS_MAX_DEFAULT = 20;
export const NEW_CLIENTS_MAX_RANGE = Object.freeze({ min: 1, max: 500 });
/** The most clients a list holds: the sheet's TAGS_MAX (settingsFrom drops entries past it silently). */
export const NEW_CLIENTS_LIST_MAX = 2000;
/** The most held rows a client's join may set to work by itself; a client with more waits for an admin. */
export const NEW_CLIENTS_HELD_DEFAULT = 2000;
export const NEW_CLIENTS_HELD_RANGE = Object.freeze({ min: 0, max: 10_000_000 });
/**
 * The lists whose join releases a client's held rows (held.mjs), each with the template of the tables they are held in:
 * company pulls the Maps places in its Companies (pipeline) table, people runs an upload's no-email rows in its People
 * (pipeline) table.
 */
export const NEW_CLIENTS_HELD_TEMPLATES = Object.freeze({ company_pipeline: COMPANY_TEMPLATE_V2, people_pipeline: PEOPLE_TEMPLATE });
export const NEW_CLIENTS_LOCK_TIMEOUT_MS = 5000;
export const NEW_CLIENTS_STATEMENT_TIMEOUT_MS = 15000;
/**
 * A client tag the settings sheet takes: a copy of TAG_TEXT in src/lib/companies/server.ts and
 * scripts/lib/enrich/settings.mjs (scripts/test-new-client-lists.mjs checks the three match).
 */
export const SHEET_TAG = /^[A-Z0-9][A-Z0-9_&-]{0,63}$/;

/**
 * S2: the setting row and the five list rows ($1: [key, ...NEW_CLIENT_LIST_KEYS]), locked in key order with the same
 * ORDER BY key FOR UPDATE as the settings sheet's save (src/lib/companies/server.ts readPipelineSettings), so the two
 * never deadlock. A row another session committed while this waited comes back as its newest version.
 */
export const NEW_CLIENTS_LOCK_SQL = `SELECT key, value
  FROM enrich_settings
 WHERE key = ANY($1::text[])
 ORDER BY key
   FOR UPDATE`;

/** S3: the Active roster, by the code's own test (the Clients page, fn_client_receive_block_of, isActiveStatus). */
export const NEW_CLIENTS_ROSTER_SQL = `SELECT tag, client_type
  FROM client_tags
 WHERE lower(btrim(coalesce(status, ''))) IN ('active', 'healthy')
 ORDER BY tag`;

/**
 * S3b: the held rows a join would set to work ($1 the joining clients' tags, $2 the templates), per client and
 * template, in every table, paused ones too: the release queues a paused table's held rows as well (held.mjs has no
 * pause test; only the claim skips a paused table), so they would run as soon as it is unpaused, with no admin asked
 * (left out at first; counted since the post-deploy review of 2026-12-16). Each table's client is read as the release
 * reads it (fn_enrich_norm_tag, migration 129).
 */
export const NEW_CLIENTS_HELD_SQL = `SELECT public.fn_enrich_norm_tag(t.client_tag) AS tag, t.template, sum(h.n)::bigint AS n
  FROM enrich_tables t
 CROSS JOIN LATERAL (SELECT count(*) AS n FROM enrich_rows r WHERE r.table_id = t.id AND r.run_status = 'held') h
 WHERE t.template = ANY($2::text[])
   AND public.fn_enrich_norm_tag(t.client_tag) = ANY($1::text[])
 GROUP BY 1, 2`;

/** S4a: the first run with no row ($1 key, $2 the row). No row back: another sweep wrote it first ("raced"). */
export const NEW_CLIENTS_INSERT_SQL = `INSERT INTO enrich_settings (key, value, updated_by)
VALUES ($1, $2::jsonb, NULL)
ON CONFLICT (key) DO NOTHING
RETURNING key`;

/** S4b and S6: the setting row's own keys merged in ($2), every other key of the row kept. */
export const NEW_CLIENTS_MERGE_SQL = `UPDATE enrich_settings
   SET value = value || $2::jsonb, updated_by = NULL
 WHERE key = $1`;

/**
 * S5: tags appended to one list ($1 its key, $2 a JSON array of the tags it lacks), in SQL from the locked row, so the
 * JS never writes a list's value back. It checks itself: one row back with rest_same and tags_appended true and n_after
 * within 2,000, or the sweep throws and nothing is written.
 */
export const NEW_CLIENTS_APPEND_SQL = `WITH b AS (SELECT key, value FROM enrich_settings WHERE key = $1)
UPDATE enrich_settings s
   SET value = jsonb_set(s.value, '{tags}', (b.value -> 'tags') || $2::jsonb, false),
       updated_by = NULL
  FROM b
 WHERE s.key = b.key
   AND jsonb_typeof(b.value) = 'object'
   AND jsonb_typeof(b.value -> 'tags') = 'array'
RETURNING (s.value - 'tags') = (b.value - 'tags')                  AS rest_same,
          (s.value -> 'tags') = ((b.value -> 'tags') || $2::jsonb)  AS tags_appended,
          jsonb_array_length(s.value -> 'tags')                     AS n_after`;

/** S7: one audit row in the sweep's own transaction ($1 its text), so it exists exactly when the change committed. */
export const NEW_CLIENTS_AUDIT_SQL = `INSERT INTO audit_logs (action, performed_by, details)
VALUES ('enrich_settings', NULL, $1)
RETURNING id`;

const LABEL = Object.freeze(Object.fromEntries(NEW_CLIENT_LISTS.map((l) => [l.key, l.label])));
const SETTING_KEY_TEXT = /^[a-z][a-z0-9_]*$/;
const LISTS_WHY = `lists must name some of ${NEW_CLIENT_LIST_KEYS.join(", ")}, each once`;
const MAX_WHY = `max_per_sweep must be a whole number from ${NEW_CLIENTS_MAX_RANGE.min} to ${NEW_CLIENTS_MAX_RANGE.max}`;
/** A whole number with thousands commas (2000 -> "2,000"), the same on every machine. */
const thousands = (/** @type {number} */ n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const HELD_WHY = `max_held_rows must be a whole number from ${NEW_CLIENTS_HELD_RANGE.min} to ${thousands(NEW_CLIENTS_HELD_RANGE.max)}`;
/** The list a held-row template is released under (company_pipeline for companies_v2, people_pipeline for people_v1). */
const HELD_LIST_OF = Object.freeze(Object.fromEntries(Object.entries(NEW_CLIENTS_HELD_TEMPLATES).map(([k, t]) => [t, k])));
/** Postgres' largest lock_timeout or statement_timeout, in milliseconds. */
const PG_TIMEOUT_MAX = 2_147_483_647;

/** A pg Pool (it hands out clients), as against a client (as scripts/lib/clay/asks.mjs tells them apart). */
const isPool = (/** @type {any} */ db) =>
  typeof db?.connect === "function" && typeof db?.release !== "function" && typeof db?.totalCount === "number";
const isObject = (/** @type {unknown} */ v) => v !== null && typeof v === "object" && !Array.isArray(v);
const byTag = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);
const uniqueSorted = (/** @type {string[]} */ xs) => [...new Set(xs)].sort(byTag);
/** Two tag lists alike, entry by entry. */
const sameTags = (/** @type {string[]} */ a, /** @type {string[]} */ b) => a.length === b.length && a.every((t, i) => t === b[i]);
const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${n} ${n === 1 ? one : many}`;
const timeoutOr = (/** @type {unknown} */ v, /** @type {number} */ d) =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= PG_TIMEOUT_MAX ? v : d;
/** The labels of some list keys, in the sheet's order ("company pulls, people runs, ..."). */
const labelsOf = (/** @type {readonly string[] | undefined} */ keys) =>
  NEW_CLIENT_LIST_KEYS.filter((k) => (keys ?? NEW_CLIENT_LIST_KEYS).includes(k)).map((k) => LABEL[k]).join(", ");
/** At most `most` of a list for a log line, then "and N more". */
const some = (/** @type {string[]} */ xs, most = 20) => xs.slice(0, most).join(", ") + (xs.length > most ? ` and ${xs.length - most} more` : "");

/**
 * @typedef {{ ok: true, missing: boolean, enabled: boolean, lists: string[], max_per_sweep: number, max_held_rows: number,
 *             seen: string[], personalisation_skipped: string[], needsBaseline: boolean }} NewClientsSetting
 * @typedef {{ ok: false, why: string }} NewClientsBadSetting
 * @typedef {{ key: string, why: string }} UnusableList
 * @typedef {{ tag: string, lists: string[] }} Joiner
 * @typedef {{ tag: string, rows: number, lists: string[] }} Waiting
 *   a client whose join would set more than max_held_rows held rows to work: the rows, and the lists it would join
 * @typedef {{ active: string[], unfit: string[], candidates: string[], joiners: Joiner[], backlog: Waiting[],
 *             already: string[], appends: Record<string, string[]>, unusable: UnusableList[], unlisted: string[],
 *             retyped: string[], relisted: string[], skipped: string[] }} NewClientsPlan
 * @typedef {"baseline" | "joined" | "seen" | "nothing" | "no_clients" | "off" | "bad_setting" | "held" | "backlog"
 *           | "lists_unusable" | "locked" | "raced" | "unready"} NewClientsOutcome
 * @typedef {{ outcome: NewClientsOutcome, why: string | null, key: string, added: Joiner[], marked_seen: string[],
 *             held: string[], backlog: Waiting[], unfit: string[], unusable: UnusableList[],
 *             baseline: { seen: number, unlisted: string[] } | null, audit: string | null, audit_id: string | null,
 *             lists: string[], max_per_sweep: number, max_held_rows: number }} NewClientsSweep
 *   key: the setting row's key (the tests use one of their own); added: each client that joined and the lists it
 *   joined (canonical order), sorted by tag, a retyped client with personalisation alone; marked_seen: the tags this
 *   sweep recorded as handled (at a first run, every Active client); held: the clients held back by max_per_sweep,
 *   sorted; backlog: the clients waiting for an admin because of their held rows, sorted; lists, max_per_sweep and
 *   max_held_rows: the setting in effect (the defaults when it could not be read). outcome "seen": only the memory
 *   written (clients marked handled, or personalisation_skipped brought up to date), no list
 */

/**
 * The setting as stored, checked. `value` is the row's value, or undefined when there is no row (then the sweep is on,
 * with the defaults, and its next run is the first). A key it doesn't know is ignored here and kept by the writes.
 *
 * @param {unknown} value
 * @returns {NewClientsSetting | NewClientsBadSetting}
 */
export function newClientListsFrom(value) {
  if (value === undefined) {
    return {
      ok: true, missing: true, enabled: true, lists: [...NEW_CLIENT_LIST_KEYS], max_per_sweep: NEW_CLIENTS_MAX_DEFAULT,
      max_held_rows: NEW_CLIENTS_HELD_DEFAULT, seen: [], personalisation_skipped: [], needsBaseline: true,
    };
  }
  if (!isObject(value)) return { ok: false, why: "the setting is not a JSON object" };
  const v = /** @type {Record<string, unknown>} */ (value);
  const has = (/** @type {string} */ k) => Object.hasOwn(v, k);
  let enabled = true;
  if (has("enabled")) {
    if (typeof v.enabled !== "boolean") return { ok: false, why: "enabled must be true or false" };
    enabled = v.enabled;
  }
  let lists = [...NEW_CLIENT_LIST_KEYS];
  if (has("lists")) {
    const l = v.lists;
    const fine = Array.isArray(l) && l.length > 0 && new Set(l).size === l.length &&
      l.every((k) => typeof k === "string" && NEW_CLIENT_LIST_KEYS.includes(k));
    if (!fine) return { ok: false, why: LISTS_WHY };
    lists = NEW_CLIENT_LIST_KEYS.filter((k) => /** @type {unknown[]} */ (l).includes(k));
  }
  let max = NEW_CLIENTS_MAX_DEFAULT;
  if (has("max_per_sweep")) {
    const m = v.max_per_sweep;
    if (!(typeof m === "number" && Number.isInteger(m) && m >= NEW_CLIENTS_MAX_RANGE.min && m <= NEW_CLIENTS_MAX_RANGE.max)) {
      return { ok: false, why: MAX_WHY };
    }
    max = m;
  }
  let maxHeld = NEW_CLIENTS_HELD_DEFAULT;
  if (has("max_held_rows")) {
    const m = v.max_held_rows;
    if (!(typeof m === "number" && Number.isInteger(m) && m >= NEW_CLIENTS_HELD_RANGE.min && m <= NEW_CLIENTS_HELD_RANGE.max)) {
      return { ok: false, why: HELD_WHY };
    }
    maxHeld = m;
  }
  let seen = /** @type {string[]} */ ([]);
  let needsBaseline = true;
  if (has("seen")) {
    if (!Array.isArray(v.seen)) return { ok: false, why: "seen must be a list of client tags" };
    seen = uniqueSorted(v.seen.filter((t) => typeof t === "string").map(normTag).filter(Boolean));
    needsBaseline = false;
  }
  // The handled Non-Cleaning or OS clients left off personalisation (2026-12-21), read as seen is.
  let skipped = /** @type {string[]} */ ([]);
  if (has("personalisation_skipped")) {
    const s = v.personalisation_skipped;
    if (!Array.isArray(s)) return { ok: false, why: "personalisation_skipped must be a list of client tags" };
    skipped = uniqueSorted(s.filter((t) => typeof t === "string").map(normTag).filter(Boolean));
  }
  return {
    ok: true, missing: false, enabled, lists, max_per_sweep: max, max_held_rows: maxHeld, seen, personalisation_skipped: skipped, needsBaseline,
  };
}

/**
 * What a sweep would do, worked out from what it read under the lock.
 *   active      the Active tags (normTag'd) the sheet takes, once each, sorted
 *   unfit       Active, but the sheet would refuse the tag: never added, never seen
 *   candidates  active tags not in seen
 *   joiners     candidates missing from a usable list in setting.lists they would join, each with those lists
 *               (canonical order), that join: their join sets at most setting.max_held_rows held rows to work; and
 *               the retyped, each with personalisation alone; sorted by tag
 *   backlog     the other candidates missing from a usable list: each with the held rows it would set to work (only
 *               for the lists it would join) and those lists; they wait for an admin, not marked
 *   already     candidates on every list in setting.lists they would join (a question-exempt type, client-types.mjs,
 *               never joins personalisation, so that list doesn't count for it); they are only marked handled
 *   appends     per list, the joiners it gains, sorted
 *   unusable    lists in setting.lists that can't take a client: "no settings row", "not a setting object",
 *               "no client list (tags)", or "full: <n> + <k> would pass 2,000 clients" (n: the stored array's length,
 *               k: the joiners it gains)
 *   unlisted    active tags missing from a usable list they would join (what a first run reports)
 *   retyped     handled tags (in seen) in setting.personalisation_skipped, Active, not on personalisation, whose type
 *               is no longer question-exempt: they join personalisation only (also in joiners)
 *   relisted    handled tags in setting.personalisation_skipped found on personalisation (an admin added them), Active
 *               or not: they leave personalisation_skipped, no list written
 *   skipped     personalisation_skipped as a sweep that writes leaves it, sorted: the retyped and the relisted out;
 *               each handled candidate (a joiner or already) of a question-exempt type that is not on personalisation
 *               in, any other handled candidate out; the rest kept (off personalisation and not Active, still exempt,
 *               not in seen and not Active, or waiting on its held rows). With personalisation not a usable list in
 *               setting.lists, or no types, it is setting.personalisation_skipped as it is, and nobody is retyped or
 *               relisted
 * A list's entries count by normTag; entries that are not text are ignored, as settingsFrom does.
 *
 * @param {{ setting: NewClientsSetting, roster: unknown[], rows: Map<string, unknown>,
 *           held?: Map<string, Record<string, number>> | null, types?: Map<string, unknown> | null }} input
 *   roster: the Active rows' raw tags; rows: each list key's stored value (undefined: no row); held: per client
 *   (normTag'd), the held rows a join of company_pipeline and of people_pipeline would set to work (S3b); absent: none;
 *   types: per client (normTag'd), its client_tags.client_type now: a question-exempt type (client-types.mjs) is never
 *   missing from personalisation, so it never joins it; absent: every client counts as cleaning (and
 *   personalisation_skipped is left as it is)
 * @returns {NewClientsPlan}
 */
export function planNewClients({ setting, roster, rows, held = null, types = null }) {
  const fit = new Set();
  const unfitSet = new Set();
  for (const raw of roster ?? []) {
    if (typeof raw !== "string") continue;
    const t = normTag(raw);
    if (!t) continue;
    (SHEET_TAG.test(t) ? fit : unfitSet).add(t);
  }
  const active = /** @type {string[]} */ ([...fit]).sort(byTag);
  const unfit = /** @type {string[]} */ ([...unfitSet]).sort(byTag);
  const seen = new Set(setting.seen);
  const candidates = active.filter((t) => !seen.has(t));

  /** @type {UnusableList[]} */
  const unusable = [];
  /** @type {Map<string, Set<string>>} */
  const members = new Map();
  /** @type {Map<string, number>} */
  const stored = new Map();
  for (const key of setting.lists) {
    const v = rows instanceof Map ? rows.get(key) : undefined;
    const why = v === undefined ? "no settings row"
      : !isObject(v) ? "not a setting object"
      : !Array.isArray(/** @type {any} */ (v).tags) ? "no client list (tags)"
      : null;
    if (why) {
      unusable.push({ key, why });
      continue;
    }
    const tags = /** @type {unknown[]} */ (/** @type {any} */ (v).tags);
    members.set(key, new Set(tags.filter((x) => typeof x === "string").map((x) => normTag(x))));
    stored.set(key, tags.length);
  }
  const usable = setting.lists.filter((k) => members.has(k));
  // A client of a question-exempt type (Non-Cleaning, OS) is never missing from personalisation: it doesn't join it.
  const exempt = (/** @type {string} */ t) => types instanceof Map && questionExemptType(types.get(t));
  const missingFrom = (/** @type {string} */ t) => usable.filter((k) => !members.get(k)?.has(t) && !(k === "personalisation" && exempt(t)));

  /** @type {Joiner[]} */
  const joiners = [];
  /** @type {Waiting[]} */
  const backlog = [];
  const already = [];
  for (const t of candidates) {
    const lists = missingFrom(t);
    if (!lists.length) {
      if (usable.length === setting.lists.length) already.push(t);
      continue;
    }
    const h = held instanceof Map ? held.get(t) : undefined;
    const n = lists.filter((k) => Object.hasOwn(NEW_CLIENTS_HELD_TEMPLATES, k)).reduce((sum, k) => sum + (Number(h?.[k]) || 0), 0);
    if (n > setting.max_held_rows) backlog.push({ tag: t, rows: n, lists });
    else joiners.push({ tag: t, lists });
  }

  // A retype (personalisation_skipped), only where the plan can tell: personalisation a usable list of the sweep's, and
  // each client's type now given.
  const skippedBefore = setting.personalisation_skipped ?? [];
  const onPers = members.get("personalisation");
  /** @type {string[]} */
  const retyped = [];
  /** @type {string[]} */
  const relisted = [];
  let skipped = [...skippedBefore];
  if (onPers && types instanceof Map) {
    const activeSet = new Set(active);
    for (const t of skippedBefore) {
      // Not in seen (a candidate, or one taken out of seen by hand while not Active): decided with the candidates, once
      // Active.
      if (!seen.has(t)) continue;
      // Found on personalisation (an admin added it): it leaves, Active or not, so an admin's later removal sticks.
      if (onPers.has(t)) relisted.push(t);
      // Off personalisation: Active (the roster reads only the Active clients' types) and of a type no longer exempt,
      // it joins; otherwise (not Active, a tag the sheet can't take, or still exempt) it stays.
      else if (activeSet.has(t) && !exempt(t)) retyped.push(t);
    }
    // The candidates this sweep handles: one of an exempt type left off personalisation is kept, any other is not.
    const handled = [...joiners.map((j) => j.tag), ...already];
    const leftOff = (/** @type {string} */ t) => exempt(t) && !onPers.has(t);
    const out = new Set([...retyped, ...relisted, ...handled.filter((t) => !leftOff(t))]);
    skipped = uniqueSorted([...skippedBefore.filter((t) => !out.has(t)), ...handled.filter(leftOff)]);
    // A retyped client joins personalisation only (personalisation releases no held rows, so it never waits on them).
    for (const t of retyped) joiners.push({ tag: t, lists: ["personalisation"] });
    joiners.sort((a, b) => byTag(a.tag, b.tag));
  }

  /** @type {Record<string, string[]>} */
  const appends = {};
  for (const k of usable) {
    const add = joiners.filter((j) => j.lists.includes(k)).map((j) => j.tag);
    if (add.length) appends[k] = add;
  }
  for (const k of usable) {
    const n = stored.get(k) ?? 0;
    const add = appends[k]?.length ?? 0;
    if (add && n + add > NEW_CLIENTS_LIST_MAX) unusable.push({ key: k, why: `full: ${n} + ${add} would pass 2,000 clients` });
  }
  unusable.sort((a, b) => setting.lists.indexOf(a.key) - setting.lists.indexOf(b.key));
  const unlisted = active.filter((t) => missingFrom(t).length > 0);
  return { active, unfit, candidates, joiners, backlog, already, appends, unusable, unlisted, retyped, relisted, skipped };
}

/** The clients that joined, grouped by the lists they joined: "A, B (company pulls, ...); C (promotion, Clay searches)". */
function groupsText(/** @type {Joiner[]} */ added) {
  /** @type {Map<string, { tags: string[], lists: string[] }>} */
  const groups = new Map();
  for (const a of added ?? []) {
    const lists = NEW_CLIENT_LIST_KEYS.filter((k) => a.lists.includes(k));
    const id = lists.join(",");
    if (!groups.has(id)) groups.set(id, { tags: [], lists });
    groups.get(id)?.tags.push(a.tag);
  }
  return [...groups.values()].map((g) => `${g.tags.join(", ")} (${g.lists.map((k) => LABEL[k]).join(", ")})`).join("; ");
}

/**
 * The audit row of a sweep that added anyone, in the settings route's words ("Pipeline settings: ..."): tags grouped by
 * the lists they joined, groups in the order they first appear (added is sorted by tag), the lists in the sheet's order.
 *
 * @param {Joiner[]} added
 */
export function newClientsAuditText(added) {
  return `Pipeline settings: new clients joined the pipeline lists automatically: ${groupsText(added)}`;
}

/**
 * The first run's audit row.
 *
 * @param {{ seen: number, unlisted?: string[], lists?: readonly string[] }} first
 *   seen: the Active clients recorded as handled; unlisted: those not on every list then
 */
export function newClientsBaselineText({ seen, unlisted = [], lists = NEW_CLIENT_LIST_KEYS }) {
  return `Pipeline settings: new clients join the pipeline lists automatically from now on (${labelsOf(lists)}); ` +
    `first run: ${plural(seen, "Active client", "Active clients")} counted as already handled, none added` +
    (unlisted.length ? `; not on every list, left as they are: ${unlisted.join(", ")}` : "");
}

/**
 * A sweep's log lines, each starting "new client lists: ". once: false lines (a join, a first run) are logged every
 * time; once: true lines (held, a held backlog waiting, off, a list unusable, a tag the sheet can't take, a bad
 * setting, waiting for a first client, no table) are logged until the line changes or clears, by the worker. nothing,
 * seen and backlog give no line of their own (a held backlog, a list unusable or a tag the sheet can't take is still
 * reported); locked and raced are quiet, no line at all (the worker tries again in a minute).
 *
 * @param {NewClientsSweep} r
 * @returns {Array<{ kind: string, line: string, once: boolean }>}
 */
export function newClientsLogLines(r) {
  /** @type {Array<{ kind: string, line: string, once: boolean }>} */
  const lines = [];
  const say = (/** @type {string} */ kind, /** @type {string} */ line, /** @type {boolean} */ once) =>
    lines.push({ kind, line: `new client lists: ${line}`, once });
  const added = r?.added ?? [];
  if (r?.outcome === "locked" || r?.outcome === "raced") return lines;
  switch (r?.outcome) {
    case "joined": {
      // Those only marked: on every list they would join already (a Non-Cleaning or OS client is not on personalisation).
      const joined = new Set(added.map((a) => a.tag));
      const k = (r.marked_seen ?? []).filter((t) => !joined.has(t)).length;
      say("joined", `${added.length} joined: ${groupsText(added)}${k > 0 ? `; ${k} already on every list ${k === 1 ? "it" : "they"} would join, marked handled` : ""}`, false);
      break;
    }
    case "baseline": {
      const unlisted = r.baseline?.unlisted ?? [];
      say("baseline", `first run: ${plural(r.baseline?.seen ?? 0, "Active client", "Active clients")} counted as already handled, none added; ` +
        `from now on a new Active client joins ${labelsOf(r.lists)}${unlisted.length ? `; not on every list, left as they are: ${some(unlisted)}` : ""}`, false);
      break;
    }
    case "held":
      say("held", `${r.held.length} new Active clients at once, more than ${r.max_per_sweep} a sweep, so none was added: ${some(r.held)}. ` +
        "Check the client list; to let them join, raise max_per_sweep (CLAUDE.md, New clients join the pipeline lists)", true);
      break;
    case "bad_setting":
      say("bad_setting", `the setting is not valid (${r.why}): nothing is done until it is fixed`, true);
      break;
    case "off":
      say("off", `switched off (enrich_settings.${r.key ?? NEW_CLIENT_LISTS_KEY}.enabled is false)`, true);
      break;
    case "no_clients":
      say("no_clients", "the first run waits: no Active client yet", true);
      break;
    case "unready":
      say("unready", "idle: enrich_settings is missing (migration 124)", true);
      break;
    default:
      break;
  }
  if (r?.backlog?.length) {
    const b = r.backlog;
    say("backlog", `${some(b.map((x) => `${x.tag} (${thousands(x.rows)} held rows)`))} ${b.length === 1 ? "waits" : "wait"}: joining would set more ` +
      `than ${thousands(r.max_held_rows ?? NEW_CLIENTS_HELD_DEFAULT)} held rows to work (max_held_rows), so an admin decides${b.length === 1 ? "" : " for each"}: ` +
      "add it on the settings sheet (its held rows then run) or mark it handled (CLAUDE.md, New clients join the pipeline lists)", true);
  }
  if (r?.unusable?.length) {
    say("unusable", `${r.unusable.map((u) => `${u.key}: ${u.why}`).join("; ")}` +
      `${r.outcome === "lists_unusable" ? ", so no new client was added" : ", so a new client could not join"} (a list is never made or repaired here)`, true);
  }
  if (r?.unfit?.length) {
    say("unfit", `${some(r.unfit.map((t) => JSON.stringify(t.slice(0, 64))))} ${r.unfit.length === 1 ? "is" : "are"} Active but not a client tag ` +
      "the settings sheet takes, so never added", true);
  }
  return lines;
}

/**
 * One sweep (see the head of this file), in one transaction on a client of `pool`. Throws for a bad argument, and for
 * any failure other than a missing table (outcome "unready") or a lock wait past lockTimeoutMs ("locked"), after
 * ROLLBACK: nothing is written then.
 *
 * @param {any} pool  a pg Pool: the sweep runs a transaction of its own
 * @param {{ key?: string, tags?: string[] | null, now?: () => Date, lockTimeoutMs?: number, statementTimeoutMs?: number,
 *           onLocked?: ((x: { client: any, rows: Array<{ key: string, value: unknown }> }) => unknown) | null,
 *           beforeCommit?: ((x: { client: any, result: NewClientsSweep }) => unknown) | null }} [opts]
 *   key: the setting row (the tests' own; never one of the five lists); tags: only the roster rows whose normTag is in
 *   it (the tests' made-up clients), null as the worker sweeps: every client; onLocked and beforeCommit: the tests' only,
 *   called right after the lock and just before the COMMIT of a sweep that writes
 * @returns {Promise<NewClientsSweep>}
 */
export async function sweepNewClients(pool, opts = {}) {
  const o = opts ?? {};
  if (!isPool(pool)) throw new Error("sweepNewClients needs a pg Pool: it runs a transaction of its own");
  const key = o.key ?? NEW_CLIENT_LISTS_KEY;
  if (typeof key !== "string" || !SETTING_KEY_TEXT.test(key) || NEW_CLIENT_LIST_KEYS.includes(key)) {
    throw new Error("key must be a settings key (^[a-z][a-z0-9_]*$) other than one of the five lists");
  }
  const tags = o.tags ?? null;
  if (tags !== null && !(Array.isArray(tags) && tags.every((x) => typeof x === "string"))) {
    throw new Error("tags must be a list of client tags, or null");
  }
  const now = o.now ?? (() => new Date());
  if (typeof now !== "function") throw new Error("now must be a function");
  const onLocked = o.onLocked ?? null;
  const beforeCommit = o.beforeCommit ?? null;
  if (onLocked !== null && typeof onLocked !== "function") throw new Error("onLocked must be a function, or null");
  if (beforeCommit !== null && typeof beforeCommit !== "function") throw new Error("beforeCommit must be a function, or null");
  const lockMs = timeoutOr(o.lockTimeoutMs, NEW_CLIENTS_LOCK_TIMEOUT_MS);
  const statementMs = timeoutOr(o.statementTimeoutMs, NEW_CLIENTS_STATEMENT_TIMEOUT_MS);
  const scope = tags === null ? null : new Set(tags.map((t) => normTag(t)).filter(Boolean));

  /** @returns {NewClientsSweep} */
  const result = (/** @type {NewClientsOutcome} */ outcome, /** @type {Partial<NewClientsSweep>} */ extra = {}) => ({
    outcome, why: null, key, added: [], marked_seen: [], held: [], backlog: [], unfit: [], unusable: [], baseline: null, audit: null,
    audit_id: null, lists: [...NEW_CLIENT_LIST_KEYS], max_per_sweep: NEW_CLIENTS_MAX_DEFAULT, max_held_rows: NEW_CLIENTS_HELD_DEFAULT, ...extra,
  });

  /**
   * Everything between BEGIN and the end: what to answer, and whether to COMMIT.
   *
   * @param {any} c
   * @returns {Promise<{ r: NewClientsSweep, commit: boolean, listsChanged: boolean }>}
   */
  const decide = async (c) => {
    const keep = (/** @type {NewClientsSweep} */ r) => ({ r, commit: false, listsChanged: false });
    await c.query(`SET LOCAL lock_timeout = ${lockMs}`);
    await c.query(`SET LOCAL statement_timeout = ${statementMs}`);
    /** @type {{ rows: Array<{ key: string, value: unknown }> }} */
    const { rows: locked } = await c.query(NEW_CLIENTS_LOCK_SQL, [[key, ...NEW_CLIENT_LIST_KEYS]]);
    if (onLocked) await onLocked({ client: c, rows: locked.map((x) => ({ key: x.key, value: x.value })) });
    const stored = new Map(locked.map((x) => [x.key, x.value]));
    const setting = newClientListsFrom(stored.has(key) ? stored.get(key) : undefined);
    if (!setting.ok) return keep(result("bad_setting", { why: setting.why }));
    const shape = { lists: [...setting.lists], max_per_sweep: setting.max_per_sweep, max_held_rows: setting.max_held_rows };
    if (!setting.enabled) return keep(result("off", shape));

    /** @type {{ rows: Array<{ tag: unknown, client_type: unknown }> }} */
    const { rows: rosterRows } = await c.query(NEW_CLIENTS_ROSTER_SQL);
    const roster = rosterRows.map((x) => x.tag).filter((t) => scope === null || (typeof t === "string" && scope.has(normTag(t))));
    const types = new Map(rosterRows.filter((x) => typeof x.tag === "string").map((x) => [normTag(x.tag), x.client_type ?? null]));
    const listRows = new Map(NEW_CLIENT_LIST_KEYS.filter((k) => stored.has(k)).map((k) => [k, stored.get(k)]));
    let plan = planNewClients({ setting, roster, rows: listRows, types });
    const baseOf = (/** @type {NewClientsPlan} */ p) => ({ ...shape, unfit: p.unfit, unusable: p.unusable, backlog: p.backlog });
    const base = baseOf(plan);

    if (setting.needsBaseline) {
      // The first run: every Active client recorded as handled, nobody added. With nobody Active it waits, so an empty
      // or broken roster is never taken as the start.
      if (!plan.active.length) return keep(result("no_clients", base));
      const at = new Date(now()).toISOString();
      if (setting.missing) {
        const row = {
          enabled: true, lists: [...setting.lists], max_per_sweep: setting.max_per_sweep, max_held_rows: setting.max_held_rows, seen: plan.active,
          baseline_at: at, baseline_unlisted: plan.unlisted, last_joined_at: null,
        };
        const ins = await c.query(NEW_CLIENTS_INSERT_SQL, [key, JSON.stringify(row)]);
        if (!ins.rows.length) return keep(result("raced", base));
      } else {
        const merged = await c.query(NEW_CLIENTS_MERGE_SQL, [key, JSON.stringify({ seen: plan.active, baseline_at: at, baseline_unlisted: plan.unlisted })]);
        if (merged.rowCount !== 1) throw new Error(`${key}: the setting row was not written`);
      }
      const audit = newClientsBaselineText({ seen: plan.active.length, unlisted: plan.unlisted, lists: setting.lists });
      const { rows: [a] } = await c.query(NEW_CLIENTS_AUDIT_SQL, [audit]);
      const r = result("baseline", {
        ...base, marked_seen: plan.active, baseline: { seen: plan.active.length, unlisted: plan.unlisted }, audit, audit_id: String(a.id),
      });
      if (beforeCommit) await beforeCommit({ client: c, result: r });
      return { r, commit: true, listsChanged: false };
    }

    // No new client, and no retyped or relisted one in personalisation_skipped: nothing to do.
    if (!plan.candidates.length && !plan.retyped.length && !plan.relisted.length) return keep(result("nothing", base));
    const full = (/** @type {UnusableList} */ u) => u.why.startsWith("full:");
    // A list that can't take a client (missing, not {tags: [...]}) holds every join (and every change to
    // personalisation_skipped), so a handled client is always on every list in setting.lists it would join; it is named
    // before a hold.
    if (plan.unusable.some((u) => !full(u))) return keep(result("lists_unusable", base));
    // S3b, a held backlog: joining company pulls sets the client's held Maps rows to work at the next housekeeping
    // minute (people runs its held upload rows), all of them, and the daily caps are no brake. A client whose join
    // would set more than max_held_rows to work waits (backlog), not marked, for an admin to decide.
    const counting = plan.joiners.filter((j) => j.lists.some((k) => Object.hasOwn(NEW_CLIENTS_HELD_TEMPLATES, k))).map((j) => j.tag);
    if (counting.length) {
      /** @type {{ rows: Array<{ tag: string, template: string, n: string | number }> }} */
      const { rows: heldRows } = await c.query(NEW_CLIENTS_HELD_SQL, [counting, Object.values(NEW_CLIENTS_HELD_TEMPLATES)]);
      /** @type {Map<string, Record<string, number>>} */
      const held = new Map();
      for (const x of heldRows) {
        const list = HELD_LIST_OF[x.template];
        const n = Number(x.n);
        if (!list || !(n > 0)) continue;
        const per = held.get(x.tag) ?? {};
        per[list] = (per[list] ?? 0) + n;
        held.set(x.tag, per);
      }
      if (held.size) plan = planNewClients({ setting, roster, rows: listRows, held, types });
    }
    const after = baseOf(plan);
    // A circuit breaker: more clients to add at once than one sweep adds (a broken roster sync, a tag re-split) and
    // none joins, not even marked handled, until the roster is fixed or max_per_sweep is raised. A client waiting on
    // its held rows is not counted: it is never added here. A retyped client joining personalisation is counted.
    if (plan.joiners.length > setting.max_per_sweep) return keep(result("held", { ...after, held: plan.joiners.map((j) => j.tag) }));
    if (plan.unusable.some(full)) return keep(result("lists_unusable", after));
    const skippedChanged = !sameTags(plan.skipped, setting.personalisation_skipped);
    // Only clients waiting on their held rows: nothing to write.
    if (!plan.joiners.length && !plan.already.length && !skippedChanged) return keep(result("backlog", after));

    const at = new Date(now()).toISOString();
    for (const k of NEW_CLIENT_LIST_KEYS) {
      const add = plan.appends[k];
      if (!add?.length) continue;
      /** @type {{ rows: Array<{ rest_same: boolean, tags_appended: boolean, n_after: number }> }} */
      const { rows: check } = await c.query(NEW_CLIENTS_APPEND_SQL, [k, JSON.stringify(add)]);
      const fine = check.length === 1 && check[0].rest_same === true && check[0].tags_appended === true &&
        Number(check[0].n_after) <= NEW_CLIENTS_LIST_MAX;
      if (!fine) throw new Error(`${k}: changed beyond adding ${add.join(", ")}`);
    }
    // Marked handled: the new clients that joined, and those on every list they would join already (a retyped client
    // was handled before).
    const marked = uniqueSorted([...plan.joiners.map((j) => j.tag).filter((t) => !plan.retyped.includes(t)), ...plan.already]);
    const patch = {
      seen: uniqueSorted([...setting.seen, ...marked]),
      ...(skippedChanged ? { personalisation_skipped: plan.skipped } : {}),
      ...(plan.joiners.length ? { last_joined_at: at } : {}),
    };
    const merged = await c.query(NEW_CLIENTS_MERGE_SQL, [key, JSON.stringify(patch)]);
    if (merged.rowCount !== 1) throw new Error(`${key}: the setting row was not written`);
    let audit = null;
    let auditId = null;
    if (plan.joiners.length) {
      audit = newClientsAuditText(plan.joiners);
      const { rows: [a] } = await c.query(NEW_CLIENTS_AUDIT_SQL, [audit]);
      auditId = String(a.id);
    }
    const r = result(plan.joiners.length ? "joined" : "seen", {
      ...after, added: plan.joiners.map((j) => ({ tag: j.tag, lists: [...j.lists] })), marked_seen: marked, audit, audit_id: auditId,
    });
    if (beforeCommit) await beforeCommit({ client: c, result: r });
    return { r, commit: true, listsChanged: plan.joiners.length > 0 };
  };

  const c = await pool.connect();
  /** @type {unknown} */
  let broken = null;
  // A connection lost while this client is out would otherwise be an unhandled 'error' event; the failed statement
  // carries the error, and the client is dropped instead of going back to the pool.
  const onError = (/** @type {unknown} */ e) => {
    broken = e;
  };
  c.on?.("error", onError);
  try {
    await c.query("BEGIN");
    /** @type {{ r: NewClientsSweep, commit: boolean, listsChanged: boolean }} */
    let decided;
    try {
      decided = await decide(c);
      await c.query(decided.commit ? "COMMIT" : "ROLLBACK");
    } catch (e) {
      await c.query("ROLLBACK").catch((/** @type {unknown} */ e2) => {
        broken ??= e2;
      });
      const code = /** @type {any} */ (e)?.code;
      // 42P01: a table is missing (enrich_settings before migration 124). 55P03: the rows were locked by another
      // session past lock_timeout. Either way nothing was written; the worker tries again later.
      if (code === "42P01") return result("unready", { why: String(/** @type {any} */ (e)?.message ?? e).slice(0, 200) });
      if (code === "55P03") return result("locked", { why: `the settings rows were locked by another session for more than ${lockMs} ms` });
      throw e;
    }
    // This worker's other readers see the new lists at once, not after the settings cache's 30 s.
    if (decided.commit && decided.listsChanged) resetSettingsCache();
    return decided.r;
  } finally {
    c.removeListener?.("error", onError);
    c.release(broken ? /** @type {Error} */ (broken) : undefined);
  }
}
