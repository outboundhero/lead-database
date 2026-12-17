-- 166: Clay counts and adds, the record (C10 step 2): what a clay_runs row is
-- for, its size by what it is for, the one-open rules, and an index of the
-- records a count kept. Ships inert: nothing makes a count or an add yet, and
-- every clay_runs row there is, and every row the code writes today, is a
-- pull.
--
-- 166 is a placeholder number (164 and 165 are held by other work). At the
-- push, renumber the file, its messages, scripts/fixtures/migration-166.mjs
-- (its name too), the test that reads it (test-clay.mjs M6) and every "166"
-- in comments and CLAUDE.md to the next free number on main.
--
-- Apply after 158 (clay_runs, clay_client_records), in the SQL editor, before
-- the push.
--
-- Why. Clay can't count a search without reading it: every result it returns
-- counts against the workspace's search results, so a count costs what a pull
-- costs. C10 reads every match into our own list first (a count: no rows, no
-- enrichment), shows how many match and how many are new, and writes them as
-- rows only when a person presses Add, asking Clay nothing more (an add).
-- This file is the database's part of that. The count's settings
-- (clay_search.count) are not seeded: a missing key reads as its defaults
-- (scripts/lib/enrich/settings.mjs claySearchFrom).
--
-- What changes:
--
-- clay_runs.purpose (new)  text, not null, default 'pull':
--     pull    Find Companies or Find People from LinkedIn (Clay) as today:
--             reads Clay and writes rows (every row before 166 is one)
--     count   reads every match into clay_records and clay_client_records
--             (outcome 'counted') and writes no row, so no enrichment starts
--             (C10 step 3, the worker)
--     add     writes counted records as rows and asks Clay nothing (step 5)
-- clay_runs_size_requested_check  rebuilt from its live definition (158's 1 to
--     50,000) to 1 to 1,000,000: a count reads up to its ceiling
--     (clay_search.count.ceiling, 200,000 unless set, at most 1,000,000, the
--     most one Clay search returns), and an add writes up to what was counted.
-- clay_runs_pull_size_check (new)  a pull stays at 1 to 50,000, as
--     CLAY_SIZE_MAX keeps it in the code (scripts/lib/clay/start.mjs): only
--     counts and adds are widened.
-- clay_runs_one_open  rebuilt from its live definition (158's: one open row a
--     client and kind) to one open pull or count a client and kind. A count
--     and a pull of one kind share that slot: both read Clay for the same
--     table, and Clay's one loop makes one call at a time.
-- clay_runs_one_open_add (new)  one open add a client and kind, beside them,
--     so a long paced add never holds up the next count or pull.
-- clay_client_records_counted_idx (new)  (client_tag, kind, demo,
--     last_seen_at) of the records a count kept that no add has written yet
--     (outcome 'counted', row_id null): what an add takes, and what a later
--     pull takes first within clay_search.count.keep_days (step 6). 158's
--     outcome check already takes 'counted'; no row has it today.
--
-- The code until step 3: startClayPull still refuses a Start while any row
-- of the client and kind is open (it never reads purpose), the same rule
-- while every row is a pull; so the push of this step changes nothing with
-- or without 166.
--
-- Safety. One transaction, lock_timeout 5 s: the worker writes clay_runs and
-- clay_client_records (if it times out, run it again at a quiet moment). The
-- size check and the one-open index are rebuilt only from 158's live
-- definitions; already 166's, they are left as they are (a second run
-- changes nothing); any other shape stops the file with nothing changed. It
-- ends with a check of the end state that rolls everything back unless it
-- holds. No table is added, so the access rules are 158's (server-only).
--
-- Back-out (in one transaction: BEGIN; the lines below; COMMIT;). Only while
-- no code makes or reads a count or an add: the DO block refuses while any
-- clay_runs row is one. scripts/fixtures/migration-166.mjs back-out runs
-- exactly these lines on the local test database.
--   SET LOCAL lock_timeout = '5s';
--   DO $$ BEGIN IF EXISTS (SELECT 1 FROM clay_runs WHERE purpose <> 'pull') THEN
--     RAISE EXCEPTION '166 back-out: clay_runs holds a count or an add, so 166 stays'; END IF; END $$;
--   DROP INDEX IF EXISTS clay_client_records_counted_idx, clay_runs_one_open_add, clay_runs_one_open;
--   ALTER TABLE clay_runs DROP CONSTRAINT IF EXISTS clay_runs_pull_size_check, DROP CONSTRAINT IF EXISTS clay_runs_size_requested_check;
--   ALTER TABLE clay_runs ADD CONSTRAINT clay_runs_size_requested_check CHECK (size_requested BETWEEN 1 AND 50000);
--   ALTER TABLE clay_runs DROP COLUMN IF EXISTS purpose;
--   CREATE UNIQUE INDEX clay_runs_one_open ON clay_runs (client_tag, kind) WHERE status IN ('queued', 'running');

BEGIN;
-- clay_runs and clay_client_records are written by the worker: wait at most
-- 5 s for their locks rather than queue its writes behind this transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.clay_runs') IS NULL OR to_regclass('public.clay_client_records') IS NULL THEN
    RAISE EXCEPTION '166 needs 158 (Clay searches) applied first';
  END IF;
END $$;

-- ── What a row is for ───────────────────────────────────────────────────────
-- A constant default: every row there reads 'pull' with no rewrite of the table.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.clay_runs'::regclass AND attname = 'purpose' AND NOT attisdropped) THEN
    ALTER TABLE clay_runs ADD COLUMN purpose text NOT NULL DEFAULT 'pull';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.clay_runs'::regclass AND conname = 'clay_runs_purpose_check') THEN
    ALTER TABLE clay_runs ADD CONSTRAINT clay_runs_purpose_check CHECK (purpose IN ('pull', 'count', 'add'));
  END IF;
END $$;

-- ── The size by what a row is for, rebuilt from 158's live check ────────────

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.clay_runs'::regclass AND conname = 'clay_runs_size_requested_check';
  IF def = 'CHECK (((size_requested >= 1) AND (size_requested <= 50000)))' THEN
    ALTER TABLE clay_runs DROP CONSTRAINT clay_runs_size_requested_check;
    ALTER TABLE clay_runs ADD CONSTRAINT clay_runs_size_requested_check CHECK (size_requested BETWEEN 1 AND 1000000);
  ELSIF def IS DISTINCT FROM 'CHECK (((size_requested >= 1) AND (size_requested <= 1000000)))' THEN
    RAISE EXCEPTION '166: clay_runs_size_requested_check is neither 158''s (1 to 50,000) nor 166''s (1 to 1,000,000), so it is left alone: %',
      coalesce(def, 'missing');
  END IF;
  -- A pull keeps 158's 50,000 (CLAY_SIZE_MAX): only counts and adds are widened.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.clay_runs'::regclass AND conname = 'clay_runs_pull_size_check') THEN
    ALTER TABLE clay_runs ADD CONSTRAINT clay_runs_pull_size_check CHECK (purpose <> 'pull' OR size_requested <= 50000);
  END IF;
END $$;

-- ── One open pull or count a client and kind; one open add beside them ──────
-- An index's shape here: UNIQUE or not, its method, its columns and its WHERE,
-- as the catalogue gives them (no schema in it, so it reads the same wherever
-- the search path points).

DO $$
DECLARE
  def text;
BEGIN
  SELECT CASE WHEN i.indisunique THEN 'UNIQUE ' ELSE '' END || am.amname || ' ('
         || (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ', ' ORDER BY k) FROM generate_series(1, i.indnkeyatts) k)
         || ') WHERE ' || coalesce(pg_get_expr(i.indpred, i.indrelid), 'true')
    INTO def
    FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_am am ON am.oid = x.relam
   WHERE i.indexrelid = to_regclass('public.clay_runs_one_open') AND i.indrelid = 'public.clay_runs'::regclass;
  IF def = 'UNIQUE btree (client_tag, kind) WHERE (status = ANY (ARRAY[''queued''::text, ''running''::text]))' THEN
    DROP INDEX clay_runs_one_open;
    CREATE UNIQUE INDEX clay_runs_one_open ON clay_runs (client_tag, kind) WHERE status IN ('queued', 'running') AND purpose IN ('pull', 'count');
  ELSIF def IS DISTINCT FROM
        'UNIQUE btree (client_tag, kind) WHERE ((status = ANY (ARRAY[''queued''::text, ''running''::text])) AND (purpose = ANY (ARRAY[''pull''::text, ''count''::text])))' THEN
    RAISE EXCEPTION '166: clay_runs_one_open is neither 158''s (one open row a client and kind) nor 166''s (one open pull or count), so it is left alone: %',
      coalesce(def, 'missing');
  END IF;
  IF to_regclass('public.clay_runs_one_open_add') IS NULL THEN
    CREATE UNIQUE INDEX clay_runs_one_open_add ON clay_runs (client_tag, kind) WHERE status IN ('queued', 'running') AND purpose = 'add';
  END IF;
END $$;

-- ── The records a count kept that no add has written yet ────────────────────

DO $$
BEGIN
  IF to_regclass('public.clay_client_records_counted_idx') IS NULL THEN
    CREATE INDEX clay_client_records_counted_idx ON clay_client_records (client_tag, kind, demo, last_seen_at)
      WHERE outcome = 'counted' AND row_id IS NULL;
  END IF;
END $$;

COMMENT ON COLUMN clay_runs.purpose IS
  'What the row is for (166): pull (reads Clay, writes rows), count (reads every match into our own list, writes no row) or add (writes counted records as rows, asks Clay nothing).';
COMMENT ON INDEX clay_runs_one_open IS 'One open pull or count a client and kind (158, narrowed by 166 to pulls and counts).';
COMMENT ON INDEX clay_runs_one_open_add IS 'One open add a client and kind, beside its pull or count (166).';
COMMENT ON INDEX clay_client_records_counted_idx IS 'The records a count kept that no add has written yet, by client and age (166).';

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
  def text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
         || ' DEFAULT ' || coalesce(pg_get_expr(d.adbin, d.adrelid), 'none')
    INTO def
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public.clay_runs'::regclass AND a.attname = 'purpose' AND NOT a.attisdropped;
  IF def IS DISTINCT FROM 'text NOT NULL DEFAULT ''pull''::text' THEN
    RAISE EXCEPTION '166: clay_runs.purpose should be text, not null, default ''pull'': %', coalesce(def, 'missing');
  END IF;
  SELECT string_agg(x.name || ' is ' || coalesce(c.def, 'missing'), '; ') INTO bad
    FROM (VALUES
            ('clay_runs_purpose_check', 'CHECK ((purpose = ANY (ARRAY[''pull''::text, ''count''::text, ''add''::text])))'),
            ('clay_runs_size_requested_check', 'CHECK (((size_requested >= 1) AND (size_requested <= 1000000)))'),
            ('clay_runs_pull_size_check', 'CHECK (((purpose <> ''pull''::text) OR (size_requested <= 50000)))')) AS x(name, want)
    LEFT JOIN LATERAL (SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
                        WHERE conrelid = 'public.clay_runs'::regclass AND conname = x.name AND contype = 'c' AND convalidated) c ON true
   WHERE c.def IS DISTINCT FROM x.want;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '166: clay_runs'' checks are not 166''s: %', bad;
  END IF;
  SELECT string_agg(x.name || ' is ' || coalesce(s.shape, 'missing'), '; ') INTO bad
    FROM (VALUES
            ('clay_runs_one_open', 'clay_runs',
             'UNIQUE btree (client_tag, kind) WHERE ((status = ANY (ARRAY[''queued''::text, ''running''::text])) AND (purpose = ANY (ARRAY[''pull''::text, ''count''::text])))'),
            ('clay_runs_one_open_add', 'clay_runs',
             'UNIQUE btree (client_tag, kind) WHERE ((status = ANY (ARRAY[''queued''::text, ''running''::text])) AND (purpose = ''add''::text))'),
            ('clay_client_records_counted_idx', 'clay_client_records',
             'btree (client_tag, kind, demo, last_seen_at) WHERE ((outcome = ''counted''::text) AND (row_id IS NULL))')) AS x(name, tbl, want)
    LEFT JOIN LATERAL (
      SELECT CASE WHEN i.indisunique THEN 'UNIQUE ' ELSE '' END || am.amname || ' ('
             || (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ', ' ORDER BY k) FROM generate_series(1, i.indnkeyatts) k)
             || ') WHERE ' || coalesce(pg_get_expr(i.indpred, i.indrelid), 'true') AS shape
        FROM pg_index i JOIN pg_class ix ON ix.oid = i.indexrelid JOIN pg_am am ON am.oid = ix.relam
       WHERE i.indexrelid = to_regclass('public.' || x.name) AND i.indrelid = to_regclass('public.' || x.tbl) AND i.indisvalid) s ON true
   WHERE s.shape IS DISTINCT FROM x.want;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '166: the indexes are not 166''s: %', bad;
  END IF;
  -- Still server-only (158's rules): the new column grants nothing to anon or authenticated.
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c
   WHERE c.oid IN ('public.clay_runs'::regclass, 'public.clay_client_records'::regclass)
     AND (NOT c.relrowsecurity
          OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
          OR has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '166: not server-only: %', bad;
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
