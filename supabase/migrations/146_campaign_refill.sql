-- 146: the 50K cap, step 3. The refill on the 1st and 15th: each client's
-- live main campaigns are topped up to the cap, with the contacts the trim
-- took out first, then the leads a push held back at the cap, then (when
-- switched on) new leads.
--
-- Written only by scripts/campaign-refill.mjs (a daily Railway cron; a cycle
-- runs on its day, or the first run after it, and carries on the next day if
-- cut off). Shipped OFF: enrich_settings.campaign_refill = {"enabled": true}
-- turns it on (no row = off); {"new_leads": true} adds new leads. It queues
-- ordinary push batches (push_options.source 'refill'), so the push worker
-- still checks every lead: the client's rules, never-contact, ReplyRouter's
-- lists, the fit gate and the cap itself.
--
-- Server-only tables: RLS on with no policies, and no grants to the browser roles.
-- Additive only; the one change to an existing table is a wider status list
-- on campaign_cap_backlog (145), which no production row uses yet.

-- A trimmed contact queued back into a campaign: 'queued' until its push
-- item says sent (restored), held at the cap again (waiting) or refused (dropped).
ALTER TABLE campaign_cap_backlog ADD COLUMN IF NOT EXISTS refill_batch_id uuid;
ALTER TABLE campaign_cap_backlog ADD COLUMN IF NOT EXISTS queued_at timestamptz;
ALTER TABLE campaign_cap_backlog DROP CONSTRAINT IF EXISTS campaign_cap_backlog_status_check;
ALTER TABLE campaign_cap_backlog ADD CONSTRAINT campaign_cap_backlog_status_check
  CHECK (status IN ('removing', 'waiting', 'queued', 'restored', 'dropped'));
-- 'queued' is still open (one row per contact and campaign): the unique key covers it.
DROP INDEX IF EXISTS campaign_cap_backlog_open_key;
CREATE UNIQUE INDEX IF NOT EXISTS campaign_cap_backlog_open_key
  ON campaign_cap_backlog (instance_url, campaign_id, bison_lead_id) WHERE status IN ('removing', 'waiting', 'queued');
CREATE INDEX IF NOT EXISTS campaign_cap_backlog_queued_idx
  ON campaign_cap_backlog (refill_batch_id) WHERE status = 'queued';

-- One refill: a cycle's live run (one per cycle day), or a preview (queues nothing).
CREATE TABLE IF NOT EXISTS campaign_refill_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_date   date NOT NULL,                       -- the 1st or 15th (UTC) it is for
  mode         text NOT NULL CHECK (mode IN ('live', 'preview')),
  settings     jsonb NOT NULL DEFAULT '{}'::jsonb,  -- the switch as it was read
  cap_limit    integer NOT NULL CHECK (cap_limit > 0),
  run_by       text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,                         -- every campaign settled for the cycle (or the next cycle began)
  note         text
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_refill_runs_cycle_key ON campaign_refill_runs (cycle_date) WHERE mode = 'live';

-- What one run did (or would do) for one client and campaign. A client left
-- out as a whole has one line with no campaign.
CREATE TABLE IF NOT EXISTS campaign_refill_lines (
  id             bigserial PRIMARY KEY,
  run_id         uuid NOT NULL REFERENCES campaign_refill_runs (id),
  client_tag     text NOT NULL,
  instance_url   text,
  campaign_id    text,
  campaign_name  text,
  side           text,                                -- b2b | b2c
  bucket         text,                                -- seg | outlook | default
  total          integer,                             -- Bison's total_leads
  in_flight      integer,                             -- leads already on their way to it in open pushes
  room           integer,                             -- the cap minus both
  trimmed        integer NOT NULL DEFAULT 0,          -- contacts the trim took out, put back
  held           integer NOT NULL DEFAULT 0,          -- leads a push held at the cap, put back
  new_leads      integer NOT NULL DEFAULT 0,
  waiting        jsonb NOT NULL DEFAULT '{}'::jsonb,  -- left for a later cycle, by why
  batch_ids      uuid[] NOT NULL DEFAULT '{}',
  status         text NOT NULL CHECK (status IN ('queued', 'full', 'nothing', 'busy', 'skipped', 'failed')),
  why            text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_refill_lines_key
  ON campaign_refill_lines (run_id, client_tag, coalesce(instance_url, ''), coalesce(campaign_id, ''));

ALTER TABLE campaign_refill_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_refill_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_refill_runs, campaign_refill_lines FROM anon, authenticated;

COMMENT ON TABLE campaign_refill_runs IS '50K cap, step 3: one refill of the campaigns under the cap (a cycle''s live run, or a preview) (146).';
COMMENT ON TABLE campaign_refill_lines IS '50K cap, step 3: what one refill did, or would do, for one client and campaign (146).';
