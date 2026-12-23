-- 173: the keep-out list (the number is pending confirmation: to renumber,
-- rename this file and change "migration 173" in scripts/lib/keep-out.mjs,
-- scripts/push-worker.mjs and CLAUDE.md's section "The keep-out list").
--
-- WHY. A contact taken out of a client's campaign could be put straight back
-- by any of our push paths: an ordinary filtered push of the client (it holds
-- no 'sent' item for the client), a selected-ids push, includeAlreadyPushed, a
-- push with no client tag or another client's tag that names the client's
-- campaign, a retry, the refill putting a hold back, the swap, the bounce
-- re-push. Push history cannot say "never again", so the list says it, and
-- every push path reads it.
--
-- client_keep_out: one row per address a client's campaigns must never take
-- again (scope 'client', the default), or one campaign must never take again
-- (scope 'campaign', with that campaign's install and id). Per client: a row
-- for one client never stops another client's push. Read by
--   - the push worker, per target, before any Bison call for the lead,
--     whatever the batch's source, client tag (or none) and options
--     (scripts/push-worker.mjs, scripts/lib/keep-out.mjs keepOutVerdict);
--   - the worker's gather of a client's batch, and every selection that picks
--     leads for a client before the push: the refill (held leads, trimmed or
--     swapped contacts, new leads), the swap's waiting new leads, the share
--     step's decide (outcome 'kept_out') and settle, the bounce re-push,
--     queue-repush, promotion and client runs;
--   - the synchronous push route (POST /api/bison/push).
-- A missing table is never read as "no rows": with this file not applied, the
-- push worker runs no push and gathers no client's batch (so apply it BEFORE
-- deploying that code).
--
-- Rows are written by scripts/client-keep-out-add.mjs (a dry run unless
-- --apply), or by hand, each with the user's go. client_tag is upper case and
-- trimmed, email lower case and trimmed, neither holding any white space (the
-- characters JavaScript's trim() and \s know, so the push worker's lookup and
-- the statements' lower(btrim()) agree on every row), instance_url a bare
-- domain in lower case, campaign_id Bison's numeric id. A row is lifted by
-- deleting it.
--
-- lead_shares.outcome takes 'kept_out' too: the share step's reason for a
-- fitting lead the receiver keeps out (scripts/lib/share/decide.mjs). The
-- check is dropped and added again, wider, NOT VALID (every row already
-- passes the narrower one; nothing is scanned), as 126 and 155 widened theirs.
-- Only 134's check is replaced: a check that lists other outcomes (widened by
-- another change), or a second check listing outcomes, stops the whole file
-- before anything is applied (the guard below), rather than being
-- narrowed or left beside the new one. Before applying, read (read-only):
--   SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
--    WHERE conrelid = 'public.lead_shares'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ 'outcome' ORDER BY conname;
--   expected: lead_shares_outcome_check holding exactly 134's nine outcomes ('shared', 'own_topup', 'filtered_inbox',
--   'already_sent', 'in_flight', 'already_shared', 'already_tagged', 'same_install', 'also_fits'), and 134's four
--   rules between columns (lead_shares_check, _check1, _check2, _check3), none of which lists the outcomes.
--
-- Additive: one new table, server-only as 145, 155 and 160 (RLS on, no
-- policies, nothing granted to anon or authenticated), and the wider check.
-- Nothing else changes. Re-running it changes nothing.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS client_keep_out (
  id            bigserial PRIMARY KEY,
  -- No white space anywhere: the class is JavaScript's \s exactly (what trim() strips), whatever the database's locale.
  client_tag    text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''
                                     AND client_tag !~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'),
  email         text NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''
                                     AND email !~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'),
  instance_url  text CHECK (instance_url IS NULL OR (instance_url = lower(btrim(instance_url)) AND instance_url <> ''
                                                   AND instance_url !~ '^https?://' AND strpos(instance_url, '/') = 0)),
  campaign_id   text CHECK (campaign_id IS NULL OR campaign_id ~ '^[0-9]+$'),
  scope         text NOT NULL DEFAULT 'client' CHECK (scope IN ('client', 'campaign')),
  reason        text NOT NULL CHECK (btrim(reason) <> ''),
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text,
  -- A campaign's row names the campaign; a client's row may keep the campaign it came from, as a record.
  CONSTRAINT client_keep_out_campaign_named CHECK (scope <> 'campaign' OR (instance_url IS NOT NULL AND campaign_id IS NOT NULL))
);

-- No duplicates: one row per client and address (scope 'client'), one per client, address and campaign (scope 'campaign').
-- The selections' NOT EXISTS (client_tag = $tag AND email = $address AND scope = 'client') reads the first.
CREATE UNIQUE INDEX IF NOT EXISTS client_keep_out_client_key
  ON client_keep_out (client_tag, email) WHERE scope = 'client';
CREATE UNIQUE INDEX IF NOT EXISTS client_keep_out_campaign_key
  ON client_keep_out (client_tag, email, instance_url, campaign_id) WHERE scope = 'campaign';
-- The push worker's read, once a cycle: every row of the addresses it claimed, any client, any scope.
CREATE INDEX IF NOT EXISTS client_keep_out_email_idx
  ON client_keep_out (email);

ALTER TABLE client_keep_out ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON client_keep_out FROM anon, authenticated;
REVOKE ALL ON SEQUENCE client_keep_out_id_seq FROM anon, authenticated;

COMMENT ON TABLE client_keep_out IS
  'The keep-out list (173): addresses a client''s campaigns (scope client) or one campaign (scope campaign) must never take again; read by every push path.';
COMMENT ON COLUMN client_keep_out.scope IS 'client: every campaign of client_tag; campaign: only (instance_url, campaign_id) (173)';

-- 134's check (or this file's, on a re-run) and no other check listing the outcomes, else nothing is applied.
DO $$
DECLARE
  v134 text[] := ARRAY['shared', 'own_topup', 'filtered_inbox', 'already_sent', 'in_flight',
                       'already_shared', 'already_tagged', 'same_install', 'also_fits'];
  v173 text[] := v134 || ARRAY['kept_out'];
  def text;
  vals text[];
  extra text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.lead_shares'::regclass AND contype = 'c' AND conname = 'lead_shares_outcome_check';
  SELECT coalesce(array_agg(DISTINCT m[1]), '{}') INTO vals FROM regexp_matches(coalesce(def, ''), '''([^'']*)''', 'g') AS m;
  IF def IS NULL OR NOT ((vals @> v134 AND vals <@ v134) OR (vals @> v173 AND vals <@ v173)) THEN
    RAISE EXCEPTION '173: lead_shares_outcome_check is neither 134''s nine outcomes nor 173''s ten (%): nothing applied', coalesce(def, 'missing');
  END IF;
  SELECT string_agg(conname, ', ' ORDER BY conname) INTO extra FROM pg_constraint
   WHERE conrelid = 'public.lead_shares'::regclass AND contype = 'c' AND conname <> 'lead_shares_outcome_check'
     AND pg_get_constraintdef(oid) ~ '^CHECK \(+outcome (= ANY|IN) ';
  IF extra IS NOT NULL THEN
    RAISE EXCEPTION '173: another check lists lead_shares.outcome (%): nothing applied', extra;
  END IF;
END
$$;

ALTER TABLE lead_shares DROP CONSTRAINT IF EXISTS lead_shares_outcome_check;
ALTER TABLE lead_shares ADD CONSTRAINT lead_shares_outcome_check
  CHECK (outcome IN ('shared', 'own_topup', 'filtered_inbox', 'already_sent', 'in_flight',
                     'already_shared', 'already_tagged', 'same_install', 'also_fits', 'kept_out')) NOT VALID;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-only checks after applying (paste and run on their own), each with its expected answer:
--   SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'client_keep_out' ORDER BY ordinal_position;
--                                                       -- id, client_tag, email, instance_url, campaign_id, scope, reason, note, created_at, created_by
--   SELECT indexrelid::regclass FROM pg_index WHERE indrelid = 'public.client_keep_out'::regclass ORDER BY 1;
--                                                       -- client_keep_out_pkey, client_keep_out_client_key, client_keep_out_campaign_key, client_keep_out_email_idx
--   SELECT relrowsecurity, has_table_privilege('anon', 'public.client_keep_out', 'SELECT') OR has_table_privilege('authenticated', 'public.client_keep_out', 'SELECT')
--     FROM pg_class WHERE oid = 'public.client_keep_out'::regclass;            -- true, false
--   SELECT array_agg(DISTINCT m[1] ORDER BY m[1]) FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']*)''', 'g') AS m
--    WHERE c.conrelid = 'public.lead_shares'::regclass AND c.conname = 'lead_shares_outcome_check';
--                                                       -- the ten: 134's nine and kept_out, nothing else
--   SELECT conname FROM pg_constraint WHERE conrelid = 'public.lead_shares'::regclass AND contype = 'c'
--      AND conname <> 'lead_shares_outcome_check' AND pg_get_constraintdef(oid) ~ '^CHECK \(+outcome (= ANY|IN) ';
--                                                       -- no row: no other check lists the outcomes
--   SELECT count(*) FROM client_keep_out;                                      -- 0 until the data step
--
-- Back-out (a write; the CODE FIRST: every service runs the commit before this one again, since a worker of this
-- code with the table gone runs no push at all). Then, in one transaction:
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DELETE FROM lead_shares WHERE outcome = 'kept_out' AND applied_at IS NULL;  -- decisions only: a kept_out row is never applied
--   ALTER TABLE lead_shares DROP CONSTRAINT IF EXISTS lead_shares_outcome_check;
--   ALTER TABLE lead_shares ADD CONSTRAINT lead_shares_outcome_check
--     CHECK (outcome IN ('shared', 'own_topup', 'filtered_inbox', 'already_sent', 'in_flight',
--                        'already_shared', 'already_tagged', 'same_install', 'also_fits')) NOT VALID;
--   DROP TABLE IF EXISTS client_keep_out;
--   COMMIT;
-- The rows go with the table: copy them first (SELECT * FROM client_keep_out) if they may be wanted again.
