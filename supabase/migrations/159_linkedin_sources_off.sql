-- 159: LinkedIn (AI Ark data) switched off, its client list kept. Data only.
--
-- The number is a placeholder: migrations are numbered when they are pushed.
-- Apply AFTER the Clay pilot (phase 2 of the Clay work: Find Companies and Find
-- People from LinkedIn (Clay) tried on one client), with a go: until then the
-- LinkedIn (AI Ark data) searches stay as production has them. It needs 128
-- (the linkedin_sources row); it does not need 158.
--
-- Since 2026-12-14 the LinkedIn pull runs on Clay's own search, on the Clay
-- tab. The screens no longer show LinkedIn (AI Ark data) (LINKEDIN_ON_SCREENS
-- in src/lib/linkedin/types.ts): no source picker, no card, no settings block.
-- This turns its switch off too, so its routes and the worker's slices refuse
-- a new LinkedIn (AI Ark data) pull or people run, as they do for any client
-- off the switch.
--
-- What it changes: enrich_settings 'linkedin_sources', value.enabled to false.
-- Nothing else: its client list (tags), people_per_company and any other key
-- stay exactly as they are, and so does every row, pull, run, delivery and
-- label it made (their history badges stay on the screens). Nothing is
-- deleted.
--
-- Safe to run twice: a switch already off is not written again (its
-- updated_at stays). A missing row reads as off already (settings.mjs), so it
-- is left missing; a value that is not an object reads as off too, and is left
-- as it is. It ends with a check that rolls everything back unless the switch
-- reads off with every other key as it was.
--
-- To undo (with a go): switch it back on, its clients still listed
--   UPDATE enrich_settings SET value = jsonb_set(value, '{enabled}', 'true'::jsonb)
--    WHERE key = 'linkedin_sources';
-- and LINKEDIN_ON_SCREENS true in the code, pushed, brings its screens back.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  before jsonb;
  after  jsonb;
BEGIN
  IF to_regclass('public.enrich_settings') IS NULL THEN
    RAISE EXCEPTION '159 needs 124 (enrich_settings) and 128 (linkedin_sources) applied first';
  END IF;

  SELECT value INTO before FROM enrich_settings WHERE key = 'linkedin_sources' FOR UPDATE;
  IF before IS NULL THEN
    RAISE NOTICE '159: no linkedin_sources row: it reads as off already, nothing changed';
    RETURN;
  END IF;
  IF jsonb_typeof(before) <> 'object' THEN
    RAISE NOTICE '159: linkedin_sources is not an object: it reads as off already, nothing changed';
    RETURN;
  END IF;

  -- Off, and nothing else touched. updated_by NULL: a migration, not the last person who saved the sheet.
  IF before -> 'enabled' IS DISTINCT FROM 'false'::jsonb THEN
    UPDATE enrich_settings
       SET value = jsonb_set(value, '{enabled}', 'false'::jsonb, true), updated_by = NULL
     WHERE key = 'linkedin_sources';
  END IF;

  -- The end state: off, with its clients and every other key as they were.
  SELECT value INTO after FROM enrich_settings WHERE key = 'linkedin_sources';
  IF after -> 'enabled' IS DISTINCT FROM 'false'::jsonb THEN
    RAISE EXCEPTION '159: linkedin_sources is still on';
  END IF;
  IF (after - 'enabled') IS DISTINCT FROM (before - 'enabled') THEN
    RAISE EXCEPTION '159: linkedin_sources changed beyond its switch';
  END IF;
END $$;

COMMIT;
