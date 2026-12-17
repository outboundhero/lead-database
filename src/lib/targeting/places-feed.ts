import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { cityKey } from "../../../scripts/lib/aiark/geo.mjs";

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
// Read only: the flip setting, one read of client_targeting and one lookup in
// the geo reference, in a READ ONLY transaction. Nothing here writes.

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
 * One client_targeting row. version changes whenever its countries or places
 * do, and only then; terms_version whenever its terms or the terms rule do,
 * and only then. So a terms edit moves terms_version alone, and a places edit
 * version alone.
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
};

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

// Every client_targeting row, in tag order (byte order, the same everywhere).
const TARGETING_SQL = `
  SELECT client_tag, countries, include_locations, exclude_locations, locations_locked, updated_at, sheet_synced_at,
         exclude_terms, include_terms
    FROM client_targeting
   ORDER BY client_tag COLLATE "C"`;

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
 * places with their ref_id, its version, and its terms with the terms rule and
 * their terms_version. Three SELECTs (the flip setting, client_targeting, the
 * geo lookup) in one READ ONLY transaction with its own statement timeout (SET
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
    const read = rows.map((r) => ({
      row: r,
      countries: feedCountries(r.countries),
      include: feedEntries(r.include_locations),
      exclude: feedEntries(r.exclude_locations),
      exclude_terms: feedTerms(r.exclude_terms),
      include_terms: feedTerms(r.include_terms),
    }));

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
    const clients = read.map(({ row, countries, include, exclude, exclude_terms, include_terms }): FeedClient => {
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
