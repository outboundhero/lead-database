-- 155: client runs, the record (P4, step 1: the data and the plumbing). Ships OFF.
--
-- The number is a placeholder: migrations are numbered when they are pushed.
--
-- A client run is one click (Run now), a 1st/15th batch day (scheduled) or a
-- client's first day able to receive leads (onboarding) for one client. It
-- starts the engines that already do the work (the AI Ark tab's pull, the
-- company pulls, the people runs), in the client's order, watches them and
-- adds up what came out. It does no paid work itself. Nothing makes or reads
-- these rows yet: the worker's step and the routes come with the next steps.
--
-- client_runs: one row per run.
--   trigger        run_now | scheduled | onboarding
--   mode           preview (plans every step, starts nothing) | live
--   status         open: queued, running, waiting, finishing (every paid step
--                  done, its rows and pushes still being worked);
--                  closed: done, stopped, error, cancelled, skipped
--   cycle_date     the batch day (UTC) the run is for or counts toward
--   requested_by   who clicked Run now; null when the worker made the run
--   note           the status in plain words; reason_code the same for code
--   settings       what the run started with: the client_runs and
--                  new_lead_batches values, and the versions of the client's
--                  rules and filters
--   budget         the money at the start: dollars, AI Ark's price per credit,
--                  credits, and their split over the paid steps
--   budget_credits / held_credits / used_credits: the run's AI Ark credits in
--                  all, held for steps going (each engine's worst case), and spent
--   usd_used       dollars where prices are known; totals: the counts, frozen
--                  when the run closes; open_issues: its open issue lines
-- client_run_steps: one line per step, in the client's order (position), with
--   the engine runs it started (engine, engine_ids, oldest first), other
--   records it points at (links), the preview's plan, its size, share of the
--   budget, credits held and used, counts, tries and second chances, why it
--   waits or stopped (reason_code, reason in plain words) and a short log.
-- client_run_issues: the needs-attention list, one line per run, step and
--   kind of problem: how many, who can fix it (you, our team or a vendor), the
--   plain reason, what to do and where (an app path, never a full URL), at
--   most 5 example ids (never a key or a URL), and whether it retries by itself.
--
-- One open run per client, one scheduled run per client per batch day and
-- mode, and one onboarding run per client and mode (unique indexes): a second
-- click finds the run already going, and a batch day or a client's first day
-- never starts two runs that would each count the same money.
--
-- enrich_rows.client_run_id: the client run whose engine wrote the row (a
-- company pull's companies, a people run's people). Nullable, no default and
-- no foreign key, so adding it changes the catalog only (enrich_rows is not
-- rewritten). Rows written outside a client run keep NULL. Its index is 156,
-- built CONCURRENTLY on its own.
--
-- enrich_settings 'client_runs', read by scripts/lib/client-runs/settings.mjs
-- (the money is new_lead_batches' (153), read through
-- scripts/lib/new-leads/settings.mjs, never copied here):
--   enabled        false: no run of any kind starts
--   triggers       run_now, scheduled, onboarding: each false
--   steps          people_aiark, people_linkedin, companies_aiark,
--                  companies_linkedin, companies_maps, decision_makers, push:
--                  each false (push is the push of the AI Ark tab pull's leads
--                  into the client's campaigns)
--   budget_split   40 / 30 / 30 per cent of the run's credits for people,
--                  companies and decision makers; pass_unused true: credits a
--                  step leaves pass to the steps after it
--   waves          runs_per_hour null: how many scheduled runs start their paid
--                  steps each hour; scheduled runs can't be switched on without it
--   time_limits    finishing_days 5, maps_days 3, onboarding_campaign_days 7,
--                  placement_wait_hours 3
--   second_chance  delays_minutes [60, 360] (two second chances), recheck_minutes 15
--   vendor_prices  findymail, prospeo, anymail_finder, enrichley, anyapi: null
--                  (dollars per paid unit, for the run page's dollar figures)
--
-- Server-only, like every new table since 148: RLS on, no policies, nothing
-- granted to anon or authenticated. Re-running this file changes nothing.
--
-- Back-out (writes; only while no code reads these):
--   DROP TABLE IF EXISTS client_run_issues, client_run_steps, client_runs;
--   ALTER TABLE enrich_rows DROP COLUMN IF EXISTS client_run_id;  (drop 156's index first)
--   DELETE FROM enrich_settings WHERE key = 'client_runs';

BEGIN;
-- enrich_rows is busy with the worker: wait at most 5 s for its lock rather
-- than queue every claim behind this transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.enrich_rows') IS NULL OR to_regclass('public.enrich_settings') IS NULL
     OR to_regprocedure('public.update_updated_at_column()') IS NULL THEN
    RAISE EXCEPTION '155 needs 001 (update_updated_at_column), 122 (enrich_rows) and 124 (enrich_settings) applied first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS client_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Plain text, no foreign key, as enrich_tables.client_tag: the sheet syncs delete tags.
  client_tag      text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''),
  trigger         text NOT NULL CHECK (trigger IN ('run_now', 'scheduled', 'onboarding')),
  mode            text NOT NULL CHECK (mode IN ('preview', 'live')),
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'waiting', 'finishing', 'done', 'stopped', 'error', 'cancelled', 'skipped')),
  cycle_date      date,
  requested_by    uuid,
  note            text,
  reason_code     text,
  stop_reason     text,
  last_error      text,
  settings        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  budget          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(budget) = 'object'),
  budget_credits  numeric CHECK (budget_credits IS NULL OR budget_credits >= 0),
  held_credits    numeric NOT NULL DEFAULT 0 CHECK (held_credits >= 0),
  used_credits    numeric NOT NULL DEFAULT 0 CHECK (used_credits >= 0),
  usd_used        numeric CHECK (usd_used IS NULL OR usd_used >= 0),
  totals          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(totals) = 'object'),
  open_issues     integer NOT NULL DEFAULT 0 CHECK (open_issues >= 0),
  next_check_at   timestamptz NOT NULL DEFAULT now(),
  tallied_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  paid_done_at    timestamptz,
  finished_at     timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_runs_scheduled_day CHECK (trigger <> 'scheduled' OR cycle_date IS NOT NULL),
  CONSTRAINT client_runs_closed_finished CHECK (status IN ('queued', 'running', 'waiting', 'finishing') OR finished_at IS NOT NULL)
);
-- A second click finds the run already going.
CREATE UNIQUE INDEX IF NOT EXISTS client_runs_one_open ON client_runs (client_tag)
  WHERE status IN ('queued', 'running', 'waiting', 'finishing');
-- One scheduled run per client per batch day (and mode: a preview of the day never blocks its live run).
CREATE UNIQUE INDEX IF NOT EXISTS client_runs_one_scheduled ON client_runs (client_tag, cycle_date, mode)
  WHERE trigger = 'scheduled';
-- One onboarding run per client (and mode).
CREATE UNIQUE INDEX IF NOT EXISTS client_runs_one_onboarding ON client_runs (client_tag, mode)
  WHERE trigger = 'onboarding';
CREATE INDEX IF NOT EXISTS client_runs_client_idx ON client_runs (client_tag, created_at DESC);
CREATE INDEX IF NOT EXISTS client_runs_due_idx ON client_runs (next_check_at)
  WHERE status IN ('queued', 'running', 'waiting', 'finishing');

CREATE TABLE IF NOT EXISTS client_run_steps (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id          uuid NOT NULL REFERENCES client_runs(id) ON DELETE CASCADE,
  step            text NOT NULL CHECK (step IN ('people_aiark', 'people_linkedin', 'companies_aiark', 'companies_linkedin',
                                                'companies_maps', 'decision_makers', 'general_emails', 'push')),
  position        smallint NOT NULL CHECK (position BETWEEN 1 AND 50),
  lane            smallint CHECK (lane IS NULL OR lane BETWEEN 1 AND 4),
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'waiting', 'running', 'done', 'skipped', 'stopped', 'error', 'needs_person', 'cancelled')),
  engine          text CHECK (engine IS NULL OR engine IN ('aiark_runs', 'aiark_company_runs', 'aiark_people_runs', 'enrich_sources', 'push_batches')),
  engine_ids      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(engine_ids) = 'array'),
  links           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(links) = 'object'),
  plan            jsonb CHECK (plan IS NULL OR jsonb_typeof(plan) = 'object'),
  size_requested  integer CHECK (size_requested IS NULL OR size_requested >= 0),
  budget_credits  numeric CHECK (budget_credits IS NULL OR budget_credits >= 0),
  credits_held    numeric NOT NULL DEFAULT 0 CHECK (credits_held >= 0),
  credits_used    numeric NOT NULL DEFAULT 0 CHECK (credits_used >= 0),
  usd_used        numeric CHECK (usd_used IS NULL OR usd_used >= 0),
  counts          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  attempts        smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  second_chances  smallint NOT NULL DEFAULT 0 CHECK (second_chances >= 0),
  next_try_at     timestamptz,
  reason_code     text,
  reason          text,
  last_error      text,
  log             jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(log) = 'array'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_run_steps_one UNIQUE (run_id, step)
);

CREATE TABLE IF NOT EXISTS client_run_issues (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id          uuid NOT NULL REFERENCES client_runs(id) ON DELETE CASCADE,
  client_tag      text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''),
  step            text CHECK (step IS NULL OR step IN ('people_aiark', 'people_linkedin', 'companies_aiark', 'companies_linkedin',
                                                       'companies_maps', 'decision_makers', 'general_emails', 'push')),
  code            text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  owner           text NOT NULL CHECK (owner IN ('you', 'our_team', 'vendor')),
  severity        text NOT NULL CHECK (severity IN ('blocking', 'partial', 'info')),
  count           integer NOT NULL DEFAULT 1 CHECK (count >= 0),
  samples         jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(samples) = 'array' AND jsonb_array_length(samples) <= 5),
  message         text NOT NULL,
  fix             text,
  fix_link        text CHECK (fix_link IS NULL OR fix_link ~ '^/[^/]'),
  auto_retry      boolean NOT NULL DEFAULT false,
  next_retry_at   timestamptz,
  rounds          smallint NOT NULL DEFAULT 0 CHECK (rounds >= 0),
  state           text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'retrying', 'fixed', 'ignored')),
  resolved_by     uuid,
  resolved_at     timestamptz,
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS client_run_issues_one ON client_run_issues (run_id, coalesce(step, ''), code);
-- The needs-attention list across clients.
CREATE INDEX IF NOT EXISTS client_run_issues_open_idx ON client_run_issues (state, owner, last_seen_at DESC);

DROP TRIGGER IF EXISTS trg_client_runs_updated_at ON client_runs;
CREATE TRIGGER trg_client_runs_updated_at BEFORE UPDATE ON client_runs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS trg_client_run_steps_updated_at ON client_run_steps;
CREATE TRIGGER trg_client_run_steps_updated_at BEFORE UPDATE ON client_run_steps
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Nullable, no default, no foreign key: a catalog change only, enrich_rows is not rewritten.
ALTER TABLE enrich_rows ADD COLUMN IF NOT EXISTS client_run_id uuid;

-- The switch and its settings: off.
INSERT INTO enrich_settings (key, value) VALUES
  ('client_runs', '{"enabled": false,
                    "triggers": {"run_now": false, "scheduled": false, "onboarding": false},
                    "steps": {"people_aiark": false, "people_linkedin": false, "companies_aiark": false, "companies_linkedin": false,
                              "companies_maps": false, "decision_makers": false, "push": false},
                    "budget_split": {"people": 40, "companies": 30, "decision_makers": 30},
                    "pass_unused": true,
                    "waves": {"runs_per_hour": null},
                    "time_limits": {"finishing_days": 5, "maps_days": 3, "onboarding_campaign_days": 7, "placement_wait_hours": 3},
                    "second_chance": {"delays_minutes": [60, 360], "recheck_minutes": 15},
                    "vendor_prices": {"findymail": null, "prospeo": null, "anymail_finder": null, "enrichley": null, "anyapi": null}}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Access: server-only.
ALTER TABLE client_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_run_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_run_issues ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON client_runs, client_run_steps, client_run_issues FROM anon, authenticated;
REVOKE ALL ON SEQUENCE client_run_steps_id_seq, client_run_issues_id_seq FROM anon, authenticated;

COMMENT ON TABLE client_runs IS 'Client runs: one row per run of a client''s steps (Run now, a batch day, onboarding), preview or live (155).';
COMMENT ON TABLE client_run_steps IS 'Client runs: one line per step of a run, with the engine runs it started, its counts and credits (155).';
COMMENT ON TABLE client_run_issues IS 'Client runs: the needs-attention list, one line per run, step and kind of problem (155).';
COMMENT ON COLUMN enrich_rows.client_run_id IS 'The client run whose engine wrote this row; NULL outside a client run (155).';

COMMIT;

NOTIFY pgrst, 'reload schema';
