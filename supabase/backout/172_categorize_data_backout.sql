-- 172 data back-out: undo the lead and company categories that the categorize
-- worker wrote (C22). Not a migration: run it by hand, with psql, only when the
-- worker's category writes must go.
--
-- KEYS. A row is reset when its categorized_at falls in a window of a run that
-- the worker recorded in company_sync_state.run_history, and is not before
-- first_run_at (the first run's start):
--   window = [started_at, ended_at], or [started_at, lease_end] for a run that
--   was killed before it wrote its end (none of its writes commits later: the
--   watchdog ends the process a minute before the lease ends).
--   leads:     category IS NOT NULL, category_source IS DISTINCT FROM 'manual', and
--              either category_confidence IN (0.8, 0.9)  (propagation: 0.8 for an
--              'ai' company, else 0.9)
--              or category_source = 'keyword' with no company name (step 5).
--              Reset: category, category_source, category_confidence,
--              categorized_at -> NULL; subcategory and additional_category ->
--              NULL only where they equal the value of the key's company
--              (propagation copies them only into a NULL; anything else was
--              the lead's own and stays).
--   companies: category IS NOT NULL, category_source IS DISTINCT FROM 'manual'
--              (the worker's inserts with a seed, its seeds, its keyword tier).
--              Reset: category, category_source, categorized_at -> NULL;
--              subcategory and additional_category -> NULL only for a company
--              the worker inserted (created_at in a run window). The rows
--              stay: a company without a category is what the worker inserts
--              anyway.
-- Nothing else writes these values in those windows: the Clay loads (Stage 1,
-- Stage 2, Companies) refuse to write while the worker's lease is held and from
-- 03:00 to 05:00 UTC; Stage 2 writes confidence 1; a person's edit is 'manual'.
--
-- CAVEATS
--   - category_confidence is real: keep the ::real casts. A real 0.9 is not
--     equal to the numeric 0.9 in an = comparison.
--   - subcategory / additional_category: the worker filled them only where they
--     were NULL, and the value before is not recorded. A lead whose own value
--     happened to equal its company's loses it; a company the worker seeded
--     (not inserted) keeps a value the seed filled. Run the leads section
--     before the companies section (this file does): it compares with the
--     companies' values.
--   - A worker copy of a 'manual' category (a company seeded from a manual
--     lead, and its propagation) keeps category_source 'manual' and stays.
--   - Park the worker first, so that no run writes while this runs. Run it
--     BEFORE dropping company_sync_state (172's DDL back-out): the run history
--     is there.
--   - A second run of this file finds nothing more to reset.
--
-- HOW. Each statement covers one range of heap blocks (a TID range scan, :step
-- blocks, 2,000 by default, about 16 MB of heap) and runs on its own, so every
-- statement is short and pooler-safe. Ranges are independent and can be re-run.
-- Pace them under the database session's limits (leads dead rows, WAL): a reset
-- leaves one dead row per lead, like any lead UPDATE.
--   counts only (read-only):
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v apply=0 -f supabase/backout/172_categorize_data_backout.sql
--   reset:
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v apply=1 -f supabase/backout/172_categorize_data_backout.sql
--   one range by hand: take a statement that the \gexec queries below generate.

\if :{?apply}
\else
  \set apply 0
\endif
\if :{?step}
\else
  \set step 2000
\endif

-- 0. The run windows the keys use.
SELECT s.first_run_at, e->>'started_at' AS started_at,
       COALESCE(e->>'ended_at', 'killed: ' || (e->>'lease_end')) AS ended_at, e->>'outside_window' AS outside_window
  FROM company_sync_state s, jsonb_array_elements(s.run_history) e
 WHERE s.id = 1;

\if :apply
-- 1. leads, one UPDATE per range of heap blocks.
SELECT format($q$
WITH s AS (SELECT first_run_at, run_history FROM company_sync_state WHERE id = 1),
     w AS (SELECT (e->>'started_at')::timestamptz AS t0,
                  COALESCE((e->>'ended_at')::timestamptz, (e->>'lease_end')::timestamptz) AS t1
             FROM s, jsonb_array_elements(s.run_history) e)
UPDATE leads l
   SET category = NULL, category_source = NULL, category_confidence = NULL, categorized_at = NULL, updated_at = now(),
       subcategory = CASE WHEN l.subcategory IS NOT DISTINCT FROM (SELECT co.subcategory FROM companies co WHERE co.company_key =
                       lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))))
                          THEN NULL ELSE l.subcategory END,
       additional_category = CASE WHEN l.additional_category IS NOT DISTINCT FROM (SELECT co.additional_category FROM companies co WHERE co.company_key =
                       lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))))
                          THEN NULL ELSE l.additional_category END
  FROM s
 WHERE l.ctid >= '(%1$s,0)'::tid AND l.ctid < '(%2$s,0)'::tid
   AND l.category IS NOT NULL
   AND l.category_source IS DISTINCT FROM 'manual'
   AND (l.category_confidence IN (0.8::real, 0.9::real)
        OR (l.category_source = 'keyword' AND (l.company IS NULL OR TRIM(l.company) = '')))
   AND l.categorized_at >= s.first_run_at
   AND EXISTS (SELECT 1 FROM w WHERE l.categorized_at >= w.t0 AND l.categorized_at <= w.t1)
$q$, b, b + :step)
  FROM generate_series(0, (pg_relation_size('public.leads') / 8192)::bigint, :step) b
\gexec

-- 2. companies, one UPDATE per range of heap blocks.
SELECT format($q$
WITH s AS (SELECT first_run_at, run_history FROM company_sync_state WHERE id = 1),
     w AS (SELECT (e->>'started_at')::timestamptz AS t0,
                  COALESCE((e->>'ended_at')::timestamptz, (e->>'lease_end')::timestamptz) AS t1
             FROM s, jsonb_array_elements(s.run_history) e)
UPDATE companies c
   SET category = NULL, category_source = NULL, categorized_at = NULL,
       subcategory = CASE WHEN c.created_at >= s.first_run_at AND EXISTS (SELECT 1 FROM w WHERE c.created_at >= w.t0 AND c.created_at <= w.t1)
                          THEN NULL ELSE c.subcategory END,
       additional_category = CASE WHEN c.created_at >= s.first_run_at AND EXISTS (SELECT 1 FROM w WHERE c.created_at >= w.t0 AND c.created_at <= w.t1)
                                  THEN NULL ELSE c.additional_category END
  FROM s
 WHERE c.ctid >= '(%1$s,0)'::tid AND c.ctid < '(%2$s,0)'::tid
   AND c.category IS NOT NULL
   AND c.category_source IS DISTINCT FROM 'manual'
   AND c.categorized_at >= s.first_run_at
   AND EXISTS (SELECT 1 FROM w WHERE c.categorized_at >= w.t0 AND c.categorized_at <= w.t1)
$q$, b, b + :step)
  FROM generate_series(0, (pg_relation_size('public.companies') / 8192)::bigint, :step) b
\gexec

\else
-- 1. leads that a reset would change, per range (read-only; ranges with none print 0 rows).
SELECT format($q$
WITH s AS (SELECT first_run_at, run_history FROM company_sync_state WHERE id = 1),
     w AS (SELECT (e->>'started_at')::timestamptz AS t0,
                  COALESCE((e->>'ended_at')::timestamptz, (e->>'lease_end')::timestamptz) AS t1
             FROM s, jsonb_array_elements(s.run_history) e)
SELECT 'leads' AS tbl, %1$s AS from_block, count(*) AS would_reset
  FROM leads l, s
 WHERE l.ctid >= '(%1$s,0)'::tid AND l.ctid < '(%2$s,0)'::tid
   AND l.category IS NOT NULL
   AND l.category_source IS DISTINCT FROM 'manual'
   AND (l.category_confidence IN (0.8::real, 0.9::real)
        OR (l.category_source = 'keyword' AND (l.company IS NULL OR TRIM(l.company) = '')))
   AND l.categorized_at >= s.first_run_at
   AND EXISTS (SELECT 1 FROM w WHERE l.categorized_at >= w.t0 AND l.categorized_at <= w.t1)
HAVING count(*) > 0
$q$, b, b + :step)
  FROM generate_series(0, (pg_relation_size('public.leads') / 8192)::bigint, :step) b
\gexec

-- 2. companies that a reset would change, per range (read-only).
SELECT format($q$
WITH s AS (SELECT first_run_at, run_history FROM company_sync_state WHERE id = 1),
     w AS (SELECT (e->>'started_at')::timestamptz AS t0,
                  COALESCE((e->>'ended_at')::timestamptz, (e->>'lease_end')::timestamptz) AS t1
             FROM s, jsonb_array_elements(s.run_history) e)
SELECT 'companies' AS tbl, %1$s AS from_block, count(*) AS would_reset
  FROM companies c, s
 WHERE c.ctid >= '(%1$s,0)'::tid AND c.ctid < '(%2$s,0)'::tid
   AND c.category IS NOT NULL
   AND c.category_source IS DISTINCT FROM 'manual'
   AND c.categorized_at >= s.first_run_at
   AND EXISTS (SELECT 1 FROM w WHERE c.categorized_at >= w.t0 AND c.categorized_at <= w.t1)
HAVING count(*) > 0
$q$, b, b + :step)
  FROM generate_series(0, (pg_relation_size('public.companies') / 8192)::bigint, :step) b
\gexec
\endif
