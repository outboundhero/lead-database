-- 149: company size N/A on the AI Ark tab (client request, 2026-12-10).
--
-- AI Ark's people search filters company size by range only: it has no way to
-- ask for companies whose size it doesn't know, so a pull with size ranges
-- leaves them out. With N/A on, a client's people pulls ask AI Ark for any size
-- instead, and the worker checks each person against the client's ranges after
-- the pull (sizeCheck in scripts/lib/aiark/client.mjs): someone at a company of
-- a known size outside the ranges, or with no company at all, is marked
-- "Outside the company size" / "No company" and never added. An export job has
-- already paid for them by then; a one-at-a-time pull passes them over before
-- buying. Company pulls (Companies tab) keep the ranges.
--
-- Off for every client. It only applies next to at least one range: with none,
-- any size is asked for already. Additive only: a metadata-only column on a
-- small server-only table (RLS on, no grants to the browser roles since 123).

BEGIN;
-- A metadata-only change, but ADD COLUMN takes a brief exclusive lock: give up
-- rather than queue the AI Ark tab's reads behind a long transaction.
SET LOCAL lock_timeout = '5s';

ALTER TABLE client_people_filters
  ADD COLUMN IF NOT EXISTS employee_size_unknown boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN client_people_filters.employee_size_unknown IS
  'Company size N/A (migration 149): people pulls also keep companies whose size AI Ark does not know. They ask AI Ark for any size and drop known sizes outside employee_bands after the pull. Only used with at least one band; company pulls keep the ranges.';

COMMIT;

NOTIFY pgrst, 'reload schema';
