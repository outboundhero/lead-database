-- 199 (a placeholder number: renumber it, and every "199" that means it, at
-- push time): the 50K cap, step 2b. The swap: when new leads wait at the cap
-- for a full campaign, never-emailed reused contacts are taken out of it to
-- make room, and the waiting new leads are queued into it.
--
-- Written only by scripts/campaign-cap-trim.mjs --swap (rules in
-- scripts/lib/campaign-swap.mjs): a daily Railway cron ("campaign-swap",
-- --swap --auto) and a person's --swap --dry-run / --confirm / --swap-undo.
-- A swap is recorded in the trim's own tables (145), so the trim and the swap
-- share their walk, their record of every contact taken out, and the refill
-- (146) puts both back:
--   campaign_cap_trim_runs  kind 'swap' (a trim stays 'trim'); settings, the
--                           switch as the run read it; undone_at/undone_by
--                           once --swap-undo took the run back.
--   campaign_cap_trims      per campaign of a swap run: waiting_new (new leads
--                           waiting for it), in_flight (new leads already on
--                           their way), queued and batch_ids (the push batch
--                           of new leads it queued), and placed / held_again /
--                           refused once that batch is finished.
--   campaign_cap_backlog    reason 'swapped' beside 'trimmed'. trim_id stays
--                           NOT NULL: a swapped contact points at its swap
--                           run's campaign row. An index for "put back into
--                           this campaign lately" (the swap never takes those).
--   enrich_settings         campaign_swap, seeded OFF with the limits (5,000
--                           a campaign, 20,000 a UTC day), an empty leave_out
--                           list (the hard-reset clients go in by hand: tags
--                           live in the database only), new_days 30 and
--                           placed_days 14. An existing row is left as it is.
--
-- Nothing changes on push_items, push_batches or leads. The three tables were
-- server-only from 145/146 and stay so (RLS on, no policies, nothing granted
-- to anon or authenticated), re-stated here. Re-running it changes nothing.
-- Every table it touches held 0 rows in production on 2026-12-14, so the new
-- checks validate at once.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.campaign_cap_backlog') IS NULL OR to_regclass('public.campaign_refill_runs') IS NULL
     OR to_regclass('public.enrich_settings') IS NULL THEN
    RAISE EXCEPTION '199 needs 124 (enrich_settings), 145 (campaign_cap_backlog) and 146 (campaign_refill_runs) applied first';
  END IF;
END $$;

ALTER TABLE campaign_cap_trim_runs ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'trim';
ALTER TABLE campaign_cap_trim_runs DROP CONSTRAINT IF EXISTS campaign_cap_trim_runs_kind_check;
ALTER TABLE campaign_cap_trim_runs ADD CONSTRAINT campaign_cap_trim_runs_kind_check CHECK (kind IN ('trim', 'swap'));
ALTER TABLE campaign_cap_trim_runs ADD COLUMN IF NOT EXISTS settings jsonb;
ALTER TABLE campaign_cap_trim_runs ADD COLUMN IF NOT EXISTS undone_at timestamptz;
ALTER TABLE campaign_cap_trim_runs ADD COLUMN IF NOT EXISTS undone_by text;

ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS waiting_new integer;
ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS in_flight integer;
ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS queued integer NOT NULL DEFAULT 0;
ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS batch_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS placed integer;
ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS held_again integer;
ALTER TABLE campaign_cap_trims ADD COLUMN IF NOT EXISTS refused integer;

ALTER TABLE campaign_cap_backlog DROP CONSTRAINT IF EXISTS campaign_cap_backlog_reason_check;
ALTER TABLE campaign_cap_backlog ADD CONSTRAINT campaign_cap_backlog_reason_check CHECK (reason IN ('trimmed', 'swapped'));
-- "Put back into this campaign in the last 30 days?", one probe per contact the swap reads.
CREATE INDEX IF NOT EXISTS campaign_cap_backlog_restored_idx
  ON campaign_cap_backlog (instance_url, campaign_id, bison_lead_id) WHERE status = 'restored';

INSERT INTO enrich_settings (key, value)
VALUES ('campaign_swap', '{"enabled": false, "max_per_campaign": 5000, "max_per_day": 20000, "leave_out": [], "new_days": 30, "placed_days": 14}'::jsonb)
ON CONFLICT (key) DO NOTHING;

ALTER TABLE campaign_cap_trim_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_cap_trims ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_cap_backlog ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_cap_trim_runs, campaign_cap_trims, campaign_cap_backlog FROM anon, authenticated;
REVOKE ALL ON SEQUENCE campaign_cap_trims_id_seq, campaign_cap_backlog_id_seq FROM anon, authenticated;

COMMENT ON COLUMN campaign_cap_trim_runs.kind IS 'trim (step 2) or swap (step 2b: room for new leads waiting at the cap) (199)';
COMMENT ON COLUMN campaign_cap_trims.waiting_new IS 'a swap: new leads waiting at the cap for this campaign, after every check a push makes (199)';
COMMENT ON COLUMN campaign_cap_trims.batch_ids IS 'a swap: the push batch of new leads it queued into the room it made (199)';
COMMENT ON COLUMN campaign_cap_backlog.reason IS 'trimmed (the trim took it out over the cap) or swapped (the swap took it out for a new lead) (145, 199)';

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-only checks after applying (paste and run on their own), each with its expected answer:
--   SELECT column_name FROM information_schema.columns WHERE table_schema = 'public'
--      AND ((table_name = 'campaign_cap_trim_runs' AND column_name IN ('kind', 'settings', 'undone_at', 'undone_by'))
--        OR (table_name = 'campaign_cap_trims' AND column_name IN ('waiting_new', 'in_flight', 'queued', 'batch_ids', 'placed', 'held_again', 'refused')));
--                                                                                       -- 11 rows
--   SELECT pg_get_constraintdef(oid), convalidated FROM pg_constraint WHERE conname = 'campaign_cap_backlog_reason_check';
--                                                                                       -- CHECK (reason IN ('trimmed','swapped')), true
--   SELECT indexrelid::regclass FROM pg_index WHERE indexrelid = 'public.campaign_cap_backlog_restored_idx'::regclass;   -- one row
--   SELECT value->'enabled' FROM enrich_settings WHERE key = 'campaign_swap';           -- false
--   SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('campaign_cap_trim_runs', 'campaign_cap_trims', 'campaign_cap_backlog');
--                                                                                       -- RLS true on all three
--
-- Back-out (a write; only before any swap ran: it drops what swaps recorded):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DELETE FROM enrich_settings WHERE key = 'campaign_swap';
--   DROP INDEX IF EXISTS campaign_cap_backlog_restored_idx;
--   ALTER TABLE campaign_cap_backlog DROP CONSTRAINT IF EXISTS campaign_cap_backlog_reason_check;
--   ALTER TABLE campaign_cap_backlog ADD CONSTRAINT campaign_cap_backlog_reason_check CHECK (reason IN ('trimmed'));
--   ALTER TABLE campaign_cap_trims DROP COLUMN IF EXISTS refused, DROP COLUMN IF EXISTS held_again, DROP COLUMN IF EXISTS placed,
--     DROP COLUMN IF EXISTS batch_ids, DROP COLUMN IF EXISTS queued, DROP COLUMN IF EXISTS in_flight, DROP COLUMN IF EXISTS waiting_new;
--   ALTER TABLE campaign_cap_trim_runs DROP CONSTRAINT IF EXISTS campaign_cap_trim_runs_kind_check;
--   ALTER TABLE campaign_cap_trim_runs DROP COLUMN IF EXISTS undone_by, DROP COLUMN IF EXISTS undone_at, DROP COLUMN IF EXISTS settings,
--     DROP COLUMN IF EXISTS kind;
--   COMMIT;
