-- 170: fn_refresh_filter_cache reads leads ONCE instead of eleven times.
--
-- WHY. The client-sync cron's last step (scripts/refresh-filter-cache.mjs)
-- went red on 2026-12-18 21:05 UTC: the refresh hit its 600 s SET LOCAL.
-- Each of the function's eleven INSERTs (general/specific industry, title,
-- country, state, source, category, additional category, seniority, esp,
-- city) ran its own full scan of leads, some of them twice (title, state,
-- city): about 2.77M blocks (~22 GB) per call. pg_stat_statements: mean
-- 143 s, max 580 s, rising from ~140 s (12-12..12-14) to 493-581 s
-- (12-15..12-17) as the disk reached its provisioned IOPS. A failed call
-- spent its ten minutes reading and rolled back, and the age gate retried it
-- at every 6-hourly firing.
--
-- WHAT. One scan of leads builds every (column, trimmed value, lead count)
-- into a temp table, as fn_refresh_suffix_options (112) does (a CREATE TEMP
-- TABLE AS may get a parallel plan, which an INSERT ... SELECT never can).
-- The eleven cache rows are then built from that small table. One sequential
-- read of the leads heap (7.4 GB, 948k pages on 2026-12-21; EXPLAIN on
-- production: a single Seq Scan on leads) instead of ~22 GB per call: about a
-- third of the reads, with the CPU of eleven filters done in that one pass.
-- The output is the same as before, row for row: each column's filter (the industry gates of
-- 049, the state/city/title quality gates of 102, the bracketed-title rule of
-- 113, the Microsoft / Outlook merge) is applied to the raw value exactly as
-- before, inside the scan; the count thresholds (title >= 3, city >= 5) and
-- the geo_admin1 match for state are applied to the counted values after it.
-- scripts/test-filter-cache.mjs compares the two bodies on made-up leads.
--
-- Built from pg_get_functiondef() of the LIVE body (identical to 113's,
-- checked 2026-12-21). No table, column, grant or caller changes:
-- scripts/refresh-filter-cache.mjs calls it in its own transaction with its
-- own SET LOCAL statement_timeout and cardinality gate, as before.
--
-- Back-out: re-run the CREATE OR REPLACE FUNCTION of
-- supabase/migrations/113_filter_cache_bracket_titles.sql (the previous body).

CREATE OR REPLACE FUNCTION public.fn_refresh_filter_cache()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET statement_timeout TO '300s'
AS $function$
BEGIN
  -- The one scan. A value is NULL when its column's filter rejects the lead,
  -- and dropped; every kept value is TRIM()med exactly as the old body did.
  DROP TABLE IF EXISTS pg_temp._filter_cache_vals;
  CREATE TEMP TABLE _filter_cache_vals ON COMMIT DROP AS
  SELECT v.col, v.val, count(*) AS cnt
    FROM leads l,
         LATERAL (
           SELECT 'general_industry'::text AS col,
                  CASE WHEN l.general_industry IS NOT NULL
                        AND TRIM(l.general_industry) <> ''
                        AND l.general_industry NOT ILIKE '%page not found%'
                        AND l.general_industry !~ '^\s*\([0-9]{3}\)'
                        AND l.general_industry !~ '^\s*\+?[0-9][\s\-\(\)0-9]{6,}'
                        AND LENGTH(TRIM(l.general_industry)) > 2
                       THEN TRIM(l.general_industry) END AS val
           UNION ALL
           SELECT 'specific_industry',
                  CASE WHEN l.specific_industry IS NOT NULL
                        AND TRIM(l.specific_industry) <> ''
                        AND l.specific_industry NOT ILIKE '%page not found%'
                        AND l.specific_industry !~ '^\s*\([0-9]{3}\)'
                        AND LENGTH(TRIM(l.specific_industry)) > 2
                       THEN TRIM(l.specific_industry) END
           UNION ALL
           -- Title, plain text (a bracketed title that is not a JSON array included)
           SELECT 'title',
                  CASE WHEN l.title IS NOT NULL AND TRIM(l.title) <> ''
                        AND (l.title !~ '^\s*\[' OR l.title IS NOT JSON ARRAY)
                       THEN TRIM(l.title) END
           UNION ALL
           -- Title, each element of a title that IS a JSON array
           SELECT 'title', TRIM(e.elem)
             FROM jsonb_array_elements_text(
                    CASE WHEN l.title ~ '^\s*\[' AND l.title IS JSON ARRAY THEN l.title::jsonb ELSE '[]'::jsonb END
                  ) AS e(elem)
            WHERE l.title IS NOT NULL AND l.title ~ '^\s*\[' AND l.title IS JSON ARRAY
           UNION ALL
           SELECT 'country',
                  CASE WHEN l.country IS NOT NULL AND TRIM(l.country) <> '' THEN TRIM(l.country) END
           UNION ALL
           -- State: every non-empty value with its count; the geo_admin1 match
           -- and the length gate come after the scan.
           SELECT 'state',
                  CASE WHEN l.state IS NOT NULL AND TRIM(l.state) <> '' THEN TRIM(l.state) END
           UNION ALL
           SELECT 'source',
                  CASE WHEN l.source IS NOT NULL AND TRIM(l.source) <> '' THEN TRIM(l.source) END
           UNION ALL
           SELECT 'category',
                  CASE WHEN l.category IS NOT NULL AND TRIM(l.category) <> '' THEN TRIM(l.category) END
           UNION ALL
           SELECT 'additional_category',
                  CASE WHEN l.additional_category IS NOT NULL AND TRIM(l.additional_category) <> ''
                       THEN TRIM(l.additional_category) END
           UNION ALL
           SELECT 'seniority',
                  CASE WHEN l.seniority IS NOT NULL AND TRIM(l.seniority) <> '' THEN TRIM(l.seniority) END
           UNION ALL
           -- ESP (Microsoft + Outlook merged into "Microsoft / Outlook")
           SELECT 'esp',
                  CASE WHEN l.esp IS NULL OR TRIM(l.esp) = '' THEN NULL
                       WHEN TRIM(l.esp) IN ('Microsoft', 'Outlook') THEN 'Microsoft / Outlook'
                       ELSE TRIM(l.esp) END
           UNION ALL
           -- City: every non-empty value with its count; the gates come after the scan.
           SELECT 'city',
                  CASE WHEN l.city IS NOT NULL AND TRIM(l.city) <> '' THEN TRIM(l.city) END
         ) AS v
   WHERE v.val IS NOT NULL
   GROUP BY v.col, v.val;

  -- The plain lists: every distinct kept value, sorted.
  INSERT INTO filter_options_cache (col_name, options, updated_at)
  SELECT c.col, ARRAY(SELECT f.val FROM _filter_cache_vals f WHERE f.col = c.col ORDER BY 1), now()
    FROM unnest(ARRAY['general_industry', 'specific_industry', 'country', 'source', 'category',
                      'additional_category', 'seniority', 'esp']) AS c(col)
  ON CONFLICT (col_name)
  DO UPDATE SET options = EXCLUDED.options, updated_at = EXCLUDED.updated_at;

  -- Job Title: at most 120 characters and on at least 3 leads (a JSON array's
  -- elements count once per element, as the old UNION ALL counted them).
  INSERT INTO filter_options_cache (col_name, options, updated_at)
  SELECT 'title', ARRAY(
    SELECT f.val FROM _filter_cache_vals f
     WHERE f.col = 'title' AND f.val <> '' AND LENGTH(f.val) <= 120 AND f.cnt >= 3
     ORDER BY 1
  ), now()
  ON CONFLICT (col_name)
  DO UPDATE SET options = EXCLUDED.options, updated_at = EXCLUDED.updated_at;

  -- State (with per-option lead counts): geo_admin1 names and codes only.
  INSERT INTO filter_options_cache (col_name, options, option_counts, updated_at)
  SELECT 'state',
    ARRAY(
      SELECT f.val FROM _filter_cache_vals f
       WHERE f.col = 'state' AND LENGTH(f.val) >= 2
         AND f.val IN (SELECT name FROM geo_admin1 UNION SELECT state_code FROM geo_admin1)
       ORDER BY 1
    ),
    (SELECT jsonb_object_agg(f.val, f.cnt) FROM _filter_cache_vals f
      WHERE f.col = 'state'
        AND f.val IN (SELECT name FROM geo_admin1 UNION SELECT state_code FROM geo_admin1)),
    now()
  ON CONFLICT (col_name)
  DO UPDATE SET options = EXCLUDED.options, option_counts = EXCLUDED.option_counts, updated_at = EXCLUDED.updated_at;

  -- City (with per-option lead counts): on at least 5 leads, no digits, 2-60 characters.
  INSERT INTO filter_options_cache (col_name, options, option_counts, updated_at)
  SELECT 'city',
    ARRAY(
      SELECT f.val FROM _filter_cache_vals f
       WHERE f.col = 'city' AND f.cnt >= 5 AND f.val !~ '[0-9]' AND LENGTH(f.val) BETWEEN 2 AND 60
       ORDER BY 1
    ),
    (SELECT jsonb_object_agg(f.val, f.cnt) FROM _filter_cache_vals f
      WHERE f.col = 'city' AND f.cnt >= 5 AND f.val !~ '[0-9]' AND LENGTH(f.val) BETWEEN 2 AND 60),
    now()
  ON CONFLICT (col_name)
  DO UPDATE SET options = EXCLUDED.options, option_counts = EXCLUDED.option_counts, updated_at = EXCLUDED.updated_at;

  DROP TABLE pg_temp._filter_cache_vals;
END;
$function$;

NOTIFY pgrst, 'reload schema';
