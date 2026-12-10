-- 152: every pushed lead is marked new or reused (2026-12-11), so reply rates
-- can be compared between leads new to the database and leads already in it.
--
-- push_items gains three columns, set by a trigger the moment a row is written
-- (the push worker's gather writes every row, for every kind of push: Leads >
-- Export, the companies pipeline's automatic pushes, share and top-up pushes,
-- refills and resets):
--   origin           'new'     the lead came from a pull (any source but the
--                              Email Bison copy: AI Ark, the companies
--                              pipeline, the API, an upload with no source),
--                              entered the database in the last 30 days, and
--                              was never pushed before
--                    'reused'  every other lead
--                    NULL      a row written before this migration, or one the
--                              trigger could not mark (the push goes on)
--   origin_source    leads.source when the row was written
--   lead_created_at  when the lead entered the database: its first 'created'
--                    lead_history entry (trg_lead_history_insert writes it as
--                    the lead is inserted). Not leads.created_at: an upload's
--                    "Created Date" column can set that to any date.
--
-- "Pushed before": a row of another push batch for the same lead that was
-- sent, or that still waits or is being pushed in a batch that is still
-- running. A row that failed or was skipped, or one left in a batch that
-- errored or was cancelled, does not count: that lead never went out.
--
-- Nothing is backfilled: rows written before this migration stay NULL, so the
-- comparison starts when it is applied. The push worker does not change. A row
-- the trigger cannot mark (any error while it reads) is written unmarked,
-- never refused. Needs 003 (lead_history) and 052 (push_batches, push_items).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.push_items') IS NULL OR to_regclass('public.push_batches') IS NULL
     OR to_regclass('public.lead_history') IS NULL THEN
    RAISE EXCEPTION '152 needs 003 and 052 (lead_history, push_batches, push_items) applied first';
  END IF;
END $$;

-- Nullable, no default: a catalog change only, push_items is not rewritten.
ALTER TABLE push_items ADD COLUMN IF NOT EXISTS origin text;
ALTER TABLE push_items ADD COLUMN IF NOT EXISTS origin_source text;
ALTER TABLE push_items ADD COLUMN IF NOT EXISTS lead_created_at timestamptz;

-- NOT VALID: every new row is checked; the rows already there (all NULL) are
-- not scanned while this transaction holds push_items.
ALTER TABLE push_items DROP CONSTRAINT IF EXISTS push_items_origin_check;
ALTER TABLE push_items ADD CONSTRAINT push_items_origin_check
  CHECK (origin IS NULL OR origin IN ('new', 'reused')) NOT VALID;

-- Every table is named with its schema instead of a SET search_path clause:
-- that clause together with the EXCEPTION block below made a 5,000-row gather
-- chunk five times slower on the local database (1.4-1.7 s against 0.24-0.33
-- s; with no trigger 0.1 s). The function runs as the caller (no SECURITY
-- DEFINER), as 126's trigger functions do.
CREATE OR REPLACE FUNCTION public.fn_push_item_origin() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  v_source  text;
  v_created timestamptz;
  v_before  boolean;
BEGIN
  -- The trigger alone sets these three.
  NEW.origin := NULL;
  NEW.origin_source := NULL;
  NEW.lead_created_at := NULL;
  BEGIN
    SELECT l.source INTO v_source FROM public.leads l WHERE l.id = NEW.lead_id;
    IF NOT FOUND THEN
      RETURN NEW;  -- no such lead: unmarked
    END IF;
    SELECT min(h.created_at) INTO v_created
      FROM public.lead_history h
     WHERE h.lead_id = NEW.lead_id AND h.event_type = 'created';
    v_before := EXISTS (
      SELECT 1
        FROM public.push_items p
        JOIN public.push_batches b ON b.id = p.batch_id
       WHERE p.lead_id = NEW.lead_id
         AND p.batch_id <> NEW.batch_id
         AND (p.status = 'sent'
              OR (p.status IN ('pending', 'pushing') AND b.status IN ('pending', 'scoring', 'gathering', 'processing'))));
    NEW.origin_source := v_source;
    NEW.lead_created_at := v_created;
    -- No 'created' entry (a lead older than trg_lead_history_insert): reused.
    NEW.origin := CASE
      WHEN lower(btrim(coalesce(v_source, ''))) <> 'email bison'
       AND v_created >= now() - interval '30 days'
       AND NOT v_before THEN 'new'
      ELSE 'reused'
    END;
  EXCEPTION WHEN OTHERS THEN
    -- A push is never refused over its mark: the row goes in unmarked.
    NEW.origin := NULL;
    NEW.origin_source := NULL;
    NEW.lead_created_at := NULL;
  END;
  RETURN NEW;
END $fn$;

-- Fired only by the trigger; nobody calls it.
REVOKE ALL ON FUNCTION public.fn_push_item_origin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_push_item_origin ON push_items;
CREATE TRIGGER trg_push_item_origin BEFORE INSERT ON push_items
  FOR EACH ROW EXECUTE FUNCTION public.fn_push_item_origin();

COMMENT ON COLUMN push_items.origin IS
  'new = from a pull (not Email Bison), in the database under 30 days, first push; reused = the rest; NULL = written before 152 or unmarked (152)';
COMMENT ON COLUMN push_items.origin_source IS 'leads.source when the row was written (152)';
COMMENT ON COLUMN push_items.lead_created_at IS 'the lead''s first lead_history ''created'' entry: when it entered the database (152)';

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Read-only checks after applying (paste and run on their own), each with its expected answer:
--   SELECT tgname, tgenabled FROM pg_trigger
--    WHERE tgrelid = 'public.push_items'::regclass AND tgname = 'trg_push_item_origin';   -- one row, enabled 'O'
--   SELECT column_name, data_type FROM information_schema.columns
--    WHERE table_schema = 'public' AND table_name = 'push_items'
--      AND column_name IN ('origin', 'origin_source', 'lead_created_at');                     -- the three columns
--   After the next push has gathered:
--   SELECT i.origin, count(*) FROM push_items i JOIN push_batches b ON b.id = i.batch_id
--    WHERE b.started_at > now() - interval '1 hour' GROUP BY 1;                             -- 'new' and/or 'reused', no NULL
--
-- Back-out (a write). To stop marking but keep the marks, drop only the trigger
-- and the function; dropping the columns loses every mark:
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TRIGGER IF EXISTS trg_push_item_origin ON push_items;
--   DROP FUNCTION IF EXISTS public.fn_push_item_origin();
--   ALTER TABLE push_items DROP CONSTRAINT IF EXISTS push_items_origin_check;
--   ALTER TABLE push_items DROP COLUMN IF EXISTS lead_created_at;
--   ALTER TABLE push_items DROP COLUMN IF EXISTS origin_source;
--   ALTER TABLE push_items DROP COLUMN IF EXISTS origin;
--   COMMIT;
