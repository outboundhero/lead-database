-- 145: the 50K cap, step 2. Taking the excess out of campaigns over the cap,
-- and the record of every contact taken out (the refill, step 3, puts those
-- back first when a campaign has room).
--
-- Written only by scripts/campaign-cap-trim.mjs, which a person runs:
--   --dry-run      the plan: every campaign over the cap that can still send,
--                  planned (its excess) or skipped (why), with a look at its
--                  newest contacts. Removes nothing.
--   --confirm=<id> the real run, naming a plan: from each planned campaign it
--                  removes only contacts never emailed in that campaign, newest
--                  lead first, never more than the plan's excess and never more
--                  than the campaign's live excess.
--
-- Leads the push guard (step 1) held back are not recorded here: they stay
-- push_items 'skipped' with error 'campaign at the 50K cap', as ReplyRouter's
-- hard-reset import records its own (its 2ac16ff).
--
-- Server-only tables: RLS on with no policies, and no grants to the browser roles.
-- Additive only; nothing existing changes.

-- One plan (a dry run), and the real run that carries it out.
CREATE TABLE IF NOT EXISTS campaign_cap_trim_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cap_limit      integer NOT NULL CHECK (cap_limit > 0),
  scope          jsonb NOT NULL DEFAULT '{}'::jsonb,   -- the dry run's --tag / --instance / --campaign
  planned        integer NOT NULL DEFAULT 0,           -- campaigns planned
  planned_leads  integer NOT NULL DEFAULT 0,           -- contacts to take out, all planned campaigns
  reset_feed     boolean NOT NULL DEFAULT false,       -- ReplyRouter's hard-reset status was read for every client
  run_by         text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  confirmed_at   timestamptz,                          -- the first real run naming it
  confirmed_by   text,
  finished_at    timestamptz                           -- every campaign done, short or skipped
);

-- One row per campaign over the cap that the dry run saw.
CREATE TABLE IF NOT EXISTS campaign_cap_trims (
  id               bigserial PRIMARY KEY,
  run_id           uuid NOT NULL REFERENCES campaign_cap_trim_runs (id),
  instance_url     text NOT NULL,
  campaign_id      text NOT NULL,
  campaign_name    text,
  campaign_status  text,
  client_tag       text,                               -- upper-cased; null when the name names no client
  total_at_plan    integer NOT NULL,                   -- Bison's total_leads at the dry run
  emailed_at_plan  integer,                            -- total_leads_contacted at the dry run
  planned          integer NOT NULL DEFAULT 0 CHECK (planned >= 0),   -- the excess to take out (0 when skipped)
  status           text NOT NULL CHECK (status IN ('planned', 'skipped', 'running', 'stopped', 'done', 'short', 'failed')),
  why              text,                               -- skipped, stopped, short or failed: why
  sample           jsonb,                              -- the dry run's look at the newest contacts
  cursor_id        bigint,                             -- the walk carries on below this lead id
  removed          integer NOT NULL DEFAULT 0,
  gone             integer NOT NULL DEFAULT 0,         -- listed, then already out when removed (taken out by someone else)
  pages            integer NOT NULL DEFAULT 0,
  read_leads       integer NOT NULL DEFAULT 0,
  kept             jsonb NOT NULL DEFAULT '{}'::jsonb, -- contacts the walk left in, by why
  checks           jsonb,                              -- what Bison showed for removed contacts, after the first removal
  total_before     integer,                            -- the live count when the real run first started on it
  total_after      integer,                            -- the live count when it finished
  started_at       timestamptz,
  finished_at      timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, instance_url, campaign_id),
  CONSTRAINT campaign_cap_trims_within_plan CHECK (removed <= planned)
);
-- "Was this campaign trimmed in the last hour?" (Bison's count may still trail it).
CREATE INDEX IF NOT EXISTS campaign_cap_trims_campaign_idx
  ON campaign_cap_trims (instance_url, campaign_id, updated_at DESC);

-- Every contact the trim took out of a campaign. A row is written as
-- 'removing' BEFORE Bison is asked to remove it, and becomes 'waiting' once
-- Bison says it is out; a run that stopped between the two reads the contact
-- live and settles the row. Step 3 sets 'restored' or 'dropped'.
CREATE TABLE IF NOT EXISTS campaign_cap_backlog (
  id                 bigserial PRIMARY KEY,
  trim_id            bigint NOT NULL REFERENCES campaign_cap_trims (id),
  client_tag         text NOT NULL,                    -- upper-cased
  instance_url       text NOT NULL,
  campaign_id        text NOT NULL,
  bison_lead_id      bigint NOT NULL,                  -- the contact's id on that install
  email              text NOT NULL,                    -- as Bison spells it
  lead_id            uuid,                             -- ours (leads.email = lower(email)), null when we don't hold it; no foreign key, so deleting leads never reaches here
  reason             text NOT NULL DEFAULT 'trimmed' CHECK (reason IN ('trimmed')),
  status             text NOT NULL DEFAULT 'removing' CHECK (status IN ('removing', 'waiting', 'restored', 'dropped')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  removed_at         timestamptz,                      -- when Bison confirmed it out of the campaign
  restored_at        timestamptz,
  restored_batch_id  uuid,
  dropped_at         timestamptz,
  dropped_why        text
);
-- One open row per contact and campaign (a contact put back and trimmed again gets a new row).
CREATE UNIQUE INDEX IF NOT EXISTS campaign_cap_backlog_open_key
  ON campaign_cap_backlog (instance_url, campaign_id, bison_lead_id) WHERE status IN ('removing', 'waiting');
-- The refill: a campaign's waiting contacts, oldest first.
CREATE INDEX IF NOT EXISTS campaign_cap_backlog_waiting_idx
  ON campaign_cap_backlog (instance_url, campaign_id, id) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS campaign_cap_backlog_tag_idx
  ON campaign_cap_backlog (client_tag) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS campaign_cap_backlog_trim_idx
  ON campaign_cap_backlog (trim_id, status);

ALTER TABLE campaign_cap_trim_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_cap_trims ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_cap_backlog ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_cap_trim_runs, campaign_cap_trims, campaign_cap_backlog FROM anon, authenticated;

COMMENT ON TABLE campaign_cap_trim_runs IS '50K cap, step 2: a plan (dry run) of the trim, and the real run naming it (145).';
COMMENT ON TABLE campaign_cap_trims IS '50K cap, step 2: one campaign over the cap in a plan, and what the trim did to it (145).';
COMMENT ON TABLE campaign_cap_backlog IS '50K cap, step 2: contacts the trim took out of a campaign, for the refill to put back first (145).';
