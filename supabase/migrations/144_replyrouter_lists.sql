-- 144: ReplyRouter's exclusion list and service-area removals, copied into the
-- Lead Database so every push leaves those contacts out (ReplyRouter's ask,
-- 2026-12-04: "since your pushes don't call us, they skip our exclusion list
-- and our service-area removals").
--
-- Written only by the push workers' sync (scripts/lib/replyrouter-lists.mjs)
-- from ReplyRouter's GET /api/exclusions/blocked and
-- GET /api/service-area/blocked?tag=; read by the push worker's check before
-- every push. Shipped OFF: enrich_settings.replyrouter_lists = {"enabled": true}
-- turns the check on (no row = off). The sync runs whenever a worker has
-- REPLYROUTER_URL, EXCLUSIONS_API_KEY and SERVICE_AREA_API_KEY.
--
-- Server-only tables: RLS on with no policies, and no grants to the browser roles.
-- Additive only; nothing existing changes.

-- One row per address ReplyRouter excludes (or once excluded: blocked = false
-- is a lifted exclusion, the contact is let back in).
CREATE TABLE IF NOT EXISTS rr_exclusions (
  email       text PRIMARY KEY,               -- lower-cased
  blocked     boolean NOT NULL,               -- false = lifted
  category    text,                           -- the reply category that excluded it ("Wrong Person", ...)
  scope       text NOT NULL,                  -- 'all': no client; 'others': every client not in own_tags
  own_tags    text[] NOT NULL DEFAULT '{}',   -- upper-cased client tags that keep the contact (scope 'others')
  changed_at  timestamptz NOT NULL,           -- ReplyRouter's change time
  synced_at   timestamptz NOT NULL DEFAULT now()
);

-- A client's leads taken out for a service-area change (per client only).
CREATE TABLE IF NOT EXISTS rr_service_area_blocks (
  client_tag  text NOT NULL,                  -- upper-cased
  email       text NOT NULL,                  -- lower-cased
  blocked     boolean NOT NULL,               -- false = let back in
  changed_at  timestamptz,
  change_id   bigint,
  synced_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_tag, email)
);

-- The places a client removed from its service area, from their removal date.
-- ReplyRouter sends the full list on every read; the sync replaces a client's rows each time.
CREATE TABLE IF NOT EXISTS rr_service_area_places (
  client_tag    text NOT NULL,                -- upper-cased
  place_type    text NOT NULL CHECK (place_type IN ('zip', 'city', 'state')),
  label         text,                         -- "Wheaton, IL", "Illinois", "60187" (for the skip reason)
  state         text,                         -- 2-letter, upper-cased (city and state places; a ZIP's when known)
  state_name    text,                         -- lower-cased state name (geo_admin1), for leads whose state is a name
  city_key      text,                         -- lower-cased, single spaces (city places)
  zip           text,                         -- 5 digits (zip places)
  removal_date  date NOT NULL,                -- the place counts from this day (UTC)
  change_id     bigint,
  synced_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rr_service_area_places_tag_idx ON rr_service_area_places (client_tag);

-- Where each copy stands, and the lease that lets one worker sync at a time.
CREATE TABLE IF NOT EXISTS rr_sync_state (
  feed          text NOT NULL CHECK (feed IN ('exclusions', 'service_area')),
  client_tag    text NOT NULL DEFAULT '',     -- '' for the exclusion list (it covers every client)
  cursor_since  text,                         -- exclusions: the last change read; service area: ReplyRouter's next_since
  cursor_after  text,                         -- exclusions: the last address read at cursor_since
  complete_at   timestamptz,                  -- exclusions: the first time the whole list was read
  full_at       timestamptz,                  -- service area: the last full read
  ok_at         timestamptz,                  -- the last sync that worked
  tried_at      timestamptz,                  -- the last attempt
  error         text,                         -- the last failure, cleared by a sync that works
  lease_owner   uuid,
  lease_until   timestamptz,
  PRIMARY KEY (feed, client_tag)
);

ALTER TABLE rr_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE rr_service_area_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE rr_service_area_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE rr_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rr_exclusions, rr_service_area_blocks, rr_service_area_places, rr_sync_state FROM anon, authenticated;
