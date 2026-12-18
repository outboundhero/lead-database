// The recompile of every client's three pipeline tables (C6 and C7, migration
// 164, build stage 6; scripts/recompile-pipeline-tables.mjs is its command).
// A Companies table is compiled once, when it is made, and again only when a
// pull or a delivery brings it up to date, so most tables stay on an older
// compile: they lack the "Duplicate of" column and the Outcome's new lines.
// The recompile brings each one up to date with ensurePipelineTables(), the
// same call the pulls make (ensurePipelineKinds() for some of the three).
//
// What must never happen: a saved paid answer paid for again. The engine
// reuses an answer while its hash ([action, config, inputs], engine.mjs) is
// unchanged, so the plan, worked out in memory for every client
// (compilePipelineTables, then diffTemplateColumns, both read-only), sorts
// each difference:
//   refused   a column that is not free (impl.cache !== false: the AI steps,
//             the website check, Reoon, the write-tos) whose action, config,
//             inputs, kind, run condition or phase would change (its answers
//             would be paid for again, or overwritten); a new column that is
//             not free (but the Facebook steps' paid columns, C8, each added
//             behind the facebook_emails switch: RECOMPILE_NEW_PAID, so a
//             client off never runs them); a column that would be pruned with
//             its cells; a column changing kind; a formula or waterfall
//             change other than the Outcome's (company_outcome, whose new
//             lines are C6's and C7's, and C8's four); and an input of the
//             "Duplicate of" column taken away (KEPT_INPUTS: the C6 review's
//             D2. Without its street input the step fails closed on every row
//             of a client on the duplicate check, so a later template that
//             dropped one is refused, never written. A recompile run from a
//             clone older than the street rule has no such refusal: the
//             duplicate check goes off before one, CLAUDE.md's off switches)
//   free      a free action's inputs, config or run condition (it runs on
//             every pass anyway): client_office and rule_match gained the Clay
//             inputs since most tables were compiled, and "Duplicate of" its
//             street input (an input added or changed, never one taken away)
//   added     a new input, formula or free action column ("Duplicate of"),
//             or one of RECOMPILE_NEW_PAID's (the Facebook steps, switched off)
//   cosmetic  names, positions, descriptions, providers and the like: no
//             hash reads them
// One refusal anywhere stops the whole run before anything is written.
//
// Kinds (the command's --kinds, 2026-12-18): a run may be limited to some of
// the three tables (companies, inboxes: the General table, people; all three
// unless it says otherwise). Only the chosen kinds are planned for writing,
// refused and written; a refusal in a kind left out never stops the run. Each
// plan still sorts the other kinds' differences (ClientPlan.unchosen), so the
// dry run prints one line for each of them (unchosenLines): what it would have
// refused there, or that it would refuse nothing. Their tables are left
// exactly as they are. C6/C7 needs only the Companies tables, and on
// 2026-12-18 the People tables lagged the templates in ten paid steps' run
// conditions, so a run of all three refused every client.
//
// --apply then works one client at a time, each in its own transaction under
// its pipeline-tables lock (lockPipelineTables, the one the pulls take):
// planned again under the lock for the same kinds, then the chosen tables
// written as ensurePipelineTables() writes them (ensurePipelineKinds, which
// ensurePipelineTables() is with all three). A client whose plan changed to a
// refusal in between is left as it was and named. Rows are not worked again:
// saved cells stay as they are, so the next pass of each row reads its answers
// from the cell cache. The command refuses until every worker running lists
// company_records, general_search, facebook_emails and company_records_street,
// asked in that order (worker-check.mjs; a refusal names the first one
// missing), and while the database is over its bulk write limit
// (headroom.mjs), whatever the kinds; its dry run always works.
//
// SET LOCAL only, never a session SET: every transaction here sets its own
// timeouts. The dry run reads inside read-only transactions.

import { ACTIONS } from "./actions.mjs";
import {
  compilePipelineTables, compileTemplates, diffTemplateColumns, ensurePipelineKinds, lockPipelineTables, PIPELINE_TEMPLATES, RetiredV1Table,
} from "./templates.mjs";
import { OriginalsMissing } from "./compile-original.mjs";
import { normTag } from "./settings.mjs";
import { readOnly, transient } from "./bulk-write.mjs";
import { FACEBOOK_FLAG } from "./facebook.mjs";
import { DUPLICATE_COLUMN } from "./company-records.mjs";

/** The template kinds, in the order they are compiled and shown. */
export const KINDS = Object.freeze(/** @type {const} */ (["companies", "inboxes", "people"]));

/** Each kind's table as the Clay tab names it. */
export const TABLE_WORDS = Object.freeze({ companies: "Companies", inboxes: "General", people: "People" });

/** Formula or waterfall columns whose definition may change in a recompile: the Outcome's new lines (C6 and C7, then C8's). */
export const RECOMPILE_ALLOWED = Object.freeze({ companies: Object.freeze(["company_outcome"]), inboxes: Object.freeze([]), people: Object.freeze([]) });

/**
 * New paid columns a recompile may add (C8): the Facebook steps' page search, page read and write-to, each only while
 * it carries the facebook_emails switch (compiled with it, so a client off skips it and nothing is paid). Any other
 * new paid column, or one of these without the switch, is refused as before.
 */
export const RECOMPILE_NEW_PAID = Object.freeze({
  companies: Object.freeze({ keys: Object.freeze(["facebook_search", "facebook_page_contact", "facebook_email_write_to"]), flag: FACEBOOK_FLAG }),
});

/**
 * May a recompile add this new column? A free one (or an input or formula) always; a paid one only when it is one of
 * RECOMPILE_NEW_PAID's for its table and carries their switch.
 *
 * @param {Kind} kind
 * @param {{ key: string, kind: string, action?: string | null, config?: Record<string, any> | null }} col  the compiled column
 */
export function newColumnAllowed(kind, col) {
  if (col.kind !== "action" || isFreeAction(col.action)) return true;
  const rule = /** @type {Record<string, { keys: readonly string[], flag: string } | undefined>} */ (RECOMPILE_NEW_PAID)[kind];
  return Boolean(rule && rule.keys.includes(col.key) && Array.isArray(col.config?.flag) && col.config.flag.includes(rule.flag));
}

/**
 * Free columns whose inputs a recompile may add to or change, never take away (the C6 review's D2): the "Duplicate
 * of" step fails closed without its street input (every row of a client on the duplicate check errors, and is parked
 * in error after three tries), so a compile that would remove an input the stored column has (a later template that
 * dropped one) is refused, never written. It guards this code and later: a recompile from a clone older than the
 * street rule has no such refusal, so the duplicate check goes off before one (CLAUDE.md's off switches).
 */
export const KEPT_INPUTS = Object.freeze({ companies: Object.freeze([DUPLICATE_COLUMN]), inboxes: Object.freeze([]), people: Object.freeze([]) });

/**
 * The inputs a recompile would take away from a KEPT_INPUTS column: the names the stored column's inputs have and the
 * compiled column's lack, sorted ([] for any other column, and for inputs only added or changed).
 *
 * @param {Kind} kind
 * @param {string} key  the column's key
 * @param {unknown} stored  the stored column's inputs (enrich_columns.inputs)
 * @param {unknown} compiled  the compiled column's inputs
 * @returns {string[]}
 */
export function inputsTakenAway(kind, key, stored, compiled) {
  if (!(/** @type {Record<string, readonly string[] | undefined>} */ (KEPT_INPUTS))[kind]?.includes(key)) return [];
  const names = (/** @type {unknown} */ x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x) : []);
  const now = new Set(names(compiled));
  return names(stored).filter((k) => !now.has(k)).sort();
}

/** The fields whose change makes a paid column pay again or overwrite its answers. */
const PAID_FIELDS = Object.freeze(["kind", "action", "config", "inputs", "run_if", "phase"]);
/** The fields of a free column whose change alters what it does (it runs on every pass anyway, so nothing is paid again). */
const FREE_FIELDS = Object.freeze(["config", "inputs", "run_if", "phase"]);

/** Is this action free (never cached: a database check)? An unknown action counts as paid. */
export const isFreeAction = (/** @type {string | null | undefined} */ action) => Boolean(action) && ACTIONS[/** @type {string} */ (action)]?.cache === false;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {"companies" | "inboxes" | "people"} Kind
 * @typedef {{ kind: Kind, key: string, why: "paid_change" | "new_paid" | "pruned" | "kind_change" | "formula_change" | "input_removed",
 *             fields?: string[], cells?: number, action?: string | null }} Refusal
 *   fields: the fields that would change (paid_change, formula_change, kind_change), or the inputs taken away (input_removed)
 * @typedef {{ tag: string, skipped: string | null, variant: string | null, fallback: string | null, kinds: Kind[],
 *   tables: Record<Kind, string | null>, refusals: Refusal[],
 *   added: Array<{ kind: Kind, key: string, column: string, action: string | null }>,   column: the new column's kind
 *   free: Array<{ kind: Kind, key: string, fields: string[] }>, allowed: Array<{ kind: Kind, key: string, fields: string[] }>,
 *   cosmetic: Array<{ kind: Kind, key: string, fields: string[] }>, pruned: Array<{ kind: Kind, key: string, cells: number }>,
 *   changes: number, unchosen: Partial<Record<Kind, { refusals: Refusal[], changes: number }>> }} ClientPlan
 *   skipped: why the client is left out (a retired companies_v1 table), else null; kinds: the kinds the run is limited to
 *   (chosenKinds; all three by default); tables: the ids of all three (null: made by the recompile); refusals, added,
 *   free, allowed, cosmetic, pruned and changes: the chosen kinds' only, changes being how many columns would be
 *   written, added or pruned (0: the chosen tables are current); unchosen: each other kind's refusals and changes,
 *   shown and never written
 */

/**
 * The kinds a run is limited to (the command's --kinds): one or more of
 * KINDS, each once, in KINDS order. Throws on a kind it doesn't know, or on
 * none.
 *
 * @param {Iterable<string> | string} [list]  the kinds, or their names joined with commas
 * @returns {Kind[]}
 */
export function chosenKinds(list = KINDS) {
  const items = typeof list === "string" ? /** @type {string} */ (list).split(",") : [...list];
  const want = [...new Set(items.map((k) => String(k).trim().toLowerCase()).filter(Boolean))];
  const unknown = want.filter((k) => !(/** @type {readonly string[]} */ (KINDS)).includes(k));
  if (unknown.length) throw new Error(`unknown kind ${unknown.join(", ")} (known: ${KINDS.join(", ")}; inboxes is the General table)`);
  if (!want.length) throw new Error(`no kind chosen (known: ${KINDS.join(", ")})`);
  return KINDS.filter((k) => want.includes(k));
}

/** The chosen kinds' tables in words: "Companies tables and their General and People tables" for all three, "Companies tables" for one. */
export function kindTables(/** @type {ReadonlyArray<Kind>} */ kinds) {
  const words = KINDS.filter((k) => kinds.includes(k)).map((k) => TABLE_WORDS[k]);
  return `${words[0]} tables${words.length > 1 ? ` and their ${words.slice(1).join(" and ")} tables` : ""}`;
}

/**
 * The clients with pipeline tables (any of the three), in tag order, or the
 * ones named (those with none are left out: there is nothing to recompile).
 *
 * @param {Db} db
 * @param {{ tags?: string[] | null, except?: string[] | null }} [opts]
 * @returns {Promise<string[]>}
 */
export async function pipelineClients(db, { tags = null, except = null } = {}) {
  const want = tags?.length ? [...new Set(tags.map(normTag).filter(Boolean))] : null;
  const skip = new Set((except ?? []).map(normTag).filter(Boolean));
  const { rows } = await db.query(
    `SELECT DISTINCT client_tag FROM enrich_tables
      WHERE template = ANY($1::text[]) AND ($2::text[] IS NULL OR client_tag = ANY($2::text[]))
      ORDER BY client_tag`,
    [KINDS.map((k) => PIPELINE_TEMPLATES[k].template), want]
  );
  return rows.map((r) => r.client_tag).filter((t) => !skip.has(t));
}

/**
 * One table's differences (diffTemplateColumns), sorted as the top of this
 * file says: the refusals, the columns added, the free steps' changes, the
 * Outcome's, the cosmetic ones and the columns pruned, and how many columns
 * would be written, added or pruned (one more for a table not made yet).
 *
 * @param {Kind} kind
 * @param {Awaited<ReturnType<typeof diffTemplateColumns>>} d
 * @param {string | null} id  the table's id (null: not made yet)
 * @param {Array<Record<string, any>>} cols  the kind's compiled columns (compileTemplates): a new paid column is allowed
 *   only as newColumnAllowed says, by its compiled switch
 * @param {Map<string, unknown>} [stored]  the stored inputs of the table's KEPT_INPUTS columns, by key: such a column
 *   that would lose an input (inputsTakenAway) is refused
 * @returns {Pick<ClientPlan, "refusals" | "added" | "free" | "allowed" | "cosmetic" | "pruned" | "changes">}
 */
function sortDiff(kind, d, id, cols, stored = new Map()) {
  /** @type {Pick<ClientPlan, "refusals" | "added" | "free" | "allowed" | "cosmetic" | "pruned" | "changes">} */
  const s = { refusals: [], added: [], free: [], allowed: [], cosmetic: [], pruned: [], changes: 0 };
  for (const a of d.added) {
    const col = cols.find((c) => c.key === a.key) ?? a;
    if (!newColumnAllowed(kind, col)) s.refusals.push({ kind, key: a.key, why: "new_paid", action: a.action });
    else s.added.push({ kind, key: a.key, column: a.kind, action: a.action });
  }
  for (const p of d.pruned) s.refusals.push({ kind, key: p.key, why: "pruned", cells: p.cells, action: p.action });
  for (const c of d.changed) {
    const paid = (c.old_kind === "action" && !isFreeAction(c.old_action)) || (c.kind === "action" && !isFreeAction(c.action));
    if (paid) {
      const hits = c.fields.filter((f) => PAID_FIELDS.includes(f));
      if (hits.length) {
        s.refusals.push({ kind, key: c.key, why: "paid_change", fields: hits, action: c.action ?? c.old_action });
        continue;
      }
      s.cosmetic.push({ kind, key: c.key, fields: c.fields });
      continue;
    }
    if (c.fields.includes("kind")) {
      s.refusals.push({ kind, key: c.key, why: "kind_change", fields: c.fields });
      continue;
    }
    const lost = c.fields.includes("inputs") ? inputsTakenAway(kind, c.key, stored.get(c.key), cols.find((x) => x.key === c.key)?.inputs) : [];
    if (lost.length) {
      s.refusals.push({ kind, key: c.key, why: "input_removed", fields: lost, action: c.action ?? c.old_action });
      continue;
    }
    const logic = c.fields.filter((f) => f === "formula" || f === "waterfall");
    if (logic.length) {
      if (RECOMPILE_ALLOWED[kind].includes(c.key)) s.allowed.push({ kind, key: c.key, fields: c.fields });
      else s.refusals.push({ kind, key: c.key, why: "formula_change", fields: logic });
      continue;
    }
    if (c.fields.some((f) => FREE_FIELDS.includes(f))) s.free.push({ kind, key: c.key, fields: c.fields });
    else s.cosmetic.push({ kind, key: c.key, fields: c.fields });
  }
  s.pruned = d.pruned.map((p) => ({ kind, key: p.key, cells: p.cells }));
  s.changes = d.added.length + d.changed.length + d.pruned.length + (id ? 0 : 1);
  return s;
}

/**
 * One client's plan: what a recompile of the chosen kinds' tables would
 * change, and whether any of it is refused (see the top of this file); the
 * other kinds' refusals and changes beside it (unchosen), never refusing the
 * plan. Reads only.
 *
 * @param {Db} db
 * @param {string} tag
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null, kinds?: Iterable<string> }} [opts]
 *   kinds: the kinds the run is limited to (chosenKinds; all three by default)
 * @returns {Promise<ClientPlan>}
 */
export async function planClient(db, tag, { settings = null, kinds = KINDS } = {}) {
  const chosen = chosenKinds(kinds);
  const t = normTag(tag);
  /** @type {ClientPlan} */
  const plan = {
    tag: t, skipped: null, variant: null, fallback: null, kinds: chosen, tables: { companies: null, inboxes: null, people: null }, refusals: [],
    added: [], free: [], allowed: [], cosmetic: [], pruned: [], changes: 0, unchosen: {},
  };
  let compiled;
  try {
    compiled = await compilePipelineTables(db, t, { settings });
  } catch (e) {
    if (e instanceof RetiredV1Table) {
      plan.skipped = "it still has a companies_v1 table (its pulls wait for the owner's decision, D24)";
      return plan;
    }
    throw e;
  }
  plan.variant = compiled.variant;
  plan.fallback = compiled.fallback;
  const cols = compileTemplates(compiled.originals, { settings });
  const { rows: tables } = await db.query(`SELECT id, kind, template FROM enrich_tables WHERE client_tag = $1 AND template = ANY($2::text[])`, [
    t, KINDS.map((k) => PIPELINE_TEMPLATES[k].template),
  ]);
  for (const kind of KINDS) {
    const id = tables.find((x) => x.kind === PIPELINE_TEMPLATES[kind].kind && x.template === PIPELINE_TEMPLATES[kind].template)?.id ?? null;
    plan.tables[kind] = id;
    // The stored inputs of the columns whose inputs are never taken away (KEPT_INPUTS), to compare with the compile.
    const kept = KEPT_INPUTS[kind];
    const stored = id && kept.length
      ? new Map((await db.query(`SELECT key, inputs FROM enrich_columns WHERE table_id = $1 AND key = ANY($2::text[])`, [id, [...kept]])).rows
        .map((r) => [r.key, r.inputs]))
      : new Map();
    const s = sortDiff(kind, await diffTemplateColumns(db, id, cols[kind]), id, cols[kind], stored);
    if (!chosen.includes(kind)) {
      plan.unchosen[kind] = { refusals: s.refusals, changes: s.changes };
      continue;
    }
    plan.refusals.push(...s.refusals);
    plan.added.push(...s.added);
    plan.free.push(...s.free);
    plan.allowed.push(...s.allowed);
    plan.cosmetic.push(...s.cosmetic);
    plan.pruned.push(...s.pruned);
    plan.changes += s.changes;
  }
  return plan;
}

/**
 * Plans every client (planClient) inside one read-only transaction per
 * client. OriginalsMissing stops the plan (nothing compiles without them).
 *
 * @param {Db & { connect?: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null, except?: string[] | null, settings?: import("./settings.mjs").PipelineSettings | null,
 *           kinds?: Iterable<string>, onClient?: (p: ClientPlan) => void }} [opts]
 *   kinds: the kinds the run is limited to (chosenKinds; all three by default)
 * @returns {Promise<ClientPlan[]>}
 */
export async function planRecompile(pool, { tags = null, except = null, settings = null, kinds = KINDS, onClient } = {}) {
  const chosen = chosenKinds(kinds);
  const clients = await pipelineClients(pool, { tags, except });
  /** @type {ClientPlan[]} */
  const plans = [];
  for (const tag of clients) {
    plans.push(await readOnly(/** @type {any} */ (pool), (c) => planClient(c, tag, { settings, kinds: chosen })));
    onClient?.(plans[plans.length - 1]);
  }
  return plans;
}

/** The refusals of a plan in words: one line for each column and reason, with how many tables. */
export function refusalLines(/** @type {ClientPlan[]} */ plans) {
  /** @type {Map<string, { text: string, tables: Set<string> }>} */
  const by = new Map();
  for (const p of plans) {
    for (const r of p.refusals) {
      const what =
        r.why === "paid_change"
          ? `the paid step ${r.key} (${TABLE_WORDS[r.kind]}) would change its ${/** @type {string[]} */ (r.fields).join(", ")}, so saved answers would be paid for again`
          : r.why === "new_paid"
            ? `a new paid step ${r.key} (${TABLE_WORDS[r.kind]}, ${r.action}) would be added`
            : r.why === "pruned"
              ? `the column ${r.key} (${TABLE_WORDS[r.kind]}) would be removed with its cells`
              : r.why === "kind_change"
                ? `the column ${r.key} (${TABLE_WORDS[r.kind]}) would change kind`
                : r.why === "input_removed"
                  ? `the input${(r.fields ?? []).length === 1 ? "" : "s"} ${(r.fields ?? []).join(", ")} of ${r.key} (${TABLE_WORDS[r.kind]}) would be taken away, ` +
                    "and a recompile never takes one of its inputs away (without its street input the duplicate check fails closed on every row)"
                  : `the ${/** @type {string[]} */ (r.fields).join(" and ")} of ${r.key} (${TABLE_WORDS[r.kind]}) would change, and only the Outcome's may`;
      const k = `${r.why}|${r.kind}|${r.key}|${(r.fields ?? []).join(",")}`;
      const e = by.get(k) ?? { text: what, tables: new Set() };
      e.tables.add(`${p.tag}:${r.kind}`);
      if (r.why === "pruned") e.text = `${what} (${r.cells} cells in this table)`;
      by.set(k, e);
    }
  }
  return [...by.values()].map((e) => `${e.text}: in ${e.tables.size} ${e.tables.size === 1 ? "table" : "tables"}`);
}

/**
 * One line for each kind a run leaves out (--kinds), so what it leaves stays
 * in sight: how many of that kind's tables the recompile would have refused,
 * and why (each reason with its columns, and in how many tables), or that it
 * would refuse none of them (and how many would change). Either way the run
 * leaves those tables as they are. No line for a run of all three.
 *
 * @param {ClientPlan[]} plans
 * @returns {string[]}
 */
export function unchosenLines(plans) {
  const live = plans.filter((p) => !p.skipped);
  if (!live.length) return [];
  const chosen = live[0].kinds ?? KINDS;
  const count = (/** @type {number} */ n) => n.toLocaleString("en-US");
  const tables = (/** @type {number} */ n) => `${count(n)} ${n === 1 ? "table" : "tables"}`;
  /** @type {string[]} */
  const lines = [];
  for (const kind of KINDS.filter((k) => !chosen.includes(k))) {
    const head = `  ${TABLE_WORDS[kind]} tables, not in --kinds (left as they are): `;
    const of = live.map((p) => ({ tag: p.tag, refusals: p.unchosen?.[kind]?.refusals ?? [], changes: p.unchosen?.[kind]?.changes ?? 0 }));
    const refused = of.filter((x) => x.refusals.length);
    if (!refused.length) {
      lines.push(`${head}none would be refused; ${count(of.filter((x) => x.changes > 0).length)} of ${tables(live.length)} would change.`);
      continue;
    }
    /** @type {Map<string, { why: Refusal["why"], fields: string[], cols: Map<string, Set<string>> }>} */
    const groups = new Map();
    for (const x of refused) {
      for (const r of x.refusals) {
        const fields = r.why === "paid_change" || r.why === "formula_change" || r.why === "input_removed" ? r.fields ?? [] : [];
        const k = `${r.why}|${fields.join(",")}`;
        const g = groups.get(k) ?? { why: r.why, fields, cols: new Map() };
        const col = r.why === "new_paid" ? `${r.key} (${r.action})` : r.key;
        g.cols.set(col, (g.cols.get(col) ?? new Set()).add(x.tag));
        groups.set(k, g);
      }
    }
    const what = [...groups.values()].map((g) => {
      const sizes = [...g.cols.values()].map((s) => s.size);
      const same = sizes.every((n) => n === sizes[0]);
      const many = g.cols.size > 1;
      const list = [...g.cols.keys()].map((c, i) => (same ? c : `${c} (${tables(sizes[i])})`)).join(", ");
      const text =
        g.why === "paid_change"
          ? `the paid step${many ? "s" : ""} ${list} would change ${many ? "their" : "its"} ${g.fields.join(", ")} (saved answers would be paid for again)`
          : g.why === "new_paid"
            ? `${many ? "new paid steps" : "a new paid step"} ${list} would be added`
            : g.why === "pruned"
              ? `the column${many ? "s" : ""} ${list} would be removed with ${many ? "their" : "its"} cells`
              : g.why === "kind_change"
                ? `the column${many ? "s" : ""} ${list} would change kind`
                : g.why === "input_removed"
                  ? `the input${g.fields.length === 1 ? "" : "s"} ${g.fields.join(", ")} of ${list} would be taken away`
                  : `the ${g.fields.join(" and ")} of ${list} would change`;
      return same ? `${text}, in ${tables(sizes[0])}` : text;
    });
    lines.push(`${head}${count(refused.length)} of ${tables(live.length)} would be refused: ${what.join("; ")}.`);
  }
  return lines;
}

/**
 * The plan in words (the dry run's report): what would change in the chosen
 * kinds' tables, the refusals, a line for each kind left out (unchosenLines)
 * and the clients left out.
 *
 * @param {ClientPlan[]} plans
 * @returns {{ ok: boolean, lines: string[], counts: Record<string, number> }}
 */
export function describePlan(plans) {
  const kinds = plans[0]?.kinds ?? [...KINDS];
  const some = kinds.length < KINDS.length;
  const live = plans.filter((p) => !p.skipped);
  const refused = live.filter((p) => p.refusals.length);
  const changing = live.filter((p) => p.changes > 0);
  const counts = {
    clients: plans.length, skipped: plans.length - live.length, current: live.length - changing.length, changing: changing.length,
    refusals: refused.reduce((n, p) => n + p.refusals.length, 0),
  };
  /** @param {(p: ClientPlan) => Array<{ kind: string, key: string, fields?: string[] }>} pick */
  const tally = (pick) => {
    /** @type {Map<string, number>} */
    const m = new Map();
    for (const p of live) {
      for (const x of pick(p)) {
        const k = `${x.kind}.${x.key}${x.fields ? ` (${x.fields.join(", ")})` : ""}`;
        m.set(k, (m.get(k) ?? 0) + 1);
      }
    }
    return [...m.entries()].map(([k, n]) => `    ${k}: ${n} ${n === 1 ? "table" : "tables"}`);
  };
  const lines = [];
  if (refused.length) {
    lines.push(`Stopped: ${refusalLines(refused).join("; ")}. Nothing written.`);
  } else {
    lines.push(
      `Dry run: ${changing.length.toLocaleString("en-US")} ${changing.length === 1 ? "client's" : "clients'"} ${kindTables(kinds)} would be recompiled ` +
        `(${counts.current.toLocaleString("en-US")} already current); no paid step changes${some ? " in them" : ""}, so no saved answer is paid for again. Nothing written.`
    );
  }
  const added = tally((p) => p.added.map((a) => ({ kind: a.kind, key: a.key })));
  if (added.length) lines.push("  Columns added:", ...added);
  const allowed = tally((p) => p.allowed);
  if (allowed.length) lines.push("  The Outcome's new lines:", ...allowed);
  const free = tally((p) => p.free);
  if (free.length) lines.push("  Free steps whose definition changes (they run on every pass anyway):", ...free);
  const cosmetic = live.reduce((n, p) => n + p.cosmetic.length, 0);
  if (cosmetic) lines.push(`  Names, positions and descriptions only: ${cosmetic.toLocaleString("en-US")} columns`);
  lines.push(...unchosenLines(plans));
  for (const p of plans.filter((x) => x.skipped)) lines.push(`  Left out: ${p.tag}: ${p.skipped}`);
  for (const p of live.filter((x) => x.fallback)) lines.push(`  ${p.tag} compiles from the default originals: its own did not compile (${p.fallback})`);
  return { ok: refused.length === 0, lines, counts };
}

/**
 * Recompiles each client's tables of the chosen kinds, one transaction a
 * client under its pipeline-tables lock: planned again under the lock for
 * those kinds (a refusal in one of them leaves the client as it was), then
 * those tables written as ensurePipelineTables() writes them
 * (ensurePipelineKinds; the other kinds' tables are not touched). A client
 * whose chosen tables are current is not written. Each client is tried up to
 * 3 times on a transient failure.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags: string[], settings?: import("./settings.mjs").PipelineSettings | null, kinds?: Iterable<string>,
 *           log?: (line: string) => void, retryMs?: number }} opts
 *   kinds: the kinds the run is limited to (chosenKinds; all three by default)
 * @returns {Promise<{ recompiled: string[], current: string[], refused: Array<{ tag: string, lines: string[] }>,
 *   failed: Array<{ tag: string, error: string }>, skipped: string[] }>}
 */
export async function applyRecompile(pool, { tags, settings = null, kinds = KINDS, log = () => {}, retryMs = 5_000 }) {
  const chosen = chosenKinds(kinds);
  const out = { recompiled: /** @type {string[]} */ ([]), current: /** @type {string[]} */ ([]), refused: /** @type {Array<{ tag: string, lines: string[] }>} */ ([]),
    failed: /** @type {Array<{ tag: string, error: string }>} */ ([]), skipped: /** @type {string[]} */ ([]) };
  for (const tag of tags) {
    for (let attempt = 1; ; attempt++) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL lock_timeout = '5s'");
        await c.query("SET LOCAL statement_timeout = '120s'");
        await lockPipelineTables(c, tag);
        const plan = await planClient(c, tag, { settings, kinds: chosen });
        if (plan.skipped) {
          await c.query("ROLLBACK");
          out.skipped.push(tag);
          log(`${tag}: left out: ${plan.skipped}`);
        } else if (plan.refusals.length) {
          await c.query("ROLLBACK");
          const lines = refusalLines([plan]);
          out.refused.push({ tag, lines });
          log(`${tag}: left as it was: ${lines.join("; ")}`);
        } else if (!plan.changes) {
          await c.query("ROLLBACK");
          out.current.push(tag);
        } else {
          await ensurePipelineKinds(c, tag, chosen, { settings });
          await c.query("COMMIT");
          out.recompiled.push(tag);
          log(`${tag}: recompiled (${plan.added.length} added, ${plan.allowed.length + plan.free.length + plan.cosmetic.length} changed)`);
        }
        break;
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        if (e instanceof OriginalsMissing) throw e;
        if (transient(e) && attempt < 3) {
          log(`${tag}: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 200)}; trying again`);
          await new Promise((r) => setTimeout(r, retryMs * attempt));
          continue;
        }
        out.failed.push({ tag, error: String(/** @type {any} */ (e)?.message ?? e).slice(0, 300) });
        log(`${tag}: failed: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 300)}`);
        break;
      } finally {
        c.release();
      }
    }
  }
  return out;
}
