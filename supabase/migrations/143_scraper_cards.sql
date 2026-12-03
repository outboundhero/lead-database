-- 143: the scraper cards job. Ships OFF (enrich_settings.scraper_cards.enabled
-- false, mode dry_run, no client list, no client held).
--
-- Each client's inbound URL (migration 129) has to be on that client's card in
-- the GMaps Scraper app (gmaps-UI), and the card's other URLs (its Clay
-- webhooks) have to come off it, or the scraper app splits the client's places
-- between them. Until now a person did that by hand. The enrichment worker now
-- does it (scripts/lib/enrich/scraper-cards.mjs), every every_minutes while
-- the switch is on, for each client in client_tags that is not churned (a
-- status holding "churn"), that has a card (the scraper client whose slug is
-- the tag in lower case), whose URL was not revoked by a person, and that is
-- on the client list when one is set:
--   - the client gets its URL when it has none, with its three pipeline
--     tables, as the Clay tab's Create makes them;
--   - the URL goes on the card (or is switched back on), and must answer the
--     intake's Test for that client before anything else is switched off;
--   - every other URL on the card is switched off (status 'disabled', with a
--     note in its last_error, never deleted).
-- A client on hold_tags is put back as the job found it: the URLs the job
-- switched off are switched on again (to their status before) and this
-- database's URL is switched off on the card. mode dry_run plans all of it and
-- changes nothing, here or in the scraper app. The scraper app's database is
-- reached through its REST API with its service key, which only the worker
-- holds (GMAPS_SUPABASE_URL and GMAPS_SUPABASE_SERVICE_KEY); nothing in the
-- scraper app's code changes.
--
-- enrich_scraper_cards: one row per client the job has looked at: its card's
-- state, why (note), the last plan or what was done (kinds, labels and
-- statuses only, never a URL: a Clay webhook URL is a secret), every scraper
-- row the job switched off and has not put back (its id, kind, label and
-- status before), when it was checked, when the job last changed the card, and
-- the last error. 'applying' is written, with the plan, before the first
-- change to a card, so a run cut off half way still leaves what it meant to do.
-- enrich_scraper_card_runs: one row per run: when, the mode, and its counts.
-- A run starts only when no other run started in the last 10 minutes is still
-- going (the worker checks that under a transaction lock).

CREATE TABLE IF NOT EXISTS enrich_scraper_cards (
  client_tag        text PRIMARY KEY CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''),
  scraper_client_id uuid,
  state             text NOT NULL CHECK (state IN ('ok', 'would_change', 'applying', 'changed', 'held', 'no_card', 'no_url', 'skipped', 'error')),
  note              text,
  plan              jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(plan) = 'array'),
  switched_off      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(switched_off) = 'array'),
  checked_at        timestamptz NOT NULL DEFAULT now(),
  changed_at        timestamptz,
  last_error        text
);

CREATE TABLE IF NOT EXISTS enrich_scraper_card_runs (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  mode              text NOT NULL CHECK (mode IN ('dry_run', 'apply')),
  -- dry_run counts what it would do; apply counts what it did.
  urls_made         int NOT NULL DEFAULT 0,
  cards_ok          int NOT NULL DEFAULT 0,
  cards_changed     int NOT NULL DEFAULT 0,
  urls_added        int NOT NULL DEFAULT 0,
  urls_switched_off int NOT NULL DEFAULT 0,
  cards_held        int NOT NULL DEFAULT 0,
  no_card           int NOT NULL DEFAULT 0,
  skipped           int NOT NULL DEFAULT 0,
  errors            int NOT NULL DEFAULT 0,
  note              text
);
CREATE INDEX IF NOT EXISTS enrich_scraper_card_runs_started_idx ON enrich_scraper_card_runs (started_at DESC);

INSERT INTO enrich_settings (key, value) VALUES
  ('scraper_cards', '{"enabled": false, "mode": "dry_run", "every_minutes": 15, "tags": [], "hold_tags": []}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Access: server-only.
ALTER TABLE enrich_scraper_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrich_scraper_card_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON enrich_scraper_cards FROM anon, authenticated;
REVOKE ALL ON enrich_scraper_card_runs FROM anon, authenticated;
REVOKE ALL ON SEQUENCE enrich_scraper_card_runs_id_seq FROM anon, authenticated;

COMMENT ON TABLE enrich_scraper_cards IS 'Clay section: each client''s GMaps scraper card as the scraper cards job last saw it (143).';
COMMENT ON TABLE enrich_scraper_card_runs IS 'Clay section: one row per scraper cards run, with its counts (143).';
