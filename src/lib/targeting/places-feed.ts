import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { cityKey, cityKeyIn } from "../../../scripts/lib/aiark/geo.mjs";
import { placeParts } from "../../../scripts/lib/city-aliases.mjs";

// The places feed (GET /api/targeting/places): every client's places for the
// GMaps scraper app (gmaps-ui), so its search towns come from the lead
// database's one parse of the onboarding sheet (client_targeting, written by
// the sheet sync or a hand edit), not from a parse of its own. Each client's
// exclusion and inclusion terms come with them (exclude_terms, include_terms,
// migration 078): gmaps-ui drops a scraped place by the very list the lead
// database checks it against, with the database's own rule, instead of an
// exclusion parse of its own. terms_rule names that rule (TERMS_RULES), so
// gmaps-ui can ship the client term rule (migration 163) before the feed asks
// for it: "contains" until the flip setting says otherwise (feedTermsRule).
// And the categories each client asked for on the onboarding sheet (its target
// answer as the taxonomy's families, migration 168; feedCategories), from the
// targeting sync's parse, with their own categories_version.
// Read only: the flip setting, one read of client_targeting, one of
// lead_categories and one lookup in the geo reference, in a READ ONLY
// transaction. Nothing here writes.

/**
 * One place as the feed sends it: state null is the whole country, city null
 * the whole state.
 *
 * ref_id is OUR geo reference's id for the city (geo_locations.geoname_id,
 * migration 064, loaded from GeoNames). It is NOT a Google Ads geo id. The
 * city is matched in its country and state by the send gate's own lookup
 * (fn_city_ids, migration 162) on the name key the location resolver uses
 * (cityKey in scripts/lib/aiark/geo.mjs: accents folded, only a-z kept, so
 * "St. Paul" and "Saint Paul" are different names), the state's aliases first
 * ("New York" in NY is New York City); when several reference cities there
 * share the key, the most populous, then the lowest id. null when the place
 * is no city or nothing in the reference matches.
 *
 * An entry that covers other places (New York City's five boroughs,
 * migration 169: what the send gate matches for it) brings each of them as a
 * place of its own, with its own ref_id (feedWithParts): an included NYC
 * brings the boroughs the client does not exclude, an excluded NYC every
 * borough (an exclusion wins, as in the send gate). A borough the list names
 * already is not sent twice. The entry's own place and ref_id are unchanged.
 *
 * lat and lng are always null for now: geo_locations holds no coordinates
 * (neither 064 nor scripts/load-geo-reference.mjs loads any). They are in the
 * shape so the reference can add coordinates later with no change of contract.
 */
export type FeedPlace = {
  country: string;
  state: string | null;
  city: string | null;
  ref_id: number | null;
  lat: number | null;
  lng: number | null;
};

/**
 * How gmaps-ui must match a client's terms against a place's name and Google
 * category (FeedClient.terms_rule). Case is ignored in both.
 *
 * - "contains": every term anywhere in the text, as a plain substring: the
 *   database's rule from migration 093 to 163, and what gmaps-ui did before G5.
 * - "short-whole-word-5": the client term rule (migration 163; CLAUDE.md "The
 *   client term rule"; clientTermTest in scripts/lib/enrich/client-checks.mjs).
 *   A term of 5 characters or fewer (every character of the trimmed term)
 *   stands as a whole word: no letter or digit right before or right after it,
 *   one plural ending allowed ("s", or "es" when the term ends in s, x, z, ch
 *   or sh), a run of spaces inside it matching any run of white space, every
 *   other character as written. A longer term matches anywhere, as "contains".
 *   As the pipeline builds it: a letter or digit is the class [\p{L}\p{Nd}]
 *   (WORD_CHAR) and a short term's expression runs with the flags "iu"
 *   (TERM_FLAGS); a longer term is text.toLowerCase().includes(term). The
 *   database's ~* differs from that on a few characters (U+0345, the long s,
 *   the Kelvin sign, a final sigma, the micro sign, "ẞ", "İ"): the
 *   "differences" of scripts/fixtures/term-rule-cases.json, whose javascript
 *   answers a copy built this way gives.
 *
 * The 5 is the pipeline's WHOLE_WORD_MAX, and the class and flags its WORD_CHAR
 * and TERM_FLAGS; scripts/test-places-feed.mjs holds them together.
 */
export const TERMS_RULES = ["contains", "short-whole-word-5"] as const;
export type TermsRule = (typeof TERMS_RULES)[number];

/** The rule sent with no flip setting: the one gmaps-ui matched by before G5. */
export const DEFAULT_TERMS_RULE: TermsRule = "contains";

/**
 * The flip setting: the enrich_settings row with this key, its value
 * {"terms_rule": "short-whole-word-5"}. No row (as shipped) sends "contains".
 * Setting it is the flip, a later go: every client's terms_version moves then
 * (termsVersion), and gmaps-ui re-checks on its next read. Deleting the row
 * undoes it.
 */
export const FEED_SETTING_KEY = "places_feed";

/**
 * The feed's terms_rule from the flip setting's value (null with no row). A
 * value that names no rule the feed knows (a typo, another shape) sends
 * "contains", today's rule, with known false, so the read can log it: the
 * feed keeps answering, and gmaps-ui keeps matching as before.
 */
export function feedTermsRule(value: unknown): { rule: TermsRule; known: boolean } {
  if (value === null || value === undefined) return { rule: DEFAULT_TERMS_RULE, known: true };
  const named = typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).terms_rule : undefined;
  const rule = TERMS_RULES.find((r) => r === named);
  return rule ? { rule, known: true } : { rule: DEFAULT_TERMS_RULE, known: false };
}

/**
 * A client's categories_status (FeedClient.categories_status):
 *
 * - "ok": categories is the list the targeting sync's last successful include
 *   pass made from the client's target answer (categories_text). A later
 *   failed pass keeps it, and so does a target cell that later gives no answer
 *   ("no answer, no change").
 * - "no_answer": the target cell has never held a real answer (blank, or a
 *   non-answer such as "N/A") since the include pass first ran for the client.
 * - "not_parsed": no list. No include pass has succeeded for the client
 *   (nothing stored, or the sync's "pending": tried and failed with nothing
 *   stored before), it has no onboarding-sheet row, or its stored value is not
 *   one the sync writes. And every client is not_parsed while no
 *   lead_categories row is marked as a family (the taxonomy sync has not
 *   marked one yet, or migration 168 is not applied).
 *
 * categories is [] and categories_text null unless the status is "ok".
 */
export const CATEGORIES_STATUSES = ["ok", "no_answer", "not_parsed"] as const;
export type CategoriesStatus = (typeof CATEGORIES_STATUSES)[number];

/**
 * One client_targeting row. version changes whenever its countries or places
 * do, and only then; terms_version whenever its terms or the terms rule do,
 * and only then; categories_version whenever its categories or their status
 * do, and only then (an edited answer that gives the same list moves
 * categories_text alone). So a terms edit moves terms_version alone, and a
 * places edit version alone.
 */
export type FeedClient = {
  tag: string;
  updated_at: string | null;
  sheet_synced_at: string | null;
  /** client_targeting.locations_locked: the places were edited by hand and the sheet sync leaves them alone (139). */
  locked: boolean;
  /** The first 16 hex of the sha256 of JSON {countries, places, exclude_places}, exactly as sent. No terms in it. */
  version: string;
  countries: string[];
  places: FeedPlace[];
  exclude_places: FeedPlace[];
  /** The first 16 hex of the sha256 of JSON {exclude_terms, include_terms}, exactly as sent, and terms_rule too unless it is "contains" (termsVersion). */
  terms_version: string;
  /** How to match both lists (TERMS_RULES): "contains" until the flip setting (FEED_SETTING_KEY) names the client term rule. */
  terms_rule: TermsRule;
  /** client_targeting.exclude_terms as the pipeline reads it (feedTerms): THE list the send gate and client_exclusions check. */
  exclude_terms: string[];
  /** client_targeting.include_terms, read the same way: client_inclusions' list (with none, every company passes). */
  include_terms: string[];
  /** The first 16 hex of the sha256 of JSON {categories, categories_status}, exactly as sent (categoriesVersion). No text in it. */
  categories_version: string;
  /** "ok", "no_answer" or "not_parsed" (CATEGORIES_STATUSES). */
  categories_status: CategoriesStatus;
  /** The client's target categories as the taxonomy's families, in lead_categories' current spelling, once each, in code-unit order (feedCategories); [] unless "ok". */
  categories: string[];
  /** The target answer (the trimmed sheet cell) the list was made from, when "ok"; null otherwise. */
  categories_text: string | null;
};

export type PlacesFeed = { generated_at: string; clients: FeedClient[] };

type Place = { country: string; state: string | null; city: string | null };

type TargetingRow = {
  client_tag: string;
  countries: unknown;
  include_locations: unknown;
  exclude_locations: unknown;
  locations_locked: boolean | null;
  updated_at: Date | string | null;
  sheet_synced_at: Date | string | null;
  exclude_terms: unknown;
  include_terms: unknown;
  /** client_targeting.target_categories (168), null when there is none or no such column. */
  target_categories: unknown;
};

/** One lead_categories row as CATEGORIES_SQL reads it: family is its on_category_tab (168), false before 168. */
type CategoryRow = { name: unknown; family: unknown };

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// Code-unit order, the same on every machine (no locale).
const cmp = (a: string | null, b: string | null) => {
  const x = a ?? "";
  const y = b ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
};
const byPlace = (a: Place, b: Place) => cmp(a.country, b.country) || cmp(a.state, b.state) || cmp(a.city, b.city);

/**
 * A stored list of places (client_targeting.include_locations or
 * exclude_locations) as the feed sends it: country and state codes trimmed and
 * upper case, the city trimmed, a blank part null, sorted by country, state
 * and city, so the stored order never changes the version. An entry with no
 * country is left out: the send gate ignores it too (fn_location_entry_condition).
 */
export function feedEntries(list: unknown): Place[] {
  const out: Place[] = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    const country = text(r.country).toUpperCase();
    if (!country) continue;
    out.push({ country, state: text(r.state).toUpperCase() || null, city: text(r.city) || null });
  }
  return out.sort(byPlace);
}

/**
 * A list as feedEntries sends it, with the places its entries cover (169):
 * after each city entry with parts, each part (its reference name, in the
 * entry's country and state) that neither this list nor `others` (the client's
 * other list) names already (by cityKeyIn in that state), then sorted as
 * feedEntries sorts. A client with no such entry gets feedEntries' answer
 * exactly, so its version is unchanged.
 */
export function feedWithParts(list: Place[], others: Place[] = []): Place[] {
  const keyOf = (p: Place) => (p.state && p.city ? `${p.country}|${p.state}|${cityKeyIn(p.country, p.state, p.city)}` : null);
  const named = new Set([...list, ...others].map(keyOf).filter((k): k is string => k !== null));
  const added: Place[] = [];
  for (const p of list) {
    if (!p.state || !p.city) continue;
    for (const part of placeParts(p.country, p.state, cityKeyIn(p.country, p.state, p.city))) {
      const k = `${p.country}|${p.state}|${part.key}`;
      if (named.has(k)) continue;
      named.add(k);
      added.push({ country: p.country, state: p.state, city: part.name });
    }
  }
  return added.length ? [...list, ...added].sort(byPlace) : list;
}

/** Countries as sent: trimmed, upper case, blanks dropped, once each, sorted. */
export function feedCountries(v: unknown): string[] {
  return [...new Set((Array.isArray(v) ? v : []).map((c) => text(c).toUpperCase()).filter(Boolean))].sort();
}

/** A client's version: the first 16 hex of the sha256 of JSON {countries, places, exclude_places}, as sent. */
export function placesVersion(p: Pick<FeedClient, "countries" | "places" | "exclude_places">): string {
  const json = JSON.stringify({ countries: p.countries, places: p.places, exclude_places: p.exclude_places });
  return createHash("sha256").update(json).digest("hex").slice(0, 16);
}

/**
 * A stored term list (client_targeting.exclude_terms or include_terms) as the
 * feed sends it, each term read the way the pipeline reads it
 * (client_exclusions and client_inclusions in
 * scripts/lib/enrich/client-checks.mjs): trimmed, lower case, a blank or null
 * one dropped; then once each and sorted in code-unit order, as the writers
 * store a list (the sheet sync, and cleanTerms for the Rules dialog). So a
 * well-formed list goes out exactly as stored, and the stored order never
 * changes terms_version. (078's backfill sorted by the database's collation: a
 * list no writer has touched since goes out in code-unit order, the same terms.)
 */
export function feedTerms(v: unknown): string[] {
  const terms = (Array.isArray(v) ? v : []).map((t) => (t == null ? "" : String(t).trim().toLowerCase()));
  return [...new Set(terms.filter(Boolean))].sort();
}

/**
 * A client's terms_version: the first 16 hex of the sha256 of JSON
 * {exclude_terms, include_terms} as sent while terms_rule is "contains", and of
 * {exclude_terms, include_terms, terms_rule} for any other rule. So adding the
 * field moved no client's terms_version, and the flip moves every client's
 * once (a client with no terms too), so gmaps-ui re-checks each.
 */
export function termsVersion(t: Pick<FeedClient, "exclude_terms" | "include_terms" | "terms_rule">): string {
  const json =
    t.terms_rule === "contains"
      ? JSON.stringify({ exclude_terms: t.exclude_terms, include_terms: t.include_terms })
      : JSON.stringify({ exclude_terms: t.exclude_terms, include_terms: t.include_terms, terms_rule: t.terms_rule });
  return createHash("sha256").update(json).digest("hex").slice(0, 16);
}

/**
 * The families the feed may send, from CATEGORIES_SQL's rows: each
 * lead_categories row marked on_category_tab (migration 168: a family on a
 * "Category:" tab of the taxonomy sheet at the taxonomy sync's last good
 * read), by its name in lower case, to its name as lead_categories spells it
 * now. An unmarked row is no family, and its name is never sent. Should two
 * marked names ever read the same in lower case here (168's unique index on
 * lower(name) keeps the database from holding two, but JavaScript's lower
 * case differs from the database's on a few characters), the first in the
 * read's order wins, the same on every read.
 */
export function categoryFamilies(rows: readonly CategoryRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) {
    if (r.family !== true || typeof r.name !== "string" || !r.name.trim()) continue;
    const key = r.name.toLowerCase();
    if (!out.has(key)) out.set(key, r.name);
  }
  return out;
}

/** A client's categories as sent, with what the read's log line counts (dropped, malformed: never sent). */
export type FeedCategories = {
  status: CategoriesStatus;
  categories: string[];
  text: string | null;
  /**
   * Stored names left out of an "ok" list that the log counts: no lead_categories row by that name at all now (when the
   * read's names are given), or no name at all (blank, not a string). A name of a row that is no family (unmarked) is
   * left out too, but not counted: client-specific rows are expected there.
   */
  dropped: number;
  /** The stored value is not one the targeting sync writes, so it went out as "not_parsed". */
  malformed: boolean;
};

/**
 * A client's categories as the feed sends them, from its stored
 * client_targeting.target_categories (the targeting sync's include pass,
 * migration 168: {status, categories, text, exclusion, at, model}, or null)
 * and the families (categoryFamilies):
 *
 * - "ok": each stored name trimmed and matched to a family, case ignored, and
 *   sent in the family's current spelling, so a family the taxonomy sync
 *   respells goes out respelled with no new parse. A name that is no family
 *   now (unmarked, gone, never one) is left out; it is counted (for the log
 *   line) only when no lead_categories row holds it at all (`held`, the
 *   read's names; without them every such name counts). Each once, in
 *   code-unit order (as feedTerms), so the stored order never moves
 *   categories_version. text is the stored answer the list was made from
 *   (null if the value holds none).
 * - "no_answer": [] and null, whatever is stored with it.
 * - "not_parsed": [] and null for nothing stored, the sync's "pending", and
 *   for every client while there is no family at all (no lead_categories row
 *   marked yet). A value the sync never writes (not an object, another status,
 *   an "ok" with no categories list) is not_parsed too, and counted as
 *   malformed; 168's check keeps such values out of the column.
 */
export function feedCategories(stored: unknown, families: ReadonlyMap<string, string>, held: ReadonlySet<string> | null = null): FeedCategories {
  const none = (malformed: boolean): FeedCategories => ({ status: "not_parsed", categories: [], text: null, dropped: 0, malformed });
  if (stored === null || stored === undefined) return none(false);
  if (typeof stored !== "object" || Array.isArray(stored)) return none(true);
  const v = stored as Record<string, unknown>;
  const known = v.status === "pending" || v.status === "no_answer" || (v.status === "ok" && Array.isArray(v.categories));
  if (!known) return none(true);
  if (families.size === 0 || v.status === "pending") return none(false);
  if (v.status === "no_answer") return { status: "no_answer", categories: [], text: null, dropped: 0, malformed: false };
  const sent = new Set<string>();
  let dropped = 0;
  for (const n of v.categories as unknown[]) {
    const family = typeof n === "string" ? families.get(n.trim().toLowerCase()) : undefined;
    if (family !== undefined) sent.add(family);
    else if (typeof n !== "string" || !held || !held.has(n.trim().toLowerCase())) dropped++;
  }
  return { status: "ok", categories: [...sent].sort(), text: typeof v.text === "string" ? v.text : null, dropped, malformed: false };
}

/**
 * A client's categories_version: the first 16 hex of the sha256 of JSON
 * {categories, categories_status} as sent, keys in that order. categories_text
 * is in no version, so an edited answer that gives the same list moves the text
 * alone. With no list: not_parsed 722d712ef5dd681b, no_answer f9b88b95832648cd,
 * ok with [] 1095bca31c3cc766.
 */
export function categoriesVersion(c: Pick<FeedClient, "categories" | "categories_status">): string {
  const json = JSON.stringify({ categories: c.categories, categories_status: c.categories_status });
  return createHash("sha256").update(json).digest("hex").slice(0, 16);
}

/**
 * The read's one log line about the categories, counts only (never a name or a
 * text), or null when there is nothing to say: no family at all (so every
 * client went out not_parsed), or stored names left out and values not as the
 * sync writes them.
 */
function categoriesNote(cats: readonly FeedCategories[], stored: readonly unknown[], categoryRows: number, families: number): string | null {
  if (families === 0) {
    const held = stored.filter((v) => v !== null && v !== undefined).length;
    return (
      `[places feed] categories: no lead_categories row is marked as a family on a "Category:" tab (${categoryRows} row(s) read; ` +
      `the taxonomy sync has not marked one yet, or migration 168 is not applied): every client's categories are sent as not_parsed, ` +
      `${held} client(s) with a stored value among them`
    );
  }
  const dropped = cats.reduce((n, c) => n + c.dropped, 0);
  const malformed = cats.filter((c) => c.malformed).length;
  if (!dropped && !malformed) return null;
  return (
    `[places feed] categories: ${dropped} stored name(s) of ${cats.filter((c) => c.dropped > 0).length} client(s) left out ` +
    `(no lead_categories row by that name now); ${malformed} stored value(s) not as the targeting sync writes them, sent as not_parsed`
  );
}

/** What the geo lookup asks for a city place (its country, state and name key), or null for a place that is no city. */
function lookupOf(p: Place): { id: string; ask: [string, string, string] } | null {
  if (!p.state || !p.city) return null;
  const key = cityKey(p.city);
  return key ? { id: JSON.stringify([p.country, p.state, key]), ask: [p.country, p.state, key] } : null;
}

function iso(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

// The flip setting (FEED_SETTING_KEY): no row as shipped.
const SETTING_SQL = `SELECT value FROM enrich_settings WHERE key = $1`;

// Every client_targeting row, in tag order (byte order, the same everywhere). target_categories (168) through
// to_jsonb, so a database without 168 reads every client's as none (not_parsed) instead of failing.
const TARGETING_SQL = `
  SELECT client_tag, countries, include_locations, exclude_locations, locations_locked, updated_at, sheet_synced_at,
         exclude_terms, include_terms, to_jsonb(t) -> 'target_categories' AS target_categories
    FROM client_targeting t
   ORDER BY client_tag COLLATE "C"`;

// Every lead_categories row (a tiny table) and whether it is a family (on_category_tab, 168), read in the same
// snapshot as the stored lists; through to_jsonb too, so before 168 no row is a family (every client not_parsed).
const CATEGORIES_SQL = `
  SELECT name, coalesce((to_jsonb(lc) ->> 'on_category_tab')::boolean, false) AS family
    FROM lead_categories lc
   ORDER BY name COLLATE "C"`;

// All the cities at once, each through fn_location_entry_condition's own
// lookup (fn_city_ids, migration 162: the state's alias for the key, else the
// reference cities with that key there); one reference city per key, the most
// populous, then the lowest id.
const GEO_SQL = `
  SELECT DISTINCT ON (q.country, q.state, q.key) q.country, q.state, q.key, g.geoname_id
    FROM unnest($1::text[], $2::text[], $3::text[]) AS q(country, state, key)
    JOIN geo_locations g ON g.geoname_id = ANY(fn_city_ids(q.country, q.state, q.key))
   ORDER BY q.country, q.state, q.key, g.population DESC NULLS LAST, g.geoname_id`;

/**
 * The feed: every client_targeting row (a client with no places too), its
 * places with their ref_id, its version, its terms with the terms rule and
 * their terms_version, and its categories with their categories_version. Four
 * SELECTs (the flip setting, client_targeting, lead_categories, the geo
 * lookup) in one READ ONLY transaction with its own statement timeout (SET
 * LOCAL only: a session SET over the transaction pooler leaks onto the next
 * client of the backend).
 */
export async function readPlacesFeed(pool: Pool, now: Date = new Date()): Promise<PlacesFeed> {
  const client = await pool.connect();
  const onError = (e: Error) => console.error("[places feed] connection lost:", e.message);
  client.on("error", onError);
  // Set when the rollback fails too: the connection is then thrown away, not handed back to the pool.
  let broken: Error | undefined;
  try {
    await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    await client.query("SET LOCAL statement_timeout = '15s'");
    const setting = await client.query<{ value: unknown }>(SETTING_SQL, [FEED_SETTING_KEY]);
    const stored = setting.rows[0]?.value ?? null;
    const { rule: terms_rule, known } = feedTermsRule(stored);
    if (!known) {
      console.error(
        `[places feed] enrich_settings.${FEED_SETTING_KEY} names no terms rule the feed knows (${TERMS_RULES.join(", ")}): ` +
          `${JSON.stringify(stored).slice(0, 120)}; sending "${terms_rule}"`
      );
    }
    const { rows } = await client.query<TargetingRow>(TARGETING_SQL);
    const { rows: categoryRows } = await client.query<CategoryRow>(CATEGORIES_SQL);
    const families = categoryFamilies(categoryRows);
    // Every name lead_categories holds now (lower case): a stored name of an unmarked row is left out without a count.
    const heldNames = new Set(categoryRows.flatMap((c) => (typeof c.name === "string" && c.name.trim() ? [c.name.trim().toLowerCase()] : [])));
    const read = rows.map((r) => {
      const include = feedEntries(r.include_locations);
      const exclude = feedEntries(r.exclude_locations);
      return {
        row: r,
        countries: feedCountries(r.countries),
        // The places an entry covers (169): an included NYC's boroughs the client doesn't exclude; an excluded NYC's
        // boroughs all (an exclusion wins over an inclusion, as in the send gate).
        include: feedWithParts(include, exclude),
        exclude: feedWithParts(exclude),
        exclude_terms: feedTerms(r.exclude_terms),
        include_terms: feedTerms(r.include_terms),
        cats: feedCategories(r.target_categories, families, heldNames),
      };
    });
    const note = categoriesNote(
      read.map((c) => c.cats),
      rows.map((r) => r.target_categories),
      categoryRows.length,
      families.size
    );
    if (note) console.error(note);

    const wanted = new Map<string, [string, string, string]>();
    for (const c of read) {
      for (const p of [...c.include, ...c.exclude]) {
        const l = lookupOf(p);
        if (l && !wanted.has(l.id)) wanted.set(l.id, l.ask);
      }
    }
    const asked = [...wanted.values()];
    const geo = await client.query<{ country: string; state: string; key: string; geoname_id: string | number }>(GEO_SQL, [
      asked.map((a) => a[0]),
      asked.map((a) => a[1]),
      asked.map((a) => a[2]),
    ]);
    await client.query("COMMIT");

    const refOf = new Map(geo.rows.map((g) => [JSON.stringify([g.country, g.state, g.key]), Number(g.geoname_id)]));
    const toFeed = (p: Place): FeedPlace => {
      const l = lookupOf(p);
      const ref = l ? refOf.get(l.id) : undefined;
      return { country: p.country, state: p.state, city: p.city, ref_id: ref ?? null, lat: null, lng: null };
    };
    const clients = read.map(({ row, countries, include, exclude, exclude_terms, include_terms, cats }): FeedClient => {
      const places = include.map(toFeed);
      const exclude_places = exclude.map(toFeed);
      return {
        tag: row.client_tag,
        updated_at: iso(row.updated_at),
        sheet_synced_at: iso(row.sheet_synced_at),
        locked: row.locations_locked === true,
        version: placesVersion({ countries, places, exclude_places }),
        countries,
        places,
        exclude_places,
        terms_version: termsVersion({ exclude_terms, include_terms, terms_rule }),
        terms_rule,
        exclude_terms,
        include_terms,
        // After every key the feed sent before 168, so each client's JSON up to include_terms is as it was.
        categories_version: categoriesVersion({ categories: cats.categories, categories_status: cats.status }),
        categories_status: cats.status,
        categories: cats.categories,
        categories_text: cats.text,
      };
    });
    return { generated_at: now.toISOString(), clients };
  } catch (err) {
    await client.query("ROLLBACK").catch((e: unknown) => {
      broken = e instanceof Error ? e : new Error(String(e));
    });
    throw err;
  } finally {
    client.off("error", onError);
    client.release(broken);
  }
}
