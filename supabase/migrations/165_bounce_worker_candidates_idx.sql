-- 165: the bounce worker's candidates, in its order (2026-12-18).
--
-- WHY. The bounce-worker cron (scripts/bounce-worker.mjs) picks the leads to
-- classify with
--   WHERE bounces > 0 AND email IS NOT NULL
--     AND (bounce_checked_at IS NULL
--          OR (bounced_at IS NOT NULL AND bounced_at > bounce_checked_at)
--          OR (is_bounced = true AND bounce_type IN ('sender', 'gateway')))
--   ORDER BY bounce_checked_at NULLS FIRST LIMIT n
-- idx_leads_bounce_pending (047) holds every lead with bounces > 0 (about
-- 793,000 on 2026-12-17) in ascending order with NULLs last, so it can't serve
-- that order: the pick read the whole index, fetched each lead to test the rest
-- of the WHERE, and sorted. On 2026-12-17, with the database busy, that passed
-- the server's 2-minute statement_timeout (the 12:02 and 18:04 UTC runs failed
-- with "canceling statement due to statement timeout"), so new bounces went
-- unclassified. This index holds only the candidates (the worker's WHERE is its
-- predicate, so the planner can prove the query may use it) in the worker's
-- order (NULLS FIRST), so the pick reads the n leads it takes and stops. It
-- drains itself: a lead the worker checks leaves it (bounce_checked_at moves
-- past bounced_at; a 'sender' or 'gateway' lead's is_bounced goes false), so it
-- stays as small as the backlog. The query is unchanged. Keep its WHERE and
-- this predicate identical: if one changes, change both, or the planner falls
-- back to the old index. The one exception is the query's "email IS NOT NULL":
-- leads.email is NOT NULL, so PostgreSQL 17 drops that clause from the query,
-- and an index predicate that kept it could not be proven (tested 2026-12-18:
-- with it the planner never used the index, without it it does).
--
-- ⚠ CREATE INDEX CONCURRENTLY CANNOT RUN INSIDE A TRANSACTION BLOCK, and a run
-- of more than one statement is one. It scans leads twice (about 7.3 GB of heap
-- on 2026-12-17), longer than the server's 2-minute statement_timeout: build it
-- alone, outside any transaction, on one connection whose statement_timeout is
-- lifted for that connection only. It builds without blocking writes to leads.
--
-- Verify (each its own query):
--   SELECT indexname, indexdef FROM pg_indexes
--    WHERE tablename = 'leads' AND indexname = 'idx_leads_bounce_candidates';
--   SELECT indisvalid, indisready FROM pg_index
--    WHERE indexrelid = 'idx_leads_bounce_candidates'::regclass;  -- both true
--   EXPLAIN the worker's query: an Index Scan using idx_leads_bounce_candidates
--   and no Sort.
-- A build that was stopped (a timeout, a closed connection) leaves the index
-- INVALID (indisvalid false), and IF NOT EXISTS then skips it: drop it, then
-- create it again.
--
-- Drop (also on its own): DROP INDEX CONCURRENTLY IF EXISTS idx_leads_bounce_candidates;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_bounce_candidates
  ON leads (bounce_checked_at NULLS FIRST)
  WHERE bounces > 0
    AND (bounce_checked_at IS NULL
         OR (bounced_at IS NOT NULL AND bounced_at > bounce_checked_at)
         OR (is_bounced = true AND bounce_type IN ('sender', 'gateway')));
