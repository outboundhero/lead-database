-- 158: Clay search, the record: the LinkedIn pull moves from AI Ark to Clay's
-- own search ("Find Companies from LinkedIn (Clay)" and "Find People from
-- LinkedIn (Clay)"), phase 1. Ships OFF.
--
-- The number is a placeholder: migrations are numbered when they are pushed.
-- Apply after 156 (client runs, live since 2026-12-14): 158 widens 156's
-- engine check on client_run_steps, rebuilt from the live definition.
--
-- What it adds (nothing reads or writes these yet except the settings sheet's
-- switch; the searches, the worker's Clay loop and the routes come next):
--
-- clay_runs: one row per Clay pull, either kind (companies or people), live or
--   demo, worked a page at a time by the enrich-worker as the AI Ark pulls are.
--   status        queued | running (open); done | stopped | error | cancelled
--   size_requested results the pull may read (1 to 50,000)
--   table_id      the client's Companies (pipeline) or People (pipeline) table;
--                 companies_table_id: a people pull's Companies table, where
--                 each person's company row goes
--   source_id     the delivery (enrich_sources kind 'clay') its rows belong to;
--                 company_source_id: a people pull's company rows
--   workspace_id  the Clay workspace whose allowance the pull uses
--   queries       the Clay queries, one per role group (people) or place group:
--                 each with its text, its search id once made, how far it was
--                 read, has_more and Clay's exhaustion_reason
--   filters       what the pull was built from (the lists, their versions, the
--                 keywords checked after the pull, filters.client_run when a
--                 lead run started it, as aiark_company_runs keep it)
--   progress      the cursor: the query and page, the page in flight (counted
--                 even if the worker stops between Clay's answer and our
--                 write), the run of failed pages, the per-search allowance
--   counters      fetched (results Clay returned: each one counts against the
--                 period's allowance), written (new rows), already_held (in the
--                 client's table already, from any source), seen_before (from
--                 an earlier Clay pull of this client), over_room (past the
--                 people a company), skipped (any other reason, with the reason
--                 in progress), lost_results (possibly charged by calls that
--                 failed with no data), company_lookups (people pulls' companies
--                 fetched from Clay, 1 result each, when that setting is on)
--   claim and retry: attempts, next_try_at, claim_token, claimed_at;
--   stop_reason and last_error in plain words. A closed pull has finished_at.
--   One open pull per client and kind (a unique index): a Clay pull may run
--   beside an AI Ark pull of the same client (another vendor, another table).
-- clay_records: every record Clay returned, once per kind and Clay id (demo
--   apart): its domain, its LinkedIn address (lower case, no scheme, no www.,
--   no trailing slash or query: linkedin_key), the record as returned, the
--   first pull and how often it came back. The AI Ark registry is untouched.
-- clay_client_records: which client got which record (first and last pull,
--   the row made for it, what the pull did with it the first time, how often
--   it came back), with the keys the dedupe reads: domain, linkedin_key,
--   company_key (a person's company: its domain, else its normalized name)
--   and name_key (a person's normalized full name with company_key). The
--   client's newest identifiers go into the next query's exclusions.
-- clay_quota: one row per Clay workspace (demo apart): the period allowance as
--   the last run answer said it (limit, used, remaining, resets_at, Clay's
--   display message, when read; kept as it was when an answer has none), the
--   most one call may ask for once Clay said so (50 on Free and Trial), and the
--   pause after a 402: since when, until when (null: until a person clears
--   it), which limit Clay's message named (period, per_search, per_request,
--   credits, unknown), Clay's message (at most 500 characters), the free
--   credit balance read with it (never the key owner's email), and who
--   cleared it. Only a 402 naming the period's limit pauses until its reset.
--
-- enrich_sources kind 'clay': the deliveries of Clay pulls. The kind check is
-- rebuilt from its LIVE definition (130's list on 2026-12-14) plus 'clay', so
-- a kind added since in production is kept.
-- client_run_steps engine 'clay_runs': the lead runs' two LinkedIn steps start
-- Clay pulls (step 4 of the Clay work). The engine check is rebuilt from its
-- live definition (156's five engines) plus 'clay_runs'.
--
-- The lane plan for those two steps (decided here; the lead-run code changes
-- with step 4): no new lane, so the lane check stays 1 to 4.
--   lane 1  people_aiark, then push                      (as before)
--   lane 2  companies_aiark, then decision_makers        (decision makers need
--           AI Ark company ids, so they wait for the AI Ark company pull and
--           its rows' first pass only, never for a Clay pull they can't use)
--   lane 3  people_linkedin, then companies_linkedin     (both Clay pulls, in
--           the client's order: they share Clay's allowance, its pause and
--           the one Clay loop, and spend no AI Ark credits, so no AI Ark step
--           waits on them and they wait on none)
--   lane 4  companies_maps                               (as before)
--
-- enrich_settings 'clay_search' (read by scripts/lib/enrich/settings.mjs
-- claySearchFrom, edited on the settings sheet): enabled false, no client;
-- page_size 100 (Clay: at most 500 a call on paid plans, 50 on Free and
-- Trial); people_per_company 13; reserve_pct 15 (a pull never takes the
-- workspace under 15% of the period's results: the one limit, no other cap);
-- run_sizes people 200 and companies 500 (the lead runs' Clay steps);
-- query_chars 8,000 (the longest query until the pilot shows longer is safe);
-- exclude_max 200 (held records left out in a query, only as many as fit);
-- people_company_lookup false (a person's company row is built from their
-- job, free).
--
-- client_linkedin_settings.clay_search: a client's original Clay search
-- settings, as the clients' Clay app holds them, for when the seed can read
-- the Clay copy (outside this repo). Null for every client until then;
-- nothing reads it yet: the Clay queries come from clay_filters (147) with the
-- client's places and keywords.
--
-- Server-only, like every new table since 148: RLS on, no policies, nothing
-- granted to anon or authenticated (tables, and any sequence they own: none
-- today). Re-running this file changes nothing. The CLAY_API_KEY is never
-- stored in any of these.
--
-- Back-out (writes; only while no code reads these):
--   DROP TABLE IF EXISTS clay_client_records, clay_records, clay_quota, clay_runs;
--   ALTER TABLE client_linkedin_settings DROP COLUMN IF EXISTS clay_search;
--   DELETE FROM enrich_settings WHERE key = 'clay_search';
--   the two checks narrowed again only once no row uses 'clay' or 'clay_runs'.

BEGIN;
-- enrich_sources and client_run_steps are written by the worker: wait at most
-- 5 s for their locks rather than queue its writes behind this transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.enrich_sources') IS NULL OR to_regclass('public.enrich_tables') IS NULL
     OR to_regclass('public.enrich_settings') IS NULL OR to_regclass('public.client_linkedin_settings') IS NULL
     OR to_regprocedure('public.update_updated_at_column()') IS NULL THEN
    RAISE EXCEPTION '158 needs 001 (update_updated_at_column), 122 and 124 (enrich_tables, enrich_sources, enrich_settings) and 128 (client_linkedin_settings) applied first';
  END IF;
  IF to_regclass('public.client_run_steps') IS NULL THEN
    RAISE EXCEPTION '158 needs 156 (client runs) applied first: it widens client_run_steps'' engine check';
  END IF;
END $$;

-- ── Clay pulls ──────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS clay_runs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Plain text, no foreign key, as enrich_tables.client_tag: the sheet syncs delete tags.
  client_tag          text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''),
  kind                text NOT NULL CHECK (kind IN ('companies', 'people')),
  mode                text NOT NULL CHECK (mode IN ('live', 'demo')),
  status              text NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'running', 'done', 'stopped', 'error', 'cancelled')),
  size_requested      integer NOT NULL CHECK (size_requested BETWEEN 1 AND 50000),
  table_id            uuid REFERENCES enrich_tables(id) ON DELETE SET NULL,
  companies_table_id  uuid REFERENCES enrich_tables(id) ON DELETE SET NULL,
  source_id           uuid REFERENCES enrich_sources(id) ON DELETE SET NULL,
  company_source_id   uuid REFERENCES enrich_sources(id) ON DELETE SET NULL,
  workspace_id        text CHECK (workspace_id IS NULL OR workspace_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  queries             jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(queries) = 'array' AND jsonb_array_length(queries) <= 100),
  filters             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(filters) = 'object'),
  progress            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(progress) = 'object'),
  fetched             integer NOT NULL DEFAULT 0 CHECK (fetched >= 0),
  written             integer NOT NULL DEFAULT 0 CHECK (written >= 0),
  already_held        integer NOT NULL DEFAULT 0 CHECK (already_held >= 0),
  seen_before         integer NOT NULL DEFAULT 0 CHECK (seen_before >= 0),
  over_room           integer NOT NULL DEFAULT 0 CHECK (over_room >= 0),
  skipped             integer NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  lost_results        integer NOT NULL DEFAULT 0 CHECK (lost_results >= 0),
  company_lookups     integer NOT NULL DEFAULT 0 CHECK (company_lookups >= 0),
  attempts            smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_try_at         timestamptz NOT NULL DEFAULT now(),
  claim_token         uuid,
  claimed_at          timestamptz,
  stop_reason         text,
  last_error          text,
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,
  finished_at         timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT clay_runs_closed_finished CHECK (status IN ('queued', 'running') OR finished_at IS NOT NULL)
);
-- One open pull per client and kind: a second Start finds the one going.
CREATE UNIQUE INDEX IF NOT EXISTS clay_runs_one_open ON clay_runs (client_tag, kind) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS clay_runs_due_idx ON clay_runs (next_try_at) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS clay_runs_client_idx ON clay_runs (client_tag, created_at DESC);
-- The pulls a lead run started (filters.client_run = { id, step }, as the AI Ark engine runs keep it).
CREATE INDEX IF NOT EXISTS clay_runs_client_run_idx ON clay_runs ((filters -> 'client_run' ->> 'id')) WHERE filters ? 'client_run';

-- ── Every record Clay returned, and which client got it ─────────────────────

CREATE TABLE IF NOT EXISTS clay_records (
  kind          text NOT NULL CHECK (kind IN ('companies', 'people')),
  clay_id       text NOT NULL CHECK (clay_id ~ '^[A-Za-z0-9_-]{1,64}$'),  -- clay_company_id or clay_profile_id
  demo          boolean NOT NULL DEFAULT false,                          -- made up by a demo pull; never sent to Clay
  name          text,
  domain        text CHECK (domain IS NULL OR (domain = lower(domain) AND domain <> '')),
  linkedin_key  text CHECK (linkedin_key IS NULL OR (linkedin_key = lower(linkedin_key) AND linkedin_key <> '')),
  record        jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  first_run_id  uuid,              -- no foreign key: a pull deleted later leaves its records
  seen_count    integer NOT NULL DEFAULT 1 CHECK (seen_count >= 1),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, clay_id, demo)
);
CREATE INDEX IF NOT EXISTS clay_records_domain_idx ON clay_records (domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS clay_records_linkedin_idx ON clay_records (linkedin_key) WHERE linkedin_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS clay_client_records (
  client_tag    text NOT NULL CHECK (client_tag = upper(btrim(client_tag)) AND client_tag <> ''),
  kind          text NOT NULL CHECK (kind IN ('companies', 'people')),
  clay_id       text NOT NULL CHECK (clay_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  demo          boolean NOT NULL DEFAULT false,
  first_run_id  uuid,
  last_run_id   uuid,
  row_id        bigint,            -- the client's enrich_rows row made for it, if any (no foreign key, as client_run_id)
  outcome       text CHECK (outcome IS NULL OR outcome ~ '^[a-z][a-z_]{0,31}$'),  -- what the first pull did with it
  domain        text CHECK (domain IS NULL OR (domain = lower(domain) AND domain <> '')),
  linkedin_key  text CHECK (linkedin_key IS NULL OR (linkedin_key = lower(linkedin_key) AND linkedin_key <> '')),
  company_key   text CHECK (company_key IS NULL OR company_key <> ''),
  name_key      text CHECK (name_key IS NULL OR name_key <> ''),
  seen_count    integer NOT NULL DEFAULT 1 CHECK (seen_count >= 1),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_tag, kind, clay_id, demo)
);
-- The client's newest records first: the ones left out inside the next query.
CREATE INDEX IF NOT EXISTS clay_client_records_newest_idx ON clay_client_records (client_tag, kind, demo, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS clay_client_records_domain_idx ON clay_client_records (client_tag, kind, domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS clay_client_records_linkedin_idx ON clay_client_records (client_tag, linkedin_key) WHERE linkedin_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS clay_client_records_name_idx ON clay_client_records (client_tag, name_key) WHERE name_key IS NOT NULL;
-- The people a pull already kept at one company (the room a company, across its role queries).
CREATE INDEX IF NOT EXISTS clay_client_records_run_idx ON clay_client_records (first_run_id, company_key) WHERE first_run_id IS NOT NULL;

-- ── The workspace's allowance and the pause ─────────────────────────────────

CREATE TABLE IF NOT EXISTS clay_quota (
  workspace_id     text NOT NULL CHECK (workspace_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  demo             boolean NOT NULL DEFAULT false,
  workspace_name   text CHECK (workspace_name IS NULL OR length(workspace_name) <= 200),
  period_limit     numeric CHECK (period_limit IS NULL OR period_limit >= 0),
  period_used      numeric CHECK (period_used IS NULL OR period_used >= 0),
  period_remaining numeric CHECK (period_remaining IS NULL OR period_remaining >= 0),
  resets_at        timestamptz,
  display_message  text CHECK (display_message IS NULL OR length(display_message) <= 300),
  quota_read_at    timestamptz,
  request_max      smallint CHECK (request_max IS NULL OR request_max BETWEEN 1 AND 500),
  paused_at        timestamptz,
  paused_until     timestamptz,   -- null while paused: until a person clears it
  paused_kind      text CHECK (paused_kind IS NULL OR paused_kind IN ('period', 'per_search', 'per_request', 'credits', 'unknown')),
  paused_message   text CHECK (paused_message IS NULL OR length(paused_message) <= 500),
  paused_credits   jsonb CHECK (paused_credits IS NULL OR (jsonb_typeof(paused_credits) = 'object' AND NOT paused_credits ? 'email')),
  cleared_at       timestamptz,
  cleared_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, demo),
  CONSTRAINT clay_quota_pause_named CHECK (paused_at IS NULL OR paused_kind IS NOT NULL),
  CONSTRAINT clay_quota_pause_until CHECK (paused_until IS NULL OR paused_at IS NOT NULL)
);

DROP TRIGGER IF EXISTS trg_clay_runs_updated_at ON clay_runs;
CREATE TRIGGER trg_clay_runs_updated_at BEFORE UPDATE ON clay_runs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS trg_clay_quota_updated_at ON clay_quota;
CREATE TRIGGER trg_clay_quota_updated_at BEFORE UPDATE ON clay_quota
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ── A client's original Clay search settings (null until the seed writes them) ──

ALTER TABLE client_linkedin_settings ADD COLUMN IF NOT EXISTS clay_search jsonb;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_linkedin_settings_clay_search_object') THEN
    ALTER TABLE client_linkedin_settings
      ADD CONSTRAINT client_linkedin_settings_clay_search_object CHECK (clay_search IS NULL OR jsonb_typeof(clay_search) = 'object');
  END IF;
END $$;

-- ── enrich_sources kind 'clay', rebuilt from the live list ──────────────────

DO $$
DECLARE
  def text;
  kinds text[];
  bad text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.enrich_sources'::regclass AND contype = 'c' AND conname = 'enrich_sources_kind_check';
  IF def IS NULL THEN
    RAISE EXCEPTION '158: enrich_sources has no kind check (enrich_sources_kind_check) to widen';
  END IF;
  IF def !~ '^CHECK \(\(kind = ANY \(ARRAY\[' THEN
    RAISE EXCEPTION '158: enrich_sources_kind_check is not a list of kinds, so it is left alone: %', def;
  END IF;
  SELECT array_agg(x.m[1] ORDER BY x.n) INTO kinds FROM regexp_matches(def, '''([^'']*)''', 'g') WITH ORDINALITY AS x(m, n);
  SELECT string_agg(k, ', ') INTO bad FROM unnest(kinds) k WHERE k !~ '^[a-z][a-z0-9_]*$';
  IF kinds IS NULL OR bad IS NOT NULL THEN
    RAISE EXCEPTION '158: the kinds of enrich_sources_kind_check could not be read: %', def;
  END IF;
  IF NOT ('clay' = ANY (kinds)) THEN
    ALTER TABLE enrich_sources DROP CONSTRAINT enrich_sources_kind_check;
    EXECUTE format('ALTER TABLE enrich_sources ADD CONSTRAINT enrich_sources_kind_check CHECK (kind IN (%s))',
                   (SELECT string_agg(quote_literal(k), ', ' ORDER BY i) FROM unnest(kinds || 'clay'::text) WITH ORDINALITY AS u(k, i)));
  END IF;
  -- Every kind it took before, and 'clay'.
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.enrich_sources'::regclass AND conname = 'enrich_sources_kind_check';
  SELECT string_agg(k, ', ') INTO bad FROM unnest(kinds || 'clay'::text) k WHERE position(quote_literal(k) IN coalesce(def, '')) = 0;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '158: enrich_sources refuses the kinds %', bad;
  END IF;
END $$;

-- ── client_run_steps engine 'clay_runs', rebuilt from the live list ─────────

DO $$
DECLARE
  con text;
  def text;
  engines text[];
  bad text;
  n int;
BEGIN
  SELECT count(*) INTO n FROM pg_constraint
   WHERE conrelid = 'public.client_run_steps'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\(engine = ANY \(ARRAY\[';
  IF n <> 1 THEN
    RAISE EXCEPTION '158: client_run_steps should have one engine check, it has %', n;
  END IF;
  SELECT conname, pg_get_constraintdef(oid) INTO con, def FROM pg_constraint
   WHERE conrelid = 'public.client_run_steps'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\(engine = ANY \(ARRAY\[';
  IF def !~ '^CHECK \(\(\(engine IS NULL\) OR \(engine = ANY \(ARRAY\[' THEN
    RAISE EXCEPTION '158: client_run_steps'' engine check is not "no engine, or one of a list", so it is left alone: %', def;
  END IF;
  SELECT array_agg(x.m[1] ORDER BY x.n) INTO engines FROM regexp_matches(def, '''([^'']*)''', 'g') WITH ORDINALITY AS x(m, n);
  SELECT string_agg(e, ', ') INTO bad FROM unnest(engines) e WHERE e !~ '^[a-z][a-z0-9_]*$';
  IF engines IS NULL OR bad IS NOT NULL THEN
    RAISE EXCEPTION '158: the engines of % could not be read: %', con, def;
  END IF;
  IF NOT ('clay_runs' = ANY (engines)) THEN
    EXECUTE format('ALTER TABLE client_run_steps DROP CONSTRAINT %I', con);
    EXECUTE format('ALTER TABLE client_run_steps ADD CONSTRAINT %I CHECK (engine IS NULL OR engine IN (%s))', con,
                   (SELECT string_agg(quote_literal(e), ', ' ORDER BY i) FROM unnest(engines || 'clay_runs'::text) WITH ORDINALITY AS u(e, i)));
  END IF;
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint WHERE conrelid = 'public.client_run_steps'::regclass AND conname = con;
  SELECT string_agg(e, ', ') INTO bad FROM unnest(engines || 'clay_runs'::text) e WHERE position(quote_literal(e) IN coalesce(def, '')) = 0;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '158: client_run_steps refuses the engines %', bad;
  END IF;
END $$;

-- ── The switch and its settings: off ────────────────────────────────────────

INSERT INTO enrich_settings (key, value) VALUES
  ('clay_search', '{"enabled": false, "tags": [], "page_size": 100, "people_per_company": 13, "reserve_pct": 15,
                    "run_sizes": {"people": 200, "companies": 500}, "query_chars": 8000, "exclude_max": 200,
                    "people_company_lookup": false}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ── Access: server-only ─────────────────────────────────────────────────────

ALTER TABLE clay_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE clay_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE clay_client_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE clay_quota ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON clay_runs, clay_records, clay_client_records, clay_quota FROM anon, authenticated;
-- Any sequence these tables own (none today: their keys are uuids and natural keys), revoked too.
DO $$
DECLARE
  s regclass;
BEGIN
  FOR s IN
    SELECT c.oid::regclass FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
     WHERE c.relkind = 'S'
       AND d.refobjid IN ('public.clay_runs'::regclass, 'public.clay_records'::regclass, 'public.clay_client_records'::regclass, 'public.clay_quota'::regclass)
  LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon, authenticated', s);
  END LOOP;
END $$;

COMMENT ON TABLE clay_runs IS 'Clay searches: one row per Find Companies or Find People from LinkedIn (Clay) pull, with its queries, cursor and counts (158).';
COMMENT ON TABLE clay_records IS 'Clay searches: every record Clay returned, once per kind and Clay id (158).';
COMMENT ON TABLE clay_client_records IS 'Clay searches: which client got which Clay record, with the keys the dedupe reads (158).';
COMMENT ON TABLE clay_quota IS 'Clay searches: the workspace''s search result allowance as last read, and the pause after a 402 (158).';
COMMENT ON COLUMN client_linkedin_settings.clay_search IS
  'The client''s original Clay search settings, for when the seed can read the Clay copy (158). Null: not loaded; nothing reads it yet.';

-- ── The end state, or nothing ───────────────────────────────────────────────

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['clay_runs', 'clay_records', 'clay_client_records', 'clay_quota']) t
   WHERE to_regclass('public.' || t) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '158: missing tables: %', bad;
  END IF;
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c
   WHERE c.oid IN ('public.clay_runs'::regclass, 'public.clay_records'::regclass, 'public.clay_client_records'::regclass, 'public.clay_quota'::regclass)
     AND (NOT c.relrowsecurity
          OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
          OR has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '158: not server-only: %', bad;
  END IF;
  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
    FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
   WHERE c.relkind = 'S'
     AND d.refobjid IN ('public.clay_runs'::regclass, 'public.clay_records'::regclass, 'public.clay_client_records'::regclass, 'public.clay_quota'::regclass)
     AND (has_sequence_privilege('anon', c.oid, 'USAGE,SELECT,UPDATE') OR has_sequence_privilege('authenticated', c.oid, 'USAGE,SELECT,UPDATE'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '158: sequences open to anon or authenticated: %', bad;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'client_linkedin_settings' AND column_name = 'clay_search') THEN
    RAISE EXCEPTION '158: client_linkedin_settings.clay_search is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM enrich_settings WHERE key = 'clay_search') THEN
    RAISE EXCEPTION '158: the clay_search setting is missing';
  END IF;
  SELECT string_agg(i, ', ') INTO bad
    FROM unnest(ARRAY['clay_runs_one_open', 'clay_runs_due_idx', 'clay_runs_client_idx', 'clay_runs_client_run_idx', 'clay_records_domain_idx',
                      'clay_records_linkedin_idx', 'clay_client_records_newest_idx', 'clay_client_records_domain_idx',
                      'clay_client_records_linkedin_idx', 'clay_client_records_name_idx', 'clay_client_records_run_idx']) i
   WHERE to_regclass('public.' || i) IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '158: missing indexes: %', bad;
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
