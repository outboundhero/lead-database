-- 163: "New York" and "Bronx" in New York state, and accented names, matched
-- the same way by every path that turns a city in a state into a GeoNames
-- place (2026-12-16). 163 is a placeholder number: renumber it at the push.
--
-- What it adds:
--
-- fn_city_key(name): a city name as geo_locations.city_key holds it: accents
--   folded (Unicode NFD, then everything but a-z dropped, after lower case),
--   so "Île-des-Chênes" is "iledeschenes". The same as the JavaScript keys
--   (cityKey in scripts/lib/aiark/geo.mjs, ck in scripts/lib/lead-places.mjs).
--
-- geo_city_aliases: spellings the reference does not hold, each a place in one
--   state only. Seeded with two: "newyork" in US NY is New York City
--   (5128581) and "bronx" in US NY is The Bronx (5110266). GeoNames' own "New
--   York" and "Bronx" are small places in other states (FL, IA, KY, MO, NM,
--   TX; ID, WY), which keep their names. An alias comes before the reference's
--   own key in its state; the check at the end makes sure no city there has
--   the alias's key, and that the place it names is the one the location job
--   gives its own key (the most populous). The same rows are CITY_ALIASES in
--   scripts/lib/city-aliases.mjs, for the JavaScript that matches places
--   without a read; scripts/test-client-location.mjs checks they are equal.
--
-- fn_city_ids(country, state, city): the geoname ids of a city in a state, the
--   one lookup the send gate and every SQL copy of it use (coverage, sharing,
--   the database backfill, the places feed, the place checks of the Rules
--   dialog, the sheet sync and the LinkedIn places, a lead's edit, the
--   Unresolved queue, the location scripts): the state's alias for the key,
--   else every reference city with that key there; NULL for none. The country
--   as given (trimmed), the state code trimmed and upper case, as the gate
--   read them.
--
-- fn_location_entry_condition: rebuilt from its live definition (equal to
--   066's, md5 6e535d130ba933deac1715fcb981a268 on 2026-12-16), its city
--   lookup now fn_city_ids. Before, it dropped every non-letter with no
--   accent folding ("Ile des Chênes" became "iledeschnes", which no city_key
--   holds, so the entry matched nobody), and an entry "New York", NY matched
--   nobody. Nothing else in it changes.
--
-- Applied alone, 163 changes the gate for an accented entry (one place of one
-- client on 2026-12-16) and for an entry spelled as an alias (none stored).
-- The code of the same deploy calls fn_city_ids: apply 163 first. No lead is
-- changed here. Needs 064 and 066, and the geo reference loaded
-- (scripts/load-geo-reference.mjs): the aliases name places in it.
--
-- Server-only, like every new object since 148: RLS on the table with no
-- policy, nothing for anon or authenticated, the functions for service_role.
-- Safe to run twice: a second run changes nothing. It ends with a check that
-- rolls everything back unless the end state holds.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.geo_locations') IS NULL OR to_regclass('public.geo_admin1') IS NULL
     OR to_regprocedure('public.fn_location_entry_condition(jsonb, boolean)') IS NULL THEN
    RAISE EXCEPTION '163 needs 064 and 066 (the geo reference and fn_location_entry_condition) applied first';
  END IF;
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION '163 folds accents with normalize(), which needs a UTF8 database, not %', current_setting('server_encoding');
  END IF;
  IF (SELECT count(*) FROM geo_locations WHERE geoname_id IN (5128581, 5110266)) <> 2 THEN
    RAISE EXCEPTION '163 needs the geo reference loaded (scripts/load-geo-reference.mjs): New York City and The Bronx are not in geo_locations';
  END IF;
END $$;

-- ── The key ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fn_city_key(p_name text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
AS $fn$
  SELECT regexp_replace(lower(normalize(p_name, NFD)), '[^a-z]', '', 'g')
$fn$;

-- ── The aliases ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS geo_city_aliases (
  country_code text NOT NULL REFERENCES supported_countries(code),
  state_code   text NOT NULL CHECK (state_code = upper(btrim(state_code)) AND state_code <> ''),
  alias_key    text NOT NULL CHECK (alias_key ~ '^[a-z]+$'),   -- a city key (fn_city_key)
  geoname_id   bigint NOT NULL REFERENCES geo_locations(geoname_id),
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (country_code, state_code, alias_key)
);

INSERT INTO geo_city_aliases (country_code, state_code, alias_key, geoname_id, note) VALUES
  ('US', 'NY', 'newyork', 5128581, '"New York", NY is New York City'),
  ('US', 'NY', 'bronx', 5110266, '"Bronx", NY is The Bronx')
ON CONFLICT (country_code, state_code, alias_key) DO UPDATE SET geoname_id = EXCLUDED.geoname_id, note = EXCLUDED.note
  WHERE geo_city_aliases.geoname_id IS DISTINCT FROM EXCLUDED.geoname_id OR geo_city_aliases.note IS DISTINCT FROM EXCLUDED.note;

-- ── The lookup ──────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fn_city_ids(p_country text, p_state text, p_city text)
 RETURNS bigint[]
 LANGUAGE sql
 STABLE PARALLEL SAFE
AS $fn$
  SELECT coalesce(
    (SELECT ARRAY[x.geoname_id] FROM public.geo_city_aliases x
      WHERE x.country_code = k.country AND x.state_code = k.state AND x.alias_key = k.key),
    (SELECT array_agg(g.geoname_id ORDER BY g.geoname_id)
       FROM public.geo_admin1 a
       JOIN public.geo_locations g ON g.country_code = a.country_code AND g.admin1_code = a.admin1_code
      WHERE a.country_code = k.country AND a.state_code = k.state AND g.city_key = k.key))
    FROM (SELECT btrim(p_country) AS country, upper(btrim(p_state)) AS state, public.fn_city_key(p_city) AS key) k
$fn$;

-- ── The send gate's entry, its city lookup through fn_city_ids ──────────────

CREATE OR REPLACE FUNCTION public.fn_location_entry_condition(p_entry jsonb, p_negate boolean)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
  v_country text := NULLIF(TRIM(COALESCE(p_entry->>'country', '')), '');
  v_state   text := NULLIF(TRIM(COALESCE(p_entry->>'state', '')), '');
  v_city    text := NULLIF(TRIM(COALESCE(p_entry->>'city', '')), '');
  v_ids bigint[];
  cond text;
BEGIN
  IF v_country IS NULL THEN RETURN NULL; END IF;

  IF v_city IS NOT NULL AND v_state IS NOT NULL THEN
    -- city-level: resolve the entry to geoname ids (exact normalized entity:
    -- accents folded, then the state's aliases; 163)
    v_ids := fn_city_ids(v_country, UPPER(v_state), v_city);
    IF v_ids IS NULL THEN
      -- unknown place: include-entry matches nothing, exclude-entry excludes nothing
      RETURN CASE WHEN p_negate THEN 'true' ELSE 'false' END;
    END IF;
    cond := format('l.location_id = ANY(%L::bigint[])', v_ids);
  ELSIF v_state IS NOT NULL THEN
    cond := format('(l.country_code = %L AND l.state_code = %L)', v_country, UPPER(v_state));
  ELSE
    cond := format('l.country_code = %L', v_country);
  END IF;

  IF p_negate THEN
    RETURN '(NOT COALESCE(' || cond || ', false))';
  END IF;
  RETURN cond;
END;
$function$;

-- ── Access: server-only ─────────────────────────────────────────────────────

ALTER TABLE geo_city_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON geo_city_aliases FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_city_key(text), public.fn_city_ids(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_city_key(text), public.fn_city_ids(text, text, text) TO service_role;

COMMENT ON TABLE geo_city_aliases IS
  'City spellings the geo reference does not hold, each a place in one state ("newyork" in US NY is New York City), read through fn_city_ids; the same rows as CITY_ALIASES in scripts/lib/city-aliases.mjs (163).';
COMMENT ON FUNCTION public.fn_city_key(text) IS
  'A city name as geo_locations.city_key holds it: accents folded (NFD), lower case, a-z only (163).';
COMMENT ON FUNCTION public.fn_city_ids(text, text, text) IS
  'The geoname ids of a city in a state: the state''s alias for its key, else every reference city with that key there; NULL for none (163).';

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
BEGIN
  IF fn_city_key('Île-des-Chênes') IS DISTINCT FROM 'iledeschenes' OR fn_city_key(' St. Paul ') IS DISTINCT FROM 'stpaul'
     OR fn_city_key('MONTRÉAL') IS DISTINCT FROM 'montreal' THEN
    RAISE EXCEPTION '163: fn_city_key does not fold as city_key: %', fn_city_key('Île-des-Chênes');
  END IF;
  -- Every alias names a place in its own state that the location job gives its
  -- own key there (the most populous of that key), and no city there has the
  -- alias's key: the alias only adds a spelling.
  SELECT string_agg(x.country_code || '|' || x.state_code || '|' || x.alias_key, ', ') INTO bad
    FROM geo_city_aliases x
    LEFT JOIN geo_locations g ON g.geoname_id = x.geoname_id
    LEFT JOIN geo_admin1 a ON a.country_code = g.country_code AND a.admin1_code = g.admin1_code
   WHERE a.state_code IS DISTINCT FROM x.state_code OR g.country_code IS DISTINCT FROM x.country_code
      OR EXISTS (SELECT 1 FROM geo_locations o JOIN geo_admin1 oa ON oa.country_code = o.country_code AND oa.admin1_code = o.admin1_code
                  WHERE o.country_code = x.country_code AND oa.state_code = x.state_code AND o.city_key = x.alias_key)
      OR EXISTS (SELECT 1 FROM geo_locations o
                  WHERE o.country_code = g.country_code AND o.admin1_code = g.admin1_code AND o.city_key = g.city_key
                    AND (o.population > g.population OR (o.population = g.population AND o.geoname_id < g.geoname_id)));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '163: aliases that do not name the place their state gives that name: %', bad;
  END IF;
  IF fn_city_ids('US', 'ny', ' New York ') IS DISTINCT FROM ARRAY[5128581::bigint]
     OR fn_city_ids('US', 'NY', 'BRONX') IS DISTINCT FROM ARRAY[5110266::bigint]
     OR fn_city_ids('US', 'NY', 'New York City') IS DISTINCT FROM ARRAY[5128581::bigint]
     OR fn_city_ids('US', 'NY', 'No Such Place Xq') IS NOT NULL THEN
    RAISE EXCEPTION '163: fn_city_ids does not read the aliases: %', fn_city_ids('US', 'NY', 'New York');
  END IF;
  IF fn_location_entry_condition('{"country": "US", "state": "NY", "city": "New York"}'::jsonb, false)
       IS DISTINCT FROM 'l.location_id = ANY(''{5128581}''::bigint[])'
     OR fn_location_entry_condition('{"country": "US", "state": "NY", "city": "No Such Place Xq"}'::jsonb, true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION '163: fn_location_entry_condition does not use fn_city_ids';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.geo_city_aliases'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.geo_city_aliases'::regclass)
     OR has_table_privilege('anon', 'public.geo_city_aliases', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.geo_city_aliases', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_function_privilege('anon', 'public.fn_city_ids(text, text, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_city_ids(text, text, text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.fn_city_key(text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_city_key(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '163: geo_city_aliases, fn_city_ids or fn_city_key is open to anon or authenticated';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-only checks after applying (paste and run on their own), each with its expected answer:
--   SELECT country_code, state_code, alias_key, geoname_id FROM geo_city_aliases ORDER BY 1, 2, 3;
--     -- US NY bronx 5110266 | US NY newyork 5128581
--   SELECT fn_city_ids('US', 'NY', 'New York'), fn_city_ids('US', 'NY', 'Bronx'),
--          fn_city_ids('US', 'TX', 'New York') IS NOT NULL, fn_city_key('Île-des-Chênes');
--     -- {5128581} | {5110266} | true (Texas' own New York) | iledeschenes
--   SELECT md5(pg_get_functiondef('public.fn_location_entry_condition(jsonb,boolean)'::regprocedure));
--     -- no longer 6e535d130ba933deac1715fcb981a268 (066's)
--
-- Back-out (writes; only once no deployed code calls fn_city_ids): put back
-- 066's fn_location_entry_condition (supabase/migrations/066_location_targeting.sql,
-- the first CREATE OR REPLACE FUNCTION), then:
--   DROP FUNCTION IF EXISTS public.fn_city_ids(text, text, text);
--   DROP FUNCTION IF EXISTS public.fn_city_key(text);
--   DROP TABLE IF EXISTS geo_city_aliases;
