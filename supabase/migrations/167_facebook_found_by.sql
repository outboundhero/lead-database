-- 167: the Companies tab may say a company's general email was found on its
-- own Facebook page (C8, "Facebook emails").
--
-- 167 is a placeholder number (165 and 166 are held by other work). At the
-- push, renumber the file, its messages, scripts/fixtures/migration-167.mjs
-- (its name too), the settings route's refusal that names it
-- (src/app/api/companies/settings/route.ts), the tests that check for that
-- refusal and every "167" in comments and CLAUDE.md to the next free number
-- on main.
--
-- Why. enrich_companies.found_by is relist()'s first usable general
-- contact's found_by (scripts/lib/enrich/project-contacts.mjs); the Facebook
-- steps' General rows say found_in 'facebook', which 125's check does not
-- allow, so without this the first approved Facebook address would fail the
-- company's relist (and its contact's write with it).
--
-- What changes: enrich_companies_found_by_check takes 'facebook' beside 125's
-- six values. Widening only: every row already there passes. Added NOT VALID
-- under a 3 s lock wait (a table the worker writes constantly: if the wait
-- times out, nothing changed; run it again at a quiet moment), then
-- validated outside that transaction (a scan that does not block writes, as
-- 140), then checked. Idempotent: a second run gives the same end state.
-- The check is rebuilt from the list here, so it first makes sure the live
-- one is 125's (or already 167's), validated or not: a check of any other
-- shape (a value added since, by a hotfix or another migration) stops the
-- file with nothing changed, rather than dropping that value. "Not
-- validated" is the state a run leaves when its VALIDATE was cut off (a
-- timeout, a dropped session, a cancel), and the one a back-out leaves when
-- its own VALIDATE was: Postgres then writes the check with " NOT VALID" at
-- its end, which the guard ignores (as 161's does), so running the file
-- again completes it.
--
-- Apply in the SQL editor BEFORE the push and before any client is switched
-- on (with a go). The push alone writes no 'facebook': the step ships off.

BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
DECLARE live text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                       WHERE conrelid = 'public.enrich_companies'::regclass AND conname = 'enrich_companies_found_by_check');
BEGIN
  IF live IS NOT NULL AND regexp_replace(live, ' NOT VALID$', '') NOT IN (
    'CHECK ((found_by = ANY (ARRAY[''database''::text, ''aiark''::text, ''search_1''::text, ''search_2''::text, ''claygent_1''::text, ''claygent_2''::text])))',
    'CHECK ((found_by = ANY (ARRAY[''database''::text, ''aiark''::text, ''search_1''::text, ''search_2''::text, ''claygent_1''::text, ''claygent_2''::text, ''facebook''::text])))'
  ) THEN
    RAISE EXCEPTION '167: enrich_companies_found_by_check is not 125''s (nor 167''s), so nothing was changed: %', live;
  END IF;
END $$;
ALTER TABLE enrich_companies DROP CONSTRAINT IF EXISTS enrich_companies_found_by_check;
ALTER TABLE enrich_companies ADD CONSTRAINT enrich_companies_found_by_check
  CHECK (found_by IN ('database', 'aiark', 'search_1', 'search_2', 'claygent_1', 'claygent_2', 'facebook')) NOT VALID;
COMMIT;

ALTER TABLE enrich_companies VALIDATE CONSTRAINT enrich_companies_found_by_check;

DO $$
BEGIN
  IF coalesce(position('''facebook''' IN (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                                            WHERE conrelid = 'public.enrich_companies'::regclass
                                              AND conname = 'enrich_companies_found_by_check')), 0) = 0 THEN
    RAISE EXCEPTION '167: enrich_companies_found_by_check does not allow facebook';
  END IF;
END $$;

-- Read-only check after applying (paste and run on its own); expected: 'facebook' in the list, convalidated true:
--   SELECT convalidated, pg_get_constraintdef(oid) FROM pg_constraint
--    WHERE conrelid = 'public.enrich_companies'::regclass AND conname = 'enrich_companies_found_by_check';
--
-- Back-out (a write, with a go). It refuses while any company says found by
-- facebook: switch the step off and remove those General rows first (their
-- companies are relisted by the worker).
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   LOCK TABLE enrich_companies IN SHARE ROW EXCLUSIVE MODE;
--   DO $$ BEGIN IF EXISTS (SELECT 1 FROM enrich_companies WHERE found_by = 'facebook') THEN RAISE EXCEPTION '167 back-out: % companies say found by facebook; switch the step off and remove those General rows first', (SELECT count(*) FROM enrich_companies WHERE found_by = 'facebook'); END IF; END $$;
--   ALTER TABLE enrich_companies DROP CONSTRAINT IF EXISTS enrich_companies_found_by_check;
--   ALTER TABLE enrich_companies ADD CONSTRAINT enrich_companies_found_by_check CHECK (found_by IN ('database', 'aiark', 'search_1', 'search_2', 'claygent_1', 'claygent_2')) NOT VALID;
--   COMMIT;
--   ALTER TABLE enrich_companies VALIDATE CONSTRAINT enrich_companies_found_by_check;
