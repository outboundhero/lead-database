-- 147: each client's own Clay search lists for the LinkedIn sources.
--
-- client_linkedin_settings.clay_filters holds, per client and kind, the job
-- titles, the title match, titles left out, seniority, company sizes,
-- industries to find and to leave out, and people a company of the client's
-- Clay "Find people" or "Find companies" search, in AI Ark's people-filter
-- shape, with the Clay values AI Ark can't take (not_sent) and those it takes
-- under its own name for the same industry (renamed). A client's LinkedIn
-- searches use them in place of the standard filters (scripts/lib/aiark/
-- clay-lists.mjs, linkedin-settings.mjs resolveLinkedin); the AI Ark tab never
-- reads them. Null: the client's LinkedIn searches use the standard filters,
-- as before.
--
-- Written by the LinkedIn seed (scripts/linkedin-seed.mjs; --clay-filters-only
-- writes this column alone, leaving each row's places and keywords as stored).
-- No person edits it, so a manager's save on the AI Ark tab keeps it.
--
-- Additive: a nullable column and a check on a few hundred rows. The code
-- that reads it (ROW_FIELDS) needs this migration first.

ALTER TABLE client_linkedin_settings ADD COLUMN IF NOT EXISTS clay_filters jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_linkedin_settings_clay_filters_object') THEN
    ALTER TABLE client_linkedin_settings
      ADD CONSTRAINT client_linkedin_settings_clay_filters_object CHECK (clay_filters IS NULL OR jsonb_typeof(clay_filters) = 'object');
  END IF;
END $$;

COMMENT ON COLUMN client_linkedin_settings.clay_filters IS
  'The client''s own Clay search lists for its LinkedIn searches (migration 147): AI Ark people filters, people_per_company, not_sent, renamed. Null: the standard filters.';

NOTIFY pgrst, 'reload schema';
