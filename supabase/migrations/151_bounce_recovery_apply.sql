-- 151: bounce recovery — re-check and apply, with an undo.
--
-- bounce_recovery_runs     one row per run of scripts/bounce-recovery-recheck.mjs
--                          or scripts/bounce-recovery-apply.mjs (apply or undo):
--                          what it was asked to do and what it did.
-- bounce_recovery_changes  one row per lead the apply step changed, with the
--                          lead's bounce fields before and after, so a run can
--                          be undone lead by lead (an undo skips any lead whose
--                          fields changed again since).
-- enrich_settings 'bounce_recovery'
--                          the switch. Starts OFF: nothing is queued or changed
--                          until it is turned on (the dry runs work either way).
--
-- Server-only, like 150: RLS on, no policies, nothing granted.

CREATE TABLE IF NOT EXISTS bounce_recovery_runs (
  id          bigserial   PRIMARY KEY,
  kind        text        NOT NULL CHECK (kind IN ('recheck', 'apply', 'undo')),
  status      text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  undo_of     bigint      REFERENCES bounce_recovery_runs (id),
  settings    jsonb       NOT NULL DEFAULT '{}'::jsonb,
  counts      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT bounce_recovery_runs_undo CHECK ((kind = 'undo') = (undo_of IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS bounce_recovery_changes (
  id          bigserial   PRIMARY KEY,
  run_id      bigint      NOT NULL REFERENCES bounce_recovery_runs (id),
  lead_id     uuid        NOT NULL,
  email       text        NOT NULL,
  action      text        NOT NULL CHECK (action IN ('flag_out', 'restore')),
  before      jsonb       NOT NULL,
  after       jsonb       NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  undone_at   timestamptz,
  undo_run_id bigint      REFERENCES bounce_recovery_runs (id),
  CONSTRAINT bounce_recovery_changes_undone CHECK ((undone_at IS NULL) = (undo_run_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_changes_run ON bounce_recovery_changes (run_id);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_changes_lead ON bounce_recovery_changes (lead_id);

ALTER TABLE bounce_recovery_runs    ENABLE ROW LEVEL SECURITY;
ALTER TABLE bounce_recovery_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bounce_recovery_runs, bounce_recovery_changes FROM anon, authenticated;
REVOKE ALL ON SEQUENCE bounce_recovery_runs_id_seq, bounce_recovery_changes_id_seq FROM anon, authenticated;

-- The switch, OFF. Keys the scripts read (all optional):
--   enabled              master switch for every write (undo works regardless)
--   flag_out, restore    the two apply actions (default true once enabled)
--   recheck_priority     validation_queue priority for re-checks (default 2)
--   recheck_max_per_run  addresses queued per re-check run (default 20000)
INSERT INTO enrich_settings (key, value)
VALUES ('bounce_recovery', '{"enabled": false, "flag_out": true, "restore": true, "recheck_priority": 2, "recheck_max_per_run": 20000}'::jsonb)
ON CONFLICT (key) DO NOTHING;

NOTIFY pgrst, 'reload schema';
