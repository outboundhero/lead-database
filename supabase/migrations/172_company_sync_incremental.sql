-- 172: the categorize worker's company sync in bounded, resumable units (C22).
--
-- WHY. The worker's step 1 calls fn_sync_companies(50000) on the transaction
-- pooler, where every statement has a 120 s timeout. The function's first
-- statement sorts all of leads (10.45M rows) and has failed with 57014 on every
-- daily run since at least 10-17; nothing has been synced since 2026-09-07.
-- The function's own SET statement_timeout cannot help: the timer is armed when
-- the top-level statement starts. Raising the timeout would only move the cost:
-- each call re-sorts all of leads twice at the disk's IOPS cap.
--
-- WHAT. The same three steps (insert missing companies, seed companies that
-- have no category, propagate company categories to uncategorized leads) over a
-- SMALL set of leads at a time, so that one call is one short statement:
--   fn_sync_companies_tids(tids, limit, hold_from, hold_to)
--                              the three steps over the given leads
--   fn_sync_companies_range(from, to, limit, hold_from, hold_to)
--                              ... over a range of leads heap blocks (the
--                              rolling sweep; a TID range scan)
--   fn_sync_companies_new(floor, below_at, below_id, batch, limit, hold_from, hold_to)
--                              ... over the next batch of new leads, newest
--                              first (idx_leads_created_id)
--   fn_propagate_companies(ids, limit, hold_from, hold_to)
--                              propagation for given companies (the ones the
--                              keyword tier just categorized)
-- and company_sync_state, the worker's persisted progress. The worker calls
-- each in its own transaction with SET LOCAL statement_timeout and records its
-- progress in the same transaction.
--
-- p_propagate_limit is the most lead rows one call may write. NULL or 0 writes
-- none. (In fn_sync_companies a NULL limit means unbounded; here it never does.)
--
-- THE CLAY HOLD (p_hold_from, p_hold_to). A category with category_source =
-- 'clay' and categorized_at in [p_hold_from, p_hold_to) is HELD: a Clay load
-- wrote it and it is not signed off yet. p_hold_from NULL: no hold. p_hold_to
-- NULL: now(). A held LEAD is treated as uncategorized when seeding (it seeds no
-- company); a held COMPANY is not propagated to its leads. The worker passes
-- company_sync_state.clay_hold_from and clay_hold_to:
--   clay_hold_from  default 2026-12-14 00:00 UTC;
--   clay_hold_to    NULL until the worker's first run that takes the lease;
--                   that run's first unit sets it, once (WHERE clay_hold_to IS
--                   NULL), to the run's lease-acquire time. The worker's own
--                   seeds are stamped later, so they are never held.
-- Sign-off of the Clay loads ends the hold:
--   UPDATE company_sync_state SET clay_hold_from = NULL, updated_at = now() WHERE id = 1;
-- and a full-speed pass (below) then seeds and propagates what was held.
--
-- FULL-SPEED PASS from block 0 (after a large import, or the hold's sign-off):
--   node scripts/categorize-worker.mjs --full-pass-next
-- runs this, refused while a run holds the lease (0 < left <= 2h05m):
--   UPDATE company_sync_state
--      SET sweep_fast_until = GREATEST(sweep_fast_until, sweep_cycle + 1), sweep_next_block = 0,
--          sweep_cycle_started_at = NULL, sweep_pass_left = 0, updated_at = now()
--    WHERE id = 1;
--
-- COMPANIES AUTOVACUUM. The catch-up and the Companies load grow companies to
-- 6-8M rows, which lifts the default trigger (50 + 0.2 x reltuples dead rows)
-- above the worker's 1.2M companies dead-row stop: in that band every run would
-- stop at its first guard read and nothing would vacuum the table. Section 6
-- sets the table's own autovacuum settings (about 100k-170k dead rows).
--
-- SEMANTICS against fn_sync_companies (live body, md5 ccd5463443f02e334d91edbb27f90442):
-- per lead, the same key (lower(TRIM(company))|lower(TRIM(city))|upper(TRIM(state))),
-- the same columns and the same expressions. With no hold, the one difference:
-- the live body picks the newest lead (created_at DESC) and the most recently
-- categorized lead (categorized_at DESC NULLS LAST) among ALL leads of a key;
-- these pick them among the leads of the unit. For new leads, walked newest
-- first, the name winner is the same lead. A new company is inserted with its
-- seed in one write (the live body inserts and then updates it in the same call).
--
-- LOCKS. One transaction. company_sync_state and the functions are new.
-- companies: the ALTER TABLE in section 6 takes SHARE UPDATE EXCLUSIVE until
-- COMMIT (a few milliseconds). It blocks no SELECT, INSERT, UPDATE or DELETE.
-- It waits behind a running autovacuum or ANALYZE of companies (a regular
-- autovacuum is cancelled after deadlock_timeout and runs again later); after
-- lock_timeout (5 s) the migration fails and nothing is applied: run it again.
-- No lock on leads. No rewrite, no index.
--
-- NOT CHANGED: fn_sync_companies(integer) (the import scripts' rpc), every
-- other table, index and grant. Nothing runs until the worker calls it.
--
-- Back-out (the data back-out, supabase/backout/172_categorize_data_backout.sql,
-- reads the run history in company_sync_state: run it first if it is needed):
--   DROP FUNCTION IF EXISTS
--     public.fn_propagate_companies(uuid[], integer, timestamptz, timestamptz),
--     public.fn_sync_companies_new(timestamptz, timestamptz, uuid, integer, integer, timestamptz, timestamptz),
--     public.fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz),
--     public.fn_sync_companies_tids(tid[], integer, timestamptz, timestamptz);
--   DROP TABLE IF EXISTS public.company_sync_state;
--   ALTER TABLE public.companies RESET (autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold,
--     autovacuum_vacuum_insert_scale_factor, autovacuum_analyze_scale_factor);

BEGIN;  -- one transaction: the after-checks at the end undo everything if one fails

-- 1. Progress, one row.
CREATE TABLE IF NOT EXISTS public.company_sync_state (
  id                     smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  new_floor              timestamptz,             -- new-leads pass: created_at > new_floor ...
  new_top                timestamptz,             -- ... and created_at <= new_top (NULL: no pass open)
  new_below_at           timestamptz,             -- how far down the open pass has come: (created_at, id) <
  new_below_id           uuid,
  sweep_next_block       bigint  NOT NULL DEFAULT 0 CHECK (sweep_next_block >= 0),
  sweep_cycle            integer NOT NULL DEFAULT 0,   -- completed passes over the whole heap
  sweep_fast_until       integer NOT NULL DEFAULT 2,   -- passes before this one run at full speed
  sweep_cycle_started_at timestamptz,
  sweep_cycle_done_at    timestamptz,
  sweep_pass_left        bigint  NOT NULL DEFAULT 0 CHECK (sweep_pass_left >= 0),  -- lead writes left over so far in the open pass
  sweep_last_pass_left   bigint,                  -- the same total for the last completed pass (NULL: none yet)
  keyword_after_id       uuid,                    -- keyword tier: last companies.id read
  budget_day             date,                    -- UTC day of budget_used
  budget_used            integer NOT NULL DEFAULT 0,  -- leads the worker updated that day
  clay_hold_from         timestamptz DEFAULT '2026-12-14 00:00+00',  -- NULL: no clay hold
  clay_hold_to           timestamptz,             -- set once, by the first run that takes the lease
  first_run_at           timestamptz,             -- that run's lease-acquire time (the back-out's lower bound)
  run_history            jsonb   NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(run_history) = 'array'),
  last_run               jsonb,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.company_sync_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.company_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.company_sync_state FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.company_sync_state IS
  'categorize-worker: progress of the incremental company sync (new-leads watermark, rolling sweep cursor and per-pass lead writes left, keyword cursor, daily lead-update budget, clay hold window, run history for the data back-out, last run) (172).';
COMMENT ON COLUMN public.company_sync_state.run_history IS
  'One entry per run that wrote: started_at (lease-acquire time), lease_end, ended_at (NULL if the run was killed: its writes end by lease_end), outside_window. The data back-out keys on these windows (172).';

-- Signatures of a pre-release draft of this migration (never applied to production).
DROP FUNCTION IF EXISTS public.fn_propagate_companies(uuid[], integer),
  public.fn_sync_companies_new(timestamptz, timestamptz, uuid, integer, integer),
  public.fn_sync_companies_range(integer, integer, integer),
  public.fn_sync_companies_tids(tid[], integer);

-- 2. The three steps over a given set of leads.
--    Joins are nested loops on uq_companies_key / TIDs by construction: a hash join
--    here would read all of companies (229k blocks) for one unit.
CREATE OR REPLACE FUNCTION public.fn_sync_companies_tids(p_tids tid[], p_propagate_limit integer,
                                                         p_hold_from timestamptz, p_hold_to timestamptz)
 RETURNS TABLE(companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET enable_hashjoin TO 'off'
 SET enable_mergejoin TO 'off'
AS $function$
DECLARE
  v_inserted INT;
  v_seeded INT;
  v_propagated INT;
  v_candidates INT;
  v_hold_to timestamptz := COALESCE(p_hold_to, now());
BEGIN
  -- Insert: per key, the newest lead names the company (created_at DESC, as the live
  -- INSERT); the most recently categorized lead seeds it (categorized_at DESC NULLS
  -- LAST, as the live seed UPDATE, same columns and COALESCE(category_source, 'bison')).
  -- A held lead counts as uncategorized here.
  INSERT INTO companies (name, city, state, domain, category, subcategory, additional_category, category_source, categorized_at)
  SELECT n.name, n.city, n.state, n.domain, n.s_category,
         CASE WHEN n.s_category IS NOT NULL THEN n.s_subcategory END,
         CASE WHEN n.s_category IS NOT NULL THEN n.s_additional END,
         CASE WHEN n.s_category IS NOT NULL THEN n.s_source END,
         CASE WHEN n.s_category IS NOT NULL THEN now() END
  FROM (
    SELECT DISTINCT ON (r.key) r.key, r.name, r.city, r.state, r.domain,
           first_value(r.category) OVER w AS s_category,
           first_value(r.subcategory) OVER w AS s_subcategory,
           first_value(r.additional_category) OVER w AS s_additional,
           first_value(COALESCE(r.category_source, 'bison')) OVER w AS s_source
    FROM (
      SELECT x.key, x.name, x.city, x.state, x.domain, x.created_at,
             CASE WHEN x.held THEN NULL ELSE x.category END AS category,
             CASE WHEN x.held THEN NULL ELSE x.subcategory END AS subcategory,
             CASE WHEN x.held THEN NULL ELSE x.additional_category END AS additional_category,
             CASE WHEN x.held THEN NULL ELSE x.category_source END AS category_source,
             CASE WHEN x.held THEN NULL ELSE x.categorized_at END AS categorized_at
      FROM (
        SELECT lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) AS key,
               TRIM(l.company) AS name, l.city, l.state, l.domain, l.created_at,
               l.category, l.subcategory, l.additional_category, l.category_source, l.categorized_at,
               (p_hold_from IS NOT NULL AND l.category_source IS NOT DISTINCT FROM 'clay' AND l.categorized_at IS NOT NULL
                AND l.categorized_at >= p_hold_from AND l.categorized_at < v_hold_to) AS held
        FROM leads l
        WHERE l.ctid = ANY(p_tids) AND l.company IS NOT NULL AND TRIM(l.company) <> ''
      ) x
    ) r
    WINDOW w AS (PARTITION BY r.key ORDER BY (r.category IS NULL), r.categorized_at DESC NULLS LAST)
    ORDER BY r.key, r.created_at DESC
  ) n
  ORDER BY n.key
  ON CONFLICT (company_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  -- Seed companies that exist without a category (the live seed UPDATE, over these
  -- leads; held leads seed nothing).
  UPDATE companies c SET
    category = s.category,
    subcategory = COALESCE(c.subcategory, s.subcategory),
    additional_category = COALESCE(c.additional_category, s.additional_category),
    category_source = s.category_source,
    categorized_at = now()
  FROM (
    SELECT DISTINCT ON (r.key) r.key, r.category, r.subcategory, r.additional_category,
           COALESCE(r.category_source, 'bison') AS category_source
    FROM (
      SELECT lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) AS key,
             l.category, l.subcategory, l.additional_category, l.category_source, l.categorized_at
      FROM leads l
      WHERE l.ctid = ANY(p_tids) AND l.category IS NOT NULL AND l.company IS NOT NULL AND TRIM(l.company) <> ''
        AND NOT (p_hold_from IS NOT NULL AND l.category_source IS NOT DISTINCT FROM 'clay' AND l.categorized_at IS NOT NULL
                 AND l.categorized_at >= p_hold_from AND l.categorized_at < v_hold_to)
    ) r
    ORDER BY r.key, r.categorized_at DESC NULLS LAST
  ) s
  WHERE c.company_key = s.key AND c.category IS NULL;
  GET DIAGNOSTICS v_seeded = ROW_COUNT;

  -- Propagate (the live bounded branch, over these leads): at most p_propagate_limit
  -- rows; the candidates left over are reported, not lost (the next unit or pass has
  -- them). A held company is not propagated.
  WITH cand AS MATERIALIZED (
    SELECT l.ctid AS t, k.key, c.category, c.subcategory, c.additional_category, c.category_source
    FROM leads l
    CROSS JOIN LATERAL (SELECT lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) AS key) k
    JOIN companies c ON c.company_key = k.key
    WHERE l.ctid = ANY(p_tids) AND l.category IS NULL AND l.company IS NOT NULL AND TRIM(l.company) <> ''
      AND c.category IS NOT NULL
      AND NOT (p_hold_from IS NOT NULL AND c.category_source IS NOT DISTINCT FROM 'clay' AND c.categorized_at IS NOT NULL
               AND c.categorized_at >= p_hold_from AND c.categorized_at < v_hold_to)
  ), upd AS (
    UPDATE leads l SET
      category = b.category,
      subcategory = COALESCE(l.subcategory, b.subcategory),
      additional_category = COALESCE(l.additional_category, b.additional_category),
      category_source = b.category_source,
      category_confidence = CASE WHEN b.category_source = 'ai' THEN 0.8 ELSE 0.9 END,
      categorized_at = now(),
      updated_at = now()
    FROM (SELECT * FROM cand LIMIT GREATEST(COALESCE(p_propagate_limit, 0), 0)) b
    WHERE l.ctid = b.t AND l.category IS NULL
      AND lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) = b.key
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM upd), (SELECT count(*) FROM cand) INTO v_propagated, v_candidates;

  RETURN QUERY SELECT v_inserted, v_seeded, v_propagated, v_candidates - v_propagated;
END;
$function$;

-- 3. The rolling sweep's unit: leads heap blocks [p_from_block, p_to_block).
CREATE OR REPLACE FUNCTION public.fn_sync_companies_range(p_from_block integer, p_to_block integer, p_propagate_limit integer,
                                                          p_hold_from timestamptz, p_hold_to timestamptz)
 RETURNS TABLE(leads_read integer, companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_lo tid := format('(%s,0)', p_from_block)::tid;
  v_hi tid := format('(%s,0)', p_to_block)::tid;
  v_tids tid[];
BEGIN
  IF p_from_block < 0 OR p_to_block <= p_from_block THEN
    RAISE EXCEPTION 'fn_sync_companies_range: bad block range [%, %)', p_from_block, p_to_block;
  END IF;
  v_tids := ARRAY(SELECT l.ctid FROM leads l WHERE l.ctid >= v_lo AND l.ctid < v_hi);
  RETURN QUERY SELECT cardinality(v_tids), s.* FROM fn_sync_companies_tids(v_tids, p_propagate_limit, p_hold_from, p_hold_to) s;
END;
$function$;

-- 4. The new-leads unit: the next p_batch leads with created_at > p_floor and
--    (created_at, id) < (p_below_at, p_below_id), newest first, so that the first
--    unit to see a new key sees its newest lead. next_at/next_id: where the next unit starts.
CREATE OR REPLACE FUNCTION public.fn_sync_companies_new(p_floor timestamptz, p_below_at timestamptz, p_below_id uuid,
                                                        p_batch integer, p_propagate_limit integer,
                                                        p_hold_from timestamptz, p_hold_to timestamptz)
 RETURNS TABLE(batch_rows integer, next_at timestamptz, next_id uuid,
               companies_inserted integer, companies_seeded integer, leads_propagated integer, leads_left integer)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_tids tid[];
  v_at timestamptz;
  v_id uuid;
BEGIN
  SELECT array_agg(b.t), (array_agg(b.created_at ORDER BY b.created_at, b.id))[1], (array_agg(b.id ORDER BY b.created_at, b.id))[1]
    INTO v_tids, v_at, v_id
  FROM (
    SELECT l.ctid AS t, l.created_at, l.id
    FROM leads l
    WHERE l.created_at > p_floor AND (l.created_at, l.id) < (p_below_at, p_below_id)
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT p_batch
  ) b;
  IF v_tids IS NULL THEN
    RETURN QUERY SELECT 0, NULL::timestamptz, NULL::uuid, 0, 0, 0, 0;
    RETURN;
  END IF;
  RETURN QUERY SELECT cardinality(v_tids), v_at, v_id, s.* FROM fn_sync_companies_tids(v_tids, p_propagate_limit, p_hold_from, p_hold_to) s;
END;
$function$;

-- 5. Propagation for given companies (the keyword tier's new categories): their
--    uncategorized leads, found through idx_leads_company_norm. A held company is
--    not propagated.
CREATE OR REPLACE FUNCTION public.fn_propagate_companies(p_company_ids uuid[], p_propagate_limit integer,
                                                         p_hold_from timestamptz, p_hold_to timestamptz)
 RETURNS TABLE(leads_propagated integer, leads_left integer)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET enable_hashjoin TO 'off'
 SET enable_mergejoin TO 'off'
AS $function$
DECLARE
  v_propagated INT;
  v_candidates INT;
  v_hold_to timestamptz := COALESCE(p_hold_to, now());
BEGIN
  WITH co AS MATERIALIZED (
    SELECT c.name, c.company_key, c.category, c.subcategory, c.additional_category, c.category_source
    FROM companies c
    WHERE c.id = ANY(p_company_ids) AND c.category IS NOT NULL
      AND NOT (p_hold_from IS NOT NULL AND c.category_source IS NOT DISTINCT FROM 'clay' AND c.categorized_at IS NOT NULL
               AND c.categorized_at >= p_hold_from AND c.categorized_at < v_hold_to)
  ), cand AS MATERIALIZED (
    SELECT l.ctid AS t, co.company_key AS key, co.category, co.subcategory, co.additional_category, co.category_source
    FROM co
    JOIN leads l ON lower(TRIM(l.company)) = lower(TRIM(co.name))
    WHERE l.category IS NULL AND l.company IS NOT NULL AND TRIM(l.company) <> ''
      AND lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) = co.company_key
  ), upd AS (
    UPDATE leads l SET
      category = b.category,
      subcategory = COALESCE(l.subcategory, b.subcategory),
      additional_category = COALESCE(l.additional_category, b.additional_category),
      category_source = b.category_source,
      category_confidence = CASE WHEN b.category_source = 'ai' THEN 0.8 ELSE 0.9 END,
      categorized_at = now(),
      updated_at = now()
    FROM (SELECT * FROM cand LIMIT GREATEST(COALESCE(p_propagate_limit, 0), 0)) b
    WHERE l.ctid = b.t AND l.category IS NULL
      AND lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) = b.key
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM upd), (SELECT count(*) FROM cand) INTO v_propagated, v_candidates;
  RETURN QUERY SELECT v_propagated, v_candidates - v_propagated;
END;
$function$;

-- 6. Access: the worker's DATABASE_URL role (the owner) only. service_role too: no
--    PostgREST rpc may start a sync unit (the old function's rpc callers are the hazard).
REVOKE ALL ON FUNCTION public.fn_sync_companies_tids(tid[], integer, timestamptz, timestamptz),
                       public.fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz),
                       public.fn_sync_companies_new(timestamptz, timestamptz, uuid, integer, integer, timestamptz, timestamptz),
                       public.fn_propagate_companies(uuid[], integer, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.fn_sync_companies_tids(tid[], integer, timestamptz, timestamptz) IS
  'categorize-worker: fn_sync_companies'' insert, seed and bounded propagation over the given leads only; limit NULL or 0 writes no lead; clay categories stamped in [hold_from, hold_to) are held (172).';
COMMENT ON FUNCTION public.fn_sync_companies_range(integer, integer, integer, timestamptz, timestamptz) IS
  'categorize-worker: fn_sync_companies_tids over leads heap blocks [from, to) - the rolling sweep (172).';
COMMENT ON FUNCTION public.fn_sync_companies_new(timestamptz, timestamptz, uuid, integer, integer, timestamptz, timestamptz) IS
  'categorize-worker: fn_sync_companies_tids over the next batch of new leads, newest first (172).';
COMMENT ON FUNCTION public.fn_propagate_companies(uuid[], integer, timestamptz, timestamptz) IS
  'categorize-worker: propagate the given companies'' categories to their uncategorized leads; limit NULL or 0 writes none; a held clay company is skipped (172).';

-- 7. companies autovacuum (see COMPANIES AUTOVACUUM and LOCKS above).
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.companies SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 10000, autovacuum_vacuum_insert_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02);

-- 8. After-checks: anything wrong aborts the whole migration.
DO $$
BEGIN
  IF (SELECT count(*) FROM public.company_sync_state) <> 1 THEN
    RAISE EXCEPTION '172: company_sync_state must hold exactly one row';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'company_sync_state'
         AND column_name IN ('sweep_pass_left', 'sweep_last_pass_left', 'clay_hold_from', 'clay_hold_to', 'first_run_at', 'run_history')) <> 6 THEN
    RAISE EXCEPTION '172: company_sync_state is an older draft without the v2 columns: drop it and apply again';
  END IF;
  IF md5(pg_get_functiondef('public.fn_sync_companies(integer)'::regprocedure)) <> 'ccd5463443f02e334d91edbb27f90442' THEN
    RAISE EXCEPTION '172: fn_sync_companies(integer) is not the body this design was built against';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname IN ('fn_sync_companies_tids', 'fn_sync_companies_range',
                                                           'fn_sync_companies_new', 'fn_propagate_companies')
              GROUP BY p.proname HAVING count(*) > 1) THEN
    RAISE EXCEPTION '172: a function has more than one overload';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(role)
              CROSS JOIN unnest(ARRAY['public.fn_sync_companies_tids(tid[],integer,timestamptz,timestamptz)',
                                      'public.fn_sync_companies_range(integer,integer,integer,timestamptz,timestamptz)',
                                      'public.fn_sync_companies_new(timestamptz,timestamptz,uuid,integer,integer,timestamptz,timestamptz)',
                                      'public.fn_propagate_companies(uuid[],integer,timestamptz,timestamptz)']) AS f(sig)
              WHERE has_function_privilege(r.role, f.sig, 'EXECUTE')) THEN
    RAISE EXCEPTION '172: an API role can still execute a sync function';
  END IF;
  IF NOT (SELECT COALESCE(reloptions, '{}') @> ARRAY['autovacuum_vacuum_scale_factor=0.02', 'autovacuum_vacuum_threshold=10000',
                                                     'autovacuum_vacuum_insert_scale_factor=0.05', 'autovacuum_analyze_scale_factor=0.02']
            FROM pg_class WHERE oid = 'public.companies'::regclass) THEN
    RAISE EXCEPTION '172: the companies autovacuum settings are not in place';
  END IF;
END $$;

COMMIT;
