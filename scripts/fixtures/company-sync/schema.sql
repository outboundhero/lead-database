-- The minimal schema of the company-sync tests: the tables, columns, indexes and
-- trigger that fn_sync_companies, migration 172 and scripts/categorize-worker.mjs
-- use, shaped as production has them, and nothing else. Loaded only into the
-- tests' own temporary databases (scripts/test-company-sync.mjs,
-- scripts/test-categorize-worker.mjs), never into a server's own database.
-- The API roles (anon, authenticated, service_role) are the server's own, as on
-- the local stack: 172 revokes from them and the tests create no role.
-- gen_random_uuid() is built in (PostgreSQL 13 and later).
CREATE OR REPLACE FUNCTION update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE,
  company text, city text, state text, domain text, question text, title text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  category text, category_confidence real, category_source text, categorized_at timestamptz,
  subcategory text, additional_category text,
  filler text
);
CREATE INDEX idx_leads_created_id ON leads (created_at DESC, id DESC);
CREATE INDEX idx_leads_company_norm ON leads (lower(TRIM(company)));
CREATE INDEX idx_leads_category_pending ON leads (id) WHERE category IS NULL;
CREATE INDEX idx_leads_category ON leads (category);
CREATE TRIGGER trg_leads_updated_at BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, domain text, size text, annual_revenue text, general_industry text, specific_industry text,
  overview text, linkedin text, technologies text[], created_at timestamptz DEFAULT now(),
  city text, state text, category text, subcategory text, additional_category text,
  category_source text CHECK (category_source IS NULL OR category_source = ANY (ARRAY['keyword','ai','manual','bison','clay','upload'])),
  categorized_at timestamptz,
  company_key text GENERATED ALWAYS AS (lower(TRIM(BOTH FROM name)) || '|' || lower(TRIM(BOTH FROM COALESCE(city, ''))) || '|' || upper(TRIM(BOTH FROM COALESCE(state, '')))) STORED
);
CREATE INDEX idx_companies_name ON companies (name);
CREATE INDEX idx_companies_general_industry ON companies (general_industry);
CREATE UNIQUE INDEX uq_companies_key ON companies (company_key);
CREATE TABLE worker_locks (key text PRIMARY KEY, owner uuid NOT NULL, locked_until timestamptz NOT NULL);
CREATE TABLE lead_categories (name text PRIMARY KEY, keywords text[] NOT NULL DEFAULT '{}', description text);
-- cron_runs as migration 133 made it (the location backfill's run record; the worker's state-based yield reads it).
CREATE TABLE cron_runs (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]{0,62}$'),
  started_at timestamptz, finished_at timestamptz, finished_run_started_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
