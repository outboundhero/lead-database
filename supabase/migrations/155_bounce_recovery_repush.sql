-- Bounce recovery: putting the recovered contacts back into their own client's
-- campaigns (scripts/bounce-recovery-repush.mjs).
--
-- After scripts/bounce-recovery-bison.mjs has cleared Bison's "bounced" mark on
-- a contact (bounce_recovery_bison, outcome 'reset'), no push brings it back to
-- its own client: pushes leave out leads already sent for the client. The
-- put-back step queues ordinary selected-ids push batches that send each such
-- contact into its client's OTHER open campaign of the same kind on the install
-- where it bounced, never into the campaign it bounced in.
--
-- bounce_recovery_repush   one row per reset contact the step looked at:
--                          the client, the campaign it bounced in (kept as it
--                          was when first looked at), the target campaign and
--                          the push batch, and where it stands:
--                            waiting  looked at again on every run
--                            queued   in a push batch now
--                            placed   the push put it in the target (read back)
--                            dropped  the push left it out (with the reason)
--                            skipped  never put back (with the reason)
--                          undone_at/undo_run_id once an undo took its run back
--                          (an undone row is never queued again).
--                          One row per (install, address); and one row per
--                          (client, lead) that is not 'skipped', so a contact
--                          reset on two installs goes back to its client once.
--                          A skipped row does not hold that place: a refusal
--                          tied to one install (not one of the client's saved
--                          installs, the other side) must not block the
--                          client's right install.
-- bounce_recovery_runs     two more kinds: repush and repush_undo (an undo
--                          names the run it undoes, like 'undo' and
--                          'bison_undo').
-- bison_campaign_removals  one more reason, bounce_repush: the undo takes a
--                          contact out of the campaign the step put it in
--                          (scripts/bison-campaign-removal-worker.mjs
--                          --reason=bounce_repush, after a live reply check).
--
-- Server-only, like 150, 151 and 154: RLS on, no policies, nothing granted.
-- Re-running it changes nothing.

CREATE TABLE IF NOT EXISTS bounce_recovery_repush (
  id                   bigserial   PRIMARY KEY,
  reset_id             bigint      NOT NULL REFERENCES bounce_recovery_bison (id),
  instance_url         text        NOT NULL,
  email                text        NOT NULL,
  lead_id              uuid,
  client_tag           text,
  bounced_campaign_id  text,
  target_campaign_id   text,
  target_campaign_name text,
  batch_id             uuid,
  status               text        NOT NULL CHECK (status IN ('waiting', 'queued', 'placed', 'dropped', 'skipped')),
  why                  text        CHECK (why IS NULL OR length(why) <= 300),
  run_id               bigint      NOT NULL REFERENCES bounce_recovery_runs (id),
  queued_at            timestamptz,
  settled_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  undone_at            timestamptz,
  undo_run_id          bigint      REFERENCES bounce_recovery_runs (id),
  CONSTRAINT bounce_recovery_repush_contact UNIQUE (instance_url, email),
  CONSTRAINT bounce_recovery_repush_undone CHECK ((undone_at IS NULL) = (undo_run_id IS NULL)),
  -- A row in a push names its client, lead, batch and target.
  CONSTRAINT bounce_recovery_repush_pushed CHECK (
    status NOT IN ('queued', 'placed') OR (batch_id IS NOT NULL AND target_campaign_id IS NOT NULL AND client_tag IS NOT NULL AND lead_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bounce_recovery_repush_client_lead
  ON bounce_recovery_repush (client_tag, lead_id) WHERE status <> 'skipped';
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_repush_status ON bounce_recovery_repush (status, instance_url);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_repush_batch ON bounce_recovery_repush (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_repush_reset ON bounce_recovery_repush (reset_id);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_repush_lead ON bounce_recovery_repush (lead_id) WHERE lead_id IS NOT NULL;

ALTER TABLE bounce_recovery_repush ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bounce_recovery_repush FROM anon, authenticated;
REVOKE ALL ON SEQUENCE bounce_recovery_repush_id_seq FROM anon, authenticated;

ALTER TABLE bounce_recovery_runs DROP CONSTRAINT IF EXISTS bounce_recovery_runs_kind_check;
ALTER TABLE bounce_recovery_runs ADD CONSTRAINT bounce_recovery_runs_kind_check
  CHECK (kind IN ('recheck', 'apply', 'undo', 'bison_reset', 'bison_undo', 'repush', 'repush_undo'));
ALTER TABLE bounce_recovery_runs DROP CONSTRAINT IF EXISTS bounce_recovery_runs_undo;
ALTER TABLE bounce_recovery_runs ADD CONSTRAINT bounce_recovery_runs_undo
  CHECK ((kind IN ('undo', 'bison_undo', 'repush_undo')) = (undo_of IS NOT NULL));

-- 126 left the reason check NOT VALID (the table holds millions of finished
-- misroute rows); it stays that way, with the new reason.
ALTER TABLE bison_campaign_removals DROP CONSTRAINT IF EXISTS bison_campaign_removals_reason_check;
ALTER TABLE bison_campaign_removals ADD CONSTRAINT bison_campaign_removals_reason_check
  CHECK (reason IN ('misroute', 'fit', 'bounce_repush')) NOT VALID;

NOTIFY pgrst, 'reload schema';
