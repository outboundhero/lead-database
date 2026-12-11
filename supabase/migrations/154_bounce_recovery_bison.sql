-- 154: bounce recovery — clearing Bison's own "bounced" mark, with an undo.
--
-- Bison keeps a contact "bounced" on the install where it bounced and loads it
-- into no campaign there while that holds. For an address that bounced only
-- because of our sending side or the lead's filter (not 'out') and that our
-- checker now says is valid, scripts/bounce-recovery-bison.mjs sets the contact
-- to "unverified" on that install (PATCH /api/leads/{id}/update-status, tried
-- live on one contact per install 2026-12-10). The campaign it bounced in keeps
-- its own "bounced" row, so it is never emailed there again.
--
-- bounce_recovery_bison  one row per contact the step looked at: the outcome
--                        (reset, skipped, gone, failed), Bison's status before
--                        and after, a note; undone_at/undo_run_id once an undo
--                        has set it to "unsubscribed" (Bison can't set
--                        "bounced" back, and loads no unsubscribed contact).
-- bounce_recovery_runs   two more kinds: bison_reset and bison_undo (an undo
--                        names the run it undoes, like 'undo').
--
-- Server-only, like 150 and 151: RLS on, no policies, nothing granted.
-- Re-running it changes nothing.

CREATE TABLE IF NOT EXISTS bounce_recovery_bison (
  id            bigserial   PRIMARY KEY,
  run_id        bigint      NOT NULL REFERENCES bounce_recovery_runs (id),
  instance_url  text        NOT NULL,
  bison_lead_id bigint      NOT NULL,
  email         text        NOT NULL,
  outcome       text        NOT NULL CHECK (outcome IN ('reset', 'skipped', 'gone', 'failed')),
  status_before text,
  status_after  text,
  note          text        CHECK (note IS NULL OR length(note) <= 300),
  changed_at    timestamptz NOT NULL DEFAULT now(),
  undone_at     timestamptz,
  undo_run_id   bigint      REFERENCES bounce_recovery_runs (id),
  CONSTRAINT bounce_recovery_bison_undone CHECK ((undone_at IS NULL) = (undo_run_id IS NULL)),
  CONSTRAINT bounce_recovery_bison_undo_only_reset CHECK (undone_at IS NULL OR outcome = 'reset')
);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_bison_run ON bounce_recovery_bison (run_id);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_bison_contact ON bounce_recovery_bison (instance_url, bison_lead_id);

ALTER TABLE bounce_recovery_bison ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bounce_recovery_bison FROM anon, authenticated;
REVOKE ALL ON SEQUENCE bounce_recovery_bison_id_seq FROM anon, authenticated;

ALTER TABLE bounce_recovery_runs DROP CONSTRAINT IF EXISTS bounce_recovery_runs_kind_check;
ALTER TABLE bounce_recovery_runs ADD CONSTRAINT bounce_recovery_runs_kind_check
  CHECK (kind IN ('recheck', 'apply', 'undo', 'bison_reset', 'bison_undo'));
ALTER TABLE bounce_recovery_runs DROP CONSTRAINT IF EXISTS bounce_recovery_runs_undo;
ALTER TABLE bounce_recovery_runs ADD CONSTRAINT bounce_recovery_runs_undo
  CHECK ((kind IN ('undo', 'bison_undo')) = (undo_of IS NOT NULL));

NOTIFY pgrst, 'reload schema';
