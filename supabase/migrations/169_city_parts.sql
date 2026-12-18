-- 169 (a placeholder number: take the next free one on main when it lands):
-- what a client's city entry covers. An entry for New York City also takes
-- its five boroughs (the owner's answer, 2026-12-19: "include Brooklyn,
-- Queens, the Bronx and Staten Island for clients listing New York City,
-- unless the client's onboarding form explicitly excludes one"), Manhattan
-- among them: a "New York", NY lead with no ZIP is Manhattan's now (the
-- second answer, in the code: zipPlace in scripts/lib/city-aliases.mjs), and
-- an NYC client must keep those leads.
--
-- What it adds:
--
-- geo_city_parts: the places a place covers, one level deep, each in its
--   place's own state. Seeded with New York City (5128581) -> Manhattan
--   (5125771), Brooklyn (5110302), Queens (5133273), The Bronx (5110266) and
--   Staten Island (5139568). Not rows in geo_city_aliases: an alias maps one
--   spelling to one place (its key is country, state and alias), and 162's
--   check refuses an alias whose key a real city of that state has, as
--   "newyorkcity" is; a part maps one place to several. Neighbourhood places
--   inside the boroughs (Long Island City, Jamaica, Astoria ...) are not parts.
--   The same rows are CITY_PARTS in scripts/lib/city-aliases.mjs, for the
--   JavaScript that matches places without a read (judgePlace, AI Ark's keys,
--   the AI Ark and Clay names, the City chip, the places feed);
--   scripts/test-client-location.mjs checks they are equal.
--
-- fn_entry_city_ids(country, state, city): what a client's city entry
--   matches: fn_city_ids (162) plus the parts of each id it gives, once each,
--   in id order; NULL when fn_city_ids is NULL. New York City (written "New
--   York City" or "New York", 162's alias) gives the six ids; a borough, or
--   any other city, gives what fn_city_ids gives (Brooklyn still its three
--   reference places). fn_city_ids itself is unchanged: "the place a name
--   names", which every lookup of a single place keeps using (lead placement,
--   the edit route, the inference, the resolver, the Unresolved queue, the
--   Rules dialog's check, the sheet sync, LinkedIn's place check, the places
--   feed's ref_id).
--
-- fn_location_entry_condition: rebuilt from its live definition (162's, md5
--   369112f47e5c59f8b90a4daafaf4b24c, read on production 2026-12-19; checked
--   first), its city lookup now fn_entry_city_ids, for include and exclude
--   entries alike. Nothing else in it changes. Every reader of the send gate
--   follows: fn_client_eligibility_conditions (163: availability, auto-push,
--   the push gather, the refill, fn_share_fits) and the Leads page's pairs
--   (fn_lead_filter_conditions: the list, count, exports, send preview, push
--   stats and forecast, push batches). An excluded borough is an exclude entry,
--   a hard AND over the inclusions as before, so only its leads drop; an
--   excluded New York City leaves out its boroughs too.
--
-- Applied alone, 169 changes the gate for an entry naming New York City (one
-- client on 2026-12-18 lists it, and every borough but Staten Island besides:
-- it gains Staten Island's leads) and for an excluded New York City (none
-- stored). The code of the same deploy calls fn_entry_city_ids (coverage,
-- sharing, the database backfill): apply 169 first. No lead is written here.
-- Needs 162 (fn_city_ids, geo_city_aliases) and the geo reference loaded.
--
-- Server-only, like every new object since 148: RLS on the table with no
-- policy, nothing for anon or authenticated, the function for service_role.
-- Safe to run twice: a second run changes nothing. It ends with a check that
-- rolls everything back unless the end state holds.
--
-- Before applying (read-only; paste and run each on its own), with the expected answers:
--   SELECT md5(pg_get_functiondef('public.fn_location_entry_condition(jsonb,boolean)'::regprocedure));
--     -- 369112f47e5c59f8b90a4daafaf4b24c (162's). Anything else: someone changed the gate since; stop and compare.
--   SELECT t.client_tag, x.side, x.e->>'city' AS city
--     FROM client_targeting t
--     CROSS JOIN LATERAL (SELECT 'include' AS side, e FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.include_locations) = 'array' THEN t.include_locations ELSE '[]' END) e
--                         UNION ALL
--                         SELECT 'exclude', e FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.exclude_locations) = 'array' THEN t.exclude_locations ELSE '[]' END) e) x
--    WHERE jsonb_typeof(x.e) = 'object' AND upper(btrim(x.e->>'state')) = 'NY' AND btrim(x.e->>'country') = 'US'
--      AND fn_city_key(x.e->>'city') IN ('newyorkcity', 'newyork') ORDER BY 1, 2;
--     -- the entries 169 widens: one client includes New York City on 2026-12-18 (it gains Staten Island's leads),
--     -- none excludes it. Exclusions of a single borough are unchanged by 169.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_gate text;
BEGIN
  IF to_regprocedure('public.fn_city_ids(text,text,text)') IS NULL OR to_regclass('public.geo_city_aliases') IS NULL
     OR to_regprocedure('public.fn_location_entry_condition(jsonb, boolean)') IS NULL THEN
    RAISE EXCEPTION '169 needs 162 (fn_city_ids, geo_city_aliases) and 066 (fn_location_entry_condition) applied first';
  END IF;
  IF (SELECT count(*) FROM geo_locations WHERE geoname_id IN (5128581, 5125771, 5110302, 5133273, 5110266, 5139568)) <> 6 THEN
    RAISE EXCEPTION '169 needs the geo reference loaded (scripts/load-geo-reference.mjs): New York City or a borough is not in geo_locations';
  END IF;
  -- 162's gate (the one this rebuilds), or 169's own (a second run).
  v_gate := md5(pg_get_functiondef('public.fn_location_entry_condition(jsonb,boolean)'::regprocedure));
  IF v_gate NOT IN ('369112f47e5c59f8b90a4daafaf4b24c', 'a66143ebd2b30cbeb812be76634e52fe') THEN
    RAISE EXCEPTION '169 rebuilds fn_location_entry_condition from 162''s definition (md5 369112f47e5c59f8b90a4daafaf4b24c), but the live one is %: it changed since; compare before going on', v_gate;
  END IF;
END $$;

-- ── The parts ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS geo_city_parts (
  country_code text NOT NULL REFERENCES supported_countries(code),
  state_code   text NOT NULL CHECK (state_code = upper(btrim(state_code)) AND state_code <> ''),
  place_id     bigint NOT NULL REFERENCES geo_locations(geoname_id),   -- the place an entry names
  part_id      bigint NOT NULL REFERENCES geo_locations(geoname_id),   -- a place it covers
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (place_id, part_id),
  CHECK (part_id <> place_id)
);

INSERT INTO geo_city_parts (country_code, state_code, place_id, part_id, note) VALUES
  ('US', 'NY', 5128581, 5125771, 'Manhattan, a borough of New York City'),
  ('US', 'NY', 5128581, 5110302, 'Brooklyn, a borough of New York City'),
  ('US', 'NY', 5128581, 5133273, 'Queens, a borough of New York City'),
  ('US', 'NY', 5128581, 5110266, 'The Bronx, a borough of New York City'),
  ('US', 'NY', 5128581, 5139568, 'Staten Island, a borough of New York City')
ON CONFLICT (place_id, part_id) DO UPDATE SET country_code = EXCLUDED.country_code, state_code = EXCLUDED.state_code, note = EXCLUDED.note
  WHERE (geo_city_parts.country_code, geo_city_parts.state_code, geo_city_parts.note)
        IS DISTINCT FROM (EXCLUDED.country_code, EXCLUDED.state_code, EXCLUDED.note);

-- ── An entry's places ───────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fn_entry_city_ids(p_country text, p_state text, p_city text)
 RETURNS bigint[]
 LANGUAGE sql
 STABLE PARALLEL SAFE
AS $fn$
  SELECT CASE WHEN i.ids IS NULL THEN NULL ELSE
    (SELECT array_agg(DISTINCT x.id ORDER BY x.id)
       FROM (SELECT unnest(i.ids) AS id
             UNION ALL
             SELECT p.part_id FROM public.geo_city_parts p WHERE p.place_id = ANY(i.ids)) x) END
    FROM (SELECT public.fn_city_ids(p_country, p_state, p_city) AS ids) i
$fn$;

-- ── The send gate's entry, its city lookup through fn_entry_city_ids ────────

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
    -- accents folded, then the state's aliases; 162), with the places it
    -- covers (New York City's boroughs; 169)
    v_ids := fn_entry_city_ids(v_country, UPPER(v_state), v_city);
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

ALTER TABLE geo_city_parts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON geo_city_parts FROM anon, authenticated;
GRANT SELECT ON geo_city_parts TO service_role;
REVOKE ALL ON FUNCTION public.fn_entry_city_ids(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_entry_city_ids(text, text, text) TO service_role;

COMMENT ON TABLE geo_city_parts IS
  'The places a place covers, one level deep, each in its place''s state (New York City''s five boroughs), read through fn_entry_city_ids; the same rows as CITY_PARTS in scripts/lib/city-aliases.mjs (169).';
COMMENT ON FUNCTION public.fn_entry_city_ids(text, text, text) IS
  'What a client''s city entry matches: fn_city_ids plus the parts (geo_city_parts) of each id, once each, in id order; NULL when fn_city_ids is NULL (169).';

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
  v_nyc constant bigint[] := ARRAY[5110266, 5110302, 5125771, 5128581, 5133273, 5139568]::bigint[];
  v_nyc_text constant text := '{5110266,5110302,5125771,5128581,5133273,5139568}';
BEGIN
  -- Each part and its place are in the row's own country and state.
  SELECT string_agg(p.place_id || '>' || p.part_id, ', ') INTO bad
    FROM geo_city_parts p
    LEFT JOIN geo_locations g ON g.geoname_id = p.part_id
    LEFT JOIN geo_admin1 a ON a.country_code = g.country_code AND a.admin1_code = g.admin1_code
    LEFT JOIN geo_locations o ON o.geoname_id = p.place_id
    LEFT JOIN geo_admin1 oa ON oa.country_code = o.country_code AND oa.admin1_code = o.admin1_code
   WHERE g.country_code IS DISTINCT FROM p.country_code OR a.state_code IS DISTINCT FROM p.state_code
      OR o.country_code IS DISTINCT FROM p.country_code OR oa.state_code IS DISTINCT FROM p.state_code;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '169: parts or places outside the row''s country and state: %', bad;
  END IF;
  -- One level deep: no part has parts of its own.
  SELECT string_agg(DISTINCT p.part_id::text, ', ') INTO bad
    FROM geo_city_parts p WHERE EXISTS (SELECT 1 FROM geo_city_parts q WHERE q.place_id = p.part_id);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '169: parts with parts of their own (one level only): %', bad;
  END IF;
  -- Each place is what fn_city_ids gives its own name (an entry naming it finds it alone), and each part is the
  -- place the location job gives a lead written with the part's name: among fn_city_ids' answer for that name, and the
  -- most populous of its key in its state.
  SELECT string_agg(x.id::text, ', ') INTO bad
    FROM (SELECT DISTINCT p.place_id AS id, p.country_code, p.state_code, true AS is_place FROM geo_city_parts p
          UNION ALL
          SELECT p.part_id, p.country_code, p.state_code, false FROM geo_city_parts p) x
    JOIN geo_locations g ON g.geoname_id = x.id
   WHERE (x.is_place AND fn_city_ids(x.country_code, x.state_code, g.city) IS DISTINCT FROM ARRAY[x.id])
      OR NOT (x.id = ANY(coalesce(fn_city_ids(x.country_code, x.state_code, g.city), '{}'::bigint[])))
      OR EXISTS (SELECT 1 FROM geo_locations o
                  WHERE o.country_code = g.country_code AND o.admin1_code = g.admin1_code AND o.city_key = g.city_key
                    AND (o.population > g.population OR (o.population = g.population AND o.geoname_id < g.geoname_id)));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '169: places or parts their own name does not find (fn_city_ids, the most populous of the key): %', bad;
  END IF;
  -- New York City, written either way, is the six; a borough, Texas' New York and an unknown name are as fn_city_ids reads them.
  IF fn_entry_city_ids('US', 'NY', 'New York City') IS DISTINCT FROM v_nyc
     OR fn_entry_city_ids('US', 'ny', ' New York ') IS DISTINCT FROM v_nyc THEN
    RAISE EXCEPTION '169: fn_entry_city_ids does not give New York City and its five boroughs: %', fn_entry_city_ids('US', 'NY', 'New York City');
  END IF;
  IF fn_entry_city_ids('US', 'NY', 'Brooklyn') IS DISTINCT FROM ARRAY[5110300, 5110301, 5110302]::bigint[]
     OR fn_entry_city_ids('US', 'NY', 'Manhattan') IS DISTINCT FROM ARRAY[5125771]::bigint[]
     OR fn_entry_city_ids('US', 'NY', 'Bronx') IS DISTINCT FROM ARRAY[5110266]::bigint[]
     OR fn_city_ids('US', 'TX', 'New York') IS NULL
     OR fn_entry_city_ids('US', 'TX', 'New York') IS DISTINCT FROM fn_city_ids('US', 'TX', 'New York')
     OR fn_entry_city_ids('US', 'NY', 'No Such Place Xq') IS NOT NULL THEN
    RAISE EXCEPTION '169: fn_entry_city_ids changes a place with no parts: Brooklyn %, Texas'' New York %',
      fn_entry_city_ids('US', 'NY', 'Brooklyn'), fn_entry_city_ids('US', 'TX', 'New York');
  END IF;
  -- The send gate: an NYC entry takes the six, an excluded one leaves them out, an excluded borough only itself.
  IF fn_location_entry_condition('{"country": "US", "state": "NY", "city": "New York City"}'::jsonb, false)
       IS DISTINCT FROM format('l.location_id = ANY(%L::bigint[])', v_nyc_text)
     OR fn_location_entry_condition('{"country": "US", "state": "NY", "city": "New York"}'::jsonb, true)
       IS DISTINCT FROM format('(NOT COALESCE(l.location_id = ANY(%L::bigint[]), false))', v_nyc_text)
     OR fn_location_entry_condition('{"country": "US", "state": "NY", "city": "Staten Island"}'::jsonb, true)
       IS DISTINCT FROM '(NOT COALESCE(l.location_id = ANY(''{5139568}''::bigint[]), false))'
     OR fn_location_entry_condition('{"country": "US", "state": "NY", "city": "No Such Place Xq"}'::jsonb, false) IS DISTINCT FROM 'false'
     OR fn_location_entry_condition('{"country": "US", "state": "NY", "city": "No Such Place Xq"}'::jsonb, true) IS DISTINCT FROM 'true'
     OR fn_location_entry_condition('{"country": "US", "state": "NY"}'::jsonb, false) IS DISTINCT FROM '(l.country_code = ''US'' AND l.state_code = ''NY'')' THEN
    RAISE EXCEPTION '169: fn_location_entry_condition does not use fn_entry_city_ids: %',
      fn_location_entry_condition('{"country": "US", "state": "NY", "city": "New York City"}'::jsonb, false);
  END IF;
  -- Server-only.
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.geo_city_parts'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.geo_city_parts'::regclass)
     OR has_table_privilege('anon', 'public.geo_city_parts', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.geo_city_parts', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_function_privilege('anon', 'public.fn_entry_city_ids(text, text, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_entry_city_ids(text, text, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.fn_entry_city_ids(text, text, text)', 'EXECUTE')
     OR NOT has_table_privilege('service_role', 'public.geo_city_parts', 'SELECT') THEN
    RAISE EXCEPTION '169: geo_city_parts or fn_entry_city_ids is open to anon or authenticated, or closed to service_role';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-only checks after applying (paste and run on their own), each with its expected answer:
--   SELECT country_code, state_code, place_id, part_id FROM geo_city_parts ORDER BY place_id, part_id;
--     -- US NY 5128581 5110266 | 5110302 | 5125771 | 5133273 | 5139568
--   SELECT fn_entry_city_ids('US', 'NY', 'New York City'), fn_entry_city_ids('US', 'NY', 'New York'),
--          fn_entry_city_ids('US', 'NY', 'Brooklyn'), fn_city_ids('US', 'NY', 'New York City');
--     -- {5110266,5110302,5125771,5128581,5133273,5139568} (twice) | {5110300,5110301,5110302} | {5128581}
--   SELECT md5(pg_get_functiondef('public.fn_location_entry_condition(jsonb,boolean)'::regprocedure));
--     -- a66143ebd2b30cbeb812be76634e52fe (169's)
--
-- Back-out (writes; only once no deployed code calls fn_entry_city_ids). The order:
-- first undo the parts of scripts/backfill-nyc-manhattan.mjs that were applied
-- (registry, cache, leads: --undo with each part's undo file) while 169 is still
-- applied, so an NYC client keeps the moved leads meanwhile (the undo needs 162
-- only, so it still runs if 169 went first); then this: put back
-- 162's fn_location_entry_condition (supabase/migrations/162_city_aliases_accents.sql,
-- its CREATE OR REPLACE FUNCTION public.fn_location_entry_condition; md5
-- 369112f47e5c59f8b90a4daafaf4b24c again), then:
--   DROP FUNCTION IF EXISTS public.fn_entry_city_ids(text, text, text);
--   DROP TABLE IF EXISTS geo_city_parts;
