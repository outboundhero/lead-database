// The recompile of every client's three pipeline tables (C6 and C7, migration
// 164, build stage 6; scripts/recompile-pipeline-tables.mjs is its command).
// A Companies table is compiled once, when it is made, and again only when a
// pull or a delivery brings it up to date, so most tables stay on an older
// compile: they lack the "Duplicate of" column and the Outcome's new lines.
// The recompile brings each one up to date with ensurePipelineTables(), the
// same call the pulls make.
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
//             not free; a column that would be pruned with its cells; a column
//             changing kind; and a formula or waterfall change other than the
//             Outcome's (company_outcome, whose new lines are C6's and C7's)
//   free      a free action's inputs, config or run condition (it runs on
//             every pass anyway): client_office and rule_match gained the Clay
//             inputs since most tables were compiled
//   added     a new input, formula or free action column ("Duplicate of")
//   cosmetic  names, positions, descriptions, providers and the like: no
//             hash reads them
// One refusal anywhere stops the whole run before anything is written.
//
// --apply then works one client at a time, each in its own transaction under
// its pipeline-tables lock (lockPipelineTables, the one the pulls take):
// planned again under the lock, then ensurePipelineTables(). A client whose
// plan changed to a refusal in between is left as it was and named. Rows are
// not worked again: saved cells stay as they are, so the next pass of each row
// reads its answers from the cell cache. The command refuses until the worker
// running lists company_records (worker-check.mjs) and while the database is
// over its bulk write limit (headroom.mjs); its dry run always works.
//
// SET LOCAL only, never a session SET: every transaction here sets its own
// timeouts. The dry run reads inside read-only transactions.

import { ACTIONS } from "./actions.mjs";
import {
  compilePipelineTables, compileTemplates, diffTemplateColumns, ensurePipelineTables, lockPipelineTables, PIPELINE_TEMPLATES, RetiredV1Table,
} from "./templates.mjs";
import { OriginalsMissing } from "./compile-original.mjs";
import { normTag } from "./settings.mjs";
import { readOnly, transient } from "./bulk-write.mjs";

/** The template kinds, in the order they are compiled and shown. */
export const KINDS = Object.freeze(/** @type {const} */ (["companies", "inboxes", "people"]));

/** Formula or waterfall columns whose definition may change in a recompile: the Outcome's new lines (C6 and C7). */
export const RECOMPILE_ALLOWED = Object.freeze({ companies: Object.freeze(["company_outcome"]), inboxes: Object.freeze([]), people: Object.freeze([]) });

/** The fields whose change makes a paid column pay again or overwrite its answers. */
const PAID_FIELDS = Object.freeze(["kind", "action", "config", "inputs", "run_if", "phase"]);
/** The fields of a free column whose change alters what it does (it runs on every pass anyway, so nothing is paid again). */
const FREE_FIELDS = Object.freeze(["config", "inputs", "run_if", "phase"]);

/** Is this action free (never cached: a database check)? An unknown action counts as paid. */
export const isFreeAction = (/** @type {string | null | undefined} */ action) => Boolean(action) && ACTIONS[/** @type {string} */ (action)]?.cache === false;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {"companies" | "inboxes" | "people"} Kind
 * @typedef {{ kind: Kind, key: string, why: "paid_change" | "new_paid" | "pruned" | "kind_change" | "formula_change", fields?: string[],
 *             cells?: number, action?: string | null }} Refusal
 * @typedef {{ tag: string, skipped: string | null, variant: string | null, fallback: string | null,
 *   tables: Record<Kind, string | null>, refusals: Refusal[],
 *   added: Array<{ kind: Kind, key: string, column: string, action: string | null }>,   column: the new column's kind
 *   free: Array<{ kind: Kind, key: string, fields: string[] }>, allowed: Array<{ kind: Kind, key: string, fields: string[] }>,
 *   cosmetic: Array<{ kind: Kind, key: string, fields: string[] }>, pruned: Array<{ kind: Kind, key: string, cells: number }>,
 *   changes: number }} ClientPlan
 *   skipped: why the client is left out (a retired companies_v1 table), else null; tables: the ids (null: made by the
 *   recompile); changes: how many columns would be written, added or pruned (0: the client's tables are current)
 */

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
 * One client's plan: what a recompile would change in its three tables, and
 * whether any of it is refused (see the top of this file). Reads only.
 *
 * @param {Db} db
 * @param {string} tag
 * @param {{ settings?: import("./settings.mjs").PipelineSettings | null }} [opts]
 * @returns {Promise<ClientPlan>}
 */
export async function planClient(db, tag, { settings = null } = {}) {
  const t = normTag(tag);
  /** @type {ClientPlan} */
  const plan = {
    tag: t, skipped: null, variant: null, fallback: null, tables: { companies: null, inboxes: null, people: null }, refusals: [], added: [],
    free: [], allowed: [], cosmetic: [], pruned: [], changes: 0,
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
    const d = await diffTemplateColumns(db, id, cols[kind]);
    for (const a of d.added) {
      if (a.kind === "action" && !isFreeAction(a.action)) plan.refusals.push({ kind, key: a.key, why: "new_paid", action: a.action });
      else plan.added.push({ kind, key: a.key, column: a.kind, action: a.action });
    }
    for (const p of d.pruned) plan.refusals.push({ kind, key: p.key, why: "pruned", cells: p.cells, action: p.action });
    for (const c of d.changed) {
      const paid = (c.old_kind === "action" && !isFreeAction(c.old_action)) || (c.kind === "action" && !isFreeAction(c.action));
      if (paid) {
        const hits = c.fields.filter((f) => PAID_FIELDS.includes(f));
        if (hits.length) {
          plan.refusals.push({ kind, key: c.key, why: "paid_change", fields: hits, action: c.action ?? c.old_action });
          continue;
        }
        plan.cosmetic.push({ kind, key: c.key, fields: c.fields });
        continue;
      }
      if (c.fields.includes("kind")) {
        plan.refusals.push({ kind, key: c.key, why: "kind_change", fields: c.fields });
        continue;
      }
      const logic = c.fields.filter((f) => f === "formula" || f === "waterfall");
      if (logic.length) {
        if (RECOMPILE_ALLOWED[kind].includes(c.key)) plan.allowed.push({ kind, key: c.key, fields: c.fields });
        else plan.refusals.push({ kind, key: c.key, why: "formula_change", fields: logic });
        continue;
      }
      if (c.fields.some((f) => FREE_FIELDS.includes(f))) plan.free.push({ kind, key: c.key, fields: c.fields });
      else plan.cosmetic.push({ kind, key: c.key, fields: c.fields });
    }
    plan.pruned.push(...d.pruned.map((p) => ({ kind, key: p.key, cells: p.cells })));
    plan.changes += d.added.length + d.changed.length + d.pruned.length + (id ? 0 : 1);
  }
  return plan;
}

/**
 * Plans every client (planClient) inside one read-only transaction per
 * client. OriginalsMissing stops the plan (nothing compiles without them).
 *
 * @param {Db & { connect?: () => Promise<any> }} pool
 * @param {{ tags?: string[] | null, except?: string[] | null, settings?: import("./settings.mjs").PipelineSettings | null,
 *           onClient?: (p: ClientPlan) => void }} [opts]
 * @returns {Promise<ClientPlan[]>}
 */
export async function planRecompile(pool, { tags = null, except = null, settings = null, onClient } = {}) {
  const clients = await pipelineClients(pool, { tags, except });
  /** @type {ClientPlan[]} */
  const plans = [];
  for (const tag of clients) {
    plans.push(await readOnly(/** @type {any} */ (pool), (c) => planClient(c, tag, { settings })));
    onClient?.(plans[plans.length - 1]);
  }
  return plans;
}

/** The refusals of a plan in words: one line for each column and reason, with how many tables. */
export function refusalLines(/** @type {ClientPlan[]} */ plans) {
  /** @type {Map<string, { text: string, tables: Set<string> }>} */
  const by = new Map();
  const tableWord = { companies: "Companies", inboxes: "General", people: "People" };
  for (const p of plans) {
    for (const r of p.refusals) {
      const what =
        r.why === "paid_change"
          ? `the paid step ${r.key} (${tableWord[r.kind]}) would change its ${/** @type {string[]} */ (r.fields).join(", ")}, so saved answers would be paid for again`
          : r.why === "new_paid"
            ? `a new paid step ${r.key} (${tableWord[r.kind]}, ${r.action}) would be added`
            : r.why === "pruned"
              ? `the column ${r.key} (${tableWord[r.kind]}) would be removed with its cells`
              : r.why === "kind_change"
                ? `the column ${r.key} (${tableWord[r.kind]}) would change kind`
                : `the ${/** @type {string[]} */ (r.fields).join(" and ")} of ${r.key} (${tableWord[r.kind]}) would change, and only the Outcome's may`;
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
 * The plan in words (the dry run's report): what would change, the
 * refusals, and the clients left out.
 *
 * @param {ClientPlan[]} plans
 * @returns {{ ok: boolean, lines: string[], counts: Record<string, number> }}
 */
export function describePlan(plans) {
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
      `Dry run: ${changing.length.toLocaleString("en-US")} ${changing.length === 1 ? "client's" : "clients'"} Companies tables and their General and People tables would be recompiled ` +
        `(${counts.current.toLocaleString("en-US")} already current); no paid step changes, so no saved answer is paid for again. Nothing written.`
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
  for (const p of plans.filter((x) => x.skipped)) lines.push(`  Left out: ${p.tag}: ${p.skipped}`);
  for (const p of live.filter((x) => x.fallback)) lines.push(`  ${p.tag} compiles from the default originals: its own did not compile (${p.fallback})`);
  return { ok: refused.length === 0, lines, counts };
}

/**
 * Recompiles each client's tables, one transaction a client under its
 * pipeline-tables lock: planned again under the lock (a refusal leaves the
 * client as it was), then ensurePipelineTables(). A client already current
 * is not written. Each client is tried up to 3 times on a transient failure.
 *
 * @param {Db & { connect: () => Promise<any> }} pool
 * @param {{ tags: string[], settings?: import("./settings.mjs").PipelineSettings | null, log?: (line: string) => void,
 *           retryMs?: number }} opts
 * @returns {Promise<{ recompiled: string[], current: string[], refused: Array<{ tag: string, lines: string[] }>,
 *   failed: Array<{ tag: string, error: string }>, skipped: string[] }>}
 */
export async function applyRecompile(pool, { tags, settings = null, log = () => {}, retryMs = 5_000 }) {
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
        const plan = await planClient(c, tag, { settings });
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
          await ensurePipelineTables(c, tag, { settings });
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
