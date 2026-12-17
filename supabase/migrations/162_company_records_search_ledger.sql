-- 162 (PLACEHOLDER NUMBER: renumber at push): one company key for C6 and C7.
-- C6 marks a later Companies row of the same company "Duplicate of row N",
-- and it makes no paid step; C7 records every paid general-email search
-- against the company, so a company is not searched again for 90 days.
-- Inside each client a company is its cleaned name plus its city and state
-- (scripts/lib/enrich/company-key.mjs); nothing is matched across clients.
--
-- Before the push: check the next free number on main and in production
-- (to_regclass of the five tables below), renumber this file and every
-- mention of 162, and tell the parallel session. Apply it in the SQL editor
-- BEFORE the enrich-worker upload and the push: the new worker writes these
-- tables. Needs 122, 124 and 125 (enrich_rows, enrich_settings,
-- enrich_companies, enrich_contacts).
--
-- What it adds (five small server-only tables, all empty, and two columns):
--
-- enrich_company_records (C6): each company's own row, one per company key
--   inside a client. The "Duplicate of" step claims a key in one atomic
--   statement (INSERT ... ON CONFLICT); a later row of the key is its
--   duplicate. A row that passes the client's rules takes over from one that
--   doesn't, and a row takes over from one deleted or stopped in error.
--   client_tag   upper case, trimmed (no foreign key, as enrich_tables.client_tag)
--   key          n1|<name>|<ST>|<city>, s1|<site>|<ST>|<city> or ns1|<name>|<site>,
--                with |r<row id> after a reviewer's split; COLLATE "C", so a
--                range scan of the primary key finds a name's rule-1 keys
--   row_id       the own row (enrich_rows.id; no foreign key: a gone row is
--                taken over)
--   passes       whether the own row passes the client's rules
--   claimed_at   when the own row claimed the key (ties broken by row_id)
--
-- enrich_company_duplicates (C6, the takeover fix): one row per duplicate,
--   the key it is a duplicate under, so that when the key's own row stops
--   passing, gives the key up (an office or name change), is deleted or is
--   parked in error, the key's next duplicate is queued again and the company
--   is never left with no worked or listed row, whichever row the worker
--   claims first.
--   row_id         the duplicate (enrich_rows.id; no foreign key)
--   client_tag, key  as above
--   holder_row_id  the own row it was marked under (it can be stale: a sweep
--                  compares it with enrich_company_records)
--   passes         whether the duplicate passes the client's rules (a passing
--                  one is queued first)
--   marked_at      when it was marked
--   recheck_at     set while it is being worked when its own row changed: it
--                  is queued again once it is not running
--
-- enrich_company_splits (C6 and C7, a reviewer's remedy): "not the same
--   company". row_id 0 splits the whole key (every row is its own company);
--   a row id takes that row out of the key's group. A split row keys as
--   <key>|r<row id>. The claim, the backfill and C7 read it through
--   companyKeyOf, so none of them merges what a reviewer split. key is the
--   key before the split. Added and removed, never edited in place.
--
-- enrich_search_ledger (C7): when a company's general email was last
--   searched (C#31, C#32), and what came back, per column. Always written,
--   whatever the days setting or the duplicates switch.
--   kind         'general_email'
--   key          the company key, or r1|<row key>|<ST>|<city>|<site> for a
--                row with none (C7's record only, never a C6 match)
--   searched_at  the newest search of either column
--   answers      per column: { status, value, display, at, found, row_id, ... }
--   reuses       how many times a row took the recorded answer
--
-- enrich_shared_sites: the domains more than 3 different cleaned company
--   names use, over every client's Companies rows (counted in JS by
--   scripts/lib/enrich/company-key-lists.mjs refreshSharedSites, which the
--   worker runs daily and the backfill and the seed run first). Such a
--   domain never makes a key. Until the first refresh stamps enrich_settings
--   'shared_sites', no website makes a key at all.
--
-- enrich_companies.duplicate_of: the own row a duplicate is marked under
--   (null for every other row). Nullable, no default: a catalog-only change
--   on a table the worker writes constantly, so it comes LAST, under a 3 s
--   lock wait of its own; its lock is held only until the COMMIT right after
--   the end check. If the wait times out, nothing is changed: run the file
--   again at a quiet moment. No index: enrich_company_duplicates is what is
--   looked up.
--
-- enrich_contacts.moved_from (C6, build stage 10: contacts follow the
--   company's own row): a General or People row's summary found under a row
--   marked "Duplicate of row N" is listed under row N, the company's own row
--   (company_row_id), and moved_from is the row it was found under; null for
--   every contact under the row it was found under. The worker's projections
--   and the backfill's --apply and --undo read it to move a contact back
--   exactly. Nullable, no default (catalog only), no foreign key (like
--   duplicate_of), with a partial index of the moved contacts (about 6,500
--   after the backfill: building it reads the 230k-row table once). Both come
--   last too, under the same 3 s lock wait, held only to the COMMIT; a second
--   run skips them and takes no lock on enrich_contacts.
--
-- Settings, each written only when missing (a value already there is kept):
--   company_pipeline.duplicates           {"enabled": false, "tags": []}: the
--     duplicate check, off, for no client. On for a client (enabled, and the
--     tag listed), the "Duplicate of" step claims its companies, the engine
--     stops paid steps on its duplicates, and C7 lets another row of a
--     company take its recorded answer. flagOn 'company_duplicates'; the SQL
--     twin is fn_enrich_switch_value_on(value -> 'duplicates', tag) (129).
--   company_pipeline.general_search_days  90: the days a company's general
--     email is not searched again (0 to 3650; 0: never skipped, still
--     recorded).
--   company_pipeline.bulk_write_limit_gib 118: the bulk scripts' writes (the
--     backfill's --apply and --undo, the seed's --apply, the recompile's
--     --apply) refuse to start while pg_database_size + pg_wal is at or over
--     this many GiB (118: the line agreed with the database session once the
--     disk grew to 135 GB, 2026-12-17); their dry runs always work.
--
-- Server-only, like every new table since 148: RLS on, no policies, nothing
-- granted to anon or authenticated (tables, and any sequence they own:
-- none). Safe to run twice: a second run changes nothing and takes no lock
-- on enrich_companies or enrich_contacts. It ends with a check that rolls
-- everything back unless the end state holds.
--
-- Size (estimates): enrich_company_records about 500k rows (about 100 MB
-- with its indexes) once every worked row is claimed; enrich_search_ledger
-- about 130k rows (about 50 MB) after the seed; enrich_company_duplicates
-- about 20k rows; enrich_shared_sites about 8k; enrich_company_splits a
-- handful; enrich_contacts.moved_from set on about 6,500 contacts.
--
-- Back-out (writes; only while no code reads these). First every moved
-- contact goes back under the row it was found under (the backfill's --undo
-- does it; the first statement does it for any left), then the rest:
--   UPDATE enrich_contacts SET company_row_id = moved_from, moved_from = NULL
--    WHERE moved_from IS NOT NULL AND EXISTS (SELECT 1 FROM enrich_rows r WHERE r.id = moved_from);
--   ALTER TABLE enrich_contacts DROP COLUMN IF EXISTS moved_from;   -- its index goes with it
--   DROP TABLE IF EXISTS enrich_company_records, enrich_company_duplicates, enrich_company_splits,
--                        enrich_search_ledger, enrich_shared_sites;
--   ALTER TABLE enrich_companies DROP COLUMN IF EXISTS duplicate_of;
--   UPDATE enrich_settings SET value = value - 'duplicates' - 'general_search_days' - 'bulk_write_limit_gib'
--    WHERE key = 'company_pipeline';
--   DELETE FROM enrich_settings WHERE key = 'shared_sites';

BEGIN;
-- enrich_settings is read by every worker and written by the settings sheet:
-- wait at most 5 s for a lock rather than queue behind this transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.enrich_rows') IS NULL OR to_regclass('public.enrich_settings') IS NULL
     OR to_regclass('public.enrich_companies') IS NULL OR to_regclass('public.enrich_contacts') IS NULL THEN
    RAISE EXCEPTION '162 needs 122, 124 and 125 (enrich_rows, enrich_settings, enrich_companies, enrich_contacts) applied first';
  END IF;
END $$;

-- ── C6: each company's own row, and its duplicates ──────────────────────────

CREATE TABLE IF NOT EXISTS enrich_company_records (
  client_tag  text NOT NULL CHECK (client_tag <> '' AND client_tag = upper(btrim(client_tag)) AND length(client_tag) <= 64),
  key         text COLLATE "C" NOT NULL CHECK (key ~ '^(n1|s1|ns1)\|.' AND length(key) <= 600),
  row_id      bigint NOT NULL CHECK (row_id > 0),   -- the own row (enrich_rows.id); no foreign key: a gone row is taken over
  passes      boolean NOT NULL DEFAULT false,
  claimed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_tag, key)
);
-- The keys a row holds (a row gives up the ones it no longer has).
CREATE INDEX IF NOT EXISTS enrich_company_records_row_idx ON enrich_company_records (row_id);

CREATE TABLE IF NOT EXISTS enrich_company_duplicates (
  row_id         bigint PRIMARY KEY CHECK (row_id > 0),        -- the duplicate (enrich_rows.id); no foreign key
  client_tag     text NOT NULL CHECK (client_tag <> '' AND client_tag = upper(btrim(client_tag)) AND length(client_tag) <= 64),
  key            text COLLATE "C" NOT NULL CHECK (key ~ '^(n1|s1|ns1)\|.' AND length(key) <= 600),
  holder_row_id  bigint NOT NULL CHECK (holder_row_id > 0),   -- the own row it was marked under
  passes         boolean NOT NULL DEFAULT false,
  marked_at      timestamptz NOT NULL DEFAULT now(),
  recheck_at     timestamptz,                                  -- queue it again once it is not running
  CONSTRAINT enrich_company_duplicates_not_own CHECK (row_id <> holder_row_id)
);
-- A key's duplicates (the next one is queued again when the own row changes).
CREATE INDEX IF NOT EXISTS enrich_company_duplicates_key_idx ON enrich_company_duplicates (client_tag, key);

-- ── C6 and C7: a reviewer's "not the same company" ──────────────────────────

CREATE TABLE IF NOT EXISTS enrich_company_splits (
  client_tag  text NOT NULL CHECK (client_tag <> '' AND client_tag = upper(btrim(client_tag)) AND length(client_tag) <= 64),
  -- The key before the split: never one that already ends in a split (|r<row id>).
  key         text COLLATE "C" NOT NULL CHECK (key ~ '^(n1|s1|ns1)\|.' AND key !~ '\|r[0-9]+$' AND length(key) <= 600),
  row_id      bigint NOT NULL DEFAULT 0 CHECK (row_id >= 0),   -- 0: every row of the key is its own company
  note        text CHECK (note IS NULL OR length(note) <= 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_tag, key, row_id)
);

-- ── C7: when a company's general email was last searched ────────────────────

CREATE TABLE IF NOT EXISTS enrich_search_ledger (
  kind        text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{0,39}$'),   -- 'general_email'
  client_tag  text NOT NULL CHECK (client_tag <> '' AND client_tag = upper(btrim(client_tag)) AND length(client_tag) <= 64),
  key         text COLLATE "C" NOT NULL CHECK (key ~ '^(n1|s1|ns1|r1)\|.' AND length(key) <= 800),
  searched_at timestamptz NOT NULL,
  answers     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(answers) = 'object'),
  reuses      integer NOT NULL DEFAULT 0 CHECK (reuses >= 0),
  PRIMARY KEY (kind, client_tag, key)
);
-- The daily pruning of old answers.
CREATE INDEX IF NOT EXISTS enrich_search_ledger_searched_idx ON enrich_search_ledger (searched_at);

-- ── The domains more than 3 different names use ─────────────────────────────

CREATE TABLE IF NOT EXISTS enrich_shared_sites (
  domain       text PRIMARY KEY CHECK (domain <> '' AND domain = lower(domain) AND length(domain) <= 253),
  names        integer NOT NULL CHECK (names > 3),
  refreshed_at timestamptz NOT NULL DEFAULT now()
);

-- ── The settings, each only when missing ────────────────────────────────────

UPDATE enrich_settings SET value = value || '{"duplicates": {"enabled": false, "tags": []}}'::jsonb
 WHERE key = 'company_pipeline' AND jsonb_typeof(value) = 'object' AND NOT (value ? 'duplicates');
UPDATE enrich_settings SET value = value || '{"general_search_days": 90}'::jsonb
 WHERE key = 'company_pipeline' AND jsonb_typeof(value) = 'object' AND NOT (value ? 'general_search_days');
UPDATE enrich_settings SET value = value || '{"bulk_write_limit_gib": 118}'::jsonb
 WHERE key = 'company_pipeline' AND jsonb_typeof(value) = 'object' AND NOT (value ? 'bulk_write_limit_gib');

-- ── Access: server-only ─────────────────────────────────────────────────────

-- RLS switched on once (a second run takes no lock for it).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['enrich_company_records', 'enrich_company_duplicates', 'enrich_company_splits', 'enrich_search_ledger',
                           'enrich_shared_sites'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON enrich_company_records, enrich_company_duplicates, enrich_company_splits, enrich_search_ledger, enrich_shared_sites
  FROM anon, authenticated;
-- Any sequence these tables own (none today: their keys are natural keys), revoked too.
DO $$
DECLARE
  s regclass;
BEGIN
  FOR s IN
    SELECT c.oid::regclass FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
     WHERE c.relkind = 'S'
       AND d.refobjid IN ('public.enrich_company_records'::regclass, 'public.enrich_company_duplicates'::regclass,
                          'public.enrich_company_splits'::regclass, 'public.enrich_search_ledger'::regclass,
                          'public.enrich_shared_sites'::regclass)
  LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon, authenticated', s);
  END LOOP;
END $$;

COMMENT ON TABLE enrich_company_records IS
  'C6: each company''s own row, one per company key (cleaned name, city and state) inside a client; later rows of the key are its duplicates (162).';
COMMENT ON TABLE enrich_company_duplicates IS
  'C6: the rows marked as duplicates, with the key and own row they are under, so a change of the own row queues them again (162).';
COMMENT ON TABLE enrich_company_splits IS
  'C6 and C7: a reviewer''s "not the same company": a key split for every row (row_id 0) or one row taken out of it (162).';
COMMENT ON TABLE enrich_search_ledger IS
  'C7: when each company''s general email was last searched, inside a client, and what each search answered (162).';
COMMENT ON TABLE enrich_shared_sites IS
  'The domains more than 3 different company names use, over every client: never a key of the company key (162).';

-- ── enrich_companies.duplicate_of, last: its lock is held only to the COMMIT ─

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_companies'::regclass AND attname = 'duplicate_of' AND NOT attisdropped) THEN
    -- Nullable with no default: a catalog-only change. Wait at most 3 s for the lock; past it, nothing is changed.
    PERFORM set_config('lock_timeout', '3s', true);
    ALTER TABLE enrich_companies ADD COLUMN duplicate_of bigint;
    COMMENT ON COLUMN enrich_companies.duplicate_of IS
      'C6: the company''s own row this row is a duplicate of (enrich_rows.id; no foreign key), or null (162).';
  END IF;
END $$;

-- ── enrich_contacts.moved_from and its index, last too (C6, build stage 10) ─

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_contacts'::regclass AND attname = 'moved_from' AND NOT attisdropped) THEN
    -- Nullable with no default: a catalog-only change. Wait at most 3 s for the lock; past it, nothing is changed.
    PERFORM set_config('lock_timeout', '3s', true);
    ALTER TABLE enrich_contacts ADD COLUMN moved_from bigint;
    COMMENT ON COLUMN enrich_contacts.moved_from IS
      'C6 (stage 10): the row this contact was found under, a duplicate, when it is listed under that company''s own row (company_row_id); null otherwise (162).';
  END IF;
  -- The moved contacts only (a few thousand), for the projections and --undo. Built under the column's lock when it is
  -- new: one read of the table.
  IF to_regclass('public.enrich_contacts_moved_from_idx') IS NULL THEN
    PERFORM set_config('lock_timeout', '3s', true);
    CREATE INDEX enrich_contacts_moved_from_idx ON enrich_contacts (moved_from) WHERE moved_from IS NOT NULL;
  END IF;
END $$;

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
  cp jsonb;
  tables constant text[] := ARRAY['enrich_company_records', 'enrich_company_duplicates', 'enrich_company_splits', 'enrich_search_ledger',
                                  'enrich_shared_sites'];
BEGIN
  SELECT string_agg(t, ', ') INTO bad FROM unnest(tables) t WHERE to_regclass('public.' || t) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '162: missing tables: %', bad;
  END IF;
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c
   WHERE c.oid IN (SELECT ('public.' || t)::regclass FROM unnest(tables) t)
     AND (NOT c.relrowsecurity
          OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
          OR has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '162: not server-only: %', bad;
  END IF;
  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
    FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
   WHERE c.relkind = 'S' AND d.refobjid IN (SELECT ('public.' || t)::regclass FROM unnest(tables) t)
     AND (has_sequence_privilege('anon', c.oid, 'USAGE,SELECT,UPDATE') OR has_sequence_privilege('authenticated', c.oid, 'USAGE,SELECT,UPDATE'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '162: sequences open to anon or authenticated: %', bad;
  END IF;
  SELECT string_agg(i, ', ') INTO bad
    FROM unnest(ARRAY['enrich_company_records_pkey', 'enrich_company_records_row_idx', 'enrich_company_duplicates_pkey',
                      'enrich_company_duplicates_key_idx', 'enrich_company_splits_pkey', 'enrich_search_ledger_pkey',
                      'enrich_search_ledger_searched_idx', 'enrich_shared_sites_pkey', 'enrich_contacts_moved_from_idx']) i
   WHERE to_regclass('public.' || i) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '162: missing indexes: %', bad;
  END IF;
  -- The keys sort in the C collation (the no-city lookup's range scan depends on it).
  SELECT string_agg(a.attrelid::regclass::text, ', ') INTO bad FROM pg_attribute a
   WHERE a.attrelid IN ('public.enrich_company_records'::regclass, 'public.enrich_company_duplicates'::regclass,
                        'public.enrich_company_splits'::regclass, 'public.enrich_search_ledger'::regclass)
     AND a.attname = 'key' AND NOT a.attisdropped
     AND a.attcollation IS DISTINCT FROM (SELECT oid FROM pg_collation WHERE collname = 'C' AND collnamespace = 'pg_catalog'::regnamespace);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '162: key is not COLLATE "C" in %', bad;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_companies'::regclass AND attname = 'duplicate_of'
                    AND NOT attisdropped AND NOT attnotnull AND atttypid = 'bigint'::regtype AND NOT atthasdef) THEN
    RAISE EXCEPTION '162: enrich_companies.duplicate_of is missing, or not a nullable bigint with no default';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_contacts'::regclass AND attname = 'moved_from'
                    AND NOT attisdropped AND NOT attnotnull AND atttypid = 'bigint'::regtype AND NOT atthasdef) THEN
    RAISE EXCEPTION '162: enrich_contacts.moved_from is missing, or not a nullable bigint with no default';
  END IF;
  -- The settings: present on the company_pipeline row (when there is one; a missing row reads as the defaults).
  SELECT value INTO cp FROM enrich_settings WHERE key = 'company_pipeline';
  IF cp IS NOT NULL AND jsonb_typeof(cp) = 'object'
     AND NOT (cp ? 'duplicates' AND cp ? 'general_search_days' AND cp ? 'bulk_write_limit_gib') THEN
    RAISE EXCEPTION '162: company_pipeline lacks duplicates, general_search_days or bulk_write_limit_gib';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
