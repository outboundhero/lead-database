-- 148: lock the public (anon) key out of schema public, and trim signed-in
-- (authenticated) sessions to what the app uses. Applied 2026-12-10 in the
-- Supabase SQL editor as postgres, after a rolled-back rehearsal that ran the
-- app's own calls as a signed-in user and as anon. Written 2026-12-09 against
-- the live catalog (read-only queries) and the code at 310d763; re-checked
-- against 3c391b7 and against every statement role authenticated ran since
-- 2026-08-01 (pg_stat_statements).
--
-- Why. The browser bundle ships NEXT_PUBLIC_SUPABASE_ANON_KEY
-- (src/lib/supabase/client.ts:4-7) and the repo is public, so anyone can call
-- PostgREST as role anon. The default privileges of role postgres in schema
-- public (pg_default_acl) grant every new table, sequence and function to anon
-- and authenticated, and PostgreSQL itself grants EXECUTE on every new function
-- to PUBLIC. Live state on 2026-12-09:
--   - 57 of the 90 app functions in public run for anon and authenticated, 29
--     of them SECURITY DEFINER: fn_filter_leads_v2, fn_export_leads and others
--     read leads past row security; fn_suppress_email(s), fn_unsuppress_email(s)
--     and fn_enqueue_bison_unsubscribe write the never-contact list and the
--     Bison queue. REVOKE ... FROM PUBLIC alone (088:968, 091:98-99) left the
--     explicit anon and authenticated grants in place.
--   - 47 of 119 tables grant anon and authenticated everything (arwdDxtm). 15
--     of them also have a SELECT policy TO public USING (true), so anon reads
--     every row of bison_leads (~16M), suppressed_emails (~65k),
--     client_targeting, campaign_presets and 11 more (015:13, 062:86,
--     064:120, 069:14,33, 071:14, 089:66,68, 091:27, 096:21).
--   - 11 of 20 sequences grant anon and authenticated USAGE, SELECT, UPDATE.
--
-- What the app needs (code at 310d763):
--   - anon: nothing in public. Pages without a session only call Supabase Auth
--     (login, invite, password reset, callback, middleware getSession), which
--     grants in schema public do not govern.
--   - authenticated: the (app) layout reads user_profiles through the session
--     client ((app)/layout.tsx:26-30); 13 browser files read or write 10 tables
--     and call 3 RPCs (listed at each GRANT below); 13 RLS policies call
--     get_user_role(); and the two SECURITY INVOKER triggers on leads
--     (fn_apply_suppression, fn_sync_lead_job_titles) run as the signed-in user
--     when "Add lead" inserts a row, so they need suppressed_emails(email) and
--     lead_job_titles. Every API route uses its session client only for
--     auth.getUser and does its database work as service_role or postgres.
--   - service_role (server routes, scripts) and postgres (workers, crons, pg
--     routes, ReplyRouter's hard reset) keep everything they have. Both bypass
--     RLS, so the policy changes below do not affect them.
--
-- Trigger functions. PostgreSQL checks EXECUTE on a trigger function when the
-- trigger is created: "To create or replace a trigger on a table, the user
-- must have the TRIGGER privilege on the table. The user must also have
-- EXECUTE privilege on the trigger function." (CREATE TRIGGER, Notes). It does
-- not check it when the trigger fires; a local PostgreSQL 18.6 test
-- confirmed a role with no EXECUTE still fires the trigger. So revoking
-- EXECUTE on trigger functions breaks no insert or update, including
-- Supabase Auth's insert into auth.users (handle_new_user). What a trigger
-- function does inside still runs with the writer's rights unless it is
-- SECURITY DEFINER, which is why suppressed_emails and lead_job_titles keep a
-- narrow grant below.
--
-- Locks. GRANT, REVOKE and ALTER DEFAULT PRIVILEGES change only the catalogs.
-- DROP POLICY and ALTER POLICY take an ACCESS EXCLUSIVE lock on their table
-- until COMMIT, so those 15 statements come last, and lock_timeout is 5s: if
-- a long query holds one of those tables, the migration stops and changes
-- nothing. Run it again at a quieter moment.
--
-- The last block checks the end state and raises an error (rolling everything
-- back) if it is not exactly what is intended. Re-running the file is safe.
-- The undo script (generated from the live grants on 2026-12-09) and the
-- read-only before/after checks are kept with the ops notes, outside this
-- repo. Run in the Supabase SQL editor as postgres.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION '148: run this as postgres (current_user is %)', current_user;
  END IF;
END $$;

-- 1. Functions ---------------------------------------------------------------
-- Every app function in public (owned by postgres, not part of an extension):
-- no EXECUTE for PUBLIC, anon or authenticated, and an explicit EXECUTE for
-- service_role. All 90 have an explicit service_role grant today, so that
-- GRANT adds nothing; it keeps service_role from depending on PUBLIC. The 40
-- pg_trgm and pgstattuple functions in public are owned and granted by
-- supabase_admin, which postgres is not a member of, so this file leaves them.
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner = 'postgres'::regrole
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    ORDER BY 1
  LOOP
    EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO service_role', f.sig);
  END LOOP;
END $$;

-- The four that signed-in sessions run. All four are SECURITY DEFINER and
-- call no other app function.
GRANT EXECUTE ON FUNCTION public.get_user_role() TO authenticated;
  -- inside 13 RLS policies on leads, lead_history, export_jobs, upload_batches,
  -- user_profiles, lead_categories and companies; policy functions run with the
  -- rights of the querying role, so without this every browser write fails.
GRANT EXECUTE ON FUNCTION public.distinct_values(text) TO authenticated;
  -- src/components/filters/filter-bar.tsx:297, src/app/(app)/admin/page.tsx:122
GRANT EXECUTE ON FUNCTION public.filter_option_counts(text) TO authenticated;
  -- src/components/filters/filter-bar.tsx:302
GRANT EXECUTE ON FUNCTION public.search_column_values(text, text, integer) TO authenticated;
  -- src/components/filters/filter-bar.tsx:353

-- 2. Tables -------------------------------------------------------------------
-- Nothing for anon. For authenticated, take everything away (this also clears
-- column grants), then give back only what the pages use. Revoking from a
-- table that never had the grant does nothing.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;

GRANT SELECT ON public.user_profiles TO authenticated;
  -- (app)/layout.tsx:26-30 (role of every page), admin/page.tsx:80-95, and the
  -- storage policies csv_uploads_insert / csv_uploads_select subquery it.
GRANT UPDATE (full_name) ON public.user_profiles TO authenticated;
  -- accept-invite/page.tsx:54-57. Only full_name: a signed-in user can no longer
  -- change their own role through PostgREST. Role changes stay on
  -- /api/admin/update-role (service_role).
GRANT SELECT, INSERT, DELETE ON public.leads TO authenticated;
  -- admin/page.tsx:100-107 (counts), add-lead-modal.tsx:105-109 (insert
  -- returning id), lead-detail-panel.tsx:246 (delete; policy: owner only).
  -- No UPDATE: lead edits go through /api/leads/edit as service_role.
GRANT SELECT, INSERT ON public.lead_history TO authenticated;
  -- lead-history.tsx:28-33, add-lead-modal.tsx:114-118
GRANT SELECT, INSERT ON public.api_tokens TO authenticated;
  -- admin/page.tsx:108-111, api-keys/page.tsx:137-140 and 155-160 (own rows only, by policy)
GRANT UPDATE (is_active) ON public.api_tokens TO authenticated;
  -- api-keys/page.tsx:173 (Revoke)
GRANT SELECT ON public.api_logs TO authenticated;
  -- api-keys/page.tsx:126-130
GRANT SELECT ON public.audit_logs TO authenticated;
  -- admin/page.tsx:133-137
GRANT SELECT ON public.dashboard_snapshots TO authenticated;
  -- dashboard/page.tsx:22-26
GRANT SELECT ON public.export_jobs TO authenticated;
  -- exports/page.tsx:48-52
GRANT UPDATE (status, error_message) ON public.export_jobs TO authenticated;
  -- exports/page.tsx:40-47 (stale jobs) and 72-75 (Cancel). The BEFORE UPDATE
  -- trigger sets updated_at itself; that needs no column grant.
GRANT SELECT ON public.upload_batches TO authenticated;
  -- uploads/page.tsx:61-68 and 135, upload-progress.tsx:45
GRANT SELECT ON public.lead_categories TO authenticated;
  -- filter-bar.tsx:332
-- Used by the two SECURITY INVOKER triggers on leads when "Add lead" runs:
GRANT SELECT (email) ON public.suppressed_emails TO authenticated;
  -- fn_apply_suppression: EXISTS (SELECT 1 FROM suppressed_emails s WHERE
  -- s.email = NEW.email). Only the email column; reason, notes and who
  -- suppressed it are no longer readable by signed-in sessions.
GRANT SELECT (lead_id), INSERT (lead_id, title) ON public.lead_job_titles TO authenticated;
GRANT DELETE ON public.lead_job_titles TO authenticated;
  -- fn_sync_lead_job_titles: DELETE ... WHERE lead_id = NEW.id, then INSERT
  -- (lead_id, title). RLS on lead_job_titles has no policy (097:28), so these
  -- grants match no rows: Add lead without a Title works as today, and Add lead
  -- with a Title fails as it already does today (row-level security error).

-- 3. Sequences ----------------------------------------------------------------
-- No browser insert uses a sequence (leads, lead_history and api_tokens take
-- gen_random_uuid() ids).
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

-- 4. Default privileges for objects that later migrations create as postgres -
-- New tables, sequences and functions in public go to postgres and
-- service_role only; a migration that wants the browser to use one must GRANT
-- it to authenticated. The last line adds a global default for postgres:
-- PostgreSQL grants EXECUTE on new functions to PUBLIC unless a global
-- (not per-schema) default says otherwise; a per-schema REVOKE cannot remove
-- it (ALTER DEFAULT PRIVILEGES, Description). It covers functions postgres
-- creates in any schema. Objects that supabase_admin creates (for example an
-- extension enabled into public from the dashboard) keep supabase_admin's
-- defaults, which postgres cannot change.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 5. The 15 SELECT policies TO public USING (true) ------------------------------
-- Neither the browser nor a session route reads these 14 tables; the server
-- reads them as service_role or postgres, which bypass RLS. filter_options_cache
-- is read only inside the SECURITY DEFINER filter RPCs.
DROP POLICY IF EXISTS "Anyone can read bison_leads" ON public.bison_leads;
DROP POLICY IF EXISTS "Anyone can read bison_sync_state" ON public.bison_sync_state;
DROP POLICY IF EXISTS "read campaign_presets" ON public.campaign_presets;
DROP POLICY IF EXISTS "Anyone can read client_location_coverage" ON public.client_location_coverage;
DROP POLICY IF EXISTS "read client_targeting" ON public.client_targeting;
DROP POLICY IF EXISTS "Anyone can read cc titles" ON public.commercial_cleaning_excluded_titles;
DROP POLICY IF EXISTS "read company_locations" ON public.company_locations;
DROP POLICY IF EXISTS "read custom_lists" ON public.custom_lists;
DROP POLICY IF EXISTS "Anyone can read filter cache" ON public.filter_options_cache;
DROP POLICY IF EXISTS "read geo_admin1" ON public.geo_admin1;
DROP POLICY IF EXISTS "read geo_locations" ON public.geo_locations;
DROP POLICY IF EXISTS "read location_aliases" ON public.location_aliases;
DROP POLICY IF EXISTS "read shared_searches" ON public.shared_searches;
DROP POLICY IF EXISTS "read supported_countries" ON public.supported_countries;
-- suppressed_emails keeps its policy for signed-in sessions only: the Add lead
-- trigger reads it as the signed-in user, and without a policy that read would
-- silently find nothing, so a never-contact address added by hand would be
-- saved unflagged.
ALTER POLICY "Anyone can read suppressed_emails" ON public.suppressed_emails TO authenticated;
COMMENT ON POLICY "Anyone can read suppressed_emails" ON public.suppressed_emails IS
  '148: signed-in sessions only (was TO public). Kept for the SECURITY INVOKER trigger fn_apply_suppression on leads; authenticated may read the email column only.';

-- 6. Check the end state; any difference raises and rolls back everything ----
DO $$
DECLARE
  problems text[] := '{}';
  x text;
BEGIN
  -- 6a. App functions: only these four grants beyond postgres and service_role.
  x := (
    SELECT string_agg(sig || ' to ' || grantee, ', ' ORDER BY sig, grantee)
    FROM (
      SELECT format('%I(%s)', p.proname, oidvectortypes(p.proargtypes)) AS sig,
             CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
      FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proowner = 'postgres'::regrole
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) NOT IN ('postgres', 'service_role'))
      EXCEPT
      VALUES ('get_user_role()', 'authenticated'),
             ('distinct_values(text)', 'authenticated'),
             ('filter_option_counts(text)', 'authenticated'),
             ('search_column_values(text, text, integer)', 'authenticated')
    ) s);
  IF x IS NOT NULL THEN problems := problems || ('function grants left: ' || x); END IF;

  x := (
    SELECT string_agg(f, ', ')
    FROM (VALUES ('public.get_user_role()'), ('public.distinct_values(text)'),
                 ('public.filter_option_counts(text)'),
                 ('public.search_column_values(text, text, integer)')) v(f)
    WHERE NOT has_function_privilege('authenticated', f::regprocedure, 'EXECUTE'));
  IF x IS NOT NULL THEN problems := problems || ('authenticated cannot run: ' || x); END IF;

  x := (
    SELECT string_agg(p.oid::regprocedure::text, ', ')
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proowner = 'postgres'::regrole
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a
                      WHERE a.grantee = 'service_role'::regrole AND a.privilege_type = 'EXECUTE'));
  IF x IS NOT NULL THEN problems := problems || ('service_role without explicit EXECUTE: ' || x); END IF;

  -- 6b. Tables, columns and sequences: nothing for anon or PUBLIC.
  x := (
    SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND (EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee IN (0, 'anon'::regrole))
           OR EXISTS (SELECT 1 FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a
                      WHERE att.attrelid = c.oid AND att.attnum > 0
                        AND a.grantee IN (0, 'anon'::regrole))));
  IF x IS NOT NULL THEN problems := problems || ('anon or PUBLIC still granted on: ' || x); END IF;

  -- 6c. authenticated: exactly the intended table and column privileges.
  x := (
    WITH actual AS (
      SELECT c.relname::text AS rel, '' AS col, a.privilege_type AS priv
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        AND a.grantee = 'authenticated'::regrole
      UNION
      SELECT c.relname::text, att.attname::text, a.privilege_type
      FROM pg_class c
      JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0
      CROSS JOIN LATERAL aclexplode(att.attacl) a
      WHERE c.relnamespace = 'public'::regnamespace
        AND a.grantee = 'authenticated'::regrole
    ), expected(rel, col, priv) AS (
      VALUES ('api_logs', '', 'SELECT'),
             ('api_tokens', '', 'INSERT'), ('api_tokens', '', 'SELECT'), ('api_tokens', 'is_active', 'UPDATE'),
             ('audit_logs', '', 'SELECT'),
             ('dashboard_snapshots', '', 'SELECT'),
             ('export_jobs', '', 'SELECT'), ('export_jobs', 'error_message', 'UPDATE'), ('export_jobs', 'status', 'UPDATE'),
             ('lead_categories', '', 'SELECT'),
             ('lead_history', '', 'INSERT'), ('lead_history', '', 'SELECT'),
             ('lead_job_titles', '', 'DELETE'), ('lead_job_titles', 'lead_id', 'INSERT'),
             ('lead_job_titles', 'lead_id', 'SELECT'), ('lead_job_titles', 'title', 'INSERT'),
             ('leads', '', 'DELETE'), ('leads', '', 'INSERT'), ('leads', '', 'SELECT'),
             ('suppressed_emails', 'email', 'SELECT'),
             ('upload_batches', '', 'SELECT'),
             ('user_profiles', '', 'SELECT'), ('user_profiles', 'full_name', 'UPDATE')
    )
    SELECT string_agg(d, ', ' ORDER BY d)
    FROM (
      SELECT 'extra ' || rel || '(' || col || ') ' || priv AS d
      FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected) e
      UNION ALL
      SELECT 'missing ' || rel || '(' || col || ') ' || priv
      FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual) m
    ) z);
  IF x IS NOT NULL THEN problems := problems || ('authenticated privileges differ: ' || x); END IF;

  -- 6d. Policies: no SELECT or ALL policy TO public USING (true) is left, and
  -- the suppressed_emails one is for authenticated only.
  x := (
    SELECT string_agg(c.relname || '.' || p.polname, ', ')
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE c.relnamespace = 'public'::regnamespace
      AND p.polroles = '{0}'
      AND p.polcmd IN ('r', '*')
      AND pg_get_expr(p.polqual, p.polrelid) = 'true');
  IF x IS NOT NULL THEN problems := problems || ('open policies left: ' || x); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy p
                 WHERE p.polrelid = 'public.suppressed_emails'::regclass
                   AND p.polname = 'Anyone can read suppressed_emails'
                   AND p.polroles = ARRAY['authenticated'::regrole::oid]) THEN
    problems := problems || 'suppressed_emails policy is not TO authenticated'::text;
  END IF;

  -- 6e. Default privileges of postgres.
  x := (
    SELECT string_agg(d.defaclobjtype::text || ' to ' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, ', ')
    FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclrole = 'postgres'::regrole
      AND d.defaclnamespace = 'public'::regnamespace
      AND a.grantee IN (0, 'anon'::regrole, 'authenticated'::regrole));
  IF x IS NOT NULL THEN problems := problems || ('default privileges in public still grant: ' || x); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_default_acl d
                 WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 0
                   AND d.defaclobjtype = 'f'
                   AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = 0)) THEN
    problems := problems || 'no global default without PUBLIC EXECUTE for postgres'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '148 did not reach the intended state, so nothing is changed: %',
      array_to_string(problems, ' | ');
  END IF;
  RAISE NOTICE '148: end state checked (anon: nothing in public; authenticated: 12 tables, 4 functions)';
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
