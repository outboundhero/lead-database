export type MatchMode = "contains" | "exact";

export interface IncludeExclude {
  include: string[];
  exclude: string[];
  operator: "OR" | "AND"; // within the include list: OR = match any, AND = match all
  includeUnknown?: boolean; // include leads where this field is null/empty
  // Per-side match settings (migration 062). Defaults preserve old behavior:
  // dropdown fields = exact, city/tags/keyword-style fields = contains.
  includeMode?: MatchMode;
  excludeMode?: MatchMode;
}

export interface RangeFilter {
  buckets: string[];
  includeUnknown: boolean;
  customMin?: number | null;
  customMax?: number | null;
}

export interface LocationFilter {
  country: IncludeExclude;
  state: IncludeExclude;
  city: IncludeExclude; // was a plain string — normalizeFilterState migrates old payloads
}

// Structured geo targeting (migration 062 `locationTargets` + 066
// fn_location_entry_condition): state-level entries omit city, and include
// entries OR together — "all of WA plus Miami, FL" is expressible, unlike the
// flat state/city filters which AND. state is a state_code; city matches by
// geoname id (exact place, no cross-state name collisions). Populated by
// client-tag auto-apply; editable via the Targeting chip.
export interface LocationTargetEntry {
  country: string;
  state?: string;
  city?: string;
}

export interface LocationTargetsFilter {
  include: LocationTargetEntry[];
  exclude: LocationTargetEntry[];
}

// New for OutboundHero — IncludeExclude shape for the keyword filter (was a plain string).
// matchMode 'exact' = whole-term matching (word-boundaried, plural-tolerant:
// "dry cleaner" matches only the full phrase — NOT everything containing
// "cleaner"; "house" still catches "housecleaning" via word-start) across
// company, domain/website, category, subcategory, additional_category.
// 'contains' = legacy substring across company/industries/overview.
export interface KeywordFilter {
  include: string[];
  exclude: string[];
  matchMode?: "contains" | "exact"; // legacy single mode (fallback for both sides)
  includeMode?: MatchMode;
  excludeMode?: MatchMode;
}

// Email/domain substring search (weebly.com, .gov, walmart.com …).
export interface EmailContainsFilter {
  include: string[];
  exclude: string[];
}

// The Category search's modes: MatchMode, and "rule", the client term rule
// (migration 164, fn_exclusion_term_regex): a term of 5 characters or fewer
// as a whole word, a longer one anywhere, exactly as the push gate matches a
// client's terms. Selecting a client sets it (APPLY_CLIENT_TARGETING), so the
// Leads view, its exports and its pushes match the client's terms as the gate
// does. Only the Category search has it.
export type CategorySearchMode = MatchMode | "rule";

// Category contains-search: type a term -> ILIKE match across category /
// subcategory / additional_category (include = OR, exclude removes matches).
export interface CategorySearchFilter {
  include: string[];
  exclude: string[];
  matchMode?: "contains" | "exact"; // legacy single mode (fallback for both sides)
  includeMode?: CategorySearchMode;
  excludeMode?: CategorySearchMode;
}

// Free-text tag search (any lead tag) + website/domain search.
export interface CustomTagsFilter { include: string[]; exclude: string[]; includeMode?: MatchMode; excludeMode?: MatchMode; }
export interface WebsiteFilter { include: string[]; exclude: string[]; includeMode?: MatchMode; excludeMode?: MatchMode; }

// "Ends with" filters (client request 2026-09-18): lower(email) / lower(domain)
// ends with each value — ".in", ".org", ".co", "@gmail.com". OR within include,
// every exclude is an AND-NOT. No modes. Domain falls back to the email's
// domain where the domain column is unset (same rule as the Website chip).
export interface SuffixFilter { include: string[]; exclude: string[]; }
const suffixList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];

// New for OutboundHero — email type segmented control. Default: both true.
export interface EmailTypeFilter {
  personal: boolean;
  general: boolean;
}

export interface FilterState {
  // Global logic between fields
  filterOperator: "AND" | "OR";

  // Text search
  fullName: string;
  excludeEmptyName: boolean;
  companyName: string;
  excludeEmptyCompany: boolean;
  excludeEmptyOverview: boolean;

  // Multi-select with include/exclude
  source: IncludeExclude;
  jobTitle: IncludeExclude;
  seniority: IncludeExclude;
  generalIndustry: IncludeExclude;
  specificIndustry: IncludeExclude;
  esp: IncludeExclude;
  company: IncludeExclude;  // searchable exact-match dropdown (include/exclude)
  category: IncludeExclude;
  subcategory: IncludeExclude;
  additionalCategory: IncludeExclude;
  tags: IncludeExclude;                 // Bison tags (client tags etc.), substring match

  // Selected client (client req #1: "client tags control settings and export
  // history — they don't need to be a lead filter"). Drives targeting
  // auto-apply, export scoping/dedupe and push routing; it is deliberately NOT
  // translated into a leads.tags filter, so a client's search still sees
  // untagged leads (the ones a push is about to tag).
  clientTag?: string | null;

  // Category cascade (client req 2026-08-06): values picked in the Category
  // filter also apply to Subcategory + Additional/SEO (same contains/exact
  // mode); includeCompany extends excludes to the company name too.
  categoryCascade?: { enabled: boolean; includeCompany: boolean };

  // Location
  location: LocationFilter;
  locationTargets: LocationTargetsFilter;

  // Range
  companySize: RangeFilter;
  revenue: RangeFilter;

  // Keyword (now include + exclude, multi-field ILIKE across company_name,
  // general_industry, specific_industry, company_overview)
  keyword: KeywordFilter;
  emailContains: EmailContainsFilter;
  categorySearch: CategorySearchFilter;
  customTags: CustomTagsFilter;
  website: WebsiteFilter;
  emailSuffix: SuffixFilter;    // email ends with (.in / .org / @gmail.com)
  domainSuffix: SuffixFilter;   // domain ends with

  /**
   * Rows unchecked out of a "select all N" — the selection is "everything
   * matching, MINUS these". Attached to an ACTION (export, delete, count,
   * push) at the point it is taken, never by the reducer and never saved in a
   * preset or shared link: it describes a selection, not a search. Honoured by
   * fn_lead_filter_conditions (114), so the UI and the server cannot disagree
   * about what was selected. Capped at EXCLUDE_IDS_MAX.
   */
  excludeIds?: string[];

  // One-box search: comma-separated terms OR'd across email, company,
  // first/last name, domain, category, subcategory.
  globalSearch: string;

  // OutboundHero additions
  emailType: EmailTypeFilter;          // default both true → no filter
  includeBounced?: boolean;             // admin-only override; default false → hide bounced
  // Commercial cleaning client: exclude ~230 default job titles (whole-word).
  commercialCleaning?: boolean;

  // Spreadsheet-style per-column header filters: { state: ["Nevada","Utah"] }.
  // The array is a KEEP-list of ticked values, so an absent or empty entry
  // means "no constraint on this column" — never "match nothing". '__BLANK__'
  // is the sentinel for rows with no value. Handled by fn_lead_filter_conditions
  // (migration 088), which also whitelists the permitted column names.
  columnFilters: Record<string, string[]>;

  // Pagination
  page: number;
  pageSize: number;
  sortBy: string;
  sortDir: "asc" | "desc";
}

function ie(operator: "OR" | "AND" = "OR"): IncludeExclude {
  return { include: [], exclude: [], operator };
}

// Mimecast is excluded BY DEFAULT (client request, 2026-09-16): a fresh Leads
// page, Reset, and every client selection start with this chip in place, and
// an operator who actually wants Mimecast accounts removes the chip (✕ / Clear).
// Removal sticks for the session: normalizeFilterState keeps an explicit
// `exclude: []` (mergeIE only falls back to this default when the key is
// absent), so presets, shared links, exports and pushes carry what the chip
// shows. The literal must match leads.esp byte-for-byte — ESP matching is exact
// (buildRpcFilters passes no Contains/Exact mode for esp) and the column holds
// exactly "Mimecast". The SQL exclusion is NULL-safe
// (`esp IS NULL OR esp <> ALL(...)`), so leads with no ESP are NOT dropped.
// This is deliberately NOT in fn_client_eligibility_conditions: the push-worker
// re-checks eligibility per lead at send time, so a rule there would strip
// Mimecast even after the operator removed the chip.
export const DEFAULT_ESP_EXCLUDE: readonly string[] = ["Mimecast"];

/** True when the ESP filter is still exactly the shipped default (nothing the operator chose). */
export function isDefaultEsp(esp: IncludeExclude): boolean {
  return (
    esp.include.length === 0 &&
    !esp.includeUnknown &&
    esp.exclude.length === DEFAULT_ESP_EXCLUDE.length &&
    esp.exclude.every((v, i) => v === DEFAULT_ESP_EXCLUDE[i])
  );
}

export const DEFAULT_FILTER_STATE: FilterState = {
  filterOperator: "AND",
  fullName: "",
  excludeEmptyName: false,
  companyName: "",
  excludeEmptyCompany: false,
  excludeEmptyOverview: false,
  source: ie(),
  jobTitle: ie(),
  seniority: ie(),
  generalIndustry: ie(),
  specificIndustry: ie(),
  esp: { include: [], exclude: [...DEFAULT_ESP_EXCLUDE], operator: "OR" },
  company: ie(),
  category: ie(),
  subcategory: ie(),
  additionalCategory: ie(),
  tags: ie(),
  clientTag: null,
  categoryCascade: { enabled: false, includeCompany: false },
  location: {
    country: ie(),
    state: ie(),
    city: ie(),
  },
  locationTargets: { include: [], exclude: [] },
  companySize: { buckets: [], includeUnknown: false },
  revenue: { buckets: [], includeUnknown: false },
  keyword: { include: [], exclude: [], matchMode: "contains" },
  emailContains: { include: [], exclude: [] },
  categorySearch: { include: [], exclude: [], matchMode: "contains" },
  customTags: { include: [], exclude: [] },
  website: { include: [], exclude: [] },
  emailSuffix: { include: [], exclude: [] },
  domainSuffix: { include: [], exclude: [] },
  globalSearch: "",
  emailType: { personal: true, general: true },
  includeBounced: false,
  commercialCleaning: false,
  columnFilters: {},
  page: 1,
  pageSize: 50,
  sortBy: "created_at",
  sortDir: "desc",
};

function sanitizeTargetEntries(v: unknown): LocationTargetEntry[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (e): e is LocationTargetEntry =>
      !!e && typeof e === "object" && typeof (e as LocationTargetEntry).country === "string" &&
      (e as LocationTargetEntry).country.trim().length > 0
  );
}

// Deep-merge a possibly-stale/partial FilterState (old saved presets, old
// client payloads, URL state) onto DEFAULT_FILTER_STATE so fields added after
// the state was saved (e.g. category/subcategory) are always present. Every
// consumer of externally-sourced filters (preset load, /api/exports/stream,
// /api/bison/push, /api/leads/filter) must pass through this.
export function normalizeFilterState(partial: unknown): FilterState {
  const p = (partial && typeof partial === "object" ? partial : {}) as Partial<FilterState>;
  const mode = (m: unknown): MatchMode | undefined =>
    m === "exact" || m === "contains" ? m : undefined;
  // The Category search also keeps "rule" (the client term rule); every other field drops it.
  const csMode = (m: unknown): CategorySearchMode | undefined => (m === "rule" ? m : mode(m));
  const mergeIE = (v: Partial<IncludeExclude> | undefined, d: IncludeExclude): IncludeExclude => ({
    include: Array.isArray(v?.include) ? v.include : d.include,
    exclude: Array.isArray(v?.exclude) ? v.exclude : d.exclude,
    operator: v?.operator === "AND" ? "AND" : d.operator,
    includeUnknown: typeof v?.includeUnknown === "boolean" ? v.includeUnknown : d.includeUnknown,
    includeMode: mode(v?.includeMode),
    excludeMode: mode(v?.excludeMode),
  });
  const d = DEFAULT_FILTER_STATE;
  return {
    ...d,
    ...p,
    source: mergeIE(p.source, d.source),
    jobTitle: mergeIE(p.jobTitle, d.jobTitle),
    seniority: mergeIE(p.seniority, d.seniority),
    generalIndustry: mergeIE(p.generalIndustry, d.generalIndustry),
    specificIndustry: mergeIE(p.specificIndustry, d.specificIndustry),
    esp: mergeIE(p.esp, d.esp),
    company: mergeIE(p.company, d.company),
    category: mergeIE(p.category, d.category),
    subcategory: mergeIE(p.subcategory, d.subcategory),
    additionalCategory: mergeIE(p.additionalCategory, d.additionalCategory),
    tags: mergeIE(p.tags, d.tags),
    location: {
      country: mergeIE(p.location?.country, d.location.country),
      state: mergeIE(p.location?.state, d.location.state),
      // Legacy payloads stored city as a plain string — fold it into include[].
      city: typeof (p.location as { city?: unknown } | undefined)?.city === "string"
        ? { ...d.location.city, include: (p.location!.city as unknown as string) ? [p.location!.city as unknown as string] : [] }
        : mergeIE(p.location?.city as Partial<IncludeExclude> | undefined, d.location.city),
    },
    clientTag: typeof p.clientTag === "string" && p.clientTag.trim() ? p.clientTag.trim() : null,
    categoryCascade: {
      enabled: p.categoryCascade?.enabled === true,
      includeCompany: p.categoryCascade?.includeCompany === true,
    },
    locationTargets: {
      include: sanitizeTargetEntries(p.locationTargets?.include),
      exclude: sanitizeTargetEntries(p.locationTargets?.exclude),
    },
    companySize: { ...d.companySize, ...(p.companySize ?? {}) },
    revenue: { ...d.revenue, ...(p.revenue ?? {}) },
    keyword: {
      include: Array.isArray(p.keyword?.include) ? p.keyword.include : d.keyword.include,
      exclude: Array.isArray(p.keyword?.exclude) ? p.keyword.exclude : d.keyword.exclude,
      matchMode: p.keyword?.matchMode === "exact" ? "exact" : "contains",
      includeMode: mode(p.keyword?.includeMode),
      excludeMode: mode(p.keyword?.excludeMode),
    },
    emailContains: {
      include: Array.isArray(p.emailContains?.include) ? p.emailContains.include : d.emailContains.include,
      exclude: Array.isArray(p.emailContains?.exclude) ? p.emailContains.exclude : d.emailContains.exclude,
    },
    categorySearch: {
      include: Array.isArray(p.categorySearch?.include) ? p.categorySearch.include : d.categorySearch.include,
      exclude: Array.isArray(p.categorySearch?.exclude) ? p.categorySearch.exclude : d.categorySearch.exclude,
      matchMode: p.categorySearch?.matchMode === "exact" ? "exact" : "contains",
      includeMode: csMode(p.categorySearch?.includeMode),
      excludeMode: csMode(p.categorySearch?.excludeMode),
    },
    customTags: {
      include: Array.isArray(p.customTags?.include) ? p.customTags.include : d.customTags.include,
      exclude: Array.isArray(p.customTags?.exclude) ? p.customTags.exclude : d.customTags.exclude,
      includeMode: mode(p.customTags?.includeMode),
      excludeMode: mode(p.customTags?.excludeMode),
    },
    website: {
      include: Array.isArray(p.website?.include) ? p.website.include : d.website.include,
      exclude: Array.isArray(p.website?.exclude) ? p.website.exclude : d.website.exclude,
      includeMode: mode(p.website?.includeMode),
      excludeMode: mode(p.website?.excludeMode),
    },
    // Only non-blank strings survive: the SQL skips blank suffixes (a blank
    // would match every row), so a blank-only value must not count as an
    // active filter either (it would satisfy the bulk-delete guard with no
    // real condition behind it).
    emailSuffix: { include: suffixList(p.emailSuffix?.include), exclude: suffixList(p.emailSuffix?.exclude) },
    domainSuffix: { include: suffixList(p.domainSuffix?.include), exclude: suffixList(p.domainSuffix?.exclude) },
    // Carried through (an export normalises before building its payload) but
    // only ever present when an action attached it.
    ...(sanitizeExcludeIds(p.excludeIds).length ? { excludeIds: sanitizeExcludeIds(p.excludeIds) } : {}),
    globalSearch: typeof p.globalSearch === "string" ? p.globalSearch : d.globalSearch,
    emailType: { ...d.emailType, ...(p.emailType ?? {}) },
    commercialCleaning: p.commercialCleaning === true,
    // Keep only string arrays with at least one value: an empty array is not a
    // constraint, so carrying it forward would just be noise in saved presets.
    columnFilters: sanitizeColumnFilters(p.columnFilters),
  };
}

function sanitizeColumnFilters(v: unknown): Record<string, string[]> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, string[]> = {};
  for (const [col, values] of Object.entries(v as Record<string, unknown>)) {
    if (!Array.isArray(values)) continue;
    const clean = values.filter((x): x is string => typeof x === "string");
    if (clean.length > 0) out[col] = clean;
  }
  return out;
}

/**
 * A search that NAMES a client must carry that client's territory. Returns the
 * tag whose targeting has to be applied, or null when there is nothing to do.
 *
 * Without the territory the query has nothing selective to narrow on: it scans
 * all ~9M leads (an export off it dies on the statement timeout) and anything
 * it returned would be outside the client's area. A search that carries
 * targeting of its own is left alone — that is a deliberately hand-narrowed
 * subset of the client's cities, not a missing one.
 */
// Beyond this many unchecked rows, "select all minus N" stops being the
// sensible shape (and the SQL condition stops being small). The UI asks the
// operator to narrow the filters instead; SQL enforces the same cap.
export const EXCLUDE_IDS_MAX = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const sanitizeExcludeIds = (v: unknown): string[] =>
  Array.isArray(v)
    ? [...new Set(v.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)))].slice(0, EXCLUDE_IDS_MAX)
    : [];

export function needsClientTargeting(
  f: { clientTag?: string | null; locationTargets?: { include?: unknown[]; exclude?: unknown[] } } | null | undefined,
): string | null {
  const tag = f?.clientTag;
  if (typeof tag !== "string" || !tag) return null;
  const t = f?.locationTargets;
  const hasOwnTargeting = (t?.include?.length ?? 0) > 0 || (t?.exclude?.length ?? 0) > 0;
  return hasOwnTargeting ? null : tag;
}

export function countActiveFilters(filters: FilterState): number {
  let count = 0;
  if (filters.fullName || filters.excludeEmptyName) count++;
  if (filters.companyName || filters.excludeEmptyCompany) count++;
  if (filters.excludeEmptyOverview) count++;
  if (filters.source.include.length || filters.source.exclude.length || filters.source.includeUnknown) count++;
  if (filters.jobTitle.include.length || filters.jobTitle.exclude.length || filters.jobTitle.includeUnknown) count++;
  if (filters.seniority.include.length || filters.seniority.exclude.length || filters.seniority.includeUnknown) count++;
  if (filters.generalIndustry.include.length || filters.generalIndustry.exclude.length || filters.generalIndustry.includeUnknown) count++;
  if (filters.specificIndustry.include.length || filters.specificIndustry.exclude.length || filters.specificIndustry.includeUnknown) count++;
  // ESP counts as "active" only when it DIFFERS from the shipped default. The
  // default Mimecast exclusion must not make a fresh page report an active
  // filter: that would show Reset with nothing to reset and — the real hazard —
  // enable the toolbar Delete button with no selection in "filtered" mode
  // (deleteEnabled = … || activeFilterCount > 0 on the leads page). Removing the
  // chip DOES count, so Reset appears and restores the default.
  if (!isDefaultEsp(filters.esp)) count++;
  if (filters.company.include.length || filters.company.exclude.length || filters.company.includeUnknown) count++;
  if (filters.category.include.length || filters.category.exclude.length || filters.category.includeUnknown) count++;
  if (filters.subcategory.include.length || filters.subcategory.exclude.length || filters.subcategory.includeUnknown) count++;
  if (filters.additionalCategory.include.length || filters.additionalCategory.exclude.length || filters.additionalCategory.includeUnknown) count++;
  if (filters.tags.include.length || filters.tags.exclude.length) count++;
  if (filters.location.country.include.length || filters.location.country.exclude.length || filters.location.country.includeUnknown) count++;
  if (filters.location.state.include.length || filters.location.state.exclude.length || filters.location.state.includeUnknown) count++;
  if (filters.location.city.include.length || filters.location.city.exclude.length) count++;
  if (filters.locationTargets.include.length || filters.locationTargets.exclude.length) count++;
  if (filters.companySize.buckets.length || filters.companySize.includeUnknown || filters.companySize.customMin || filters.companySize.customMax) count++;
  if (filters.revenue.buckets.length || filters.revenue.includeUnknown) count++;
  if (filters.keyword.include.length || filters.keyword.exclude.length) count++;
  if (filters.emailContains.include.length || filters.emailContains.exclude.length) count++;
  if (filters.categorySearch.include.length || filters.categorySearch.exclude.length) count++;
  if (filters.customTags.include.length || filters.customTags.exclude.length) count++;
  if (filters.website.include.length || filters.website.exclude.length) count++;
  if (filters.emailSuffix.include.length || filters.emailSuffix.exclude.length) count++;
  if (filters.domainSuffix.include.length || filters.domainSuffix.exclude.length) count++;
  if (filters.globalSearch.trim()) count++;
  // emailType counts as active only when not both selected (i.e. user has restricted)
  if (!(filters.emailType.personal && filters.emailType.general)) count++;
  if (filters.includeBounced) count++;
  if (filters.commercialCleaning) count++;
  // One per constrained column, so the badge reflects header filters too —
  // otherwise a table narrowed from its headers looks unfiltered.
  count += Object.values(filters.columnFilters ?? {}).filter((v) => v.length > 0).length;
  return count;
}
