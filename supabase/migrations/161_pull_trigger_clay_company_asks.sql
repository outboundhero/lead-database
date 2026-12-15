-- 161: a manager's pull from the AI Ark page (one click, one client run with
-- the trigger 'pull'), the companies run 2 has asked Clay about, and the Maps
-- pulls the page will ask the scraper app for. Nothing starts by itself.
--
-- The number is a placeholder: 160 is held by other work, and migrations are
-- numbered when they are pushed. At the push, rename this file and change its
-- header, the tests that read it by path (scripts/test-client-runs.mjs and
-- scripts/test-clay.mjs) and every "161" in comments. Apply after 156 (client
-- runs) and 158 (Clay searches), in the SQL editor, before the push.
--
-- What it adds:
--
-- client_runs.trigger 'pull': the AI Ark page's one Pull button makes one
--   client run with this trigger, worked by the lead-run engine (the company
--   searches, then Clay's run 1, then run 2). The trigger check is rebuilt
--   from its LIVE definition plus 'pull', so a trigger added in production
--   since 156 is kept; a check of another shape stops this file with nothing
--   changed. Nothing makes a 'pull' run yet: the start and the worker's part
--   come with the later steps of the build.
--
-- clay_company_asks: one row per company row (and demo) that run 2 ("Find
--   People from LinkedIn (Clay): at its companies") has asked Clay about,
--   kept until a new round starts. A run-2 Start writes a row for each company
--   it asks; the worker's engine marks the roles asked in each page's
--   statement and settles all_roles or refused there; the worker's sweep
--   settles the rest once their people are worked (scripts/lib/clay/start.mjs,
--   runs.mjs, asks.mjs).
--   company_row_id    the client's Companies row (enrich_rows.id); no foreign
--                     key, as enrich_rows.client_run_id
--   demo              asked by a demo pull (the stand-in): never blocks a live ask
--   client_tag        upper case, trimmed; domain: the domain asked, lower case
--   roles_done        the roles asked so far, in the client's order (at most
--                     20, each a role key); roles_total: the round's roles (1 to 20)
--   state             asking (the next pull asks the next role) | settled
--   settled_why       found (a usable person there) | all_roles (every role
--                     asked, nobody found) | refused (Clay refused the domain);
--                     set exactly when settled, with settled_at, from which the
--                     days before the company is asked again are counted
--   found_row_id      the People row found there (no foreign key)
--   last_run_id       the Clay pull (clay_runs.id) that asked last (no foreign key)
--   round_started_at  when this round of asks began (a new round starts it
--                     again); last_asked_at: when a role was last marked asked
--   refused           Clay's words when it refused the domain (at most 500 characters)
--
-- maps_runs: one row per Maps pull this database asks the scraper app
--   (gmaps-ui) to start for one client, as the C5 contract (v1, 2026-12-15)
--   has it. Nothing writes it yet.
--   request_id        the key: the uuid this database makes, one per click or
--                     lead-run step, sent again on every retry so the scraper
--                     never starts two runs for one click
--   client_tag        upper case, trimmed, at most 40 characters (the scraper's limit)
--   run_id            the scraper's id for the run, once it answers (its
--                     deliveries carry it as extra.run_id); unique; null until
--                     then; letters, digits, _ and - only (it goes into a path)
--   status            starting (written before START is sent; until an answer)
--                     | refused (the scraper answered 4xx: nothing was made)
--                     | the scraper's own: preparing, scraping, delivering
--                     (open), done, failed, cancelled (each with its run_id)
--   last_answer       the scraper's last answer, as an object (it never holds
--                     a key, a URL or a token)
--   counts            the run's counts as the scraper gave them
--   requested_by      the manager who clicked, or the lead run that asked
--   source            aiark_tab | lead_run
--
-- No setting is seeded. client_runs.triggers.pull (on unless set false: a
-- pull never reads the lead runs' master switch), client_runs.pull (the
-- default size, the sizes offered, the split and run 2's wait for the first
-- pass) and clay_search.at_companies (run 2's numbers) read as their defaults
-- when missing (scripts/lib/client-runs/settings.mjs,
-- scripts/lib/enrich/settings.mjs).
--
-- Server-only, like every new table since 148: RLS on, no policies, nothing
-- granted to anon or authenticated (tables, and any sequence they own: none).
-- Safe to run twice: a second run changes nothing (the trigger check is not
-- rebuilt again). It ends with a check that rolls everything back unless the
-- end state holds.
--
-- Back-out (writes; only while no code reads these):
--   DROP TABLE IF EXISTS clay_company_asks, maps_runs;
--   the trigger check narrowed again only once no client_runs row uses 'pull'.

BEGIN;
-- client_runs is written by the worker: wait at most 5 s for its lock rather
-- than queue its writes behind this transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.client_runs') IS NULL THEN
    RAISE EXCEPTION '161 needs 156 (client runs) applied first: it widens client_runs'' trigger check';
  END IF;
  IF to_regclass('public.clay_runs') IS NULL THEN
    RAISE EXCEPTION '161 needs 158 (Clay searches) applied first';
  END IF;
  IF to_regprocedure('public.update_updated_at_column()') IS NULL THEN
    RAISE EXCEPTION '161 needs 001 (update_updated_at_column) applied first';
  END IF;
END $$;

-- ── client_runs trigger 'pull', rebuilt from the live list ─────────────────

DO $$
DECLARE
  con text;
  def text;
  triggers text[];
  bad text;
  n int;
BEGIN
  SELECT count(*) INTO n FROM pg_constraint
   WHERE conrelid = 'public.client_runs'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\(trigger = ANY \(ARRAY\[';
  IF n <> 1 THEN
    RAISE EXCEPTION '161: client_runs should have one trigger check, it has %', n;
  END IF;
  SELECT conname, pg_get_constraintdef(oid) INTO con, def FROM pg_constraint
   WHERE conrelid = 'public.client_runs'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\(trigger = ANY \(ARRAY\[';
  -- Only a plain list is rebuilt: anything more (another condition beside the list) is left alone.
  IF def !~ '^CHECK \(\(trigger = ANY \(ARRAY\[''[a-z][a-z0-9_]*''::text(, ''[a-z][a-z0-9_]*''::text)*\]\)\)\)( NOT VALID)?$' THEN
    RAISE EXCEPTION '161: client_runs'' trigger check is not "one of a list", so it is left alone: %', def;
  END IF;
  SELECT array_agg(x.m[1] ORDER BY x.n) INTO triggers FROM regexp_matches(def, '''([^'']*)''', 'g') WITH ORDINALITY AS x(m, n);
  SELECT string_agg(t, ', ') INTO bad FROM unnest(triggers) t WHERE t !~ '^[a-z][a-z0-9_]*$';
  IF triggers IS NULL OR bad IS NOT NULL THEN
    RAISE EXCEPTION '161: the triggers of % could not be read: %', con, def;
  END IF;
  IF NOT ('pull' = ANY (triggers)) THEN
    EXECUTE format('ALTER TABLE client_runs DROP CONSTRAINT %I', con);
    EXECUTE format('ALTER TABLE client_runs ADD CONSTRAINT %I CHECK (trigger IN (%s))', con,
                   (SELECT string_agg(quote_literal(t), ', ' ORDER BY i) FROM unnest(triggers || 'pull'::text) WITH ORDINALITY AS u(t, i)));
  END IF;
  -- Every trigger it took before, and 'pull'.
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint WHERE conrelid = 'public.client_runs'::regclass AND conname = con;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(triggers || 'pull'::text) t WHERE position(quote_literal(t) IN coalesce(def, '')) = 0;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '161: client_runs refuses the triggers %', bad;
  END IF;
END $$;

-- ── The companies run 2 has asked Clay about ────────────────────────────────

CREATE TABLE IF NOT EXISTS clay_company_asks (
  company_row_id    bigint NOT NULL,   -- the client's Companies row (enrich_rows.id); no foreign key, as client_run_id
  demo              boolean NOT NULL DEFAULT false,
  -- Plain text, no foreign key, as enrich_tables.client_tag: the sheet syncs delete tags.
  client_tag        text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''),
  domain            text NOT NULL CHECK (domain = lower(domain) AND domain <> ''),
  roles_done        text[] NOT NULL DEFAULT '{}'::text[]
                    CHECK (cardinality(roles_done) <= 20 AND array_position(roles_done, NULL) IS NULL
                           AND array_to_string(roles_done, '|') ~ '^([a-z][a-z_]{0,31}(\|[a-z][a-z_]{0,31})*)?$'),
  roles_total       smallint NOT NULL CHECK (roles_total BETWEEN 1 AND 20),
  state             text NOT NULL DEFAULT 'asking' CHECK (state IN ('asking', 'settled')),
  settled_why       text CHECK (settled_why IS NULL OR settled_why IN ('found', 'all_roles', 'refused')),
  settled_at        timestamptz,
  found_row_id      bigint,            -- the People row found there (no foreign key)
  last_run_id       uuid,              -- the Clay pull that asked last (clay_runs.id; no foreign key)
  round_started_at  timestamptz NOT NULL DEFAULT now(),
  last_asked_at     timestamptz,
  refused           text CHECK (refused IS NULL OR length(refused) <= 500),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_row_id, demo),
  -- Why and when, exactly when settled: the days before the company is asked again count from settled_at.
  CONSTRAINT clay_company_asks_settled CHECK ((state = 'settled') = (settled_why IS NOT NULL) AND (state = 'settled') = (settled_at IS NOT NULL))
);
-- A client's asks by state, and the settled ones by when (the days before a company is asked again).
CREATE INDEX IF NOT EXISTS clay_company_asks_client_idx ON clay_company_asks (client_tag, demo, state, settled_at);

-- ── The Maps pulls asked of the scraper app (C5) ────────────────────────────

CREATE TABLE IF NOT EXISTS maps_runs (
  request_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_tag    text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> '' AND length(client_tag) <= 40),
  run_id        text UNIQUE CHECK (run_id IS NULL OR run_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  status        text NOT NULL DEFAULT 'starting'
                CHECK (status IN ('starting', 'refused', 'preparing', 'scraping', 'delivering', 'done', 'failed', 'cancelled')),
  last_answer   jsonb CHECK (last_answer IS NULL OR jsonb_typeof(last_answer) = 'object'),
  counts        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  requested_by  uuid,
  source        text NOT NULL CHECK (source IN ('aiark_tab', 'lead_run')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- The scraper's own statuses come with its run's id.
  CONSTRAINT maps_runs_run_known CHECK (status IN ('starting', 'refused') OR run_id IS NOT NULL)
);
-- A client's Maps pulls, newest first.
CREATE INDEX IF NOT EXISTS maps_runs_client_idx ON maps_runs (client_tag, created_at DESC);

-- updated_at kept by the shared trigger function; made once (a second run changes nothing).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.clay_company_asks'::regclass AND tgname = 'trg_clay_company_asks_updated_at') THEN
    CREATE TRIGGER trg_clay_company_asks_updated_at BEFORE UPDATE ON clay_company_asks
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.maps_runs'::regclass AND tgname = 'trg_maps_runs_updated_at') THEN
    CREATE TRIGGER trg_maps_runs_updated_at BEFORE UPDATE ON maps_runs
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
  END IF;
END $$;

-- ── Access: server-only ─────────────────────────────────────────────────────

ALTER TABLE clay_company_asks ENABLE ROW LEVEL SECURITY;
ALTER TABLE maps_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON clay_company_asks, maps_runs FROM anon, authenticated;
-- Any sequence these tables own (none today: their keys are natural keys and a uuid), revoked too.
DO $$
DECLARE
  s regclass;
BEGIN
  FOR s IN
    SELECT c.oid::regclass FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
     WHERE c.relkind = 'S' AND d.refobjid IN ('public.clay_company_asks'::regclass, 'public.maps_runs'::regclass)
  LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon, authenticated', s);
  END LOOP;
END $$;

COMMENT ON TABLE clay_company_asks IS
  'Clay searches, run 2: the companies Find People from LinkedIn (Clay) has asked about at its companies, the roles asked and how each settled (161).';
COMMENT ON TABLE maps_runs IS
  'Maps pulls this database asked the scraper app (gmaps-ui) to start, one per click or lead-run step, keyed by its request_id (161, the C5 contract).';

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
  def text;
BEGIN
  SELECT string_agg(pg_get_constraintdef(oid), ' | ') INTO def FROM pg_constraint
   WHERE conrelid = 'public.client_runs'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\(trigger = ANY \(ARRAY\[';
  IF def IS NULL OR position(' | ' IN def) > 0 OR position('''pull''' IN def) = 0 THEN
    RAISE EXCEPTION '161: client_runs should have one trigger check taking ''pull'': %', def;
  END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['clay_company_asks', 'maps_runs']) t WHERE to_regclass('public.' || t) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '161: missing tables: %', bad;
  END IF;
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c
   WHERE c.oid IN ('public.clay_company_asks'::regclass, 'public.maps_runs'::regclass)
     AND (NOT c.relrowsecurity
          OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
          OR has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '161: not server-only: %', bad;
  END IF;
  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
    FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
   WHERE c.relkind = 'S' AND d.refobjid IN ('public.clay_company_asks'::regclass, 'public.maps_runs'::regclass)
     AND (has_sequence_privilege('anon', c.oid, 'USAGE,SELECT,UPDATE') OR has_sequence_privilege('authenticated', c.oid, 'USAGE,SELECT,UPDATE'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '161: sequences open to anon or authenticated: %', bad;
  END IF;
  SELECT string_agg(i, ', ') INTO bad
    FROM unnest(ARRAY['clay_company_asks_pkey', 'clay_company_asks_client_idx', 'maps_runs_pkey', 'maps_runs_run_id_key', 'maps_runs_client_idx']) i
   WHERE to_regclass('public.' || i) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '161: missing indexes: %', bad;
  END IF;
  SELECT string_agg(t, ', ') INTO bad
    FROM unnest(ARRAY['clay_company_asks:trg_clay_company_asks_updated_at', 'maps_runs:trg_maps_runs_updated_at']) t
   WHERE NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = to_regclass('public.' || split_part(t, ':', 1)) AND g.tgname = split_part(t, ':', 2));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '161: missing updated_at triggers: %', bad;
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
