import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { cityKey } from "../../../scripts/lib/aiark/geo.mjs";

// The places feed (GET /api/targeting/places): every client's places for the
// GMaps scraper app (gmaps-ui), so its search towns come from the lead
// database's one parse of the onboarding sheet (client_targeting, written by
// the sheet sync or a hand edit), not from a parse of its own. Read only: one
// read of client_targeting and one lookup in the geo reference, in a READ ONLY
// transaction. Nothing here writes.

/**
 * One place as the feed sends it: state null is the whole country, city null
 * the whole state.
 *
 * ref_id is OUR geo reference's id for the city (geo_locations.geoname_id,
 * migration 064, loaded from GeoNames). It is NOT a Google Ads geo id. The
 * city is matched in its country and state by the name key the location
 * resolver uses (cityKey in scripts/lib/aiark/geo.mjs: accents folded, only
 * a-z kept, so "St. Paul" and "Saint Paul" are different names); when several
 * reference cities there share the key, the most populous, then the lowest
 * id. null when the place is no city or nothing in the reference matches.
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

/** One client_targeting row. version changes whenever its countries or places do, and only then. */
export type FeedClient = {
  tag: string;
  updated_at: string | null;
  sheet_synced_at: string | null;
  /** client_targeting.locations_locked: the places were edited by hand and the sheet sync leaves them alone (139). */
  locked: boolean;
  /** The first 16 hex of the sha256 of JSON {countries, places, exclude_places}, exactly as sent. */
  version: string;
  countries: string[];
  places: FeedPlace[];
  exclude_places: FeedPlace[];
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

// Every client_targeting row, in tag order (byte order, the same everywhere).
const TARGETING_SQL = `
  SELECT client_tag, countries, include_locations, exclude_locations, locations_locked, updated_at, sheet_synced_at
    FROM client_targeting
   ORDER BY client_tag COLLATE "C"`;

// All the cities at once: the state code to GeoNames' admin1 (geo_admin1, as
// fn_location_entry_condition joins it), then the city by its name key on
// idx_geo_locations_lookup; one reference city per key, the most populous,
// then the lowest id.
const GEO_SQL = `
  SELECT DISTINCT ON (q.country, q.state, q.key) q.country, q.state, q.key, g.geoname_id
    FROM unnest($1::text[], $2::text[], $3::text[]) AS q(country, state, key)
    JOIN geo_admin1 a ON a.country_code = q.country AND a.state_code = q.state
    JOIN geo_locations g ON g.country_code = a.country_code AND g.admin1_code = a.admin1_code AND g.city_key = q.key
   ORDER BY q.country, q.state, q.key, g.population DESC NULLS LAST, g.geoname_id`;

/**
 * The feed: every client_targeting row (a client with no places too), its
 * places with their ref_id, and its version. Two SELECTs in one READ ONLY
 * transaction with its own statement timeout (SET LOCAL only: a session SET
 * over the transaction pooler leaks onto the next client of the backend).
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
    const { rows } = await client.query<TargetingRow>(TARGETING_SQL);
    const read = rows.map((r) => ({
      row: r,
      countries: feedCountries(r.countries),
      include: feedEntries(r.include_locations),
      exclude: feedEntries(r.exclude_locations),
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
    const clients = read.map(({ row, countries, include, exclude }): FeedClient => {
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
