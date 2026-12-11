-- 153: new-lead batches (ask 1, step 3, 2026-12-11): the switch, OFF.
--
-- Client decisions 2026-12-10: every 2 weeks, on the 1st and the 15th (UTC),
-- every client that can receive leads gets new leads bought from AI Ark for up
-- to $100, one person at a time with the database checked before each buy (so
-- a lead we already hold is never paid for). Nothing reads this switch yet:
-- the batch job is step 5.
--
-- enrich_settings 'new_lead_batches', read by scripts/lib/new-leads/settings.mjs
-- (newLeadBatchesFrom) and edited on the Companies settings sheet (admins):
--   enabled         false: no batch runs
--   mode            "preview": a batch only plans who would get what; "live" buys
--   clients         "receivers": every client that can receive leads; "listed": only tags
--   tags            the list for "listed"
--   exclude_tags    left out either way
--   usd_per_client  100: dollars of AI Ark credits per client per batch
--   usd_per_credit  null: AI Ark's price of one credit, from its invoice; the
--                   switch can't be turned on without it
--   usd_batch_cap   9000: the most dollars one whole batch may spend
--   min_balance     10000: AI Ark credits; buying stops before going under it
--   days            [1, 15]: days of the month (UTC), 1 to 28, at most 4
--   start_hour_utc  14 (6 AM Pacific)
--   first_batch     null: set to the next batch day when switched on, cleared
--                   when switched off, so switching on mid-cycle buys nothing at once
--
-- Writes this one row and nothing else. Re-running it changes nothing.
-- Back-out (a write): DELETE FROM enrich_settings WHERE key = 'new_lead_batches';
-- (a missing row reads as switched off).

INSERT INTO enrich_settings (key, value)
VALUES ('new_lead_batches', '{"enabled": false, "mode": "preview", "clients": "receivers", "tags": [], "exclude_tags": [], "usd_per_client": 100, "usd_per_credit": null, "usd_batch_cap": 9000, "min_balance": 10000, "days": [1, 15], "start_hour_utc": 14, "first_batch": null}'::jsonb)
ON CONFLICT (key) DO NOTHING;

NOTIFY pgrst, 'reload schema';
