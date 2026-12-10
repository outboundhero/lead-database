-- 150: bounce recovery — the bounced addresses read from each Bison install's
-- bounced folder, with what each bounce means for the address.
--
-- One row per (Bison install, lead address) that has bounced there: its latest
-- bounce, that bounce's verdict and evidence, and the address's class across
-- every install:
--   out      a "no such mailbox" (hard) bounce on any install, at any time.
--            The address stays out and is flagged in leads by a later step.
--   recheck  everything else (our sending side, a gateway, a group, a policy,
--            or no clear reason). Validated again; the valid ones come back
--            (client decisions 2026-08-06 and 2026-12-10).
-- Filled by scripts/bounce-recovery-load.mjs from bounce-folder-scan output,
-- later also by the daily job. A class only ever moves recheck -> out on its
-- own; the loader never turns an 'out' address back.
--
-- Deliberately one row per ADDRESS, not per bounce message: the raw messages
-- (2.9M+, several KB each) stay in the scan files, so this table stays a few
-- hundred MB on a database that is already over its plan's limits.
--
-- Server-only, like every new table since 148: RLS on, no policies, nothing
-- granted to anon or authenticated.

CREATE TABLE IF NOT EXISTS bounce_recovery (
  instance_url    text        NOT NULL,
  email           text        NOT NULL,
  bison_lead_id   bigint,
  last_reply_id   bigint      NOT NULL,
  last_bounced_at timestamptz NOT NULL,
  bounces         integer     NOT NULL DEFAULT 1,
  verdict         text        NOT NULL,
  evidence        text,
  campaign_id     bigint,
  sender_email_id bigint,
  bison_status    text,
  address_class   text        NOT NULL,
  loaded_at       timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_url, email),
  CONSTRAINT bounce_recovery_email_clean CHECK (email = lower(btrim(email)) AND email LIKE '_%@_%'),
  CONSTRAINT bounce_recovery_verdict CHECK (verdict IN ('sender', 'gateway', 'group', 'policy', 'hard', 'unknown')),
  CONSTRAINT bounce_recovery_class CHECK (address_class IN ('out', 'recheck')),
  CONSTRAINT bounce_recovery_hard_is_out CHECK (verdict <> 'hard' OR address_class = 'out'),
  CONSTRAINT bounce_recovery_bounces CHECK (bounces > 0),
  CONSTRAINT bounce_recovery_evidence_len CHECK (evidence IS NULL OR length(evidence) <= 200)
);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_email ON bounce_recovery (email);
CREATE INDEX IF NOT EXISTS idx_bounce_recovery_class ON bounce_recovery (address_class, instance_url);

-- Per install: the newest bounce read so far. The daily job continues above
-- it (Bison reply ids only grow). Only ever raised.
CREATE TABLE IF NOT EXISTS bounce_scan_state (
  instance_url  text        PRIMARY KEY,
  last_reply_id bigint      NOT NULL CHECK (last_reply_id >= 0),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE bounce_recovery   ENABLE ROW LEVEL SECURITY;
ALTER TABLE bounce_scan_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bounce_recovery, bounce_scan_state FROM anon, authenticated;

NOTIFY pgrst, 'reload schema';
