import type { PoolClient } from "pg";
import { buildCompanyRequests } from "../../../scripts/lib/aiark/company-filters.mjs";
import { placeLists } from "../../../scripts/lib/aiark/filters.mjs";
import { COMPANY_SERIES_MAX } from "../../../scripts/lib/aiark/company-runs.mjs";
import { companyPullFilters } from "../../../scripts/lib/aiark/start-company-pull.mjs";
import { standardFor } from "../../../scripts/lib/aiark/standard-filters.mjs";
import { bareDomain } from "../../../scripts/lib/enrich/domain.mjs";
import {
  cleanClaySearch,
  cleanNeverContactInboxes,
  cleanOverlapSharing,
  cleanVendorCaps,
  cleanWeeklyTopup,
  MODEL_ID,
  normTag,
  settingsFrom,
} from "../../../scripts/lib/enrich/settings.mjs";
import { backfillFrom, cleanDatabaseBackfill } from "../../../scripts/lib/backfill/settings.mjs";
import { cleanNewLeadBatches, newLeadBatchesFrom } from "../../../scripts/lib/new-leads/settings.mjs";
import { cleanClientRuns, clientRunsFrom } from "../../../scripts/lib/client-runs/settings.mjs";
import { questionSettingsFrom } from "../../../scripts/lib/questions/settings.mjs";
import { competitorsFor, geo, modes } from "@/lib/aiark/server";
import { generalSearchedAt } from "@/lib/enrich/search-ledger";
import type { RowStatus, WorkerState } from "@/lib/enrich/types";
import { contactsFor } from "./people";
import {
  EFFORTS,
  MODEL_STEPS,
  VENDOR_CAPS,
  type ClaySearchSettings,
  type CompaniesPage,
  type CompanyCountResult,
  type CompanyCounts,
  type CompanyFilters,
  type CompanyFiltersInUse,
  type CompanyPlan,
  type CompanyPlanReport,
  type CompanyRow,
  type CompanyRun,
  type CompanyWorker,
  type DatabaseBackfillSettings,
  type Effort,
  type FoundBy,
  type ListHas,
  type ListHome,
  type ListSort,
  type ModelSetting,
  type ModelStep,
  type NeverContactInboxesInput,
  type NewLeadBatchesSettings,
  type OverlapSharingSettings,
  type PipelineSettings,
  type PipelineView,
  type PromotionInput,
  type PullsSettings,
  type QuestionVariablesInput,
  type QuestionVariablesSettings,
  type SettingsInput,
  type SettingsState,
  type VendorCalls,
  type WeeklyTopupSettings,
} from "./types";

export {
  aiArkClayLists,
  cleanTag,
  clientInfo,
  competitorsFor,
  creditsLeft,
  geo,
  savedPeople,
  TAG_RE,
  targetingOf,
} from "@/lib/aiark/server";
// The pull's engine (the backend half of phase 1): createCompanyRun makes or
// updates the client's template Companies table, then the aiark_company_runs
// row the worker buys from. A pull bigger than the settings' largest pull
// starts as part 1 of a chain (seriesStart), up to COMPANY_SERIES_MAX.
export { COMPANY_SERIES_MAX, companyPartSize, createCompanyRun, seriesStart } from "../../../scripts/lib/aiark/company-runs.mjs";

// Server side of the Companies tab. The request builder and the run engine are
// shared with the worker (scripts/lib/aiark/company-*.mjs); the client's rules
// and company filters are read the way the AI Ark tab reads them
// (src/lib/aiark/server.ts). This file shapes them for the page, reads the
// settings, and lists the companies (keyset pages: no OFFSET, no row limit).

type Geo = Awaited<ReturnType<typeof geo>>;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown) => (v == null ? "" : String(v).trim());
const fmt = (n: number) => n.toLocaleString("en-US");

/** Live and demo only: company pulls have no export strategy. */
export function companyModes() {
  const m = modes();
  return { live: m.live, demo: m.demo };
}

// ── Company filters and the plan ────────────────────────────────────────────

/** A client's company Clay lists, as aiArkClayLists(..., "companies") reads them. */
type ClayLists = NonNullable<NonNullable<Parameters<typeof companyPullFilters>[2]>["clay"]>;

/**
 * The company filters a pull uses, in the one list order (P3,
 * companyFiltersFor in company-filters.mjs): the size and industries saved on
 * the AI Ark tab, else the client's company Clay lists (`clay`: given only
 * while it is on the "Clay lists in AI Ark searches" switch, aiArkClayLists),
 * else a cleaning client's standard ones. Job titles, seniority and
 * departments are people filters and are not used. version is what a count or
 * pull sends back: the save's (null when nothing is saved), or "clay:<the Clay
 * lists' version>"; without the Clay lists the answer is as before P3. The
 * rule is companyPullFilters (scripts/lib/aiark/start-company-pull.mjs), which
 * a pull's start reads too, so the tab, its count and the pull never differ.
 */
export function companyFiltersFor(saved: Record<string, unknown> | null, clientType: string | null, clay: ClayLists | null = null): CompanyFiltersInUse {
  const f = companyPullFilters(saved, clientType, { clay });
  const value: CompanyFilters = { employee_bands: f.value.employee_bands, industries: f.value.industries, exclude_industries: f.value.exclude_industries };
  return {
    saved: f.saved,
    updatedAt: f.updatedAt,
    version: f.version,
    defaultsFrom: f.defaultsFrom,
    value,
    ...(f.clay ? { clay: { notSent: f.clay.notSent, renamed: f.clay.renamed } } : {}),
  };
}

/**
 * What AI Ark would be asked for a client: one Company Search per group of
 * places. A cleaning client's search leaves out the built-in competitors list
 * beside the standard keywords (`competitors`: competitorsFor() in
 * src/lib/aiark/server.ts, read by the route); `keywords` is what a pull keeps
 * for the checks after it (filters.keywords), or null.
 */
export function companyPlan(
  targeting: Record<string, unknown> | null,
  filters: CompanyFilters,
  g: Geo,
  clientType: string | null,
  competitors: Awaited<ReturnType<typeof competitorsFor>> = null
): CompanyPlan & { requests: object[]; keywords: Record<string, unknown> | null } {
  const built = buildCompanyRequests({ targeting, filters, geo: g, cleaning: standardFor(clientType, "ai_ark"), competitors: competitors ?? undefined }) as {
    requests?: object[];
    report?: CompanyPlanReport;
    notes?: string[];
    blockers?: string[];
    pullBlockers?: string[];
    keywords?: Record<string, unknown> | null;
  };
  const requests = Array.isArray(built.requests) ? built.requests : [];
  return {
    requests,
    searches: requests.length,
    report: built.report ?? { locations: { total: 0, sent: 0, requests: 0, examples: [], dropped: [] } },
    notes: built.notes ?? [],
    blockers: built.blockers ?? [],
    pullBlockers: built.pullBlockers ?? [],
    example: requests[0] ?? null,
    keywords: built.keywords ?? null,
  };
}

/**
 * The plan as the page shows it: no request bodies beyond the first, and every
 * place the searches ask for and leave out (placeLists), which the pull panel
 * shows in full. The runs route stores companyPlan's report, never these lists.
 */
export function companyPlanView(...args: Parameters<typeof companyPlan>): CompanyPlan {
  const p = companyPlan(...args);
  const places = placeLists(args[0], args[2]) as { include: string[]; exclude: string[] };
  return {
    searches: p.searches,
    report: p.report,
    notes: p.notes,
    blockers: p.blockers,
    pullBlockers: p.pullBlockers,
    example: p.example,
    placeList: places.include,
    excludePlaceList: places.exclude,
  };
}

// ── Settings (enrich_settings) ──────────────────────────────────────────────

/**
 * The settings rows this tab reads and its sheet edits (linkedin_sources:
 * migration 128; aiark_clay_lists: P3, no migration, a missing row reads as
 * off; facebook_emails: C8, no migration, a missing row reads as off;
 * promotion: 126, its switch and client list only;
 * overlap_sharing, weekly_topup, never_contact_inboxes: migrations 134 to 136;
 * database_backfill: 138, read by scripts/lib/backfill/settings.mjs, since the
 * worker's settingsFrom does not know it; question_variables: 139, read by
 * scripts/lib/questions/settings.mjs, for the same reason; new_lead_batches:
 * 153, read by scripts/lib/new-leads/settings.mjs, for the same reason;
 * clay_search: 158, the Clay searches' switch, seeded off; client_runs: 156,
 * of which the sheet reads and edits only a manager's pull, 161's
 * triggers.pull and pull block, read by scripts/lib/client-runs/settings.mjs).
 * new_client_lists (2026-12-16, scripts/lib/enrich/new-client-lists.mjs: the
 * worker's sweep that puts new Active clients on five of these rows' client
 * lists) is deliberately not one of them: the sheet never reads or writes it,
 * and its seen writes would otherwise make every open sheet stale.
 */
const SETTING_KEYS = [
  "company_pipeline", "people_pipeline", "personalisation", "spend_caps", "models", "linkedin_sources", "promotion",
  "overlap_sharing", "weekly_topup", "never_contact_inboxes", "database_backfill", "question_variables", "new_lead_batches",
  "aiark_clay_lists", "clay_search", "client_runs", "facebook_emails",
];
/** The largest pull in the settings, the size of one part of a pull: aiark_company_runs.size_requested takes at most 10,000. */
export const PULL_SIZE_LIMIT = 10_000;
const MAX_SEARCHES = 5;
const TAGS_MAX = 2_000;
/** The company row's paid web steps the pull panel prices: the website search, then the two email searches. */
const PRICED_STEPS: ModelStep[] = ["companys_website", "email_extraction_claygent", "email_extraction_claygent_2"];

/**
 * The settings, read fresh inside the caller's transaction and checked the way
 * the worker checks them (scripts/lib/enrich/settings.mjs settingsFrom): an
 * invalid value takes its default, and a model the models row holds as null or
 * invalid is unset. The worker reads them with a 30 s cache; here a saved
 * switch must apply at once. A missing row reads as its default (switched off).
 * With lock (the save), the rows are locked in key order: the worker's
 * new-client sweep (scripts/lib/enrich/new-client-lists.mjs) locks
 * company_pipeline, people_pipeline, personalisation, promotion and clay_search
 * with the same ORDER BY key FOR UPDATE, so the two never deadlock. Keep that
 * order, and keep new_client_lists out of SETTING_KEYS (its seen writes would
 * make every open sheet stale).
 */
export async function readPipelineSettings(c: PoolClient, { lock = false } = {}): Promise<SettingsState> {
  const { rows } = await c.query<{ key: string; value: unknown; version: string }>(
    `SELECT key, value, updated_at::text AS version
       FROM enrich_settings WHERE key = ANY($1::text[]) ORDER BY key${lock ? " FOR UPDATE" : ""}`,
    [SETTING_KEYS]
  );
  return { value: normalizeSettings(rows), version: rows.map((r) => `${r.key}@${r.version}`).join(";") };
}

/** The stored rows laid over the defaults, as the worker sees them (no functions: it goes to the page). */
export function normalizeSettings(rows: { key: string; value: unknown }[]): PipelineSettings {
  const s = settingsFrom(rows);
  return {
    company_pipeline: s.company_pipeline,
    people_pipeline: s.people_pipeline,
    personalisation: s.personalisation,
    spend_caps: s.spend_caps as PipelineSettings["spend_caps"],
    models: s.models as PipelineSettings["models"],
    linkedin_sources: { enabled: s.linkedin_sources.enabled, tags: [...s.linkedin_sources.tags], people_per_company: s.linkedin_sources.people_per_company },
    // A missing row (before its first save) reads as switched off.
    aiark_clay_lists: { enabled: s.aiark_clay_lists.enabled, tags: [...s.aiark_clay_lists.tags] },
    // C8: the same, no client; the page search off unless stored as true (free links first).
    facebook_emails: { enabled: s.facebook_emails.enabled, tags: [...s.facebook_emails.tags], search: s.facebook_emails.search },
    // The Clay searches (158): a missing row (before 158) reads as off with no client; run 2's numbers (161) and the
    // count's (166) as their defaults.
    clay_search: {
      ...s.clay_search,
      tags: [...s.clay_search.tags],
      run_sizes: { ...s.clay_search.run_sizes },
      at_companies: { ...s.clay_search.at_companies },
      count: { ...s.clay_search.count, tags: [...s.clay_search.count.tags] },
    },
    // Promotion's switch and client list, the push into campaigns (140), and what the sheet says of it; min_fit_score
    // and batch_max stay server side.
    promotion: {
      promote_to_leads: s.promotion.promote_to_leads,
      tags: [...s.promotion.tags],
      auto_push: s.promotion.auto_push,
      require_question: s.promotion.require_question,
      source_label: s.promotion.source_label,
    },
    overlap_sharing: {
      ...s.overlap_sharing,
      tags: [...s.overlap_sharing.tags],
      pools: Object.fromEntries(Object.entries(s.overlap_sharing.pools).map(([k, v]) => [k, [...(v as string[])]])),
      isolated_tag_suffixes: [...s.overlap_sharing.isolated_tag_suffixes],
      push_tags: [...s.overlap_sharing.push_tags],
    },
    weekly_topup: { ...s.weekly_topup, client_types: [...s.weekly_topup.client_types], pull_tags: [...s.weekly_topup.pull_tags] },
    // The filter itself never leaves the server: only whether it is loaded, where it was read and the first 12 of its sha256.
    never_contact_inboxes: {
      enabled: s.never_contact_inboxes.enabled,
      rows_per_day: s.never_contact_inboxes.rows_per_day,
      chunk_rows: s.never_contact_inboxes.chunk_rows,
      filter: {
        loaded: s.never_contact_inboxes.pattern !== null,
        source: s.never_contact_inboxes.source,
        read_at: s.never_contact_inboxes.read_at,
        sha12: s.never_contact_inboxes.sha256 ? s.never_contact_inboxes.sha256.slice(0, 12) : null,
      },
    },
    // A missing row (before 138) reads as switched off.
    database_backfill: backfillOf(rows),
    // So does question_variables before 139.
    question_variables: questionVariablesOf(rows),
    // And new_lead_batches before 153.
    new_lead_batches: newLeadBatchesOf(rows),
    // A manager's pull (161): on, and the pull block's defaults, while the row lacks them.
    pulls: pullsOf(rows),
  };
}

/** A manager's pull as clientRunsFrom reads it from client_runs (its switch and the pull block), its lists copied. */
function pullsOf(rows: { key: string; value: unknown }[]): PullsSettings {
  const r = clientRunsFrom(rows);
  return { enabled: r.triggers.pull, size: r.pull.size, presets: [...r.pull.presets], split: { ...r.pull.split }, first_pass_hours: r.pull.first_pass_hours };
}

/** new_lead_batches as newLeadBatchesFrom reads it, its lists copied. */
function newLeadBatchesOf(rows: { key: string; value: unknown }[]): NewLeadBatchesSettings {
  const n = newLeadBatchesFrom(rows) as NewLeadBatchesSettings;
  return { ...n, tags: [...n.tags], exclude_tags: [...n.exclude_tags], days: [...n.days] };
}

/** question_variables as questionSettingsFrom reads it, its client list copied. */
function questionVariablesOf(rows: { key: string; value: unknown }[]): QuestionVariablesSettings {
  const q = questionSettingsFrom(rows.find((r) => r.key === "question_variables")?.value);
  return { ...q, tags: [...q.tags] };
}

/** database_backfill as backfillFrom reads it, its client list copied. */
function backfillOf(rows: { key: string; value: unknown }[]): DatabaseBackfillSettings {
  const b = backfillFrom(rows);
  return { ...b, tags: [...b.tags] };
}

/** What a manager's page needs from the settings: the switch, and what the pull's worst case is worked out from. */
export function pipelineView(s: PipelineSettings, tag: string | null = null): PipelineView {
  const t = tag ? normTag(tag) : null;
  return {
    enabled: s.company_pipeline.enabled,
    onList: t ? s.company_pipeline.tags.includes(t) : null,
    maxPullSize: s.company_pipeline.max_pull_size,
    seriesMax: COMPANY_SERIES_MAX,
    minBalance: s.company_pipeline.min_balance,
    steps: PRICED_STEPS.map((key) => ({ key, model: s.models[key]?.model ?? null, searches: s.models[key]?.max_searches ?? 1 })),
    inboxesPerCompany: s.company_pipeline.inboxes_per_company,
    prices: s.spend_caps.openai_prices,
  };
}

const wholeIn = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null);
const amountIn = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const TAG_TEXT = /^[A-Z0-9][A-Z0-9_&-]{0,63}$/;
/** A question variables model id, as scripts/lib/questions/settings.mjs takes it. */
const QUESTION_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** A switch's client list as typed: tags upper case, once each. Errors name what was refused. */
function cleanTags(v: unknown, label: string, errors: string[]): string[] {
  if (!Array.isArray(v)) {
    errors.push(`${label}: the client list must be a list of tags.`);
    return [];
  }
  const out: string[] = [];
  const bad: string[] = [];
  for (const x of v) {
    const t = typeof x === "string" ? normTag(x) : "";
    if (!t) continue;
    if (!TAG_TEXT.test(t)) bad.push(String(x).slice(0, 40));
    else if (!out.includes(t)) out.push(t);
  }
  if (bad.length) errors.push(`${label}: ${bad.slice(0, 5).join(", ")} ${bad.length === 1 ? "is not a client tag" : "are not client tags"}.`);
  if (out.length > TAGS_MAX) errors.push(`${label}: at most ${fmt(TAGS_MAX)} clients.`);
  return out;
}

/** The sheet's model edits checked: a model id, a reasoning effort or none, and for a web step its most searches. */
function cleanModel(
  input: unknown,
  step: (typeof MODEL_STEPS)[number],
  errors: string[]
): { model: string; reasoning_effort: Effort | null; max_searches: number | null } | null {
  const m = obj(input);
  const model = typeof m.model === "string" ? m.model.trim() : "";
  const rawEffort = m.reasoning_effort;
  const effort = rawEffort === null || rawEffort === undefined || rawEffort === "" ? null : rawEffort;
  let ok = true;
  if (!MODEL_ID.test(model)) {
    errors.push(`${step.label}: the model id must be 2 to 61 characters of lower-case letters, digits, dots and dashes, starting with a letter or digit.`);
    ok = false;
  }
  if (effort !== null && !(EFFORTS as readonly unknown[]).includes(effort)) {
    errors.push(`${step.label}: the reasoning effort must be one of ${EFFORTS.join(", ")}, or not sent.`);
    ok = false;
  } else if (effort === "minimal" && /luna/.test(model)) {
    errors.push(`${step.label}: a Luna model refuses the "minimal" reasoning effort.`);
    ok = false;
  }
  let searches: number | null = null;
  if (step.tool === "web") {
    searches = wholeIn(m.max_searches, 1, MAX_SEARCHES);
    if (searches === null) {
      errors.push(`${step.label}: the most searches must be a whole number from 1 to ${MAX_SEARCHES}.`);
      ok = false;
    }
  }
  return ok ? { model, reasoning_effort: effort as Effort | null, max_searches: searches } : null;
}

type SettingsRows = {
  company_pipeline: Record<string, unknown>;
  people_pipeline: Record<string, unknown>;
  personalisation: Record<string, unknown>;
  spend_caps: Record<string, unknown>;
  models: Record<string, unknown>;
  /** Only when the sheet sent it: left out, the stored row is kept as it is. */
  linkedin_sources?: Record<string, unknown>;
  /** Only when the sheet sent it and it changes (P3: the row is made by its first save). */
  aiark_clay_lists?: Record<string, unknown>;
  /** Only when the sheet sent it and it changes (C8: the row is made by its first save). */
  facebook_emails?: Record<string, unknown>;
  /** Only when the sheet sent it and it changes (158 seeds the row off). */
  clay_search?: Record<string, unknown>;
  /** The four below: only when the sheet sent them and they change. */
  promotion?: Record<string, unknown>;
  overlap_sharing?: Record<string, unknown>;
  weekly_topup?: Record<string, unknown>;
  never_contact_inboxes?: Record<string, unknown>;
  database_backfill?: Record<string, unknown>;
  question_variables?: Record<string, unknown>;
  new_lead_batches?: Record<string, unknown>;
  /** Only when the sheet sent a manager's pull and it changes: the lead runs' own fields in the row kept as stored. */
  client_runs?: Record<string, unknown>;
};
/** LinkedIn people runs: the most people bought at one company (D-P4-6), as settingsFrom reads it. */
const PEOPLE_PER_COMPANY_MAX = 100;

/**
 * Checks the settings sheet's edits (SettingsInput) and merges them into what
 * is stored: keys the sheet doesn't edit (memory_days, openai_prices,
 * fit_score, 164's duplicates, general_search_days and bulk_write_limit_gib,
 * anything a later phase adds) are kept as stored. Returns the rows
 * to save, or the errors; `changes` says what changed, for the audit log.
 * Validation as phase 1: anything out of range is refused with its reason,
 * never quietly replaced. linkedin_sources (migration 128) is optional: left
 * out, the stored row is kept and not written. So is spend_caps'
 * vendor_calls_per_day (migration 129: the daily calls of the email finders
 * and Enrichley, checked with cleanVendorCaps): left out, the stored caps are
 * kept, and AnyAPI's cap (C8) alone may be left out too (a sheet opened
 * before it): the stored one is kept. So is promotion (126): only its switch, its client list and the
 * push into campaigns (140, auto_push) are taken, merged over the stored row
 * (batch_max, require_question, source_label and min_fit_score stay as
 * stored), and the row is written only when they change. So is
 * aiark_clay_lists (P3, "Clay lists in AI Ark searches": the switch and its
 * client list), written only when it changes; its first save makes its row.
 * So is facebook_emails (C8, "Facebook emails": the switch and its client
 * list), the same way, with its page search ("Facebook page searches", free
 * links first): on or off, and left out (a sheet opened before it) the stored
 * one is kept.
 * So is clay_search (158, the Clay searches: the switch, its client list and
 * its numbers, run 2's (161) and the Clay count's (166, count: since C10 step
 * 4 with its own switch and client list too), checked by
 * settings.mjs cleanClaySearch): a field left out keeps what is stored, and
 * the row is written only when it changes. So is
 * pulls (161, a manager's one pull on the Clay tab: client_runs.triggers.pull
 * and the pull block, checked by scripts/lib/client-runs/settings.mjs
 * cleanClientRuns): a field left out keeps what is stored, only those keys are
 * written (the lead runs' switch, triggers, steps and the rest of the row stay
 * as stored), and only when they change.
 */
export function cleanSettingsInput(
  input: unknown,
  current: PipelineSettings,
  stored: Partial<SettingsRows> = {},
  { now = new Date() }: { now?: Date } = {}
): { value: SettingsRows | null; errors: string[]; changes: string[] } {
  const errors: string[] = [];
  const body = obj(input);
  const cp = obj(body.company_pipeline);
  const pp = obj(body.people_pipeline);
  const ps = obj(body.personalisation);
  const sc = obj(body.spend_caps);
  const usd = obj(sc.openai_usd_per_day);
  const modelsIn = obj(body.models);
  const bool = (v: unknown, label: string) => {
    if (typeof v !== "boolean") errors.push(`${label} must be on or off.`);
    return v === true;
  };
  const whole = (v: unknown, lo: number, hi: number, label: string) => {
    const n = wholeIn(v, lo, hi);
    if (n === null) errors.push(`${label} must be a whole number from ${fmt(lo)} to ${fmt(hi)}.`);
    return n ?? lo;
  };
  const amount = (v: unknown, lo: number, hi: number, label: string) => {
    const n = amountIn(v, lo, hi);
    if (n === null) errors.push(`${label} must be a number from ${fmt(lo)} to ${fmt(hi)}.`);
    return n ?? lo;
  };

  const company = {
    enabled: bool(cp.enabled, "Company pulls"),
    tags: cleanTags(cp.tags, "Company pulls", errors),
    max_pull_size: whole(cp.max_pull_size, 1, PULL_SIZE_LIMIT, "The largest pull"),
    linkedin_profile_reads: bool(cp.linkedin_profile_reads, "LinkedIn profile reads"),
    inboxes_per_company: whole(cp.inboxes_per_company, 1, 30, "General inboxes per company"),
    min_balance: whole(cp.min_balance, 0, 1_000_000, "The company pulls' lowest AI Ark balance"),
  };
  const people = {
    enabled: bool(pp.enabled, "People runs"),
    tags: cleanTags(pp.tags, "People runs", errors),
    auto_buy: bool(pp.auto_buy, "Buy without a click"),
    ai_searches: bool(pp.ai_searches, "AI searches"),
    ids_per_search: whole(pp.ids_per_search, 1, 300, "Companies per search"),
    pages_per_search: whole(pp.pages_per_search, 1, 20, "Pages per search"),
    tries_per_track: whole(pp.tries_per_track, 1, 10, "Tries per role"),
    max_people_per_run: whole(pp.max_people_per_run, 1, 10_000, "People one run may buy"),
    recheck_days: whole(pp.recheck_days, 1, 365, "Days before searching a company again"),
    skip_company_when_held: bool(pp.skip_company_when_held, "Skip companies where we already have a contact"),
    min_balance: whole(pp.min_balance, 0, 1_000_000, "The people runs' lowest AI Ark balance"),
  };
  const personal = {
    enabled: bool(ps.enabled, "Personalisation"),
    tags: cleanTags(ps.tags, "Personalisation", errors),
    shared_text_ok: bool(ps.shared_text_ok, "Shared personalisation text"),
  };
  const caps = {
    reoon_checks_per_day: whole(sc.reoon_checks_per_day, 0, 100_000, "Reoon checks a day"),
    openai_usd_per_day: {
      pipeline: amount(usd.pipeline, 0, 10_000, "OpenAI dollars a day for the pipeline"),
      fit: amount(usd.fit, 0, 10_000, "OpenAI dollars a day for fit scoring"),
    },
  };
  // Left out (an older sheet, or a save that doesn't touch them): the stored caps are kept. AnyAPI's alone may be left
  // out (a sheet opened before C8): cleanVendorCaps leaves it out, and the stored one is kept.
  let vendor: Partial<VendorCalls> | null = null;
  if (sc.vendor_calls_per_day !== undefined) {
    const v = cleanVendorCaps(sc.vendor_calls_per_day);
    if (v.value) vendor = v.value;
    else errors.push(...v.errors);
  }
  const steps = MODEL_STEPS.map((step) => ({ step, m: cleanModel(modelsIn[step.key], step, errors) }));
  // Left out (an older sheet, or a save that doesn't touch it): kept as stored, not written.
  let linkedin: { enabled: boolean; tags: string[]; people_per_company: number } | null = null;
  if (body.linkedin_sources !== undefined) {
    const raw = body.linkedin_sources;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("LinkedIn searches: must be the switch, its client list and the people a company.");
    } else {
      const ls = raw as Record<string, unknown>;
      linkedin = {
        enabled: bool(ls.enabled, "LinkedIn searches"),
        tags: cleanTags(ls.tags, "LinkedIn searches", errors),
        people_per_company: whole(ls.people_per_company, 1, PEOPLE_PER_COMPANY_MAX, "People a company (LinkedIn people runs)"),
      };
    }
  }
  // Clay lists in AI Ark searches (P3): the switch and its client list. Left out (an older sheet): kept as stored, not
  // written. No migration: the row is made by the first save that changes it.
  let clayLists: { enabled: boolean; tags: string[] } | null = null;
  if (body.aiark_clay_lists !== undefined) {
    const raw = body.aiark_clay_lists;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Clay lists in AI Ark searches: must be the switch and its client list.");
    } else {
      const cl = raw as Record<string, unknown>;
      clayLists = { enabled: bool(cl.enabled, "Clay lists in AI Ark searches"), tags: cleanTags(cl.tags, "Clay lists in AI Ark searches", errors) };
    }
  }
  // Facebook emails (C8): the switch, its client list and its page search (free links first: on only when true). Left
  // out (an older sheet): kept as stored, not written; its search alone left out (a sheet opened before it): the stored
  // one is kept. No migration: the row is made by the first save that changes it.
  let facebookEmails: { enabled: boolean; tags: string[]; search: boolean } | null = null;
  if (body.facebook_emails !== undefined) {
    const raw = body.facebook_emails;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Facebook emails: must be the switch and its client list.");
    } else {
      const fe = raw as Record<string, unknown>;
      facebookEmails = {
        enabled: bool(fe.enabled, "Facebook emails"),
        tags: cleanTags(fe.tags, "Facebook emails", errors),
        search: fe.search === undefined ? current.facebook_emails.search === true : bool(fe.search, "Facebook page searches"),
      };
    }
  }
  // The Clay searches (158): the switch, its client list and its numbers, checked by settings.mjs against the row as
  // stored (a field left out keeps its stored value). Left out (an older sheet): kept as stored, not written.
  let claySearch: ClaySearchSettings | null = null;
  if (body.clay_search !== undefined) {
    const v = cleanClaySearch(body.clay_search, stored.clay_search);
    if (v.value) claySearch = v.value as ClaySearchSettings;
    else errors.push(...v.errors);
  }
  // Promotion into leads (126): the switch and its client list, as the other
  // pipeline switches, and the push of the leads it adds into the clients'
  // campaigns (140; left out by an older sheet, it keeps what is stored). Left
  // out (an older sheet): kept as stored, not written.
  let promotion: PromotionInput | null = null;
  if (body.promotion !== undefined) {
    const raw = body.promotion;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Promotion into leads: must be the switch and its client list.");
    } else {
      const pr = raw as Record<string, unknown>;
      promotion = {
        promote_to_leads: bool(pr.promote_to_leads, "Promotion into leads"),
        tags: cleanTags(pr.tags, "Promotion into leads", errors),
        auto_push: pr.auto_push === undefined ? current.promotion.auto_push : bool(pr.auto_push, "Pushing promoted leads into campaigns"),
      };
    }
  }
  // Overlap sharing, the weekly top-up and never-contact inboxes (134 to 136):
  // each optional, checked by settings.mjs (cleanOverlapSharing,
  // cleanWeeklyTopup, cleanNeverContactInboxes), merged over the stored row.
  let sharing: OverlapSharingSettings | null = null;
  if (body.overlap_sharing !== undefined) {
    const v = cleanOverlapSharing(body.overlap_sharing, { previous: current.overlap_sharing });
    if (v.value) sharing = v.value as OverlapSharingSettings;
    else errors.push(...v.errors);
  }
  let topup: WeeklyTopupSettings | null = null;
  if (body.weekly_topup !== undefined) {
    const v = cleanWeeklyTopup(body.weekly_topup);
    if (v.value) topup = v.value as WeeklyTopupSettings;
    else errors.push(...v.errors);
  }
  let inboxes: NeverContactInboxesInput | null = null;
  if (body.never_contact_inboxes !== undefined) {
    // Checked against the row as stored: it can be switched on only while the filter is loaded.
    const v = cleanNeverContactInboxes(body.never_contact_inboxes, stored.never_contact_inboxes ?? null);
    if (v.value) inboxes = v.value;
    else errors.push(...v.errors);
  }
  // The database backfill (138): optional, checked by scripts/lib/backfill/settings.mjs, merged over the stored row.
  let backfill: DatabaseBackfillSettings | null = null;
  if (body.database_backfill !== undefined) {
    const v = cleanDatabaseBackfill(body.database_backfill, { previous: current.database_backfill });
    if (v.value) backfill = v.value as DatabaseBackfillSettings;
    else errors.push(...v.errors);
  }
  // Question variables (139): optional, merged over the stored row (concurrency is kept as stored).
  // The ranges and the model shape are questionSettingsFrom's, so a stored value always saves again.
  let question: QuestionVariablesInput | null = null;
  if (body.question_variables !== undefined) {
    const raw = body.question_variables;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Question variables: must be the switch, its client list, the dollars a day, max words, most searches and the two models.");
    } else {
      const qv = raw as Record<string, unknown>;
      const modelOf = (v: unknown, label: string): string | null => {
        if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return null;
        if (typeof v !== "string" || !QUESTION_MODEL_ID.test(v.trim())) {
          errors.push(`${label}: a model id is letters, digits, dots, dashes, colons and underscores (at most 80), or empty for the pipeline's.`);
          return null;
        }
        return v.trim();
      };
      question = {
        enabled: bool(qv.enabled, "Question variables"),
        tags: cleanTags(qv.tags, "Question variables", errors),
        usd_per_day: amount(qv.usd_per_day, 0, 500, "Question variables: OpenAI dollars a day"),
        max_words: whole(qv.max_words, 4, 40, "Question variables: max words"),
        max_searches: whole(qv.max_searches, 0, 5, "Question variables: most searches"),
        research_model: modelOf(qv.research_model, "Question variables: research model"),
        question_model: modelOf(qv.question_model, "Question variables: question model"),
      };
    }
  }
  // New-lead batches (153): optional, checked by scripts/lib/new-leads/settings.mjs, merged over the stored row.
  // first_batch is the save's own: switching on sets the next batch day, switching off clears it.
  let newLeads: NewLeadBatchesSettings | null = null;
  if (body.new_lead_batches !== undefined) {
    const v = cleanNewLeadBatches(body.new_lead_batches, { previous: current.new_lead_batches, now });
    if (v.value) newLeads = v.value as NewLeadBatchesSettings;
    else errors.push(...v.errors);
  }
  // A manager's pull (client_runs, 161): its switch and its numbers, checked by scripts/lib/client-runs/settings.mjs
  // cleanClientRuns over the row as stored; only triggers.pull and the pull block are taken from the sheet.
  let pulls: PullsSettings | null = null;
  if (body.pulls !== undefined) {
    const raw = body.pulls;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Pulls: must be the switch, the default size, the sizes offered, the split and the hours run 2 waits.");
    } else {
      // A field left out keeps what is stored (cleanClientRuns merges over the row); one sent must be valid.
      const pl = raw as Record<string, unknown>;
      const switchOk = pl.enabled === undefined || typeof pl.enabled === "boolean";
      if (!switchOk) errors.push("Pulls must be on or off.");
      const v = cleanClientRuns(
        {
          ...(typeof pl.enabled === "boolean" ? { triggers: { pull: pl.enabled } } : {}),
          pull: { size: pl.size, presets: pl.presets, split: pl.split, first_pass_hours: pl.first_pass_hours },
        },
        { previous: stored.client_runs ?? null }
      );
      if (!v.value) errors.push(...v.errors);
      else if (switchOk) {
        const p = v.value.pull;
        pulls = { enabled: v.value.triggers.pull === true, size: p.size, presets: [...p.presets], split: { ...p.split }, first_pass_hours: p.first_pass_hours };
      }
    }
  }
  if (errors.length) return { value: null, errors, changes: [] };

  const changes: string[] = [];
  const said = (on: boolean) => (on ? "on" : "off");
  const listText = (tags: string[]) => (tags.length ? tags.join(", ") : "no client");
  const diff = (label: string, was: unknown, now: unknown, show: (v: never) => string = (v) => String(v)) => {
    if (JSON.stringify(was) !== JSON.stringify(now)) changes.push(`${label} ${show(was as never)} to ${show(now as never)}`);
  };
  const c0 = current.company_pipeline;
  diff("company pulls", c0.enabled, company.enabled, said);
  diff("company pulls' clients", c0.tags, company.tags, listText);
  diff("largest pull", c0.max_pull_size, company.max_pull_size, fmt);
  diff("LinkedIn profile reads", c0.linkedin_profile_reads, company.linkedin_profile_reads, said);
  diff("general inboxes per company", c0.inboxes_per_company, company.inboxes_per_company);
  diff("company pulls' lowest balance", c0.min_balance, company.min_balance, fmt);
  const p0 = current.people_pipeline;
  diff("people runs", p0.enabled, people.enabled, said);
  diff("people runs' clients", p0.tags, people.tags, listText);
  diff("buy without a click", p0.auto_buy, people.auto_buy, said);
  diff("AI searches", p0.ai_searches, people.ai_searches, said);
  diff("companies per search", p0.ids_per_search, people.ids_per_search);
  diff("pages per search", p0.pages_per_search, people.pages_per_search);
  diff("tries per track", p0.tries_per_track, people.tries_per_track);
  diff("most people a run", p0.max_people_per_run, people.max_people_per_run, fmt);
  diff("days before a look again", p0.recheck_days, people.recheck_days);
  diff("skip a company where someone is held", p0.skip_company_when_held, people.skip_company_when_held, said);
  diff("people runs' lowest balance", p0.min_balance, people.min_balance, fmt);
  const s0 = current.personalisation;
  diff("personalisation", s0.enabled, personal.enabled, said);
  diff("personalisation's clients", s0.tags, personal.tags, listText);
  diff("shared personalisation text", s0.shared_text_ok, personal.shared_text_ok, said);
  const k0 = current.spend_caps;
  diff("Reoon checks a day", k0.reoon_checks_per_day, caps.reoon_checks_per_day, fmt);
  diff("OpenAI dollars a day (pipeline)", k0.openai_usd_per_day.pipeline, caps.openai_usd_per_day.pipeline);
  diff("OpenAI dollars a day (fit)", k0.openai_usd_per_day.fit, caps.openai_usd_per_day.fit);
  if (vendor) {
    for (const { key, label } of VENDOR_CAPS) if (vendor[key] !== undefined) diff(`${label} calls a day`, k0.vendor_calls_per_day[key], vendor[key], fmt);
  }
  if (linkedin) {
    const l0 = current.linkedin_sources;
    diff("LinkedIn searches", l0.enabled, linkedin.enabled, said);
    diff("LinkedIn searches' clients", l0.tags, linkedin.tags, listText);
    diff("people a company (LinkedIn)", l0.people_per_company, linkedin.people_per_company);
  }
  const beforeClayLists = changes.length;
  let clayListsChanged = false;
  if (clayLists) {
    const a0 = current.aiark_clay_lists;
    diff("Clay lists in AI Ark searches", a0.enabled, clayLists.enabled, said);
    diff("Clay lists in AI Ark searches' clients", a0.tags, clayLists.tags, listText);
    clayListsChanged = changes.length > beforeClayLists;
  }
  const beforeFacebook = changes.length;
  let facebookChanged = false;
  if (facebookEmails) {
    const f0 = current.facebook_emails;
    diff("Facebook emails", f0.enabled, facebookEmails.enabled, said);
    diff("Facebook emails' clients", f0.tags, facebookEmails.tags, listText);
    diff("Facebook page searches", f0.search === true, facebookEmails.search, said);
    facebookChanged = changes.length > beforeFacebook;
  }
  const beforeClaySearch = changes.length;
  let claySearchChanged = false;
  if (claySearch) {
    const cs0 = current.clay_search;
    diff("Clay searches", cs0.enabled, claySearch.enabled, said);
    diff("Clay searches' clients", cs0.tags, claySearch.tags, listText);
    diff("Clay results a page", cs0.page_size, claySearch.page_size, fmt);
    diff("people a company (Clay)", cs0.people_per_company, claySearch.people_per_company);
    diff("Clay results kept back (per cent)", cs0.reserve_pct, claySearch.reserve_pct);
    diff("a lead run's Clay people", cs0.run_sizes.people, claySearch.run_sizes.people, fmt);
    diff("a lead run's Clay companies", cs0.run_sizes.companies, claySearch.run_sizes.companies, fmt);
    diff("longest Clay query (characters)", cs0.query_chars, claySearch.query_chars, fmt);
    diff("held records left out in a Clay query", cs0.exclude_max, claySearch.exclude_max, fmt);
    diff("fetching each person's company from Clay", cs0.people_company_lookup, claySearch.people_company_lookup, said);
    // Run 2's numbers (161).
    const at0 = cs0.at_companies;
    const at1 = claySearch.at_companies;
    diff("a lead run's Clay run 2 (people at its companies)", at0.run_size, at1.run_size, fmt);
    diff("days before Clay's run 2 asks about a company again", at0.recheck_days, at1.recheck_days, fmt);
    diff("companies in one run-2 Clay query", at0.batch_ids, at1.batch_ids, fmt);
    diff("longest run-2 Clay query (characters)", at0.query_chars, at1.query_chars, fmt);
    diff("run 2 kept to the client's own states", at0.state_guard, at1.state_guard, said);
    // The Clay count's settings (166): its switch and client list (C10 step 4), then its numbers.
    const n0 = cs0.count;
    const n1 = claySearch.count;
    diff("Clay counts", n0.enabled, n1.enabled, said);
    diff("Clay counts' clients", n0.tags, n1.tags, listText);
    diff("Clay results a count reads before it asks to go on", n0.check_in, n1.check_in, fmt);
    diff("the most one Clay count reads", n0.ceiling, n1.ceiling, fmt);
    diff("Clay results a count page", n0.page_size, n1.page_size, fmt);
    diff("days a counted Clay record is kept for later pulls", n0.keep_days, n1.keep_days, fmt);
    diff("the most a dropped Clay search may have read to be read again by a count", n0.remake_max, n1.remake_max, fmt);
    diff("the disk line for Clay counts and adds (GiB)", n0.disk_line_gib, n1.disk_line_gib, fmt);
    claySearchChanged = changes.length > beforeClaySearch;
  }
  // The four rows below are written only when they change (a save of the
  // sheet that leaves them alone writes nothing to them).
  const beforePromotion = changes.length;
  let promotionChanged = false;
  if (promotion) {
    const r0 = current.promotion;
    diff("promotion into leads", r0.promote_to_leads, promotion.promote_to_leads, said);
    diff("promotion's clients", r0.tags, promotion.tags, listText);
    diff("pushing promoted leads into campaigns", r0.auto_push, promotion.auto_push, said);
    promotionChanged = changes.length > beforePromotion;
  }
  const before = changes.length;
  const listOf = (v: string[]) => (v.length ? v.join(", ") : "none");
  const poolsText = (p: Record<string, string[]>) => Object.entries(p).map(([k, v]) => `${k} (${v.join(", ")})`).join("; ") || "none";
  let sharingChanged = false;
  if (sharing) {
    const o0 = current.overlap_sharing;
    diff("overlap sharing", o0.enabled, sharing.enabled, said);
    diff("sharing's clients", o0.tags, sharing.tags, listText);
    diff("sharing mode", o0.mode, sharing.mode);
    diff("sharing pools", o0.pools, sharing.pools, poolsText);
    diff("isolated tag endings", o0.isolated_tag_suffixes, sharing.isolated_tag_suffixes, listOf);
    diff("shares pushed automatically for", o0.push_tags, sharing.push_tags, listText);
    diff("minutes between a client's share pushes", o0.push_every_minutes, sharing.push_every_minutes, fmt);
    diff("most shares pushed from one import", o0.push_max_per_job, sharing.push_max_per_job, fmt);
    diff("most shares pushed a day", o0.push_max_per_day, sharing.push_max_per_day, fmt);
    diff("days a held share is tried again", o0.held_retry_days, sharing.held_retry_days);
    diff("writing tags on shared leads", o0.write_tags, sharing.write_tags, said);
    diff("tags written a day", o0.tag_rows_per_day, sharing.tag_rows_per_day, fmt);
    diff("sharing's go-live time", o0.since, sharing.since, (v: string | null) => v ?? "none");
    diff("minutes a share waits for places", o0.wait_location_minutes, sharing.wait_location_minutes, fmt);
    diff("days leads with no usable place are looked at again", o0.recheck_days, sharing.recheck_days);
    sharingChanged = changes.length > before;
  }
  const beforeTopup = changes.length;
  let topupChanged = false;
  if (topup) {
    const t0 = current.weekly_topup;
    diff("weekly top-up", t0.enabled, topup.enabled, said);
    diff("top-up client types", t0.client_types, topup.client_types, listOf);
    diff("default minimum of good leads a place", t0.default_minimum, topup.default_minimum, fmt);
    diff("top-up pulls", t0.pull_mode, topup.pull_mode);
    diff("top-up pulls' clients", t0.pull_tags, topup.pull_tags, listText);
    diff("AI Ark credits a week for top-up pulls", t0.weekly_credits, topup.weekly_credits, fmt);
    diff("AI Ark credits a week for one client's top-up pulls", t0.client_weekly_credits, topup.client_weekly_credits, fmt);
    diff("largest top-up pull", t0.max_pull_size, topup.max_pull_size, fmt);
    diff("new top-up pulls a day", t0.pulls_per_day, topup.pulls_per_day);
    topupChanged = changes.length > beforeTopup;
  }
  const beforeInboxes = changes.length;
  let inboxesChanged = false;
  if (inboxes) {
    const n0 = current.never_contact_inboxes;
    diff("never-contact inboxes", n0.enabled, inboxes.enabled, said);
    diff("general inboxes marked never contact a day", n0.rows_per_day, inboxes.rows_per_day, fmt);
    diff("general inboxes marked in one step", n0.chunk_rows, inboxes.chunk_rows, fmt);
    inboxesChanged = changes.length > beforeInboxes;
  }
  const beforeBackfill = changes.length;
  let backfillChanged = false;
  if (backfill) {
    const b0 = current.database_backfill;
    diff("database backfill", b0.enabled, backfill.enabled, said);
    diff("database backfill's clients", b0.tags, backfill.tags, listText);
    diff("database backfill mode", b0.mode, backfill.mode);
    diff("most shares a backfill firing writes", b0.max_per_run, backfill.max_per_run, fmt);
    diff("minutes a backfill firing works", b0.max_minutes, backfill.max_minutes, fmt);
    diff("days before the backfill reads a place again", b0.recheck_days, backfill.recheck_days);
    diff("the backfill takes untagged leads", b0.untagged, backfill.untagged, said);
    backfillChanged = changes.length > beforeBackfill;
  }
  const beforeQuestion = changes.length;
  let questionChanged = false;
  if (question) {
    const q0 = current.question_variables;
    const modelText = (v: string | null) => v ?? "the pipeline's";
    diff("question variables", q0.enabled, question.enabled, said);
    diff("question variables' clients", q0.tags, question.tags, listText);
    diff("question writer's OpenAI dollars a day", q0.usd_per_day, question.usd_per_day);
    diff("question variables' max words", q0.max_words, question.max_words);
    diff("question research's most searches", q0.max_searches, question.max_searches);
    diff("question research model", q0.research_model, question.research_model, modelText);
    diff("question model", q0.question_model, question.question_model, modelText);
    questionChanged = changes.length > beforeQuestion;
  }
  const beforeNewLeads = changes.length;
  let newLeadsChanged = false;
  if (newLeads) {
    const n0 = current.new_lead_batches;
    const usd = (v: number | null) => (v === null ? "not set" : `$${v.toLocaleString("en-US", { maximumFractionDigits: 6 })}`);
    const whom = (v: string) => (v === "listed" ? "only the clients listed" : "every client that can receive leads");
    diff("new-lead batches", n0.enabled, newLeads.enabled, said);
    diff("new-lead batches' mode", n0.mode, newLeads.mode);
    diff("new-lead batches' clients", n0.clients, newLeads.clients, whom);
    diff("new-lead batches' client list", n0.tags, newLeads.tags, listText);
    diff("clients left out of new-lead batches", n0.exclude_tags, newLeads.exclude_tags, listOf);
    diff("dollars per client per batch", n0.usd_per_client, newLeads.usd_per_client, usd);
    diff("AI Ark's dollars per credit", n0.usd_per_credit, newLeads.usd_per_credit, usd);
    diff("most dollars a batch", n0.usd_batch_cap, newLeads.usd_batch_cap, usd);
    diff("new-lead batches' lowest AI Ark balance", n0.min_balance, newLeads.min_balance, fmt);
    diff("new-lead batch days", n0.days, newLeads.days, (v: number[]) => v.join(" and "));
    diff("new-lead batches' start hour (UTC)", n0.start_hour_utc, newLeads.start_hour_utc);
    diff("first new-lead batch", n0.first_batch, newLeads.first_batch, (v: string | null) => v ?? "none");
    newLeadsChanged = changes.length > beforeNewLeads;
  }

  const beforePulls = changes.length;
  let pullsChanged = false;
  if (pulls) {
    const u0 = current.pulls;
    const splitText = (v: PullsSettings["split"]) =>
      `${v.aiark_companies}% AI Ark companies, ${v.clay_companies}% Clay companies, ${v.run1}% run 1, ${v.run2}% run 2`;
    diff("pulls (the one pull on the Clay tab)", u0.enabled, pulls.enabled, said);
    diff("a pull's default size", u0.size, pulls.size, fmt);
    diff("the sizes a pull offers", u0.presets, pulls.presets, (v: number[]) => v.map(fmt).join(", "));
    diff("a pull's split", u0.split, pulls.split, splitText);
    diff("the most hours run 2 waits for the first pass", u0.first_pass_hours, pulls.first_pass_hours, fmt);
    pullsChanged = changes.length > beforePulls;
  }

  const storedModels = obj(stored.models);
  const models: Record<string, unknown> = { ...storedModels };
  for (const { step, m } of steps) {
    const before = (current.models[step.key] ?? null) as ModelSetting | null;
    const next: Record<string, unknown> = { model: m!.model };
    if (m!.reasoning_effort) next.reasoning_effort = m!.reasoning_effort;
    if (m!.max_searches !== null) next.max_searches = m!.max_searches;
    models[step.key] = next;
    const name = step.label.toLowerCase();
    if ((before?.model ?? null) !== m!.model) changes.push(`${name} model ${before?.model ?? "(unset)"} to ${m!.model}`);
    if ((before?.reasoning_effort ?? null) !== m!.reasoning_effort) {
      changes.push(`${name} reasoning effort ${before?.reasoning_effort ?? "not sent"} to ${m!.reasoning_effort ?? "not sent"}`);
    }
    if (step.tool === "web" && (before?.max_searches ?? null) !== m!.max_searches) {
      changes.push(`${name} searches ${before?.max_searches ?? "(none)"} to ${m!.max_searches}`);
    }
  }

  return {
    value: {
      company_pipeline: { ...obj(stored.company_pipeline), ...company },
      people_pipeline: { ...obj(stored.people_pipeline), ...people },
      personalisation: { ...obj(stored.personalisation), ...personal },
      spend_caps: {
        ...obj(stored.spend_caps),
        reoon_checks_per_day: caps.reoon_checks_per_day,
        openai_usd_per_day: { ...obj(obj(stored.spend_caps).openai_usd_per_day), ...caps.openai_usd_per_day },
        ...(vendor ? { vendor_calls_per_day: { ...obj(obj(stored.spend_caps).vendor_calls_per_day), ...vendor } } : {}),
      },
      models,
      ...(linkedin ? { linkedin_sources: { ...obj(stored.linkedin_sources), ...linkedin } } : {}),
      ...(clayLists && clayListsChanged ? { aiark_clay_lists: { ...obj(stored.aiark_clay_lists), ...clayLists } } : {}),
      ...(facebookEmails && facebookChanged ? { facebook_emails: { ...obj(stored.facebook_emails), ...facebookEmails } } : {}),
      // Keys a later step adds to the row (anything the sheet doesn't edit) stay as stored.
      ...(claySearch && claySearchChanged ? { clay_search: { ...obj(stored.clay_search), ...claySearch } } : {}),
      // The rest of the row (batch_max, require_question, source_label, min_fit_score) stays as stored.
      ...(promotion && promotionChanged ? { promotion: { ...obj(stored.promotion), ...promotion } } : {}),
      ...(sharing && sharingChanged ? { overlap_sharing: { ...obj(stored.overlap_sharing), ...sharing } } : {}),
      ...(topup && topupChanged ? { weekly_topup: { ...obj(stored.weekly_topup), ...topup } } : {}),
      // The filter keys (pattern, source, sha256, read_at) stay as the seed wrote them.
      ...(inboxes && inboxesChanged ? { never_contact_inboxes: { ...obj(stored.never_contact_inboxes), ...inboxes } } : {}),
      ...(backfill && backfillChanged ? { database_backfill: { ...obj(stored.database_backfill), ...backfill } } : {}),
      ...(question && questionChanged ? { question_variables: { ...obj(stored.question_variables), ...question } } : {}),
      ...(newLeads && newLeadsChanged ? { new_lead_batches: { ...obj(stored.new_lead_batches), ...newLeads } } : {}),
      // Only the pull trigger and the pull block: the lead runs' switch, triggers, steps and the rest stay as stored.
      ...(pulls && pullsChanged
        ? {
            client_runs: {
              ...obj(stored.client_runs),
              triggers: { ...obj(obj(stored.client_runs).triggers), pull: pulls.enabled },
              pull: { ...obj(obj(stored.client_runs).pull), size: pulls.size, presets: pulls.presets, split: pulls.split, first_pass_hours: pulls.first_pass_hours },
            },
          }
        : {}),
    },
    errors,
    changes,
  };
}

/**
 * May enrich_companies say a company was found by its Facebook page (C8, migration 167): its found-by check allows
 * 'facebook', or it has no such check? Without it, the first approved Facebook address fails its company's relist
 * (project-contacts.mjs writes found_by 'facebook').
 */
export async function facebookFoundByReady(c: PoolClient): Promise<boolean> {
  const { rows } = await c.query<{ def: string | null }>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = to_regclass('public.enrich_companies') AND conname = 'enrich_companies_found_by_check'`
  );
  return !rows.length || String(rows[0].def ?? "").includes("'facebook'");
}

/**
 * Does a save turn the Facebook emails switch on, or add a client to it (C8): what needs migration 167 first? A save
 * that leaves it alone, switches it off or only takes clients off does not.
 */
export function facebookSwitchGrows(before: PipelineSettings["facebook_emails"], after: { enabled?: unknown; tags?: unknown } | undefined): boolean {
  if (!after) return false;
  const was = new Set(before.tags);
  const tags = Array.isArray(after.tags) ? after.tags.map(String) : [];
  return (after.enabled === true && !before.enabled) || tags.some((t) => !was.has(t));
}

/** The settings rows as stored (raw), for a save that keeps what the sheet doesn't edit. */
export async function storedSettings(c: PoolClient): Promise<Partial<SettingsRows>> {
  const { rows } = await c.query<{ key: string; value: Record<string, unknown> }>(
    `SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`,
    [SETTING_KEYS]
  );
  return Object.fromEntries(rows.map((r) => [r.key, obj(r.value)])) as Partial<SettingsRows>;
}

/** The edits the sheet would send for the settings as they are: what it starts from. */
export function settingsInputOf(v: PipelineSettings): SettingsInput {
  const models = {} as SettingsInput["models"];
  for (const step of MODEL_STEPS) {
    const m = v.models[step.key];
    models[step.key] = {
      model: m?.model ?? "",
      reasoning_effort: m?.reasoning_effort ?? null,
      max_searches: step.tool === "web" ? m?.max_searches ?? null : null,
    };
  }
  const cp = v.company_pipeline;
  return {
    company_pipeline: {
      enabled: cp.enabled, tags: cp.tags, max_pull_size: cp.max_pull_size, linkedin_profile_reads: cp.linkedin_profile_reads,
      inboxes_per_company: cp.inboxes_per_company, min_balance: cp.min_balance,
    },
    people_pipeline: { ...v.people_pipeline },
    personalisation: { ...v.personalisation },
    spend_caps: {
      reoon_checks_per_day: v.spend_caps.reoon_checks_per_day,
      openai_usd_per_day: { ...v.spend_caps.openai_usd_per_day },
      vendor_calls_per_day: { ...v.spend_caps.vendor_calls_per_day },
    },
    models,
    linkedin_sources: { ...v.linkedin_sources, tags: [...v.linkedin_sources.tags] },
    aiark_clay_lists: { enabled: v.aiark_clay_lists.enabled, tags: [...v.aiark_clay_lists.tags] },
    facebook_emails: { enabled: v.facebook_emails.enabled, tags: [...v.facebook_emails.tags], search: v.facebook_emails.search === true },
    clay_search: {
      ...v.clay_search,
      tags: [...v.clay_search.tags],
      run_sizes: { ...v.clay_search.run_sizes },
      at_companies: { ...v.clay_search.at_companies },
      count: { ...v.clay_search.count, tags: [...v.clay_search.count.tags] },
    },
    promotion: { promote_to_leads: v.promotion.promote_to_leads, tags: [...v.promotion.tags], auto_push: v.promotion.auto_push },
    overlap_sharing: {
      ...v.overlap_sharing,
      tags: [...v.overlap_sharing.tags],
      pools: Object.fromEntries(Object.entries(v.overlap_sharing.pools).map(([k, t]) => [k, [...t]])),
      isolated_tag_suffixes: [...v.overlap_sharing.isolated_tag_suffixes],
      push_tags: [...v.overlap_sharing.push_tags],
    },
    weekly_topup: { ...v.weekly_topup, client_types: [...v.weekly_topup.client_types], pull_tags: [...v.weekly_topup.pull_tags] },
    never_contact_inboxes: {
      enabled: v.never_contact_inboxes.enabled,
      rows_per_day: v.never_contact_inboxes.rows_per_day,
      chunk_rows: v.never_contact_inboxes.chunk_rows,
    },
    database_backfill: { ...v.database_backfill, tags: [...v.database_backfill.tags] },
    question_variables: questionInputOf(v.question_variables),
    new_lead_batches: {
      ...v.new_lead_batches,
      tags: [...v.new_lead_batches.tags],
      exclude_tags: [...v.new_lead_batches.exclude_tags],
      days: [...v.new_lead_batches.days],
    },
    pulls: { ...v.pulls, presets: [...v.pulls.presets], split: { ...v.pulls.split } },
  };
}

/** What the sheet edits of question_variables: everything but concurrency. */
export function questionInputOf(q: QuestionVariablesSettings): QuestionVariablesInput {
  return {
    enabled: q.enabled,
    tags: [...q.tags],
    max_words: q.max_words,
    research_model: q.research_model,
    question_model: q.question_model,
    max_searches: q.max_searches,
    usd_per_day: q.usd_per_day,
  };
}

// ── The worker ──────────────────────────────────────────────────────────────

/** The worker as the tab needs it. Never says what a key is, only whether it is set. */
export function workerView(w: WorkerState | null): CompanyWorker | null {
  if (!w) return null;
  const info = w.info ?? {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const r = info.reoon;
  // Clay's free reads, as the worker's heartbeat carries them (scripts/lib/clay/health.mjs): never a key or an email.
  const cl = obj(info.clay);
  const ws = obj(cl.workspace);
  const cr = obj(cl.credits);
  const clay = typeof cl.key === "boolean"
    ? {
        key: cl.key,
        workspace: typeof ws.id === "string" && ws.id ? { id: ws.id, name: typeof ws.name === "string" ? ws.name : null } : null,
        credits: num(cr.balance),
        creditsReadAt: typeof cr.read_at === "string" ? cr.read_at : null,
        error: typeof cl.error === "string" ? cl.error : null,
      }
    : null;
  return {
    online: w.online,
    secondsAgo: w.seconds_ago,
    companyRuns: Array.isArray(info.capabilities) && info.capabilities.includes("company_runs"),
    peopleRuns: Array.isArray(info.capabilities) && info.capabilities.includes("people_runs"),
    linkedin: Array.isArray(info.capabilities) && info.capabilities.includes("linkedin_sources"),
    companyParts: Array.isArray(info.capabilities) && info.capabilities.includes("company_parts"),
    keys: info.keys ?? {},
    reoon: r && typeof r === "object"
      ? { daily: num(r.daily), instant: num(r.instant), readAt: typeof r.read_at === "string" ? r.read_at : null }
      : null,
    clay,
  };
}

// ── Pulls and counts ────────────────────────────────────────────────────────

export const COMPANY_RUN_FIELDS = `r.id, r.client_tag, r.mode, r.source, r.status, r.size_requested, r.table_id,
  r.match_count::float8 AS match_count, r.pulled, r.from_registry, r.bought_before,
  r.credits_used::float8 AS credits_used, r.credits_before::float8 AS credits_before, r.credits_after::float8 AS credits_after,
  r.attempts, r.next_run_at, r.last_error, r.stop_reason, r.created_at, r.started_at, r.finished_at, r.updated_at,
  jsonb_array_length(r.requests) AS searches, up.full_name AS created_by_name, r.progress -> 'series' AS series`;

export async function companyRunsFor(c: PoolClient, tag: string, limit = 10): Promise<CompanyRun[]> {
  const { rows } = await c.query<CompanyRun>(
    `SELECT ${COMPANY_RUN_FIELDS}
       FROM aiark_company_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1
      ORDER BY r.created_at DESC LIMIT $2`,
    [tag, limit]
  );
  return rows;
}

/** The client's Companies table on the Clay tab, made on its first pull: the pipeline's (companies_v2) first. */
export async function templateTableOf(c: PoolClient, tag: string) {
  const { rows } = await c.query<{ id: string; row_count: number }>(
    `SELECT id, row_count FROM enrich_tables
      WHERE client_tag = $1 AND kind = 'companies' AND template IS NOT NULL
      ORDER BY template = 'companies_v2' DESC, created_at DESC LIMIT 1`,
    [tag]
  );
  return rows[0] ?? null;
}

/** The client's pipeline template tables by kind (made by its first pull or people run). */
export async function pipelineTablesOf(c: PoolClient, tag: string) {
  const { rows } = await c.query<{ kind: string; id: string }>(
    `SELECT kind, id FROM enrich_tables
      WHERE client_tag = $1 AND template IN ('companies_v2', 'inboxes_v1', 'people_v1')`,
    [tag]
  );
  const by = new Map(rows.map((r) => [r.kind, r.id]));
  return { companies: by.get("companies") ?? null, inboxes: by.get("inboxes") ?? null, people: by.get("people") ?? null };
}

/** The counts strip: listed companies by what lists them, people and inboxes by verdict, every outcome, and the rows still being worked. */
export async function countsFor(c: PoolClient, tag: string): Promise<CompanyCounts> {
  const table = await templateTableOf(c, tag);
  const tables = await pipelineTablesOf(c, tag);
  const { rows: outcomes } = await c.query<{ outcome: string; n: number }>(
    `SELECT outcome, count(*)::int AS n FROM enrich_companies WHERE client_tag = $1 GROUP BY 1`,
    [tag]
  );
  const { rows: [listed] } = await c.query<{ total: number; general: number; people: number; both: number; held: number }>(
    // By what a listed company shows (the projection's words): a new general email and a new person
    // email, only one of them, or every usable email already in the database. held: every usable
    // general email is already a lead, so a new one is general_emails > 0 AND NOT held.
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE general_emails > 0 AND NOT held AND people_emails > 0)::int AS both,
            count(*) FILTER (WHERE general_emails > 0 AND NOT held AND people_emails = 0)::int AS general,
            count(*) FILTER (WHERE NOT (general_emails > 0 AND NOT held) AND people_emails > 0)::int AS people,
            count(*) FILTER (WHERE NOT (general_emails > 0 AND NOT held) AND people_emails = 0)::int AS held
       FROM enrich_companies WHERE client_tag = $1 AND listed`,
    [tag]
  );
  const { rows: [contacts] } = await c.query<{
    p_rows: number; p_approved: number; p_waiting: number; p_no_email: number; g_rows: number; g_approved: number; g_waiting: number; g_rejected: number;
  }>(
    `SELECT count(*) FILTER (WHERE kind = 'person')::int AS p_rows,
            count(*) FILTER (WHERE kind = 'person' AND verdict = 'approved')::int AS p_approved,
            count(*) FILTER (WHERE kind = 'person' AND verdict = 'enrichley')::int AS p_waiting,
            count(*) FILTER (WHERE kind = 'person' AND (stage = 'no_email' OR outcome LIKE 'No email%'))::int AS p_no_email,
            count(*) FILTER (WHERE kind = 'general')::int AS g_rows,
            count(*) FILTER (WHERE kind = 'general' AND verdict = 'approved')::int AS g_approved,
            count(*) FILTER (WHERE kind = 'general' AND verdict = 'enrichley')::int AS g_waiting,
            count(*) FILTER (WHERE kind = 'general' AND verdict = 'rejected')::int AS g_rejected
       FROM enrich_contacts WHERE client_tag = $1`,
    [tag]
  );
  const { rows: [runs] } = await c.query<{ looked: number; held: number; bought: number }>(
    `SELECT coalesce(sum(r.looked), 0)::int AS looked, coalesce(sum(r.bought), 0)::int AS bought,
            (SELECT count(*)::int FROM aiark_people_candidates k JOIN aiark_people_runs q ON q.id = k.run_id
              WHERE q.client_tag = $1 AND k.verdict = 'held') AS held
       FROM aiark_people_runs r WHERE r.client_tag = $1`,
    [tag]
  );
  let rows: Partial<Record<RowStatus, number>> = {};
  if (table) {
    const { rows: st } = await c.query<{ run_status: RowStatus; n: number }>(
      `SELECT run_status, count(*)::int AS n FROM enrich_rows WHERE table_id = $1 GROUP BY 1`,
      [table.id]
    );
    rows = Object.fromEntries(st.map((r) => [r.run_status, r.n]));
  }
  return {
    tableId: table?.id ?? null,
    tableRows: table?.row_count ?? 0,
    inboxTableId: tables.inboxes,
    peopleTableId: tables.people,
    listed: { total: listed?.total ?? 0, general: listed?.general ?? 0, people: listed?.people ?? 0, both: listed?.both ?? 0, held: listed?.held ?? 0 },
    people: {
      looked: runs?.looked ?? 0, held: runs?.held ?? 0, bought: runs?.bought ?? 0, approved: contacts?.p_approved ?? 0,
      waiting: contacts?.p_waiting ?? 0, noEmail: contacts?.p_no_email ?? 0, rows: contacts?.p_rows ?? 0,
    },
    inboxes: { approved: contacts?.g_approved ?? 0, waiting: contacts?.g_waiting ?? 0, rejected: contacts?.g_rejected ?? 0, rows: contacts?.g_rows ?? 0 },
    outcomes: Object.fromEntries(outcomes.map((r) => [r.outcome, r.n])),
    rows,
  };
}

// ── The count's sample ──────────────────────────────────────────────────────

function staffText(staff: unknown) {
  const s = obj(staff);
  const total = Number(s.total);
  const range = obj(s.range);
  const start = Number(range.start);
  const end = Number(range.end);
  const band = Number.isFinite(start) && start > 0
    ? Number.isFinite(end) && end > 0 && end < 1_000_000 ? `${fmt(start)} to ${fmt(end)}` : `${fmt(start)}+`
    : "";
  if (Number.isFinite(total) && total > 0) return band ? `${fmt(total)} (${band})` : fmt(total);
  return band || null;
}

/** One sampled AI Ark company record, as the count shows it. Nothing is stored. */
export function companySample(record: unknown): CompanyCountResult["sample"][number] {
  const r = obj(record);
  const s = obj(r.summary);
  const link = obj(r.link);
  const hq = obj(obj(r.location).headquarter);
  return {
    name: text(s.name) || text(r.name) || "(no name)",
    domain: bareDomain(link.domain) ?? bareDomain(link.website) ?? null,
    place: [text(hq.city), text(hq.state)].filter(Boolean).join(", ") || text(hq.country) || null,
    employees: staffText(s.staff),
    industry: text(s.industry) || null,
  };
}

// ── The list: keyset pages, no OFFSET ───────────────────────────────────────

export type ListCursor = { sort: "newest"; key: string; id: number } | { sort: "name"; key: string | null; id: number };

// found_at to the microsecond, in UTC (PAGE_FIELDS' found_key): a JS Date would
// drop the microseconds, and a cursor a few microseconds early skips rows.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeCursor(cur: ListCursor): string {
  return Buffer.from(JSON.stringify([cur.sort === "newest" ? "t" : "n", cur.key, cur.id])).toString("base64url");
}

/** The cursor for `sort`, or null when it is not one this route made. */
export function decodeCursor(raw: string, sort: ListSort): ListCursor | null {
  if (!raw || raw.length > 2_000) return null;
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== 3) return null;
  const [kind, key, id] = v;
  if (!Number.isSafeInteger(id) || id < 1) return null;
  if (sort === "newest") {
    return kind === "t" && typeof key === "string" && CURSOR_TIME.test(key) ? { sort, key, id } : null;
  }
  return kind === "n" && (key === null || (typeof key === "string" && key.length <= 1_000)) ? { sort, key, id } : null;
}

export interface ListParams {
  tag: string;
  sort: ListSort;
  size: number;
  after: ListCursor | null;
  q: string;
  state: string | null;
  status: "valid" | "catch_all" | null;
  foundBy: FoundBy | null;
  hideHeld: boolean;
  /** Only companies with a usable person email, or with a usable general email. */
  has?: ListHas | null;
  /** Phase 3: only companies whose shared fit score is at least this (1 to 5); unscored ones are left out. */
  fitMin?: number | null;
  /** Phase 3: only companies the scorer flagged as a likely home office (yes), or as not one (no). */
  home?: ListHome | null;
}

// found_key is ISO 8601 in UTC whatever the session's DateStyle and TimeZone, so it reads back exactly.
const PAGE_FIELDS = `e.row_id, e.table_id, e.company, e.domain, e.website, e.city, e.state, e.country, e.address, e.phone,
  e.industry, e.employees, e.general_email, e.email_status, e.held, e.found_by, e.email_kind, e.source, e.found_at,
  e.general_emails, e.general_waiting, e.people_emails, e.people_held, e.people_total,
  e.fit_score, e.home_office, e.fit_reason,
  to_char(e.found_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS found_key, lower(e.company) AS name_key`;

type PageRow = Omit<CompanyRow, "row_id" | "linkedin" | "run" | "found_at" | "contacts" | "general_searched_at"> & {
  row_id: string | number;
  found_at: Date | string;
  found_key: string;
  name_key: string | null;
};

/**
 * When the page's companies' general email was last searched (C7, migration
 * 164): a separate read after the page, behind a cached to_regclass check
 * (src/lib/enrich/search-ledger.ts), under a savepoint, so a missing table or
 * a failed read leaves the dates out and the page loads.
 */
async function searchedDates(c: PoolClient, tag: string, rowIds: number[]): Promise<Map<number, string>> {
  if (!rowIds.length) return new Map();
  await c.query("SAVEPOINT general_searched");
  try {
    const out = await generalSearchedAt(c, { tag, rowIds });
    await c.query("RELEASE SAVEPOINT general_searched");
    return out;
  } catch (e) {
    await c.query("ROLLBACK TO SAVEPOINT general_searched");
    console.error("companies/list: the search record:", e);
    return new Map();
  }
}

/**
 * One page of a client's listed companies, newest first or A to Z. Each page
 * reads on from the last row of the one before (keyset, on the partial indexes
 * of migration 124), so its cost depends on the page size, not on how many
 * companies the client has. A to Z puts companies with no name last. Each
 * company carries when its general email was last searched (C7), when recorded.
 */
export async function listCompanies(c: PoolClient, p: ListParams): Promise<CompaniesPage> {
  const params: unknown[] = [p.tag];
  const arg = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = ["e.client_tag = $1", "e.listed"];
  if (p.state) where.push(`e.state = ${arg(p.state)}`);
  if (p.status) where.push(`e.email_status = ${arg(p.status)}`);
  if (p.foundBy) where.push(`e.found_by = ${arg(p.foundBy)}`);
  if (p.hideHeld) where.push("NOT e.held");
  if (p.has === "people") where.push("e.people_emails + e.people_held > 0");
  if (p.has === "general") where.push("e.general_emails > 0");
  if (p.fitMin) where.push(`e.fit_score >= ${arg(p.fitMin)}::smallint`);
  if (p.home === "yes") where.push("e.home_office IS TRUE");
  if (p.home === "no") where.push("e.home_office IS FALSE");
  if (p.q) where.push(`e.search_text LIKE ${arg(`%${p.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)}`);

  const page = async (extra: ((a: (v: unknown) => string) => string) | null, order: string, limit: number) => {
    const ps = [...params];
    const a = (v: unknown) => {
      ps.push(v);
      return `$${ps.length}`;
    };
    const w = extra ? [...where, extra(a)] : where;
    const { rows } = await c.query<PageRow>(
      `SELECT ${PAGE_FIELDS} FROM enrich_companies e WHERE ${w.join(" AND ")} ORDER BY ${order} LIMIT ${a(limit)}`,
      ps
    );
    return rows;
  };

  const want = p.size + 1; // one more than the page: is there a next page?
  const after = p.after;
  let rows: PageRow[];
  if (p.sort === "newest") {
    rows = await page(
      after ? (a) => `(e.found_at, e.row_id) < (${a(after.key)}::timestamptz, ${a(after.id)}::bigint)` : null,
      "e.found_at DESC, e.row_id DESC",
      want
    );
  } else if (!after) {
    rows = await page(null, "lower(e.company), e.row_id", want);
  } else if (after.key !== null) {
    const key = after.key;
    rows = await page((a) => `(lower(e.company), e.row_id) > (${a(key)}::text, ${a(after.id)}::bigint)`, "lower(e.company), e.row_id", want);
    // The row comparison leaves out companies with no name; they follow every named one.
    if (rows.length < want) rows = rows.concat(await page(() => "lower(e.company) IS NULL", "e.row_id", want - rows.length));
  } else {
    rows = await page((a) => `lower(e.company) IS NULL AND e.row_id > ${a(after.id)}::bigint`, "e.row_id", want);
  }

  let next: string | null = null;
  if (rows.length > p.size) {
    rows = rows.slice(0, p.size);
    const last = rows[rows.length - 1];
    next = encodeCursor(
      p.sort === "newest"
        ? { sort: "newest", key: last.found_key, id: Number(last.row_id) }
        : { sort: "name", key: last.name_key, id: Number(last.row_id) }
    );
  }

  const ids = rows.map((r) => Number(r.row_id));
  type Extra = { row_id: string; linkedin: string | null; run_id: string | null; run_at: Date | null; run_mode: string | null; copied: boolean };
  const extras = new Map<number, Extra>();
  if (ids.length) {
    // The row's LinkedIn input, and the pull its row came from (bought, or copied free).
    const { rows: ex } = await c.query<Extra>(
      `SELECT r.id AS row_id, li.value #>> '{}' AS linkedin, cr.id AS run_id, cr.created_at AS run_at, cr.mode AS run_mode,
              coalesce(cr.registry_source_id = r.source_id, false) AS copied
         FROM enrich_rows r
         LEFT JOIN enrich_cells li ON li.row_id = r.id AND li.column_key = 'linkedin'
         LEFT JOIN aiark_company_runs cr ON cr.source_id = r.source_id OR cr.registry_source_id = r.source_id
        WHERE r.id = ANY($1::bigint[])`,
      [ids]
    );
    for (const x of ex) extras.set(Number(x.row_id), x);
  }

  // The first general emails and people of each company on the page (enrich_contacts), best first.
  const contacts = await contactsFor(c, { tag: p.tag, rowIds: ids });
  // When each company's general email was last searched (C7's record), when recorded.
  const searched = await searchedDates(c, p.tag, ids);

  let states: CompaniesPage["states"];
  if (!after) {
    const { rows: st } = await c.query<{ state: string; n: number }>(
      `SELECT state, count(*)::int AS n FROM enrich_companies
        WHERE client_tag = $1 AND listed AND coalesce(state, '') <> ''
        GROUP BY 1 ORDER BY 1 LIMIT 300`,
      [p.tag]
    );
    states = st;
  }

  return {
    rows: rows.map((r) => {
      const { found_key: _fk, name_key: _nk, ...rest } = r;
      void _fk;
      void _nk;
      const x = extras.get(Number(r.row_id));
      return {
        ...rest,
        row_id: Number(r.row_id),
        found_at: new Date(r.found_at).toISOString(),
        linkedin: x?.linkedin ?? null,
        run: x?.run_id
          ? { id: x.run_id, created_at: new Date(x.run_at!).toISOString(), mode: x.run_mode === "demo" ? "demo" : "live", copied: x.copied === true }
          : null,
        general_searched_at: searched.get(Number(r.row_id)) ?? null,
        contacts: contacts.get(Number(r.row_id)) ?? { general: [], people: [] },
      } satisfies CompanyRow;
    }),
    next,
    ...(states ? { states } : {}),
  };
}
