// A client's three pipeline template tables on the Clay tab: Companies
// (companies_v2), General (inboxes_v1) and People (people_v1), each
// one enrich_tables row per client (unique on client_tag, kind, template),
// with columns compiled from the Clay originals in enrich_originals.
//
// ensurePipelineTables() runs inside the transaction of the pull route and the
// people-run route. It refuses a client that still has a retired companies_v1
// table (D24: its pulls wait for the owner's decision), raises OriginalsMissing
// while the originals are not loaded (the routes answer 409), and otherwise
// makes or updates the three tables. compilePipelineTables() and
// diffTemplateColumns() are its dry run, read-only: what it would compile, and
// what that would change in each table (scripts/recompile-pipeline-tables.mjs,
// C6/C7). ensurePipelineKinds() is its write for some of the three tables only
// (the recompile's --kinds): the same compile, and the tables of the other
// kinds left exactly as they are. A client whose own Clay tables were
// exported has its own variant of the originals (its tag in lower case);
// every other client compiles from "default" (D15). When a client's own
// variant does not compile (a template changed since it was loaded, say), its
// tables compile from "default" instead and their note says why; the worker
// then reads them as "default", so personalisation stays off for the client.
//
// Overlays and extensions (2026-11-21): a client's variant is usually an
// overlay, only its own personalisation rows (P#57 to P#62, G#45 to G#50),
// which loadOriginals composes with "default", so the client runs every other
// step of the default (refreshed from the template client's current tables)
// and its own research and question steps. A complete variant (loaded by name
// earlier) still compiles as before. The default's extension columns (positions
// after 68, 88 and 76, original-keys.mjs) map by their keys, and a template
// column compiled from one is left out when the originals lack it.
//
// Prompt edits (migration 139, prompt-overrides.mjs): a client's own text for
// the research and question steps (P#60, P#61, G#48, G#49), typed in the Clay
// tab, replaces the original's prompt in memory when the tables compile. An
// edit that does not compile (the originals changed under it, say) is left
// out on its own: that step compiles from its original, the table's note says
// so, and every other edit and step is unchanged.

import { loadOriginals, OriginalsMissing, shapeOf } from "./compile-original.mjs";
import { keysOf } from "./original-keys.mjs";
import { firstLine, isPromptPosition, loadPromptOverrides, markPromptSources, overrideLabel, skippedNote, withPromptOverrides } from "./prompt-overrides.mjs";
import { parsePrompt } from "./prompt-text.mjs";
import { COMPANY_REFS, COMPANY_TABLE_NAME_V2, COMPANY_TEMPLATE_V2, companyColumnsV2 } from "./company-template-v2.mjs";
import { INBOX_TABLE_NAME, INBOX_TEMPLATE, inboxColumns } from "./inbox-template.mjs";
import { PEOPLE_TABLE_NAME, PEOPLE_TEMPLATE, peopleColumns } from "./people-template.mjs";
import { order } from "./formula.mjs";
import { normTag } from "./settings.mjs";

/** The three pipeline templates, by enrich_tables.kind. */
export const PIPELINE_TEMPLATES = Object.freeze({
  companies: Object.freeze({ kind: "companies", template: COMPANY_TEMPLATE_V2, name: COMPANY_TABLE_NAME_V2 }),
  inboxes: Object.freeze({ kind: "inboxes", template: INBOX_TEMPLATE, name: INBOX_TABLE_NAME }),
  people: Object.freeze({ kind: "people", template: PEOPLE_TEMPLATE, name: PEOPLE_TABLE_NAME }),
});

/** The three template kinds, in the order their tables are made and their columns written. */
export const TEMPLATE_KINDS = Object.freeze(/** @type {const} */ (["companies", "inboxes", "people"]));

/** Templates no longer worked or made (D24). */
export const RETIRED_TEMPLATES = Object.freeze(["companies_v1"]);

/** A client that still has a companies_v1 table: its pulls are refused until the owner decides (D24). */
export class RetiredV1Table extends Error {
  /** @param {string} tag */
  constructor(tag) {
    super(`${tag} still has a companies_v1 table: its pulls wait until the owner decides what happens to it (delete it, or keep it read-only under another name)`);
    this.name = "RetiredV1Table";
    this.tag = tag;
  }
}

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} Db
 * @typedef {"companies" | "inboxes" | "people"} TemplateKind
 */

/**
 * A client's own originals variant name: its tag in lower case, every run of
 * characters other than letters and digits made one underscore (so it fits
 * enrich_originals.variant). Null when nothing usable is left, or for a tag
 * that would read as "default".
 *
 * @param {string} tag
 * @returns {string | null}
 */
export function variantName(tag) {
  const v = normTag(tag).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return v && v !== "default" && /^[a-z0-9][a-z0-9_]*$/.test(v) ? v : null;
}

/**
 * Which originals a client's tables compile from: its own variant when it is
 * complete or an overlay (compile-original.mjs shapeOf), else "default".
 *
 * @param {Db} db
 * @param {string} tag
 * @returns {Promise<string>}
 */
export async function variantFor(db, tag) {
  const own = variantName(tag);
  if (!own) return "default";
  try {
    const { rows } = await db.query(`SELECT template_kind, position FROM enrich_originals WHERE variant = $1`, [own]);
    const { shape } = shapeOf(rows);
    return shape === "complete" || shape === "overlay" ? own : "default";
  } catch (e) {
    if (e?.code === "42P01") return "default"; // migration 125 not applied
    throw e;
  }
}

/**
 * Does the client still have a phase 1 (companies_v1) table?
 *
 * @param {Db} db
 * @param {string} tag
 * @returns {Promise<boolean>}
 */
export async function hasRetiredV1(db, tag) {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM enrich_tables WHERE client_tag = $1 AND template = ANY($2::text[])) AS v1`,
    [normTag(tag), [...RETIRED_TEMPLATES]]
  );
  return rows[0].v1 === true;
}

/**
 * The client's template table of one kind, made when it doesn't exist. It
 * touches no column: ensurePipelineTables() compiles them. Tests may call it
 * on its own to get a table id to write rows into.
 *
 * @param {Db} db  a client inside the caller's transaction
 * @param {string} tag
 * @param {TemplateKind} kind
 * @param {{ variant?: string, note?: string | null }} [opts]
 *   note: the table's source_note in full, instead of the one naming the variant
 *   (ensurePipelineTables' fallback note; variantOfNote must still read it)
 * @returns {Promise<{ id: string, created: boolean }>}
 */
export async function ensureTable(db, tag, kind, { variant = "default", note = null } = {}) {
  const t = PIPELINE_TEMPLATES[kind];
  if (!t) throw new Error(`Unknown template kind "${kind}"`);
  const { rows: [table] } = await db.query(
    `INSERT INTO enrich_tables (client_tag, kind, name, source_note, template)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (client_tag, kind, template) WHERE template IS NOT NULL
     DO UPDATE SET source_note = EXCLUDED.source_note
     RETURNING id, (xmax = 0) AS created`,
    [normTag(tag), t.kind, t.name, note ?? tableNote(kind, variant), t.template]
  );
  return { id: table.id, created: table.created };
}

/**
 * The note of a client's table compiled from a variant (variantOfNote reads it back).
 *
 * @param {TemplateKind} kind
 * @param {string} variant
 * @returns {string}
 */
export function tableNote(kind, variant) {
  return `Pipeline template ${PIPELINE_TEMPLATES[kind].template}, compiled from the Clay originals (variant ${variant})`;
}

/**
 * The note of a client's table compiled from "default" because its own
 * variant did not compile: variantOfNote reads "default" from it.
 *
 * @param {TemplateKind} kind
 * @param {string} own  the client's own variant
 * @param {string} reason  the first line of the compile failure
 * @returns {string}
 */
export function fallbackNote(kind, own, reason) {
  return `Pipeline template ${PIPELINE_TEMPLATES[kind].template}, compiled from the Clay originals (variant default); the client's own variant ${own} did not compile: ${reason}`;
}

/** The variant a table's columns were compiled from, as ensureTable notes it on the table. */
export function variantOfNote(note) {
  const m = /\(variant ([a-z0-9][a-z0-9_]*)\)/.exec(String(note ?? ""));
  return m ? m[1] : "default";
}

/**
 * The three templates' columns, compiled from one variant's originals. Each
 * list is checked as the worker would read it: no two columns share a key and
 * order() finds no loop. Pure: the tests and the seed's dry run use it.
 *
 * @param {import("./compile-original.mjs").Originals} originals
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null }} [opts]
 * @returns {{ companies: Array<Record<string, any>>, inboxes: Array<Record<string, any>>, people: Array<Record<string, any>> }}
 */
export function compileTemplates(originals, { settings = null } = {}) {
  const out = {
    companies: companyColumnsV2(originals),
    inboxes: inboxColumns(originals),
    people: peopleColumns(originals, settings?.people_tracks ?? null, { companyKeys: { ...keysOf("companies"), ...COMPANY_REFS } }),
  };
  markPromptSources(out, originals); // config.prompt_source on the editable steps: "edited" or "clay"
  for (const [kind, cols] of Object.entries(out)) {
    const keys = new Set();
    for (const c of cols) {
      if (keys.has(c.key)) throw new Error(`The ${kind} template has the column ${c.key} twice`);
      keys.add(c.key);
    }
    order(cols.map((c) => ({ ...c })));
  }
  return out;
}

/**
 * A client's prompt edits (prompt-overrides.mjs) applied to its originals:
 * each edit is kept only when the templates compile with it (and with the
 * edits kept before it), so one that no longer compiles is left out on its
 * own, with the first line of why, and never sends the client back to the
 * default. An edit for a position that is not editable, whose original is
 * missing, or whose stored prompt is not one the editor writes is left out
 * too. Pure: the edits are given.
 *
 * @param {import("./compile-original.mjs").Originals} originals
 * @param {import("./prompt-overrides.mjs").PromptOverride[]} overrides
 * @param {{ tag: string, settings?: import("./settings.mjs").PipelineSettings | null }} opts
 * @returns {{ originals: import("./compile-original.mjs").Originals, applied: import("./prompt-overrides.mjs").PromptOverride[],
 *   skipped: import("./prompt-overrides.mjs").SkippedOverride[] }}
 */
export function applyPromptOverrides(originals, overrides, { tag, settings = null }) {
  const variant = variantName(tag);
  /** @type {import("./prompt-overrides.mjs").PromptOverride[]} */
  const candidates = [];
  /** @type {import("./prompt-overrides.mjs").SkippedOverride[]} */
  const skipped = [];
  for (const o of overrides ?? []) {
    const at = { template_kind: o.template_kind, position: Number(o.position) };
    if (!isPromptPosition(o.template_kind, o.position)) skipped.push({ ...at, reason: "not one of the editable prompts" });
    else if (!originals.has(`${o.template_kind}:${o.position}`)) skipped.push({ ...at, reason: "its Clay original is not loaded" });
    else if (!parsePrompt(o.formula).ok) skipped.push({ ...at, reason: "the stored prompt is not one the editor writes" });
    else candidates.push({ ...o, position: Number(o.position) });
  }
  /** Null when the templates compile with these edits, else why not. */
  const fails = (list) => {
    try {
      compileTemplates(withPromptOverrides(originals, list, { variant }), { settings });
      return null;
    } catch (e) {
      if (e instanceof OriginalsMissing) throw e;
      return firstLine(e);
    }
  };
  /** @type {import("./prompt-overrides.mjs").PromptOverride[]} */
  let applied = [];
  if (candidates.length && fails(candidates) === null) applied = candidates;
  else {
    for (const o of candidates) {
      const why = fails([...applied, o]);
      if (why === null) applied.push(o);
      else skipped.push({ template_kind: o.template_kind, position: o.position, reason: `it does not compile: ${why}` });
    }
  }
  return { originals: applied.length ? withPromptOverrides(originals, applied, { variant }) : originals, applied, skipped };
}

// The compiled columns as rows ($2), each field as UPSERT_COLUMNS stores it (the defaults filled in).
const COMPILED_ROWS = `
  SELECT x.key, x.name, x.position, x.kind, x.action, x.formula, x.waterfall, coalesce(x.inputs, '{}'::jsonb) AS inputs,
         coalesce(x.config, '{}'::jsonb) AS config, x.run_if, x.data_type, x.description, x.provider,
         coalesce(x.needs_env, '{}') AS needs_env, x.phase, coalesce(x.hidden, false) AS hidden, x.clay_field_id
    FROM jsonb_to_recordset($2::jsonb) AS x(key text, name text, position int, kind text, action text, formula text,
         waterfall jsonb, inputs jsonb, config jsonb, run_if text, data_type text, description text, provider text,
         needs_env text[], phase smallint, hidden boolean, clay_field_id text)`;

/** The fields of a column UPSERT_COLUMNS compares (a column is written only when one differs), in its order. */
export const COLUMN_FIELDS = Object.freeze([
  "name", "position", "kind", "action", "formula", "waterfall", "inputs", "config", "run_if", "data_type", "description",
  "provider", "needs_env", "phase", "hidden", "clay_field_id",
]);

const UPSERT_COLUMNS = `
  INSERT INTO enrich_columns AS e (table_id, key, name, position, kind, action, formula, waterfall, inputs, config, run_if,
                                   data_type, description, provider, needs_env, phase, hidden, clay_field_id)
  SELECT $1, x.key, x.name, x.position, x.kind, x.action, x.formula, x.waterfall, x.inputs, x.config, x.run_if, x.data_type,
         x.description, x.provider, x.needs_env, x.phase, x.hidden, x.clay_field_id
    FROM (${COMPILED_ROWS}) AS x
  ON CONFLICT (table_id, key) DO UPDATE SET
    name = EXCLUDED.name, position = EXCLUDED.position, kind = EXCLUDED.kind, action = EXCLUDED.action,
    formula = EXCLUDED.formula, waterfall = EXCLUDED.waterfall, inputs = EXCLUDED.inputs, config = EXCLUDED.config,
    run_if = EXCLUDED.run_if, data_type = EXCLUDED.data_type, description = EXCLUDED.description,
    provider = EXCLUDED.provider, needs_env = EXCLUDED.needs_env, phase = EXCLUDED.phase, hidden = EXCLUDED.hidden,
    clay_field_id = EXCLUDED.clay_field_id, updated_at = now()
  WHERE (e.name, e.position, e.kind, e.action, e.formula, e.waterfall, e.inputs, e.config, e.run_if, e.data_type,
         e.description, e.provider, e.needs_env, e.phase, e.hidden, e.clay_field_id)
        IS DISTINCT FROM
        (EXCLUDED.name, EXCLUDED.position, EXCLUDED.kind, EXCLUDED.action, EXCLUDED.formula, EXCLUDED.waterfall,
         EXCLUDED.inputs, EXCLUDED.config, EXCLUDED.run_if, EXCLUDED.data_type, EXCLUDED.description, EXCLUDED.provider,
         EXCLUDED.needs_env, EXCLUDED.phase, EXCLUDED.hidden, EXCLUDED.clay_field_id)`;

// Each compiled column ($2) against the table's stored one ($1): added (none stored), or which fields would be written,
// compared exactly as UPSERT_COLUMNS compares them.
const DIFF_COLUMNS = `
  SELECT x.key, x.kind, x.action, (e.id IS NULL) AS added, e.kind AS old_kind, e.action AS old_action,
         CASE WHEN e.id IS NULL THEN '{}'::text[] ELSE array_remove(ARRAY[
           ${COLUMN_FIELDS.map((f) => `CASE WHEN e.${f} IS DISTINCT FROM x.${f} THEN '${f}' END`).join(",\n           ")}
         ], NULL) END AS changed
    FROM (${COMPILED_ROWS}) AS x
    LEFT JOIN enrich_columns e ON e.table_id = $1 AND e.key = x.key
   ORDER BY x.position, x.key`;

/**
 * What syncTemplateColumns() would do to one table, without writing: each
 * compiled column that would be added, each whose stored definition differs
 * (and in which fields, as UPSERT_COLUMNS compares them), and each stored
 * column the compile no longer has, which it would prune with its cells (and
 * how many cells that is). Reads only; a table not made yet (tableId null)
 * gets every column added.
 *
 * @param {Db} db
 * @param {string | null} tableId
 * @param {Array<Record<string, any>>} cols  one template's compiled columns (compileTemplates)
 * @returns {Promise<{ added: Array<{ key: string, kind: string, action: string | null }>,
 *   changed: Array<{ key: string, kind: string, action: string | null, old_kind: string, old_action: string | null, fields: string[] }>,
 *   pruned: Array<{ key: string, kind: string, action: string | null, cells: number }> }>}
 */
export async function diffTemplateColumns(db, tableId, cols) {
  if (!tableId) return { added: cols.map((c) => ({ key: c.key, kind: c.kind, action: c.action ?? null })), changed: [], pruned: [] };
  const { rows } = await db.query(DIFF_COLUMNS, [tableId, JSON.stringify(cols)]);
  const { rows: gone } = await db.query(
    `SELECT c.key, c.kind, c.action,
            (SELECT count(*) FROM enrich_cells x WHERE x.table_id = c.table_id AND x.column_key = c.key)::int AS cells
       FROM enrich_columns c WHERE c.table_id = $1 AND NOT (c.key = ANY($2::text[]))
      ORDER BY c.position, c.key`,
    [tableId, cols.map((c) => c.key)]
  );
  return {
    added: rows.filter((r) => r.added).map((r) => ({ key: r.key, kind: r.kind, action: r.action ?? null })),
    changed: rows
      .filter((r) => !r.added && r.changed.length)
      .map((r) => ({ key: r.key, kind: r.kind, action: r.action ?? null, old_kind: r.old_kind, old_action: r.old_action ?? null, fields: r.changed })),
    pruned: gone.map((g) => ({ key: g.key, kind: g.kind, action: g.action ?? null, cells: g.cells })),
  };
}

/**
 * Brings each template table's columns up to date with its template, compiled
 * from the variant's originals: upserts the columns by key (as
 * ensureTemplateTable did in phase 1), with clay_field_id on every compiled
 * column, and prunes the columns a template no longer has, with their cells.
 * A column whose definition is unchanged is not written. Rows already worked
 * are not re-run. Only the kinds ids names are written (ensurePipelineTables
 * names all three): a kind left out of ids is not touched.
 *
 * @param {Db} db
 * @param {Partial<Record<TemplateKind, string>>} ids  the table ids of the kinds to write
 * @param {import("./compile-original.mjs").Originals} originals
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null, variant: string }} opts
 * @returns {Promise<{ written: Record<string, number>, pruned: Record<string, string[]> }>}
 */
export async function syncTemplateColumns(db, ids, originals, { settings = null, variant }) {
  const compiled = compileTemplates(originals, { settings });
  /** @type {Record<string, number>} */
  const written = {};
  /** @type {Record<string, string[]>} */
  const pruned = {};
  for (const kind of TEMPLATE_KINDS) {
    if (!Object.hasOwn(ids, kind)) continue;
    const tableId = ids[kind];
    const cols = compiled[kind];
    const r = await db.query(`${UPSERT_COLUMNS} RETURNING e.key`, [tableId, JSON.stringify(cols)]);
    written[kind] = r.rows.length;
    const { rows: gone } = await db.query(
      `DELETE FROM enrich_columns WHERE table_id = $1 AND NOT (key = ANY($2::text[])) RETURNING key`,
      [tableId, cols.map((c) => c.key)]
    );
    pruned[kind] = gone.map((g) => g.key);
    if (pruned[kind].length) {
      await db.query(`DELETE FROM enrich_cells WHERE table_id = $1 AND column_key = ANY($2::text[])`, [tableId, pruned[kind]]);
    }
  }
  void variant;
  return { written, pruned };
}

/**
 * The per-client lock under which a client's pipeline tables are made, held to
 * the end of the caller's transaction: the same one the Maps intake and the
 * Clay tab's Create take (src/lib/enrich/gmaps.ts lockPipelineTables), so two
 * of them never make one client's tables at once.
 *
 * @param {Db} db  a client inside the caller's transaction
 * @param {string} tag
 */
export async function lockPipelineTables(db, tag) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('enrich-pipeline-tables:' || $1))`, [normTag(tag)]);
}

/**
 * What ensurePipelineTables() would compile the client's three tables from,
 * worked out without writing anything: the variant (its own, or "default"
 * when its own does not compile), why its own was set aside, its prompt edits
 * applied and left out, the originals the columns compile from
 * (compileTemplates(originals, { settings }) gives the columns) and each
 * table's note (null: the variant's usual note). Reads only, so the
 * recompile's dry run (scripts/recompile-pipeline-tables.mjs) runs it in a
 * read-only transaction. Throws RetiredV1Table or OriginalsMissing as
 * ensurePipelineTables() does.
 *
 * @param {Db} db
 * @param {string} tag
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null, base?: string }} [opts]
 * @returns {Promise<{ tag: string, own: string, variant: string, fallback: string | null,
 *   edits: ReturnType<typeof applyPromptOverrides>, originals: import("./compile-original.mjs").Originals,
 *   notes: Record<TemplateKind, string | null> }>}
 */
export async function compilePipelineTables(db, tag, { settings = null, base = "default" } = {}) {
  const t = normTag(tag);
  if (!t) throw new Error("No client tag");
  if (await hasRetiredV1(db, t)) throw new RetiredV1Table(t);
  const own = await variantFor(db, t);
  let variant = own;
  let originals = await loadOriginals(db, own, { base });
  /** @type {string | null} */
  let fallback = null;
  if (own !== "default") {
    try {
      compileTemplates(originals, { settings });
    } catch (e) {
      if (e instanceof OriginalsMissing) throw e;
      fallback = String(e?.message ?? e).split("\n")[0].slice(0, 300);
      variant = "default";
      originals = await loadOriginals(db, "default");
    }
  }
  const edits = applyPromptOverrides(originals, await loadPromptOverrides(db, t), { tag: t, settings });
  /** @param {TemplateKind} kind */
  const note = (kind) => {
    const skipped = edits.skipped.filter((s) => s.template_kind === kind);
    if (fallback == null && !skipped.length) return null;
    return `${fallback == null ? tableNote(kind, variant) : fallbackNote(kind, own, fallback)}${skippedNote(skipped)}`;
  };
  return {
    tag: t, own, variant, fallback, edits, originals: edits.originals,
    notes: { companies: note("companies"), inboxes: note("inboxes"), people: note("people") },
  };
}

/**
 * The client's three pipeline tables, made or brought up to date, compiled
 * from its variant of the originals. Runs inside the caller's transaction.
 * Throws RetiredV1Table (D24) or OriginalsMissing; the routes answer 409 to
 * both.
 *
 * A client's own variant (complete or an overlay: variantFor) that does not
 * compile with the templates of this code, for any reason but
 * OriginalsMissing, is set aside for the call: the tables compile from
 * "default", and their note names the variant and the first line of the
 * failure (fallbackNote, 300 characters at most). variantOfNote reads
 * "default" from that note, so the worker never treats them as the client's
 * own (personalisation stays off).
 *
 * The client's prompt edits (migration 139) are applied after that choice
 * (applyPromptOverrides): an edit that does not compile is left out on its
 * own, and the note of its table says so after the usual note.
 *
 * @param {Db} db  a client inside the caller's transaction
 * @param {string} tag
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null, base?: string }} [opts]
 *   base: the variant an overlay is composed with ("default"; the tests pass their own, production never does)
 * @returns {Promise<{ companies: string, inboxes: string, people: string, variant: string, own_variant: string | null,
 *   fallback: string | null, prompts: { applied: string[], skipped: import("./prompt-overrides.mjs").SkippedOverride[] },
 *   created: { companies: boolean, inboxes: boolean, people: boolean } }>}
 *   table ids, the variant they were compiled from, the client's own variant when it is loaded (else null),
 *   why its own variant was set aside (null when it was not), the prompt edits applied ("P#60") and left out,
 *   and which tables were made now
 */
export async function ensurePipelineTables(db, tag, { settings = null, base = "default" } = {}) {
  const { own, variant, fallback, edits, ids, created } = await ensurePipelineKinds(db, tag, TEMPLATE_KINDS, { settings, base });
  const all = /** @type {Record<TemplateKind, string>} */ (ids);
  const made = /** @type {Record<TemplateKind, boolean>} */ (created);
  return {
    companies: all.companies,
    inboxes: all.inboxes,
    people: all.people,
    variant,
    own_variant: own === "default" ? null : own,
    fallback,
    prompts: { applied: edits.applied.map(overrideLabel), skipped: edits.skipped },
    created: { companies: made.companies, inboxes: made.inboxes, people: made.people },
  };
}

/**
 * Some of the client's pipeline tables (kinds: one or more of TEMPLATE_KINDS),
 * made or brought up to date exactly as ensurePipelineTables() makes them,
 * which is this with all three: the same compile (compilePipelineTables: the
 * variant, its fallback, the prompt edits), then each chosen table's row and
 * note (ensureTable) and its columns (syncTemplateColumns), in the same order.
 * A kind not chosen is not written at all: its enrich_tables row (note,
 * updated_at), columns and cells stay byte for byte as they were, and each
 * table's note still names the compile its own columns came from (the worker
 * reads the variant table by table). Runs inside the caller's transaction;
 * throws as ensurePipelineTables() does. The recompile's --kinds
 * (scripts/recompile-pipeline-tables.mjs) writes through it, under the
 * client's pipeline-tables lock, its plan made again under that lock.
 *
 * @param {Db} db  a client inside the caller's transaction
 * @param {string} tag
 * @param {ReadonlyArray<TemplateKind>} kinds
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null, base?: string }} [opts]
 * @returns {Promise<Awaited<ReturnType<typeof compilePipelineTables>> & { kinds: TemplateKind[],
 *   ids: Partial<Record<TemplateKind, string>>, created: Partial<Record<TemplateKind, boolean>> }>}
 *   compilePipelineTables()'s answer, the kinds written (in TEMPLATE_KINDS order), their table ids and which were made now
 */
export async function ensurePipelineKinds(db, tag, kinds, { settings = null, base = "default" } = {}) {
  const unknown = (kinds ?? []).filter((k) => !TEMPLATE_KINDS.includes(k));
  const chosen = TEMPLATE_KINDS.filter((k) => (kinds ?? []).includes(k));
  if (unknown.length || !chosen.length) {
    throw new Error(`ensurePipelineKinds takes one or more of ${TEMPLATE_KINDS.join(", ")}, not ${JSON.stringify(kinds ?? [])}`);
  }
  const compiled = await compilePipelineTables(db, tag, { settings, base });
  /** @type {Partial<Record<TemplateKind, string>>} */
  const ids = {};
  /** @type {Partial<Record<TemplateKind, boolean>>} */
  const created = {};
  for (const kind of chosen) {
    const r = await ensureTable(db, compiled.tag, kind, { variant: compiled.variant, note: compiled.notes[kind] });
    ids[kind] = r.id;
    created[kind] = r.created;
  }
  await syncTemplateColumns(db, ids, compiled.originals, { settings, variant: compiled.variant });
  return { ...compiled, kinds: chosen, ids, created };
}
