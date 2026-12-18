-- 168: the onboarding categories for the places feed (G4, the Gmaps
-- session's C12): each client's "Target industries" answer as the
-- taxonomy's families, and which lead_categories rows are such families.
--
-- 168 is a placeholder number (166 is C10's, 167 is C8's). At the push,
-- renumber the file, its messages, scripts/fixtures/migration-168.mjs (its
-- name too), the tests that read it and every "168" in comments and
-- CLAUDE.md to the next free number on main.
--
-- Why. The places feed (GET /api/targeting/places) tells gmaps-ui each
-- client's places and terms; from this deploy it also sends the categories
-- the client asked for on the onboarding sheet. The targeting sync's Pass B
-- already maps the sheet's answers to lead_categories names, but keeps only
-- the exclude side (it lands in exclude_industries); the include side is
-- stored here. The feed sends only the names that are a family on a
-- "Category:" tab of the taxonomy sheet, which the taxonomy sync marks on
-- lead_categories; other rows there stay unmarked and are never sent. Not in
-- include_industries: the Rules dialog copies that into include_terms when
-- include_terms is empty, and include_terms is the company pipeline's
-- inclusion filter (client_inclusions).
--
-- What it adds (no data: every client reads "not parsed" and every category
-- unmarked until the code of the same deploy writes them):
--
-- client_targeting.target_categories  jsonb, nullable, no default. NULL: no
--   include pass yet (the feed sends not_parsed). The targeting sync writes
--   it by a statement of its own that never moves updated_at (the version
--   the database backfill, the top-up, AI Ark and the Location editor go by):
--     {"status": "ok" | "no_answer" | "pending",
--      "categories": [lead_categories names as spelled at parse time, sorted],
--      "text": the target answer the list was made from, or null,
--      "exclusion": the exclusion answer at that time ("" for a non-answer),
--      "at": when it was written (ISO), "model": the model, or null}
--   ok         the last successful pass's list; a later failed pass, or a
--              target answer that becomes a non-answer, keeps it
--   no_answer  the target cell has never held a real answer
--   pending    tried and failed with nothing stored before: the sync tries
--              again, and the feed sends not_parsed as for NULL
-- client_targeting_target_categories_check  NULL, or an object with one of
--   those statuses and a categories array. Nothing finer: the feed checks
--   the names itself, and a refused value would roll back the sync run's
--   whole write. IS TRUE because a missing key reads NULL, which a CHECK
--   lets through.
-- lead_categories.on_category_tab  boolean, not null, default false: the row
--   was a family on a "Category:" tab of the taxonomy sheet at the taxonomy
--   sync's last good read (as 132's client_tags.on_groups_tab for the Groups
--   tab). The feed sends only marked names, in their current spelling.
-- lead_categories.category_tab_read_at  timestamptz, null: when the taxonomy
--   sync last marked the row (null: never).
-- lead_categories_category_tab_lower_key  unique on lower(name) over the
--   marked rows: one family per name in any case, so the case-insensitive
--   lookups of the sync and the feed have one answer. Unmarked rows may
--   still differ only by case. A tiny table (36 rows): built in place, no
--   CONCURRENTLY.
--
-- Safety. One transaction, lock_timeout 5 s, statement_timeout 60 s.
-- client_targeting is read by the feed and the workers and written by the
-- targeting sync; lead_categories is read by Pass B, the categorize worker
-- and the Leads filter bar. Each change is catalogue-only (the CHECK reads
-- about 240 rows, all NULL; the index about 36, none marked), and each
-- table's lock is held only to the COMMIT, client_targeting first (the order
-- the feed reads them in). If a lock wait times out, nothing changed: run it
-- again. Safe to run twice: each object is made only when missing, so a
-- second run changes nothing and takes no lock beyond a read's (its end
-- check only reads the catalogue and counts rows). It ends with a check that
-- rolls everything back unless the end state holds. No row is written and no
-- updated_at moves.
--
-- Access. client_targeting stays server-only (148): the end check refuses
-- any privilege of anon or authenticated on it, the new column included. A
-- database 148 never ran on (its "read client_targeting" policy still there,
-- as on the local test database) gets a note instead: closing the table is
-- 148's work. lead_categories keeps 148's SELECT for signed-in sessions (the
-- filter bar reads it in the browser), so they can read the two new columns
-- too: a yes/no and a time.
--
-- Apply in the SQL editor BEFORE the push. The code of the same deploy reads
-- these when they are there and runs as before when they are not. Needs 048
-- (lead_categories), 064, 067 and 078 (client_targeting) and 139
-- (client_targeting.locations_locked).
--
-- Read-only checks after applying (paste and run on their own), each with its expected answer:
--   SELECT count(*) AS clients, count(target_categories) AS with_categories FROM client_targeting;   -- with_categories 0
--   SELECT max(updated_at) FROM client_targeting;                                     -- as read before applying
--   SELECT count(*) AS categories, count(*) FILTER (WHERE on_category_tab) AS marked FROM lead_categories;   -- marked 0
--   SELECT convalidated FROM pg_constraint WHERE conname = 'client_targeting_target_categories_check';   -- true
--   SELECT pg_get_indexdef('public.lead_categories_category_tab_lower_key'::regclass);   -- ... (lower(name)) WHERE on_category_tab
--
-- Back-out (a write, with a go; only once no running code reads or writes
-- these). It drops the stored lists and the marks: a later 168 starts again
-- from NULL and unmarked. client_targeting first, as when applying.
-- scripts/fixtures/migration-168.mjs back-out runs exactly these lines on
-- the local test database.
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   ALTER TABLE client_targeting DROP CONSTRAINT IF EXISTS client_targeting_target_categories_check;
--   ALTER TABLE client_targeting DROP COLUMN IF EXISTS target_categories;
--   DROP INDEX IF EXISTS lead_categories_category_tab_lower_key;
--   ALTER TABLE lead_categories DROP COLUMN IF EXISTS category_tab_read_at;
--   ALTER TABLE lead_categories DROP COLUMN IF EXISTS on_category_tab;
--   COMMIT;
--   NOTIFY pgrst, 'reload schema';

BEGIN;
-- client_targeting is read by the feed and the workers, lead_categories by
-- Pass B, the categorize worker and the filter bar: wait at most 5 s for a
-- lock rather than queue them behind this transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.client_targeting') IS NULL OR to_regclass('public.lead_categories') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.client_targeting')
                       AND attname = 'locations_locked' AND NOT attisdropped) THEN
    RAISE EXCEPTION '168 needs 048, 064, 067, 078 and 139 applied first';
  END IF;
END $$;

-- ── client_targeting.target_categories and its check ────────────────────────
-- Each made only when missing, so a second run takes no lock on the table.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.client_targeting'::regclass
                    AND attname = 'target_categories' AND NOT attisdropped) THEN
    -- Nullable with no default: a catalogue-only change (no row is rewritten).
    ALTER TABLE client_targeting ADD COLUMN target_categories jsonb;
    COMMENT ON COLUMN client_targeting.target_categories IS
      'The client''s target industries as lead_categories names, from the targeting sync''s include pass: {status ok|no_answer|pending, categories, text, exclusion, at, model}; NULL: no include pass yet. The places feed sends it (168).';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.client_targeting'::regclass
                    AND conname = 'client_targeting_target_categories_check') THEN
    -- Checked over every row at once (all NULL when the column is new).
    -- IS TRUE: a missing status or categories key reads NULL, and a CHECK lets NULL through.
    ALTER TABLE client_targeting ADD CONSTRAINT client_targeting_target_categories_check
      CHECK (target_categories IS NULL
             OR (jsonb_typeof(target_categories) = 'object'
                 AND target_categories ->> 'status' IN ('ok', 'no_answer', 'pending')
                 AND jsonb_typeof(target_categories -> 'categories') = 'array') IS TRUE);
    COMMENT ON CONSTRAINT client_targeting_target_categories_check ON client_targeting IS
      'target_categories is NULL, or an object with status ok, no_answer or pending and a categories array (168).';
  END IF;
END $$;

-- ── lead_categories: the "Category:" tab marker and its index ───────────────

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.lead_categories'::regclass
                    AND attname = 'on_category_tab' AND NOT attisdropped) THEN
    -- A constant default: every row reads false with no rewrite of the table.
    ALTER TABLE lead_categories ADD COLUMN on_category_tab boolean NOT NULL DEFAULT false;
    COMMENT ON COLUMN lead_categories.on_category_tab IS
      'Was this row a family on a "Category:" tab of the taxonomy sheet at the taxonomy sync''s last good read; the places feed sends only such names (168).';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.lead_categories'::regclass
                    AND attname = 'category_tab_read_at' AND NOT attisdropped) THEN
    ALTER TABLE lead_categories ADD COLUMN category_tab_read_at timestamptz;
    COMMENT ON COLUMN lead_categories.category_tab_read_at IS
      'When the taxonomy sync last found this row on a "Category:" tab and marked it; null if never (168).';
  END IF;
  -- One marked family per name in any case. No row is marked when the column is new, so it cannot fail then.
  IF to_regclass('public.lead_categories_category_tab_lower_key') IS NULL THEN
    CREATE UNIQUE INDEX lead_categories_category_tab_lower_key ON lead_categories (lower(name)) WHERE on_category_tab;
    COMMENT ON INDEX lead_categories_category_tab_lower_key IS
      'One family on a "Category:" tab per name, in any case: the sync and the feed look names up case-insensitively (168).';
  END IF;
END $$;

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
  def text;
  ct record;
  lc record;
BEGIN
  -- The three columns: type, nullability and default.
  SELECT string_agg(x.tbl || '.' || x.col || ' is ' || coalesce(c.def, 'missing'), '; ') INTO bad
    FROM (VALUES ('client_targeting', 'target_categories', 'jsonb DEFAULT none'),
                 ('lead_categories', 'on_category_tab', 'boolean NOT NULL DEFAULT false'),
                 ('lead_categories', 'category_tab_read_at', 'timestamp with time zone DEFAULT none')) AS x(tbl, col, want)
    LEFT JOIN LATERAL (
      SELECT format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
             || ' DEFAULT ' || coalesce(pg_get_expr(d.adbin, d.adrelid), 'none') AS def
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = ('public.' || x.tbl)::regclass AND a.attname = x.col AND NOT a.attisdropped) c ON true
   WHERE c.def IS DISTINCT FROM x.want;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '168: the columns are not 168''s: %', bad;
  END IF;
  -- The check, as written above and validated.
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.client_targeting'::regclass AND conname = 'client_targeting_target_categories_check'
     AND contype = 'c' AND convalidated;
  IF def IS DISTINCT FROM
     'CHECK (((target_categories IS NULL) OR (((jsonb_typeof(target_categories) = ''object''::text) AND ((target_categories ->> ''status''::text) = ANY (ARRAY[''ok''::text, ''no_answer''::text, ''pending''::text])) AND (jsonb_typeof((target_categories -> ''categories''::text)) = ''array''::text)) IS TRUE)))' THEN
    RAISE EXCEPTION '168: client_targeting_target_categories_check is missing, not validated or not 168''s: %', coalesce(def, 'missing or not validated');
  END IF;
  -- The index: unique, valid, lower(name) of the marked rows only.
  SELECT CASE WHEN i.indisunique THEN 'UNIQUE ' ELSE '' END || am.amname || ' ('
         || (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ', ' ORDER BY k) FROM generate_series(1, i.indnkeyatts) k)
         || ') WHERE ' || coalesce(pg_get_expr(i.indpred, i.indrelid), 'true')
    INTO def
    FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_am am ON am.oid = x.relam
   WHERE i.indexrelid = to_regclass('public.lead_categories_category_tab_lower_key')
     AND i.indrelid = 'public.lead_categories'::regclass AND i.indisvalid;
  IF def IS DISTINCT FROM 'UNIQUE btree (lower(name)) WHERE on_category_tab' THEN
    RAISE EXCEPTION '168: lead_categories_category_tab_lower_key is missing, not valid or not 168''s: %', coalesce(def, 'missing or not valid');
  END IF;
  -- client_targeting stays server-only (148): no privilege for anon or authenticated on the table or on any column, the
  -- new one included. Where 148 never ran (its "read client_targeting" policy is still there) this is only a note.
  IF has_table_privilege('anon', 'public.client_targeting', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.client_targeting', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_any_column_privilege('anon', 'public.client_targeting', 'SELECT,INSERT,UPDATE,REFERENCES')
     OR has_any_column_privilege('authenticated', 'public.client_targeting', 'SELECT,INSERT,UPDATE,REFERENCES') THEN
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.client_targeting'::regclass AND polname = 'read client_targeting') THEN
      RAISE NOTICE '168: note, 148 never ran here (client_targeting keeps its "read client_targeting" policy): anon and authenticated can use client_targeting, the new column too';
    ELSE
      RAISE EXCEPTION '168: client_targeting is not server-only: anon or authenticated holds a privilege on it';
    END IF;
  END IF;
  -- Notes only, never a stop, so a second run passes after the sync and the taxonomy sync have written.
  SELECT count(*) AS n, count(*) FILTER (WHERE target_categories IS NULL) AS none_yet,
         count(*) FILTER (WHERE target_categories ->> 'status' = 'ok') AS ok,
         count(*) FILTER (WHERE target_categories ->> 'status' = 'no_answer') AS no_answer,
         count(*) FILTER (WHERE target_categories ->> 'status' = 'pending') AS pending
    INTO ct FROM client_targeting;
  SELECT count(*) AS n, count(*) FILTER (WHERE on_category_tab) AS marked INTO lc FROM lead_categories;
  RAISE NOTICE '168: client_targeting % row(s): % with no include pass yet, % ok, % no_answer, % pending; lead_categories % row(s), % marked as on a "Category:" tab',
    ct.n, ct.none_yet, ct.ok, ct.no_answer, ct.pending, lc.n, lc.marked;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
