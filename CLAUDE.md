# CLAUDE.md — OutboundHero Database
> Load this file at the start of every Claude Code / Cursor session.
> This is the single source of truth for architecture, conventions, and decisions.
> Forked from `opslab-database-clean copy` (Renaissance Database) on 2026-06-04.

---

## Project Overview

**What it is:** Internal B2B lead database for OutboundHero. Apollo-style filter + export UI that retains contact data, validates emails on a 45-day TTL, and feeds validated/non-bounced leads into Email Bison campaigns.

**Why we forked Renaissance:** OutboundHero needs the same filtering/export engine but with three new capabilities that don't exist in Renaissance: (a) email-type classification (general vs personal/decision-maker), (b) Reoon→FindEmail email validation with cached re-validation, (c) bounce tracking + auto-exclusion. Plus an iOS-style visual refresh of the entire UI.

**Current state:** LIVE IN PRODUCTION on Railway. All phases shipped: validation,
email-type detection, bounce classification, category enrichment, location
intelligence, client targeting, queued Bison pushes, the Bison lead mirror, and
never-contact suppression. Migrations run to **097**.

**Actual production scale** (measured 2026-09-09 — not estimates):

| Table | Rows | Size |
|---|---|---|
| `leads` | 8.72M | 14 GB |
| `bison_leads` | **12.2M** | 12 GB |
| `lead_history` | 8.71M | 1.6 GB |
| `companies` | **4.68M** | 2.8 GB |
| `push_items` | 3.32M | 1.4 GB |
| `lead_job_titles` | 1.22M | 234 MB |
| `company_locations` | 938k | 143 MB |
| `geo_locations` | 293k | 51 MB |
| `client_tags` / `client_targeting` | 209 / 187 | small |

Enrichment coverage (same measurement): **85.2%** of leads have a category
(6.85M clay / 523k bison / 47k keyword) and **69.3%** have a resolved
`location_id`. See the Bison mirror section — those numbers moved from 27% and
~50% by mirroring Bison's own custom variables back into `leads`.

`leads` carries ~48 indexes, so **any mass UPDATE on it is extremely
write-amplified** — every row rewrite touches every index. This is the single
biggest performance consideration in the codebase.

**Stack:** Next.js 16 (App Router) + Supabase (PostgreSQL + Auth + Storage) + TypeScript.

---

## What's new vs. Renaissance

| Area | Renaissance | OutboundHero |
|---|---|---|
| UI design | shadcn/ui defaults (neutral grays) | iOS-style: iOS Blue accent, frosted top bar, grouped lists, segmented controls, iOS toggles |
| `email_type` column | n/a | `'general' \| 'personal'` — detected at import from "(general)" parenthetical + role-prefix regex |
| `validation_status` + `validated_at` | n/a | `valid \| catch_all \| invalid \| pending`, 45-day TTL, populated by Reoon → FindEmail fallback |
| Bounce tracking | n/a | `is_bounced` + `bounced_at` + `bounce_source`; CSV upload page to ingest Email Bison bounce exports |
| Keyword filter | include only | include + exclude (multi-field across company_name, general_industry, specific_industry, company_overview) |
| Export gating | none | Pre-export validation pass → only `valid` + `catch_all` and non-bounced rows exit |

---

## Tech Stack

| Layer | Choice | Notes |
|---|---|---|
| Frontend | Next.js 16 (App Router, Turbopack) | React Server Components where possible |
| UI Library | shadcn/ui re-skinned to iOS | iOS primitives in `src/components/ui/ios/` |
| Database | Supabase PostgreSQL | Plan size driven by data volume (see Storage) |
| Auth | Supabase Auth | Email invites, password login, forgot password |
| Storage | Supabase Storage | Export files (5 GB bucket limit) |
| Deployment | Railway | URL TBD; set `NEXT_PUBLIC_SITE_URL` env var |
| Email validation | Reoon (primary) → FindEmail (fallback) | 45-day TTL; ~100 emails/batch |
| Filtering | Server-side RPC (`fn_filter_leads_v2`) | JSONB filters, 120s timeout |
| Exports | Streaming CSV (`/api/exports/stream`) | Direct browser download, no storage needed |

---

## Database Schema

### Core tables (inherited from Renaissance, unchanged)

`leads`, `lead_job_titles`, `companies`, `user_profiles`, `export_jobs`, `dashboard_snapshots`, `filter_options_cache`, `api_tokens`, `api_logs`, `audit_logs`, `upload_batches`, `lead_history`.

See migrations 001–027.

### New columns on `leads` (migrations 028–031)

```sql
email_type TEXT CHECK (email_type IN ('general','personal'))
validation_status TEXT CHECK (validation_status IN ('valid','catch_all','invalid','pending'))
validation_provider TEXT  -- 'reoon' | 'findemail'
validated_at TIMESTAMPTZ
validation_response JSONB
is_bounced BOOLEAN DEFAULT false NOT NULL
bounced_at TIMESTAMPTZ
bounce_source TEXT
```

New indexes: `idx_leads_email_type`, `idx_leads_validation_status`, `idx_leads_validated_at`, partial `idx_leads_is_bounced WHERE is_bounced = true`, composite `(validation_status, is_bounced)`.

### New tables

- `validation_jobs` (migration 034) — `id, export_job_id, total, completed, credits_used, status, started_at, completed_at`. Drives the export-time validation progress UI.
- `upload_batches.batch_type` (migration 035) — extends existing table with `'leads' | 'bounces'`.

---

## Email validation — background queue on Reoon daily credits (2026-09-14)

⚠ **The export-time validation pass is GONE.** It ran Reoon on up to 2,000
addresses *before streaming a row* — ~20 min of silence at power-mode speed. On
2026-09-11 an 8,451-lead export had validated 1,400 after 15 min with zero rows
sent when the user cancelled; the largest CSV ever completed through that path
was **50 rows**. Exports now stream immediately and queue their addresses at
priority 1 (fire-and-forget; a queue failure can never delay the download).

**Why a queue at all:** 8.96M of 8.97M leads had never been validated. The Reoon
account is on **daily credits** (balance API 2026-09-14: 84,698 daily, **0
instant**). At ~85k/day the full backlog is ~3 months, so the work is spread
over replenishing credit instead of paid up front (~$7.9k at instant rates).

`scripts/validation-worker.mjs` — Railway cron `validation-worker`, `17 * * * *`:

1. **Reconcile** — poll submitted Reoon bulk tasks; apply finished ones.
2. **Refill** (once per 24h, time-boxed 15 min, resumable) — queue unvalidated
   leads eligible for each of the ~69 active clients via
   `fn_client_eligibility_conditions` (cap `VALIDATION_CLIENT_REFILL_CAP`, 10k).
3. **Submit** — only if no task is in flight and the account holds **zero paid
   instant credits** (hard stop, see below): budget =
   `remaining_daily_credits − VALIDATION_DAILY_RESERVE` (2,000), claim up to
   `VALIDATION_TASK_SIZE` (25k; Reoon max 50k) and create ONE bulk task.

**First production run (2026-09-14 16:19 UTC, 337s, exit 0):** refill took
5.5 min for all 69 clients and **every client hit the 10k cap** — 690,000 queue
rows = **483,141 distinct addresses** (clients overlap). That priority-2 backlog
alone is ~6 days of daily credit; the refill tops it up every 24h. The run then
claimed 25,000 and submitted them as one Reoon task. `leads.validation_status`
count stayed at exactly 2,720 (the pre-existing export-time verdicts).

Claim order: `validation_queue` by priority (1 export, 2 client-eligible,
3 retry), then a **cursor walk over `leads` by id in bounded 100k-id windows**
(priority 4). The bounded window is deliberate — see the location-worker and
Bison-import incidents: a claim that filters a thinning cohort off an unbounded
scan eventually stops completing.

### ⚠ Results go to `email_validations`, NOT `leads.validation_status`

**Client decision 2026-09-14:** campaign push logic stays exactly as it is until
the backfill is complete. The push gate is `is_bounced = false AND
(validation_status IN ('valid','catch_all') OR validation_status IS NULL)`;
writing `invalid`/`unknown` onto leads would silently change who gets emailed
mid-backfill. `email_validations` (keyed on the address, like `suppressed_emails`)
uses the same status vocabulary, so the eventual rule change is a straight swap.
Nothing in the push or export path reads it yet. Done = the backfill cursor
wraps (`validation_worker_state.cursor.wraps ≥ 1`) with the queue empty.

### Reoon facts that shaped this (docs + probes, 2026-09-14)

- **Single-address endpoint: "no more than 5 threads".** The old export path ran
  12. Bulk tasks (≤50,000 addresses) are paced server-side, power mode.
- `GET /api/v1/check-account-balance/?key=` → `remaining_daily_credits`,
  `remaining_instant_credits`.
- ⚠ **HARD RULE (client, 2026-09-15): daily refresh credits ONLY — never paid
  instant credits.** Budget = daily balance, and the worker **refuses to submit
  anything** (exit 1, red Railway card) while `remaining_instant_credits` is
  anything but exactly 0 — including when the field is missing. Capping a task at
  the daily balance is not enough on its own: Reoon does not document which pool
  a task draws from when both are non-zero. Instant credits read 0 on all 27
  balance checks through 2026-09-15, so no paid credit has ever been spent.
  Tested with a mocked balance: instant=5 → refused, field missing → refused,
  instant=0 → normal.
- **Daily credits reset around 00:00 UTC** (1,881 at 23:17 → 92,383 at 00:19 on
  2026-09-15). Allotment is ~**92,000/day**. Measured from `validation_balance_log`.
- **`unknown` verdicts ARE refunded**, after the task completes. A 25,000-address
  task cost ~22,000 credits — the difference matches its unknown count within a
  few hundred (e.g. 84,515 → 62,329 across a task with 2,977 unknowns). That is
  why a 92k allotment validated **102,545** addresses on 2026-09-15.
- **Credits are the bottleneck, not Reoon.** Every 25,000-address task finished
  within its hour, so the day's allotment is spent by ~05:00 UTC and the worker
  then idles until the reset. Raising `VALIDATION_TASK_SIZE` would only spend the
  same credits sooner.
- **This API key is shared.** The balance fell 69 credits (84,698 → 84,629)
  before the worker had submitted anything. On 2026-09-15 the balance reached
  **0** despite the 2,000 `VALIDATION_DAILY_RESERVE`, so the other consumer
  likely used the reserve and then had nothing until the reset. Raise the reserve
  if that other usage matters.
- Bulk statuses `disabled` and `inbox_full` are not in the single endpoint's
  mapper: worker maps disabled → `invalid`, inbox_full → `risky`, role_account →
  `valid`, anything unrecognised → `unknown`.
- Observed verdict mix on the first 24 addresses: safe 9, catch_all 7,
  role_account 5, unknown 3. Tiny sample — re-measure from `email_validations`
  before drawing conclusions about the eventual gate switch.

### Crash safety (each tested)

A task is written as `claimed` before Reoon sees it; a claim older than 15 min
with no Reoon id is **abandoned and its addresses requeued** (attempts counted,
dropped after 5). A crash mid-apply leaves the task `submitted`, so the next run
re-applies — the upsert is idempotent. Only one task is ever in flight. Watchdog
exits 0 at 50 min so an hourly firing is never skipped.

**Env vars:** `REOON_API_KEY`, `DATABASE_URL` (the only two the worker needs),
optional `VALIDATION_DAILY_RESERVE`, `VALIDATION_TASK_SIZE`,
`VALIDATION_REVALIDATE_DAYS` (90), `VALIDATION_CLIENT_REFILL_CAP`,
`VALIDATION_QUEUE_MAX`. Local: `--dry-run` (no writes, no spend), `--max=N`,
`--no-refill`.

The old single-address providers (`src/lib/validation/`) remain for small ad-hoc
checks, now with a 30s per-call timeout and a hard 5-thread cap. `validateLeads`
currently has no callers.

---

## Email-type classification (NEW)

`src/lib/uploads/detect-email-type.ts` runs at import time:

- Role prefixes: `info@`, `contact@`, `hello@`, `sales@`, `support@`, `admin@`, `team@`, `office@`, `marketing@`, `noreply@`, `no-reply@`, `mail@`, `careers@`, `hr@`, `jobs@`, `press@`, `media@`, `billing@`, `accounts@`, `invoices@` → `general`
- "(general)" parenthetical anywhere in `first_name`, `last_name`, or `job_title` → `general`
- Else → `personal`

Backfill: `scripts/backfill-email-type.mjs` (10K-row chunks, idempotent).

---

## iOS design system

**Tokens** in [src/app/globals.css](src/app/globals.css):
- iOS Blue primary (`#007AFF`), iOS Red destructive, iOS Green success
- Card radius 14px, button radius 16px (pill-ish), input radius 12px
- System font stack starting with `-apple-system, BlinkMacSystemFont, "SF Pro Text"`
- Soft two-layer shadows on cards (`0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.06)`)

**Primitives** in `src/components/ui/ios/`: `ios-toggle`, `ios-segmented-control`, `ios-list-cell`, `ios-grouped-list`, `ios-sheet`, `ios-toolbar`, `ios-search-field`.

**Re-skinned shadcn** in `src/components/ui/`: button (filled/tinted/ghost iOS variants), input (taller, muted bg), card (soft shadow), tabs (segmented), dropdown/popover (frosted backdrop), dialog (rounded 20px), table (inset dividers), checkbox (iOS Reminders style).

**Layout shell:** sidebar uses grouped-list cells; top nav is a frosted `ios-toolbar`; on mobile, sidebar collapses into a fixed bottom tab bar.

**Dialogs scroll as a whole.** `DialogContent` carries `max-h-[85vh]` +
`overflow-y-auto` in [dialog.tsx](src/components/ui/dialog.tsx), so any dialog
taller than the viewport scrolls instead of clipping its bottom off-screen. Fix
overflow **there**, not per-dialog: the export popup was unreachable below the
fold for months while only `add-lead-modal` had patched it locally. Inner
scrollers (`max-h-[40vh] overflow-y-auto` on long lists) still compose fine.

---

## RPC functions

| Function | Purpose | Timeout |
|---|---|---|
| `fn_filter_leads_v2(p_filters, p_sort_by, p_sort_dir, p_limit, p_offset)` | Main filter — extended for `email_type`, `exclude_keywords`, silent `is_bounced` filter (migration 032); honours `skipCount` inside `p_filters` (086) | 120s |
| `fn_filter_leads_count(p_filters)` | The Leads page's total — its own request since 2026-10-21 (`/api/leads/count`) | 120s, then 57014 (the in-function 15s fallback never fires — see "Leads total is its own request") |
| `fn_cancel_lead_queries(p_tags)` | Cancels running Leads searches tagged `application_name = 'leads-q:<uuid>'` (`queryTag` in `p_filters`, 119); service_role only | n/a |
| `fn_lead_column_values(p_filters, p_column, p_search, p_limit, p_scan_cap)` | Per-column filter dropdown values (088); 20-name allowlist, `'__BLANK__'` sentinel | 25s |
| `fn_export_leads(p_filters, p_cursor, p_limit, p_skip)` | Export — enforces `validation_status IN ('valid','catch_all') AND is_bounced = false` (migration 033) | 300s |
| `fn_lead_filter_conditions(p_filters)` | Shared WHERE builder — browse/export gate, suppression escapable | n/a |
| `fn_client_eligibility_conditions(...)` | Client send gate — suppression NOT escapable, exclusions match by the client term rule (163: 5 characters or fewer as whole words, longer anywhere; CONTAINS from 093) | n/a |
| `fn_sync_companies(p_propagate_limit)` | Upsert companies → seed → propagate; **call in a loop** until under the limit | bounded |
| `fn_dashboard_stats()` | Full GROUP BY for dashboard | 300s |
| `fn_refresh_filter_cache()` | Repopulates `filter_options_cache` | 300s |

---

## Permission Roles

| Role | Permissions |
|---|---|
| `owner` | Everything + bulk delete + user management |
| `admin` | Everything in manager + user management + bulk delete + "Include bounced" override |
| `manager` | View + filter + export + dashboard |
| `viewer` | Filter and view leads only |

---

## Environment Variables

```
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
DATABASE_URL                  # IPv4 pooler URL (port 6543)
NEXT_PUBLIC_SITE_URL          # Public Railway URL — no hardcoded fallback in code
REOON_API_KEY                 # Email validation primary
FINDEMAIL_API_KEY             # Email validation fallback
VALIDATION_BATCH_SIZE         # default 100
VALIDATION_REVALIDATE_DAYS    # default 45
COSTING_API_KEY               # Bearer key ReplyRouter uses for GET /api/costing (web service only, ≥32 chars; unset/short = every call 500)
COSTING_ENVIRONMENT           # optional; product.environment in the costing feed (default production)
REPLYROUTER_URL               # push workers: ReplyRouter's address, for the copy of its exclusion + service-area lists (144)
EXCLUSIONS_API_KEY            # push workers: ReplyRouter's key for GET /api/exclusions/blocked
SERVICE_AREA_API_KEY          # push workers: ReplyRouter's key for GET /api/service-area/blocked
EMAILBISON_KEYS               # JSON: instance domain -> token. FOUR Bison installs
                              #   group 1: app.outboundhero.co   + personal.cleaningoutbound.com
                              #   group 2: app.facilityreach.com + personal.outboundclean.com
                              # (b2b + b2c per group; every client belongs to one group)
EMAILBISON_API_KEY            # single/default Bison token (fallback for any instance)
EMAILBISON_BASE_URL           # optional; default instance domain
OPENAI_API_KEY                # gpt-6-luna — categorize worker AI tier (preferred)
ANTHROPIC_API_KEY             # claude-haiku-4-5 — alternative categorize provider
CATEGORIZE_PROVIDER           # optional force: openai | anthropic
CATEGORIZE_MODEL              # optional model override
GOOGLE_SERVICE_ACCOUNT_B64    # base64 service-account JSON (Sheets, readonly scope)
CLIENTS_SHEET_ID              # client-groups workbook ("Sheet1" = the two group columns)
CLIENT_TRACKER_SHEET_ID       # the onboarding workbook: its "Onboarding Form Responses" tab IS the client list — needed by the WEB service too
ONBOARDING_SHEET_ID           # optional; Groups-tab workbook for /api/clients/sync-groups
CLIENT_SYNC_MAX_REMOVALS      # optional; how many clients one client sync may remove (default 25)
TAXONOMY_SHEET_ID             # category taxonomy workbook; needed on client-sync once it runs client-sync-cron (G4: its taxonomy step)
TAXONOMY_MAX_REMOVALS         # optional; how many marked families one taxonomy sync may unmark (default 5)
PUSH_RATE / PUSH_CONCURRENCY / PUSH_CLAIM_BATCH / PUSH_BATCH_FOCUS / PUSH_REFRESH_MS
                              # push-worker throughput knobs (see Push throughput)
SHARE_PUSH_KEY                # overlap sharing: Bearer key of POST /api/sharing/push/auto, on the web service AND
                              #   the enrich-worker (32+ chars; unset = share pushes off, rows stay queued)
SHARE_PUSH_URL                # optional, enrich-worker only: the push route's address when the web origin is not
                              #   the origin of AIARK_AUTO_ADD_URL
TOPUP_RUN_MODE                # optional, topup-worker: "demo" makes the pulls it starts demo runs (local work only)
PLACES_FEED_KEY               # Bearer key of GET /api/targeting/places, the places feed the GMaps scraper (gmaps-ui) reads:
                              #   web service only (no worker), the same value on gmaps-ui; 32+ chars, unset/short = every call 503
CLAY_API_KEY                  # enrich-worker ONLY: the Clay searches' Public API key (migration 158), sent only in Clay's
                              #   clay-api-key header; never on the web service, never logged or stored. The owner sets it
                              #   in the Railway dashboard, not with a CLI flag that ends up in shell history. With it the
                              #   worker's Clay loop works the Clay pulls (the Clay tab's and the lead runs'), each page
                              #   spending Clay search results. See "LinkedIn pulls on Clay's search"
CLAY_RPS                      # optional, enrich-worker: Clay calls a second (default 1; Clay allows 300 a minute per
                              #   workspace, shared with every key and the CLI)
CLAY_DEMO                     # optional: "1" turns on demo Clay searches with made-up records (local work only)
ANYAPI_API_KEY                # enrich-worker ONLY: the Facebook steps' AnyAPI key (C8), a "Run APIs" key with a daily spend
                              #   limit, saved by the account holder in the Railway dashboard; never in the repo, a log line,
                              #   the heartbeat or the database. Without it those steps are skipped and no row waits. See
                              #   "Facebook emails (C8, migration 167, 2026-12-18)"
GMAPS_UI_URL                  # web service ONLY: the scraper app's (gmaps-ui) https address alone, no path, for the Maps pull
                              #   (C5 contract v1). The owner saves it. Without it, or without MAPS_RUN_KEY, the Maps pull
                              #   says "Not connected yet" and nothing is asked of the scraper app. See "The one pull on the
                              #   Clay tab, and the Maps pull"
MAPS_RUN_KEY                  # web service ONLY: Bearer key of the scraper app's /api/database/runs (the same value on
                              #   gmaps-UI; 32+ chars, no spaces; the owner makes it and saves it on both, never in a chat).
                              #   Never logged, stored, answered or audited; the worker never holds it
```

⚠ **Env vars are per-service on Railway.** A var the crons have is not
automatically on the web service — `CLIENT_TRACKER_SHEET_ID` was missing there
until 2026-09-09, which would have made the new full sheet sync silently skip the
roster merge. When a route starts doing work a script used to do, diff the two
services' variables.

---

## Storage & compute

Target scale: 15–20M leads. Currently at **8.72M leads / 14 GB**, plus 1.6 GB
history, 2.8 GB companies, 1.4 GB `push_items` — and **12 GB of `bison_leads`**,
which nearly doubled the database. The mirror is the single largest object after
`leads`; budget for it when sizing the plan, and note that `shared_buffers`
(4,096 MB) is now a far smaller fraction of the working set than when the cache
analysis below was done.

⚠ **Disk I/O budget is the real constraint, not storage.** Supabase compute
tiers have a burst IOPS budget; exhaust it and the whole project — app
included — throttles to baseline until it refills. It has been exhausted at
least once (2026-08-07) by enrichment work. Before running anything that scans
or rewrites `leads` in bulk, check Reports → Database in the Supabase dashboard.

### Index bloat and cache pressure (measured 2026-08-19)

`shared_buffers` is **4,096 MB** against a database of ~11 GB, so the working
set does not fit in cache. Measured heap cache hit ratio was **73%** (healthy is
>99%) — that, not any single slow query, is why the whole app felt slow. Every
MB of index bloat is cache the rest of the database does not get.

`leads` had **7,971 MB of indexes on a 3,979 MB table**. Cause: 7.33M updates of
which only 758k were HOT, so ~90% rewrite all ~39 index entries. With autovacuum
on the global defaults (vacuum only after ~1.64M dead rows) the dead entries
never got reclaimed — `idx_leads_subcategory_trgm` was **62% bloat**,
`idx_leads_created_id` 46.8%, `leads_email_key` 36.2%.

Fixed by migrations **083** (drop 3 prefix-redundant indexes) and **084**
(per-table autovacuum: vacuum 0.2→0.05, analyze 0.1→0.02) plus a full
`REINDEX INDEX CONCURRENTLY` pass. Result: **7,971 MB → 4,340 MB**.

- Check bloat with `pgstatindex('idx_name')` — **btree only**; it errors on GIN.
- `REINDEX INDEX CONCURRENTLY` is safe and cheap (most indexes 10–20s): the old
  index stays valid and serving the whole time. If it is cancelled it leaves an
  INVALID `*_ccnew` index consuming space — always check
  `pg_index WHERE NOT indisvalid` afterwards and drop what you find.
- ⚠ **A zero `idx_scan` does not mean an index is droppable.** It means the
  planner has not chosen it lately. Only drop an index that is a STRICT PREFIX
  of a wider surviving index (`(a)` under `(a,b)`), which is provable, or one
  whose feature is genuinely gone. ~2 GB of zero-scan indexes were deliberately
  KEPT for this reason (name trigrams, annual_revenue, category_pending…).
- ⚠ `ALTER TABLE leads SET (...)` needs a brief ACCESS EXCLUSIVE lock and will
  hit the 2-minute timeout if a `REINDEX CONCURRENTLY` is running. Wait it out.

### statement_timeout DOES survive the SESSION pooler

The role default is **2min**. CLAUDE.md previously said `statement_timeout` does
not survive Supavisor — that is true of the **transaction** pooler (port 6543)
but NOT of **session** mode (port 5432), where `SET statement_timeout = 0` holds.
Use port 5432 for long maintenance (the 1.3 GB GIN reindex needed 205s and was
killed twice on 6543).

Known I/O-heavy patterns to avoid:
- Unbounded `fn_sync_companies()` — fixed in migration 074, keep it bounded
- `scripts/infer-company-locations.mjs` C1 pass uses **OFFSET pagination over a
  GROUP BY**, so every page re-aggregates the whole table. It also sets
  `statement_timeout = 0`, removing the safety net, and loads the entire
  no-location cohort into Node memory with no LIMIT
- `scripts/backfill-lead-locations.mjs` pass 2 loads all city-only leads unbounded

---

## Naming Conventions

- **Database:** snake_case for all tables and columns
- **TypeScript:** camelCase for variables/functions, PascalCase for components/types
- **API routes:** `/api/leads/filter`, `/api/exports/stream`, `/api/admin/invite`
- **Migrations:** `NNN_description.sql` (sequential, additive only)
- **RPC functions:** prefix with `fn_` e.g. `fn_filter_leads_v2`

---

## Key Files

```
src/app/api/leads/filter/route.ts          — Main filter API (fn_filter_leads_v2 RPC); ?count=0 = rows only
src/app/api/leads/count/route.ts           — Leads total (fn_filter_leads_count), separate from the rows; 57014 → {timedOut:true}
src/app/api/leads/cancel/route.ts          — Stops searches the Leads page gave up on (fn_cancel_lead_queries, 119)
src/app/api/costing/route.ts               — ReplyRouter costing feed (Bearer COSTING_API_KEY; reads cost_line_items, 121)
src/lib/costing/feed.ts                    — Costing feed: range/key checks, exact read + totals, integrity backstop
src/lib/costing/db.ts                      — The costing route's own 2-connection pool (fails fast)
scripts/lib/costing-store.mjs              — Costing writers' validation (spec rules) + upsert; BigInt money
scripts/costing-import.mjs                 — Invoice headers + lines -> cost_invoices / cost_line_items (dry run by default)
scripts/lib/fake-pg.mjs                    — Tiny fake Postgres for testing a route's failure paths (used by test-costing-feed)
src/lib/leads/query-cancel.ts              — Query-id registry: refuse/cancel abandoned searches (globalThis, see 119 section)
src/app/api/exports/stream/route.ts        — Streaming CSV export + validation pre-pass
src/app/api/exports/process/route.ts       — Background export (for selected IDs)
src/app/api/dashboard/refresh/route.ts     — Dashboard refresh
src/app/api/admin/invite/route.ts          — User invite (uses NEXT_PUBLIC_SITE_URL)
src/app/api/uploads/process/route.ts       — CSV lead import
src/app/api/uploads/people/route.ts        - An upload's no-email rows: where they stand, add found emails, send by hand (130)
src/app/api/uploads/found/auto/route.ts    - The worker's request to add an upload's found emails (Bearer AIARK_AUTO_ADD_KEY, 130)
src/lib/uploads/found.ts                   - A round of found emails: what it takes, settles and writes (130)
src/lib/uploads/found-run.ts               - Runs a round: the lock, the round's batch, the import in after(), settling (130)
src/components/uploads/upload-people.tsx   - The Uploads page's People box, People column and Send (130)
scripts/lib/enrich/upload-people.mjs       - Shared by the worker and the web: which client, row keys, inputs, found-email SQL (130)
scripts/lib/enrich/upload-move.mjs         - The worker's copy of an upload's no-email rows into the People table (130)
scripts/lib/enrich/upload-found.mjs        - The worker's side of the found-email hand-off (130)
scripts/lib/enrich/clay-tools.mjs          - Exact copies of Clay's normalize-company-name, extract-email-components and normalize-phone-number (G#14, G#16, G#35, P#18, P#29)
scripts/lib/enrich/ai-examples.mjs         - An AI column's Clay table examples, laid out as each request's instructions (P#61, G#49, G#19)
scripts/lib/enrich/prompt-text.mjs         - A personalisation prompt as the editor's text ({{Column}} placeholders) and back to the expression it runs (139)
scripts/lib/enrich/prompt-overrides.mjs    - A client's prompt edits put in place when its tables compile: prompt_source, text_variant (139)
scripts/lib/enrich/prompt-editor.mjs       - The prompt editor's server side: what a step may read, the view, save, reset, compile again (139)
src/app/api/enrich/prompts/route.ts        - GET/PUT/DELETE a client's own text for P#60, P#61, G#48, G#49 (139)
src/components/clay/client-setup-sheet.tsx - The Clay tab's Client setup sheet: Prompts, Location, Question variable (139)
src/components/clay/prompts-tab.tsx        - Its Prompts tab: each step's text, placeholder chips, Save, Reset to Clay original (139)
src/components/aiark/pull-panels.tsx       - The AI Ark tab's Pull companies and Find people: the pull and people panels (2026-12-12)
src/lib/aiark/sections.ts                  - The AI Ark tab's sections (?section=) and aiArkHref, the one link format to them
src/lib/companies/plain-words.ts           - The people panels' words: one Result per person found, the run line and its Details (no React)
src/components/companies/list-parts.tsx    - FullList (every value of a list, "Show all N" past 24) and Details (closed fine print)
src/components/aiark/linkedin-lists.tsx    - Every list a LinkedIn (AI Ark data) search uses, the values not sent under their reasons
src/components/aiark/linkedin-settings-card.tsx - Each client's own places and keywords: the Clay tab's search panel (variant="clay"); the AI Ark tab's card off the screens (LINKEDIN_ON_SCREENS)
scripts/lib/enrich/email-verdict.mjs       - Who found or approved a promoted address: the lead's validation status and source
scripts/lib/enrich/pull-no-email.mjs       - AI Ark pulls' people with no email: copied into the People table, found addresses handed back
scripts/lib/enrich/new-client-lists.mjs    - The worker's sweep: a new Active client joins the five pipeline client lists (2026-12-16; a Non-Cleaning or OS client every one but personalisation)
scripts/clay-fetch-tables.mjs              - Reads clients' Clay tables, read only, for the originals loads (its files hold keys: 0700/0600)
scripts/lib/enrich/seed-originals.mjs      - Loads originals: exact layout, by name, the default refresh, personalisation overlays; redacts keys
src/app/api/uploads/bounces/route.ts       — CSV bounce import (NEW)
src/app/auth/callback/route.ts             — Auth callback (uses x-forwarded-host)
src/components/filters/filter-bar.tsx      — Filter chip UI
src/components/filters/filter-email-type.tsx — Email type segmented control (NEW)
src/components/exports/export-button.tsx   — Export UI + validation progress sheet
src/components/ui/ios/                     — iOS design primitives (NEW)
src/lib/filters/build-rpc-filters.ts       — Builds RPC filter JSON
src/lib/uploads/normalize-row.ts           — CSV row normalization + email-type detection + state normalization
src/lib/uploads/detect-email-type.ts       — General/personal classifier (NEW)
src/lib/validation/validate-leads.ts       — Reoon→FindEmail orchestrator (NEW)
src/lib/validation/providers/reoon.ts      — Reoon bulk client (NEW)
src/lib/validation/providers/findemail.ts  — FindEmail fallback client (NEW)
src/lib/validation/cache-policy.ts         — 45-day TTL check (NEW)
src/types/filters.ts                       — FilterState (extended for emailType + exclude_keywords + includeBounced)
src/types/database.ts                      — Lead type (extended for new columns)
scripts/backfill-email-type.mjs            — One-off classification backfill (NEW)

── Bison mirror, routing, suppression, coverage ──
scripts/sync-bison-leads.mjs               — THE Bison mirror sync (shards, cursors, watermark, --pace)
scripts/backfill-bison-custom-vars.mjs     — per-email cv fetch (targeted; bulk goes through the mirror)
scripts/refresh-location-coverage.mjs      — precomputes client_location_coverage (npm run coverage-refresh)
src/lib/bison/esp-bucket.ts                — the per-provider routing rules: espBucket, suggestBucketFromName, receivers/routingPlan, bucketLabel (campaign routing)
scripts/lib/esp-bucket.mjs                 — its twin, the copy the push worker and the scripts read (test-esp-bucket.mts keeps them equal)
scripts/report-esp-routing.mjs             — read-only name audit of the per-provider routing; --planned simulates Reply Router's plan step by step
scripts/backfill-cisco-esp.mts             — labels Cisco-gateway B2B leads 'Cisco' by MX (a dry run unless --apply)
src/lib/db/pool.ts                         — shared pg pool for routes that bypass PostgREST
src/lib/google/sheets.ts                   — service-account Sheets reader, READONLY scope only
src/app/api/bison/push-batch/route.ts      — queues a push; STAMPS side, bucket and routing on campaigns
src/app/api/bison/push-forecast/route.ts   — net-new vs chosen campaigns (bison_leads.campaign_ids)
src/app/api/bison/push-stats/route.ts      — per-client push memory incl. lifetime block
src/app/api/leads/suppress/route.ts        — never-contact: POST suppress, DELETE unsuppress
src/app/api/clients/sync-sheet/route.ts    — full on-demand client sheet sync (the cron's merge)
src/app/api/clients/location-coverage/route.ts — reads precomputed coverage; ?fresh=1 recomputes
src/components/leads/suppress-leads-dialog.tsx — "Never contact" dialog

── Churn dates, overlap sharing, weekly top-up, never-contact inboxes (132 to 136, 2026-11-20) ──
scripts/lib/overlap-topup.mjs              - Shared names and small rules: churn cells, share states, push source, top-up marker, inbox SQL
scripts/lib/enrich/settings.mjs            - Also: overlap_sharing, weekly_topup, never_contact_inboxes defaults, switches, pools, save checks
scripts/lib/bison-groups.mjs               - Groups tab parser, churn report, recordGroupsTab, the readers' lock
src/components/clients/receive-cells.tsx   - The Clients page's churn, Groups tab and "can receive" cells (receive-notice.tsx: missing clients)
scripts/lib/share/                         - The share step: discover, wait, decide, settle, recheck, push timer, tags, prune; actions; seed
scripts/share-seed.mjs                     - Lists the leads of imports made before lead lists, one share job each, preview only
src/lib/sharing/push.ts                    - One receiver's share push: receive check, campaign pick, sides, batches
src/lib/bison/client-campaigns.ts          - The client-scoped live campaign search (export popup and share push)
src/lib/bison/push-stamp.ts                - Side, bucket and routing stamping (stampCampaigns) and the freemail split (push route, share push, promotion push, client runs)
src/app/(app)/leads/sharing/page.tsx       - The Sharing page (Jobs, Clients, Held, Low places, Backfill, General inboxes)
src/app/api/sharing/push/auto/route.ts     - The worker's share push (Bearer SHARE_PUSH_KEY, outside the session middleware)
scripts/topup-worker.mjs                   - Hourly cron: top-up cancel, weekly pass, pulls, never-contact sweep (scripts/lib/topup/)
scripts/lib/coverage.mjs                   - The one per-place coverage count (refresh, route, top-up pass)
scripts/lib/aiark/start-run.mjs            - The one AI Ark run start (route and topup-worker), places and top-up marker
scripts/lib/never-contact-inboxes.mjs      - Never-contact inboxes: read the filter, seed, dry run, apply sweep (CLI: scripts/never-contact-inboxes.mjs)

── The client list and the database backfill (138, 2026-11-21) ──
src/lib/clients/roster.ts                  - The cached client list every client dropdown reads (useClientRoster; ClientRosterPrefetch loads it in the app layout)
src/app/api/bison/client-tags/route.ts     - The client list: the session check, then one statement through getPool; Server-Timing on every answer
scripts/backfill-worker.mjs                - Hourly cron, not created yet: the database backfill, shipped off (scripts/lib/backfill/)
src/app/api/sharing/backfill/route.ts      - The Sharing page's Backfill tab: the switch, runs, passes, and a read-only preview per client

── Client places, the service area and question variables (139, 2026-11-23) ──
src/lib/clients/targeting-validate.ts      - Place parsing and checks shared by the Rules dialog, the targeting route and the location route
src/lib/clients/location-server.ts         - GET/PUT /api/clients/location: the view, the save, the lock and its log, the service area
scripts/lib/enrich/service-area.mjs        - serviceAreaFor: the one place a client's service area is chosen (pipeline column, route, question writer)
scripts/lib/questions/                     - Question variables: names, settings, render (placeholders), writer, gather, jobs (the enrich-worker's step)
src/app/api/questions/                     - The question variable routes (variables, client, context, bison, readiness, jobs, values, copy-check)
src/lib/questions/                         - Their server helpers, the popup's selection checked as push-batch checks it, Bison calls, answer types
src/components/clay/question-variable-tab.tsx - The Client setup sheet's Question variable tab (location-tab.tsx: its Location tab)
src/components/exports/question-variable-row.tsx - The export popup's Question variable row (readiness, the write job, the Bison and copy checks)
scripts/lib/push-question-var.mjs          - The push-worker's side of a batch's question variable: values, the install check, create and PATCH

── Client runs (156 and 157, 2026-12-12; step 1: the record and the plumbing) ──
scripts/lib/client-runs/settings.mjs       - enrich_settings.client_runs read and its save checked; A4's money read through new-leads/settings.mjs
scripts/lib/client-runs/link.mjs           - filters.client_run on an engine run, and the client run id its row writes stamp
scripts/lib/aiark/start-company-pull.mjs   - The one company pull start (POST /api/companies/runs and, next, the worker's client runs)
scripts/lib/aiark/linkedin-refusals.mjs    - The LinkedIn switch and "changed" refusal words, shared by the routes and the start
scripts/test-client-runs.mjs               - Local checks for client runs (settings, 156/157, the engine, the routes and pages; see "Client runs (P4)")
scripts/lib/client-runs/advance.mjs        - Step 2: making a run (createClientRun) and the worker's look that moves runs on (the two LinkedIn steps start Clay pulls; a manager's pull, trigger 'pull', too)
scripts/lib/client-runs/tally.mjs          - Step 2: what each step found, counted from the records that hold it
scripts/lib/client-runs/cancel.mjs         - Step 3: cancelling a run (its engines stopped with their own tabs' statements)
src/app/api/client-runs/route.ts           - Step 3: the runs going and history (GET), Run now (POST); manager and up
src/app/api/client-runs/[id]/route.ts      - Step 3: one run, all of it, for its page
src/app/api/client-runs/cancel/route.ts    - Step 3: cancel a run going
src/lib/client-runs/server.ts              - Step 3: the routes' reads (the list, one run, Run now's state in words)
src/lib/client-runs/words.ts               - Step 3: the pages' plain words for every status, count and plan
src/app/(app)/leads/runs/                  - Step 3: the Lead runs page and a page per run
src/components/client-runs/                - Step 3: Run now and its confirm, the Companies tab's card, the run page's parts

── The places feed for the GMaps scraper (no migration, 2026-12-14; terms 2026-12-15) ──
src/app/api/targeting/places/route.ts      - GET: every client's places and terms for gmaps-ui (Bearer PLACES_FEED_KEY, outside the session middleware, read only)
src/lib/targeting/places-feed.ts           - The feed: one read of client_targeting, one geo lookup for every ref_id, each client's version, terms and terms_version
scripts/test-places-feed.mjs               - Local checks for the feed (the key, the shape, ref_id, the version, the terms, the categories, read only, the middleware)

── The one pull on the Clay tab, and the Maps pull (C2 and C5, 2026-12-17; no migration: 161 holds both; see the section of that name) ──
scripts/lib/client-runs/pull.mjs           - The pull's steps, its plan (planPull: each stage's share, size, run/wait/skip and why), the first-pass counts, run 2 after run 1
scripts/lib/client-runs/switches.mjs       - switchedOff: the client's own switches, shared by the lead runs and a pull's plan
src/app/api/pull/route.ts                  - GET the plan for one click; POST the click (createClientRun, trigger 'pull'); manager and up
src/app/api/pull/history/route.ts          - GET every pull kind of one client, newest first, 20 a page, by chip
src/app/api/pull/maps/route.ts             - The Maps pull: GET its state (the panel's 60 s poll), POST the dry run or the start
src/app/api/pull/maps/cancel/route.ts      - POST cancels a Maps pull that is scraping or delivering
src/lib/pull/server.ts                     - The routes' reads: the plan as the page shows it, an open pull's stages, the history
src/lib/pull/maps.ts                       - The Maps pull: the scraper app's four calls (Bearer MAPS_RUN_KEY), maps_runs, the checks, the poll, cancel
src/lib/pull/types.ts, words.ts, page.ts   - The answers' shapes, the plain words, and the page's rules (pure: the tests run them for real)
src/lib/pull/href.ts                       - pullHref: /leads/clay?client=TAG&clay=pull, the one link to the section
src/components/pull/                       - The section (a sheet on the Clay tab): the Pull card, the Maps pull button, the history
scripts/test-maps-pull.mjs                 - Local checks for the Maps pull (a scraper app stand-in on 127.0.0.1, a made-up key)

── LinkedIn pulls on Clay's search (158 and 159, 2026-12-14; run 2 with 161, 2026-12-15; C10's count with 166, its engine, its routes and its card, 2026-12-18; see the section of that name) ──
scripts/lib/clay/client.mjs                - Clay's client: the key in its header only, one call at a time, every answer sorted (429, 402, 404, 5xx)
scripts/lib/clay/quota.mjs                 - The allowance, the 15% reserve, a 402's pause, and clay_quota
scripts/lib/clay/fields.mjs                - Clay's own values, pinned: industries, sizes, company types, countries, seniority
scripts/lib/clay/query.mjs                 - The queries from a client's Clay lists, places and keywords, and what gives way when one is too long (run 2's T3 queries too)
scripts/lib/clay/start.mjs                 - startClayPull: every check, then the tables, the delivery and the queued pull (the Clay tab and lead runs; run 2's plan and Start); a count's Start, Keep counting, Stop here and Continue (C10 step 3); the count card's reads (C10 step 4)
scripts/lib/clay/runs.mjs                  - The engine: one page a slice, written in one statement, the dedupe, every answer acted on (run 2 role by role; counts, C10 step 3)
scripts/lib/clay/count.mjs                 - A count's own numbers and stop words (C10 step 3), pure: the engine, the Start and the count card (countCardOf, step 4) share it
scripts/lib/clay/map.mjs                   - A Clay record as a Companies or People row's inputs (P#1 for a person); run 2's match back (matchedJobAt)
scripts/lib/clay/companies.mjs             - Run 2's companies: which of a client's Companies rows qualify, and why the others are left out (read only)
scripts/lib/clay/asks.mjs                  - Run 2's companies settled by the worker's sweep (found, all_roles), so the days before a new round count from then; AI Ark company rows queued again once their ask settles
scripts/lib/clay/labels.mjs                - The pulls' names (CLAY_LABELS), run 2's too
scripts/lib/clay/refusals.mjs              - Why a pull can't start, in the words the routes and the lead runs share (a count's too: clay_count, the disk line, the counts' own switch)
scripts/lib/clay/health.mjs                - The worker's free reads of Clay for its heartbeat (info.clay)
scripts/lib/clay/demo.mjs                  - The stand-in Clay for the tests and CLAY_DEMO=1 (made-up records)
src/app/api/clay/search/                   - setup, runs (GET to poll, POST to start), runs/cancel, runs/continue, count, count/stop (C10 step 4), pause/clear (admins)
src/lib/clay/server.ts                     - The Clay routes' reads (types.ts: what the panel reads); the count card's setup and views (C10 step 4)
src/lib/clay/sheet.ts                      - The Find People sheet's choice (run 1 or run 2): its words, refusals, estimate and each pull's counts; the count card's words (C10 step 4)
src/components/clay/clay-search-sheet.tsx  - The Clay tab's search panel, for both pulls (Find People's choice of run 1 or run 2), and the count card, How many match? (C10 step 4)
scripts/test-clay.mjs                      - Local checks for all of it (the stand-in, the local database, the shared lock)
supabase/migrations/158_clay_search.sql    - The Clay tables, the two widened checks, the setting seeded off
supabase/migrations/159_linkedin_sources_off.sql - LinkedIn (AI Ark data) switched off, run after the pilot
supabase/migrations/161_pull_trigger_clay_company_asks.sql - Run 2's clay_company_asks; the 'pull' trigger and maps_runs (the one pull and the Maps pull use them since 2026-12-17)
supabase/migrations/166_clay_count_add.sql - C10 step 2: clay_runs.purpose (pull, count, add), the size by it, the one-open rules, the counted records' index; inert
scripts/fixtures/migration-166.mjs         - apply / back-out / status of 166 on the shared local database, until 166 is on main

── New York, the Bronx and accents (162, 2026-12-16; the boroughs and the lead rule, 169, 2026-12-19; see the section of that name) ──
supabase/migrations/162_city_aliases_accents.sql - fn_city_key, geo_city_aliases ("New York" and "Bronx" in NY), fn_city_ids, the send gate through it
supabase/migrations/169_city_parts.sql     - Placeholder number: geo_city_parts (New York City's five boroughs), fn_entry_city_ids, the send gate through it
scripts/lib/city-aliases.mjs               - The same aliases and parts for the JavaScript (CITY_PARTS), the lead rule (zipPlace: no ZIP or a Manhattan ZIP is Manhattan), keptSpellings, entryNames, zipChangeSql (a write that changes a placed lead's ZIP)
scripts/lib/aiark/geo.mjs                  - citySpellings (the names a city goes out under to AI Ark and Clay, its parts' too), leadKeyIn (a person's or office's key, the lead rule with no ZIP), entryKeysIn
scripts/backfill-nyc-manhattan.mjs         - The stored rows for the lead rule: leads, the company cache, AI Ark's registry keys; dry run, apply with an undo file, undo
scripts/fixtures/migration-162.mjs         - apply / back-out / status of 162 on the shared local database (kept: 162 is on main)
scripts/fixtures/migration-169.mjs         - apply / back-out / status of 169 on the shared local database, until 169 is on main (the nycb gate runs it around every suite)
scripts/fixtures/openai-stub.mjs           - OpenAI's chat answers for a child process (node --import), for the inference's and the resolver's tests
scripts/test-lead-places.mjs               - Local checks for a lead's edit, the company inference, the Unresolved queue's save, its AI resolver and the backfill's leads and cache parts

── Duplicate rows and the 3-month general email rule (C6 and C7, 164, 2026-12-17; the street rule, option B, 2026-12-18, and its website refinement, 2026-12-19; see the sections of those names) ──
supabase/migrations/164_company_records_search_ledger.sql - Five server-only tables, enrich_companies.duplicate_of, enrich_contacts.moved_from, three settings
scripts/lib/enrich/company-key.mjs         - The company key, a row's base (cleaned name, city and state; the no-name and no-place forms; splits), and the listing key; pure, the web imports it
scripts/lib/enrich/company-key-lists.mjs   - The lists a website is checked against and the splits (keyLists), the shared websites' count and refresh
scripts/lib/enrich/domain.mjs              - Also the host lists the key reads (directories, website builders, link pages) and hostProblem
scripts/lib/enrich/company-street.mjs      - The street rule (option B) and its website refinement: the street key, the website (siteKeyOf), the record keys, the claim's decision table, the look after a claim and the sweep's, the backfill's plan; pure
scripts/lib/enrich/company-records.mjs     - The "Duplicate of" step (company_record): the claim (the street rule's under the base locks), takeovers (a deleted holder's answers with them), the engine's gate, the worker's sweep, splits
scripts/lib/enrich/project-contacts.mjs    - Also: contacts follow the company's own row (projectContact, followOwnRows) and the relists of a move (stage 10)
src/app/api/enrich/rows/route.ts           - Also: deleting an own row puts its duplicates' contacts back under them first (stage 10)
scripts/lib/enrich/company-records-words.mjs - The settings sheet's three read-only sentences (the duplicate check, the days, the bulk write limit)
scripts/lib/enrich/search-ledger.mjs       - The 3-month rule: the record, its per-column merge, the engine's pass (another row's answer only within one C6 own row), pruning
scripts/lib/enrich/search-ledger-words.mjs - Its notes, the cell panel's line, the Companies tab's date, the worker's log lines; a row's C6 own row (OWN_ROWS_SQL) and its company's answers (answersForRow)
scripts/lib/enrich/engine.mjs              - Also: the gate on duplicates and the 3-month rule's pass; its writes are enrich_memory and enrich_search_ledger
scripts/lib/enrich/headroom.mjs            - The bulk write limit: database + WAL against company_pipeline.bulk_write_limit_gib
scripts/lib/enrich/worker-check.mjs        - Does every worker seen in the last 2 minutes list a capability
scripts/lib/enrich/bulk-write.mjs          - The bulk scripts' read-only and retried transactions (SET LOCAL only)
scripts/lib/enrich/recompile.mjs           - The recompile's plan and refusals (no change that would pay again; no input of "Duplicate of" taken away), for the kinds a run chooses
scripts/lib/enrich/duplicate-backfill.mjs  - Today's duplicates: the scan (the office's street, the input website), the plan (the street rule's, base by base), the review file, verdicts, --apply under the base locks, the listing check (and its dry-run count), --undo
scripts/lib/enrich/ledger-seed.mjs         - The search record's seed from past searches
scripts/recompile-pipeline-tables.mjs      - Every client's three pipeline tables brought up to date (dry run, then --apply; --kinds=companies for the Companies tables only)
scripts/mark-duplicate-companies.mjs       - Today's duplicates (dry run and review file, --verdicts, --apply, --undo)
scripts/seed-search-ledger.mjs             - Past general email searches into the search record (dry run, then --apply)
src/lib/enrich/search-ledger.ts            - The screens' reads of the record (the cell panel's line, the Companies tab's dates; on the check, a row's own company's answers only)
scripts/test-company-records.mjs           - Local checks: the key, its lists, the settings, 164, the bulk write limit, C7's rules, the street rule (pure), the SQL in these sections
scripts/test-duplicate-backfill.mjs        - Local checks for today's duplicates under the street rule (the review sample's shapes, made up; the base locks)
```

```
── Facebook emails (C8, 167, 2026-12-18; see "Facebook emails (C8, migration 167, 2026-12-18)") ──
supabase/migrations/167_facebook_found_by.sql - enrich_companies.found_by may say facebook, with its back-out
scripts/lib/enrich/facebook.mjs            - Pure: Facebook page links and keys, name words, the city followed by its state, the rule over a search's results, the location check
scripts/lib/enrich/anyapi.mjs              - The AnyAPI adapter: the two APIs and their price caps, the Idempotency-Key, the day's calls, the dollars, the pauses
scripts/lib/enrich/facebook-actions.mjs    - The five actions of the Facebook columns (the free link, the search, the pick, the page read, the check)
scripts/lib/enrich/company-template-v2.mjs - Also: the six Facebook columns after C#36, FACEBOOK_ELIGIBLE, C#36's instance, the four outcomes
scripts/lib/enrich/page-read.mjs           - Also: readSite lists the Facebook page links of the pages it read, when asked (a client on the switch)
scripts/lib/enrich/recompile.mjs           - Also: RECOMPILE_NEW_PAID, the Facebook paid columns a recompile may add behind their switch
scripts/fixtures/anyapi-standin.mjs        - AnyAPI's stand-in for the tests (a made-up world, faults, idempotency)
scripts/fixtures/migration-167.mjs         - apply / back-out / status of 167 on the shared local database; test-companies.mjs (E4) runs 167 again through it
scripts/test-facebook.mjs                  - Checks with no database: the helpers, the adapter against the stand-in, the six columns through runRow
```

```
── Onboarding categories in the places feed (G4, Gmaps' C12; migration 168, 2026-12-18; see the section of that name) ──
supabase/migrations/168_target_categories.sql - client_targeting.target_categories, lead_categories' family marker
scripts/fixtures/migration-168.mjs         - apply, back-out and status of 168 on the shared local test database; test-target-categories.mjs reads 168 through it
scripts/lib/target-categories.mjs          - The categories' pure rules: a reply's list, each client's plan, the stored value, a target-only edit
scripts/sync-taxonomy-from-sheet.mjs       - The "Category:" families into lead_categories, marked, in one transaction (nothing deleted by default)
scripts/client-sync-cron.mjs               - client-sync's firing: the taxonomy sync, then the client and targeting syncs and the refreshes
scripts/test-target-categories.mjs         - The sync's categories paths, the AI stubbed (needs 168)
scripts/test-taxonomy-sync.mjs             - The taxonomy sync and the runner, Google stubbed, in a rolled-back transaction
scripts/fixtures/chat-stub.mjs             - The OpenAI chat completions stand-in the targeting sync's suites share
```

```
── Crash fixes: the filter-cache refresh and the location worker (migration 170, 2026-12-21; see "One read of leads, once a day" below) ──
supabase/migrations/170_filter_cache_single_scan.sql - fn_refresh_filter_cache in one scan of leads; same eleven lists, row for row
scripts/lib/filter-cache-window.mjs        - The refresh's daily window: 06:00-09:00 UTC (FILTER_CACHE_HOUR_UTC moves it); pure
scripts/refresh-filter-cache.mjs           - Refreshes only in that window (--force: any hour); outside it, nothing and exit 0
scripts/backfill-lead-locations.mjs        - Pass 1 and 1b are one 5,000-lead keyset walk; each lead still goes to the code or the name pass
scripts/test-filter-cache.mjs              - The window, and 113's body vs 170's on made-up leads in one rolled-back transaction (local only)
── The held inbox at the same website in the same town (171, 2026-12-21; see "Company pipeline", the held-inbox bullet) ──
supabase/migrations/171_held_inbox_site_town_idx.sql - The index the lookup reads (domain, city, state, where general_email is set); CONCURRENTLY, run alone
scripts/lib/enrich/same-site-inboxes.mjs   - held_general_email's third lookup: the bounded read, the index check (every 5 minutes), option B, the row's own finds left out, never throws
scripts/fixtures/migration-171.mjs         - apply / drop / status of 171 on the shared local database; test-companies.mjs (C3b) builds and drops it through it
```

⚠ **Legacy vs live scripts.** `scripts/` also holds ~20 one-off and
Renaissance-era importers (`import-leads.mjs`, `import-final.mjs`,
`merge-*.mjs`, `update-*.mjs`, `upload-to-staging.mjs`, the `clean-*-column.mjs`
location passes, `location-round2.mjs`, `ai-state-pass.mjs`). They are historical
records of one-time data repairs, **not** maintained entry points — do not treat
their presence as evidence of a live pipeline. The scripts wired to npm/Railway
are the ones in `package.json`.

---

## Bounce classification (NEW)

Bounces are split into contactable vs dead by `scripts/bounce-worker.mjs`, a
**separate Railway cron service in the same project** (same repo; start command
`node scripts/bounce-worker.mjs`, schedule **`0 */6 * * *`** — every 6 hours,
NOT the `*/15` this doc previously claimed).

For every lead with `bounces > 0` not yet checked (or re-bounced since last
check), the worker calls Email Bison
`GET /api/leads/{email}/replies?folder=bounced` (the endpoint accepts the
lead's email as the id) and classifies the NDR text:

| `bounce_type` | Meaning | Effect |
|---|---|---|
| `sender` | Our sending inbox's fault (auth/quota/reputation/rate-limit) | `is_bounced` → **false**, lead restored |
| `gateway` | Recipient security gateway (Proofpoint, Mimecast, Barracuda, EOP…) — migration 063 | `is_bounced` → **false**, lead restored |
| `group` | NDR names other recipients, never the contact — a distribution-list failure — migration 070 | `is_bounced` → **false**, lead restored |
| `policy` | "Blocked by recipient policy" — migration 072 | `is_bounced` → **false**, lead restored |
| `hard` | Recipient genuinely invalid / no such mailbox | stays excluded, never exported |
| `unknown` | No bounce reply found or ambiguous | treated like hard, reviewable |

**Client rule (2026-08-06): only a genuinely invalid address counts as a real
bounce.** Policy blocks and gateway rejections are recoverable, so four of the
six verdicts restore the lead.

**Except an address that is `out` in `bounce_recovery` (a hard bounce on any
install, any date; bounce recovery, migrations 150-151):** the worker never
un-bounces it. A `sender`/`gateway`/`group`/`policy` verdict for it is written
as `hard`, `is_bounced` stays true, and the reason starts "[kept bounced: hard
bounce on another install …]" (`finalVerdict`, `isOutAddress`; the run's last
line counts them as `kept_out`; its first line says "out check on"). Before
2026-12-18 the worker undid that rule: about 37% of its backlog, the July-August
imports, were `out` addresses. Test: `scripts/test-bounce-worker-out.mjs`.

Columns (migration 047): `bounce_type`, `bounce_reason` (NDR snippet),
`bounce_checked_at`. The leads-page "Bounced" chip ("Include undeliverable",
visible to all roles) un-hides hard/unknown leads in the table; exports always
exclude them.

`node scripts/bounce-worker.mjs --test-classifier` passes 40/40 (2026-12-11:
"no such recipient" beats a gateway name, Microsoft 5.4.1 is hard, 5.7.237
"your organization's outbound email has been blocked" is `sender`).

### Bounce recovery (migrations 150, 151, 154, 155; 2026-12-10/12)

Client decisions 2026-12-10: every bounce is read, a hard bounce stays out,
everything else is re-checked and the valid ones come back.

- **Read:** `scripts/bounce-folder-scan.mjs` walks each install's bounced
  folder (read-only, sliced by reply id, `--resume`, `--below-scan` for older
  bounces). The files live outside the repo and outside iCloud.
- **Load:** `scripts/bounce-recovery-load.mjs` writes one `bounce_recovery` row
  per (install, address): the latest bounce, its verdict, the Bison id and
  status the scan saw, and the address class: `out` (a hard bounce on any
  install, any date) or `recheck`. Hard always wins; a class only moves
  recheck → out.
- **Switch:** `enrich_settings.bounce_recovery`, with keys `enabled`,
  `flag_out`, `restore`, `bison_reset` (Bison writes; off unless true),
  `repush` (the put-back below; off unless true), `repush_keep_free` (default
  0), `recheck_priority` and `recheck_max_per_run`. Every script is a dry run
  without `--commit`.
- **Re-check:** `scripts/bounce-recovery-recheck.mjs` queues the addresses
  with no usable result into `validation_queue` (Reoon daily credits, as
  every check). An address validated within `VALIDATION_REVALIDATE_DAYS` is
  never queued, because the worker would drop it. It reads in slices of
  `--slice` addresses (default 10,000; lib `recheckPick`), each its own short
  read-only query, with the same breakdown and order as one read: one read over
  all ~1.1M addresses never finished under load (2026-12-18).
- **Apply:** `scripts/bounce-recovery-apply.mjs` has two actions, `flag_out`
  (marks an `out` address's lead bounced/hard) and `restore` (un-marks a lead
  our database holds as bounced once its check says valid). Every change is
  logged in `bounce_recovery_changes` with the fields before and after;
  `--undo <run>` takes a run back.
- **Bison's own mark:** `scripts/bounce-recovery-bison.mjs` (154). About 98%
  of re-check addresses are not bounced in our database at all; Bison's
  "bounced" status on the install where they bounced is what blocks them.
  - The step sets such a contact to `unverified`
    (`PATCH /api/leads/{id}/update-status`) when its check says valid under the
    restore rule, and only if the contact still reads `bounced` and is the same
    address. An `unsubscribed` contact is never touched.
  - The campaign it bounced in keeps its own "bounced" row, so it is never
    emailed there again.
  - Every contact looked at is logged in `bounce_recovery_bison`.
  - `--max` (at most 20,000) is required with `--commit`.
  - `--undo <run>` sets the contacts that still read `unverified` to
    `unsubscribed`, because Bison can't set "bounced" back.
  - `--undo <run> --only-out` takes back only the contacts whose address is
    `out` now (a hard bounce on any install, e.g. found by a later read of
    older bounces); the rest of the run stays reset. Run it once per
    `bison_reset` run that holds such contacts.
- **Back into campaigns:** `scripts/bounce-recovery-repush.mjs` (rules in
  `scripts/lib/bounce-recovery-repush.mjs`). After the reset no push sends a
  contact back to its own client, because pushes leave out leads already sent
  for the client. This step queues ordinary push batches, one per client and
  target campaign, naming only that campaign with its role and routing stamp
  (`push_options.source` `bounce_recovery`, `routing: 2`, no skipAlreadySent).
  The push worker runs them unchanged. Run by hand; no Railway job; run it from
  an up-to-date checkout (`git pull` first): the worker cancels a put-back batch
  from a checkout older than the per-provider routing that names a
  per-provider campaign, and its contacts wait again.
  - Target, by the per-provider routing (TASK-5B Step 2, `targetFor`): the
    contact's bucket is `espBucket` on the install's side (its ESP on B2B, its
    address on B2C). S is the client's "TAG: …" main campaigns on the install
    where it bounced (not Nurture, not finished: paused, launching and unknown
    count) whose name names a bucket (a bespoke one never does), the one it
    bounced in included. The receivers of the contact's bucket in S (its exact
    campaigns, else the old catch-all covering it), minus the one it bounced
    in, give the candidates; the target is the single one that is Active or
    Draft. None (the reason names any candidate that is not open), or two: it
    waits. So a contact whose own campaign exists but is paused (the SEG hold),
    or is the one it bounced in, waits and never falls through to an open
    catch-all. The batch is stamped with the target's role and its covers over
    S.
  - Skipped for good: the client already emailed it from another campaign
    (live read there, our copy of its other installs), it ever replied or
    showed interest, the address side is not the install's, the install is not
    one of the client's saved ones, client unknown or unclear, never-contact,
    'out', bounced again after the reset, ReplyRouter's lists, removed as a bad
    fit. One entry per client and lead across installs.
  - Waits, looked at again every run: the client can't receive leads, its
    ReplyRouter hard reset is running, already in another push for the client,
    no room (the cap minus Bison's count, what is on its way and
    `repush_keep_free`), the question variable not written, or the live read
    can't confirm (fails closed).
  - `--commit` needs `enabled`, `repush`, `--max` (at most 20,000) and
    ReplyRouter's hard-reset feed. `--check-live N` (dry run) reads N contacts.
  - Log: `bounce_recovery_repush`, one row per contact (waiting, queued,
    placed, dropped, skipped, with why); runs `repush` and `repush_undo`;
    `--report [run]`. Every run settles first: placed after a read-back (2 per
    batch, all when one is missing, 10 minutes after the batch finished); held
    at the cap or cancelled: waiting; refused or left out: dropped; contacts
    'out' since are reported.
  - Undo: `--undo <run> [--commit]` cancels the run's open batches, waits until
    every item has finished and 10 more minutes (run it again until it says
    so), queues each placed contact for removal from its target only (reason
    `bounce_repush`, every row counted, clashes reported) and marks the rows
    undone (never queued again). Then
    `bison-campaign-removal-worker.mjs --reason=bounce_repush`, `--dry-run`
    first; it keeps anyone who replied. Stop a run with the undo: a cancel on
    the Exports page only sends its contacts back to waiting. Retry, the
    24-hour double-push warning and the refill's held leads leave these
    batches out.
  - Canary: the first `--commit` is `--max 20`, then a live read-back of those
    contacts in their new campaigns and a look at bounces before anything
    larger.
- **Tests:** `test-bounce-recovery-load.mjs`, `test-bounce-recovery-apply.mjs`,
  `test-bounce-recovery-bison.mjs` and `test-bounce-recovery-repush.mjs` (fake
  Bison, the real push and removal workers), all local only.

---

## Category enrichment (NEW)

**Bison is the primary source.** Leads arrive with `category` / `subcategory` /
`additional category` personalization variables (client enriches natively in
Bison); the import ingests them (`category_source='bison'`). The AI layer is a
FALLBACK for leads that arrive without category data, and it is **cached per
company** — a company name categorized once (by Bison or by the worker) is
never re-processed.

**Companies table** (migration 049): unique identity = company name + city +
state (normalized `company_key` generated column). `fn_sync_companies()` —
called after every import and by the worker — (1) upserts companies from
leads, (2) seeds company categories from categorized leads, (3) propagates
cached company categories to uncategorized leads.
Legacy `UNIQUE(domain)` was dropped (many businesses share gmail.com).

⚠ **"Expected ≤50k companies" was wrong by 26×** — and it has grown again. As of
2026-09-09 production has **4.68M** companies, **932k** of them still
uncategorized (that is the AI tier's remaining bill, ~$37 at 4o-mini rates).
Plan cost and runtime against the real number, and re-measure — it moves.

**Precedence is Bison/Clay > keyword > AI.** Current lead coverage: 85.2%
categorized — 6.85M `clay`, 523k `bison`, 47k `keyword`, **0 `ai`** (the tier has
never run in production). The cheap sources did most of the work; run them to
exhaustion *before* paying for AI.

⚠ **`fn_sync_companies` signature history — read before touching it.**
Migration 049 created the 0-arg form; 050 created `(p_propagate_limit integer)`.
`CREATE OR REPLACE` only replaces a MATCHING signature, so 050 added a second
overload instead of replacing, and a no-arg call became ambiguous
(`ERROR: function fn_sync_companies() is not unique`, SQLSTATE 42725). That
silently broke `/api/uploads/process` (error only `console.error`'d, so imports
reported success while never syncing companies) and crash-looped the categorize
worker. **Migration 073 drops the 0-arg overload; 074 changes the default from
NULL to 50000** so no-argument callers get the BOUNDED propagation branch
instead of a single UPDATE across 8.19M leads × 1.32M companies.

**Fallback worker** `scripts/categorize-worker.mjs` (Railway cron, schedule
**`0 3 * * *`**, start command `node scripts/categorize-worker.mjs
--keyword-only` — the AI tier is switched OFF in production), per
still-uncategorized COMPANY:

| Tier | Method | Cost |
|---|---|---|
| 0 | Taxonomy keywords vs company name (weight 3) / domain / sample question; single strict winner | free |
| 1 | AI: `gpt-6-luna` with its reasoning off (default, via `OPENAI_API_KEY`; `CATEGORIZE_MODEL=gpt-4o-mini` goes back) or `claude-haiku-4-5` (via `ANTHROPIC_API_KEY`), 25 companies/call, strict JSON schema (category enum) | ~$0.00004/company on 4o-mini; Luna's list price is lower (not measured here) |

Taxonomy lives in `lead_categories` (seed: `npm run seed-categories file.json
[--replace]`). Manual assignments never overwritten; `Other` = nothing fits.
Filter chips: Category + Subcategory (include/exclude, mirror ESP; migrations
048/049 wired them into `fn_filter_leads_v2` + `fn_export_leads` +
`fn_refresh_filter_cache`).

⚠ **`syncCompanies()` now loops** on `SELECT * FROM fn_sync_companies($1)`
[50000] until a round returns `leads_propagated < LIMIT` (80-round safety cap).
The function returns `TABLE(companies_inserted, companies_seeded,
leads_propagated)` — read the right column. Selecting a nonexistent column
yielded `NaN`, an infinite loop, and an unhandled pg error.

**To turn the AI tier on** (pending client cost approval): drop `--keyword-only`
from the Railway start command, confirm `OPENAI_API_KEY` is set on
`categorize-worker` and that `CATEGORIZE_MODEL` / `CATEGORIZE_PROVIDER` are empty
(they are, 2026-12-08; a value there replaces the `gpt-6-luna` default), deploy the
latest commit (a push does not redeploy workers), then
`DELETE FROM worker_locks WHERE key='categorize-worker'`.
The loop fix is already shipped, so the historical blocker is gone.

## Live Bison read (NEW)

`GET /api/bison/campaigns` proxies Email Bison's campaigns API in real time
(30s in-memory cache, `?fresh=1` bypasses) so campaigns created in Bison are
visible immediately for routing/location searches. Session-authenticated;
requires `EMAILBISON_API_KEY`.

## Push leads to Bison campaign (NEW)

The export popup (`column-selector.tsx`) has a destination toggle: **Download
CSV** (existing streaming export) or **Push to Bison campaign** (live campaign
picker). Push = `POST /api/bison/push` → `src/lib/bison/push-leads.ts`, a
two-step flow confirmed against docs.emailbison.com:

1. `POST /api/leads` — create/upsert each lead in Bison (enrichment sent as
   custom_variables: category/subcategory/city/state). Returns the Bison lead id.
2. `POST /api/campaigns/{id}/leads/attach-leads` `{ lead_ids: [...] }` — attach.

Bison lead ids are per-workspace, so leads are always created in the target
campaign's workspace (Bison upserts by email) rather than reusing a stored
`bison_lead_id` from another workspace. Synchronous, capped at 5,000/push
(client "pulls" are targeted). Gated on `EMAILBISON_API_KEY`.

Bison API semantics are aligned with the corofy enrich-worker (runs against
live Bison in production daily): id read `data.id ?? id`, and POST /api/leads
does NOT upsert — duplicate email errors are handled via find-by-search + PUT
refresh in both the sync lib and push-worker. Cross-workspace routing rules
(item 6) are pending the client call.

## ⚠ Bison caps every page at 15 rows — enumerate in PARALLEL (2026-08-25)

`/api/campaigns` ignores `per_page` and `limit` and always returns 15 rows, so
the page COUNT drives the cost. Measured install sizes:

| Install | Campaigns | Pages |
|---|---|---|
| `app.outboundhero.co` | 1,429 | 96 |
| `personal.cleaningoutbound.com` | 457 | 31 |
| `app.facilityreach.com` | 330 | 22 |
| `personal.outboundclean.com` | 315 | 21 |

`/api/bison/campaigns` used to chain `links.next` serially with a 20s
per-instance budget and `MAX_PAGES = 50`. Both limits were hit silently:
facilityreach stopped at page 16 (so its CCGCT campaigns, which sit later, were
absent from the picker entirely — the reported "why do I only see 3 installs?"),
and outboundhero was cut at page 50 of 96. The picker showed 1,777 of 2,531
campaigns and looked complete.

Now: read `meta.last_page` from page 1 and fetch the rest with
`PAGE_CONCURRENCY = 8`. All four installs, 2,531 campaigns, **12s, zero errors**.
Anything still short of `meta.total` is reported per instance and rendered
above the picker list — an incomplete list must never look complete.

**Prefer `?search=<term>`** where possible: it returns every match in ONE page
(9 CCGCT campaigns in 1.8s vs 22 paged requests). Both the client-tag scope and
the picker's free-text box use it, so those paths are always complete regardless
of install size.

## Queued Bison pushes (NEW — the default push path)

The export popup's Bison destination is a **multi-select** (workspace-grouped;
selections keyed `instance_url#id` since ids collide across instances) and
queues instead of pushing synchronously: `POST /api/bison/push-batch` inserts a
`push_batches` row (migration 052) and returns instantly — no 5k cap. Every
selected campaign gets every lead.

`scripts/push-worker.mjs` (always-on Railway service, `npm run push-worker`)
processes batches corofy-style: keyset-paginated gather through
`fn_lead_filter_conditions` + the eligibility gate → `push_items`; per item the
lead is created once per DISTINCT instance (`bison_ids` persisted BEFORE any
attach — crash recovery never duplicates), attached per campaign in chunks of
100, `sent` only when attached to ALL targets; 3 retries (deterministic 4xx
fail immediately), claim-token fencing, stale reclaim (items 10m / stranded
gathers 15m), per-instance 5 req/s throttle. `PUSH_WORKER_ONCE=1` drains and
exits (cron-style testing).

Exports page shows a "Bison pushes" panel (`GET /api/bison/push-batches`, 4s
poll while active) with per-batch progress + cancel
(`POST /api/bison/push-batches/cancel`). The synchronous `/api/bison/push`
remains for API consumers.

### New or reused: every push item is marked (migration 152, 2026-12-11)

So reply rates can be compared between leads new to the database and leads
already in it, `trg_push_item_origin` (BEFORE INSERT on `push_items`, function
`fn_push_item_origin`) sets three columns as the gather writes each row. That
covers every kind of push (Leads > Export, the companies pipeline's automatic
pushes, share and top-up pushes, refills, resets); the push worker has no part.

- `origin`: `new` when the lead came from a pull (any `leads.source` but
  `Email Bison`, in any case or spacing; an upload with no source counts as a
  pull), entered the database in the last 30 days, and was never pushed
  before; `reused` otherwise; NULL for rows written before 152, a lead id with
  no lead, or a row the trigger could not mark (an EXCEPTION block writes the
  row unmarked: a push is never refused over its mark).
- `origin_source`: `leads.source` at push time.
- `lead_created_at`: the lead's first `lead_history` 'created' entry (written
  by `trg_lead_history_insert`). NOT `leads.created_at`: an upload's "Created
  Date" column (`src/lib/uploads/constants.ts`) can set that to any date. A
  lead with no 'created' entry predates that trigger and is reused.

"Pushed before" = a row of another batch for the lead that is `sent`, or
`pending`/`pushing` in a batch still `pending`/`scoring`/`gathering`/
`processing`. A failed or skipped row, or one left in an errored or cancelled
batch, never went out and does not count. Any client's batch counts (a lead
shared to a second client is reused there). Nothing is backfilled: the
comparison starts when 152 is applied.

- ⚠ **No `SET search_path` on this function.** Together with the EXCEPTION
  block it made a 5,000-row gather chunk 5x slower (local, side by side:
  1.4–1.7 s against 0.24–0.33 s; no trigger 0.1 s). Every table is
  schema-qualified instead. A local timing must plan with index scans
  (`enable_seqscan = off` on its own connection, as the test does): on the
  near-empty local tables the planner reads `push_items` whole for every row.
- Production plans (generic, PG 17, read 2026-12-11): all three lookups are
  index scans (`leads_pkey`, `idx_lead_history_lead_id`, `idx_push_items_lead`
  + `push_batches_pkey`) on 27.6M `push_items` and 9.8M `lead_history` rows.
- Test: `scripts/test-push-origin.mjs` (local, 44 checks: each source, the 30
  days, each pushed-before status, values an insert brings, a failing read,
  the 5,000-row timing, and the real worker pushing the same leads twice).

### New vs reused report (A8 v1, no migration, 2026-12-14)

The weekly answer to "inside the same campaign, do leads new to the database
get more replies than reused ones?". `scripts/report-new-vs-reused.mjs` (rules
in `scripts/lib/report-new-vs-reused.mjs`) is READ-ONLY: our push records, each
statement in its own read-only transaction, and one Bison read per contact
(`GET /api/leads/{id}`). It writes files only, outside the repo (a folder inside
it is refused). A person runs it weekly and sends the files on. There is no
migration, cron or page.

- **New** for a client means the lead's FIRST push item for that client
  (earliest batch, any status) is one of these:
  - marked `new` (152);
  - in a new-lead batch: promotion since 2026-11-25, a client run's push
    (promotion's source plus `push_options.client_run`), or A6's `swap`;
  - unmarked, with 152's rule worked out again at that batch's time saying new.
  It is the first item, not the latest, because 152 marks a held new lead
  pushed again after 30 days as reused. A lead shared to a second client is
  reused there. New leads are split by the kind of that first batch
  (`client_run`, `promote`, `rr_reset`, `export`, …), so ReplyRouter resets'
  new rows and client-run pulls are reported apart.
- **Who is read:**
  - every new lead placed (a `sent` item with the campaign in `attached_ids`);
  - a reused sample of up to 1,000 per campaign that has a new lead placed or
    waiting. It is taken in hash order from the client's other batches that
    name the campaign, keeping leads reused by the same rule.
  The sample is drawn once, recorded in `state/sample.jsonl` and NEVER drawn
  again, so A6's swap can't skew it: a full campaign's sample is fixed by the
  first run that sees a new lead waiting there. New leads held at the cap are
  "waiting for room", never placed.
- **Outcomes** come from Bison's entry for the campaign:
  - never listed: "not in the campaign", left out of the rates;
  - listed before, not now: "gone after placement", or swapped out / trimmed
    out when `campaign_cap_backlog` (read by campaign through the trims) says so.
  A gone placement KEEPS its last-seen entry, so a reply seen before it went
  still counts. ReplyRouter's exclusion since placement is noted beside it.
- **Measures:**
  - the headline: any reply (replies ≥ 1, or Bison's `replied`) among contacts
    whose sequence is over (`sequence_finished`, `replied`, `unsubscribed`;
    bounces left out);
  - beside it: bounced, of contacted (emails sent ≥ 1).
  Interested is left out of v1. Per campaign the report shows new minus reused
  (Newcombe interval; cells under 100 flagged). Per client and overall it shows
  the Mantel-Haenszel difference (Sato's variance) over campaigns with at least
  30 in the measure's denominator in both groups. Never a raw pool.
- **Reads:**
  - Our side: `push_batches` whole (5K rows), then index reads only: lead ids by
    batch (`push_items_pkey`), rows marked new by batch, items by lead
    (`idx_push_items_lead`), leads and history by key, trims by campaign, and
    `rr_exclusions` by address. A settled batch's marked rows are kept in
    `state/batch-scans.json` and never read again. `--explain` prints each
    generic plan. On production (generic plans, PG 17, read 2026-12-14) every
    statement but the `push_batches` read is an index scan; the lead ids come
    from an index-only scan of `push_items_pkey`.
  - Bison: the repo's client (`bisonClient`: a 429 waits, a 5xx is tried again),
    2 a second per install (`--rps`, at most 4), resumable from the run folder's
    `reads.jsonl`. A contact whose sequence is over, or that is gone, is read
    again only every 28 days (`--full-read` reads them all).
- **Files:**
  - `--out` (default `~/database-outboundhero-data/a8-report/<UTC date>`):
    `summary.md`, `summary.json`, `by-campaign.csv`, `pooled.csv`, `funnel.csv`
    (new leads only, our records), `units.csv`, and copies of the sample and of
    each placement's record. A campaign's `bucket` is its role under the
    per-provider routing (TASK-5B Step 2), read from its name at push time on
    its install's side (an install in no group reads as B2B): "TAG: Gmail +
    Others" is google_custom on B2B and the old catch-all default on B2C.
  - `--state` (default `…/a8-report/state`): `sample.jsonl`, `seen.json` (each
    placement's last-seen entry) and `batch-scans.json`.
- **Runs:** run it once (even with `--no-bison`) before A6's swap first takes
  contacts out, so the full campaigns' samples are fixed first. Then
  `--tag <one client> --max-reads 200`, with 5 contacts checked by hand in
  Bison; then weekly. `--no-bison` reads our records only. A SIGINT writes the
  report from what was read; run the same `--out` again to carry on.
- Test: `scripts/test-report-new-vs-reused.mjs` (146 checks). Parts A-F are pure,
  with a fake Bison behind `bisonClient`. Parts G-H use the local database only,
  under the lock, with made-up clients. They run the script end to end over two
  weeks: the sample stays frozen, gone placements are kept, and a resumed run
  reads nothing again.

### New-lead batches: the switch (migration 153, 2026-12-11)

Client decisions 2026-12-10: every 2 weeks, on the 1st and the 15th (UTC),
every client that can receive leads gets new leads bought from AI Ark for up
to $100, one person at a time with the database checked before each buy. The
switch is `enrich_settings.new_lead_batches`, read only by
`scripts/lib/new-leads/settings.mjs` (its own module, like the backfill's, so
`scripts/lib/enrich/settings.mjs` and the push worker are untouched), and
edited in its own section of the Companies settings sheet (admins; saved
through `PUT /api/companies/settings` with the same checks, 409 and audit
line as every switch). 153 seeds it OFF. **Nothing reads it yet: the batch
job is step 5.**

- Fields: on/off; `preview` (plan only) or `live`; `receivers` (every client
  that can receive leads) or `listed` (`tags`), minus `exclude_tags`;
  `usd_per_client` (100), `usd_batch_cap` (9,000), `min_balance` (10,000 AI
  Ark credits), `days` ([1, 15]; 1 to 28, at most 4), `start_hour_utc` (14).
- `usd_per_credit`: AI Ark's price of one credit, from its invoice. No
  default; the switch can't be turned on without it, because the budget is
  in dollars and AI Ark charges credits. `creditsFor()` turns dollars into
  credits exactly (BigInt in millionths of a dollar; a float makes $0.30 at
  $0.10 two credits).
- `first_batch` is the save's own: turning the switch on sets it to the next
  batch day whose start hour is still to come (`nextBatchDay()`), so switching
  on mid-cycle buys nothing at once; turning it off clears it; the input's
  value is ignored.
- Test: `scripts/test-new-lead-batches.mjs` (local, 50 checks: the reads,
  every refusal, the exact credits, the batch days, 153 twice, and the route
  end to end with its audit line and 409).

### Client runs (P4): what a run is, its settings, lanes, money, refusals, pages, and the deploy order (2026-12-12)

The map of the whole feature: read this first. The three step sections below
say how each part was built, in detail.

- **What a run is.** One record per run for one client (`client_runs`, 156),
  one line per step in the client's order (`client_run_steps`) and a
  needs-attention list (`client_run_issues`). A run does no paid work itself:
  each step starts the engine that already does that work (the AI Ark tab's
  pull, the company pulls in parts, the people runs), keeps its id on the step
  and in the engine run's `filters.client_run = { id, step }`, watches it and
  counts what came out. The rows those engines write for it carry
  `enrich_rows.client_run_id`, so its companies and people are counted
  exactly. A manager's own pulls and runs on the tabs work as before. **Run
  now** makes lead runs (`preview` or `live`), and since 2026-12-17 a
  manager's **pull** on the Clay tab makes a client run with the trigger
  `pull`: its own four steps, none of A4's money, never the master switch (see
  "The one pull on the Clay tab, and the Maps pull"). The 1st/15th and
  onboarding triggers are settings that nothing starts yet (P8). The
  enrich-worker's Lead runs step moves every open run on once a minute, under
  a lease row. One client run is open per client, whatever its trigger
  (`client_runs_one_open`): a pull and a lead run never overlap.
- **The settings** (`enrich_settings.client_runs`, seeded OFF by 156, read and
  checked by `scripts/lib/client-runs/settings.mjs`): `enabled`; `triggers`
  (`run_now`, `scheduled`, `onboarding`; 161 adds `pull`, on unless stored false, and the
  `pull` block: the one pull's size, presets, split and first-pass wait, see "The one pull
  on the Clay tab, and the Maps pull"); `steps` (`people_aiark`,
  `people_linkedin`, `companies_aiark`, `companies_linkedin`,
  `companies_maps`, `decision_makers`, `push`; general emails are always
  watched); `budget_split` and `pass_unused`; `time_limits.finishing_days` and
  `placement_wait_hours`; `second_chance.recheck_minutes` (how often a step
  waiting on a check is tried again). `waves`, the other time limits, the
  second-chance delays and the vendor prices are kept for P7 and P8 and change
  nothing yet. The settings sheet has no section for lead runs yet: an admin
  switches them on in the SQL editor, with a go, for example
  ```sql
  UPDATE enrich_settings
     SET value = jsonb_set(jsonb_set(value, '{enabled}', 'true'), '{triggers,run_now}', 'true')
                 || jsonb_build_object('steps', (value->'steps')
                      || '{"people_aiark": true, "companies_aiark": true, "decision_makers": true, "push": true}'::jsonb)
   WHERE key = 'client_runs';
  ```
  (a value that isn't valid reads as its default, off, field by field). Which
  clients get runs is A4's client list (the new-lead batches'). Within a run
  the engines' own switches still decide for each client: Company pulls and
  its client list (the AI Ark company search and Maps), the Clay searches
  (`clay_search`, with company pulls, and people runs for the people pull: both
  LinkedIn steps, in the Clay tab's own words), People runs (decision makers),
  Promotion with "Push into campaigns" (the push). A step switched off for the
  client is skipped and says why.
- **The lanes** (each engine allows one run per client at a time, so lanes
  that share no engine go side by side; since step 4 of the Clay work,
  2026-12-14): (1) the AI Ark people search, one at a time with the database
  checked before each buy, never an export job, then **the push** of its new
  leads into the client's campaigns (new: these pulls never reached campaigns
  before); (2) the AI Ark company search, in parts, then **decision makers**
  at the run's own AI Ark companies once that search has ended and every AI
  Ark company it brought has had its first pass: one person a company
  (facility or office manager, then operations, then CEO or owner, stopping at
  the first good email), sized by its credits, bought with no Buy click. They
  need AI Ark company ids, so they never wait for a Clay pull or its rows
  (check issue 5: `decisionMakersGate` counts only the run's `aiark:` rows);
  (3) the two Clay pulls, **Find People from LinkedIn (Clay)** then **Find
  Companies from LinkedIn (Clay)** (steps `people_linkedin` and
  `companies_linkedin`, engine `clay_runs`; see "The lead runs' two LinkedIn
  steps on Clay" under "LinkedIn pulls on Clay's search"); (4) Google Maps,
  which a run can't start yet (P11): it counts the deliveries during the run
  and asks for the scrape (a needs-attention line). The Clay tab's Maps pull
  button (C5, 2026-12-17) starts a scrape by hand; a lead run's step would use
  the same start with the source `lead_run`, not built. The lane check stays 1 to 4.
- **The money is A4's; no new cap.** Run now fixes the run's credits:
  `usd_per_client` ($100) at `usd_per_credit`, split 40/30/30 over the paid
  steps that are on (people: the AI Ark people search; companies: the AI Ark
  company search; decision makers; a share with no step on passes to the
  next). The two Clay steps spend Clay search results, never AI Ark credits:
  they take no share (`CLAY_STEPS`, not `STEP_BUDGET_GROUP`), hold nothing, are
  not counted in the batch's credits and skip AI Ark's balance check; their
  size is `clay_search.run_sizes` for the kind, cut to the room above Clay's
  15% reserve when the allowance is known. Before an engine starts, under one lock, the batch's
  credits are checked (every live run of the same batch day, used plus held,
  plus this step's credits, against `usd_batch_cap`, $9,000); the engine is
  sized so that its own brake (the most it can spend) fits the step's credits,
  and that brake is held on the run until the engine ends. Credits a step
  leaves unused pass to the next paid step still to start. AI Ark's balance is
  read (free) before each paid step, and before each slice of an AI Ark tab
  pull a run started (`runs.mjs`): under A4's `min_balance` (10,000) nothing
  more is bought (company pulls and people runs keep their own floors while
  they work, `company_pipeline.min_balance` and `people_pipeline.min_balance`,
  500 by default). A live run needs AI Ark's price per credit; a preview
  doesn't. `PAID_STEPS` is the money's list (the three AI Ark steps);
  `ENGINE_STEPS` (them and the two Clay steps) is the list of steps that start
  an engine: a step's start, the preview's plan and the run's end read it.
- **Refusals.** Run now (`POST /api/client-runs`) writes nothing and says why,
  409 unless noted: lead runs or Run now off (`runs_off`, `trigger_off`), no
  step on (`no_steps`), not a client (404 `not_client`), left out of the
  new-lead batches (`not_on_list`), can't receive leads (`cannot_receive`), a
  live run with no price per credit (`no_price`), the worker offline
  (`worker_offline`) or without `client_runs` (`worker_old`). A run already
  going, a manager's pull included, answers `already_open` with that run, so a
  second click opens it. Inside
  a run, before each paid step: the client's own switch off means **skipped**,
  its credits passed on; the price gone, the client unable to receive, its
  campaigns full or missing, AI Ark under the floor (AI Ark steps), Clay paused
  after a 402 or no room above Clay's reserve (Clay steps: `clay_paused`,
  `clay_quota`), the batch's credits taken or another pull of the client going
  mean **waiting**: nothing is bought, a needs-attention line is raised, and
  the step starts by itself once the check passes (the line is marked fixed);
  a worker without the Clay searches or without `CLAY_API_KEY` (`worker_clay`,
  `clay_key`) makes a Clay step **need our team**; a campaign check that can't be made (the
  worker without `AIARK_AUTO_ADD_URL` and `AIARK_AUTO_ADD_KEY`, or the web app
  failing) is waiting too, with a line for our team; no people filters saved,
  a plan blocker, a worker without the engine's capability or 3 failed starts
  mean **needs a person**, with a line naming who. Lead runs (or Run now)
  switched off mid-run: nothing more starts, and the run closes as stopped
  once the searches going have ended.
- **Ending.** A step ends with its engine (done, stopped, error or cancelled;
  a line for a stop or an error). When every paid step has ended, the run is
  finishing until its rows and its push are done, at most `finishing_days` (5),
  then it closes and its numbers freeze. Cancel (`POST /api/client-runs/cancel`,
  on the run's page) stops every engine it started with that engine's own
  Cancel statements and closes the run at once.
- **The pages** (managers and up; each person route checks its caller with
  `requireRole("manager")`, the worker's two under `auto` check its key):
  **Run now** on the Clients page's Lead run column and on the Companies
  tab's Lead runs card (a preview first: the plan, the checks and the most the
  live run may spend, then "Start the live run"); **Lead runs**
  (`/leads/runs`, in the nav): the runs going, then history; **a page per run**
  (`/leads/runs/<id>`): what started it, its money, what came out, needs
  attention by who can fix it, and a card per step: what it found, what it
  skipped because we already had it, what the client's rules left out, what
  went into campaigns, what is waiting and what failed.
- **Deploy order** (each with a go, after big deliveries have drained):
  1. 156 in the SQL editor. Adding its `enrich_rows` column waits at most 5 s
     for the table's lock (`lock_timeout`): if it times out, run it again when
     the worker is quiet (it is idempotent).
  2. 157 on its own: only its `CREATE INDEX CONCURRENTLY` in the editor, then
     check `indisvalid` (its header says how).
  3. The push to main (the web app: the routes and the pages).
  4. The enrich-worker uploaded from a clean clone of that commit (`railway up
     --service enrich-worker`, see "Clay tab and AI Ark tab"); its heartbeat
     must list `client_runs` (`SELECT info->'capabilities' FROM
     enrich_worker_state ORDER BY last_seen DESC LIMIT 1`). Run now refuses
     until it does. The worker asks the web app at `AIARK_AUTO_ADD_URL` with
     `AIARK_AUTO_ADD_KEY` (the web app needs the key too), as the AI Ark tab's
     auto-add does: without them nothing is bought and nothing is pushed.
  5. Only then: AI Ark's price per credit under New-lead batches, the
     `client_runs` row switched on, previews on 3 clients, then one supervised
     live pilot. By the plan, a client's first live run also waits for P2
     (don't pay twice) to apply for it and for P3 (one list order: the client
     on "Clay lists in AI Ark searches", `aiark_clay_lists`, shipped off) to be
     on for it; the code checks neither.

  156 and 157 are placeholder numbers (155 went to bounce recovery first):
  renumber the two files, their headers and every "156/157" that means them
  together: this file, `scripts/test-client-runs.mjs` (which reads
  `supabase/migrations/156_client_runs.sql` by path), and the comments,
  messages and check names across the code and the tests (the worker's idle
  line and the "not set up" answers of the routes and the Lead runs page too).
- **Not yet:** the settings sheet's section; the needs-attention page across
  clients with Retry, Mark fixed and Ignore, the second chances, and a step
  that needs a person checked again once it is fixed (P7); the 1st/15th and
  onboarding runs and their waves (P8); the don't-pay-twice skips in a preview
  (P2); starting the Maps scrape from a run (P11; the Clay tab's Maps pull
  button does it by hand); lead runs doing run 2 in place of decision makers
  (the one-button design's stage 7b, left out on 2026-12-17: lead runs' steps
  are unchanged).
- **Tests:** `scripts/test-client-runs.mjs` (local database only, under the
  shared lock; AI Ark's demo transport, Clay's stand-in, Bison and the web
  app's two asks stubbed, so nothing reaches a network; 286 checks): every refusal, one open
  run per client, the budget, its holds and its split, a preview, an engine
  never started twice, full or missing campaigns, one person a company, the
  stamped rows and the numbers, the push through a stub of its route, cancel.
  Step 4 (2026-12-12) added what the first three steps left out: no campaign
  named and a campaign check that can't be made, a preview with full
  campaigns, the price and the receive rule failing mid-run, a worker without
  company pulls, the client's own switches for Maps, decision makers and the
  push, lead runs switched off mid-run, an engine's error and stop, finishing
  and the time limit, the Maps, general email and decision-maker numbers, a
  refused push, a worker look that fails, and a cancel with decision makers
  going. Step 4 of the Clay work (2026-12-14) added part X: the two Clay steps
  on the stand-in (a preview from Clay's own plan; a live run's Clay people
  pull, then its company pull, in lane 3, every row stamped, their ends and the
  run's numbers and note in Clay's results; Clay paused; no room above the
  reserve and a size cut to the room, and an allowance read before a reset
  that has passed (no longer holding the step up); a worker without the Clay
  searches or without the key; a cancel with a Clay pull going; decision makers
  starting while a Clay pull and its rows are still going).

### Client runs, step 1: the record and the plumbing (migrations 156 and 157, 2026-12-12)

A client run will be one click (Run now), a batch day (the 1st and 15th) or a
client's first day able to receive leads, for one client: it starts the engines
that already do the work (the AI Ark tab's pull, the company pulls, the people
runs) in the client's order, watches them and adds up what came out. It does
no paid work itself. **This step adds the record, the settings and the
plumbing only** (the worker's step is step 2, the routes and the pages step 3,
below). 156 and 157 are placeholder numbers, renumbered when pushed.

- **156** (server-only like everything since 148: RLS on, no policy, nothing
  granted to `anon` or `authenticated`, the identity sequences revoked too):
  `client_runs` (trigger `run_now`/`scheduled`/`onboarding`, and `pull` since 161,
  mode `preview`/`live`, status open `queued`/`running`/`waiting`/`finishing` or
  closed `done`/`stopped`/`error`/`cancelled`/`skipped`, `cycle_date`, who
  clicked, the settings and budget it started with, credits held and used,
  frozen totals); `client_run_steps` (one line per step: `people_aiark`,
  `people_linkedin`, `companies_aiark`, `companies_linkedin`, `companies_maps`,
  `decision_makers`, `general_emails`, `push`; the engine runs it started,
  counts, credits, reasons in plain words, a short log); `client_run_issues`
  (the needs-attention list: who can fix it (`you`, `our_team`, `vendor`), an
  app path, never a full URL, at most 5 example ids). Unique indexes: one open
  run per client; one scheduled run per client per batch day and mode; one
  onboarding run per client and mode. A closed run needs `finished_at`.
- **`enrich_rows.client_run_id`** (156): the client run whose engine wrote the
  row. Nullable, no default, no foreign key (a catalog change only). **157** is
  its index, `(client_run_id, run_status) WHERE client_run_id IS NOT NULL`,
  built `CONCURRENTLY` on its own in the SQL editor, as 142 was.
- **The settings** (`enrich_settings.client_runs`, seeded OFF by 156, read by
  `scripts/lib/client-runs/settings.mjs` on its own, never through
  `scripts/lib/enrich/settings.mjs`): `enabled`; each trigger and each step on
  or off (all off); `budget_split` 40/30/30 per cent for people, companies and
  decision makers with `pass_unused` (credits a step leaves pass on);
  `waves.runs_per_hour` (not set: the 1st/15th trigger can't be saved on
  without it); time limits (finishing 5 days, Maps 3 days, onboarding waits 7
  days for campaigns, placement 3 hours); second chances (`[60, 360]` minutes,
  re-checks every 15); vendor prices (empty). `cleanClientRuns()` checks a
  save and refuses, never quietly replaces. **The money is the new-lead
  batches' (153), read through `scripts/lib/new-leads/settings.mjs` and never
  copied:** `clientRunBudget()` is `newLeadBudget()`'s credits ($100 at AI
  Ark's price per credit, rounded down), split by `splitCredits()`, with A4's
  batch cap and 10,000-credit floor beside it. Without a price per credit a
  live run is refused with a plain reason; a preview still works. No spend cap
  is added. `onBatchList()` reads A4's client list as it is.
- **The link** (`scripts/lib/client-runs/link.mjs`): an engine run a client
  run starts keeps it in its filters as `client_run: { id, step }`, the way a
  top-up pull keeps `topup`, so the engine tables get no column.
  `createCompanyRun` and `createPeopleRun` (and `createLinkedinPeopleRun`) take
  `clientRun`; a company pull's next parts copy their filters, so every part
  carries it. Where they write rows they stamp `client_run_id`: a company
  pull's rows (bought or copied free) and the LinkedIn rows an AI Ark pull
  takes over; a people run's Look copies, Buys and copies before a Buy; a
  LinkedIn people run's People rows and the companies it brings in. **With no
  link, every one of those statements is byte for byte what it was**, so a
  manager's pull or run changes in nothing (the tests check this).
- **The company pull's start is shared** (`scripts/lib/aiark/start-company-pull.mjs`,
  `startCompanyPull()`): see "Company pipeline" below.
- Tests: `scripts/test-client-runs.mjs` (local, 60 checks: the settings and
  their save, the money, the link, the refusal words, 156's tables, grants,
  unique indexes and seed, 157's index, the shared start's refusals with their
  codes, a stamped pull to done and in parts, an unstamped one, the wiring);
  stamped runs in `test-people.mjs` (B2, B3, B7, B13) and `test-linkedin.mjs`
  (C3, C7).
- Deploy: 156 in the SQL editor (with a go), then 157 alone, then the push,
  then the worker upload from a clean clone of that commit. Until the next
  steps nothing passes a link, so the code is safe before the SQL too.

### Client runs, step 2: the run engine (no migration, 2026-12-12)

The worker side of a client run and the two things only the web app can do
for it (Run now, the run's page and the Lead runs page are step 3, below).
Lead runs ship OFF (156), so nothing runs until an admin switches them on and
someone clicks Run now.

- **Making a run** (`createClientRun`, `scripts/lib/client-runs/advance.mjs`,
  for the Run now route): inside the caller's transaction, under the client's
  advisory lock. A click while the client has a run open gets that run back
  (one open run per client; the unique index is the second guard). Refused,
  with plain words and nothing written: lead runs or Run now off, no step on,
  not a client, left out of the new-lead batches' clients (A4's list as it
  is), unable to receive leads (`fn_client_receive_block`), a live run with no
  AI Ark price per credit (a preview still works), the enrichment worker
  offline or without the `client_runs` capability. The run keeps the settings
  and the budget it started with (A4's dollars at A4's price, split by
  `stepBudgets()`: 40/30/30 for people, companies and decision makers, each
  share divided among its steps that are on, a share with no step on passed to
  the next), its batch day (`cycleDay()`: the A4 batch it counts toward), and
  one line per step in the client's order, each in its lane; a step switched
  off in the lead run settings is skipped at once.
- **The worker's Lead runs step** (`scripts/enrich-worker.mjs`): every 60 s,
  not awaited, with a busy flag and a pool of its own (3 connections), under a
  lease row (`worker_locks` "client_runs", 5 minutes, renewed each look, taken
  only when a run is due: an idle look writes nothing), so one worker at a time
  moves the open runs on (`advanceClientRuns`: at most 20 a look, oldest due
  first). The heartbeat lists `client_runs` with the step's
  counters; without migration 156 it idles and says so once; a stopping worker
  waits for the look in flight, then gives the lease back.
- **The lanes** (one run of each engine per client at a time, so lanes that
  don't share an engine go side by side): lane 1 the AI Ark people search (the
  AI Ark tab's pull, `startRun`, one at a time with the database checked before
  each buy, never an export job), then **the push** of its new leads; lane 2
  the AI Ark company search, in parts (`startCompanyPull`), then **decision
  makers**: once it has ended and every AI Ark company the run brought has had
  its first pass, a people run over the run's own AI Ark companies only, one
  person a company (see "People runs"); lane 3 the two Clay pulls (Find People,
  then Find Companies from LinkedIn (Clay), `startClayPull`); lane 4 Google
  Maps, which can't be started yet (P11): it counts the deliveries during the
  run and asks a person to start the scrape (a needs-attention line for
  information). General emails are watched (a Clay people pull's company rows
  count as companies the run brings). Until 2026-12-14 the two LinkedIn steps
  were the LinkedIn (AI Ark data) searches, in lanes 2 and 3; no run was ever
  made with them in production.
- **Before a paid step starts**, in order: the client's own switch for that
  engine (off: skipped, its credits pass on), the price per credit still set,
  the receive rule, **campaigns with room** (asked of the web app: no campaign
  could be picked, or a picked campaign at the cap, and the step buys nothing
  and waits, with a needs-attention line for you; it carries on by itself when
  the check passes), and **AI Ark's balance** against A4's floor (10,000 as
  seeded, read free). A check that fails makes the step wait and is tried again
  every `second_chance.recheck_minutes`. Then, in one transaction: the step row
  locked and still waiting to start, the batch day's credits under one lock
  (every live run of the same `cycle_date`: used plus held, plus this step's
  whole budget, against A4's most a batch), a savepoint, the engine's own start
  (its own client lock and one-run check), and the step's running state, its
  engine id and its brake held on the run. **The engine and the step commit
  together or not at all** (a test makes the step's write fail after the
  engine's start: nothing is left). A refusal is rolled back to the savepoint
  and becomes the step's state: waiting (another pull of the client going, the
  batch's credits, the first pass), skipped (switched off for the client,
  nothing left to look at, no credits) or needs a person (no people filters
  saved, a plan blocker, the originals or tracks missing, an old worker: with
  a needs-attention line naming who can fix it). An unexpected error is tried
  3 times, then needs our team.
- **Sizes:** each step's size is what keeps its engine's own brake inside its
  credits: `aiarkPullSize()` (the AI Ark pull's `brakeFor`), `companyPullSize()`
  (the company pull's ceiling over all its parts, `companyChainBrake()`), and
  for people runs `peopleForBudget()` in `people-runs.mjs`. The hold is that
  brake; when the engine ends, its credits are used, the hold is let go, and a
  step's unused credits pass to the next paid step still to start. No new cap.
- **Ending:** a running step ends with its engines (done, stopped, error, or
  cancelled on its own tab), with a needs-attention line for a stop or an error.
  When every paid step has ended the run is **finishing**: it waits for its
  rows (`enrich_rows.client_run_id` queued or running) and its push, at most
  `time_limits.finishing_days`, then **closes**: watched steps end, its numbers
  are counted once more and freeze, and the note says how it went ("Done: 1
  thing needs you. 47 AI Ark credits spent."). Lead runs switched off mid-run:
  no step starts after, and the run closes as stopped once the going ones end.
- **A preview** plans every step with the same code (searches, the size its
  credits pay for, the most it could spend, or why it would not start; the
  companies the don't-pay-twice ledger would skip are not known until P2),
  records the run-level checks, starts nothing and closes at once. Without a
  price per credit it still plans and says the sizes need it. The AI Ark
  steps are planned on the lists their pulls use, in the one list order (P3:
  `engineInputs()` reads `aiArkClayLists()` as `startRun()` and
  `startCompanyPull()` do), so a client on "Clay lists in AI Ark searches"
  with nothing saved is planned and started on its own Clay lists, as a
  manual pull is; the people plan says which lists (`filters_from`).
- **The numbers** (`scripts/lib/client-runs/tally.mjs`): counts only, from the
  records that hold them (the pulls, the company pulls' parts and their rows,
  the people runs and their People rows, the Maps deliveries since the run
  started, the general inboxes at the run's companies, the run's push batches
  and their items, new or reused from A3's marks, held at the cap), tallied
  every 5 minutes while open, when a step ends, and at close.
- **The push of AI Ark pull leads** (new: today these pulls never reach
  campaigns): while the push step runs, the worker asks `POST
  /api/client-runs/auto/push {run}` at most every 2 minutes once an add of the
  run's pull has finished. `src/lib/client-runs/push.ts` takes each finished add
  (`upload_batches.aiark_run_id`) once: its new leads (the pull rows'
  `add_to_database` cells), placed first with the location job's own code (as
  promotion places its own), else after a location run or the placement wait;
  the campaigns picked as the export popup and promotion's push pick them,
  `push-batch-core.ts`'s checks, each lead to its own side, Mimecast held, a
  lead already in one of the client's pushes dropped; ONE push batch with
  promotion's push options (`PROMOTE_PUSH_OPTIONS`: forced, skipAlreadySent,
  source "promote", so the export route's 24-hour guard ignores it as it
  ignores promotion's) plus `client_run: { id, step: "push" }`. The add's id,
  the batch and what was pushed, held (with up to 5 example lead ids a reason)
  or dropped go into the step's `links.push` in the same transaction, so no
  lead is pushed or held twice; held leads become a needs-attention line. Only
  for a live open run whose push step is running and a client on Promotion and
  "Push into campaigns"; a demo pull's people are never added, so its push is
  skipped. The step ends once the pull has finished, nobody is waiting to be
  added and every add is handled. Leads the People table's finders find for the
  pull's no-email people after the run closes are added but not pushed by it.
- **The campaign check** (`POST /api/client-runs/auto/campaigns {tag}`,
  `campaignRoom()`): the client's live campaigns picked as above, each with
  Bison's `total_leads` and its room under the cap's limit
  (`enrich_settings.campaign_cap`); answers ok, `no_campaign` or `full` (a
  person must act), or `search_error`/`no_size`/`no_bison_keys` (tried again).
  Only the picked campaigns are measured (TASK-5B Step 2): one the pick leaves
  out takes no new lead (an old catch-all every bucket of which has a campaign
  of its own, a SEGs campaign on a B2C install), so a full one no longer stops a
  run from buying; the answer names them (`left_out`), as the run's push answer
  and the batch's audit line do.
  Both routes are under `api/client-runs/auto`, outside the session middleware
  like every worker route: a Bearer `AIARK_AUTO_ADD_KEY` checked by
  `intakeKeyStatus` (constant time, off under 32 characters). The worker asks
  them at the `AIARK_AUTO_ADD_URL` origin; without that pair nothing is bought
  (the campaign check can't be made) and nothing is pushed.
- **Engines changed for runs a client run starts only** (a manager's pulls and
  runs are exactly as before): `startRun` keeps `filters.client_run` (one at a
  time only); `runs.mjs` stops such a pull under A4's floor (see "Clay tab and AI
  Ark tab"); people runs may be sized by a budget, limited to the run's
  companies, one person a company and bought with no click (see "People runs").
- Tests: `scripts/test-client-runs.mjs` (local, under the lock, 164 checks:
  step 1's, plus the sums, Run now's refusals, a preview, a live run through
  its lanes on the demo AI Ark, the engine start and step write committing
  together, two looks at once, full campaigns, the refusals, the floor, one
  person a company in the client's order, the push and its routes, the lease
  and the worker's wiring). `test-people.mjs` and `test-linkedin.mjs` still
  pass unchanged.
- Deploy: no migration. Push, then the worker upload from a clean clone of
  that commit (the capability `client_runs`). Nothing runs while lead runs are
  off.

### Client runs, step 3: the routes, the pages and Run now (no migration, 2026-12-12)

What a person sees and clicks. Every route checks the caller first with
`requireRole("manager")`, like the Companies, Clay and AI Ark tab routes, and
sits under the session middleware (only the worker's `auto` pair is outside).
Lead runs still ship OFF, and the settings sheet has no section for them yet:
the `client_runs` row is switched on in the SQL editor (with a go). Until then
Run now answers step 2's "Lead runs are off, so nothing was started. An admin
can switch them on in the settings." (that switch is not on the sheet yet).

- **`GET /api/client-runs?client=TAG&limit=30&before=…`**: the runs going (one
  per client at most), then the closed ones, newest first, paged by `next` (an
  exact `created_at` cursor, to the microsecond); `limit=0` reads the runs
  going only (the Clients page's column); `trigger=` (since 2026-12-17:
  `run_now`, `scheduled`, `onboarding` or `pull`) keeps one trigger's runs.
  `state` says ahead of a click why
  Run now can't start, in plain words: lead runs or Run now off, no step on,
  the worker missing, offline or without `client_runs`; `liveBlocker` is A4's
  price per credit not set (a preview still works). Without 156:
  `{ ready: false }`.
- **`POST /api/client-runs {tag, mode}`** (Run now, `preview` or `live`):
  `createClientRun` in one transaction, the worker read through `workerState`
  as everywhere else, who clicked from the session. 201 `{run, created}`. A
  run already going (even a preview being planned) answers 409 with `code:
  already_open` and that run, so the page opens it; every refusal is
  createClientRun's 409/404 with its words and code, writing nothing. Audit
  line `client_run`.
- **`GET /api/client-runs/<id>`**: the run page's answer: the run, every step
  (named by `STEP_LABELS` in `src/lib/client-runs/words.ts`, with its plan,
  counts, credits, reasons and log), its needs-attention lines (open first),
  and the engine runs it started (its AI Ark tab pulls with their tables,
  every part of its company pulls through `filters.client_run`, its people
  runs, its push batches). Counts only, as the worker tallied them: nothing is
  counted when the page loads (`src/lib/client-runs/server.ts`).
- **Step names are the screens' own:** the worker writes no step label. A text
  it keeps (a run's note, a step's reason, plan reason or log line, a
  needs-attention line) names a step by its key in braces (`stepRef` in
  advance.mjs: "Running: {people_aiark}, {companies_linkedin}."), and
  `server.ts` hands every such text out with the labels in their place
  (`stepWords` in words.ts; braces around anything that is not a step stay).
  So a step's name on screen is never written, as D2 decided for every stored
  label and worker message: the two LinkedIn steps read "Find People from
  LinkedIn (Clay)" and "Find Companies from LinkedIn (Clay)" since step 4 of
  the Clay work (`CLAY_LABELS`, the Clay tab's own names; they read
  `LINKEDIN_SHOWN` before), with no stored text changed;
  `scripts/test-tab-split.mjs` checks that nothing in `scripts/lib` says "AI
  Ark data" and that the run words read `CLAY_LABELS`.
- **`POST /api/client-runs/cancel {id}`** (`cancelClientRun`,
  `scripts/lib/client-runs/cancel.mjs`): the run's steps locked, then the run
  (the worker's order). The engines it started are stopped with their own
  tabs' statements: its AI Ark tab pulls (`/api/aiark/runs/cancel`'s), every
  part of its company pulls under the client's pull lock
  (`/api/companies/runs/cancel`'s), its people runs (`cancelPeopleRun`), their
  sources counted as those routes count them. Running steps end `cancelled`
  with the credits their engines spent so far; steps not started are
  cancelled; nothing stays held; the run closes `cancelled` ("Cancelled by
  NAME. 7 AI Ark credits spent.", NAME from user_profiles, else "a manager"),
  then is counted once more (a failure keeps the last count). 409 when it is
  not going, 404 when there is none. Audit line `client_run_cancel`. As on the
  tabs, a call already on its way is still written to its engine (it is paid)
  and shows on the engine's line; the run's own numbers are those at the
  cancel. Leads added after it are not pushed by the run.
- **The worker never reopens a cancelled run:** `settleRun`'s two writes of a
  run's state write only an open run (advance.mjs), and a tally writes a
  step's credits so far only while that step is still running as it is
  written (tally.mjs). A test cancels a run in the middle of a look.
- **The Lead runs page** (`/leads/runs`, in the nav for managers and up): the
  runs going, then history (More), a client picker (`?client=`), and the state
  in a banner. A row: the client, Preview or Live, its status (hover: what it
  means), what started it and who, its note, its steps as dots, credits spent,
  companies, new leads and leads in campaigns.
- **A run's page** (`/leads/runs/<id>`): what started it and who, its times
  and batch day, its note and money (the budget and its dollars at the price,
  spent, held), Cancel while it is going, and on a planned preview "Start the
  live run". A live run: What came out (its totals, frozen when it closes);
  Needs attention, grouped For you / With our team / Waiting on a vendor, each
  with what to do, a link, examples and whether it is checked again by itself
  (cleared ones folded away); then a card per step in the client's order: its
  state and reason, credits spent of its share, when it is checked again, its
  last error, its counts in plain words grouped as What it found / Skipped: we
  already had it / Left out by the client's rules / Into the client's
  campaigns / Still waiting / Failed or held back
  (`src/lib/client-runs/words.ts`, which names every count tally.mjs writes and
  every company outcome), the engine runs it started with links (the pull's
  table on the Clay tab, the AI Ark tab's sections, Exports) and What happened
  (its log). A preview shows the checks before buying and each step's plan.
  Read again every 10 s while the run is going. A manager's pull (2026-12-17)
  reads "A manager's pull from the Clay tab", its money line says it has no
  budget (AI Ark credits and Clay results spent), its people step adds "Run 1 ·"
  and "Run 2 ·" lines (`counts.phases`), and its Clay pulls and company search
  link to the Clay tab's one section (`pullHref`).
- **Run now** (`src/components/client-runs/run-now.tsx`): on the Clients
  page's Lead run column (managers and up: a run going shows as its status,
  linking to it) and on the Companies tab's Lead runs card
  (`lead-runs-card.tsx`: the run going or the last one, why Run now can't
  start, Run now, All runs). It opens a confirm that asks for a preview at
  once (the worker plans it at its next look, within about a minute; read
  every 2.5 s), shows the plan, the checks and the most the live run may
  spend, then "Start the live run", which opens the new run's page. Without a
  price per credit the button stays off and says why; a check that fails is
  shown as "would buy nothing until this clears". The rules are the route's.
- Not yet: the client_runs section of the settings sheet, the needs-attention
  page across clients and its Retry / Mark fixed / Ignore (P7), the 1st/15th
  and onboarding triggers (P8).
- Tests: `scripts/test-client-runs.mjs` R1-R9 (212 checks in all, local, under
  the lock): each route's 401/403 for no session and a viewer; Run now's
  refusals, a preview with no price, the live run, `already_open` and the audit
  lines; the list, its paging and the state's words; one run; a cancel end to
  end (engines, sources, steps, run, audit, 409s, never reopened, even by a look
  under way, and a preview cancelled before it was planned); the words for
  every count, outcome, plan and status 156 allows; the nav, the buttons, each
  handler's role check, the middleware; the page's parts server-rendered with
  the runs' own answers.
- Deploy: no migration. Push (the web), then the worker upload from a clean
  clone of that commit (the two guards above) before lead runs are switched
  on. Run now refuses until the worker has `client_runs`.

### Push throughput — what actually made it fast (2026-08-28)

Sustained rate is **~450–700 leads/min**. Four fixes got it there, in order of
impact; the first two were found only after adding `PUSH_TIMING=1` (per-cycle
breakdown) because **two prior hypotheses were wrong**. Measure before tuning.

1. **The eligibility WHERE is ~23,595 characters** and was re-planned *per lead*
   — 313 ms/lead of pure planning. Batched to one statement per client tag per
   cycle: **5.6 ms/lead**.
2. **FIFO batch focus.** `PUSH_BATCH_FOCUS=3` claims only from the N oldest
   batches. This both clears the old queue first (what the client asked for) and
   fattens the attach payloads — calls went from ~4 leads to ~44 leads each,
   because leads bound for the same campaign now arrive in the same claim.
3. Bounded-concurrency pools (`runPool`) for `processItem` / attach / finalize —
   finalize was serial round-trips.
4. Attach 422 "No leads were added" is a **blanket** error, so per-lead
   separation runs concurrently rather than serially.

Railway vars: `PUSH_RATE=45`, `PUSH_CONCURRENCY=64` (cap 96),
`PUSH_CLAIM_BATCH=400` (cap 1000), `PUSH_BATCH_FOCUS=3`, `PUSH_REFRESH_MS=20000`.
Since 2026-11-20, unset = default: `PUSH_ALLOW_PARALLEL` (on; `0` = off) and
`PUSH_SPOT_CHECK` (2, 0–10); see "Parallel sending, and `sent` means in the
campaign".

⚠ `Number(undefined) ?? 2` is `NaN`, not `2` — `PUSH_BATCH_FOCUS` was silently
off. Guard env-var defaults with `Number.isFinite`.

## ⚠ Campaign routing: side + bucket (read before touching pushes)

Routing is stamped onto the campaign objects of a batch (`push_batches.campaigns`)
at **queue time** and matched against each lead at **attach time**. Nothing about
routing is decided by the database, and a lead is never re-homed: no match means
it is skipped with a reason.

| Stamp | Means | Decided by |
|---|---|---|
| `side` | which of the client's two installs (b2b / b2c) | the campaign's **install** vs `client_tags.b2b_instance` / `b2c_instance` |
| `bucket` | the campaign's role inside that install | the label of the campaign **NAME**, on its install's side (`suggestBucketFromName`) |
| `routing` | `{v: 2, side, covers}`: the lead buckets the campaign takes | the receivers rule over the client's campaigns on that install (`routingPlan`) |

### The per-provider buckets (TASK-5B Step 2)

Shipped in two commits: commit A taught the push worker to read the new stamps
while every writer kept writing the old ones; commit B moved every writer to
them. The rules live in [scripts/lib/esp-bucket.mjs](scripts/lib/esp-bucket.mjs)
(the worker and the scripts) and its hand-kept twin
[esp-bucket.ts](src/lib/bison/esp-bucket.ts) (browser code does not import from
scripts/); `scripts/test-esp-bucket.mts` keeps their lists and answers equal.
The old three-bucket functions stay as `legacyEspBucket` and
`legacyBucketFromName`, for batches queued before commit B (and the unmounted
send-to-Bison wizard).

**A lead's bucket** is read on the side of the campaign's **install**, never of
the lead's address (`espBucket(esp, side, email)`):
- **B2B, from `leads.esp`:** `google_custom` (Google, Zoho, Custom, Yahoo, NULL,
  anything unknown), `outlook` (Microsoft, tested first), `proofpoint`,
  `mimecast`, `barracuda`, `cisco` (IronPort too) and `other_segs` (every other
  gateway word). It refines the old rule exactly: outlook stays outlook, seg
  splits into the five gateway buckets, default becomes google_custom.
- **B2C, from the address domain** (`leads.esp` is not read): `gmail`
  (gmail.com, googlemail.com), `outlook` (outlook, hotmail, live or msn as the
  domain's first label: hotmail.co.uk counts, windowslive.com does not) and
  `other`.

So a gmail lead pushed to a client that has only its B2B install saved is
bucketed by its ESP and goes to Google + Custom.

**A campaign's role** comes from the **label** of its name only
(`campaignLabel`): the text after the first ":", with every "(… Client)" and
every "[… Nurture …]" group removed wherever it stands ("TAG: Gmail (Custom
Homes Client) (2)" reads "gmail (2)"). The first rule that matches wins:

| Label | On a B2B install | On a B2C install |
|---|---|---|
| Mimecast, Proofpoint, Barracuda, Cisco or IronPort (whole words) | that gateway | `seg` (takes nothing) |
| "Other SEGs", "Other Gateways" | `other_segs` | `seg` |
| a bare "SEGs" or "Gateway(s)" | `seg`, the old catch-all | `seg` |
| Outlook, Microsoft, O365 | `outlook` | `outlook` |
| the word Gmail, with none of Google, Custom, Other(s), GSuite, Workspace | `google_custom` | `gmail` |
| Google, Gmail, Custom, GSuite, Workspace | `google_custom` | `default`, the old catch-all |
| starts with Other(s), or has "(Legacy)" | none | `other` |
| anything else (bespoke) | none: counts as `google_custom` | none: counts as `default` |

**The receivers rule** (`receivers`, `routingPlan`), over a set S of campaigns
on one install: a lead bucket goes to the campaigns whose role is that bucket;
with none, to the old catch-alls that cover it (`seg` on B2B covers the five
gateway buckets, `default` on B2C covers gmail and other); else to nobody. Most
specific wins, so an old catch-all and the new campaigns stand side by side
while ReplyRouter builds the new set. A campaign's `covers` are the lead
buckets it receives. A **clash** is a lead bucket with two or more receivers:
two Outlook campaigns, an old and a new Google + Custom, a bespoke campaign
next to Google + Custom on B2B, two old SEGs while a gateway has no campaign of
its own. ReplyRouter's order avoids every clash: on B2B the four gateway
campaigns (Proofpoint, Mimecast, Barracuda, Cisco) are made first as drafts,
then "SEGs" is renamed "Other SEGs"; on B2C "SEGs" is renamed "Other (Legacy)"
first, then "Google + Custom" is renamed "Gmail". Never leave two non-archived
main campaigns of one exact bucket on one install (paused, completed and
stopped ones count).

**The stamp.** Every web writer stamps through `stampCampaigns(campaigns,
installs, shadow?)` ([push-stamp.ts](src/lib/bison/push-stamp.ts)): the push
route (with the client's saved installs; a push without a client tag with none,
so it is routed too, by its install's side), the share push, the promotion push
and client runs.
- `side` from the saved installs, as before.
- `bucket` = the campaign's role, only when its name (or a caller's bucket that
  is valid on its side) names one. `checkPushCampaigns` keeps a caller's bucket
  only when it is a bucket id (`ALL_BUCKETS`, for API callers: no screen posts
  one; anything else is dropped silently, as always), and the stamp drops one
  that is not valid on the campaign's side (with a log line): the name decides.
  A caller's side or routing is never kept.
- `routing` on every campaign: `routing.side` is its side, else its install's
  fixed side (`installRole`), else b2b. It is a field of its own because `side`
  also drives the worker's one-install split.
- A batch none of whose campaigns (nor the shadow's rows on its installs) names
  a bucket stays unrouted: no bucket, no routing, every lead to every campaign
  of its side.

The covers are worked out over a set S per flow (`shadow` adds the campaigns
the batch leaves out):

| Flow | S, per install | What goes into the batch |
|---|---|---|
| Export popup (push route) | the ticked campaigns | the ticked campaigns |
| Promotion push, client run | the pick and the campaigns it left out | autopick's pick |
| Share | the client's non-archived main campaigns, paused ones included | autopick over Active or Draft only |
| Refill, new leads | the client's live mains (not finished; paused count) | one slot campaign |
| Refill, swap and swap-undo put-backs | the same live mains | a campaign chosen per contact (`putBackTarget`), no stamp |
| Bounce re-push | the live mains whose name names a bucket | the single Active or Draft receiver (`targetFor`) |

⚠ **The hold.** When a lead bucket's own campaign is in S but not in the batch
(a Proofpoint campaign paused under the SEG hold, which a share leaves out), no
campaign of the batch covers that bucket. The worker skips the lead with `no
campaign for the "proofpoint" bucket`: a share holds it and tries it again, the
refill and the re-push leave it waiting. It never goes to an Active old SEGs.
Only in the export popup are the operator's ticks the whole S: an unticked
Proofpoint campaign leaves its leads to a ticked old SEGs.

**Matching** — [push-worker.mjs](scripts/push-worker.mjs) via
`campaignsForLead`, then `routeLead`, both in
[push-side.mjs](scripts/lib/push-side.mjs). The lead's side is its ADDRESS
domain (on `freemail_domains` → b2c, else b2b; never `email_type`). A
campaign's side is its stamp, else its install against the client's saved
installs.

- **Two installs in the batch:** only the campaigns of the lead's side. A campaign
  whose side can't be resolved refuses the lead: never both workspaces.
- **One install** (2026-12-12): when the client has BOTH installs saved and every
  campaign's side resolves, the same split applies. A lead of the other side gets
  no target and is skipped with a reason starting `no B2B campaign on this batch`
  (or B2C); it is not `sent`, so it stays not-yet-pushed. With one install saved, none, or a side that
  doesn't resolve, every lead goes to the one install, as before. Why: five
  clients' B2B mains were all archived in Bison (2026-12-07/08), the popup could
  tick only the B2C set, and that push put business addresses into the B2C workspace. The export
  popup warns before such a push ([side-coverage.ts](src/lib/bison/side-coverage.ts)).
- **Then the ESP** (`routeLead`), one reading per batch:
  - **unrouted** (no bucket, no routing stamp): every campaign of the lead's side;
  - **stamped** (a campaign carries `routing`: every routed batch written from
    commit B on): the campaigns whose `routing.covers` holds `espBucket(esp,
    routing.side, email)`. Nothing is inferred: a campaign with no stamp takes
    no lead;
  - **buckets, no stamp, and a name of the new set** (Proofpoint, Mimecast,
    Barracuda, Cisco, Other SEGs, Gmail, Other (Legacy): a reverted commit B,
    or a script run from an old checkout): covers from the batch's own names,
    then the stamped rule, so "default" never goes into a gateway campaign;
  - **every other batch with buckets** (queued before commit B): the old rule
    exactly, `legacyEspBucket(esp)` against `c.bucket ?? "default"`.

  No target left → skipped with the reason, never "send it somewhere". The
  reasons (`no campaign for the "<bucket>" bucket`, and the side ones) are kept
  byte-identical: `scripts/lib/share/settle.mjs` and the campaign-totals route
  parse them.

⚠ **In a batch without routing stamps the bucket flag is per-BATCH, not
per-campaign.** If *any* campaign in the batch carries a bucket, every
bucket-less campaign in that batch is treated as `default`. Targets are
de-duplicated by `instance_url|id` — a campaign attached twice would be refused
by Bison the second time as "already in another sequence", turning a clean push
into a partial failure.

**Script batches.** The refill, the swap (and its undo) and the bounce re-push
mark their batches `push_options.routing = 2`. Before gathering, the worker
cancels such a batch without the mark that names a campaign of the new set
(`staleScriptBatchReason`: "Cancelled: queued by a script older than the
per-provider routing (TASK-5B commit B): run it from an up-to-date checkout").
Nothing is lost: a held lead keeps its hold, a trimmed or re-push contact waits
again. Run hand-run scripts from an up-to-date checkout (`git pull` first).
`scripts/queue-repush.mts` refuses a template whose campaigns carry buckets but
no routing stamp, copies a stamped one as it is, and never takes a refill, swap
or re-push batch as its template (each names the one campaign its script chose).

**Retry** (`POST /api/bison/push-batches/retry`) leaves out routed batches with
no routing stamp (a bucket on a campaign, a stamp on none: queued before commit
B). Their buckets were read from the names of the time and a retry reuses the
targets saved on their items, so a lead could go into a campaign renamed since
("SEGs" → "Other SEGs"). `{batchId}` answers 409; `{all: true}` skips them and
answers `leftOut` (their failed contacts), which the Exports page's toast names.
Push those leads again from Leads, Export.

**The Exports page's routing totals** name each bucket with `bucketLabel(bucket,
side)`: the campaign-totals route returns each campaign's stamped `side`, else
the panel uses its install's fixed side (`default` reads "Google + Custom" on
B2B, "old catch-all" on B2C).

**Mimecast** stays left out by default everywhere it was (TASK-5B Q2): the
Leads page's ESP chip (`src/types/filters.ts`), the refill, the database
backfill (`scripts/lib/backfill/decide.mjs`), the share rule (134), client runs
and the promotion push. A Mimecast campaign fills only from pushes with the chip
removed (or selected rows), and the refill reads no new leads for it.

**Deploy.** A push worker prints `routing reader: per-provider v2 (TASK-5B
commit A)` at start-up; commit B's stamps need that reader on every push-worker
service. Commit B changed no file the worker loads. The refill and the swap run
commit B's rules only once the services that run them run the new commit.

**Tests** (no CI runs them: run them by hand before each push):
`npx tsx scripts/test-esp-bucket.mts` (the twins equal, the expected answers, and
a source check: no writer calls the legacy names, every call passes the side),
`npx tsx scripts/test-push-side.mts` (`routeLead`'s readings, the stale-script
stop), `npx tsx scripts/test-campaign-autopick.mts` (autopick, the stamp, the
hold, both changeovers in ReplyRouter's order), `node
scripts/test-report-esp-routing.mjs` (the audit and `--planned`, offline), and on
the local database under the shared lock `test-routing-worker.mjs`,
`test-campaign-refill.mjs`, `test-campaign-swap.mjs`, `test-share-push.mjs`,
`test-share-gaps.mjs` (the retry route), `test-auto-push.mjs`,
`test-bounce-recovery-repush.mjs` and `test-report-new-vs-reused.mjs`.

**Why this exists:** until 2026-08-26 only the wizard labelled campaigns and the
export popup sent none — and the worker's unlabelled fallback is *attach to every
campaign*. So 100% of those batches' leads landed in **both** workspaces, in
2.33–5.98 campaigns each. The export popup still sends no bucket and no
`emailSide`, only the detected `clientTag`; all inference happens in the route.

⚠ On the `selectedIds` path the worker never re-reads filters, so the route
narrows the id list itself with the freemail split and returns **400** rather
than let an empty subset fall through — empty `selected_ids` + null filters would
gather the ENTIRE table.

### Cisco in `leads.esp` (TASK-5B Step 2)

Bison's own provider tag has no Cisco value, so before this a lead behind Cisco's
gateway (Cisco Secure Email, formerly IronPort; its hosted MX hosts end in
iphmx.com) sat in `leads.esp` as 'Custom' or NULL and went to Google + Custom.
The Bison importers' tag lists (`ESP_TAGS`) are unchanged.
- **Uploads:** `classifyMx` ([esp-lookup.ts](src/lib/uploads/esp-lookup.ts))
  labels an MX host holding iphmx, ironport or the whole word cisco as 'Cisco',
  after Mimecast, Proofpoint and Barracuda and before Google and Microsoft
  ("sanfrancisco" stays Custom); `normalizeEspLabel`
  ([constants.ts](src/lib/uploads/constants.ts)) folds a file's own ESP column
  the same way. `espBucket` reads Cisco as `cisco` on B2B (the old SEGs takes it
  until the client has a Cisco campaign).
- **Leads already stored:** `npx tsx scripts/backfill-cisco-esp.mts`
  (`DATABASE_URL` from the environment). Scope: esp NULL or 'Custom', an email,
  a domain not on `freemail_domains` (the B2B side); each distinct domain is
  looked up once, as an upload looks it up (40 at a time, 2.5 s). The **dry
  run is the default** and prints counts only: the scope, the leads and domains
  per detected label, the Cisco domains by the word in their MX hosts, per
  client the Cisco leads already sent for it and those never sent, and whether
  an apply could go ahead now. `--apply` writes 'Cisco' and nothing else
  (`… WHERE id = ANY($1) AND (esp IS NULL OR esp = 'Custom')`, 5,000 per
  transaction, safe to run again). `--fill-null` (only with `--apply`, off by
  default) also writes the other MX results into NULLs, which moves leads
  between campaigns: a decision of its own, and a big write.
- **Precondition**, read-only, checked before the first write and again before
  every chunk: no open push batch with a bucket or a routing stamp, of any
  source, may hold a changing lead in a pending or pushing item or among ids
  not gathered yet, and no such batch of an affected client may still be open.
  A lead whose ESP changes under such a batch can be skipped, and promotion and
  client-run contacts are not taken again.
- **It goes stale:** bison-sync inserts leads with no esp (they route to Google
  + Custom), so run it again after each Step 3 wave. Apply only once the open
  question Q3 is answered yes.

### The name audit: `scripts/report-esp-routing.mjs` (read-only)

```
node --env-file=.env.local scripts/report-esp-routing.mjs [--tag=ABC[,XYZ]] [--planned=<plan.csv>] [--json]
node scripts/report-esp-routing.mjs --from-file=<path> [--tag=ABC[,XYZ]] [--planned=<plan.csv>] [--json]
```

It reads every page of every install's campaign list (`EMAILBISON_KEYS`; a list
it could not read to the end stops the run) or a saved list (`--from-file`), and
writes nothing. Per client and install it shows every live main campaign ("TAG:
…", not Nurture, not archived; paused, completed and stopped count) with its role
under the old rules and the new ones (and whether they differ), who takes each
lead bucket and the buckets nobody takes, the new autopick verdict (picked, left
out with why, clashes) beside the old one, and every live name that already
reads as a campaign of the new set.

**`--planned=<plan.csv>`** applies ReplyRouter's written plan to a copy of the
list, one step at a time, and runs the audit after each step. One row per
campaign, header `install,client,action,campaign id,status now,leads now,current
name,new name`: `install` a short name (outboundhero, cleaningoutbound,
facilityreach, outboundclean) or a domain; `action` "rename" (an existing
campaign, by id, status and current name) or "create as draft" / "create";
optional `batch` and/or `step` columns order the steps (without them each
client's rows on one install are one step, in file order). Every row is checked
first: the campaign is on that install with that name and status, a created name
is not taken, every name carries the row's client tag, nothing is renamed or
created twice, no two campaigns of an install end with one name. Any problem
exits 1 before anything is simulated, with every problem and its line. Per step
it shows the rows, who takes each lead bucket on the installs the step touched,
and the unreceived buckets and clashes the starting list did not have; then
totals and each client's autopick verdict at the start and at the end. Run it on
the plan before ReplyRouter starts and after each batch of its changes: a clash
or a new unreceived bucket means stop and fix it first.

## The Bison lead mirror (`bison_leads`) — migrations 089/090/094/095

`scripts/sync-bison-leads.mjs` mirrors every Bison install's `/api/leads` into
`bison_leads` (~12.2M rows across four installs), then promotes into `leads` any
mirrored address we do not already hold. It is deliberately a **mirror, not a
merge** — merging would rewrite 8.7M rows on a disk-I/O-bound instance.

It answers three questions the app could not answer before: which Bison leads we
are missing, which campaigns a lead is *already* in (net-new forecast), and what
enrichment Bison holds that we do not (`cv_*`).

### ⚠ What the Bison API forces on you (measured 2026-08-26)

- **A page is 15 rows and cannot be changed.** `per_page`, `limit`, `page_size`,
  `perPage`, `size`, `count` are all accepted and all **ignored**. Page *count*
  drives cost.
- **Page-NUMBER pagination dies past ~1000 pages** with a 422 telling you to use
  cursors — it cannot enumerate a 7.9M-lead install at all.
- **Cursor pagination needs `pagination_type=cursor`, and Bison drops that
  parameter from its own `links.next`.** Follow the link as given and you get
  nothing usable. Every hop must re-apply it. The campaigns endpoint drops
  `search` the same way — **assume any parameter is dropped** and rebuild the URL
  from scratch, keeping only the `cursor` value out of Bison's link.
- **The cursor is base64 `{"id":N,"_pointsToNextItems":true}` walking DOWNWARD by
  id.** That is what makes it shardable: craft a cursor at any id and a walk
  starts there. 8 shards sustained **569 leads/sec**.
- Installs can switch page-mode ↔ keyset mid-day (`meta.last_page` disappears) —
  follow `links.next` in both modes.
- `GET /api/leads/{email}` is **~0.25s and case-insensitive**; `?search=` on
  leads is 34s+/timeout. Never use `?search=` on the leads endpoint.

### ⚠ Sustained throughput earns a blanket 429

Running ~150 rows/s for hours got **every shard** 429'd at once (the sync died at
188,761 of 8.05M). Three quick retries are not enough — a 429 is an instruction
to *wait*: `getPage` now sleeps **45s per 429, up to 12 times**, and `--pace <ms>`
adds a per-shard gap between pages. At `--pace 800` the same install ran for days
at ~85 rows/s with **zero** 429s. Slower and finishing beats faster and blocked.

### Sharding, resume, and the watermark

`bison_sync_state (instance_url, shard, from_id, to_id, cursor_id, rows_seen,
done, …)` holds one row per (instance, shard), updated after every page;
`--resume` restarts each shard from its stored `cursor_id` and skips shards
already `done`. A shard that throws logs and returns 0 rather than killing the
run — ⚠ **so a summary line can report a large row count while shards silently
failed.** Check for `shard N failed` before trusting a total.

`--incremental` (what the 3-day cron runs) uses shard **`-1`** as a pseudo-row
watermark — negative so it can never collide with real shards. The floor is
`greatest(max(bison_id), watermark)`; because ids only increase, everything above
it is exactly the new leads. **An install nobody has mirrored gets its watermark
seeded to today's top id and fetches nothing** — it collects only genuinely new
leads from the next run on, rather than refusing until someone runs a full sync.
The delta is itself sharded (~1 shard per 20k ids): as a single walk, 382,790 rows
took 2.8 hours.

⚠ `npm run sync-bison-leads` with no flags is a **full** 8-shard sync of all four
installs. The routine job must pass `--incremental` (the Railway service does).

### ⚠ An ORDER BY that half-matches its index is a time bomb

`importNew`'s claim ordered by `instance_url ASC, bison_id DESC` while
`idx_bison_leads_pending_import` is **ascending on both columns**. No btree scan
can serve a mixed direction, so Postgres sorted *every* pending row to return
5,000. At 188k pending that was unnoticeable; at 7.86M it stopped completing at
all (>170s) and killed the run **after** the mirror had finished — the expensive
work was already done and banked, and the cheap step threw it away.

Backward scan (`instance_url DESC, bison_id DESC`) is the same
newest-first-within-instance order and plans as a plain index scan: **46 ms**.

Two lessons worth generalising:

- **A composite index only serves an ORDER BY that is all-same-direction or
  all-reversed.** Mixed directions need a matching mixed index (`(a, b DESC)`).
  `EXPLAIN` any claim query that will run against a growing table — a `Sort` node
  above millions of rows is the tell.
- **A batched claim can be the slow part, not the batch.** The work per batch was
  fine; selecting *which* rows to work on was not.

### Custom variables (`cv_*`) — where the enrichment came from

Bison's `custom_variables` are `[{name, value}]` with **lowercase, mixed-separator**
keys: `city`, `state`, `category`, `"sub-category"` (hyphen), `"additional
category"` (space), `domain`, `address`, `company phone`, `google maps url`,
`question`. Migration 095 flattens them into 10 `cv_*` columns (raw jsonb averages
471 bytes/lead ≈ 1.8 GB).

This reversed 089's decision to skip them, which was wrong: 368,907 Bison-imported
leads had arrived with **no location and no category** — invisible to client
targeting — while Bison held city/state for ~100% of them. Applying the mirror's
`cv_*` back onto blank `leads` rows (set-based, per instance, in id ranges)
filled **916,344 leads**. Category coverage went 27% → 85%.

⚠ Clay's CSV headers for the same concepts are title-cased and *different*:
`Industry` → category, `Company Short Description` → subcategory, `Company SEO
Description` → additional category. Clay's unrelated **"Call Category"** column
must not be confused with them.

## Never-contact suppression (migrations 091/092)

Keyed on the **email address**, not the lead row — that is the whole point: a
suppressed address stays suppressed after the lead is deleted, so the Bison sync
cannot resurrect it on the next run. Verified end-to-end (delete → sync → still
absent).

- `suppressed_emails` (PK `email`) + `leads.is_suppressed` + partial index.
- `trg_leads_apply_suppression` fires BEFORE INSERT OR UPDATE OF email, so
  *anything* that writes a lead is covered — import, sync, manual edit.
- `fn_suppress_email(...)` / `fn_unsuppress_email(...)`, both SECURITY DEFINER,
  `EXECUTE` granted to `service_role` only (true only since migration 148: until
  then `anon` and `authenticated` could run them too; see "Grants" under
  Permissions).
- Enforced in **both** gates, asymmetrically by design: browse/export has an
  `includeSuppressed: true` escape hatch; **client eligibility has none.**
- UI: "Never contact" (Ban icon) beside Delete in the leads toolbar and in the
  lead detail panel; `POST /api/leads/suppress` takes `{emails|ids, reason?,
  delete?}`, `DELETE` unsuppresses.

## Precomputed client location coverage (migration 096)

"Which locations does this client have fewer than 500 leads in?" was a 7–10s
grouped scan of `leads` run **on client select**, and it silently exceeded the
180s statement timeout for the widest clients — swallowed by a `.catch(() => {})`,
so the operator just saw nothing.

Now `client_location_coverage` stores the exact `{locations, low}` payload the
route used to compute, refreshed by `scripts/refresh-location-coverage.mjs` on
the `client-sync` cron (that is the third step appended to its start command).
`/api/clients/location-coverage` reads the stored row; `?fresh=1` computes live
and stores the result back. Live compute uses a `country_code`/`state_code`
pre-filter before the regex conditions (7.6s instead of >180s) inside a
transaction with `set local statement_timeout`. Failures now surface as a red
retry pill instead of nothing.

Since 2026-11-20 (migrations 135 and 136) the threshold is the client's own
minimum (`client_targeting.min_leads_per_place`, else
`weekly_topup.default_minimum`, 500), and "available" leaves out the general
inboxes the loaded Clay General inboxes filter matches. The script and the route
share one computation, scripts/lib/coverage.mjs. Details in "Weekly top-up".

## Campaign pickers show status, date and size (2026-10-06)

Both pickers (export popup, Send-to-Bison wizard; nothing mounts the wizard
now) render each campaign's Bison
`status`, `created_at` and `total_leads` beside its name, sort **newest
first**, and hide **archived** campaigns by default (popup: toggle; wizard:
excluded, and never suggested). Helpers in
[campaign-meta.ts](src/lib/bison/campaign-meta.ts), covered by
`scripts/test-campaign-meta.mts`. Reason: a client whose B2C install was set
up in June carries a second campaign set with the **same names** as its March
B2B set (JPCA: `818` active, 60,916 leads vs `146` draft, 2,918 leads), and
name-only rows made them indistinguishable. Both routes already passed the
whole Bison row through; nothing displayed it.

**The export popup pre-selects the client's campaigns (2026-11-18, client
request; the per-provider rule since TASK-5B Step 2).** With a client selected,
the popup ticks every campaign of the client's that takes a lead, names the ones
it left out and why, or ticks NONE on a clash and says why
([campaign-autopick.ts](src/lib/bison/campaign-autopick.ts), covered by
`scripts/test-campaign-autopick.mts`). The client's campaigns: name `TAG: …`
exactly, not Nurture or archived (paused, completed and stopped count), on the
client's saved installs (else one Bison group). Per install, on its side (the
saved installs, else `INSTALL_SIDE`, a copy of `bison-groups.mjs`), the
receivers rule over their names (see "Campaign routing"):
- a **clash** (a lead bucket with two or more receivers: two would each get the
  same leads, and Bison refuses the second) ticks nothing. Clashes are counted
  once per install and set of receivers: "2 Outlook campaigns on <install>, so
  tick the ones to use";
- otherwise every campaign that receives a lead bucket is ticked, and the rest
  are named in the note ("Left out: TAG: SEGs (Cleaning Client) on <install>
  (takes no lead on a B2C install)"; an old catch-all every bucket of which has
  a campaign of its own: "every lead it would take has a campaign of its own");
- nothing to tick and no clash (the client's only campaign is a SEGs on a B2C
  install): nothing ticked, and the reason names them.

A pick is at most the 7 B2B and 3 B2C campaigns (MAX_CAMPAIGNS, 10). The
promotion push, client runs and shares pick the same way (shares over Active or
Draft only); the promotion push and client runs name the left-out campaigns in
their answers (`left_out`) and the batch's audit line. The first rule (all of
the client's campaigns or none, one per install and old bucket) was checked on
the 396 pushes of the 60 days before 2026-11-18: it ticked exactly the operator's
choice for 388; the 8 others fell back to manual.
The client scope of the list matches `TAG:` exactly too: the old bare prefix
listed other clients' campaigns (JPC showed JPCA's, JPC&A's and five more; SI
showed SINY's), and "All" would have ticked them. No push ever did.

"Sync campaigns" now reports what it did: `/api/bison/campaigns` returns a
`sync` block (`fetchedAt`, `total`, `perInstance`) and the popup shows it plus
"N new since last sync" after a manual sync. The wizard's step 3 has its own
Sync that re-runs `send-preview` and keeps choices that still exist.

⚠ **A two-install batch is settled at queue time** (`push-batch`): the worker
would refuse every unsided lead later (push-side.mjs) — on 2026-10-05 four
exports (CVJCIN, SCAS, RICS, TTT — 148,550 leads) were queued for clients whose
B2B/B2C mapping had not been synced yet, gathered in full, then skipped
entirely. Campaigns on the client's saved installs take that side; since
2026-11-18 the rest take **their install's fixed side** (OutboundHero and
FacilityReach = B2B, CleaningOutbound and OutboundClean = B2C;
[scripts/lib/bison-groups.mjs](scripts/lib/bison-groups.mjs)) when every install
in the batch belongs to ONE group, and that group is saved on the client
(`source = 'push'`, audit "Client Group Set From Push") after the batch is
queued. Installs spanning both groups are still refused (400), and so is a
two-install batch with no client tag. Before this, a client in no group sheet
could not push at all: the Nov-15 clients (ATOH, JMBCS, CCGSOR, SG, LBJ, JATL)
all got "has no B2B/B2C mapping". Tested by `scripts/test-bison-groups.mts`
(includes the worker's own routing on install-sided campaigns).

### Parallel sending, and `sent` means in the campaign (2026-11-20)

**What was wrong.** Bison does not add a lead to a campaign while the lead is
"in_sequence" in another campaign on that install unless the attach sets
`allow_parallel_sending`, and it answers 2xx for the chunk anyway ("Leads
successfully added to … Existing leads were not added.", no counts). The worker
never set the flag and marked every lead of a 2xx chunk attached. First seen
2026-10-05 (JPCO: 13,666 recorded, 10,423 in Bison) and left open. On the 18 Nov
pushes of nine new clients ~284k of ~694k `sent` leads were not in their
campaigns; live samples (20 per campaign) showed every missing lead in sequence
in another campaign (almost always another client's in the same service area) or
bounced. A later push skipped them as "already pushed", so they never retried.
The Clay tables this push replaced attach with `"allow_parallel_sending": true`
on the same endpoint (every "Add EB Lead to Campaign" column); dropping it was
the change the client noticed. The client's rule: clients sharing a service
area must be able to mail the same leads.

**What the worker does now** (scripts/lib/push-attach.mjs, used by
scripts/push-worker.mjs):
- The per-lead lookup it already made (`GET /api/leads/{email}`) returns the
  lead's `status` and `lead_campaign_data`; it is kept and planned per target
  campaign (`planTarget`). A retry with a known id reads the lead again by id.
  - **present**: already in the campaign (any status): no attach call, `sent`.
  - **blocked**: bounced or unsubscribed in the workspace; or in sequence in the
    SAME client's own campaign that can still send (draft, active, paused,
    unknown: never forced, it would put one person in two of a client's
    sequences, main and nurture or two ESP buckets); or in sequence elsewhere
    with parallel sending off. No attach call; recorded with the reason.
  - **attach**: everything else; `force` when it relies on parallel sending
    (in sequence in another client's campaign, or in this client's archived or
    completed one). The client of a campaign is the tag its name starts with
    (`campaignTag`); names and states come from `GET /api/campaigns/{id}`,
    cached ten minutes per install.
- Attach bodies carry `allow_parallel_sending: true` while `PUSH_ALLOW_PARALLEL`
  is not `0` (default on). Off, the leads it would force are `skipped` with the
  holder named instead of being reported as sent.
- After a 2xx, up to `PUSH_SPOT_CHECK` (default 2) forced leads per chunk are
  read back on draft/paused campaigns (an active campaign syncs within ~5 min,
  so an immediate read proves nothing there); one missing means every forced
  lead of that chunk is read, and the missing ones are recorded as not added.
- `itemOutcome`: `sent` = the lead is in every target, or in some with the rest
  named (`partial: not added to #id: reason`); `skipped` = in none, with the
  reason(s). Exports groups these reasons (push-batches/errors).
- Verified live 2026-11-20 on one lead (held by two other clients' active
  campaigns) into a draft: plan "attach, forced", 200, read back in the campaign
  at once, total_leads +1. Tests: `scripts/test-push-attach.mts` (pure, includes
  a simulated install that applies Bison's rule; invariant: recorded `sent` ⇔ in
  the campaign).
- Not changed: the synchronous `POST /api/bison/push` (src/lib/bison/push-leads.ts,
  no UI caller) still attaches without the flag or the plan.
- Old batches keep their records: items pushed before this deploy may say `sent`
  for leads Bison left out. Re-pushing a client with "Also send the
  already-pushed leads" re-plans each lead (present ones cost one lookup).

### Addresses that start with a digit (2026-11-21)

Bison's `GET /api/leads/{id-or-email}` reads a path that starts with digits as a
numeric id: `GET /api/leads/360abc@…` returns lead #360, someone else. The
worker's email check never matched, the create answered "taken", and the item
failed with "exists in Bison but could not be fetched by email": 831 of the 832
failures of the 20 Nov re-run of nine clients (887,021 leads; the 832nd started
with "/"), and the same cause behind the 18 Nov ones. Such addresses (~0.1%)
now go through `GET /api/leads?search=<email>&page=N` (exact match, any case;
`directLookupUnsafe` / `exactEmailMatch` in scripts/lib/bison-lookup.mjs,
measured 0.2–1.2 s), each call capped at 20 s with no retries (`bison()`'s
optional `{ timeoutMs, maxAttempts }`). After a "taken" create, any address the
direct route still cannot read gets one search before the item fails. Every
other lookup stays direct: the general search fallback stays gone (see
findLeadByEmail). Tests: `scripts/test-bison-lookup.mts` (includes a simulated
install with the quirk). Live check: 30 of the 832 failed leads, all found.

## Net-new forecast on export

After choosing campaigns, the export popup shows how many of the selected leads
are **not already in those campaigns** — `POST /api/bison/push-forecast` uses
`bison_leads.campaign_ids && ARRAY[...]` (GIN, migration 094). It reports per
instance and is honest about its own blind spot: coverage is `known` / `unknown`
/ `complete`, because a campaign we have not mirrored cannot be checked. For SBTB
it found 53,764 leads already in the chosen campaigns.

`/api/bison/push-stats` also carries a **lifetime** block (`everPushed`,
`everBatches`, `lastPushCompletedAt`) per client tag — the "did CCHS ever receive
anything?" question.

## Phase 1-3 (Spencer Loom, 2026-07-22)

Filters (migration 053; all in the shared fn_lead_filter_conditions helper —
fn_filter_leads_v2 now delegates to it): additionalCategory (include/exclude),
location.city is now IncludeExclude, keyword.matchMode 'contains'|'exact'
(exact = fn_exact_term_regex whole-phrase word-boundaried, plural-tolerant),
emailContains (include/exclude on email — weebly/.gov purges), tags
(substring on leads.tags), globalSearch (comma-separated OR across
email/company/name/domain/categories), and a special p_filters.emailSide
'b2b'|'b2c' splitting by the freemail_domains table. Hideable filter chips
persist in localStorage (use-hidden-filters.ts). Re-validation TTL is now 90d
(VALIDATION_REVALIDATE_DAYS).

Table: drag-select + shift-select + select-all-filtered; delete-from-database
(owner/admin) via the extended /api/admin/bulk-delete (accepts {ids} or
{filters}, exact server count, audit-logged).

Client routing: client_tags table synced from the client-groups sheet
(CLIENTS_SHEET_ID, npm run sync-clients) — tag -> instance pair (group1:
outboundhero/cleaningoutbound, group2: facilityreach/outboundclean).
Send-to-Bison wizard (send-to-bison-wizard.tsx): pick client tag ->
/api/bison/send-preview returns EXACT b2b/b2c split counts + candidate
campaigns per side (suggested = newest TAG-prefixed non-Nurture) -> reconfirm
-> two /api/bison/push-batch calls (one per side, emailSide + clientTag stored
on push_batches). ⚠ Nothing mounts the wizard now: no file imports
`SendToBisonWizard` (only `scripts/test-client-roster.mjs` reads its source),
and `/api/bison/send-preview` serves only it. It keeps the old name rule
(`legacyBucketFromName`: the per-provider routing only renamed its import), and
deleting it is a cleanup of its own. push-worker attaches the client tag to leads in Bison
(leadPayload tags[], merging existing leads.tags) — UNVERIFIED against live
Bison tag field; confirm on the first real send. Saved searches carry an
optional client_tag (filter_presets.client_tag; PUT to update in place).

Clay category import: scripts/import-clay-categories.mjs (npm run
import-clay-categories <folder>) — one CSV per client, filename=tag, matches by
lead id then email, sets category/subcategory/additional_category with
category_source='clay' (never over 'manual', diff-aware), appends the client
tag to leads.tags. Category enrichment precedence stays Bison/Clay > keyword >
AI (AI fallback still OFF pending green-light).

## Railway services (production topology, verified 2026-09-09)

Railway project `extraordinary-spirit` (`aa4d6c76-7b8b-4f29-9212-3c04c42de333`),
environment `production` (`80ed7802-75ee-453c-a8d6-b92e233de258`). All **9**
services deploy from THIS repo. Single replica everywhere.

| Service | Type | Schedule | Start command |
|---|---|---|---|
| `lead-database` | web | always on | (default Next.js) |
| `push-worker` | worker | always on | `node scripts/push-worker.mjs` |
| `targeting-worker` | worker | always on | `npm run targeting-worker` |
| `bounce-worker` | cron | `0 */6 * * *` | `node scripts/bounce-worker.mjs` |
| `client-sync` | cron | `0 */6 * * *` | `npm run sync-clients && npm run sync-targeting && npm run coverage-refresh` |
| `categorize-worker` | cron | `0 3 * * *` | `node scripts/categorize-worker.mjs --keyword-only` |
| `location-worker` | cron | `*/30 * * * *` | `npm run location-backfill` |
| `bison-sync` | cron | `*/30 * * * *` | `npm run bison-sync-cron` (2026-11-20; was `0 3 */3 * *` + `npm run sync-bison-leads -- --incremental`) |
| `validation-worker` | cron | `17 * * * *` | `npm run validation-worker` (added 2026-09-14) |
| `topup-worker` | cron | hourly, for example `23 * * * *` | `npm run topup-worker` (new 2026-11-20, migration 135; the owner creates it, DATABASE_URL only) |
| `backfill-worker` | cron | hourly, for example `41 * * * *` | `npm run backfill-worker` (new 2026-11-21, migration 138; the owner creates it later, DATABASE_URL only) |
| `campaign-swap` | cron | `0 6 * * *` | `npm run campaign-swap` (new 2026-12-14, migration 160; not created yet: the owner creates it after the canary, with `DATABASE_URL`, `EMAILBISON_KEYS`, `REPLYROUTER_URL`, `HARD_RESET_FEED_KEY`) |

`campaign-swap` runs the 50K swap (see "50K campaign cap, step 2b"): with
`campaign_swap` off a firing logs one line and writes nothing. It needs the
build command override below.

`topup-worker` runs the weekly top-up and the never-contact inboxes sweep; with
both switched off a firing writes nothing. Like every worker it needs the build
command override below. See "Weekly top-up" for what a firing does.
`backfill-worker` runs the database backfill (see "Database backfill (migration
138)"): with `database_backfill` off, or without 138, a firing logs one line and
writes nothing. It is not created yet; it needs the same build command override.

**`bison-sync` checks every 30 minutes and usually does nothing** (2026-11-20,
migration 131). [scripts/bison-sync-cron.mjs](scripts/bison-sync-cron.mjs) runs
the same incremental sync as before (`sync-bison-leads.mjs --incremental`, as a
child process) when either the top bar's **Sync now** button left a request in
`bison_sync_runs`, or no run has started since the regular slot (03:00 UTC on
days 1, 4, 7 … 31 — the old cron's calendar). Each run is logged there (start,
heartbeat every minute, finish, rows fetched, new leads, failed shards); a run
with no heartbeat for 10 minutes is marked failed at the next check; a partial
unique index allows one `running` row, so two syncs never overlap. The top bar
(`BisonSyncStatus`, `GET/POST /api/bison/sync`) shows the last run in Pacific
time. A failed run is not retried automatically — the panel shows it, and Sync
now re-runs it. `--dry-run` prints the decision only.

**Incremental slices are never skipped** (fixed 2026-11-20,
[scripts/lib/bison-incremental.mjs](scripts/lib/bison-incremental.mjs)). Until
then a slice that failed was only logged, the watermark jumped to the top id
anyway, and the floor was the GREATER of the watermark and the highest mirrored
id — so that slice was never fetched by any later incremental run. Now: the
floor is the watermark (max mirrored id only for an install with none); a
failing slice is retried twice from where it stopped; the watermark climbs only
over the slices that completed, counted from the bottom, so a slice that still
fails (or stops at `--max`) is fetched by the next run; incremental slices keep
their own progress rows (shard 100+) instead of overwriting the full sync's
0..7; and a `--resume` full sync only trusts a saved row of the same slice
(incremental runs had left "done" rows on shards 0..2, which a resume would
have skipped). A gap scan on 2026-11-20 found no slice already lost: every
10,000-id block of each install's latest million ids held 10,000 leads.
`--shard-size <ids>` (default 20000) sets the slice size. Tested by
`scripts/test-bison-incremental.mts`.

Also scheduled, but NOT a Railway cron:
`.github/workflows/daily-dashboard-refresh.yml` POSTs `/api/dashboard/refresh`
at `0 2 * * *` UTC. It contradicts the standing "crons live in Railway" rule and
is believed to be a silent no-op (see Known issues) — resolve, don't copy it.

### ⚠ A push to `main` does NOT auto-deploy — a workflow does it

Per-service auto-deploy is **off** for this project, and the project token lacks
the account-level permission to turn it on (`serviceInstanceUpdate` →
"Bad Access"). Worker services therefore ran **stale code for days** without any
visible failure. Measured on 2026-09-07: `bison-sync` imported 116,578 leads with
no enrichment from a 5-day-old commit, `location-worker` left 79,943 states
unresolved, and `client-sync` never ran the coverage refresh that had been added
to its start command.

`.github/workflows/railway-deploy.yml` closes this: on push to `main` it
enumerates every service and calls
`serviceInstanceDeploy(environmentId, serviceId, latestCommit: true)` for each,
failing the job if any service fails. It needs repo secret
`RAILWAY_PROJECT_TOKEN`. Full run takes ~20s.

⚠ Use `serviceInstanceDeploy(latestCommit: true)`, **never**
`serviceInstanceRedeploy` — the latter replays the OLD build and looks like a
successful deploy while changing nothing.

### ⚠ The location pass is SPLIT — never put both halves on a frequent cron

`npm run location-worker` still runs both halves and is kept for manual use,
but the cron runs **`npm run location-backfill` only** (geo-reference resolution
of leads that already carry city/state text — cheap, bounded, ~56k rows pending
at the 2026-08-25 measurement, near-zero once caught up).

`npm run location-inference` (`infer-company-locations.mjs`) is the other half
and is **deliberately unscheduled**. It targets the ~2.58M leads with no
location text at all, using the OFFSET-over-GROUP-BY pagination that
re-aggregates the whole table per page with `statement_timeout = 0` — the
pattern that exhausted the disk-I/O budget on 2026-08-07. Give it a schedule
only after that pagination is fixed (open TODO below), and never `*/30`.

### ⚠ Every worker service MUST override the build command

Workers run a single `node` script and never need the Next.js build — but
Railpack auto-detects Next.js and runs `npm run build` unless told otherwise.
That build **fails on any service without the Supabase env vars**, because four
API routes construct their Supabase client at module scope and Next evaluates
every route module during "Collecting page data":

```
Error: supabaseUrl is required.  →  Failed to collect page data for /api/leads/filter
```

Every worker therefore sets Build Command to `echo 'worker service: no next build'`.
`client-sync` was missing it and its build failed for 12 days (2026-08-05 →
2026-08-17), silently freezing the client roster and targeting rules.

The durable fix is to make those four routes lazy like the other 32
(`createAdminClient()` inside the handler, not at module scope):
`api/leads/filter`, `api/exports/stream`, `api/exports/process`,
`api/admin/unknown-stats`. **Not yet done.**

### Pausing a worker without Railway access

`categorize-worker` checks a lease row in `worker_locks` before doing ANY work
([categorize-worker.mjs:387](scripts/categorize-worker.mjs#L387)), so it can be
parked from SQL alone:

```sql
-- park it (exits immediately every run, zero DB work)
INSERT INTO worker_locks (key, owner, locked_until)
VALUES ('categorize-worker', gen_random_uuid(), now() + interval '30 days')
ON CONFLICT (key) DO UPDATE
  SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until;

-- release it
DELETE FROM worker_locks WHERE key = 'categorize-worker';
```

**A lease is currently held (set 2026-08-17, renewed since).** The blocker it was
set for — the unbounded `fn_sync_companies` call — is **fixed**; the worker now
loops until a round returns fewer rows than the limit. The lease is now held for
a different reason: releasing it turns on categorization, and the AI tier is
still awaiting the client's cost green-light. Release it (and drop
`--keyword-only`) only once that decision is made. No other worker uses this table.

⚠ Since migration 097, `worker_locks` has RLS enabled — the lease is reachable
from the `DATABASE_URL` connection (table owner) and the service-role key, but
**not** from a browser session any more.

---

## Migration discipline (learned the hard way)

1. **Never re-run all migrations wholesale against production.** The
   `for f in *.sql; do psql -f $f; done` loop in SETUP.md is what recreated the
   `fn_sync_companies` 0-arg overload and broke uploads + the categorize worker.
   Migrations 073/074 make that sequence self-healing, but the habit is unsafe.
2. **The live database has drifted from this repo.** Confirmed case:
   `fn_sync_companies` had `statement_timeout` raised `600s → 3600s` directly in
   the database, invisible in any migration file. **Always build a function
   migration from `pg_get_functiondef()` of the LIVE definition**, never from the
   repo's previous migration, or you will silently revert production changes.
3. **`CREATE OR REPLACE FUNCTION` does not replace a different signature** — it
   adds an overload. Changing or adding a parameter requires an explicit
   `DROP FUNCTION name(oldsig);`. Audit with:
   ```sql
   SELECT p.proname, count(*) FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname='public' AND p.prokind='f'
    GROUP BY 1 HAVING count(*) > 1;
   ```
4. After DDL, `NOTIFY pgrst, 'reload schema';` so PostgREST picks it up.

---

## Migrations 054–074 (previously undocumented)

| # | What it adds |
|---|---|
| 054 | `client_tags` full roster from the Client Tracker sheet; nullable instances for churned clients |
| 055 | `categorySearch` filter (OR across category/subcategory/additional) |
| 056 | `client_stats` cache + `fn_refresh_client_stats()` |
| 057 | Company include/exclude filter |
| 058 | Category exact-match, Custom Tags, Website filters |
| 059 | Subcategory index fix |
| 060 | City filter dropdown cache |
| 061 | Per-option lead counts in filter dropdowns |
| 062 | Per-side match modes (`includeMode`/`excludeMode`); `commercial_cleaning_excluded_titles` (230 terms) |
| 063 | `gateway` bounce type |
| 064 | Geo reference: `supported_countries`, `geo_admin1`, `geo_locations`, `location_aliases`, `company_locations`, `client_targeting` |
| 065 | State dual-match (code or full name) |
| 066 | `fn_location_entry_condition`, `fn_commercial_cleaning_condition`, `fn_client_eligibility_conditions` |
| 067 | Onboarding-sheet targeting sync provenance (`sheet_raw`, `include_industries`, `include_keywords`) |
| 068 | `push_batches.push_options` — per-client-tag export accounting |
| 069 | `campaign_presets`, `custom_lists` |
| 070 | `group` bounce type |
| 071 | `shared_searches` — shareable `/leads?s=<id>` links |
| 072 | `client_tags.client_type`; `policy` bounce type |
| **073** | **Drops the duplicate 0-arg `fn_sync_companies()`** |
| **074** | **`fn_sync_companies` default `NULL → 50000`** (bounded propagation) |
| **075** | **Empties `client_targeting.include_industries` / `include_keywords`** |
| **076** | Drops un-split comma lists from `exclude_industries` (the `TagInput` paste bug) |

## Migrations 077–097

| # | What it adds |
|---|---|
| 077 | `fn_lead_filter_conditions`: `categorySearch` widens 3 → 7 columns (adds `company`, `general_industry`, `specific_industry`, `company_overview`), include and exclude symmetrically |
| 078 | `client_targeting.exclude_terms` + `include_terms` `text[]`; backfilled as the lower-cased de-duped union of the four old lists |
| 079 | `fn_client_eligibility_conditions` switches to `exclude_terms`: one alternation regex per column across 6 columns |
| 080 | `targeting_sync_jobs` table + `fn_touch_targeting_sync_job()` trigger — queue for on-demand rules syncs (same durability model as `push_batches`) |
| 081 | `targeting_sync_jobs.snapshot` + `reverted_at` — undo for rules syncs |
| **082** | **DROP INDEX CONCURRENTLY on 9 provably-unusable `leads` indexes (reclaims 1,448 MB)** + `ANALYZE leads` |
| **083** | **DROP 3 strict-prefix-redundant `leads` indexes** (~380 MB) |
| **084** | **per-table autovacuum**: `leads` vacuum scale 0.2→0.05, analyze 0.1→0.02 |
| **085** | `fn_lead_filter_conditions` collapses per-term `categorySearch` into one alternation regex per column; the bounded count gets its own subtransaction |
| **086** | new `fn_filter_leads_count(jsonb)`; `skipCount` flag so rows + total run concurrently |
| **087** | data-only: `client_targeting.require_location = true` for every row |
| **088** | `columnFilters` keep-list; sort whitelist 7 → 27 columns; new `fn_lead_column_values(...)` |
| **089** | **new `bison_leads` mirror** (PK `instance_url`,`bison_id`) + `bison_sync_state` |
| **090** | `bison_leads` identity columns + `imported_at`; partial index `idx_bison_leads_pending_import` |
| **091** | **`suppressed_emails` + `leads.is_suppressed`** + trigger + `fn_suppress_email()` / `fn_unsuppress_email()` |
| **092** | Suppression enforced in `fn_lead_filter_conditions` (escapable) and `fn_client_eligibility_conditions` (not) |
| **093** | **Client exclusion terms match by CONTAINS** — `fn_regex_escape` replaces `fn_whole_term_regex` |
| **094** | `bison_leads.campaign_ids` bigint[] + GIN, trigger-maintained |
| **095** | **`bison_leads` gains 10 flattened `cv_*` columns** + `cv_fetched_at` (reverses 089's "skip custom_variables" call) |
| **096** | `client_location_coverage` — precomputed coverage payload per client |
| **097** | **RLS enabled on the last 8 tables**; authenticated-read on `api_logs` / `audit_logs` |

Detail worth carrying forward from these:

- **085/086 — the count path is the slow path.** 91 exclude terms × 7 columns =
  637 regex evaluations per row; collapsing 97 conditions into 7 took an exact
  count from **466s → 4.7s**. And the `SET LOCAL statement_timeout` bound did NOT
  hold. ⚠ It still does not, and never can (measured 2026-10-19): a `SET LOCAL
  statement_timeout` inside a function does not re-arm the timer of the
  statement already running, and `EXCEPTION WHEN OTHERS` cannot catch
  `query_canceled`. So the "degrade to the planner estimate" branches in
  `fn_filter_leads_v2` / `fn_filter_leads_count` are dead code; the function's
  own `SET statement_timeout TO '120s'` (which PostgREST applies before the
  call) is the only limit, and hitting it is an error (57014). `skipCount` rides
  **inside `p_filters`**, not as a new parameter — a new parameter would create a
  second overload instead of replacing the function (the documented trap).
- **087 — `require_location` is a 44× lever.** The `OR l.country_code IS NULL`
  escapes admitted 2.8M unlocated leads; BBS availability went 58,918ms → 1,335ms
  and its advertised count 2,611,332 → 154,406. Reversible with
  `UPDATE client_targeting SET require_location = false`.
- **091 — `is_suppressed` is `NOT NULL DEFAULT false`**, which is metadata-only in
  modern Postgres, so adding it did **not** rewrite the 8.4 GB table. Both
  suppression functions are `SECURITY DEFINER` with `EXECUTE` granted to
  `service_role` only.
- **093 — contains matching has a known, accepted cost.** `"bar"` now matches
  "Barbershop" (~34,000 leads that whole-word kept). That is the client's call, so
  that they get `"cleaning"` catching "drycleaning"/"CleaningCo" for competitor
  exclusion. `fn_commercial_cleaning_condition` deliberately stays **whole-word**
  for its 230 job titles. **Since 163 only terms of 6 characters or more match
  anywhere;** a term of 5 or fewer is a whole word again ("The client term rule").

---

## Permissions — enforce SERVER-side, always

`useHasPermission` / `AccessDenied` only hide UI. The API route is the boundary.

Two routes shipped with **no authentication at all** while using the service-role
client, and took `performedBy` from the request body (fixed 2026-08-18):
`api/admin/update-role` (any logged-in account — a viewer included — could
promote itself to owner) and `api/admin/reset-password`. Both now follow the
`api/admin/invite` pattern: `auth.getUser()` → look up the caller's role →
gate. **Never trust an actor id from the request body**; derive it from the session.

Extra rules now enforced in `update-role`: only an `owner` may grant `owner` or
change an existing owner's role, and the last remaining owner cannot be demoted.
`delete-user` also refuses self-deletion.

**Exports are `owner`/`admin`/`manager`.** `exports/stream`, `exports/process`
and `exports/log` each check the role — previously any authenticated session
could stream all 8.19M leads, contradicting the `viewer` row in the table above.
`export-button.tsx` hides the control for viewers so the UI matches the server.

When adding a route, copy an existing gated one; the audit above found 16 routes
with role checks and 4 relying on middleware position alone.

### ⚠ The middleware verifies nobody: every route checks the caller itself (2026-12-10)

`updateSession` (src/lib/supabase/middleware.ts) calls `getSession()`, which in
auth-js 2.99.1 only READS the session cookie: no signature check, no call to the
auth server (`__loadSession` in GoTrueClient.js; Supabase's own docs say never
to trust it in server code). So a hand-made cookie gets past the middleware
with **no account**. The middleware is a redirect for the UI, nothing more.

So every handler confirms the caller itself, BEFORE any work:
`auth.getUser()` on the cookie-bound client (`@/lib/supabase/server`) with a
401 when there is no user, or `requireRole(min)` from `src/lib/enrich/auth.ts`
(getUser + the role from `user_profiles`, 401/403); machine routes excluded
from the middleware use a Bearer key (`intakeKeyStatus` / `costingKeyStatus`:
fail closed under 32 characters, sha256 + timingSafeEqual) or an `api_tokens`
token (`validateApiToken`). A check in GET does not protect POST in the same
file. Pages are covered by the `(app)` layout's `getUser()`, which sends a
hand-made cookie back to /login.

Found by a read-only sweep of all 137 route files / 175 handlers on
2026-12-10 (no live request sent): `/api/leads/filter` had no check and served
full lead rows (200 a call, any filter or offset) to such a cookie;
`/api/dashboard/refresh` ran `fn_dashboard_stats` for anyone (about 15 parallel
calls take all 15 web-pool connections); `/api/backups/trigger` read every lead
into the web process (deleted, with its never-rendered `BackupSection`); GET
`/api/filters/presets` ignored its own `getUser()` result (no rows leaked only
because `user_id.eq.` fails the uuid cast). All four now check first: filter =
getUser (like `/api/leads/count`), refresh = `requireRole("manager")` (like the
Dashboard page), presets GET = 401. Left without a caller check on purpose:
`/api/aiark/webhook` (answers 200, reads nothing) and the two 501 stubs under
`/api/integrations/`. Making the middleware itself verify was rejected for now:
`getUser()` there adds a Railway→Sydney round trip to every page and request,
and `getClaims()` only verifies locally if the project uses asymmetric JWT
signing keys (with the legacy HS256 secret it falls back to `getUser()`).

### RLS is on for every table (migration 097, 2026-09-09)

All **37** public tables now have `ROW LEVEL SECURITY` enabled. Eight had it off:
`api_logs`, `audit_logs`, `dashboard_top_job_titles`, `filter_presets`,
`freemail_domains`, `lead_job_titles`, `validation_jobs`, `worker_locks` — so any
authenticated browser session could read **and write** them straight through
PostgREST, including parking/unparking the categorize worker and tampering with
the audit trail.

Nothing server-side changed: the service-role client bypasses RLS, and scripts
connect via `DATABASE_URL` as the table owner (RLS is **not** `FORCE`d). Only two
of the eight are read from the browser, so only they got a policy:

```sql
CREATE POLICY "Authenticated read api logs"   ON api_logs   FOR SELECT TO authenticated USING (true);
CREATE POLICY "Authenticated read audit logs" ON audit_logs FOR SELECT TO authenticated USING (true);
```

The other six are default-deny outside the server. **When adding a table, enable
RLS in the same migration**; a table with no policy is server-only by default,
which is the safe direction. Verify with:

```sql
SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity;
```

⚠ Enabling RLS is invisible to server code, so it will NOT show up in testing
through the app — probe with the anon key to confirm enforcement is real.

### Grants: the public key reaches nothing, signed-in sessions only what the pages use (migration 148, 2026-12-10)

The anon key ships in the browser bundle and this repo is public, so anyone can
call PostgREST as `anon`. Until 148 the default privileges of `postgres` in
`public` granted every new table, sequence and function to `anon` and
`authenticated`, and PostgreSQL grants `EXECUTE` on every new function to
`PUBLIC`; the `REVOKE … FROM PUBLIC` lines in 088 and 091 left the explicit
grants in place. Measured 2026-12-09: the anon key could run 57 of the 90 app
functions (29 `SECURITY DEFINER`, including `fn_filter_leads_v2`,
`fn_export_leads` and the suppression functions), read every row of 15 tables
through `USING (true)` policies (`bison_leads`, `suppressed_emails`,
`client_targeting`, `campaign_presets` …), and any signed-in user could change
their own `user_profiles.role` through PostgREST.

Since 148:

| Role | What it can use in `public` |
|---|---|
| `anon` | nothing |
| `authenticated` | 4 functions: `get_user_role()` (inside 13 RLS policies) and the filter-dropdown RPCs `distinct_values`, `filter_option_counts`, `search_column_values`. 12 tables, only what the pages do: `user_profiles` SELECT + UPDATE(`full_name`); `leads` SELECT, INSERT, DELETE; `lead_history` SELECT, INSERT; `api_tokens` SELECT, INSERT, UPDATE(`is_active`); `export_jobs` SELECT, UPDATE(`status`, `error_message`); SELECT on `api_logs`, `audit_logs`, `dashboard_snapshots`, `upload_batches`, `lead_categories`; and for the two SECURITY INVOKER triggers on `leads`, `suppressed_emails` SELECT(`email`) and `lead_job_titles` SELECT(`lead_id`), INSERT(`lead_id`, `title`), DELETE |
| `service_role`, `postgres` | unchanged (server routes, workers, crons, ReplyRouter) |

The 14 `USING (true)` read policies are gone; the `suppressed_emails` one is now
`TO authenticated`, because the "Add lead" trigger reads it as the signed-in user.
Role changes stay on `/api/admin/update-role` (service role).

⚠ **New objects are closed by default.** 148 also changed the default
privileges: a table, sequence or function that a migration creates as
`postgres` is granted to `postgres` and `service_role` only, and new functions
no longer get `EXECUTE` for `PUBLIC` (a global default, every schema). If a
**browser** page (the supabase-js session client) needs a new table, column or
RPC, the same migration must `GRANT` it to `authenticated` (and add a policy).
Server routes and workers need nothing. A missing grant fails only in the
browser (PostgREST "permission denied"), never in server-side tests.

Trigger functions need no `EXECUTE` grant to fire (PostgreSQL checks it only at
`CREATE TRIGGER`), but whatever a `SECURITY INVOKER` trigger function reads or
writes still needs the writer's grants: that is why `suppressed_emails(email)`
and `lead_job_titles` keep narrow grants.

148 was applied in the SQL editor after a rolled-back rehearsal on production
that ran the pages' own calls as a signed-in owner, as `anon` and as
`service_role` (0 failures); its built-in end-state check refuses to commit any
other state. The undo script (generated from the live grants) and the
before/after checks are kept with the ops notes, outside this repo.

Known and unchanged: "Add lead" with a Title fails (`lead_job_titles` has RLS
with no policy, so the title trigger's insert is refused); the pg_trgm and
pgstattuple functions in `public` belong to `supabase_admin` and stay runnable
by `anon` (they expose no lead data).

Check (expect `0 | 0 | 12 | 4`; CASE because SQL does not promise to test the
`relkind` first):

```sql
SELECT
  (SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
               THEN has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
                    OR has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE')
               ELSE false END) AS anon_tables,
  (SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('anon', c.oid, 'USAGE,SELECT,UPDATE')
               ELSE false END) AS anon_sequences,
  (SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND CASE WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
               THEN has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
                    OR has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE')
               ELSE false END) AS authenticated_tables,
  (SELECT count(*) FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proowner = 'postgres'::regrole
      AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS authenticated_functions;
```

---

## Clients page: client status and the sync buttons

### The client list is the onboarding tab (2026-12-04)

**Which clients exist, and their status, type and name, come only from the
"Onboarding Form Responses" tab** of the onboarding workbook
(`CLIENT_TRACKER_SHEET_ID`): the sheet every platform uses (user, 2026-12-04).
The GMaps Scraper app builds its clients from the same tab the same way, so both
hold the same clients under the same tags (235 on 2026-12-04, matched one for one).
The merge is `scripts/lib/onboarding-roster.mjs`, shared by the cron and "Sync with
sheet":

- Clients: "Client Abbreviation", split exactly as the scraper app splits it (on
  `" & "`, `" / "` or `" AND "` with the spaces, both halves 3+ characters). A tag
  joined without spaces stays ONE client. A client on two rows takes the later row.
- Status ("Status"), type ("Client Type"), name ("Company Name", column J; blank
  for most rows, and then the name is the tag: the upsert keeps old values where
  it gets null, so a blank would keep a stale name).
- Sheet1 and the Groups tab only give the Bison group of a client the tab lists;
  the owner tab only its owner. **The "Client Tracker" tab is no longer read.**
- A run that would remove more than **25** clients is refused (409 from the
  button), so a damaged sheet cannot empty the list. `CLIENT_SYNC_MAX_REMOVALS`
  on a service changes the number; the script also takes `--max-removals=N`.
- Columns are found by header, so a moved column still reads; a missing
  "Client Abbreviation" or "Status" header fails the run with nothing written.
- `node --env-file=.env.local scripts/sync-clients-from-sheet.mjs --dry-run`
  prints the clients it would add and remove and every status, type, name and
  group it would change. Tests: `scripts/test-onboarding-roster.mjs` and
  `scripts/test-churn-dates.mjs` (local database, rolled back).
- A client the sync writes as Active (new, or back from another status) joins the five
  pipeline client lists within 15 minutes (a Non-Cleaning or OS client every one but
  personalisation), through the enrich-worker's sweep (2026-12-16),
  if the sweep has not handled it before: every client Active at the sweep's first run, and
  every client that joined since, is handled and never added again, except a client in
  `personalisation_skipped` whose type is no longer Non-Cleaning or OS, which joins
  personalisation ("A retype" in "New clients join the pipeline lists"). Not added either: a
  client whose held rows wait for an admin, a batch too big for one sweep, a tag the sheet
  would refuse (see "New clients join the pipeline lists"). The sync itself is unchanged.

What the old roster (Client Tracker + Sheet1) got wrong, found 2026-12-04: it
split every `&`, so a joined tag became two made-up halves that no other platform
has (and the onboarding status went to the halves, leaving the joined tag with
none); clients only on the onboarding tab never got in; clients only on the
tracker did. The rules sync (`sync-client-targeting-from-sheet.mjs`) already read
the onboarding tab with the scraper's split; its "second-chance split" only fires
when every half is a known client, which no longer happens.

**Status lives in the sheet, not the app.** `client_tags.status` is whatever the
onboarding tab says; anything containing "churn" renders as Churned (greyed row,
excluded from the Active filter).

The Active/Churned badge on each row IS a button (`PATCH /api/clients`, writes
"Confirmed Churn" / "Healthy"), but ⚠ **a sheet-stamped status overwrites that
toggle within 6 hours.** The toggle only sticks for tags whose sheet status is
blank. To churn a client permanently, change the sheet.

Three buttons, each doing a *different* amount of work:

| Button | Route | Scope |
|---|---|---|
| **Sync with sheet** | `POST /api/clients/sync-sheet` | **Full** — the same merge as the cron: new clients, names, statuses, types, group mappings |
| Sync groups | `POST /api/clients/sync-groups` | Bison group/instance mappings only — never inserts a tag, never clears a mapping |
| Refresh stats | `POST /api/clients/refresh` | Recomputes lead counts from the DB; touches no sheet |

`sync-sheet` (owner/admin/manager) mirrors `sync-clients-from-sheet.mjs` exactly —
same merge (`onboarding-roster.mjs`), same COALESCE upsert (a client with no group
this run can never NULL out an instance mapping), same delete-absent-tags step
and removal cap, one transaction — so running it and the cron concurrently
converges to the same rows. Both must run the same code: deploy the web service
and `client-sync` together, or each would undo the other's list every 6 hours.
It reports what changed (`added`, `statusChanged`, `namesChanged`, `removed`,
`removedTags`) rather than just "done". It needs `CLIENT_TRACKER_SHEET_ID` on the
**web** service, which was missing until 2026-09-09 (the crons had it, the web
service did not).

⚠ Statuses drift in bulk. A single manual sync on 2026-09-09 applied **73**
status flips that had accumulated in the sheet — that is normal, not a bug.

### "Sync groups" specifics

`POST /api/clients/sync-groups` (owner/admin/manager) re-reads the **Groups tab**
of the tracker workbook (gid `239723744`) and applies Bison group changes on
demand, instead of waiting for the 6-hourly `client-sync` cron.

**Since 2026-11-18 the cron and "Sync with sheet" read the Groups tab too**: it
decides the group of every roster tag it lists, and `CLIENTS_SHEET_ID` →
`Sheet1` (which had drifted) only fills tags the tab does not list. Until then
every cron run wrote Sheet1's group back over a Sync-groups move — CCGNWA and
CCHS were group 1 in the tab and in Bison but group 2 in Sheet1. If the tab
cannot be read, a sync writes **no** group at all (COALESCE keeps every saved
one) rather than falling back to Sheet1. All three read the tab through the same
parser (`parseGroupsTab` in scripts/lib/bison-groups.mjs); the cron's `--dry-run`
prints the group changes a real run would make.

Groups only: it updates `group_no` / `b2b_instance` / `b2c_instance`, never
inserts a tag (roster stays the cron's job), and never clears an existing
mapping (`COALESCE` semantics — a tag missing from the sheet keeps what it has).

Since 2026-11-20 (migration 132) it also records the read, as the cron and "Sync
with sheet" do: every client's `on_groups_tab` and the churn cell of each listed
client, in the same pg transaction as the group updates (one `UPDATE ... FROM
unnest`, through `getPool()`, under the readers' shared lock). So a client the tab
does not list now reads "not on the Groups tab" and cannot receive shares or
top-ups, although its group mapping is kept. Its answer adds `warnings` and
`groupsTab`. See "Churn dates and who can receive" below.

⚠ **That tab is NOT two adjacent tag columns**:

| A | B | C | D | E | F | G | H |
|---|---|---|---|---|---|---|---|
| Group 1 tags | Status | Churn Date | Plan | Group 2 tags | Status | Churn Date | Plan |

Reading `A:B` would treat "Active"/"Churned" as client tags and create clients
named `ACTIVE`/`CHURNED` **with real Bison routing**. The route finds the two tag
columns by header regex and rejects any Status/Plan value via `NOT_A_TAG`.
Shared Sheets auth now lives in [src/lib/google/sheets.ts](src/lib/google/sheets.ts)
(readonly scope only).

## The client list (2026-11-21)

Every client dropdown reads one cached list, `src/lib/clients/roster.ts`
(`useClientRoster()`), so it opens at once. That covers the top bar picker on
Leads, AI Ark, Companies and its review; saved searches (Presets); Send to Bison;
the export popup's client scope; and the Uploads page's People send. The Clay
tab's picker (clients with Clay tables) and the Sharing page keep their own reads,
because they list other things. No migration; web only.

- **Where it is kept.** In memory and in `localStorage` per signed-in user (key
  `ohdb:client-roster:v1:<userId>`, `{ v: 1, at, owner, clients }`, shown up to 7
  days old), so a dropdown shows it at once, also after a reload. Every storage
  access is in try/catch, so private mode or a full quota still works from memory.
- **When it refreshes** (in the background; one fetch at a time, callers share it):
  when the app loads (`ClientRosterPrefetch` in the app layout); when a dropdown
  opens and the list is over a minute old (`ROSTER_FRESH_MS`); when the tab comes
  back after 10 minutes (`ROSTER_REFOCUS_MS`); and forced right after Refresh
  stats, Sync groups, Sync with sheet or a status change on the Clients page. A
  failed refresh (401, the middleware's login redirect, 500, no network) keeps the
  list on screen and sets `error`. "Loading clients" shows only while there is no
  list; an empty list reads "No clients".
- **Sign out** clears memory and every stored list before `signOut()`; signing in
  as another user drops the other user's stored list. Server rendering always gets
  an empty list.
- **The route** (`GET /api/bison/client-tags`) keeps its session check
  (`auth.getUser()`), then runs ONE statement through `getPool()` (`client_tags`
  LEFT JOIN `client_stats`, autocommit, no SET) where two supabase-js reads used to
  be. The answer is the old one plus `name`. Every answer carries `Server-Timing`
  (`auth`, `db`, `total`) and `Cache-Control: private, no-store`: read Server-Timing
  in the browser's network panel to see where a slow call spent its time. Locally
  the statement takes about 1 ms and a warm call about 2.5 ms.
- **Rule for new code:** only `roster.ts` names the route. A new client dropdown
  uses `useClientRoster()` and calls `refresh()` when it opens, never a fetch of
  its own. The route imports the row type with `import type` only.
- **Still on the route's path, not changed:** the middleware's `getSession()` (a
  cookie read, plus a network call only when the token needs refreshing), the
  route's `getUser()` (one Supabase Auth round trip per call), and, after 30 s with
  no database use, a new pooler connection (`getPool`'s idle timeout). Only the
  background refresh waits for them: the dropdown shows the cached list.
- **Test:** `node --env-file=.env.local scripts/test-client-roster.mjs` (local
  database, 88 checks; made-up `RTTEST_` clients in a transaction that is rolled
  back; the route and the store through a TypeScript loader; the wiring by source).

## Targeting include-lists are empty by design

`client_targeting.include_industries` / `include_keywords` are **always empty**
unless set by hand in the Rules dialog (client request 2026-08-18; migration 075
cleared 960 + 1,960 entries). `sync-client-targeting-from-sheet.mjs` no longer
writes them — Pass D was deleted; Pass B still *asks* the model for the include
side but uses it only to keep a category out of `exclude_industries`.

Neither ever gated pushes. The only behaviour change: selecting a client on the
Leads page no longer pre-fills the Category-search filter.

Since G4 (migration 168) the include side has a home of its own for the places feed:
`client_targeting.target_categories` ("Onboarding categories in the places feed"
below). It is never written into `include_industries`, `include_keywords` or
`include_terms`: the Rules dialog copies `include_industries` into `include_terms`
when that is empty, and `include_terms` gates the pipeline (`client_inclusions`).

## Sheet non-answers never change a client's rules (2026-11-20)

A blank or non-answer cell in the onboarding sheet ("N/A", "none", "Already
Provided", "see above", dashes) never reaches the AI and never changes what is
stored: the client keeps its places, or its exclusions (`exclude_terms`
included, so a Rules-dialog edit survives), as they are. The list is
`isNonAnswer` in scripts/lib/targeting-answers.mjs; only the whole cell counts,
so "No restaurants" is still an answer.

Two replies are failed passes (stored values stay, `sheet_raw` does not
advance, the next run tries again): a places reply with no usable place, and a
reply that only repeats a prompt's worked example (the exclusion prompt's 22
terms, 21 before 2026-12-17, or the location prompt's 16 West Texas towns, read
from the prompts themselves; `echoesExample`). Before this, "Already Provided"
came back as the 21 example terms and blank places were stored as an empty list,
which the send gate reads as the whole country. It stops new damage only:
clients already damaged need a separate repair. Pure test, no AI and no
database: `node scripts/test-targeting-answers.mjs` (it also holds the exclusion
prompt to the client term rule: see "The sheet sync writes lists for the rule").

## Places edited by hand win, and the service area (migration 139, 2026-11-23)

A client's places (`client_targeting.countries`, `include_locations`,
`exclude_locations`) are edited in the Clients page's Rules dialog and on the Clay
tab (Client setup, Location), and a hand edit is never overwritten by the
6-hourly onboarding-sheet sync. Each client also has a service area: its area in
words, which prompts read as `{{Service Area}}`. A client nobody edits behaves as
before.

- **The lock.** A save that changes the places or the countries (`PUT
  /api/clients/targeting` from the Rules dialog, `PUT /api/clients/location` from
  the Clay tab) sets `locations_locked`, `locations_locked_by` and
  `locations_locked_at`, writes a `client_targeting_log` row ('save': the three
  lists before and after, nothing else) and an audit line with counts only. A save
  that leaves them as they were locks nothing (places compare by country, state
  code and city, order and spelling aside). Both routes check places with
  `src/lib/clients/targeting-validate.ts` (`validateEntries`, moved out of the
  targeting route, and the dialog's `parseEntry`/`entryLabel`), countries against
  `supported_countries`, and both take the per-client lock `client-places:<tag>`.
  The targeting route's PUT now runs on `requireRole("admin")` and `withTx` (the
  same owner and admin as before); its GET is unchanged and adds
  `locked_by_email`.
- **The sheet sync** (`scripts/sync-client-targeting-from-sheet.mjs`): a locked
  client gets no places pass (no AI call), and the write leaves its `countries` and
  `include_locations` alone, checked again inside the statement (`CASE WHEN
  client_targeting.locations_locked`), so a lock taken while a run works still
  wins. Its terms, `sheet_raw` and `sheet_synced_at` are written as for any client.
  Its line and the run's summary say "places kept (edited by hand)", and the dry
  run marks it. The Clients page's preview (`GET /api/clients/sync-rules?preview=1`)
  lists such clients as `placesKept`, and the confirm dialog names them. Before 139
  is applied the sync reads every client as not locked and writes as it always
  did. The script's work after the sheet is read is `syncSheetClients(pool,
  sheetClients, opts)`, exported for the tests; the script runs only when run as a
  script (`IS_MAIN`, as sync-clients-from-sheet.mjs).
- **Follow the sheet again** (the dialog's lock line and the Location tab, admin):
  `PUT /api/clients/location {tag, unlock: true, version}` clears the lock, logs
  'unlock', and removes `locations` from `sheet_raw`, so the next sync sees the
  row as changed and reads the places from the sheet even when the sheet has not
  changed since the lock (it parses the exclusions again too, as for any changed
  row). A sheet cell with no answer still keeps the places. Reverting a sync job
  (`/api/clients/sync-rules/revert`) restores the places of its snapshot whatever
  the lock says (not changed by this build).
- **`GET/PUT /api/clients/location`** (manager reads, admin writes;
  `src/lib/clients/location-server.ts`): the places, the lock (when, and the email
  of who locked them), the sheet's places text (read only), the service area
  (`value`, `source`, `effective`, `from`, `fallback`, `updatedAt`) and a `version`
  (`client_targeting.updated_at` and `client_variables.updated_at`). PUT takes
  `countries`, `includeLocations`, `excludeLocations`, `serviceArea` (text, or null
  to remove it), `unlock` and `version`: 409 `{changed}` for a stale version, 400
  with every reason, unlock together with changed places refused. A client's first
  places make its rules row, with the commercial-cleaning exclusions on for a
  cleaning client, as the sync does. Both answer 409 before 139 is applied.
- **The service area**: the client's `client_variables` row `service_area` (typed:
  source manual, at most 5,000 characters; every save and removal in
  `client_variables_log`). `serviceAreaFor()` in
  `scripts/lib/enrich/service-area.mjs` is the one place it is chosen: the typed
  value; else the sheet's places text (`sheet_raw.locations`, trimmed, at most 600
  characters, a cell with no answer skipped); else a label of the places (the first
  12 cities as "City, ST", how many more, then the state codes); else empty.
- **The pipeline column**: People and General have `service_area` ("Service
  Area"), our own column on the action `client_variable` (client-checks.mjs),
  placed before the personalisation steps. It reads the client's variable and rules
  at run time, cached 30 seconds as the rules are (never older than the row's
  `next_run_at`), costs nothing, has no switch, and is empty, never an error, for a
  client with nothing. A prompt reads it as `{{Service Area}}` (`{{service_area}}`).
  A client's tables get the column at their next `ensurePipelineTables()`. A
  changed service area changes the rendered prompts that read it, so their AI
  steps ask (and pay) again for the rows run after it.
- **The Clay tab:** `src/components/clay/location-tab.tsx` (`LocationTab({ tag })`,
  in the Client setup sheet): countries, include and exclude places, the lock line
  with Follow the sheet again, the sheet's text, the service area with a preview of
  what prompts get and from where, and "Use the sheet's text". Save sends the
  version back; a 409 loads again.
- **Tests:** `node --env-file=.env.local scripts/test-client-location.mjs` (local
  database only, 139 applied, 162 applied by it and left applied: until 162 is on main, back it
  out after the run, `node scripts/fixtures/migration-162.mjs back-out` under the same lock, since
  main's test-aiark C4 checks 066's gate; made-up `XQ2A` to `XQ2G` clients and a fixture
  variant, removed at the end; OpenAI's chat answers stubbed for the sync's passes,
  every other address refused; 91 checks, under 2 seconds): 162 (G), serviceAreaFor, the
  compiled columns, the action through `runRow`, both routes through `routeLoader`
  (roles, 409, every validation reason, the lock and its log), and the sync's write
  with a locked client, a client locked while it runs, the dry run, Follow the
  sheet again and the next sync; New York, the Bronx and an accent through the
  Rules dialog and the sheet sync (N).

## The client term rule (migration 163, 2026-12-17)

One rule for every matcher of a client's exclusion and inclusion terms
(`client_targeting.exclude_terms`, `include_terms`):

- Case is ignored; accents and widths are not folded ("cafe" never catches "Café").
- **A term of 5 characters or fewer stands as a whole word** (every character of the
  trimmed term counts, spaces and punctuation too): no letter or digit right before it
  or right after it, with one plural ending allowed before that last check ("s", or
  "es" when the term ends in s, x, z, ch or sh). Inside the term a run of spaces
  matches any run of white space; every other character must match as written. So
  "bar" catches "Sports Bars", "bar_and_grill" and "Bar & Grill", never "Barbershop"
  or "Subaru"; "pub" never "Certified public accountant"; "spa" never "Aerospace";
  "at&t" never "at T-Series". It also no longer catches compound spellings
  ("brewpub", "steakhouse", "medspa"): the lists hold those as terms of their own.
- **A term of 6 characters or more matches anywhere**, exactly as since 093
  ("cleaning" catches "Drycleaning" and "CleaningCo", the client's reason for 093).
- Company descriptions (the pipeline only; the gate never sees them) keep whole words
  for every term (`wholeTermSource`).

| Matcher | Where |
|---|---|
| The push gate and everything that reads it (push worker, send-preview, push-batch, forecast, stats, availability, coverage, top-up, validation refill, campaign refill and cap trim, question variables, fit push, lead sharing) | `fn_client_eligibility_conditions`: `string_agg('(' \|\| fn_exclusion_term_regex(x) \|\| ')', '\|')` on its six columns |
| The Leads page | `fn_lead_filter_conditions`: `categorySearch` takes a third mode, `'rule'` (`includeMode`, `excludeMode` or `matchMode`), one `fn_exclusion_term_regex` alternation on its seven columns; `'contains'` and `'exact'` are unchanged. Picking a client sets `'rule'` on each Category side its terms fill, if the side was empty (`APPLY_CLIENT_TARGETING` in `src/lib/hooks/use-filters.ts`; deselecting takes it back off a side it empties); the chip shows it as "Client rule", and `normalizeFilterState` keeps it for the Category search only. So the count, exports, send-preview, the direct push, push-batch and its worker match a client's terms as the gate does. Until 163 is applied the Leads filter reads `'rule'` as `'contains'`. A saved search or shared link keeps the modes it was saved with: one saved before this change matches its client's terms by `'contains'` until its Category sides are set to Client rule |
| The pipeline | `clientTermTest(term)` and `shortTermSource(term)` in `scripts/lib/enrich/client-checks.mjs`, through `companyTermHit` (the name and industry): `client_exclusions`, `client_inclusions` and the LinkedIn final check, so every row source and lead run |
| The GMaps scraper (gmaps-ui, its G5) | Its own copy, picked by the places feed's `terms_rule`: `"contains"` (every term anywhere, as before) until the flip setting names `"short-whole-word-5"`, this rule. See "Places feed for the GMaps scraper" |

The People template passes a person's `sub_category` to `client_exclusions` as the
description, so there every term is a whole word, while the gate reads `subcategory`
by the rule above. The Rules dialog's help, the AI Ark plan notes and the pipeline's
column descriptions say the rule as above.

`fn_exclusion_term_regex(term)` (IMMUTABLE, postgres and `service_role` only) returns
the regex for `~*`: for a short term `(?<![[:alnum:]])` + the escaped term with its
space runs as `\s+` + `(?:es)?` or `s?` + `(?![[:alnum:]])`; for a longer term
`fn_regex_escape(term)` alone; NULL for a blank one. It cannot reuse
`fn_whole_term_regex`: `\m` and `\M` count "_" as a letter, which would free
"bar_and_grill".

**Word characters and case, SQL against JavaScript.** Postgres' `[[:alnum:]]` comes
from ICU, the default collation's provider (production: 17.6, its classes measured code
point by code point on 2026-12-17 byte-identical to the local test database's; ICU's
Unicode 15.1). JavaScript's `[\p{L}\p{Nd}]` (`WORD_CHAR`) runs with the flags `"iu"`
(`TERM_FLAGS`). Superscripts and fractions (`\p{No}`), Roman numerals (`\p{Nl}`),
combining marks, "_" and all punctuation are word breaks on both sides (`[\p{L}\p{N}]`
would not be: "Bar²" was a disagreement), with one exception: `"i"` folds U+0345 (a
combining Greek mark) to iota, so JavaScript counts it as a letter. Apart from it the
classes differ only on the 4,382 letters and digits Unicode 16.0 added (Node 22 knows
them, the database's ICU does not yet). White space (`\s`) differs only on U+001C to
U+001F and U+0085 (Postgres) and U+FEFF (JavaScript). Case is ignored differently:
`~*` matches each character of a term in its own lower and upper case only, while
JavaScript's `"i"` (a short term) and `toLowerCase()` (a longer one) fold further, so the
long s, the Kelvin sign, a final sigma, the micro sign, "ẞ" and "İ" match in JavaScript
only. Such characters are rare in business names, and no stored term held one on
2026-12-17; matching them as the database does would take a hand-made case table in
JavaScript, which the GMaps copy would need too. The fixture's `differences` list each
case with both answers. The GMaps scraper's copy uses the same class and flags, so it
gives the JavaScript answers.

**Tests.** `scripts/fixtures/term-rule-cases.json` is one client-free table (208 cases
and the documented differences, character tables and case folding, each with both
answers). `scripts/test-term-rule.mjs` (local database, under the lock, nothing
committed) runs it through both helpers, every term of it against every text of it
(14,271 pairs, SQL = JavaScript), the two character tables code point by code point,
each as its matcher runs it (`~*`; `"iu"`), and the migration itself in a rolled-back
transaction: its guard, two runs, its end-state check over every local client, then
made-up clients and leads through the gate and the Leads filter, and (C4) through the
Leads page's own TypeScript: its reducer, `normalizeFilterState` and `buildRpcFilters`
send `'rule'` for a picked client and keep exactly the made-up leads the gate keeps.
`test-client-targeting` checks the page's modes without the database (both sides,
hand-typed sides left alone, the trip through `normalizeFilterState`, deselecting).
`test-fit` compares the gate with 093's body
with 163's term helper swapped in, and `test-aiark`'s oracle and its name and industry
checks follow the rule; both need 163 in the local database (`test-linkedin`'s check
is pure). The local database lagged 141 on 2026-12-17, so apply 141 and 163 under the
lock and put the two functions back afterwards (`pg_get_functiondef` before). Around
the rule: `test-places-feed` (section U) checks the feed's `terms_rule`, its flip
setting and that its contract names the word class and flags, `test-targeting-answers`
the sync's prompt, worked example and keyword cap, `test-client-location` (K) the
sync's write over a reply above the cap,
`test-competitors` a long own term after a pull, and `test-companies`' A2 snapshots
were taken again for the AI Ark plan note's new words (with the old note put back each
answer hashes to its old snapshot).

**The migration** rebuilds both functions from their LIVE bodies (127's and 141's,
md5-equal to production's on 2026-12-17) and refuses to run over any other body. Its
end-state check: a table of cases through the helper; every client's gate equal to the
old one with only the term condition rebuilt, every new alternation compiling; the
Leads filter unchanged in `'contains'` and `'exact'`, following the gate for
`applyClientTargeting` and giving the gate's alternation in `'rule'`; grants, owner,
volatility and `SECURITY DEFINER` unchanged; the helper closed to `anon` and
`authenticated`. A production-only copy of the Leads filter
(`fn_lead_filter_conditions_test`, not in this repo) follows the gate but has no
`'rule'` mode.

### The sheet sync writes lists for the rule

The sync's AI writes each client's `exclude_terms` from the sheet, and rewrites them
whenever the sheet's text changes, so a hand fix lasts only until then unless the
prompt asks for lists that work under the rule. `CLIENT_EXCLUSION_PROMPT` in
`scripts/sync-client-targeting-from-sheet.mjs` is the client's own prompt with one
rule of ours, 10 (2026-12-17; the output rule moved to 11): a keyword of 5
characters or fewer only matches a whole word and a longer one anywhere, so for each
excluded business type list its compound spellings as keywords of their own (brewpub
and gastropub for pubs, medspa for spas, steakhouse for restaurants, nightclub for
clubs), Google's own category spelling where it differs (day care center,
homeowners' association, steak house, night club, drug store), and never a bare
generic word (barber, club, shop, store, home, house, park: "barber" is 6 characters,
so it still catches barber schools). The compounds are asked for per excluded type,
so the AI has no cause to copy them onto a list that excludes no such type. The worked example
follows it: no bare "barber", and "bakeshop" and "homeowners' association" beside the
spaced spellings (22 terms, 21 before). `node scripts/test-targeting-answers.mjs`
(pure) holds the prompt to `WHOLE_WORD_MAX` and checks the example under the rule. The
sync runs in `client-sync` and `targeting-worker`. Lists written before keep what they
hold: the compound and Google-spelling additions to them are separate list edits, and
a later re-sync of that client rewrites its list from the AI's reply, which may leave
out a compound rule 10 does not name (barcade, grille, taphouse, ...).

**The keyword cap (2026-12-17).** A reply's keywords are cleaned (`cleanKeywords` in
`scripts/lib/targeting-answers.mjs`: trimmed, lower case, at most 60 characters, once
each) and may number `EXCLUDE_KEYWORDS_MAX` (300). The sync used to keep the first 200
and drop the rest with a console warning, so the extra spellings rule 10 asks for could
push a whole excluded type off the end of a long list (12 clients' lists held exactly
200). A longer reply now fails the pass instead. A stored client whose keyword or
category pass fails keeps its exclusions exactly as stored (`exclude_terms`, and the
legacy `exclude_industries` and `exclude_keywords`), as a non-answer does; they used to
become the stored half plus whatever the other pass gave, which dropped every Rules-dialog
edit (stored only in `exclude_terms`). The run's line says "exclusions kept as stored
(why)" and "[PARTIAL: will retry next run]". The cap remains because the gate matches a
list as one alternation on six columns: locally, a 330-term list cost about 1.4 times a
224-term one (made-up texts, 2026-12-17).

### Deploy order

1. **gmaps-ui ships G5 first** (the Gmaps session): one matcher for both rules, picked
   by the feed's `terms_rule` (a missing field reads as `"contains"`), unit-tested on
   `scripts/fixtures/term-rule-cases.json` (its `differences` too) with the word class
   `[\p{L}\p{Nd}]` and the flags `"iu"`. It keeps matching by `"contains"` until the feed
   flips.
2. **The push**, before the lists change and before the migration. Nothing in it waits
   for 163: the Leads page's client prefill asks for `'rule'`, which the Leads filter
   reads as `'contains'` until 163 is in (the gate's rule until then); the places feed
   sends `terms_rule: "contains"`, and no client's `terms_version` moves with it; the
   pipeline's `clientTermTest` runs only in the enrich-worker (no other service runs
   `client_exclusions`), uploaded by hand in step 6. Redeploy `client-sync` and
   `targeting-worker` on the same commit (the push may not), so the sheet sync writes
   lists for the rule (prompt rule 10) before step 3: an older sync rewrites a re-synced
   client's whole list from its reply, and would drop the compounds step 3 adds. Check:
   picking a client on the Leads page sets the Category chip's sides its terms fill to
   "Client rule".
3. **The compound terms, their own go:** brewpub, gastropub, medspa, dayspa, the -house
   and -shop compounds, grille, drugstore, barcade, delicatessen, and orthopedic,
   orthopedist, orthotic, veterinarian, farming, ranching, camping, co-operative and
   pre-kindergarten, added to the lists that hold the short term, unless a list holds
   the compound already or a longer term inside it ("barber" already catches
   "barbershop"). Every compound holds its short term and has 6 or more characters, so
   they change nothing at the gate, on the Leads page or in gmaps-ui today ("pub"
   already catches "brewpub"), and keep those true exclusions once short terms are whole
   words. The pipeline matches a description as whole words for every term, so there a
   compound can exclude a new or re-run row; no stored company description held one, nor
   a People row's sub-category in a 10% sample (2026-12-16). Not "farmers": it also names
   an insurance brand whose agents the rule frees. The SQL is a one-off, kept outside the
   repo with the deploy notes because its dry run names clients: one transaction with an
   end check, a saved table for its undo and an audit line; it refuses a second run while
   its saved table exists. Google's own spellings (day care center, homeowners'
   association, ...) are new exclusions today, so each needs the client's yes,
   separately.
4. **Right before the migration**, run the additions' read-only dry run again: it must
   find no list that still needs a compound. A list it finds was written by the sheet
   sync after step 3, for a re-synced or a new client (rule 10 names only some of the
   compounds; barcade, grille and taphouse are not among them): add its compounds in the
   Rules dialog (the dry run names each list's terms), then run the dry run again.
5. **The migration:** time the gate read-only on the largest clients first (the
   lookarounds roughly doubled the term-matching part of one client's count in the
   2026-12-16 measurement), then apply 163 in the SQL editor.
   The push gate, and everything that reads it, follows on its next cycle, and the
   Leads filter's `'rule'` takes effect for the page. Check, for two or three clients
   whose lists hold a short term: the Leads count with the client picked is above the
   same count with the Category chip's Exclude side switched to Contains (by about the
   share of leads the rule frees, a median 2.2% in the 2026-12-16 measurement).
6. **The enrich-worker upload** from a clean clone of the pushed commit
   (`clientTermTest` in the pipeline), after the gate, so the pipeline never pays for
   companies the gate still refuses.
7. **The flip, a later go:**
   `INSERT INTO enrich_settings (key, value) VALUES ('places_feed', '{"terms_rule": "short-whole-word-5"}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`
   Every client's `terms_version` moves once (a client with no terms too), and gmaps-ui
   re-checks on its next read. Spot-check a few clients in the feed. The undo is
   `DELETE FROM enrich_settings WHERE key = 'places_feed';`: `"contains"` and every
   earlier `terms_version` come back.
8. **Optional, its own go, after step 6:** re-run the stored companies the rule clears.
   Nothing recomputes a finished row, so a company held as "Excluded by the client's
   rules" for a short term in its name or industry stays so until it is re-run. A
   read-only selection, kept with the deploy notes, picks the rows that no term of the
   client's list holds any more by the rule (nor as a whole word in the description),
   leaves out government and public-department places (they have no buyer), and gives
   one `POST /api/enrich/run` body per table (`scope` rows, at most 5,000 ids). It
   matched the pipeline's own `companyTermHit` on every stored row (2026-12-16: 2,968
   rows, about 2,935 once step 3 has run, with 436 government or public places left
   out). The free checks run again, and rows that pass spend the pipeline's usual
   OpenAI and finder calls.

After the migration a sheet re-sync can still rewrite a list without a compound step 3
added (see "The sheet sync writes lists for the rule"); the additions' dry run finds
such lists at any time.

## Places feed for the GMaps scraper (12-14; terms 12-15; terms_rule 12-17)

`GET /api/targeting/places` gives the GMaps scraper app (gmaps-ui) every client's
places, agreed with the gmaps-ui session on 2026-12-14. Why: one parse of the
onboarding sheet for both apps. The sheet sync (or a hand edit) writes
`client_targeting`, and gmaps-ui matches those places to its own search towns
instead of parsing the sheet again. Since 2026-12-15 (approved by the user) each
client's exclusion and inclusion terms come too. Why: gmaps-ui copies the
database's exclusion rule exactly (see the exclusions write-up for gmaps-ui,
2026-12-15), so it checks every scraped place against the very list the database
checks, read from here, instead of an exclusion parse of its own. No migration.
Since 2026-12-17 each client also carries `terms_rule`, the name of that rule, so
gmaps-ui can ship the client term rule (G5) before the feed asks for it (see the
`terms_rule` bullet). The route is `src/app/api/targeting/places/route.ts`; the work
is in `src/lib/targeting/places-feed.ts`.

- **Auth:** `Authorization: Bearer <PLACES_FEED_KEY>`. The route is outside the
  session middleware (`api/targeting/places` in the matcher's exclusions), so the
  key is the only auth, checked by `intakeKeyStatus` (sha256 + timingSafeEqual, the
  value trimmed). No key set, or one under 32 characters: 503 `{error: "The places
  feed is not set up (PLACES_FEED_KEY)."}`. A wrong or missing key: 401. A failed
  read: 500 with no detail (the log has it). Every answer is `Cache-Control:
  no-store`.
- **Read only:** one READ ONLY transaction with `SET LOCAL statement_timeout =
  '15s'`, holding four SELECTs: the flip setting (`enrich_settings` row
  `places_feed`), client_targeting (its places, terms and, since G4, its
  `target_categories`, read through `to_jsonb` so a database without 168 reads every
  client as not_parsed), lead_categories (each name and whether it is a family:
  `on_category_tab`, 168), then one geo lookup for every city at once. Nothing writes.
- **Payload:** `{generated_at, clients: [{tag, updated_at, sheet_synced_at, locked,
  version, countries, places, exclude_places, terms_version, terms_rule,
  exclude_terms, include_terms, categories_version, categories_status, categories,
  categories_text}]}` (the last four since G4: "Onboarding categories in the places
  feed" below; nothing before them changed). It lists every client_targeting row in tag order (byte
  order), including a client with `places: []` or no terms. `locked` is
  `locations_locked` (places edited by hand, which the sheet sync leaves alone).
  `countries` are trimmed, upper case, once each, sorted. A place is `{country,
  state, city, ref_id, lat, lng}` with its codes trimmed and upper case. `city:
  null` is a whole state, and `state: null` a whole country. Places are sorted by
  country, state and city. An entry with no country is left out (the send gate
  ignores it too).
- **ref_id** is our own geo id (`geo_locations.geoname_id`, from GeoNames), NOT a
  Google Ads geo id. The city is matched in its state by the send gate's own
  lookup (`fn_city_ids`, migration 162) on the resolver's name key: `cityKey` in
  scripts/lib/aiark/geo.mjs, accents folded and only a-z kept, so "St. Paul" and
  "Saint Paul" stay different names, the state's aliases first ("New York" in NY
  is New York City). When several reference cities there share the
  key, the most populous wins, then the lowest id. ref_id is null when nothing
  matches or the place is no city. An entry that covers other places (New York
  City's five boroughs, migration 169) also sends each of them as a place of its
  own with its own ref_id, less those the client excludes or already lists; an
  excluded New York City sends every borough as excluded (`feedWithParts`; see
  "New York, the Bronx and accents"). **lat and lng are always null for now:**
  geo_locations has no coordinates (064 and scripts/load-geo-reference.mjs load
  none). They are in the shape so coordinates can come later with no change of
  contract.
- **version:** the first 16 hex of the sha256 of `JSON.stringify({countries,
  places, exclude_places})`, exactly as sent. It changes with a place, an
  exclusion, a country or a place's ref_id. It stays the same through a write that
  leaves those alone (terms, notes, a sync time, the lock, another stored order),
  so a reader can tell a changed list from a re-sync of the same one. The terms
  are not in it: they have their own terms_version.
- **Terms (12-15):** `exclude_terms` and `include_terms` are client_targeting's
  lists (`text[]`, migration 078), sent as stored but read the way the pipeline
  reads them (`client_exclusions` and `client_inclusions` in
  `scripts/lib/enrich/client-checks.mjs`): each term trimmed and lower case, a
  blank or null one dropped; then once each and sorted in code-unit order
  (`feedTerms`). The writers (the sheet sync, and `cleanTerms` for the Rules
  dialog) store lists that way already, so a well-formed list goes out exactly as
  stored. 078's backfill sorted by the database's collation, so a list no writer
  has touched since goes out re-sorted, with the same terms (1 of 456 lists on
  the local copy). A client with none gets `[]`. `exclude_terms` is THE exclusion
  list: the send gate (`fn_client_eligibility_conditions`, the client term rule
  since 163, contains from 093) and `client_exclusions` read it. The rule gmaps-ui
  copies is `client_exclusions`' on a Maps row (`companyTermHit`): each term matched
  against the company name (its first non-empty `|` part, spaces collapsed) and the
  industry, there the place's Google category (a Maps row has no description, the
  one text matched by whole words), by the rule `terms_rule` names. `include_terms`
  is `client_inclusions`' list: a client with any lets through only a company
  that holds one, matched the same way; with none, every company passes.
- **terms_rule (12-17):** how gmaps-ui must match both lists, the same for every
  client. `"contains"`: every term as a plain lower-case substring, the database's
  rule from 093 until 163. `"short-whole-word-5"`: the client term rule (see "The
  client term rule"): a term of 5 characters or fewer (the pipeline's
  `WHOLE_WORD_MAX`) as a whole word, plural "s" or "es", a longer one anywhere; built
  as the pipeline builds it (`[\p{L}\p{Nd}]` with the flags `"iu"`, a longer term by
  `toLowerCase().includes`), it gives the fixture's JavaScript answers where the
  database's `~*` differs (a few case-folding characters, U+0345). The
  feed sends `"contains"` until the flip setting, the `enrich_settings` row
  `places_feed` with `{"terms_rule": "short-whole-word-5"}` (no row as shipped; no
  migration), names the new rule; the flip is step 7 of that section's deploy order,
  and deleting the row undoes it. A value the feed doesn't know (a typo, another
  shape, the rule in capitals) sends `"contains"` and is logged (`[places feed]
  enrich_settings.places_feed names no terms rule the feed knows`), so a bad setting
  never stops the feed.
- **terms_version:** the first 16 hex of the sha256 of
  `JSON.stringify({exclude_terms, include_terms})`, exactly as sent, while
  `terms_rule` is `"contains"`, and of `JSON.stringify({exclude_terms, include_terms,
  terms_rule})` for any other rule. So adding the field moved no client's
  terms_version, and the flip moves every client's once (a client with no terms
  too), so gmaps-ui re-checks each. It changes with a term added or removed in either
  list, or moved to the other one, or with the rule, and with nothing else. A places
  edit leaves it alone, and a terms edit leaves `version` alone, so gmaps-ui can
  re-check its exclusions only when the terms or the rule changed. Empty lists give
  one terms_version, the same for every client with no terms.
- **Env:** `PLACES_FEED_KEY`, set by the owner on lead-database's web service (no
  worker reads it) and the same value on gmaps-ui. Without it the feed answers 503.
- **Size:** production on 2026-12-14 had 240 client rows, 227 with places, and
  12,836 places (12,654 US, 182 CA), at most 363 for one client, none state-only.
  On the local database (228 rows, 11,596 places) every place got a ref_id, and
  the whole read took about 60 ms; since 162 each city goes through
  `fn_city_ids` (about 40 µs a call), about 0.3 s more for the local table's 6,692
  distinct cities. The local copy's terms on 2026-12-15: 224 of
  228 rows with exclusion terms, 20,839 in all and at most 224 for one client,
  none with inclusion terms; they add about 0.35 MB to the answer.
- **Test:** `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
  node scripts/test-places-feed.mjs`, under the shared local-database lock (local
  database only, geo reference and 162 loaded; made-up `PFTEST_` clients and terms,
  removed at the end; the `places_feed` setting taken away for the run and put
  back exactly; no network; 137 checks with 168 applied, 115 without it, a few
  seconds). It covers the key
  (503, 401, 200), the shape, ref_id (US, Canada, accents, St./Saint, shared
  names, unknown, state, country, New York and the Bronx, and every city's ref_id
  one of the send gate's ids for its entry), the locked flag, the version, exclude_places,
  a client with no places, the terms (read as the pipeline reads them, a
  well-formed list as stored, every client's against its stored lists, a source
  check of the pipeline's read, terms_version and what moves it, empty lists),
  terms_rule and its flip setting (`"contains"` with no setting and no
  terms_version moved by the field, the flip moving every one and nothing else,
  unknown values, the undo, the rule's number against `WHOLE_WORD_MAX`), read only
  (exactly four SELECTs, the terms and the categories in the client_targeting one,
  lead_categories next), a failed read (the setting's and lead_categories' too), the
  middleware exclusion, and since G4 its part G: the categories in each status, a
  stored name in another case sent in the family's spelling, an unmarked or unknown
  name left out and counted, a family respelled or unmarked, categories_version
  against what is sent, and the 12 older keys byte-identical while categories move.

## Onboarding categories in the places feed (G4, Gmaps' C12; migration 168, 2026-12-18)

gmaps-ui plans each client's Maps searches from categories. Since G4 the places feed
carries the categories each client asked for on the onboarding sheet ("Target
industries", column L), as the taxonomy's families, so gmaps-ui no longer has to
guess. The contract was agreed with the Gmaps session on 2026-12-18.

- **The feed's four keys**, appended after `include_terms` (nothing before them
  changed, and neither `version` nor `terms_version` reads them):
  - `categories_version`: the first 16 hex of the sha256 of JSON `{categories,
    categories_status}` as sent, keys in that order. Empty states: not_parsed
    `722d712ef5dd681b`, no_answer `f9b88b95832648cd`, ok with [] `1095bca31c3cc766`.
  - `categories_status`: `ok` (the last successful include pass's list; a later failed
    pass keeps it, and so does a target cell that later gives no answer: "no answer,
    no change"), `no_answer` (the target cell has never held a real answer since the
    include pass first ran for the client), `not_parsed` (no pass has succeeded yet,
    the sync's `pending`, no onboarding-sheet row, a value the sync never writes, or
    no lead_categories row marked as a family yet: then every client).
  - `categories`: the stored names, each matched case-insensitively to a family (a
    lead_categories row marked `on_category_tab`) and sent in its current spelling;
    a name that is no family now is left out (a counts-only log line counts those no
    lead_categories row holds at all, never a client-specific row's);
    each once, code-unit order. [] unless `ok`.
  - `categories_text`: the target answer the list was made from, when `ok`; null
    otherwise. It can lag the sheet after a failed pass: it always shows the text the
    list came from. In no version.
  - `categories_unmatched` is not sent (it would change the AI prompt the exclusions
    share). gmaps-ui reads it as [].
- **Storage** (migration 168): `client_targeting.target_categories jsonb`, NULL until
  a pass: `{status: ok | no_answer | pending, categories, text, exclusion, at, model}`
  (`pending`: tried and failed with nothing stored before; retried every run; sent as
  not_parsed). `text` and `exclusion` are the cells it was made from (said(L), said(M)),
  the change key, kept apart from `sheet_raw` (which advances only when every pass
  succeeds). A CHECK allows exactly those three statuses with a categories array.
  `lead_categories.on_category_tab` (boolean, false by default) and
  `category_tab_read_at` mark the families, with a unique index on `lower(name)` among
  marked rows.
- **The targeting sync** (`scripts/sync-client-targeting-from-sheet.mjs`, helpers in
  `scripts/lib/target-categories.mjs`):
  - Pass B now also runs for every client with a real target answer, whatever its
    exclusion answer; a client that is only here for its categories uses the reply's
    exclude side only to subtract (`categoriesFromReply`), never to write exclusions.
  - A client's list is recomputed only when its target or exclusion text differs from
    the stored copy (`categoriesPlan`): a locations-only edit never re-parses it.
  - A target-only edit (sheet_raw's exclusion and locations unchanged) runs only the
    categories pass: no places or exclusion call, so places and terms never churn;
    `sheet_raw.target` advances only when its categories were written. `--force`,
    `--client` and a Sync-rules job keep the full re-parse.
  - Categories are written by their own compare-and-set UPDATE after the upsert,
    never touching `updated_at`, `sheet_synced_at`, `source`, places, exclusions or
    any `include_*`: `updated_at` is the AI Ark rules version, the top-up's and the
    database backfill's trigger and the Location tab's version.
  - A failed categories pass never holds `sheet_raw` back (that would re-run places
    and exclusions next time).
  - A list keeps every lead_categories name the reply maps to; the feed sends only the
    families marked at each read, so a name whose tab comes back goes out again with no
    new parse. Pass B's prompt and the exclusions use every name, as before.
  - Each client is written in the sheet's order whichever path it takes (one pass), as a
    Sync-rules job writes them, so the cron and a job never lock rows in opposite orders.
  - An unchanged client with nothing stored is left to the backfill
    (`--categories-only`), so the cron never backfills on its own.
  - Flags: `--categories-only` (the include-only backfill: Pass B for every client
    whose list is stale, nothing else written; works with `--dry-run` and `--client`),
    `--recompute-categories` (every real target answer parsed again, e.g. after a
    taxonomy change).
  - The Sync-rules revert restores `target_categories` only from a snapshot row that
    has it, as SQL NULL for a null.
- **The taxonomy sync** (`scripts/sync-taxonomy-from-sheet.mjs`; its header has the
  rules): only tabs whose raw title starts exactly "Category:" are families (near
  misses warned), "(n)" overflow tabs fold into their family, the base tab's spelling
  wins and a case-only rename keeps the row's id; one transaction under an advisory
  lock marks the families and unmarks the rest; nothing is deleted or pruned unless
  `--replace` (and `--prune`) is run by hand; guards: no family, or more than 5 marked
  families unmarked in one run (`--max-removals` / `TAXONOMY_MAX_REMOVALS`). Before 168
  it writes the families without the marker.
- **Its schedule:** `scripts/client-sync-cron.mjs` (`npm run client-sync-cron`) runs
  the taxonomy sync first (killed after 5 minutes; its failure never stops the rest),
  then `sync-clients`, `sync-targeting`, `coverage-refresh` and `filter-cache-refresh`
  chained as `&&` chains them, one summary line, exit 1 if any step failed. client-sync's
  start command is switched to it as a deploy step (below), after comparing the live
  command; until then client-sync runs its live start command. Read it before switching: the
  services table above lists three steps, but `scripts/refresh-filter-cache.mjs` and the
  Performance batch 1 notes put `filter-cache-refresh` last. If the live command differs
  from the runner's steps, make `STEPS` (and its header) match it first, then set the table's
  row to `npm run client-sync-cron`.
- **Migration 168** (`supabase/migrations/168_target_categories.sql`). One transaction
  (lock_timeout 5 s), safe to run twice (a second run takes no table lock), additive only
  (no row written or rewritten), an end check that rolls everything back unless it holds,
  the back-out in its comment (only once no running code reads the columns).
- **Deploy order** (each with a go):
  1. Read-only pre-checks: lead_categories' names and any pair that differs only by
     case; client_targeting's count; a fingerprint of every client's places, terms,
     `updated_at` and `sheet_synced_at`.
  2. Migration 168 in the SQL editor.
  3. The push (web, client-sync and targeting-worker on the same commit). The feed sends
     not_parsed for every client; the 12 older keys are unchanged.
  4. `TAXONOMY_SHEET_ID` on client-sync (the status session copies gmaps-UI's
     `GOOGLE_SHEET_KEYWORDS`, with the owner's OK); the taxonomy sync's `--dry-run`,
     then one real run (marks the families).
  5. client-sync's start command to `npm run client-sync-cron`, after comparing the live
     command.
  6. The include-only backfill: `node scripts/sync-client-targeting-from-sheet.mjs
     --categories-only --dry-run`, then for real (about 16 Pass B calls, cents); the
     fingerprint must be identical after; read the status counts. It lands before
     gmaps-ui switches its CATEGORIES_SOURCE on.
  7. Tell the Gmaps session.
- **Tests** (local database only, under the shared lock; the AI and Google stubbed):
  `scripts/test-target-categories.mjs` (82 checks, needs 168: the migration twice and
  its back-out, every path of the sync: a real target with no exclusion answer,
  non-answers, a failed pass, locations-only, target-only, exclusion-only, the backfill,
  the dry run, nothing else reached), `scripts/test-taxonomy-sync.mjs` (125 checks:
  the filter, overflow, casing, renames by id, the guards, the marker with and without
  168, the runner; all inside one rolled-back transaction), `scripts/test-places-feed.mjs`
  part G, `scripts/test-targeting-answers.mjs` (the pure helpers),
  `scripts/test-client-location.mjs` (the sync's earlier paths, unchanged).

## New York, the Bronx and accents (migration 162, 2026-12-16; the boroughs and the lead rule, 169, 2026-12-19)

GeoNames names New York City "New York City" (5128581) and the Bronx "The
Bronx" (5110266); its own "New York" and "Bronx" are small places in other
states. So a NY lead written "New York" or "Bronx" stayed `partial` with no
`location_id`, the sheet sync dropped "New York" as unknown, and an entry
spelled so matched nothing. And the send gate (066) dropped non-letters with no
accent folding ("Ile des Chênes" became "iledeschnes"), so an accented entry
matched nobody. Since 162 every path reads a city in its state the same way,
and since 169 (a placeholder number) with the owner's two answers of
2026-12-19 (on Slack):

1. "Boroughs: YES, include Brooklyn, Queens, the Bronx and Staten Island for
   clients listing New York City, unless the client's onboarding form
   explicitly excludes one (then exclude only that borough)."
2. "'New York' with no ZIP: YES, count those leads for Manhattan."

The rules:

- **Accents folded:** `fn_city_key` (162) is `cityKey` (geo.mjs) and the
  location job's `ck`: NFD, lower case, a-z only.
- **Aliases, in their own state only:** `geo_city_aliases`, seeded `US|NY|newyork`
  -> 5128581 and `US|NY|bronx` -> 5110266. The same rows are `CITY_ALIASES` in
  `scripts/lib/city-aliases.mjs`; test-client-location pins the two equal. An
  alias comes before the reference's own key, and 162 checks that no city in its
  state has the alias's key and that it names what the job gives its target's
  key. Texas' New York and Idaho's Bronx keep their names. Not
  `location_aliases`: its keys are nationwide, and only country rows are read.
  An entry "New York" in NY is still the whole city (the alias): the lead rule
  below is for leads only.
- **Parts: an entry covers New York City's five boroughs (answer 1, 169):**
  `geo_city_parts` holds New York City (5128581) -> Manhattan (5125771),
  Brooklyn (5110302), Queens (5133273), The Bronx (5110266), Staten Island
  (5139568); `CITY_PARTS` in city-aliases.mjs is the same rows
  (test-client-location H pins them equal). Manhattan is one of them though the
  answer names four: answer 2 puts the "New York" leads with no ZIP on it, and an
  NYC client must keep them. One level deep, in NY only (Brooklyn in IL, IN, MI
  or OH and Manhattan in IL or KS are other places, untouched); neighbourhood
  places inside the boroughs (Long Island City, Jamaica, Astoria: 137 places,
  7,903 leads on 2026-12-18) are no parts, and adding them later is rows in the
  table and the list. 169 checks each part is in its place's state, the most
  populous of its key there (what the location job gives a lead written with
  its name), one level deep, and that each place is what `fn_city_ids` gives its
  own name. Include and exclude entries read the parts alike: an excluded
  borough is an exclude entry, a hard AND as every exclusion, so only its leads
  drop; an excluded New York City leaves out its boroughs too; a borough
  included while New York City is excluded stays excluded (exclusions win).
- **Two lookups:** `fn_city_ids(country, state, city)` (162) is "the place a
  name names", unchanged: lead placement (the location job's SQL twins, a
  lead's edit, the inference, the resolver, the Unresolved queue and its
  suggestion), the Rules dialog and Clay tab check (`targeting-validate.ts`),
  the sheet sync, LinkedIn's `checkPlaces`, the places feed's ref_id.
  `fn_entry_city_ids` (169) is what an entry matches: `fn_city_ids` plus the
  parts of each id (once each, id order; NULL when `fn_city_ids` is). The gate
  (`fn_location_entry_condition`, rebuilt from 162's live definition, md5
  `369112f47e5c59f8b90a4daafaf4b24c` checked first; 169's is
  `a66143ebd2b30cbeb812be76634e52fe`), coverage (`computeCoverage`), sharing
  (share/decide.mjs) and the database backfill (`cityIdsOf`) read it. Every
  reader of the gate follows with no change of its own: the eligibility
  conditions (163: availability, auto-push, the push gather, the refill,
  `fn_share_fits`) and the Leads page's pairs (`fn_lead_filter_conditions`).
  Sharing and the database backfill read each entry's own ids and its covered
  ids in one statement (`ENTRY_IDS_SQL`), and `matchPlace` labels a lead with
  the entry naming its own place first, then one whose parts hold it, so a
  Brooklyn lead stays under a client's Brooklyn entry when it lists New York
  City too (labels and quotas as before); the backfill's windows read the
  covered ids, and a borough's lead read twice by overlapping places is dropped
  by the already_shared check.
- **The lead rule (answer 2), leads only:** a lead keyed "newyork" in NY is on
  Manhattan (5125771) when its ZIP is blank (NULL or spaces only:
  `left(btrim(postal_code), 5)` empty) or one of `MANHATTAN_ZIPS` (146 codes:
  every NY code whose county is New York in GeoNames' postal codes, all
  100xx-102xx), and on New York City only with another ZIP (a Brooklyn ZIP too:
  a ZIP never names a borough). "New York City" written out stays New York City
  whatever its ZIP. `zipPlace` (city-aliases.mjs) is the one rule: the location
  job (cron and promotion), a lead's edit, the inference (`leadRuleId` in
  lead-places.mjs, `cityIdOf`, `validateCity`), the resolver and the Unresolved
  queue (`leadPlaceSql`, MANHATTAN_ZIPS as a parameter), and the writes that
  change a placed lead's ZIP (`zipChangeSql`, below). No SQL function holds
  it; only the backfill below embeds it. What the pipeline judges has no ZIP
  (promotion writes a person's city and state only): `leadKeyIn` (geo.mjs)
  reads "New York" in NY as "manhattan" for `judgePlace` (client_area,
  client_office: AI Ark, Clay and Maps offices, LinkedIn people) and AI Ark's
  office keys (`resolveOffice`), even when AI Ark gives an office's ZIP.
- **City text kept:** through the lead rule or an alias a lead keeps its city
  as written (ReplyRouter's service-area check reads that text); only a name
  that matched gets the reference's spelling. So a lead on New York City may say
  "New York" (another ZIP) or "New York City", one on Manhattan "New York" or
  "Manhattan", one on The Bronx "Bronx" or "The Bronx" (`keptSpellings`).
- **Matching without a read:** an entry's own key is `cityKeyIn` (the alias:
  "New York" is "newyorkcity"); the keys it covers are `entryKeysIn` (its own,
  then its parts'); a lead's, a person's or an office's key is `leadKeyIn`.
  `judgePlace` takes a person when `leadKeyIn` is one of an entry's
  `entryKeysIn`, exclusions first: an NYC client takes the boroughs' people, a
  Manhattan client takes "New York" people, a person in an excluded borough is
  outside. AI Ark's entry keys: `placeKeyOf` stays the entry's identity
  (`subsetTargeting`, `samePlaces`, de-duplication); `placeKeysOf` (own plus
  parts) builds `companyMatch`'s include and exclude keys (the registry copy,
  the LinkedIn take-over, the exclusion lists) and the LinkedIn narrowing
  (`holdsPlace`, `outsideRules`, `narrowPlaces`: an NYC rule covers an own
  Brooklyn place, an excluded NYC leaves its boroughs out, an own NYC place
  under rules listing only some boroughs is replaced by them as a state place
  is).
- **The Leads page's City chip:** next to a client's pairs it holds bare names,
  an exact (case-blind) match on that text, which every path built from the
  page's filters applies (the list, count, exports, send preview, push stats and
  forecast, push batches: their stored filters too). `entryCities`
  (src/lib/hooks/use-filters.ts) holds every text a lead on the entry's places
  can hold (`entryNames`): a Manhattan entry "Manhattan" and "New York"; an NYC
  entry New York City, New York, Manhattan, Brooklyn, Queens, The Bronx, Bronx
  and Staten Island, less the boroughs the client excludes (by place: "New
  York" stays while New York City itself holds "New York" leads). The pairs
  need no code change: they go through the gate. A push batch or saved view made
  before this keeps its old chip (none named an NYC place on 2026-12-18). A
  rarer spelling ("New-York": 15 NY leads on 2026-12-16) is not listed.
- **A lead's edit** (`PATCH /api/leads/edit`) reads the country text as a code
  (`countryCodeOf`: a code, name or display name of `supported_countries`, else a
  country alias): the location job writes the display name, "USA", which the
  state lookup (codes) used to find nothing for, so a city, state or country
  edit sent a placed lead to the Unresolved queue. A ZIP edit alone re-reads
  only a "New York", NY lead, within its state, by the lead rule: clearing its
  ZIP puts it on Manhattan, a ZIP outside Manhattan on New York City; its codes,
  its texts and its `location_source` stay (a company-inferred lead stays one).
- **A write that changes a placed lead's ZIP** moves a "New York", NY lead on
  Manhattan or New York City in the same statement (`zipChangeSql` in
  city-aliases.mjs, the location_id the lead rule gives the ZIP after the
  write; only the place moves, as on a ZIP edit): an upload's merge or
  replace (`importRows`: the Uploads page, found emails, the folder import),
  the leads API's upsert (`POST /api/v1/leads`) and the Bison import
  (`import-bison-drive.mjs`). Why: the location job reads only leads with no
  state code, so a ZIP outside Manhattan merged into a "New York" lead with
  none left it on Manhattan, where a Manhattan-only client takes it. A lead
  the job has not placed yet is left to it. Still not re-placed (a gap older
  than the lead rule): a placed lead whose city or state text such a write
  changes. The two PostgREST writers move no lead for a ZIP either: the
  Uploads page's Bison-format upload (`processBisonLegacy`, which overwrites
  city, state and ZIP; 2 batches ever by 2026-12-19) and the older
  `import-bison-csv.mjs`. On 2026-12-19 production held no lead the rule
  would move (none on Manhattan with a ZIP outside it, none on New York City
  with a Manhattan ZIP), no upload had mapped a ZIP column and the leads API
  had logged no call.
- **The company inference** (`infer-company-locations.mjs`) writes a lead
  'resolved' only with an id: a city it found with none (propagated from partial
  leads, or cached so) is looked up as a lead with no ZIP is placed (`cityIdOf`:
  the lead rule, then `fn_city_ids`), and stays 'partial' when the reference has
  no such city there. An AI answer "New York", NY is Manhattan with the AI's text
  kept (`validateCity`); "New York City" and "Bronx" as `fn_city_ids` reads them,
  in the reference's spelling. Propagation copies the company's dominant
  location_id as it is. Rows already in `company_locations` keep what they hold:
  the backfill's cache part moves the "New York" ones.
- **The Unresolved queue** (`POST /api/locations/unresolved`) and the AI
  resolver (`resolve-unresolved-locations.mjs`, both passes): a "New York"
  variation (key "newyork") resolved to New York City in NY places each lead by
  its own ZIP (the lead rule; `leadPlaceSql` in the queue and the resolver's
  first pass, `zipPlace` in its per-lead pass) and keeps each lead's text (the
  variation's when its own is blank); the queue's answer says `byZip: true`.
  Only a lead whose own city text, or `city_pre_clean`, keys "newyork": one
  whose variation is only its state text (`state_pre_clean`, no city) named no
  city, so it goes on New York City under the reference's name, as before the
  rule (a Manhattan-only client does not take it). The
  suggestion route only names a place: unchanged. "New York City Metropolitan
  Area" (15,429 leads), "NYC" and "New York" with no state are out of scope.
- **AI Ark's registry keys** (`aiark_companies.place_keys`, `hq_keys`) are
  written once, at registration: since the code of 169 a "New York, New York"
  office keys as 'US|NY|manhattan' (a "New York City, NY" one stays
  'US|NY|newyorkcity'). Companies stored before (373 keyed 'US|NY|newyorkcity'
  on 2026-12-18, no hq_keys among them) are re-keyed by the backfill's registry
  part (about 345 gain 'US|NY|manhattan', about 26 keep 'US|NY|newyorkcity');
  without it a Manhattan client's free copy misses them and later searches skip
  them as bought.
- **AI Ark and Clay get every name (the owner's calls, 2026-12-19: both names of
  New York City, and its boroughs):** a city goes out under every name it goes
  by and those of the places it covers (`citySpellings`, `cityNames` in geo.mjs;
  `entryNames` in city-aliases.mjs), its own first: New York City "New York
  City", "New York", "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx",
  "Staten Island"; Manhattan "Manhattan", "New York" (a "New York" person with no
  ZIP is Manhattan's: without it answer 2 would not reach new pulls, AI Ark's
  registry held about 345 "New York, New York" offices against 5 "Manhattan");
  The Bronx "The Bronx", "Bronx"; any other city as written. AI Ark gets them as
  "City, New York"; Clay `city in (...)` under state New York (`location_city`
  alike for people). An included place goes out without any name a place the
  client excludes goes out under (`placesFor`, `placeUnits(..., { leaveOut })`):
  excluding Manhattan drops "Manhattan" and "New York" from an NYC entry. An
  included place left with no name is not searched (AI Ark: a note naming it,
  `emptiedPlaces`; Clay: `notSent`, "inside a place left out"), and with none
  left at all the search is blocked (never a search with no place). Excluded
  places still go out under all their names. Why: their own data often spell
  New York City "New York" and its boroughs by name, which a search for "New
  York City" alone can miss. AI Ark documents no matching for a city with its
  state, and Clay's borough spellings are not verified (no Clay record held an
  NYC place on 2026-12-18): every row is still re-checked after the pull.
  - *Limits, as sent:* AI Ark's place groups are packed from every name (950
    bytes and 300 values each; a place's names may fall in two groups, each
    its own search). The places left out are cut whole, in the rules' order, at
    300 names (all of a place's names or none), and `excludeLocations.sent` and
    the "Only the first N of M excluded places are sent" note count places (the
    Companies pull panel's "Places left out" row gives the limit as 300 names,
    a place sent under several names counting once for each). The LinkedIn
    excluded-places blocker measures every name and says so. Clay's query
    length is measured on the text with every name, and a city's names stay in
    one query when the places are split.
  - *What people see:* places are counted and listed by entry (`report.locations`,
    `placeLists`, the Clay plan's places), and a note says it in plain words
    (`namesNote`): `"New York City, New York" also goes out as "New York, New
    York", the way AI Ark often writes it, and with the places it covers: ...`
    (Clay's names the bare city). A client with no such place sends byte for
    byte the same requests as before (test-companies A2's hashes).
  - *Unchanged:* `companyMatch` still keys the first 300 places left out (each
    with its parts), while a search cut at 300 names takes fewer places when
    some go out under several names, so the free copy may leave out a few
    places more than the search did.
  - *Spend:* a search may match more people or companies; a pull still buys at
    most its size under its brake (AI Ark: `brakeFor`, `companySpendCeiling`;
    Clay: the pull's size and the allowance), and a count costs one AI Ark credit
    a search, where more names can add a search by pushing a group past 950
    bytes. A LinkedIn people run's Look reads paid Preview pages up to
    `pages_per_search` a search (`peopleSpendCeiling` rises by it for each added
    search). A Clay count reads every match up to its check-in and ceiling.
- **The places feed** (`readPlacesFeed`, `feedWithParts`): an entry with parts
  also sends each part as a place of its own with its own ref_id, less a part
  the client excludes or already lists; an excluded NYC sends every borough as
  excluded. Each entry's own place and ref_id are unchanged, so only a client
  with an NYC entry missing a borough gets a new version (one client on
  2026-12-18, which gains Staten Island). Gmaps' town lists are gmaps-ui's own:
  tell the gmaps session before the deploy.
- **The Rules dialog and the Clay tab** show one line under an include place
  with parts (`partsNote` in targeting-validate.ts): "New York City covers
  Manhattan, Brooklyn, Queens, The Bronx and Staten Island; add one to Exclude
  locations to leave it out." Validation is unchanged ("New York" and "New York
  City" are both stored as New York City; "NYC" is refused as unknown).
  `exclude_locations` is only ever written by hand: the sheet sync never writes
  it, so an onboarding form that excludes a borough reaches the rules through a
  person (the Rules dialog, which also locks the places from the sync). The
  sync warns on the client's line, and on a dry run's listing, when its places
  or exclusions cell has exclusion wording next to a borough or NYC
  (`partExclusionWords` in targeting-answers.mjs: "except Staten Island", "no
  Bronx", "Queens (excluded)"); no sheet text had any on 2026-12-18.
- **Who it reaches (2026-12-18):** one active client lists New York City (with
  Manhattan, Brooklyn, Queens and The Bronx, not Staten Island; no exclusion
  wording in its sheet text): it gains Staten Island (3,223 contactable,
  never-sent leads that pass its rules). One active client lists Manhattan and
  three boroughs but not New York City: it gains the "New York" leads with no
  ZIP on Manhattan (95,968 eligible, never sent; its Manhattan available from
  3,174 to about 99,100), which its refill and top-up then see. No other active
  client lists New York City or Manhattan, and none excludes an NYC place. Old
  pipeline decisions are not re-run (18 office cells of that Manhattan client
  judged Outside would be Inside now); re-running them is optional and unlocks
  paid steps. If the owner reads the NYC client's missing Staten Island as an
  exclusion, add "Staten Island, NY" to its Exclude locations in the Rules
  dialog.
- **The stored rows (answer 2): `scripts/backfill-nyc-manhattan.mjs`,** three
  parts, each its own go, each a dry run (counts and shapes only, never a name;
  it prints the `--expect` to give), an apply in batches (FOR UPDATE SKIP LOCKED
  in key order; a batch writes exactly the rows it locked or rolls back; refused
  unless `--expect` is the number it would write now; the ids or keys of each
  batch written to a new undo file before it commits) and an undo (only what
  the file lists and is still as the apply left it). Each part's dry run and
  apply refuse unless 162 and 169 are applied; its undo needs 162 only (it puts
  rows back on New York City, which an NYC entry takes with or without 169),
  so it still runs if 169 was backed out first.
  - *leads:* on New York City in US NY, 'resolved', city keyed "newyork", ZIP
    blank -> Manhattan; only location_id changes (updated_at moves by its
    trigger): the text, codes, status and location_source stay. Read from
    production 2026-12-18: 111,898 (97,937 from their own text, 13,961
    company-inferred; 100,733 contactable); left on New York City 11,461 written
    "New York City" and 80 "New York" with another ZIP (10 Brooklyn, 6 Queens, 1
    Bronx, 63 other).
  - *cache:* `company_locations` on New York City in US NY, city keyed
    "newyork" -> Manhattan (3,593 rows, all propagation; the 1,423 "New York
    City" rows stay).
  - *registry:* `aiark_companies` keyed 'US|NY|newyorkcity' get the keys the code
    gives each stored record (`companyPlaceKeys`, `companyHqKeys`; hq_keys left
    NULL when NULL); only a company whose keys change by losing
    'US|NY|newyorkcity' and gaining 'US|NY|manhattan' is written, guarded by its
    old keys; any other difference is left alone and counted (373 keyed).
  - The cohort is larger than the "~96.9k" the question quoted (that was the
    12-16 count, before new leads and without the company-inferred ones): the
    dry run gives the number at run time. Undo the leads part before the
    2026-12-17 backfill's undo, which skips leads this one moved.
- **Deploy (each step its own go):** 0. Tell the gmaps session: the places
  feed is the web app's, so at the push it adds Staten Island to one client's
  places (its version moves once). 1. Migration 169 in the Supabase SQL
  editor: first its read-only md5 check (162's,
  `369112f47e5c59f8b90a4daafaf4b24c`), then the file (its end check rolls back
  on any mismatch); read-backs and the back-out are in its comment. Safe with
  the code running now, which calls only `fn_city_ids`: alone, 169 widens the
  gate's New York City entry (the NYC client gains Staten Island's leads). 2.
  The push: nyc-spellings and nyc-boroughs to main together (the web app
  deploys itself). Never before 169: the web app's coverage
  (`/api/clients/location-coverage`), a share job's preview and apply
  (`/api/sharing/apply`) and the backfill page (`/api/sharing/backfill`) call
  `fn_entry_city_ids`, and fail until it exists. 3. Deploy Latest Commit for
  every worker that runs changed code: location-worker, enrich-worker,
  client-sync, targeting-worker, topup-worker, backfill-worker (coverage,
  sharing and the database backfill call `fn_entry_city_ids` there too); check
  that the next location-worker run puts new "New York", NY leads with no ZIP
  on 5125771. 4. The leads part: `--dry-run`, then
  `--apply --expect=N --undo-file=F` off-peak (about 56 batches of 2,000). 5.
  The cache part, the same way (3,593 rows: 2 batches of 2,000). 6. The
  registry part, the same way. 7. Coverage: the next client-sync run
  (6-hourly) or a refresh. 8. Optional: re-run the old Outside office cells.
  Rolling back goes the other way round: tell gmaps, revert the code, then
  undo the registry, cache and leads parts from their files while 169 is still
  applied (an NYC client keeps the moved leads meanwhile; the undo itself does
  not need 169, so it still runs if 169 went first), then 169's back-out.
- **Tests:** test-client-location G (162) and H (169: applied twice, the table is
  `CITY_PARTS`, `fn_entry_city_ids`, the gate's text for an NYC entry included,
  excluded and with an excluded borough, eligibility conditions, server-only,
  the back-out rolled back; the Rules dialog's line) and N (the sheet sync's
  borough warning); test-targeting-answers (`partExclusionWords`); test-aiark A1c
  (names, subtraction, emptied places, limits) and C4 (the location job, the
  gate and `judgePlace` agree for every person: boroughs, an excluded Staten
  Island, an excluded Manhattan; a Manhattan client takes "New York" people);
  test-auto-push L4 (no ZIP and spaces only: Manhattan; 11201: New York City);
  test-lead-places (the edit, the inference with its AI pass from a stub, the
  queue's save and the resolver from a stub, a state_pre_clean-only "New York"
  staying on New York City; the backfill's leads and cache parts, B2 their
  undo with 169 backed out first; W: `zipChangeSql` against `zipPlace`, an
  upload's merge and replace, the leads API and the Bison import changing a
  ZIP);
  test-client-targeting (the chip and the pairs for NYC, Manhattan and excluded
  boroughs); test-places-feed R and P (the parts with their ref_ids);
  test-companies A1c, A6 (office keys, `placeKeysOf`, `companyMatch`) and R1
  (the backfill's registry part); test-linkedin A6 and A9 (names, narrowing);
  test-clay Q5a; test-sharing I and test-backfill N (`matchPlace`, own and
  covered ids, windows); test-topup C1b (coverage of an NYC entry). Until 169 is
  on main, run them with 169 applied and backed out around each suite, under
  one lock (`node scripts/fixtures/migration-169.mjs apply && ...; node
  scripts/fixtures/migration-169.mjs back-out`): the local database is shared
  with sessions running main's tests.

## Client locations apply as city+state PAIRS (2026-08-19)

Selecting a client on the Leads page puts its `include_locations` into the
**`locationTargets`** filter (the "Targeting" chip) as pairs. That chip is what
CONSTRAINS the query. The State chip (distinct states covered) and the City chip
(bare city names) are additionally populated for **visibility only** — operators
want to see the coverage at a glance.

That is safe only because `locationTargets` already restricts to exact pairs, so
the flat chips are a superset that removes nothing except rows whose city/state
TEXT contradicts their resolved `location_id` (23 rows for BBS — e.g. text
"Austin" on a lead resolving to Las Vegas, NV). **Bare city names must never be
the only location filter** — that is precisely the bug below. The regression
test asserts `city.include` is non-empty only when `locationTargets.include` is
too.

⚠ **Targeting is re-checked, not applied once (2026-09-21).** The page used to
`return` early if a tag was already in `appliedRef`, so rules edited in the
Rules dialog — or re-synced from the sheet — never reached a page that already
had the client selected. That is a correctness bug, not just staleness: the
export then runs without the cities added since, i.e. outside the client's
territory. **What it cost:** JPCA's 105 cities were saved at 16:14; a client
export at 16:40 carried the 107 category exclusions but no locations, so it had
nothing to narrow on, scanned all 9M leads and died on the statement timeout
after ~2 min with 0 rows. The same export **with** targeting: **2.1 s, 42,480
rows**. The patch is now stored with the targeting row's `updated_at`; a
re-select or the tab regaining focus compares versions and, when they differ,
removes the old patch before applying the new one (applying over it merges the
two, so dropped cities would keep filtering). Unchanged rules cost one small
request and return before the coverage/availability scans. The focus re-check
fires only for a tag THIS page applied, because a preset/shared link clears
`appliedRef` on purpose.

**Loading a saved search or shared link is the other half of it.** Such a
search carries whatever targeting existed when it was saved — and one saved
from an already-stale page carries none, so the link reproduces the failure for
everyone who opens it. `needsClientTargeting()` (in `src/types/filters.ts`) is
the rule: a search that names a client and has NO `locationTargets` of its own
gets that client's targeting applied on load; one that carries targeting is
left alone, because that is a deliberately hand-narrowed subset of the cities.
Measured on shared search `babb4aff…` (clientTag JPCA, 107 exclusions, zero
locations): as the link loads today the count **times out at 301 s**; with the
rule applied it is **3.4 s**. Covered by the last seven structural cases in
`scripts/test-client-targeting.mts`.

Still open: the export path trusts the page's payload and does not enforce
client eligibility server-side (`applyClientTargeting`, which the push path
does pass). Until it does, a client-scoped export can still leave the territory
if the UI state is wrong — the fixes above close the two known routes to that,
not the class.

⚠ **An exclusion list cannot be indexed — only narrowed.** That export's
category exclusions compile to one 107-alternation case-insensitive regex
tested against **7 columns** (`category`, `subcategory`, `additional_category`,
`company`, `general_industry`, `specific_industry`, `company_overview`), which
measured **~41 s per 300k rows** — ~20 min over the whole table. No index can
answer "does NOT contain any of these", so nothing about the exclusion itself
is fixable that way: it is only ever cheap because a selective *positive*
predicate (the client's cities, indexed) hands it a small set first. Measured
alternatives, identical row sets on a 300k slice: `lower(col) !~ rx` **43.4 s**
(no gain — the cost is the alternation, not case folding), `lower(col) NOT LIKE
ALL (array)` **25.1 s** (1.7×). Condition order makes no difference (41.9 s vs
41.4 s) — Postgres reorders quals itself. `subcategory` alone is half the cost
because uploads map *Company Description* into it (avg 242 chars, max 3,614).

The City chip stays fully usable by hand, which matters for "target the whole
state but drop a few cities": a state-level entry plus a city exclusion works
through either chip — measured on Utah, 125,645 leads → 118,639 after excluding
Provo, identical via `locationTargets.exclude` (geoname id) or the City chip's
exclude (text). No client currently has city-level excludes, so client
auto-apply only ever populates the City chip's INCLUDE side; a bare excluded
city name would drop that city in every covered state.

⚠ **They used to be flattened into the flat City/State chips** (client decision
2026-08-06). Those two chips AND *independently* and cannot express a pair, and
`entryStates` only kept entries with **no** city — so for a list of city+state
pairs the state was **discarded entirely**, leaving the City chip holding bare
city names that match in ANY state. Measured damage before the fix:

| Client | Shown | Correct | Wrong-state leads |
|---|---|---|---|
| BBS | 233,549 | 155,891 | **77,658** (33%) |
| JPCO | 248,732 | 180,149 | 68,583 |
| ABM | 133,571 | 77,471 | 56,100 |

BBS targets `Washington, UT` → it was showing Washington **DC** (29,647),
Rockville **MD**, Syracuse **NY**. The client reported exactly this.

Only the on-screen view was ever wrong. **The send path was always correct** —
`fn_client_eligibility_conditions` resolves entries through
`fn_location_entry_condition`, which turns a city+state entry into geoname ids
and matches `l.location_id`. Nothing incorrect was ever pushed to Bison.

Two consequences worth knowing:

- Matching is by **geoname id**, so the free-text `l.city` column is NOT the
  authority and can disagree with it (BBS has 6 rows whose city text says
  "Austin" but which resolve to Las Vegas, NV). Assert against the resolved
  place, not `l.city`. Only 62.5% of leads have a resolved `location_id`, but
  collateral loss is negligible — at most **4 leads** for any single client.
- It also fixed the header count. Bare-city ILIKE conditions estimated
  4,289,572 rows against a real 233,455, and `fn_filter_leads_v2` only computes
  an exact `COUNT(*)` when the estimate is ≤ 500,000 — so the UI displayed the
  garbage estimate ("~3,780,912", the `~` marks `is_approximate`).
  `location_id = ANY(...)` estimates at 3,551, so the exact count now runs.
  **The underlying threshold issue remains** for genuinely large result sets.

Regression test: `DATABASE_URL=... npx tsx scripts/test-client-targeting.mts`
drives the real reducer + `buildRpcFilters` + `fn_lead_filter_conditions`
against every client with location targeting.

## One lead, many locations (migrations 103/104, 2026-09-18)

A person who covers several offices must be findable under EACH place
(client decision 2026-09-17). Email stays the identity — a second `leads` row
for the same email is impossible (`leads_email_key`) and every `ON CONFLICT
(email)` depends on it — so extra places are rows in **`lead_locations`**
(`city_text`/`state_text` exactly as imported, plus the resolver's
`city/state/state_code/country_code/location_id/location_status`, `source`,
`upload_batch_id`; `UNIQUE (lead_id, location_key)` where the key is
`lower(city_text) | coalesce(state_code, upper(state_text))` — 107 — so
"Lincoln, CA" and "Lincoln, California" are one row; a code-less spelling
("Calif.") is a separate key until the resolver fills `state_code`, and the
resolver must then dedupe against a sibling with the same resulting key). A
side row must carry a city or a state (`lead_locations_has_place`). The PRIMARY
location stays in the existing `leads` columns and is never overwritten by an
import; the merge fills a blank primary only when city and state agree (see
the import engine section).

**How predicates see them — read before touching any location SQL.** A
subquery against the side table inside an OR with the primary predicate was
measured to make the planner abandon the location index and walk 4.2M rows
(24 s for one client). So `trg_lead_locations_sync` keeps denormalised arrays
on `leads` — `alt_location_ids bigint[]`, `alt_state_keys text[]` ('US|TX'),
`alt_cities text[]` (lower-cased), `alt_states text[]` (lower-cased names and
codes), `alt_location_text` — each with a partial GIN index (`WHERE … IS NOT
NULL`, 104). Predicates add one `&&`/`@>`/trigram probe per branch; the arrays
are NULL on the ~9M single-location leads, so the indexes stay tiny. The
side-table write is one non-HOT `UPDATE leads` per location row — bulk loaders
sort by `lead_id`. The trigger locks the `leads` row (`FOR NO KEY UPDATE`)
BEFORE aggregating, otherwise two concurrent writers for the same lead could
each aggregate their own snapshot and the second would drop the first's row
(107). The resolver's cohort index is `idx_lead_locations_pending … WHERE
location_id IS NULL` (a state-only row keeps `state_code` forever, so that
column was the wrong predicate).

Rules (client defaults): exclusions apply if ANY location matches; the primary
is the best-resolved location; a push sends the location that matched the
client's targeting (fallback: primary). **Status of the wiring:** the table,
arrays, trigger and indexes exist and the import writes rows; the filter and
eligibility functions do NOT read the arrays yet (stage 2 — until then an
extra location is stored but not searchable). `lead_locations` has no
`'unresolved'` status by design ("never unknown").

## CSV import engine (2026-09-18) — `src/lib/uploads/import-rows.ts`

The Uploads page used to drive a per-row PostgREST loop (2–3 sequential
US→Sydney round trips per row) that could not finish an 88k-row file inside any
request budget — and `upload_batches` was **empty in production**: the UI
importer had never been used. Every lead arrived via scripts and the Bison
mirror. The engine is now set-based, in chunks of 2,000 rows, one transaction
per chunk (`SET LOCAL` only), sorted by email / lead_id for lock order:

| Row | Becomes |
|---|---|
| no usable email (empty, `N/A`, `--`, no `@…`) | `upload_holdbacks` row, cells verbatim (`raw jsonb`), dense `seq` → `/api/uploads/holdbacks?batch=&part=` streams parts of **49,999** rows (`HOLDBACK_PART_SIZE`, client: "under 50k for Clay"), non-overlapping by construction; one link per part on the Uploads page; managers only for their own batches. Since 130 the worker also copies them into the People table of the upload's client (see "Upload no-email rows (migration 130)"); the download keeps every row |
| new email | `INSERT … jsonb_populate_recordset(null::leads, …) ON CONFLICT (email) DO NOTHING` |
| existing email | `skip` (nothing written, no extra location) / `merge` (fill blanks — **placeholder junk counts as blank**, see below) / `replace` (chosen fields). Only rows where a chosen column actually changes are rewritten (`WHERE … IS DISTINCT FROM`, `RETURNING` drives `lead_history` and the counters) — a re-upload of the same file merges 0 |
| existing email, different city/state | + `lead_locations` row; primary untouched |
| same email twice in one file | second occurrence at another place → `lead_locations`; counted in `in_file_duplicates` |

**City and state are ONE fact** (`decidePlace`/`samePlace`, review finding
2026-09-18 — the first version filled them independently and gave Denver the
state of Lincoln, CA). Merge fills `city` only when the stored state is blank,
junk, or the row's state; fills `state` only when the stored city is blank or
is the row's city; a stored state with no code (`local`, `New`, `North
America`…) counts as blank when the row brings a coded state. Whether the row's
place becomes an extra location is judged against the primary AFTER that
write, so a place that just became the primary is never stored twice.
Cities decide when both sides have one (a code conflict — Portland OR vs ME —
still splits); otherwise states; with nothing comparable the row's place is
kept as an extra rather than dropped. Unit cases (with the ESP labels, Cisco
included, and the Cisco backfill's pure rules):
`npx tsx scripts/test-merge-location.mts`.

**A ZIP a merge or replace changes** moves a "New York", NY lead on Manhattan
or New York City in the same UPDATE, by the lead rule (`zipChangeSql`; see
"New York, the Bronx and accents"): the location job never reads a placed
lead again. Any other place change of a placed lead is not re-placed here.

Also at import: `category_source = 'upload'` when a category is present (105
extends the leads CHECK, **107 the companies one** — `fn_sync_companies` copies
it and would have aborted); **ESP via MX lookup** (`esp-lookup.ts`, 40-way
concurrent, 2.5 s timeout, process-wide cache, the seven labels Bison writes,
plus Cisco since TASK-5B: see "Cisco in `leads.esp`")
— before this every ESP value in the database came from Bison's tags and an
upload left it NULL, which routes Mimecast/Proofpoint mailboxes to the
"default" campaign bucket; websites normalised to bare domains; titles kept
readable; company cut at the first `|`; typed columns (`is_bounced`, dates,
`validation_status`, `category_source`, `category_confidence`, `email_type`)
coerced or dropped per cell, because one bad value would fail a 2,000-row
statement. Counters live on `upload_batches` (`inserted_rows`, `merged_rows`,
`replaced_rows`, `skipped_rows`, `no_email_rows`, `in_file_duplicates`,
`locations_added`, `esp_detected`, `error_rows`, `error_log`).

**Tags to add (client tag).** The wizard's strategy step has a "Tags to add"
field (≤5, `[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}`); the route passes them as
`addTags` and the engine stamps them on every imported row. `leads.tags` is
Bison's comma-separated tag list (ESP tag + client tags attached on push), so
for an existing lead the tags are ADDED — `fn_merge_tags(l.tags, r.tags)`
(109; order kept, case-insensitive, first spelling wins) — under merge and
replace alike, never overwriting what Bison wrote; nothing under skip. The app
never derives a tag from a file name (user decision 2026-09-18: not reliable);
only the one-off folder driver `scripts/import-csv-folder.mts
--tag-from-filename` does, and it refuses any tag not present in
`client_tags`. Used once for the JPDET / CCGHTX / CCGEN / CCGGC delivery.
Since migration 130 the route also records them on the batch:
`upload_batches.add_tags` (trimmed, exactly what the engine gets; `[]` for none) and
`override_fields` (the replace rule's fields); both are null on every batch made
before 130. The worker sends an upload's no-email rows to the People table of the one
client tag among them (see "Upload no-email rows (migration 130)").

**LinkedIn links (2026-10-23).** `person_linkedin` / `company_linkedin` existed on
`leads` but were missing from `LEAD_FIELDS`, so every upload skipped the
files' "LinkedIn" / "Company LinkedIn" columns (the Map-to dropdown had no
option, and the engine only writes `LEAD_FIELDS` keys). Now both are mappable
(auto-matched from those headers), mapped by the delivery scripts, and export
columns. Merge fills them only when blank. Only future imports get them (the
77 batches before 2026-10-23 all carried both columns; no backfill was run).
Finding emails for the people the list's source had none for is NOT this
export: those rows are held back, and each upload's "No-email rows" download
streams them exactly as uploaded — LinkedIn column included (2026-10-23: all
131,787 no-email rows from the 24 uploads since 10-19 had a linkedin.com/in/
link).
Since migration 130 those rows also go to the People table of the upload's
client, where the email finders look for their emails (by name and website, then by
this link), and a found email comes back through this engine with the upload's own
rule, tags and fields (see "Upload no-email rows (migration 130)").

**The route returns `{batchId}` (202) at once and runs the import in Next
`after()`** — ~18 ms/row measured, so a 10k-row file is ~3 min and the 88k set
~26 min; the page and `UploadProgress` follow `upload_batches`. A chunk that
fails on deadlock / serialization / statement timeout / dropped connection is
retried (3×, backoff); a data error bisects the chunk down to 100-row blocks
(counters are deltas applied only after commit, so a rolled-back chunk counts
nothing). The final status write retries; any batch still `processing` after
3 h is marked `error` by the next upload ("stalled"). The route 400s a file
whose columns differ from the mapped file (multi-file uploads reuse file 1's
mapping), takes the browser-detected delimiter, and reads `X-Upload-Config`
URI-encoded (header values must be Latin-1). It has a role gate (it had none)
and **no longer calls `fn_sync_companies` inline** (5 min / 5 GB temp per call —
the categorize worker's job). The Email Bison export format keeps its
original per-row path.

**Rehearse before importing:** `npx tsx --env-file=.env.local
scripts/test-upload-import.mts <file.csv> --rows=10 [--emails=a@x,b@y]
[--strategy=merge|skip|replace] [--override=city,state] [--twice]` runs the
real engine on real rows inside one transaction and rolls back, printing every
stored field (`--twice` re-runs the chunks: the second pass must insert, merge
and add nothing); `--commit` performs the small import for real. Verified
2026-09-18 after the review fixes: merge/skip/replace on the three rows the
review used (Denver stays stateless with Lincoln as an extra; Orangevale
becomes the primary once; one Greater-Sacramento extra), second pass 0/0/0.

**Folder driver for a delivery:** `npx tsx --env-file=.env.local
scripts/import-csv-folder.mts <folder> [--files=a.csv,b.csv] [--only=1,3]
[--tag-from-filename | --tag=X] [--dry]` — one `upload_batches` row per file,
sequential (never run two imports at once), byte-identical files skipped by
checksum, NUL stripped, live counters. Runs on 2026-09-18 (both 0 errors):
the Sep-15 delivery — 18 unique files of 20 (7≡6, 10≡8), 37 min, **46,820 new
· 39,012 merged · 22,001 extra locations · 83,043 no-email held back**; the
client-tagged files (JPDET, CCGHTX, CCGEN, CCGGC) — 10 files, 9 min, **8,532
new · 23,392 merged · 4,009 extra locations · 38,851 no-email**, tags landed
as JPDET 6,279 / CCGHTX 15,263 / CCGEN 7,621 / CCGGC 2,758 leads. `CCGEN
5.csv` was 9,036 no-email rows and 16 leads (a stray no-email export). About
18 ms/row of database work; the first file also pays the MX lookups (cached
afterwards). Everything in one run merges into one Uploads-page history row
per file, each with its own no-email download parts.

⚠ **Placeholder junk in production:** 1,773,590 leads have `company_phone =
'there'` and 11,279 `'--'` — Bison's template fallback for its "company phone"
variable (5,025,020 mirror rows carry it), copied in by the custom-variable
fill. The merge treats these as blank so a real phone from a file replaces
them; a one-off `→ NULL` cleanup is pending (1.77M-row UPDATE: batch it,
off-peak). Mirror addresses carry "(No Address Available)" ×354,157 the same way.

## Titles split, company taglines cut (migration 106)

`fn_sync_lead_job_titles` now splits plain text on `\s*[|;]\s*` (JSON arrays as
before) — `President | CEO` stays readable in `leads.title` (exports, Bison
pushes) and becomes two `lead_job_titles` rows (Title chip, its search, the
cache). **Not** on `/` or `&` (52,039 and 64,673 titles: "Owner/Operator",
"Founder & CEO" are single roles). Backfill added 5,456 title rows for ~4.6k
leads without touching `leads.title`. `fn_clean_company_name` (BEFORE INSERT OR
UPDATE OF company) keeps the first non-empty `|`-part on every write path (107;
the first version turned "| Acme" into NULL) — the client chose this knowing
"Radoslovich | Shapiro, PC" loses its second partner. `companies.name` still
holds the old "X | Y" spellings for those ~1k rows; `fn_sync_companies` keys on
the cleaned lead company, so those rows go stale rather than wrong.

## "Email Ends With" / "Domain Ends With" filters (client request, 2026-09-18)

**Searchable dropdown + free text (2026-09-19).** Both chips render
`FilterMultiSelect` in `plain` mode (no Contains/Exact, OR/AND, "All" or
Unknown rows — one fixed semantic) over the endings that exist, largest first
with lead counts; anything else is typed + Enter (`.co.uk`, `@acme.com`). The
lists are `filter_options_cache` rows `email_suffix` (TLDs, two-level endings
like `.co.uk`, and a FIXED list of mailbox providers as `@gmail.com` …) and
`domain_suffix` (TLDs + two-level endings of the HOST — the exact expression
the filter uses, so a dropdown count is what an include matches before the
visibility gates); ≥25 leads to be listed (~490 / ~480 options). Built by
`fn_refresh_suffix_options()` (112) in ONE scan of leads. **Measured:** as an
`INSERT … SELECT` the regex work over ~9M rows ran serially — 221 s (an
INSERT's SELECT cannot use parallel workers); materialised with `CREATE TEMP
TABLE … AS` it gets a Parallel Seq Scan with 2 workers — 63 s. Use that shape
for any future full-table aggregate written from a function.
`scripts/refresh-filter-cache.mjs` calls it after the main refresh in its OWN
transaction with its OWN 20 h age gate (and the main gate ignores the two
suffix rows), so a slow or failed endings scan can neither roll back the main
cache nor make it look stale; guard: 1–3000 options each. Served by the generic
`distinct_values` / `filter_option_counts` RPCs, loaded when the chip opens.

Two chips next to Email Contains, each include + exclude, typed suffixes
(`.in`, `.org`, `.co`, `@gmail.com`), no modes: `emailSuffix` /
`domainSuffix` in `FilterState` (`SuffixFilter`), sent by
`build-rpc-filters` **only when non-empty**, read by
`fn_lead_filter_conditions` (migrations 110 + 111, rebuilt from the live body)
as `right(lower(l.email), N) = 'v'` (OR within include) and `<> 'v'` (each
exclude AND-ed). `.co` does not match `.com`. NULL / blank / padded values are
skipped in SQL (`right(x, 0) = ''` would match every row) and dropped by
`normalizeFilterState`, so a blank-only suffix is never an "active filter"
(bulk-delete guard); a non-array value is ignored rather than raising.

⚠ **The domain chip judges the HOST, not the column (111).** `leads.domain`
is not clean: ~3.3% of rows (~290k) hold a URL — `https://x.com/`,
`x.com/contact-us`, `x.in/usa/…?srsltid=…` — every one written by the Bison
sync, which inserts `cv_domain` un-normalised (the CSV import normalises). A
raw suffix test missed those on include and, being the exact negation, LET
THEM THROUGH on exclude — and excludes ride `push_batches.filters` into the
push-worker. The expression strips the scheme, cuts at the first `/ ? # :` or
whitespace, drops a trailing dot, and falls back to the email's domain when
the column is NULL/empty (Website-chip rule). Verified on a 200k slice
against an independently written host extraction: 0 disagreements; +4,812
`.com` / +903 `.org` rows recovered. Open follow-up: normalise `cv_domain` on
the Bison write path and clean the existing rows (write-amplified — batch it).
The Website chip's `exact` mode has the same blind spot. Because every wrapper reads that
function, the filters apply to the page, header dropdowns, exports, pushes,
saved searches and the bulk-delete guard alike; old presets/queued batches
simply lack the key. No index: used with targeting the suffix is a cheap
post-filter; alone it is a full scan (same class as Email Contains). If
suffix-only searches over the whole table become common, add a
`reverse(lower(email)) text_pattern_ops` index and rewrite the predicate to a
prefix LIKE on `reverse(lower(l.email))` (it would not help excludes, and
`.org` alone is ~12% of the table). Checks: `npx tsx
scripts/test-suffix-filters.mts` (state/RPC, 14 cases) and the SQL cases run
when 110/111 were applied. The same review found three regression scripts
(`test-esp-default`, `test-client-targeting`, `sweep-client-filters` — the
last with `statement_timeout = 0`) issuing a **session-level SET on the
pooler**; they now run every statement in its own transaction with `SET
LOCAL` (`tq()` helper). Grep for a bare `set statement_timeout` before adding
any new script.

## Leads total is its own request; Ends With includes grouped (2026-10-21)

**Symptom:** a search with ~50 foreign email endings showed "This search is too
heavy and timed out". Measured through PostgREST exactly as the route called
it: rows **2.2 s**, count **121.3 s then 57014**. The route awaited both, the
browser aborts at 100 s, so rows that were ready after 2 s never showed. The
count's own "15 s, then estimate" fallback cannot work (see 085/086 above).

**Page:** rows come from `/api/leads/filter?count=0`, the total from
`/api/leads/count` — separate requests, so the table never waits for the
count. The count is keyed on the filters minus page/pageSize/sortBy/sortDir,
so paging and sorting no longer re-run it (they used to re-run the full count
on every click). Header: Counting… / N contacts / Count timed out (57014 →
`{timedOut:true}`, not an error) / Count unavailable. Without a total,
pagination pages from the rows (next = a full page came back). "Select all" is
offered only once the total is known, because every action downstream shows
that number to confirm what it will touch. The Export menu's "Export Filtered
(N leads)" shows that filtered total (minus rows unchecked out of a
select-all); since 31e5807 it had shown the TICK count while sending every
eligible match (2026-10-23 fix). It is an upper bound: the CSV export also
drops bounced and invalid/unknown leads, and a push also drops leads already
sent for the client tag and the client's rules. It is disabled while the total
is unknown; "Retry" next to "Count timed out" / "Count unavailable" re-runs it. `/api/leads/filter` without
`?count=0` still returns rows + total (old open tabs). A superseded request used
to be aborted in the browser only, with PostgREST running the old query on to
its limit; since 119 it is cancelled in the database (next section).

**Migration 118:** `fn_lead_filter_conditions` groups INCLUDED endings by
length — one `right(<expr>, N) = ANY ('{…}')` per distinct length — instead of
one test per value. Same rows (0 mismatches on two different 2% samples,
including quote/backslash/brace/comma/"null"/unicode values). 2% sample: 50
included endings 8.25 s → 1.12 s. Full table through PostgREST: the 50-ending
search's count **121.3 s (timeout) → 16.2 s, exact** (10,250); rows 2.0 s.
⚠ EXCLUDES deliberately stay one condition per value: Postgres runs those
cheap quals first and the first excluded ending that matches (usually `.com`)
rejects a lead after one `lower()+right()`. Grouped, a 56-value exclude list
measured 1.7× **slower** (0.89 → 1.48 s), as did one `NOT (… OR …)`.

## Leads search speed: host once, capped walk, cancellable searches (119, 2026-10-23)

All three change how a result is found, never which rows: old vs new compared
on every lead (629 condition payloads, 2.9M distinct hosts, synthetic rows from
each payload's own endings) and on 100+ real page queries — 0 differences.

**Domain Ends With** computes the host expression (two `regexp_replace`, ~2.4 µs
a lead) as few times as possible: per side, an ending that ends with another
listed ending is dropped (`.co.uk` with `.uk`), then with N endings over L
lengths it is 118's grouped `right(<host>, len) = ANY` when N ≥ 31·(L−1), else
one `<host> LIKE ANY ('{%…}')` (LIKE costs ~0.078 µs per pattern, so a long
same-length list would be slower as LIKE — all 213 country endings were 2.6×
slower in a first draft). An exclude is `NOT (…)` of the same; 118 ran the host
once per exclude VALUE. Counts, full table, 2 workers: 20 endings / 6 lengths
43.0 → 14.1 s (no worker: 128 → 40 s), 56 excludes 24.2 → 13.5 s, 213 country
endings 22.7 → 16.6 s.

**Rows, page 1 only.** With the created_at sort the planner walks
`idx_leads_created_id` and stops at a page of matches; a rare filter walked all
9.5M rows (`.ci`: 35–48 s). When page 1's plan is a SERIAL walk of that index,
the walk is capped at the newest 1.5M leads (a filtered `ORDER BY … LIMIT
1500000` subquery — an exact prefix of the same order, so a full page found
there is the page, with the old walk's own work); short of a page it re-runs
ordered by `created_at + interval '0'` (no index → parallel scan + sort).
`.ci` 35.8 → ~11 s; a client tag ~570k deep 2.4 → 2.0 s. ⚠ Price: a filter
whose 50th match is 1.5M–3M deep (email `.pt`, `.to`) pays the cap and the
scan, ~1.5× slower (6.6 → ~10.6 s). Deliberately NOT capped: pages after the
first (walk usually finds them soon) and PARALLEL walks (client targeting —
the capped walk runs in one process; one saved search went 8.6 → 14 s in a
first draft). The two-window first draft (250k, then 1.5M) was rejected: a
filter with no match in the newest 250k paid the scan though its matches sat
at 570k (2.2 → 7.3 s).

**Cancellable searches.** The page sends a random id per rows/count request
(`x-lead-query-id`); the routes pass it as `p_filters.queryTag` (like
`skipCount` — a parameter would add an overload); the functions set
`application_name = 'leads-q:<uuid>'` for their transaction (tag appears
~10 ms after the call starts, reverts at commit/abort — checked through
Supavisor); `fn_cancel_lead_queries` cancels exactly those backends
(pg_stat_clear_snapshot first). `src/lib/leads/query-cancel.ts` keeps a
registry on `globalThis` (the build inlines the module into each route chunk):
a search whose id was cancelled earlier, or whose client is gone, is refused
(409) before the RPC; a running one is cancelled until its RPC settles (it may
not have reached Postgres yet). The page batches one tick's cancels into one
POST, sends them from `pagehide` via `sendBeacon` on reload/close, and bumps
its request sequences before the unmount aborts (no false "timed out" toast).
⚠ Never set `req.done` in the fetch `finally`: Chrome rejects in-flight
fetches BEFORE our pagehide runs (Next registers its own listener first), so a
reload would skip the cancel. Measured: cancel → 57014 in one round trip;
parallel workers gone within ~10 ms.

## Job Title exclude checks each remaining lead (141, 2026-11-25)

**Symptom:** a saved search (74 conditions, almost all excludes; its one
narrowing filter a 9-term Category include) always showed "Count timed out",
so Select all, Export Filtered and Push stayed disabled. Measured on the full
table: everything but the job titles 33.8 s warm (the category include's
bitmap scan over 7 trigram indexes ran 96.9 s cold); the job-title exclude
alone 34.6 s; together past the 120 s limit.

**Cause:** the exclude was `l.id NOT IN (SELECT lead_id FROM lead_job_titles
WHERE title ILIKE ANY(...))`, a hashed subplan that tests every one of the
1.8M `lead_job_titles` rows against every pattern (49 words: 479,338 lead ids)
before any lead is counted, however few leads the rest of the search leaves.

**Now (both modes, `contains` and `exact`):** `NOT EXISTS (SELECT 1 FROM
lead_job_titles ljt WHERE ljt.lead_id = l.id AND ljt.title ILIKE ANY(...))`.
With a selective include it plans as a nested-loop anti join on
`idx_ljt_lead_id`, reading only the remaining leads' titles; over the whole
table it plans as a hash anti join, the same work as before. Same rows:
`lead_job_titles.lead_id` is NOT NULL (0 NULLs) and `leads.id` is the primary
key, so the two cannot differ. Checked: that search gives 23,568 both ways
(today's predicate applied to the candidates, 83 s), and all 8 distinct
job-title exclude lists saved in `filter_presets` and `push_batches` (7
contains, 1 exact with 227 titles) count the same both ways on a 0.5% sample;
the 49-word list there 32.2 s → 5.0 s, none slower. After 141: the count RPC
23,568 exact in 35.1 s, and the Leads page showed it ~40 s after the preset
was applied (it was a timeout). The INCLUDE templates are unchanged. Applied
through the Supabase SQL editor, rebuilt from the live body; the function's
grants and SECURITY DEFINER are kept. Still slow cold: a big category include
reads 7 trigram indexes (company_overview, specific_industry are the costly
ones), ~97 s on a cold cache, under the limit but close.

## Costing feed for ReplyRouter (121, 2026-10-27)

ReplyRouter's Costing section pulls `GET /api/costing?from=&to=` (spec "Costing
feed — spec for product endpoints v1.0") with `Authorization: Bearer
COSTING_API_KEY`, daily, re-pulling the last 35 days. EXACT figures only:
`invoice` lines, a provider's billing API (`provider_api`), or our own metering
when it reproduces the charge exactly (`metered`). Never estimates or proration.

- **Read path:** the route is excluded from the session middleware — the key is
  the only auth. `COSTING_API_KEY` unset or shorter than 32 characters makes
  every call a 500 "not configured" (fails closed; the value is trimmed, since
  pasted values often end in a newline); a wrong or missing key is a 401. The
  route has its own 2-connection pool (`src/lib/costing/db.ts`, 5 s connect
  timeout — the shared pool can wait 2 min behind exports, and the spec wants an
  answer in ~10 s) and reads in one READ ONLY REPEATABLE READ transaction with
  `SET LOCAL statement_timeout = '8s'` under a 9 s deadline counted from the
  request, so the wait for a connection comes out of it (a silent half-open
  connection would otherwise hold the request and a pool slot forever: the
  deadline releases the client with an error, which destroys the socket — a
  plain `release()` would hand the stuck client back to the pool). The
  checked-out client gets an `'error'` listener: pg-pool removes its own at
  checkout, so a server that drops the connection mid-query would otherwise
  raise an uncaught exception. It reads
  items with `amount::text` (kept exactly
  as given — unconstrained numeric keeps the scale), totals summed in SQL and
  written trimmed with at least 2 decimals ("40.0595", "52.20"). No money ever
  becomes a JS number. Before answering, the feed re-adds the items in BigInt
  and checks no money field is a number: a feed that would not add up is a 500,
  never a wrong answer. `notes` (COVERAGE_NOTES in src/lib/costing/feed.ts)
  says which sources are missing — update it as each comes online.
- **Tables:** `cost_line_items` (one row per spec item, keyed by its id;
  `origin` = the writer that owns it) and `cost_invoices` (vendor, invoice_id,
  invoice_date, currency, total). The table re-checks what SQL can: scale ≤ 12
  and |amount| < 1e15 (`abs()` first — `scale(NaN)` is NULL and NaN ≥ 0 is
  true, so NaN/Infinity would otherwise pass), sign by billing type, model for
  ai, no blank service/model/description (`cost_text_not_blank`), `final` for
  invoice lines, a metered amount exactly Σ qty × price ÷ per over its priced
  usage (`fn_cost_metered_exact`, cross-multiplied so nothing rounds), and the
  full spec shape of every jsonb field (`fn_cost_usage_ok`,
  `fn_cost_subscription_ok` with real calendar dates via `fn_cost_is_date`,
  `fn_cost_attributes_ok`, `fn_cost_allocations_exact`, `cost_invoice_shape`):
  decimal strings, no JSON number (node-postgres would parse it into a float),
  no nested `null` (it would be served as null, which the spec does not allow),
  no unknown keys, allocations summing exactly per dimension, attribute numbers
  under 1e15 (bigger ones come out of JSON.parse as Infinity, then null). A row
  written by hand cannot break the feed either. ⚠ Those helpers use CASE, not AND/OR,
  wherever a later test would error on the wrong type: SQL does not promise
  left-to-right evaluation. Deferred constraint triggers make every
  invoice's lines exist only with a header, share its currency and date, and add
  up EXACTLY to its total — checked at COMMIT, so a header and its lines go in
  one transaction. A final row's amount/currency/date/status change only under
  `SET LOCAL costing.allow_final_edit = 'on'`. RLS on with no policies and the
  anon/authenticated grants revoked; never read these through supabase-js
  (PostgREST sends numeric as a JSON number). ⚠ CHECKs pass on NULL — write
  them with IS NOT DISTINCT FROM (the invoice rule failed a test this way).
- **Write path:** every writer goes through `scripts/lib/costing-store.mjs`
  (spec validation; BigInt 1e-12 arithmetic; metered = Σ qty × price ÷ per,
  exactly; allocations sum exactly per dimension; an id owned by another writer
  is refused). An explicit `null` inside invoice / usage / subscription is a
  wrong type, not "absent" (a top-level null field is fine: stored as SQL NULL,
  omitted from the feed), and every string rule checks `typeof` first —
  `RegExp.test()` coerces, so `123` passed `/^[0-9a-z]+$/` and numeric ids
  skipped the duplicate check.
- **Invoice lines:** `node --env-file=.env.local scripts/costing-import.mjs
  <file.json> [--commit] [--backfill] [--correct]` — `{ invoices:
  [{vendor,id,date,currency,total,url?}], items: [...] }`. Each invoice line is
  dated its invoice day, is in its currency, and the invoice's lines (file +
  already stored) add up exactly to its total. Dry run by default: it writes,
  runs the database's deferred checks (`SET CONSTRAINTS ALL IMMEDIATE`) and
  rolls back, so a passing dry run means the commit passes. A line dated more
  than 33 days ago (UTC) needs `--backfill` AND a one-off ReplyRouter pull of
  that range: its daily pull re-reads "the last 35 days" at an unknown time, so
  read inclusively tomorrow's pull starts at today − 33. `--correct` = a
  deliberate change to a final line. ⚠ The repo is PUBLIC: a file inside it is
  refused unless git ignores it (and refused if git cannot run) — keep invoice
  files outside the repo, or in its git-ignored `costing-invoices/` folder.
  "Inside" is decided by folder identity (device + inode), not path text: macOS
  reaches one folder by several spellings (letter case,
  `/System/Volumes/Data/…`), and realpath does not undo all of them.
- **Tests:** `npx tsx --env-file=.env.local scripts/test-costing-feed.mts` (302
  checks, ~80 s): builds migration 121 itself as pg_temp copies in one
  rolled-back transaction; every raw refusal names the constraint that must
  fire AND checks the validator refuses the same row; RLS and the anon /
  authenticated revokes are checked; the route's database paths (a connection
  that is slow, never answers, goes silent mid-query or drops) and the importer
  CLI (guard, the statements each mode sends, its own invoice checks) run
  against a local fake Postgres (`scripts/lib/fake-pg.mjs`).

**Where each cost can come from (investigated 2026-10-27):** no vendor gives
exact money through an API we hold today.
- OpenAI (targeting sync gpt-4o / gpt-6-luna; Locations "AI suggestion" gpt-6-luna):
  exact only via the Costs API, which needs an org **Admin key** — the
  `sk-svcacct-` key gets 403 "Missing scopes: api.usage.read". Project
  `proj_Q7LMqWQeLhiVayKkUYZqbpPM`. ⚠ Costs amounts are JSON floats with up to
  ~20 decimals vs the spec's 12-decimal cap — ReplyRouter must decide.
- Railway (Hobby workspace "outboundhero's Projects", renews ~19th): invoices
  only — the project token cannot read Customer/invoices, and usage × price does
  not reproduce the bill (float buckets, grouping-dependent memory totals).
- Supabase (project phualuedpmsdkzgsmjsw, XL): invoices only — the Management
  API exposes no invoice or charge.
- Reoon: payment receipts only (the API returns credit counts). Findymail: not
  used here since 2026-09-11 (shared account). Google Sheets, GitHub: $0.
- Bison installs, purchased lead lists, Clay: invoices; which product owns those
  bills is undecided.

## Selection is "everything matching, minus what you unchecked" (2026-09-22)

The Leads page had two disconnected selection states: `rowSelection` (TanStack,
holding only the CURRENT page's checked rows) and a `selectAllFiltered` flag.
Paging through a select-all therefore rendered every checkbox empty while the
toolbar said "All 340 selected", and Export reported "· 100 selected" — the
first page. There was also no way to drop a few rows from a select-all.

A row's checkbox in select-all mode now reads `!excludedIds.has(id)` rather
than `rowSelection` (the page has never seen the rest of the set), unchecking
records an exclusion, and drag/shift ranges and the header checkbox go through
the same path. The ids travel with the ACTION as `excludeIds` in the filter
JSON — **never** in `filters` itself, so a preset or shared link cannot carry
someone's unchecked rows — and `fn_lead_filter_conditions` honours them
(migration 114, `NOT (l.id = ANY (…))`, uuid-guarded, capped at 1,000 =
`EXCLUDE_IDS_MAX`). Because every consumer reads that one function, an export
cannot ship a row the operator unchecked and a delete cannot remove it.
`normalizeFilterState` must PRESERVE the key — the export route normalises
before building its payload, which is where a naive version loses it.
Checked by `scripts/test-selection-exclusions.mts` (13 cases; the live ones
assert the count drops by exactly N and the rows survive).

## Never contact: bulk, and reversible from Admin (2026-09-23)

`fn_suppress_email` / `fn_unsuppress_email` take ONE address and the route
looped them — one Railway→Sydney round trip each, so the route's own 5,000 cap
was unreachable and the UI could only ever suppress the rows checked on one
page ("Never contact 100 leads", which read as a 50/100 limit). Migration 115
adds the set-based twins `fn_suppress_emails` / `fn_unsuppress_emails` (same
upsert, same `is_suppressed` flip, both counts returned): **250 addresses in
one statement, ~4 s**, vs 250 round trips.

`POST /api/leads/suppress` now also takes **`filters`** — the same filters the
table ran, `excludeIds` included — resolves them server-side and writes in
chunks of 5,000, so "select all 42,000 → Never contact" works without the
browser holding a single id. Guards: the same "no active filters" refusal the
bulk delete uses, and a 100,000 ceiling.

**Restoring** (`DELETE`) lifts the block *and* sets `is_suppressed = false`, so
the lead is live again; an address whose row was deleted at suppression time
has nothing to bring back and the reply says so. It is **owner/admin only** —
suppression is a promise to a person, and lifting it is the direction that puts
them back into campaigns. The Admin page lists the block list **grouped by
reason** (reasons are free text: "Out of USA" and "out of USA" fold together,
the most common spelling is shown), with search, per-address restore and
"Restore all" per group. Checked by `scripts/test-suppress-bulk.mts` (16 cases
against real rows, rolled back).

Since 2026-11-20 (migration 136) one more reason can appear: `clay_general_filter`,
general inboxes on the client's Clay General inboxes filter, written only by
`fn_suppress_general_inboxes` after an approved apply ("Never-contact general
inboxes" below). ⚠ "Restore all" on that group would also queue a reactivate on
Bison for every address in it.

### Suppression reaches Email Bison (2026-09-23)

Suppression used to be local to this database: it stopped OUR exports and
pushes but never touched Bison, so **542 of 1,067** suppressed addresses were
still `in_sequence` on a live install (1,358 lead records across the four).

**Bison's API reference is at `/api/reference`** (spec: `/api/reference.openapi`,
YAML, 180 operations). Guessed paths all 404 — read the spec, do not guess.
The relevant ones:

| Endpoint | Note |
|---|---|
| `PATCH /api/leads/{id}/unsubscribe` | no body; status → `unsubscribed` |
| `PATCH /api/leads/{id}/update-status` | `{status}` ∈ verified, unverified, unknown, unsubscribed, risky, inactive |
| `PATCH /api/leads/bulk-update-status` | `{lead_ids[], status}` |
| `POST /api/leads/{id}/blacklist`, `POST /api/blacklisted-emails/bulk` (CSV), `DELETE /api/blacklisted-emails/{id}` | blacklist, **not used** — client chose unsubscribe only |

⚠ **The docs are wrong about one thing.** The unsubscribe example response shows
`lead_campaign_data: []`, which reads as "campaign membership is wiped". It is
not: verified on three live leads, the campaign rows survive with their ids and
stats intact (`stopped` / `sequence_finished`). Unsubscribe is therefore far
less destructive than the docs imply.

**Round trip, verified live 2026-09-23:** `unsubscribed` →
`update-status {unverified}` → `unverified` (campaigns still there) →
`unsubscribe` → `unsubscribed`. That matters because **Bison refuses to add an
unsubscribed lead to a campaign** (the push-worker already reads that back as a
refusal reason), so clearing the status is what makes a reactivated lead
sendable to FUTURE campaigns — the client's requirement.

⚠ **Bison refuses to unsubscribe a lead it has never emailed** — 422 "This
lead has not been sent any emails yet", 343 of the first 1,358. The worker
falls back to `update-status {unsubscribed}`, which works on a never-emailed
lead (verified live). Either route ends at `status = unsubscribed`, which is
what bars the lead from a sequence.

**Catch-up run 2026-09-23: 1,358 records, 1,015 via unsubscribe + 343 via the
fallback, 0 failed**, sampled live across all four installs.

`bison_unsubscribe_queue` (116) holds one job per address **per install**
(`fn_enqueue_bison_unsubscribe`, reads the mirror so it costs no API calls);
the suppress route enqueues `unsubscribe`, the restore route `reactivate`, and
a later opposite action deletes the pending one. `npm run bison-unsubscribe`
(`scripts/bison-unsubscribe-worker.mjs`, Railway cron `*/15 * * * *`) drains it
at ~2.5 calls/s, waits out a 429 rather than hammering, marks a 404 `gone`
rather than failed, and is lease-locked. A stale mirror id is re-resolved live.

## Mimecast is excluded by default (client request, 2026-09-16)

`DEFAULT_FILTER_STATE.esp` ships as `exclude: ["Mimecast"]`
(`DEFAULT_ESP_EXCLUDE` in [filters.ts](src/types/filters.ts)). That one constant
seeds a fresh Leads page, is what **Reset** restores, and survives selecting,
switching and clearing a client (client selection never touches `esp`). An
operator who wants Mimecast accounts removes the chip (✕ / Clear); nothing
re-seeds it during the session — `mergeIE` keeps an explicit `exclude: []`, so
presets, shared links, exports and queued pushes carry what the chip shows. A
reload starts fresh with Mimecast excluded again. Regression test:
`npx tsx --env-file=.env.local scripts/test-esp-default.mts`.

Facts this relies on (measured 2026-09-16):

- `leads.esp` holds exactly 7 title-case values and no variants — the literal
  must be `"Mimecast"` (263,938 leads). ESP matching is **exact**: the chip's
  Contains/Exact toggle is a no-op for esp (`buildRpcFilters` passes no mode).
- The SQL exclusion is NULL-safe — `(l.esp IS NULL OR l.esp <> ALL(...))` — so
  the **824,501** leads with no ESP are kept. Never hand-write it as
  `esp <> 'Mimecast'`, and never express it with the `__UNKNOWN__` sentinel
  (that sets `includeUnknown`, which drops the NULL rows).
- The default is deliberately **not** in `fn_client_eligibility_conditions`: the
  push-worker re-checks eligibility per lead at send time, so a rule there
  would strip Mimecast even after the operator removed the chip. Consequence:
  the low-availability popup and `client_location_coverage` (eligibility-based,
  no ESP concept) run ~2–3% above the Leads table for the same client.
- `countActiveFilters` counts esp only when it **differs from the default**
  (`isDefaultEsp`). Otherwise a fresh page would report 1 active filter, show
  Reset with nothing to reset, and — the hazard — enable the toolbar Delete with
  no selection in "delete everything matching filters" mode. Removing the chip
  does count, so Reset appears and restores the default. The bulk-delete route
  applies the same test server-side (its `conds.length === 0` guard was already
  dead: the silent gates always append conditions).
- The ESP chip is **not hideable** any more, and a one-time stamp un-hides it
  for anyone who had hidden it — a hidden chip would be a filter the operator
  can neither see nor remove (hiding never clears a value).
- Mimecast headed the old **SEG** routing bucket, ~17% of it; under the
  per-provider routing (TASK-5B) it is a B2B bucket of its own (`espBucket`:
  mimecast), which the old SEGs catch-all takes until the client has a Mimecast
  campaign. The default stays (Q2). With it on, those campaigns receive Mimecast
  only when the operator removes the chip before queueing, and the refill reads
  no new leads for a Mimecast campaign. Selected-row actions (Export Selected,
  push from a selection) and already-queued batches ignore/keep their own filters.
- Stored payloads are not rewritten: every existing preset, shared search and
  push batch already carries an `esp` key, so `normalizeFilterState` leaves them
  alone; only a payload with **no** esp key gets the default injected.

## `TagInput` splits lists by default

[tag-input.tsx](src/components/ui/ios/tag-input.tsx) splits committed values on
`, ; newline tab` — **including on paste**, which was the actual bug (the `,`
keypress was handled, paste was not, so a pasted list became one chip; production
had a single 588-character entry). De-dupes case-insensitively, `maxTags` is 500
and now warns instead of silently discarding the overflow.

Pass `splitOn={null}` where a comma belongs to the value — the two **location**
fields in the targeting dialog (`"Spokane, WA"` must stay one chip).

## Running long jobs against production (hard-won)

These cost real hours. Read before starting anything that runs longer than a
coffee break.

- ⚠ **NEVER issue a session-level `SET` over `DATABASE_URL` (port 6543).**
  Supavisor's transaction mode hands the backend to the next client WITHOUT
  resetting GUCs, so `SET statement_timeout = '60s'` or
  `SET default_transaction_read_only = on` from any script — an audit runner, a
  one-off, an investigator — lands on the push-worker's next connection. On
  2026-09-16 exactly that took the push-worker down for **51 minutes**
  (`cannot execute UPDATE in a read-only transaction`) and crashed one
  validation-worker and one location-worker run. Always the transaction form:
  `begin; set local statement_timeout = '60s'; …; commit` (or `rollback`).
  Known in-repo offenders that still do session-level `SET statement_timeout = 0`
  on 6543: `scripts/infer-company-locations.mjs`, `scripts/resolve-unresolved-locations.mjs`
  — manual-only, but a manual run leaks `timeout=0` into the shared pool. If a
  leak is suspected, open ~20 connections and `RESET` both GUCs on each
  (`reset default_transaction_read_only; reset statement_timeout`) until every
  live Supavisor backend reads defaults.
- **Use the transaction-pooler pattern for bulk SQL:**
  `begin; set local statement_timeout='560s'; …; commit`. Batch in id ranges
  (`STEP=100000`), and **retry each batch** (3 attempts, `20s × attempt` backoff)
  — a timeout mid-run is normal, not a reason to restart from zero.
- **Retry on TRANSIENT, always.** Connection drops, `deadlock detected`, and
  `statement timeout` all recur under sustained load. `sync-bison-leads.mjs` lost
  7 of 8 shards to "Connection terminated unexpectedly" before it grew a retry
  wrapper + pool `keepAlive` + an `error` handler.
- **Take the lock order seriously.** The cv backfill and the Clay import
  deadlocked against each other until updates were sorted by `lead_id`.
- **`caffeinate -dims`, not `-i`.** `-i` does not stop lid-close sleep, and after
  a sleep Node's timers can hang with the process at 0% CPU — the job looks alive
  and does nothing. If a run flatlines, kill and resume rather than waiting.
- **`dotenv/config` loads `.env`, not `.env.local`.** Either
  `DOTENV_CONFIG_PATH=.env.local` or `node --env-file=.env.local`. Several
  scripts (`sync-clients-from-sheet.mjs`) load no dotenv at all and expect the
  environment to be populated — that is why they work on Railway and fail
  locally with a bare `npm run`.
- **A failed shard returns 0, so summaries lie.** "365,324 rows" was reported by
  a run where 7 of 8 shards had died. Grep the log for failures before believing
  a total.
- **Don't extrapolate from consecutive samples.** 900 consecutive leads ≈ 60
  independent observations; a confidence interval built from them predicted
  225k–335k against an actual 164,644. Sample randomly or don't quote a range.
- **Prefer set-based SQL to per-row API calls.** The custom-variable backfill ran
  at 3 rows/s per-lead; the same work as one `UPDATE … FROM (VALUES …)` per
  batch, sourced from the mirror, did 916,344 rows in an afternoon.
- **Check the plan before a mass UPDATE.** A `lower(email)` join defeated
  `leads_email_key` and timed out at 120s; plain equality (emails are already
  lower-cased) ran in 2.4s.
- **`node --input-type=module /dev/stdin` fails** (`ERR_INPUT_TYPE_NOT_ALLOWED`).
  Use `node - < file.mjs`.

## Performance audit 2026-09-16 — what was found, what is done

Six read-only investigators + adversarial review (every top item challenged by
an independent skeptic). Measured, not guessed:

| Cause | Measured |
|---|---|
| Leads page runs TWO regex-heavy scans per filter change (rows + count) | pair 20.7 s vs 10.7 s single; 24 of 70 sampled requests aborted at 100 s |
| Client select fired a live availability COUNT (full seq scan for the 12 `require_location=false` clients) | median 85 s, max 121 s |
| Push forecast counted all 14.1M `bison_leads` rows for a value never read | 5.65 s/click |
| location-worker (every 30 min): three whole-table passes returning nothing | **66% of all disk reads** since Aug 1 |
| coverage refresh recomputes all 196 clients every 6 h | 12.4% of all exec time, 1.96 TB read |
| `fn_sync_companies` sorts 9M rows twice per call | 5 min, 5.25 GB temp, after every upload |
| `leads` indexes 4.3 GB → 10 GB in 4 weeks (12.7M non-HOT updates) | 85% heap cache hit vs 4 GB shared_buffers / 40 GB DB |
| Supabase is in **ap-southeast-2 (Sydney)**; Railway is in the US | ~1.0–1.6 s floor on every API call |
| `filter_options_cache` last refreshed 2026-07-28 | dropdowns 7 weeks stale; 121 MB unread subcategory row |

**Batch 1 — shipped 2026-09-17** (all app-code/trivial, reversible):
push-forecast existence probe instead of the 14.1M-row count;
`/api/clients/availability` reads `client_location_coverage.total_available`
(live count only behind `?fresh=1`, 30 s `SET LOCAL`; `available: null` when the
client has no coverage row); location-worker's closing `GROUP BY` gated behind
`--verbose`; bison sync keeps the first `cv_fetched_at` (matters for FULL
re-syncs only — the 3-day incremental never reaches the upsert branch) +
migration 100 per-table autovacuum on `bison_leads`; migration 101 rebuilds
`fn_refresh_filter_cache` without the subcategory block; migration 102 adds
**quality gates** to it; `scripts/refresh-filter-cache.mjs` (last step of
`client-sync`, ≥20 h gate on the OLDEST row) restores the dropdown refresh.

⚠ **Lesson from the first refresh (2026-09-17 13:18 UTC):** running the
July-era function against September data pushed **13,156 "states"** into a
chip that renders its whole list locally — phone numbers, street addresses, a
JSON blob, "Калифорния", sales questions — because `leads.state`/`city` now
carry raw Bison custom-variable text and the function had no filter. Caught by
the adversarial review ~40 minutes later, fixed by 102: state restricted to
`geo_admin1` names/codes (**124** options, 98.2% of leads), city ≥5 leads / no
digits / 2–60 chars (**10,296**, 99.5%), title ≥3 leads / ≤120 chars
(**21,921**). The script now refreshes inside a transaction and **rolls back**
if state > 200, city > 20,000 or title > 100,000. Rare values still work by
typing (City/Title chips search the live column). Apply function migrations
BEFORE running `--force`, and never trust a cache refresh you have not sampled.

⚠ **One lead's title silently broke the refresh for days (2026-09-18 → 19).**
The Title branch parsed every title matching `'^\s*\['` as a JSON array
(`title::jsonb`). An upload brought **`[Interim] Chief Operations Officer`**,
and from that moment every daily refresh died with `invalid input syntax for
type json` — no alert, dropdowns just stopped updating; found only because
migration 112 made me run the job end to end. The table holds **zero** valid
JSON-array titles, so the branch was dead code whose only effect was to crash.
Migration 113 guards it with `IS JSON ARRAY` (PG16+), matching what
`fn_sync_lead_job_titles` already did (parse, catch, fall back to plain text).
Lesson: a cron whose only failure signal is its own exit code is invisible —
when a refresh job starts failing, nothing in the UI says the data is stale.

⚠ **One read of leads, once a day (2026-12-21, migration 170).** On
2026-12-18 21:05 UTC the refresh hit its 600 s `SET LOCAL`: its eleven
`INSERT`s each scanned leads (title, state and city twice), ~2.77M blocks
(~22 GB) a call, mean 143 s and max 580 s once the disk sat at its IOPS cap.
The ≥20 h age gate then retried it at **every** 6-hourly firing, each retry
reading for ten minutes before it rolled back. Migration 170 builds every
(column, trimmed value, count) in ONE scan into a temp table and the eleven
rows from that (one Seq Scan of the 7.4 GB heap; `test-filter-cache.mjs`
proves the lists identical to 113's), and the script refreshes only in a daily
06:00–09:00 UTC window (one firing): a failure waits a day instead of
re-reading every 6 hours. `--force` still runs it at any hour.
The same day, location-worker's pass 1 (2-letter codes) and pass 1b (full
names) became one 5,000-lead walk of `idx_leads_location_pending`: ~142k of
the ~194k open leads hold state text naming no state and stay open by design,
so a pass whose kind had run out read the whole open set in ONE statement
looking for its 5,000th match (max 113 s) and hit the 2-minute timeout.

Also fixed from the review: `/api/clients/availability` surfaces PostgREST
errors as 500 (supabase-js returns `{error}` instead of throwing) and treats a
NULL `total_available` as "no popup" (`Number(null)` is 0). Known, accepted:
for the 13 `require_location=false` clients the precomputed number is the
state-filtered total (UJ 767 vs ~209k live) — none is below the 250 popup
threshold today; `?fresh=1` for those clients exceeds its 30 s cap.

**Still open, in recommended order** (the reviewers' corrections applied):
1. Leads filter path: ONE materialized scan feeding both rows and count, plus
   cancelling superseded requests — measured 20.7 s → ~11 s for the heaviest
   clients. Do NOT add the proposed 8 s count cap: it would replace exact totals
   with planner estimates (wrong header, pagination, select-all/export/delete counts).
   **Partly done 2026-10-21:** rows and total are separate requests, the total
   is not re-run on page/sort, superseded requests are aborted in the browser
   (not yet in Postgres). The single shared scan is still open.
2. location-worker stages 2–3: index-driven pass 2/3 and draining the 142k
   junk-state cohort. The proposed `'unrecognized'` status **violates the live
   `leads_location_status_check` constraint** — needs a constraint change and a
   design decision, not a quick edit.
3. coverage refresh: skip clients whose targeting is unchanged; one nightly
   full run. (Not adversarially verified.)
4. `fn_sync_companies(p_since)` incremental seeds + function-local `work_mem`. (Not verified.)
5. REINDEX: only the `leads` btrees after the enrichment backlogs drain and
   only when the I/O budget is healthy. The reviewer **rejected** reindexing
   `bison_leads`' drained partial indexes: ~53 GB of reads to reclaim 0.9 GB.
6. 759 MB of `leads` indexes cover columns that are 100% NULL
   (`annual_revenue`, `company_size`, `general_industry`, `job_title_normalized`,
   `seniority`) — product decision: drop, or rebuild as partial.
7. Region: measure the Railway→Supabase RTT from inside the container before
   spending on a move; free mitigations first (verify the session JWT locally
   instead of `auth.getUser()` per request, dedupe the double client-tags fetch).
   **Done 2026-11-21:** the double client-tags fetch is gone. Every dropdown reads
   one cached list, prefetched when the app loads, and the route reads with one
   statement (see "The client list"). Not taken: verifying the session JWT locally
   (`getClaims`) instead of `auth.getUser()`; the route's Server-Timing `auth` part
   shows what that would save.

## Clay tab and AI Ark tab (migrations 122, 123)

Two manager-only tabs, applied to production 2026-10-31. Only "Add to the database"
(below) writes `leads`.

- **Clay tab** (`/leads/clay`): a client's Clay tables rebuilt as generic
  `enrich_tables` / `enrich_columns` / `enrich_rows` / `enrich_cells`. Column
  definitions (Clay's formulas, waterfalls, run conditions, verbatim) are loaded
  with `node scripts/enrich-seed-table.mjs <spec.json>`; specs hold a client's
  exclusion lists and prompts, so they live in the git-ignored `enrich-specs/`,
  never in this public repo. A hand-seeded table takes rows from a CSV only. A
  client's Google Maps places come from the GMaps Scraper app through the
  client's own inbound URL into its Companies (pipeline) table (see "Inbound
  URLs (migration 129)"). The no-email rows of a client's uploads go to its People
  (pipeline) table, held (see "Upload no-email rows (migration 130)"), and so, once
  the client is on People runs, do the people its AI Ark tab pulls bought with no
  email (see "People with no email go to the email finders" below). No AI Ark tab pull
  starts on the Clay tab (2026-12-12): the AI Ark tab's pulls start there and their rows land
  here; old `?pull=` links redirect there (see "Pulls on the AI Ark tab" under "LinkedIn
  sources"). The one exception is the one pull's AI Ark company search (below), a stage of
  a client run. The Clay tab's "AI Ark runs" tab still lists each people pull's own table. Clay's own
  search (migration 158) starts here as two sheets: **Find Companies from LinkedIn
  (Clay)**, from the "Find companies (Clay)" button on a client's Companies (pipeline)
  table, and **Find People from LinkedIn (Clay)**, from the "Find people (Clay)" button
  on its People (pipeline) table; both also from its "no tables yet" view or
  `?client=TAG&clay=companies|people` (see "LinkedIn pulls on Clay's search"). Find
  People's sheet asks who to look for: people in the client's places (run 1, the
  default) or people at its companies with no good lead yet (run 2, since 2026-12-15).
  Since 2026-12-17 **the one pull** sits beside them: a **Pull** button at the top of the
  tab (also in both "no tables yet" views, and `?client=TAG&clay=pull`) opens one section
  with one size and one click for AI Ark's and Clay's company searches, then Clay's run 1,
  then run 2, the **Maps pull** beside its button, and every pull of the client below (see
  "The one pull on the Clay tab, and the Maps pull"). The two Find sheets stay as they were.
- **AI Ark tab** (`/leads/ai-ark`): once a client is picked, three sections
  (`?section=`, `src/lib/aiark/sections.ts`, since 2026-12-12): **Pull people** (this
  bullet, the default), **Pull companies** and **Find people** (see "Pulls on the AI Ark
  tab" under "LinkedIn sources"). Pull people: pick a client, see what AI Ark will be asked
  (locations and exclusion terms from `client_targeting`, job titles / seniority /
  company size from `client_people_filters`, else, since P3, the client's Clay lists while
  it is on "Clay lists in AI Ark searches", else the standard lists: see "One list order: the
  Clay lists in AI Ark searches (P3)"), count (People Preview, 1 credit a
  search), then pull. Each pull is an `aiark_runs` row and its own Clay-tab table
  (kind `ai_ark`), where every person gets an Outcome ("Ready to add", "No email",
  "Outside the client's area" …). `aiark_people` keeps single runs from buying
  anyone twice and keeps the newest 100,000 out of export jobs (AI Ark exclusion
  lists); past that an export can pay again for someone, written as "Bought
  before". While an export job is unread, no other run of its mode buys. A person
  whose Export Single answer never arrived stays unregistered, though AI Ark may
  have charged for them. A pull has no balance floor of its own, except one a client
  run started (`filters.client_run`, P4): before each slice it reads AI Ark's balance
  (free) and stops under the new-lead batches' `min_balance` (10,000 as seeded) with
  the reason, before any paid call (`runs.mjs`, see "Client runs, step 2"). The one pull
  went to the Clay tab (2026-12-17), and this tab keeps all of the above: its client rules,
  People filters, its three sections, Pull companies' Count matches (`POST
  /api/companies/count`) and their routes (see "What stays where" under "The one pull on the
  Clay tab, and the Maps pull").
- **Every match in parts, faster reading, pull rows first (2026-11-25, no migration).**
  An export pull may ask for up to 200,000 people (`SERIES_MAX`, start-run.mjs); one
  at a time stays at 10,000. One run still holds at most 10,000 (`PART_MAX`, one
  export job; the `size_requested` CHECK is unchanged), so a bigger export pull is a
  chain of parts, each an ordinary run tied by `progress.series` = `{ id, part, total,
  before }`. The finish of a part that bought its whole size queues the next part in
  the same transaction (`finishAndQueue` in runs.mjs, under the client's run lock):
  the same searches from the location group reached; its first job starts from the
  freshest set of exclusion lists (the part before's), so it pays a list only for the
  people just bought. A
  cancel, stop, error, "No more matches" or another pull of the client ends the
  chain. Each part is checked, added and handed to the email finders like any
  finished run. `AIARK_PART_MAX` shrinks parts for tests only. An export job's pages
  are written with one statement per page (`writePage`, same guarantees as a
  person's write; a value Postgres refuses sends that page through `writePerson`).
  The worker claims rows of `ai_ark` tables before any other row, oldest first, then
  the email checks (rows of `inboxes` tables, the General inboxes), then the rest
  (`scripts/lib/enrich/claim.mjs`): on 11-24 a 10,000-person pull's checks waited
  2.5 hours behind People rows' email searches, and on 11-25 a scrape's 1,539 email
  checks waited behind its company backlog, so its leads came out only at the end.
  Among the email checks and among the rest, the free slots go to the tables with due
  rows in fair turns (2026-11-26): each table's oldest due rows, at most
  ceil(slots left / those tables) a table in a pass, the slots still free round again,
  every pass in one statement per part, so one client's backlog never holds up
  another's (on 11-25 one client's company rows waited about 2 hours behind another
  client's scrape). A turn reads its table's queue on `enrich_rows_table_queue_idx`
  (migration 142, `CREATE INDEX CONCURRENTLY`: run it alone in the SQL editor); without
  it the claim takes the same rows, only slower. The count also answers `bought` (the
  `aiark_people` rows of the client's own runs of that mode) and `aboutNew` (total
  less bought), null for a count of some places or when the database is slow; the
  tab offers "All new" from it. Measured before the change (two 10,000-person pulls,
  11-24): about 18 minutes for AI Ark to prepare an export and 38 minutes to read it in.
- **Rolling exclusion lists (2026-12-08, no migration).** Every export job asks AI Ark
  to leave out the newest 100,000 registry people: 10 lists of 10,000, 50 new lists a
  day, each gone after 24 h (`LIST_BUDGET` 45, shared with company pulls and LinkedIn
  people runs). The old `buildLists` made all 10 again whenever a job had bought anyone,
  so past ~90,000 held people every job cost 10 lists and ~4 jobs a day ran (2026-12-07:
  a 29,199 pull stopped at 21,888, 40 lists for 4 jobs). Now `progress.list_set` keeps
  the lists as slots of key ranges over `(pulled_at, person_id)` (planned by
  `scripts/lib/aiark/list-set.mjs`, applied by `roll` in runs.mjs): before a job every
  range is recounted in one statement, people past the newest 100,000 come off the
  oldest ranges, the new people go where there is room, and only changed slots are made
  again: 1 list a job, 2 when the new people span two slots, and still exactly the
  newest 100,000 (test-aiark B10b checks the lists' ids against the registry at full
  size). The set is shared: a run starts from the freshest whole set any run of its mode
  holds (`bestSet`), so a new pull, another client or the next part pays only for the
  people bought since. A list past 23 h is refreshed when the budget allows; past 24 h it
  is made again. A set is made from scratch (`rebuild`: `progress.list_build`, list by
  list, resumable, the old lists kept until the new ones leave out as many) only when
  there is none or the registry changed under it. A person registered inside a full slot
  forces that (10 lists once): a D43 adoption keeps its old `pulled_at` (none on
  production as of 12-07). Lists from before sets (no `list_set`) are never rolled, so
  the first job after the deploy makes 10.
- **Company size N/A (2026-12-10, migration 149).** AI Ark's size filter takes ranges
  only (`employeeSize` is `RANGE`; revenue and founded year have ALL/NONE, size has
  not), so a search with size bands leaves out every company whose size AI Ark doesn't
  know. The tab's N/A chip (`client_people_filters.employee_size_unknown`, off by
  default, only beside at least one band) sends the client's people searches with no
  `employeeSize` (`accountFilters(..., sizeUnknown)`); the run keeps the bands in
  `filters.people` (`sizeBandsOfRun`), and the worker checks every person against them
  (`sizeCheck` in `scripts/lib/aiark/client.mjs`, the either-headcount-or-band rule
  company pulls use): a known size outside the bands, or no company at all, fills the
  hidden `size_check` input and the Outcome says "Outside the company size" / "No
  company" (after the area, before the rules: never added, never sent to the finders).
  An export job pays for those people (0.5, 1 with an email); a one-at-a-time pull
  skips them before buying from the Preview's company size (`progress.size_skipped`),
  free registry copies included. Counts include every size. Company pulls keep the
  ranges (`buildCompanyRequests` never passes the flag). A live N/A pull starts only
  when the worker's heartbeat says `aiark.size_check`: an older worker would add
  everyone. Measured 2026-12-04 on one client (AI Ark's raw counts): 34,691 in
  8–6,800; 168,989 with no size filter, of which ~106k size unknown and ~28k a known
  size outside the bands.
- **Standard filters for cleaning clients** (`scripts/lib/aiark/cleaning-filters.mjs`;
  AI Ark searches only, never the send gate, `client_targeting`, the Outcome checks
  or Clay tables): the owner's final lists, overlaps included (2026-11-03). A client
  whose `client_tags.client_type` is `Cleaning` searches on 287 titles for the person's
  main job (`experience.latest`, not `current`, which also matches side roles) with
  265 left out (WORD; an exclusion always wins), 8–6,800 employees, 13 industries
  left out (STRICT, exact catalog values), company types `GOVERNMENT_AGENCY` and
  `SELF_EMPLOYED` left out, and 76 keywords left out for companies (NAME, INDUSTRY,
  DESCRIPTION) and people (HEADLINE, SUMMARY). Its onboarding-sheet exclusion terms
  (`client_targeting.exclude_terms`, synced every 6 hours) are added to the company
  keywords as the limit below allows, broadest first; the rest are re-checked by
  the Outcome after the pull, when the person is already paid for. Titles, size and
  industries are defaults: a pull with nothing saved uses them, and a client's
  saved filters replace them (since P3 a client on "Clay lists in AI Ark searches" with
  Clay lists uses those before these: see "One list order: the Clay lists in AI Ark searches
  (P3)"). Keywords and company types always apply. AI Ark's size
  filter takes ranges only, so the brief's "plus unknown size" can't be sent.
- **The built-in competitors list in AI Ark searches** (`scripts/lib/aiark/competitors.mjs`,
  2026-11-21, no migration). Every AI Ark search that sends the standard keywords also
  leaves out the Lists page's built-in "Janitorial & facility-service competitors"
  (`custom_lists`, kind `competitors`, `built_in`, seeded by 069): the AI Ark tab's counts
  and pulls and the Companies tab's AI Ark company pulls of a client whose type is exactly
  `Cleaning` (the weekly top-up's pulls included; "Canada Cleaning" gets neither, as
  before), and every client's LinkedIn searches. The Companies tab's people runs (by
  company id) are unchanged: their companies come from the company pulls.
  - **Company keywords only.** The list's terms are keywords, not AI Ark industry names:
    they go with the standard keywords on a company's name, industry and description
    (whole words). "Leave out industries" stays exact catalog names, and the people
    keywords (headline, summary) stay the 76 standard ones: "building maintenance" there
    would drop the facility managers the job titles look for.
  - **Read at run time** (`readCompetitors`: the built-in row of kind competitors, the one
    with that name first): the setup, count and runs routes of both tabs, the run start
    (`competitorsOf` in start-run.mjs, which the topup-worker shares) and the LinkedIn
    resolver (`linkedinSettingsFor`, `previewView`) read it, so an edit applies to the next
    plan, count or pull. No version check covers it (no 409 for a list edit). With no such
    row the 069 seed (21 terms) is used and the plan's notes say so; a row with no usable
    term leaves nothing out, and says so. Terms are trimmed, at most 120 characters, once
    each (case aside), and deduplicated against the standard keywords and the client's own.
  - **Room in the search** (`accountFilters` in filters.mjs: 1,900 bytes and 300 values):
    (1) the standard keywords, always; (2) the list, in its own order, each term while it
    fits; (3) the client's own terms, broadest first, until one doesn't fit (as before). A
    phrase that covers listed ones takes the place of the first group it covers (a sheet
    term "cleaning" stands for "cleaning company"; the list's "carpet cleaning" for the
    standard "carpet cleaning company"). With the list as it stood on 2026-11-21 (29 terms,
    22 of them new beside the standard 76) every search holds all 98 as 83 phrases in 1,634
    bytes, leaving 266 bytes for the client's own terms (583 before). The client's own first
    was weighed and not chosen: on the local copy of the rules the median cleaning client
    has 87 own terms, so standard keywords would leave the search for about three cleaning
    clients in four, and an export job pays for every person it returns. The client's own terms are
    still checked after every pull the stricter way (the client term rule in the name and
    industry: a term of 6 characters or more anywhere, a shorter one as a whole word), and
    after a keeping pull as whole words too, as the search would have matched them.
  - **Every term is checked after the pull.** A pull of a cleaning client keeps its keywords
    in `filters.keywords` (`keywordsRecord`: `union`, `sent`, `checked_after`, `in_search`,
    the counts, and `list` with its name, `from` database or fallback, id, `updated_at`,
    `terms` and `added`); a LinkedIn search keeps them in `filters.linkedin.keywords`, now
    with `list`. A one-at-a-time pull (`sliceSingle`, the weekly top-up's strategy) checks
    every kept keyword as whole words (`companyKeywordHit`) on what each Preview person's
    company shows, before buying the person's email, and skips a match: not bought, not
    registered, counted in `progress.keyword_skipped` (the run's line says "N at a company
    holding an excluded keyword, not bought"). **Since 2026-12-11 it also checks the
    database before buying:** everyone on a Preview page who could still be bought goes
    through the People runs' own `lead_lookup` (first name, masked last name, company; a
    Preview has no email or domain), 4 at a time, before the buy loop. Someone the database
    holds, has bounced or must never contact is not bought and not registered (a later page
    or run meets them again and checks again), counted in `progress.db_skipped` (the run's
    line says "N already in our database, not bought"). A failed check throws before
    anything is bought, so the run backs off. Export jobs are not covered: AI Ark charges a
    job when it is posted, before anyone in it is seen. `client_exclusions` checks every row a
    keeping pull wrote (the AI Ark tab run's own table; a Companies table row of an AI Ark
    company pull, bought or copied free; not a People table, whose people were checked in
    their pull's table) against the kept union (`pullKeywordsOf`: the row's source, its
    `meta.run_id`, that pull's `filters.keywords.union`, cached per source): a
    match is "Excluded by the client's rules" with the keyword in the cell. An export job's
    people are paid for when it returns them, so a keyword its search could not hold costs
    their credit. Pulls made before this change keep nothing and are judged as before.
  - **Where it shows:** the AI Ark tab, under "Leave out industries" (the list's name, its
    term count, a link to the Lists page; the Leads page's Lists chip applies the same list
    to lead filters), and in "What AI Ark will be asked" (how many terms the list adds, and
    how many are checked after the pull); the LinkedIn settings card's standard filters;
    the Lists page's editor of the built-in list.
  - **Tests:** stop the worker, then `node --env-file=.env.local scripts/test-competitors.mjs`
    (local database only; made-up `NKTEST_` clients and terms, removed at the end; the
    built-in list is only changed inside transactions that are rolled back).
- ⚠ **AI Ark refuses a request as too large at a limit its docs don't state**
  (`request size must less or equal to {0,number} bytes`, 400, nothing charged).
  Bytes alone don't decide it: live 2026-11-05 it took 9,905 bytes and refused 8,502.
  Sources and places seem to weigh more; 116 company keywords on all 5 sources were
  refused with fewer titles and places than the same list on 3 sources. An empty
  search still costs its credit. So `buildRequests` keeps every list within what it
  held in a request AI Ark accepted (`TITLES_BYTES` and friends), and splits titles
  and places across searches: median client 2 searches, largest 20, each one credit
  on a count. WORD phrases a shorter listed phrase already covers are dropped from
  the request (`condensePhrases`: 287 titles go out as 153, 265 as 180), which
  changes nobody's match. Those are the only sizes tested live; a refusal is free.
- **Where a pull's people go** (`scripts/lib/aiark/add.mjs`): with an email, the
  database; with none, the pipeline. People with a usable email, inside the client's
  area, clear of its exclusions and new to the database are "Ready to add". When a
  pull has finished and its rows are all worked, the worker asks the web app to add
  them (`AIARK_AUTO_ADD_URL`, `AIARK_AUTO_ADD_KEY`, `POST /api/aiark/add/auto`). ⚠
  **Not switched on:** with those unset, and until a worker exists, nothing is added
  automatically and live Start is refused (`Pulls aren't switched on yet`). A cancelled
  pull, and anyone an add could not store, take the button. People with no email go
  to the email finders once the client is on People runs (next bullet). The finders
  need a real name and company, which only the export strategy should return (a
  Preview has a masked last name and no LinkedIn or domain, and Export Single returns
  nothing without an email), so Export job is the tab's default.
- **People with no email go to the email finders** (`scripts/lib/enrich/pull-no-email.mjs`,
  2026-11-21, no migration, the worker only). Every minute, right after the uploads'
  move, the worker copies the people whose Outcome is "No email" from finished live
  pulls (cancelled ones too) into the client's People (pipeline) table, held: keyed
  `aiark:<person id>`, `found_by` "aiark", `stage` "no_email", Source "AI Ark pull
  <day>: no email", with no company row and no email. It does so only for a client on
  People runs (`fn_enrich_people_switch_on`, the switch that also releases held upload
  rows), makes the client's tables when they are missing, and copies at most 5 chunks
  of 1,000 a minute; nothing is copied, and no table is made, for a client that is
  off. A run still being worked, or still claimed by the run engine, waits. Each pull
  row's `find_email` cell (a phase 3 column the engine never works) records where the
  person went: "Sent to the People table", "In the People table already" (another run
  bought them: that row is followed, not copied again) or "No AI Ark id" (never
  copied). One `enrich_sources` row per run and People table (kind `ai_ark`,
  `external_id` `pull:<run id>`) counts them, a deleted People row is never put back,
  and `aiark_runs.progress.no_email` tracks the copy (`copying`, `done`, or `waiting`
  for 10 minutes when the client's tables can't be made or a chunk failed). The People
  release then queues the held rows, at most 2,000 of a table in work at once, and the
  finders and Enrichley look for an address there. Right after the People release, the
  hand-back takes the People rows that finished: "Approved email" with an address
  traced to its approval (a finder's own answer, Enrichley or Reoon, as promotion
  traces it, `email-verdict.mjs`) goes back to the pull's row through `emailFound()`,
  with `email_found_source`, `email_found_status` and the People row's question; the
  pull row is worked again and the AI Ark add takes it (source "AI Ark, found by
  <finder>" or "AI Ark, approved by Enrichley", plain "AI Ark" for Reoon's approval;
  that verdict as the validation status; the question). The `find_email` cell then
  says "Found by <vendor>" (or "Approved by <vendor>") and the People row's
  `add_to_database` cell "Sent to the AI Ark pull". An approval that can't be traced
  closes the search ("People table: Approved email, approval not traced"), as does any
  other Outcome ("People table: <Outcome>"); a removed People row says "Removed from
  the People table". Rows still held, queued, running, waiting or in error are left for
  a later minute. The Clay tab's add bar says "N no email (M sent to the People
  table)", and a held row copied from a pull says so in the cell panel. Since
  2026-11-21 the Clay grid shows an AI Ark pull table's `find_email` column as built
  (before, "Not built yet"): each cell in the copy's words, green with a check when
  it starts "Found by" or "Approved by", red on an error, muted otherwise; the header
  "<n> done", or "Nothing sent yet"; the cell panel "Not sent yet" for a row with no
  cell. The `run` prop of the grid, its cells and the panel says the table is an AI
  Ark run's. ⚠ A pull row closed with "People table: No
  email (AI Ark found none)" never reopens: if that People row is queued again later
  (for example when a finder key is first set) and then finds an address, the address
  stays in the People table, and promotion does not take it either (the row has no
  company row). So set the finder keys and the vendor caps before putting a client
  on People runs. The worker's heartbeat lists `pull_no_email`. Tests:
  `scripts/test-found-emails.mjs` (see "Fit scoring", Promotion).
- **Before the pipeline, the database is checked** (`lead_lookup`,
  `scripts/lib/enrich/client-checks.mjs`). Only someone whose Outcome is "No email"
  goes to the pipeline, and that Outcome now comes last: bought before, never contact,
  bounced, already held, outside the area and excluded all come first, so no finder is
  paid for someone who would be refused. Someone with no usable email is looked for by
  13 likely addresses at the company's domain in `leads` and the Bison copy (the name
  on the row must agree, as jsmith@ may be Jane; 87% of 2,165 random leads on a company
  domain had one of these shapes), then by the same name and company in `leads`,
  whatever the case (the trigram index on `company`; a Preview's masked last name fits
  by the letters it shows). Last names are written many ways: what follows a comma or
  bracket doesn't count, and one may start with the other, word by word ("Smith" agrees
  with "Smith, CPA" and "Smith Jones"). ⚠ 38% of `leads` rows have the last name
  `(General Email)` and a company-like first name: general inboxes, never a person, so
  a bracketed last name must not count as blank. Nothing indexes a name or company in the
  Bison copy, and `leads` has almost no `person_linkedin`, so neither is used. Measured
  2026-11-05 on production with the real test people, emails hidden: all 4 of the 6
  exported people held by address were found, and the 2 new ones matched nothing. 32 of
  100 Preview people were found. About 0.1 s median beyond the network, about 0.7 s for a
  common first name at the company with the most leads, and no new index. A miss is safe:
  the finder's address gets the exact check. Someone with a usable email is still matched by that address alone, so
  the same person under a new address is added as a new lead.
- **Add to the database** (a bar above a finished live run's table on the Clay
  tab; `POST /api/aiark/add`, `src/lib/aiark/add-run.ts`, logic in
  `scripts/lib/aiark/add.mjs`): the people whose Outcome is "Ready to add" become
  leads, once each. Anyone who has since
  become a lead, reached the Email Bison copy or the never-contact list is
  skipped at once; the rest go through the Uploads page's engine
  (`importRows`, strategy `skip`, never merged) as one `upload_batches` row, so
  each add is on the Uploads page. Each lead gets the client's tag, `source` =
  `AI Ark`, `validation_status` from AI Ark's check (valid / catch_all), AI Ark's
  first and last name (a person whose address the People table found instead gets
  the source "AI Ark, found by <finder>" or "AI Ark, approved by Enrichley", that
  verdict as its validation status, NULL for Findymail and an unverified Prospeo
  answer, and the People row's question; the add's "Added" note names that source,
  2026-11-21), and the industry in `general_industry`, which
  `fn_client_eligibility_conditions` checks for exclusion terms (the Outcome
  checked the same text) and which isn't sent to Email Bison. That and
  `country` / `seniority` / `company_size` are outside the Uploads page's fields,
  so the import takes them as `ImportConfig.extraFields`. Category stays empty.
  The company description stays in the pull's table, off the lead: the send gate reads
  `specific_industry` and the Leads page's exclusion filter also `company_overview`,
  a term of 6 characters or more anywhere in the text (the client term rule, 163), so
  "housing" would catch "warehousing" and refuse or hide the lead ("pub" caught
  "public" there until 163).
  Each person's result is the run table's `add_to_database` cell: running
  (being added), done (Added, or skipped with its reason), error (not stored;
  the next add retries). The engine never works that column (phase 4). A
  batch still `processing` after 3 hours is dead and its people can be added
  again. Demo runs are refused.
- **The worker** `scripts/enrich-worker.mjs` (`npm run enrich-worker`) fills the
  Clay cells and works AI Ark runs. It runs as its own Railway service,
  `enrich-worker` (since 2026-11-12), with the no-op build command
  (`echo 'worker service: no next build'`, see "Every worker service MUST override
  the build command"), `DATABASE_URL`, and a draining time above 90 s
  (`RAILWAY_DEPLOYMENT_DRAINING_SECONDS=120`): on SIGTERM it waits for the
  AI Ark call in flight to be written, and an Export Single may take 90 s.
  ⚠ The service is **not connected to GitHub** (a project token can't connect a
  repo), so a push to main does not redeploy it: upload the code from a clean clone
  of main with `RAILWAY_TOKEN=<project token> railway up --service enrich-worker
  --environment production --detach`, or connect the repo once in the Railway
  dashboard (Source, Connect Repo).
- **The worker's speed (2026-11-26, no migration, the worker only):** a free slot is
  claimed for the moment a row finishes (a claim that took rows with slots still free
  asks again at once; `ENRICH_POLL_MS` only when nothing was claimable; it was a fixed
  250 ms). The 60-second block (stale sweep, Maps release, uploads' move, pulls' copy,
  People release, hand-back, and since 164 the duplicates' sweep at most every 5 minutes, in
  that order) and the 10-second heartbeat run beside the rows, not awaited, each with a busy
  flag, on a pool of their own (3 connections); a stopping worker waits for both, and a draining one (`ENRICH_ONCE`) exits only after a
  claim that followed the last block. A rate limit is waited out in place
  (`scripts/lib/enrich/http.mjs` `paidHttpJson`): a 429 from OpenAI (`ai_web`) or from
  Findymail, Prospeo, Anymail Finder or Enrichley that is not a billing, quota or credits
  refusal waits for `retry-after-ms`, `Retry-After`, OpenAI's "try again in 1.5s" or the
  `x-ratelimit-reset-*` of the limit used up (else 2, 4, 8 s), at most 60 s a wait, 3
  retries and 2 minutes in all, then sends the same request again; past that the row is
  tried again later as before. A 429 is not billed and takes no other vendor call of the
  day's cap; `insufficient_quota`, Prospeo's `INSUFFICIENT_CREDITS` and a 429 that reads
  as out of credits are never sent again; a send with no answer is never sent again here
  (the lost-send guard is unchanged). Each AI run record keeps OpenAI's rate-limit
  headers (`response.rate_limit`) and any waits (`response.rate_limited`, also on the
  finders' records); the heartbeat's `openai_rate_limits` holds the latest per model
  (limits and what was left: the account's token limit without OpenAI's dashboard) and
  `rate_limit_waits` the retries, time waited and calls still limited since start.
  Promotion rounds are asked every 2 minutes per client (10 before) and waiting rows
  swept every 5 minutes (hourly before). Tests: `node scripts/test-rate-limit-retry.mjs`
  (no database, no network).
- **The worker's saves: text jsonb refuses is made safe first (2026-12-11):** the engine
  makes each cell (value, display, note), run record and shared answer safe before
  anything saves it, so the row's summary and search text read the same safe values
  (`scripts/lib/enrich/jsonb.mjs`, as the intake's `wellFormed()`): a lone half of a
  UTF-16 surrogate pair becomes U+FFFD, then each NUL is dropped, in every string of the
  value, its arrays and plain objects (a formula's too: they come from its own node:vm
  context); any other object (a Date, a class instance) is saved as it is. On 12-07 and
  12-10 a web page's NUL in a run record ("unsupported Unicode escape sequence") and a
  half pair ("invalid input syntax for type json") failed rows' saves until they parked
  after 3 tries; `scripts/test-pipeline-v2.mjs` G saves both end to end, and objects a
  table's formulas build. Rows parked that way before the fix stay `error`: no sweep
  queues an `error` row again (their `last_error` starts "worker: unsupported Unicode
  escape sequence" or "worker: invalid input syntax for type json"). Queue them again by
  hand as the Run route does; "Retry rows with errors" would also force every other
  failed cell of their tables.
- **Env:** `AIARK_API_KEY` on **both** the web service (count, balance) and the
  worker (pulls); `AIARK_WEBHOOK_URL` (export runs only) also on **both** — the
  web service offers Export only when it is set, and the worker posts the jobs
  (this app's `/api/aiark/webhook` on its public HTTPS host); `AIARK_AUTO_ADD_URL` (worker) and `AIARK_AUTO_ADD_KEY` (worker and web, 32+
  characters) turn on adding finished pulls; `AIARK_RPS` (worker,
  4) and `AIARK_RPS_WEB` (1) keep one key at AI Ark's 5 a second. ⚠ **Never set
  `AIARK_DEMO` in production**: it turns on made-up demo runs that write into the
  real tables.
- **Live test 2026-11-05 (5 credits, one client):** the standard filters are accepted within
  the limits above (3,377 matches for 110 titles × 40 places). Export job: PENDING →
  DONE in 41 s, statistics, inquiries and the email block all as the client expects,
  full names, LinkedIn and company domain back. Both people had emails, so a no-email
  person from an export is still unseen. Both were already in the database. Short
  exclusions are whole-word: of 100 titles, "it" sat inside 6 and "cto" inside 9, as a
  word in none. `experience.current` means all active roles, so 15 of the 100 had a
  main title on no list (a side role matched): searches now use `experience.latest`. An
  "anywhere in the text" check on company descriptions caught 13 of the 100 on "pub" and
  "bar" inside longer words ("public", "barriers"): descriptions now match as whole words
  (1 of the same 100 is excluded now, on a job title).
- **Second live test, same day (5 more credits, same client):** `experience.latest` is
  accepted. The same request gave 2,992 matches against 3,377 with `current` (11% fewer),
  and main titles on no list fell from 15 of 100 to 1 of 100. An export job built by the
  app's code with an exclusion list was accepted and DONE in 237 s. The list was free and
  worked: none of the 4 were the 2 bought before. The job's POST answers `x-credit: -4.0`
  for 4 people, so it charges 1 a person up front. ⚠ All 4 had emails, 6 of 6 across both
  tests, so what an export returns for someone with no email, and any refund, are
  still unseen. 2 of the 4 and about 30 of 100 on the page were already in the database,
  and an export charges for them too.
- **Before the first live pull:** a small supervised pull of each strategy; Export
  Single's answer has never been read live. Storing AI Ark's data in the lead database
  was approved by the owner on 2026-11-03 (terms §6.2).
- **Tests:** stop the worker, then
  `AIARK_TEST_TAG=<cleaning client tag> node --env-file=.env.local scripts/test-aiark.mjs`
  (local database only; it refuses any other).

### Company pipeline (migration 124, the Companies tab)

Phase 1 of the Clay section restart: for any client tag, companies come from AI Ark's
Company Search into that client's template Companies table on the Clay tab, are
enriched there, and the Companies tab lists only those with a usable email. Since
migration 125 the steps are the original Clay columns (see "Pipeline v2" below).
Nothing in it writes `leads`, Email Bison or a campaign: phase 3's promotion adds the
approved emails to `leads`, behind its own switch (no fit score needed since
2026-11-20; see "Fit scoring"). Seeded **off** (`enrich_settings.company_pipeline.enabled = false`,
`tags: []`).

- **Tables (124):** `aiark_company_runs` (one row per pull, worked a slice at a time,
  cursor in `progress`, as `aiark_runs`); `aiark_companies` (the registry: every
  company any pull bought, keyed by AI Ark's id, a trimmed record with no
  technologies, funding or logo, and `place_keys` such as `US`, `US|IL`,
  `US|IL|springfield` for the head office and every office; `demo` rows never reach
  a live pull); `enrich_memory` (paid answers shared by every row, table and client);
  `enrich_companies` (one summary per template row, written by the worker; `listed`
  rows are the tab); `enrich_settings` (the switch, caps and the model per AI step).
  `enrich_tables.template` (`companies_v1`; one template table per client and kind)
  and the `registry` source kind are new too.
- **The request** (`buildCompanyRequests`, `scripts/lib/aiark/company-filters.mjs`):
  one search per group of places (950 bytes, 300 values each; New York City under all its
  names and its boroughs', The Bronx under both: see "New York, the Bronx and accents"), with the excluded
  places and the same company filters people searches send (`accountFilters()` in
  `filters.mjs`: saved size bands and industries, or a cleaning client's defaults;
  cleaning company types; the exclusion terms as company keywords, 1,900 bytes).
  No titles. Blockers: no rules, no places, more than 50 searches. AI Ark matches
  a company on ANY office, and "City, State" is undocumented, so each row re-checks
  its offices (`client_office`).
- **A pull** (`scripts/lib/aiark/company-runs.mjs`, worked by the enrich-worker's AI
  Ark loop, taking turns with people slices on the one client and throttle): each
  slice (1) copies up to 1,000 registry companies with an office in the client's
  places that pass the pull's company filters (free, they count toward the size),
  or (2) makes AI Ark exclusion lists (`company_id`, free) of the registry companies
  in the client's places and of those its pulls bought, newest first, or (3) buys
  one page (0.1 credit a company; rows, cells, registry, counters and cursor in one
  statement, counted once per page id). ⚠ **The 50 lists a day are shared with
  people runs** (`listsMadeToday()` reads both run tables; 45 used at most). At
  10,000 records a search makes its lists again and starts over, or with no list
  budget moves on and records the cap. Company Search is retried only on a 429; a
  page whose answer was lost may have been charged, so it counts against the brake
  at full price, and 3 in a row stop the pull. Brake: `ceil(size × 0.125) +
  searches + 2` credits, checked before each page. 401/403 and 400 end in an error,
  402 stops. Past the lists (over 100,000 ids, or no budget) a company can be paid
  again: written once, marked in its `pulled_before` cell (the column the grid shows as
  "Paid for again" since 2026-12-12; "Bought before" until then), counted in `bought_before`.
- **Every match, in parts (2026-12-12, no migration).** A pull may ask for up to
  100,000 companies (`COMPANY_SERIES_MAX`, company-runs.mjs: AI Ark's lists leave out
  at most 100,000 a search). One pull row still holds at most 10,000 (the
  `size_requested` CHECK is unchanged), and `max_pull_size` ("Largest pull") is now the
  size of one part: a bigger pull starts as part 1 of a chain of ordinary pulls tied by
  `progress.series` = `{ id, part, total, before, spent, part_size }`, the part size
  fixed when the pull starts (`seriesStart`), so a settings change never resizes a pull
  going. When a part has pulled its whole size (done, no stop reason), its finish
  queues the next part in the same transaction (`finishAndQueue`), under the client's
  pull lock taken first (`aiark-company-run:<tag>`, the lock the start route and the
  cancel take), the next part's rows in a savepoint (a failure there keeps the finish
  and says "The next part could not be queued: …"). The next part has the same table,
  filters (copy, keywords, `filters.linkedin`) and searches, nothing planned again; it
  starts from the search and offset reached, with the lists while AI Ark still has them
  (else from offset 0), and never carries `lists_log` (counted once) or the copy cursor:
  each part redoes its free registry copy (`copy_after` is the last company looked at,
  not the last copied; `NOT EXISTS` keeps the redo safe, but every part rescans the
  registry companies in the places that fail the client's filters, so raise Largest
  pull to 10,000 before a big pull). Each part's sources say "· part N" and carry the
  series in `meta`. What ends a chain, its reason on the finished part's
  `stop_reason`: a cancel, a stop (brake, balance, lost answers, 402), an error, no
  search left ("No more matches" or the cap text), company pulls off or the client off
  their list (a LinkedIn pull also needs the LinkedIn switch), AI Ark's balance read at
  the finish under `min_balance` (a balance it could not read stops nothing: every page
  reads it again), or another pull of the client. A part that would search from the top
  (its lists gone, or lists that leave out less) while today's list budget can't leave
  out what is held stops rather than pay again ("Not enough exclusion lists were left
  today …"), as export pulls do. The cancel route cancels every queued or running part
  of the chain, whichever part's id it gets (one that just finished too), under the same
  lock, so no part starts after a cancel; it answers the ids. The pull route refuses a
  pull in parts (409) while the worker running lacks `company_parts`, so either deploy
  order is safe (a worker without it would end the pull after part 1). The panel shows
  the whole pull's credits, the part count and size, each part's brake and the sum of
  the brakes, and warns when the balance less `min_balance` is under the estimate;
  "All matches" (or "First 100,000 of N" over the cap) once a count is on screen; each
  Pulls row says "Part P of about M" and the totals across the parts. Unchanged by
  parts: a company with offices in two place groups can be bought once per search, and
  a Google Maps row and an AI Ark row of the same business are not matched. Deploy: push
  to main (the web app), then upload the enrich-worker from a clean clone of main, check
  its heartbeat lists `company_parts`, then raise Largest pull to 10,000 on the settings
  sheet.
- **The start is shared (2026-12-12, client runs step 1).** `POST /api/companies/runs`
  keeps the session, the request's shape, the modes this server can start, the count
  rule, the versions the page sends, the answer and the audit line; every check after
  that and the pull itself are `startCompanyPull()` in
  `scripts/lib/aiark/start-company-pull.mjs`, which the enrichment worker will call
  for a client run's company steps (as `start-run.mjs` is shared for the AI Ark tab):
  the client's pull lock, company pulls on and the client listed (and the LinkedIn
  switch for a LinkedIn pull), one pull per client, the worker online with
  `company_runs`, `pipeline_v2`, `linkedin_sources` and `company_parts` as needed, no
  `companies_v1` table, the originals loaded, the client, the versions (skipped when
  the caller passes none: the worker reads the current rows), the plan's blockers,
  then `createCompanyRun`. A refusal is `{ status, error, code }` in the route's own
  words (`changed: true` only for a changed version); the route reads the worker
  through `workerState()` as before. The tab's `companyFiltersFor()` calls the start's
  `companyPullFilters()`, and the LinkedIn refusal words are
  `scripts/lib/aiark/linkedin-refusals.mjs`'s, which `switchRefusal()` and
  `changedText()` in `src/lib/linkedin/server.ts` return, so the tab, its count and
  the pull never differ. The start keeps P3's one list order: an AI Ark pull's
  company filters are `companyPullFilters(saved, type, { clay })` with the client's
  company Clay lists while it is on "Clay lists in AI Ark searches"
  (`aiArkClayLists()`), the filters' version it checks is that of the lists in use
  (`clay:<version>` on the Clay lists), and the pull keeps `defaults_from: "clay"`.
- **The template** is `companies_v2` since migration 125 (see "Pipeline v2"): phase 1's
  own office, rules and database checks (`client_office`, `client_exclusions`,
  `held_general_email`: 14 role addresses at the domain, then general-inbox leads at
  the same company, city and state, through `idx_leads_company_norm`, then since 171 a
  lead another row at the same website in the same town found (the next bullet); never
  contact stops the company, a bounced address is searched past) are kept as they were, and
  every other step is an original Clay column. Phase 1's own template (`companies_v1`),
  its prompts, `pick_emails`, `verify_emails` and `email_checks_per_company` are gone; a
  client that still has a `companies_v1` table can't pull (D24) and its rows are never
  worked. A template change reaches a client's tables on its next pull
  (`ensurePipelineTables()` upserts the columns by key and prunes the ones a template no
  longer has); rows already worked are not re-run.
- **Held inbox at the same website in the same town (migration 171, 2026-12-21,
  `scripts/lib/enrich/same-site-inboxes.mjs`).** `held_general_email`'s third lookup,
  last, and only while the role addresses and the same-company leads hold nothing
  usable and nothing never-contact (nothing, or only bounced addresses), so a row held
  today keeps its address. It reads the general emails of other Companies rows (any
  client's, never the row itself) whose summary has this row's domain and the same
  city and state (trimmed, any case; the state as a code or its name). One that is a
  lead off the never-contact list holds the row (`matched_on` "general inbox at the
  same website in this town": C#31 and C#32 are not paid for), or is searched past and
  excluded when it bounced. Option B: a never-contact address found this way is not
  counted, so this lookup never sets `never_contact`, the only part of `held_email`
  the people side reads (C#13, `held_people`, `people_at_company`, C#41, C#48, C#56);
  its General row's own check still stops it if C#31 or C#32 find it. An address only
  in the Email Bison copy is not a lead, and does not count. The address the row found
  itself never counts, however many other rows carry it (reviews R1, R1b, R1c and R1d,
  2026-12-22): its own summary's general email unless that summary was found by the
  database, held or not; every address its own general contacts carry
  (`enrich_contacts`, kind `general`: those listed under it, its duplicates' too, and
  those found under it but listed under its own row, C6's `moved_from`) unless the
  database supplied it (`found_by` `database`); and every address its own C#34 cell
  lists (`enrich_cells`, key `extract_urls_and_emails_from_text`, `{ urlsAndEmails:
  [{ type, value, found_in }] }`) unless the database supplied it (`found_in`
  `database`; no cell, or a value of another shape, lists nothing). C#36 copies an
  item's `found_in` to its General row, a contact's `found_by` is its General row's
  `found_in`, and `relist()` writes the summary's `general_email` and `found_by` from
  one of them (the first usable general one): C#34 says `database` only for the
  address C#30 gave it, `held_email`'s; any other finder (`claygent_1`, `claygent_2`,
  `aiark`, `facebook`), or none, is the row's own. Held is no sign of the database: a
  contact, and so a summary, is held too when the row's own search found an address
  that was already a lead, or in the Email Bison copy, by the time its General row
  checked it. Nor is the summary's address the only one the row found: a search can
  find several, and the summary names one. Nor is every address it found a contact:
  C#36 writes at most `company_pipeline.inboxes_per_company` of C#34's addresses as
  General rows (the rest are only counted), and a General row has no contact until it
  is worked; C#34's cell lists them all, and the pass that writes a General row saves
  that cell with it (the worker before the write), so the row's next pass reads the
  address whether that row is worked or not. Each is read only while an address is
  left to ask about (the summary by its primary key, then the contacts through
  `enrich_contacts_company_idx` and `enrich_contacts_moved_from_idx`, a handful of
  rows, then the C#34 cell by its primary key), and the addresses are dropped after
  the read (never in it, which keeps its bound). Without that, row H held this way by
  row G's find carries the address in its summary (and so does a row that found one
  of G's other addresses itself), and G's next pass (people runs and Run 2 asks queue
  done rows again) would be held by its own find through H's copy: C#31 and C#32
  skipped, the search's cell lost, its outcome rewritten. H's contact and C#34 item
  for that address were found by the database, so they are kept and H's own passes
  stay held; the note says "(one is this row's own general email, not counted)" when
  one is dropped, "(N are this row's own general emails, not counted)" for more. What
  none of the three names still counts: the address the Facebook steps accepted (C8),
  from the pass that writes its General row (C#36's second compile, from
  `facebook_email`, not C#34) until that row is worked; an address only an earlier
  pass's C#34 listed, once a later pass rewrote the cell (another answer; a held pass,
  which lists the held address alone; a failed or waiting search, which lists none)
  and while no contact carries it (one past the cap never does, another once its
  General row is worked); and the addresses a pass wrote after losing its row to
  another worker (whose cells it no longer saves), until their General rows are
  worked or a later pass's C#34 lists them. The domain is the row's input domain,
  met against the summaries' (`use_domain` first): the step runs before the website
  chain, which waits on it through `safe_to_run`, so no template input changed. Only
  a site `siteProblem(domain, keyLists)` passes is looked up (never free mail, a fit
  exclusion, a shared site, a directory, a builder or a link page; none while the
  shared sites are not loaded). The read goes through
  `enrich_companies_site_town_general_idx` (171: `domain`, `lower(btrim(city))`,
  `upper(btrim(state))`, where `general_email` is set) and stops at 25 rows, and runs
  only while that index is valid and ready (`pg_index`, asked again every 5 minutes).
  Any failure of the lookup (the lists, the index check, the read, the row's own
  summary, contacts or C#34 cell, the addresses' lookup) is caught: `held_email` keeps
  the other two lookups' answer, with "domain lookup skipped: <why>" in its note,
  never an error (strict mode would carry one into `never_contact` and the people
  side). Deploy: 171 alone in the SQL editor and checked (`indisvalid` and
  `indisready`), then the push, then the enrich-worker upload.
  Back-out: the code first (a push and an upload), then
  `DROP INDEX CONCURRENTLY IF EXISTS enrich_companies_site_town_general_idx;` alone (the
  index dropped first, a worker reads without it for up to 5 minutes).
  `test-companies.mjs` C3b checks it, with 171 applied in the test and removed after
  (`scripts/fixtures/migration-171.mjs`).
- ⚠ **Template tables are strict** (`engine.mjs`): a formula, waterfall step, run
  condition or action input that reads a failed cell errors, and one that reads a
  cell waiting on a key waits, so no paid step runs on a guess (a missing Reoon key
  must not make the second email search read "nothing usable" and pay). Other tables
  keep the old rule (only formulas react, to errors); `test-aiark.mjs` C5 checks it.
- **Shared memory:** an action column with `config.memory` and an input
  `memory_key` reuses any row's, table's or client's answer ("Reused: found for TAG
  on DATE", no provider call, no run record). A compiled AI column remembers by its
  model and its rendered prompt (`<setting>_v1`; a key over 200 characters is stored as
  its sha256), so two rows share a paid answer only when the same question goes to the
  same model; Reoon by address (`reoon_v1`). Kept 365 days (C#24, P#27), 90 (the
  others), 30 (nothing found).
- **Settings** (`scripts/lib/enrich/settings.mjs`, read every 30 s by the worker and
  fresh by the routes; every value checked as it is read, the defaults the seeded
  values): the switches and their client lists, the model, reasoning effort and most
  searches for each AI step (`config.model_setting`), so a model is swapped with no
  deploy and no answer already held is paid for again (the cell hash holds the
  setting's name, not the model). A missing model is an error, never a fallback.
- **Keys:** `OPENAI_API_KEY` on the worker (the AI columns); `ENRICH_REOON_API_KEY`,
  the pipeline's Reoon key. In production it is the same account as the validation
  worker's `REOON_API_KEY` (chosen 2026-11-13), so the two share that account's daily
  credits; the validation worker leaves `VALIDATION_DAILY_RESERVE` (2,000 by default)
  for other users of the key, and the pipeline takes at most its own share a UTC day
  (`spend_caps.reoon_checks_per_day`, 1,500). Like the validation worker, it spends
  daily credits only (the balance read again when over a minute old): nothing is
  checked while the account holds any instant credit or has no daily credits left,
  and the cell waits (the row 'waiting'). Without the key, a final rejection already
  in `email_validations` is still reused. `ENRICH_REOON_THREADS` (4, at most 5). Every
  5 minutes (hourly before 2026-11-26) the worker queues waiting template rows again, in
  pages, each only when what made it wait has cleared (`requeueWaitingTemplateRows()`), and the rows whose finder
  or Enrichley steps were skipped for a key it now holds (`requeueRowsForHeldKeys()`).
  The heartbeat carries `capabilities: ["company_runs", "pipeline_v2", "people_runs",
  "fit_scoring", "company_parts"]` (each route refuses a worker without the one it
  needs; `company_parts` since 2026-12-12: it queues each next part of a pull in
  parts), the last Reoon balance read, the originals loaded, today's spend, which
  optional keys are held, and the fit loop's state. Since 129 it also offers `held_release` (it releases held Maps
  places) and since 130 `upload_people` (it copies an upload's no-email rows and
  releases held People rows), with `info.upload_people.found_auto` (it asks for found
  emails to be added by itself); the Clay tab and the Uploads page warn while the
  worker running lacks them. Since 2026-11-21 it also lists `pull_no_email` (it copies
  AI Ark pulls' people with no email into People tables and hands found addresses
  back); the heartbeat has no new info field for it. Since 164 it also lists
  `company_records` (the "Duplicate of" step, its gate and its sweep) and `general_search`
  (the 3-month general email rule), since the street rule (C6 option B, 2026-12-18)
  `company_records_street`, and since its website refinement (2026-12-19)
  `company_records_site`; the recompile and the backfill of those sections refuse their
  writes until every worker lists the first three (the recompile C8's `facebook_emails` too,
  the backfill `company_records_site` too), and
  the seed until every worker lists `general_search` ("C6 and C7: what writes what, the bulk
  write limit and the deploy order", its worker check).
- **The pull** (the AI Ark tab's **Pull companies** since 2026-12-12; a sheet on the
  Clay tab from 2026-12-08; the Companies tab before that, see "Pulls on the AI Ark
  tab"): what AI Ark will be asked, its company filters (read only: size and industries
  are saved with the People filters beside it), count (one Company Search page per
  search: 0.5 credit, plus 0.1 for each further search), pull (up to 100,000: over
  `max_pull_size` in parts of that size, see "Every match, in parts"), the 10 newest
  pulls with Cancel (one row a part).
- **The Companies tab** (`/leads/companies`, manager and up; the settings sheet is
  admin): pick a client, see counts by outcome that open the Clay section filtered
  (`?q=`, `?status=`, `?f=col:is.<value>`), and the listed companies in keyset pages
  (no OFFSET, no row limit); its Pull companies and Find people buttons open the AI
  Ark tab's sections (`aiArkHref`). Routes under
  `src/app/api/companies/` (setup, count, runs, runs/cancel, list, settings), shared
  code in `src/lib/companies/server.ts`. The pull route refuses (409) while pulls are
  off, the worker is offline or lacks `company_runs` (or `company_parts`, for a pull in
  parts), the client has a pull going, there is no count, or the rules or filters
  changed since the page loaded them.
  The routes read `enrich_settings` fresh, never through the worker's 30-second
  cache, so a saved switch applies at once. In the Clay section a template table
  comes first and takes no CSV (409). Since migration 129 the client's Google Maps
  places land in its Companies (pipeline) table through its inbound URL, held until
  the client is switched on (see "Inbound URLs (migration 129)").
- ⚠ **A company can still be bought twice in one case:** AI Ark matched it to a
  client's place, but the lead database places all its offices elsewhere. It is
  then neither copied to another client of that place nor on that client's
  exclusion lists, so the other client's pull pays for it again (0.1 credit) and its
  row says "Outside the client's area". `test-companies.mjs` B5 checks that this is
  the only case.
- ⚠ **Migration 124 must be in the database before this code runs:** people runs'
  list count and the demo balance read `aiark_company_runs` too.
- ⚠ **Demo pulls' rows are enriched like any other row.** With `OPENAI_API_KEY` or
  `ENRICH_REOON_API_KEY` set locally, the worker spends real money on made-up
  `.example` companies; the tests stub `fetch` instead.
- **Tests:** stop the worker, then `node --env-file=.env.local scripts/test-companies.mjs`
  (local database only, migrations 124 and 125 applied; made-up `CPTEST_` clients, each
  with the made-up Clay originals as its own variant, and `.cptest.example` addresses,
  removed at the end; about 10 s). Nothing reaches a
  network: AI Ark answers through the demo transport, and `fetch` is replaced for
  the run (OpenAI, Reoon and the website checks answer from a stub; any other address
  is refused and counted). The routes run for real through a small TypeScript loader
  in the script, with stand-ins only for the session, the audit log and the worker's
  heartbeat; the real worker is spawned once (`ENRICH_ONCE=1`, `fetch` stubbed, no
  keys). The demo transport's Company Search takes test faults: `companyAnswers`
  (statuses to answer in order, `0` for no answer, `{ status, charge: true }` for a
  charged page whose answer is lost), `searchCap`, `noCreditHeader`,
  `badCreditHeader`, `noContent`, `ignoreLists`; `advanceOneCompanyRun({ searchCap })`
  lowers the engine's cap to match. B14 runs pulls in parts end to end on demo pulls
  (parts of 40 through the route with Largest pull at 40, the hand-off, every reason a
  chain ends, a next part that can't be made, cancel, a cancel between a part's last
  page and its finish, lists past 24 h and none left today, the cap at a part
  boundary); `test-linkedin.mjs` C4b and R3 check a LinkedIn pull in parts.
  `test-aiark.mjs` must still pass (shared code
  changed).
- **Before a push:** the two test scripts above, the type check, the linter on the
  changed files and a production build, then a scan of the added lines for client
  tags and names (read from the local `client_tags` into a scratch file outside the
  repo) and for anything shaped like a key.

### Pipeline v2 (migration 125: the original Clay columns, three tables per client)

Phases 2 and 3 of the restart run the original Clay tables' columns, compiled from
the Clay CLI's exports, instead of steps of our own. Every paid or send switch
ships **off** and covers no client until its tag is on the switch's list (D46).
One exception, by the owner's decision of 2026-12-16: new Active clients join the five
pipeline client lists by themselves (on while its row is missing; a Non-Cleaning or OS
client every one but personalisation); see "New clients join the pipeline lists".
The Clay build of 2026-11-21 (Clay's two tools as exact copies, G#19 and the table
examples, promotion of finder-found and Enrichley-approved addresses, AI Ark pulls'
people with no email to the finders, clients' own originals by name) ships off the
same way and needs no migration; the behaviour choices it made wait for the owner's
OK in its rollout notes. The next build of the same day makes the template client's
current Clay tables the `default` for every client, each client keeping only its own
personalisation steps as an overlay (built with a dry run; the production load is a
later step by hand), lets G#19 fail as in Clay, shows AI Ark pulls' `find_email` in
the grid, and runs Clay's third tool, normalize-phone-number, as an exact copy (G#35 and
P#18, below); no migration either. The same build leaves the built-in competitors list
out of AI Ark searches wherever the standard keywords go, with no switch of its own (see
"The built-in competitors list in AI Ark searches").

- **The originals** (`enrich_originals`): the three Clay tables exactly as the Clay
  CLI exported them (Companies 68 columns, People 88, General 76 in the 11-14 layout;
  the template client's current tables add C#69, C#70, P#89 and G#77, credentials
  always stored as "[redacted]"). They hold
  client text (prompts, lists, examples), so they live in the database only and the
  export files stay out of git. Load them with
  `node scripts/enrich-seed-originals.mjs --companies <file> --people <file> --inboxes <file> [--variant default] [--tracks <file>] [--dry]`.
  It refuses another layout (each position's name must fit its key in
  `original-keys.mjs`; a client whose table differs stops here), records each file's
  sha256, derives the people tracks (`enrich_settings.people_tracks`, written for the
  default variant only) and refuses a phrase its cited column doesn't hold, prints
  counts and the models that differ from the settings (never a prompt, list or name),
  and never changes a setting. A client's own exports load as its variant (its tag in
  lower case, `variantName()`); every other client compiles from `default`. This
  exact-layout load loaded the 11-14 `default`; since 2026-11-21 `--refresh-default`
  refreshes `default` by column name from the template client's current tables, and a
  client keeps only its own personalisation as an overlay (see "The default from the
  template client's current tables" below). The full by-name client variants (next
  bullets) stay loadable for their tests but are no longer how clients are loaded.
- **A client's own originals, by name** (2026-11-21; `seedByName`, `mapByName` and
  `mergeVariant` in `seed-originals.mjs`): each client column goes to the position
  whose default name gives the same slug (`slugKey`), with `NAME_ALIASES` in
  `original-keys.mjs` for the Enrichley/Enrichly spelling; two columns with one name are
  ambiguous and neither is matched. A position still unmatched then takes the client
  column holding the default's field id: Clay keeps field ids when a table is
  duplicated, so a renamed column is found (83 of the 114 clients read had one). Moved
  columns are fine; extra ones are listed and never stored. Missing ones are filled from
  the default, every field id of a position the client has re-pointed to the client's
  (references and write-to targets), `seeded_by` "<who> (filled from default)". Stored
  variants are always complete (68/88/76, canonical positions and keys), so
  `loadOriginals`, `variantFor` and the compiler are unchanged. A variant is refused,
  with nothing written, when its name is `default` or not the tag's; the People or
  General export is missing; a compiled position is ambiguous or holds another type or
  Clay action; two rows of a table share a field id; P#60, P#61, G#48 or G#49 is not its
  own (so personalisation never runs the default's prompts under a client's variant);
  or the templates do not compile from it. When it does not compile and its Companies
  columns are its own, it is tried once with all 68 Companies columns from the default,
  and loaded that way if that compiles ("companies: from the default, its own did not
  compile: <first line>"). Tracks are never stored for a client variant; models and the
  example counts of P#61, G#49 and G#19 are reported only.
- **The by-name scripts:** `node scripts/enrich-seed-originals.mjs --by-name --variant <v>
  --companies <file> | --no-companies --people <file> --inboxes <file> [--dry] [--report
  <file>] [--base <variant>]`, or `--by-name --plan <plan.json> [--dry] [--report <file>]
  [--base <variant>]`. Each client loads in its own transaction (one refusal never stops
  the others; `--dry` rolls each back). The output is one line of counts per client, then
  totals, never a prompt, list or column name; `--report` writes the full JSON (names,
  reasons, first compile lines) and is refused inside the repo. Without `--by-name` it is
  the exact-layout load, as before; never load `default` by name. `node
  scripts/clay-fetch-tables.mjs --ids <file> --out <dir outside the repo> [--only TAG,TAG]
  [--pause-ms 300] [--retry-ms 1000]` reads the tables: it runs only `clay workspaces
  current` and `clay tables columns get <id>`, one table at a time, in the Clay CLI's
  active workspace. That workspace is one pointer for every process on the Mac and is
  never switched here, so clients of the other workspace are "not read here". An answer
  from another workspace, or a not-found after which the pointer moved, stops the run
  with no plan. It writes `<out>/<variant>/{companies,people,inboxes}.json` and
  `<out>/plan.json`.
- **The fallback** (`ensurePipelineTables`, 2026-11-21): a client's own variant that no
  longer compiles (after a template change, say) is set aside for that call. Its tables
  compile from `default` and their note reads "compiled from the Clay originals (variant
  default); the client's own variant <v> did not compile: <first line, 300
  characters>". The worker reads them as `default` (`variantOfNote`), so personalisation
  stays off for that client. The return carries `own_variant` and `fallback`. With no
  client variant loaded (production today) nothing changes. An overlay (below) that
  stops compiling falls back the same way, with the same note.
- **The by-name dry run of 2026-11-21** (the last build; the local database, nothing
  kept; run on the builder's branch, then again on the merged code with the same
  exports: every client's result the same):
  205 clients in the scan; 114 read in the active Clay workspace (308 tables), 90 in the
  other workspace not read here, 1 with no People or General table. Would load 13 (3
  with their own Companies, 10 with the default's, the template client among them).
  Refused 102, 99 of them first at the compile, because their compiled columns read
  columns the default layout lacks: LeadMagic steps in the P#50, P#53 and P#55
  waterfalls, Surfe in P#50, Lead City and Lead State in P#21 to P#23, company LinkedIn
  and Facebook links in P#60 and G#48, a recruiter LinkedIn URL in C#48, a DNC
  competitor filter in C#17, a company email in C#34, and write-tos into such columns.
  Every client read has its own P#61, G#49 and G#19 with readable examples. The owner
  then chose (2026-11-21): every client runs the template client's current steps and
  keeps only its own personalisation (next bullets).
- **The default from the template client's current tables; clients keep only their
  personalisation** (2026-11-21, no migration). Canonical positions stay the 11-14
  layout's (C#1 to C#68, P#1 to P#88, G#1 to G#76), so every C#, P# and G# in the
  templates keeps its meaning. Columns added to the template client's tables since
  then sit at **extension positions** after them (`ORIGINAL_EXTENSIONS`, `keysOf`,
  `knownPosition` in `original-keys.mjs`): C#69 an inclusion keyword filter, C#70 a
  third duplicate check, P#89 and G#77 a second duplicate check each. The Companies
  template compiles C#69 (`inclusion_keywords_filter`, right before the Master Filter,
  which reads it) only when the originals hold it, so the 11-14 `default` and the
  fixtures compile as before. **Since 2026-11-24 C#69 is never the template client's
  list:** it is the action `client_inclusions` (`client-checks.mjs`), the client's own
  `client_targeting.include_terms` (the Rules dialog's Include box) matched as its
  exclusion terms are (the client term rule in the name and industry, whole words in
  the description); a
  client with none lets every company through (an explicit `true`). An inclusion list
  is each client's own, never another client's: most clients' own Clay tables had no
  inclusion filter (46 of the 48 active clients with a loaded variant), and the
  template client's own 11-19 run ran before the clause was added to its Master Filter.
  Typed Include terms are wiped by the sheet sync on update today (`include_terms =
  '{}'`), so keep that in mind before relying on them. The duplicate checks are stored and never compiled; our
  database check stays in SAFE TO RUN's place.
- **Shapes** (`shapeOf` in `compile-original.mjs`): a variant is `complete` (every
  canonical position, extensions allowed: `default`, and the exact-layout and by-name
  client variants), an `overlay` (rows only at `OVERLAY_POSITIONS`, P#57 to P#62 and
  G#45 to G#50, all six of each kind it holds: People only, General only, or both), or
  `partial` (unusable: the client compiles from `default`). `loadOriginals(db, v, {
  base })` composes an overlay with `default` (rows taken from the base carry
  `text_variant` "default"); `variantFor` takes a complete variant or an overlay;
  `originalsSummary` gives `client.shape`, and an overlay counts as complete while
  `default` is. An overlay never touches C#, G#19 or any position outside the
  personalisation steps: every client gets the refreshed default's steps.
- **ESP Check (P#59, G#47), 2026-12-21.** Some clients' own research and question steps
  (P#60, P#61, G#48, G#49) run only when `{{esp_check}} === true`: Clay's formula on the MX
  lookup's first record (P#58, G#46, Google's public DNS, free). The template compiles it
  (`when_read`, `compileWhenRead` in `compile-original.mjs`) only where a compiled column of
  its table reads it, so the default and every client whose steps don't read it compile
  exactly as before, and nothing in an unread ESP Check can stop a variant compiling.
  Before this the column was never compiled, so the condition read an empty cell and those
  steps never ran. A table compiled before it gains the column at its next compile (a pull,
  a people run, the prompt editor) or by the recompile (`--kinds=inboxes` adds it as a free
  column; a People table's recompile is refused for its older lag in ten paid steps' run
  conditions, as "C6 and C7" below says, so it waits for its next compile).
- **Whose text a personalisation step runs.** Every compiled personalisation column
  carries `config.text_variant`: the client's variant for a kind it keeps as its own,
  `default` otherwise. The engine's switch reads it, so a step on the default's text
  runs only under `shared_text_ok`, as before. Columns compiled before this read the
  table's variant. Since migration 139 a client's own prompt edit makes a step its own
  too: the edited step, and the steps of its kind with no client text, carry the
  client's variant name, so they run for a listed client even without its own Clay
  originals (see "Per-client prompt edits (migration 139)" below).
- **Credentials.** The Clay CLI's exports hold live API keys (the Authorization
  headers of the HTTP columns, Reoon's key). Every loader (exact layout, by name, the
  refresh, the overlays) stores them as "[redacted]" (`redactCredentials`, a header or
  query string value under a key's name, never one that reads a column) and refuses a
  definition it can't redact. The fetch writes folders 0700 and files 0600: keep the
  exports private, never copy them, never print a definition's credentials.
- **The refresh:** `node scripts/enrich-seed-originals.mjs --refresh-default --companies
  <f> --people <f> --inboxes <f> --backup <file> [--tracks <file>] [--dry] [--report
  <file>]`, with the template client's own exports. It matches columns by name, keeps
  field ids, stores new columns at their extension positions, and lists extra columns
  without storing them. It is refused, with nothing written, for a missing canonical
  column, an ambiguous name or another type or Clay action at a compiled position, a
  credential it can't redact, a compile failure, or bad tracks. The people tracks are
  derived again from the refreshed AI search prompts and stored; models and example
  counts are reported only. `--backup` is required without `--dry`, refused inside the
  repo, written 0600 and never over an existing file; `--restore-default <file>
  [--dry]` puts the old rows and tracks back exactly.
- **The overlays:** `--personalisation --plan <plan.json> [--dry] [--report <file>]`,
  or `--personalisation --variant <v> --people <f> --inboxes <f>`. People and General
  are decided apart: **own** (the client's six columns, re-pointed to the default's
  field ids by name, alias or field id, the examples' keys too; a missing non-AI
  column is filled from the default), **the default's** with the reason (`no_steps`:
  no research or question step of its own; `type`; `unmapped_column`: a step reads a
  column the template client's tables lack; `credentials`; `compile`; `examples`),
  **same as the default's** (nothing stored), or **not read**. A client's earlier rows,
  a full by-name variant included, are replaced. With `--refresh-default --dry` the
  refresh and every client run in ONE transaction (a savepoint per client), all
  rolled back; without `--dry` the refresh commits first, then each client in its own
  transaction. Counts only on stdout; `--report` (0600, refused inside the repo) has
  the names.
- **Dry run 2026-11-21 (the next build;** the template client's current tables and
  each client's own, fetched read only from the active Clay workspace; the local
  database, nothing kept; run on the builder's branch, then on the merged code with
  the same exports: every client's result the same). Refresh: companies 70 (68 + C#69,
  C#70), people 89 (+ P#89), general 77 (+ G#77); 212 columns moved, none renamed, no
  extra; 10 credentials redacted (8 Authorization headers, 2 Reoon keys); compiles;
  tracks 6, 9 and 6 phrases before and after; 1 model differs from its setting (P#27,
  the setting unchanged); G#19 has 11 examples. Clients: 205 in the scan, 114 read
  here, 91 in the other workspace not read here. Own personalisation in both tables
  51, People only 4, General only 1; the default's in both 57; same as the default's 1
  (the template client). By table: People own 55, the default's 58; General own 52,
  the default's 61. Every "default's" table has one reason, `unmapped_column`: mostly
  the research step reading the client's company LinkedIn and Facebook link columns,
  plus 4 one-off columns.
- **Loading in production** (a later step by hand, after the web app and the
  enrich-worker run this code): fetch, run the dry run on the deployed code, read the
  report, then `--refresh-default --backup <file outside the repo>` and `--personalisation
  --plan` without `--dry` against the production database. Never at the same time as
  another Clay CLI job. Afterwards `variantFor` names a client's overlay, and its next
  pull or people run notes "(variant <v>)" on its tables; a fallback note means the
  overlay did not compile. C#69 reads each client's own inclusion terms (see above),
  never another client's list.
- **Fixed place names** (2026-11-24, `withoutFixedPlaces` in `compile-original.mjs`): every
  compiled AI prompt drops the clause ", especially in the Northern Virginia and Maryland
  areas." (one sentence in most client variants' question and research prompts) and
  keeps its period, so no client's question names those places.
- **The tables** (`ensurePipelineTables()`, `templates.mjs`, run inside the pull route's
  transaction): "Companies (pipeline)" (`companies_v2`), "General (pipeline)"
  (`inboxes_v1`, one row per general address the company row wrote) and "People
  (pipeline)" (`people_v1`). `compile-original.mjs` rewrites each `{{f_<id>}}` to the
  template's keys (`ORIGINAL_KEYS` with the template's `REFS`) and applies the
  template's changes, each an exact replacement that must match once. The template
  modules (`company-template-v2.mjs`, `inbox-template.mjs`, `people-template.mjs`) hold
  keys, which original each column comes from, our own formulas and the changes:
  never a prompt or a list. ⚠ `enrich_columns.config` is jsonb, which keeps no key
  order, so an AI column keeps Clay's answer field order in `config.answer_order` (its
  first field is the cell's display).
- **A company row:** phase 1's office and rules, C#16 and C#17 verbatim, the database
  first (`held_people`: named usable leads at the company and state; C#13 SAFE TO RUN
  reads it, and it runs whatever the people switch says), the website chain (the paid
  search only without an AI Ark domain), the first general email in C#30's place, named
  "First general email" (a held inbox, else AI Ark's head-office email once Reoon approves
  it by G#40's rule; the vendor Clay called here is never called, and since 2026-11-30 its
  name appears in no column's name or description),
  C#31 then C#32, C#34 (a named stand-in for Clay's tool: emails only) and C#36, which
  writes each address as its own inbox row, at most `company_pipeline.inboxes_per_company`
  (5). An inbox row: the database check, then G#37 to G#44 verbatim. A People row
  (written by people runs, the AI searches' write-tos and, since 130, the worker's copy
  of an upload's no-email rows, and since 2026-11-21 its copy of AI Ark pulls' people
  with no email; input cells only): P#4 to P#62. Its key says who wrote
  it: `aiark:<person id>` (a people run, or a pull's person: `found_by` "aiark", `stage`
  "no_email"), `w:<company row id>:<writer column>`,
  `upload:<batch id>:<seq>` (`found_by` "upload", see "Upload no-email rows (migration 130)")
  or `clay:<clay_profile_id>` (`found_by` "clay", see "Find People from LinkedIn (Clay)").
- **Switches** (`flagOn()`; a switched-off column is skipped "Switched off: <switch>"
  and read as empty): `company_pipeline` (pulls and counts refuse a client not on
  `company_pipeline.tags`), `people_pipeline` (`people_at_company`, C#41 to C#58, people
  runs, and since 130 the release of the client's held upload rows), `people_pipeline.ai_searches` (C#41, C#48, C#50, C#56), `people_pipeline.auto_buy`
  (Buy without a manager's click), `company_pipeline.linkedin_profile_reads` (C#50, P#27)
  and `personalisation` (P#57 to P#62, G#45 to G#50; also needs the client's own
  originals unless `shared_text_ok`). A sub-switch needs its parent on for the client.
  The question steps P#61 and G#49 send their table examples with every request (see
  "Table examples" below), so a question is written for a client once personalisation
  is on for it; P#61 never runs on an upload row. Every switch ships off with an empty
  client list.
- **AI steps:** one setting per column in `enrich_settings.models`, every one
  `gpt-6-luna` (2026-11-13), with the web search tool for the columns whose prompts
  visit pages, `max_tool_calls` from the setting, no reasoning effort, no user
  location, and answers kept as returned ("N/A" included, as in Clay). One send per
  attempt; a cell sent twice with no answer is not sent again (a timed-out request may
  still be billed); OpenAI's billing refusals are never retried. An "N/A" answer is
  remembered for the `nothing_found` days (30), not the column's own (2026-11-24).
- **The email searches read the company's pages (2026-11-24,
  `scripts/lib/enrich/page-read.mjs`).** Before, C#31 and C#32 (Email Extraction
  Claygent 1 and 2) were one OpenAI call each with the web search capped at
  `max_tool_calls` 2: on one client's replayed places all 14 runs answered "N/A" with no
  source read, while Clay's Claygent (Google, then a visit to the page) found a
  first general email on 29% of 911 Maps rows. Now each run first opens the
  company's own pages, as the Claygent visits them: the place's page (input
  `page_url` = `{{website}}`, a Maps row's own URL with its path) when it is on the
  site of `{{use_website}}` (input `site`), else that website (on a table compiled
  before those inputs, the site the prompt names), then the contact, location and
  about pages it links to (or /contact-us and /contact), at most 4 pages in 20 s,
  8 s and 1.5 MB a page. Addresses come from mailto links, the text,
  Cloudflare-protected ones, "name [at] domain [dot] com", and the page's own data
  (JSON-LD, scripts, component props; inline base64 left out); placeholders, file
  names, no-reply, Wix and Sentry addresses are dropped. The pages, the addresses
  and an excerpt of each go after the prompt; both keep their web search, as
  Clay's Claygent always has Google beside its page visits (parity first; a
  cheaper rule is for later). Only public sites are read: http or https on the usual ports, a host that
  resolves to public addresses only (no loopback, private, link-local or metadata
  address, no `.internal`, `.local` or `localhost`), checked on every redirect hop.
  The run record keeps the pages read (`request.pages`, `request.pages_text`). The
  engine remembers these two columns under `<memory>_pages1` and hashes their
  inputs with that version, so an answer from before the pages were read is never
  reused. A site that turns non-browser clients away (403, a Sucuri or Cloudflare
  challenge) gives nothing; the second search's web search is then the fallback.
  Checked offline on the 40 replayed places Clay searched: the pages hold an
  address for 16, and Clay's own answer for 5 of its 9 (the rest: 3 sites that
  refuse non-browsers, 1 address only a Google search finds).
- **Website waterfalls** (`data_type` url, e.g. C#26 Use Website): a step whose answer is
  text that is not a website ("N/A" from the website AI) no longer wins; the next
  step is tried, and the note says so (2026-11-24). Before, "N/A" became the
  website and the URL check and both email searches ran on it.
- **Clay's built-in tools** (`scripts/lib/enrich/clay-tools.mjs`, 2026-11-21): G#14 and
  P#29 run our exact copy of Clay's normalize-company-name, and G#16 our exact copy of
  extract-email-components (actions `clay_normalize_company_name` and
  `clay_extract_email_components`: free and local, `cache: false`, no run record).
  Their inputs are the originals' own: `toolInputs()` takes every binding with a formula
  and rewrites its references, and a variant whose tool column lacks `companyName` or
  `email`, or reads a column the template does not map, does not compile. Their run
  conditions are the originals', verbatim: G#14 on the company, G#16 on an approved
  address (G#44), P#29 on the company and SAFE TO RUN. So G#15, G#17, G#18 and P#30
  hold Clay's values. The rules were worked out from Clay's answers on real rows (local
  only, never in the repo) and reproduce all of them: company names 7,649 of 7,649 full
  answers and 19,981 of 19,981 shown values, emails 1,063 of 1,063 and 15,927 of 15,927,
  and every reader value and cell display through the templates compiled from the
  default originals (checked again on the merged code). Clay's quirks are kept: one
  suffix only; the patterns' dots match any character ("Telecom" reads as ending in
  ".com", "CO2" is cut, "Corp." and "P.C." stay); "& Co" keeps its "&" in mixed case;
  title case is lodash's `startCase(camelCase())` without the ordinal rule ("5TH" gives
  "5 Th"). The email tool splits at the last "@"; the domain is the registrable domain
  from the public suffix list (tldts); the provider comes from the domain's name label
  (gmail, yahoo, hotmail, outlook and live, msn, aol, icloud and me, protonmail, qq;
  anything else UNKNOWN). `lodash` and `tldts` are direct dependencies since then.
  G#35 and P#18 run our exact copy of normalize-phone-number (2026-11-21, action
  `clay_normalize_phone_number`, the same way): Google's libphonenumber through
  `awesome-phonenumber`, pinned at 7.8.0 (libphonenumber 9.0.24), its
  `parsePhoneNumber()` in the region US unless the original's optional `countryCode`
  is set (it is unset in both), and its answer under Clay's 12 names (`number.input`,
  `e164`, `international`, `national`, `rfc3966`, `significant`, Clay's own
  `allDigits`, then `isPossible`, `regionCode`, `countryCode`, `successfullyParsed`,
  `canBeInternationallyDialled`). The display is the E.164 number, or "❌ Phone number
  is not valid"; a number that is not valid still has every format, and G#36 and P#19
  read its national format, then "there". The run conditions are the originals': G#35
  on the phone, P#18 on the company phone and SAFE TO RUN. Against Clay's answers on
  real rows (local only; checked again on the merged code): 3,807 of 3,808 full answers
  on all 12 fields, 11,473 of 11,473 shown values, every display and reader value, and
  every row Clay did not run.
  The one difference is one field: Clay calls one +57 number of 10 national digits not
  possible, where this metadata lists 10 among Colombia's lengths (the rest of that
  answer is the same). Never seen in Clay's answers, so the library's: a number written
  without "+", "x" extensions, the `countryCode` option, text that is no number (then
  only `number.input` and `allDigits`, not possible, not valid), and surrounding
  spaces (`number.input` comes back trimmed). The country metadata decides the region,
  the validity and the non-US formats, so a new version of the library is checked
  against Clay's answers before it comes in. No template column waits any more.
- **G#19 First Name AI** is an AI step (`ai_web`) on its own model setting,
  `inbox_first_name_ai`: gpt-6-luna, no web search, no reasoning effort, "First name
  (inboxes)" on the settings sheet (2026-11-21). A stored `models` row without the key
  takes the default, so no migration was needed; the sheet's first save stores it. It
  has no switch: it runs wherever its original run condition holds (an approved address
  with a guessed name), as in Clay, with its table examples (next bullet), so every
  approved general inbox costs one more OpenAI request. G#20 falls to its last step,
  "<Company> Team", when G#19 gives no usable first name (the 11-14 waterfall has two
  steps, the template client's current one three); with no company that step gives
  "undefined Team", which promotion holds back. Like every AI step, its inbox row waits
  without `OPENAI_API_KEY` or past the day's OpenAI cap. **When G#19 fails** (since
  2026-11-21, as in Clay): G#19 carries `on_error` "empty", so its cell keeps the error,
  noted "(read as empty, as in Clay: the steps after it go on)", is not counted as a
  failed cell, and G#20 gives "<Company> Team", so the row finishes. A failure that may
  pass (a 5xx) still has the row tried again (3 attempts). Only G#19 has `on_error`. An
  enrich-worker older than this ignores it, so there the row still fails.
- **Table examples** (P#61, G#49 and G#19; `scripts/lib/enrich/ai-examples.mjs`,
  2026-11-21): a column's Clay examples (its `tableExamples` binding, kept as exported
  in `config.table_examples`) go with every request as the request's `instructions`,
  and the prompt stays the `input`, unchanged. The layout is ours: Clay's wording is not
  documented, and this is the layout that fits Clay's own token counts best (measured
  2026-11-20). It is one fixed sentence, then for each example its inputs as compact
  JSON keyed by column name (an AI column's field as "Column.field"; a second column with
  the same name gets " (2)") and its answer as `{"response": ...}`. The compiler writes
  `config.examples_text`, `examples_count` and `examples_sha`. When the examples can't
  be read (not JSON, not a list, an example with no inputs object, or one that reads a
  column its table does not hold) it writes `examples_error` instead, and the column
  never runs ("Its table examples could not be read (...), so it is not run (nothing
  was sent)"). A table compiled before this keeps the column skipped ("Its table
  examples are not compiled yet: ...") until `ensurePipelineTables()` recompiles it (its
  next pull, people run, upload move, Maps intake or pulls' copy), so nothing runs or is
  paid early; rows already worked are not re-run. With examples, the memory key is the
  rendered prompt plus `examples:<sha>` (the memory kind is unchanged), so a client
  with other examples never reuses another's answer. The run record keeps the count and
  the first 8,000 characters of the instructions. On the default originals the
  instructions add about 540 (G#19), 600 (G#49) and 670 (P#61) input tokens per request.
- **The email finders and Enrichley** (P#46 to P#54, G#41, P#13) run only while their
  key is on the worker: `FINDYMAIL_API_KEY`, `PROSPEO_API_KEY`, `ANYMAIL_FINDER_API_KEY`,
  `ENRICHLEY_API_KEY`. Without one, its steps show "Needs <KEY> (not held)", read as
  empty, and never make a row wait. Adapters: `email-vendors.mjs` (Findymail, Prospeo's
  Enrich Person and Enrichley from the vendors' public docs, cited there; Anymail
  Finder sends the original's own request, its Authorization header the key's whole
  value). All four have run live since 11-23 (about 165k finder calls in the 14 days to
  12-10). Finder emails reach Use Work Email with no Reoon check, as in the original.
  **A refused input is "no email from this finder", not an error (2026-12-10).** Findymail's
  422 (a domain it can't search: an IP, linktr.ee, an unknown TLD) and Anymail Finder's
  400 `bad_request` naming one of our inputs (`full_name` written without a space,
  `linkedin_url` with a space, U+200E or `~`) used to fail the step, and every later
  finder then failed too, so the row parked and never came back (70 People rows by
  12-10). Now the step is empty with the vendor's reason in its note and the next finder
  runs. 401/402/403/423/429/5xx and any other 400 keep their meanings. Anymail Finder
  alone waits 120 s for an answer (the others 60 s): its slow tail reached 60 s, and two
  dropped sends in a row park the row (the lost-send guard).
  **A company domain that can't work is not sent by name (2026-12-11,
  `companyDomainProblem()` in `domain.mjs`).** Findymail (P#46) and Prospeo (P#47) send
  nothing and take no call of the day when it is an IP address or a link page or short
  link (linktr.ee, bit.ly, carrd.co ...; tldts reads the host, so case, `www.` and
  `http(s)://` don't matter): the step is empty, "No company domain to search with
  (...), so nothing was sent", and the next finder runs. Anymail Finder by name (P#48)
  skips only the IP address: for a company whose domain was a link page it has answered
  with an email at another domain (twice from 11-23 to 12-10). Only those two kinds were
  agreed on 12-11: a made-up ending (".c0m", which Findymail answers with its 422) and a
  free-mail host are sent as before. In the 14 days to 12-10 the skip would have saved
  35 Findymail and 5 Prospeo calls with 0 finds lost.
- **Spend caps** (`enrich_spend_daily`, `spend.mjs`, the database's UTC day): the
  pipeline's Reoon share (`spend_caps.reoon_checks_per_day`, 1,500), counted in one
  statement before each check, and the OpenAI dollars per loop
  (`spend_caps.openai_usd_per_day`: pipeline $20, fit $25), counted after each answer
  from its usage at `spend_caps.openai_prices` (an unknown model at the dearest prices
  held). Past a cap the cell waits ("Today's Reoon share is used up", "Today's OpenAI
  cap for the pipeline is reached") until the next day's sweep. The email finders and
  Enrichley have daily caps of paid calls too, since migration 129
  (`spend_caps.vendor_calls_per_day`, see "Inbound URLs (migration 129)").
- **Listing** (`enrich_contacts`, `relist()` in `project-contacts.mjs`): one summary
  per inbox and People row; a company is listed when it passes the client's rules, is
  not never-contact, in error or a duplicate of another row (since 164: see "Duplicate
  rows"), and has a usable general or person email (approved, or already held), once per
  company and office. A listed company shows "General and
  people emails", "Has a general email", "Has people emails" or "Already in the
  database". The worker projects each row by its table's template. Since 164 (build stage
  10), a contact found under a row marked "Duplicate of row N" is listed under row N, the
  company's own row (`enrich_contacts.moved_from` keeps the row it was found under).
- **People runs** (`scripts/lib/aiark/people-runs.mjs`, `people-requests.mjs`; tables
  `aiark_people_runs`, `aiark_people_run_companies`, `aiark_people_candidates`, all from
  125), the third kind of slice in the worker's AI Ark loop, taking turns with the AI
  Ark tab's runs and the company pulls on the one client and throttle:
  1. **Look:** People Preview by company id (1 credit a page; `ids_per_search` 50
     companies a search, `pages_per_search` 5), with the tracks' title phrases
     (`enrich_settings.people_tracks`, written by the seed script; a run refuses while it
     is missing) and the client's excluded titles. Everyone seen becomes a candidate,
     screened free in the same slice: the database (by name and company), the person's
     own place, the client's exclusions, the track, and the registry (`aiark_people`). A
     person another run bought with an email is copied free as a People row (its
     `pulled_before` cell, shown as "Reused free" since 2026-12-12, says when and by which run).
  2. **Pick:** one candidate per track (operations, facility and office, CEO or owner, in
     that order), with reserves up to `tries_per_track` (1); a company where anyone
     usable is already held is skipped (`skip_company_when_held`).
  3. **Buy:** with `auto_buy` off (the default) the run waits in `looked` until a manager
     clicks Buy. Export Single per pick (1 credit with an email; whether a miss is free is
     not yet seen live), the picks checked against the registry again just before, so a
     person bought since the Look is copied, never bought twice.
  4. **Settle:** a track settles on a usable email (or one waiting for Enrichley), its
     tries used, or no candidate left, with none of its People rows still being worked;
     a settled company's row is queued again (the second pass of its row).
  A duplicate of another row (since 164) is never one of a run's companies: its company's
  own row is (`eligibleCompanies`, `eligibilityCounts`). A person counts for the row it
  was found under (`moved_from` when set, stage 10), so a company marked a duplicate
  while its run is open still sees the people bought there and buys no more than before.
  Brakes: `searches x pages_per_search + ceil(max_people x 1.25) + 10` credits, lost
  answers counted at full price; AI Ark's balance must stay at or above
  `people_pipeline.min_balance` (500); 3 lost Preview answers in a row stop the run, 5
  lost Export Single answers back it off; switched off for the client mid-run, it stops
  before its next paid call; one run per client. A run never touches `leads` and never
  shows on the AI Ark tab (`pullsToAdd()` reads `aiark_runs` only).
  **A run a client run starts** (P4, `createPeopleRun`'s options, each refused without
  a client run) may also be: sized by its step's budget (`budgetCredits`:
  `peopleForBudget()`, the most people whose brake fits, up to 10,000, instead of
  `max_people_per_run`; refused with code `budget` when the searches alone take it);
  limited to the client run's own companies (`onlyRunCompanies`); **one person a
  company** (`onePerCompany`: a company's candidates in the client's order, facility or
  office manager, then operations, then CEO or owner (`CLIENT_RUN_ROLE_ORDER`), best rank
  first, at most `tries_per_track` a role, bought one at a time; the company settles at
  the first person found with a good email, or when none is left); and bought with no
  Buy click (`buyWithoutClick`, `filters.buy_without_click`). The client run's decision
  makers use all four; its LinkedIn people search the budget and the click. Refusals
  carry a `code` for the run engine (the route reads only the message).
- ⚠ **The AI Ark tab and people the pipeline bought** (D43, `runs.mjs`): the tab's
  exclusion lists leave out people only a people run bought, a tab single run copies
  such a person free with the registry's email, and an export run pays for them.
  `test-aiark.mjs` has a check for it.
- **People settings** (`people_pipeline`): `enabled` and `tags` (off, []), `auto_buy` and
  `ai_searches` (off), `ids_per_search` 50, `pages_per_search` 5, `tries_per_track` 1,
  `max_people_per_run` 300, `recheck_days` 90 (a company looked at since is not eligible),
  `skip_company_when_held` true, `min_balance` 500.
- **The Companies tab, phases 2 and 3:** pills for the originals loaded, the people
  switch and today's spend against the caps; "Steps waiting for keys" (from the
  worker's heartbeat); counts by what each listed company shows, people (looked at,
  held, bought, approved, waiting for Enrichley, no email) and inboxes; the fit panel
  (see "Fit scoring") with a "Fit review" link; the list with general emails and up
  to 3 people inline, the fit score and home-office flag (the scorer's reason on
  hover), and the filters "with people emails", "with a general email", "fit score at
  least" and "home office"; "All N"
  opens one company's inboxes and people (`GET /api/companies/contacts`, keyset).
  The people panel (eligible companies, the tracks read only, the estimate, Look, the
  candidates, Buy or Cancel, the 10 newest runs) is the AI Ark tab's **Find people**
  since 2026-12-12 (see "Pulls on the AI Ark tab"); it left the Companies tab on 12-08.
  Routes (manager and up): `GET /api/companies/people/setup?tag=`, `GET` and `POST
  /api/companies/people/runs` (409 while people runs are off or the client is not on
  their list, without a `people_runs` worker, with a run going, the originals or tracks
  missing, a v1 table, the balance under `min_balance`, or no eligible company),
  `POST /api/companies/people/runs/buy` and `/cancel` `{ id }`, `GET
  /api/companies/people/runs/candidates?id=&after=` (keyset, pages of 100). The
  settings sheet (admin) edits every switch with its client list (promotion into
  leads among them since 2026-11-20), the people and personalisation blocks, the
  thirteen model settings with their most searches, `inboxes_per_company`,
  `min_balance`, the spend caps and, since 2026-11-21, the database backfill (see
  "Database backfill (migration 138)"); what it doesn't show (memory days, prices,
  `fit_score`, promotion's other keys) is kept as stored.
- **Keys and environment (the enrich-worker):** `DATABASE_URL`; `OPENAI_API_KEY` (every AI
  step and the fit scorer; best from the worker's own OpenAI project with a monthly
  budget, since other services use the same variable name); `ENRICH_REOON_API_KEY` and
  `ENRICH_REOON_THREADS`; `AIARK_API_KEY`, `AIARK_RPS`; `AIARK_AUTO_ADD_URL` and
  `AIARK_AUTO_ADD_KEY` (the AI Ark tab's auto-add, and promotion's automatic rounds);
  `FIT_POLL_MS` (5000). Optional, set by the owner on the worker only (never print or
  copy their values): `FINDYMAIL_API_KEY`, `PROSPEO_API_KEY`, `ANYMAIL_FINDER_API_KEY`,
  `ENRICHLEY_API_KEY`. When one is set (the worker restarts with it), its first sweep
  queues again the rows that key's steps skipped. The web service needs
  `AIARK_AUTO_ADD_KEY` too (the Bearer of `POST /api/companies/promote/auto`).
- ⚠ **Clay's quirks are kept verbatim** (D2): `.ca` in C#26's blocklist drops every
  Canadian website, C#32 has no URL check, C#24 has no SAFE TO RUN clause, C#58 checks
  Person_2 fields, the write-tos' "||" clause skips their title filters. Each has a
  check in `test-pipeline-v2.mjs`.
- **Tests:** stop the worker, then `node --env-file=.env.local scripts/test-originals.mjs`
  (the compiler, the templates, the seed script, the pull route's refusals, 125's
  settings merges; with `CLAY_ORIGINALS_DIR=<folder>` it also compiles the real exports
  in memory, counts only) and `node --env-file=.env.local scripts/test-pipeline-v2.mjs`
  (company, inbox and People rows end to end; OpenAI, Reoon, Google's DNS, the finders
  and Enrichley stubbed, every other address refused). Both use
  `scripts/fixtures/clay-originals` (made-up exports with the originals' layout and
  logic, never the real files; rebuild with
  `node scripts/fixtures/clay-originals/fixtures.mjs --write`), loaded as each made-up
  client's own variant, so the `default` originals are never changed. Local database
  only; about 3 s together. `node --env-file=.env.local scripts/test-people.mjs` checks
  people runs on the demo transport (by company id, with and without emails, its test
  faults), the routes, the settings route's shape and the compiled People template
  (about 10 s). Since 2026-11-21: `node --env-file=.env.local scripts/test-clay-tools.mjs`
  (94 checks, under 1 s: every rule and quirk of the three tool copies with made-up
  names, addresses and phone numbers (555-01xx numbers, numbers no numbering plan
  holds and libphonenumber's documented examples, each case labelled `NPTEST_`), their
  wiring into the compiled templates, G#19's setting; made-up `TLTEST_A` and
  `.tltest.example`, removed at the end);
  `node --env-file=.env.local scripts/test-ai-examples.mjs` (64 checks, under 1 s: the
  layout and every refusal, the compiled columns, every other column byte for byte as
  without examples, the request, and rows worked in memory: G#49 off and on, a
  remembered answer reused, other examples asking again, P#61 never on an upload row;
  made-up `CXTEST_A` in memory and `.cxtest.example` addresses; it writes only shared
  answers, Reoon verdicts and today's spend, and puts all three back); and
  `node --env-file=.env.local scripts/test-originals-by-name.mjs` (64 checks, about 3 s:
  the by-name load, the fallback and the fetch script with a fake `clay` on PATH;
  `LDTEST_` clients and `ldtest_` variants built from the fixtures with relabelled
  field ids; it needs the local `default`, which two checks compile); and
  `node --env-file=.env.local scripts/test-personalisation-originals.mjs` (91 checks,
  about 2 s: extension positions and shapes, credential redaction, the refresh and
  its refusals, overlays and each reason a table runs the default's, the script's
  modes with a backup and a restore, G#19 read as empty, and the grid's sources;
  made-up `PSTEST_` clients and `pstest_` variants over a made-up base, removed at the
  end; it needs the local `default`, which one check compiles and one restores inside
  a transaction that is rolled back). Each refuses to run while a client is on the
  `company_pipeline`, `people_pipeline`, `personalisation` or `promotion` lists, or
  while another client's row is held.
- **Before a push:** stop the worker; on the local database with 125 to 127 applied run
  `test-originals.mjs`, `test-pipeline-v2.mjs`, `test-companies.mjs`, `test-people.mjs`,
  `test-fit.mjs`, `test-clay-tools.mjs`, `test-ai-examples.mjs`, `test-found-emails.mjs`,
  `test-originals-by-name.mjs`, `test-personalisation-originals.mjs`, `test-competitors.mjs`,
  `test-tab-split.mjs` (no database) and `AIARK_TEST_TAG=<a local cleaning client>
  test-aiark.mjs`; then `npx tsc --noEmit`,
  `npx eslint`, `npx next build`; then the scans of the added lines, from a scratch
  folder outside the repo: client names (any case) and tags of 3 or more characters
  (exact case) from `client_tags`, the shorter tags checked by hand, anything shaped
  like a key, every 40-character run of the exports' prompts, lists and examples (the
  clients' own exports too), and since 2026-11-21 every input of Clay's tool answers
  of 8 or more characters, every table example value, every table and workbook id of
  the Clay scan, and every credential value of the fetched exports (compared in
  memory, counts only). The repo is public.

### Per-client prompt edits (migration 139)

A client's own text for its four personalisation AI steps: People P#60 (research) and
P#61 (question AI), General G#48 (research) and G#49 (question AI). Typed in the Clay
tab's Client setup sheet, stored in `enrich_prompt_overrides` (with
`enrich_prompt_override_log`), and put in place when the client's pipeline tables
compile. The Clay originals in `enrich_originals` are never changed: "Reset to Clay
original" deletes the edit. Nothing changes for a client until an admin saves an edit.

- **The text and the expression** (`scripts/lib/enrich/prompt-text.mjs`, pure). A Clay
  prompt is a JavaScript expression the engine runs in node:vm, so the editor never
  saves one a person typed. `promptToText` shows an original as plain text when it is
  only a concatenation of string literals, column references (`{{f_id}}` or `{{key}}`,
  with one field at most: `?.x`, `.x`, `?.["x"]`), `Clay.formatForAIPrompt(<reference>)`
  and brackets; each reference becomes `{{Column Name}}` or `{{Column Name.field}}`.
  Anything else (a condition, another call or operator, a comment, a deeper read, two
  columns added before any text) can't be shown: the original is then read only, and a
  new text can still be written. `textToPrompt` writes text back: every piece of text
  JSON-quoted, every placeholder `Clay.formatForAIPrompt(<ref>)` (with `?.field`),
  joined with `+`. Names match whatever their case and spaces; `{{` and `}}` mean a
  placeholder and nothing else; an unknown placeholder or field is an error that names
  it. Checked 2026-11-23 on the local default originals (the 11-14 export, counts only):
  all four steps show as text, and the text written back renders the same prompt.
- **What a step may read** (`promptCatalogue`, `prompt-editor.mjs`): the columns of its
  table that run before it (the worker's run order), compiled in memory from the
  client's originals, so it works for a client with no tables yet; never a later step,
  a never-run column or a hidden column of ours. A column from a Clay original is
  written as its field id (rewritten to our key when the tables compile, as the
  original's own references are), one of the template's own by its key, so an own
  column a template adds before these steps shows up by itself. Fields: an AI step's
  answer fields (Clay's order), and for a JSON column the single fields its table reads
  from it. Names are unique (a second one gets " (2)").
- **The compile** (`prompt-overrides.mjs`, `templates.mjs` `applyPromptOverrides`):
  `ensurePipelineTables` reads the client's edits after choosing its variant and puts
  each one's expression in place of the original's prompt binding, in memory. The model
  setting, answer fields, table examples and run condition stay the original's,
  references are rewritten as usual, and the memory key follows the new prompt, so a
  changed prompt never reuses an answer (re-running pays OpenAI again). An edit is kept
  only when the templates compile with it. One that does not (the originals changed
  under it), whose original is missing, or whose stored expression is not of the
  editor's shape is left out on its own: that step compiles from its original, the
  table's note gets "; prompt edits not applied, the Clay original runs instead: P#61
  (...)" after the usual note (`variantOfNote` still reads the variant), and the client
  is never sent back to the default for it. The return carries `prompts: { applied,
  skipped }`. Before 139 is applied (checked with `to_regclass`) there are no edits.
- **Marks on the compiled steps:** `config.prompt_source`, "edited" or "clay", on the
  four steps (the grid's header menu says "Edited"); and `config.text_variant`: an
  edited step carries the client's own variant name (`variantName(tag)`), and so do the
  steps of its kind with no client text that the AI steps read or write (P#57, P#58,
  P#62; G#45, G#46, G#50). So an edited step runs for a client on `personalisation.tags`
  without `shared_text_ok`, even without its own Clay originals. An AI step of the same
  kind that is not edited keeps its variant (the client's own Clay text, or "default",
  which runs only with shared text on), and the editor warns: research edited alone runs
  and is paid for while the default's question AI stays off; question AI edited alone
  never runs (it reads the research). A tag with no variant name keeps the text variant
  it had.
- **The route** `GET/PUT/DELETE /api/enrich/prompts` (`requireRole` + `withTx`; manager
  reads, admin saves and resets). GET `?tag=` answers the four steps: source (edited,
  the client's own Clay text, or the default's), the text, the Clay original as text (or
  why it can't be shown), the placeholders, the edit's version, when and by whom
  (email), and `problem` when an edit does not compile now. PUT `{tag, kind, position,
  text, version}` (people 60 or 61, inboxes 48 or 49; version null when not edited), in
  one transaction of at most 20 s under the client's pipeline lock
  (`lockPipelineTables`): converts the text (400 with every placeholder error), compiles
  the templates with it and the client's other running edits (400 with the first line),
  writes the edit (version + 1; 409 `changed` on a stale version; the same text written
  the same way saves nothing) and its log row (text before and after), then compiles
  the client's tables again when it has any, in a savepoint (a client whose tables
  can't be compiled now keeps the edit for its next compile). DELETE `{tag, kind,
  position, version}` resets the same way. Both answer the GET shape plus `saved`,
  `recompiled` and `note`. The audit log gets lengths only (`enrich_prompt`), never the
  text.
- **The Clay tab:** "Client setup" beside "Inbound URLs" opens a wide sheet
  (`client-setup-sheet.tsx`) on the open table's client; any client of the shared client
  list can be picked; three tabs: Prompts (`prompts-tab.tsx`), Location and Question
  variable. `/leads/clay?setup=TAG&tab=prompts|location|question` opens it on load (the
  address is cleared when it closes). A personalisation AI step's header menu (People and
  General pipeline tables) and its cell panel have "Edit prompt", which opens the sheet
  on that step. The Prompts tab: a People/General switch and a card per step with its
  source, the text, placeholder chips that insert at the cursor, the Clay original
  (collapsed), Save, Reset to Clay original behind a confirm, and the note that rows
  already worked keep their answers ("Re-run this column for every row" pays OpenAI
  again). Text not saved asks before the page, the sheet, the client or the tab is left;
  a 409 loads the tab again and keeps the text typed. After a save the page reads its
  tables and the open table again.
- **Tests:** `node --env-file=.env.local scripts/test-prompt-overrides.mjs` (local database
  only, migration 139 applied; 81 checks, under 1 s): the conversion and its refusals,
  round trips on the fixture originals that render the same prompt, what a step may
  read, the compile in memory and the text variants, an edit compiled into the tables,
  reset, a broken edit left out with its note, the route through the TypeScript loader
  (roles, 400, 409, 404, the audit lines) and the Clay tab's wiring by source. Made-up
  `XQ1A` to `XQ1C` clients and `xq1` variants, removed at the end; it refuses while a
  client is on a pipeline switch list, while another client's row is held, or while a
  real tag starts with XQ1.

### Fit scoring (migrations 126 and 127)

Phase 3: one fit score (1 to 5) per company, shared by every client, a home-office flag
and a short reason; promotion of approved pipeline emails into `leads`; a gate that
keeps companies under the threshold out of every push and export for the clients it
covers; and, for companies already in campaigns, a review list and removal by a person.
**Everything ships off:** `fit_scoring.enabled` false, `fit_rule.prompt` null (the scorer
waits for the agency's rule; no code, migration, seed or test writes one),
`promotion.promote_to_leads` false and `fit_gate.enabled` false, each with an empty client
list (scoring has no list: it scores companies, not clients). With the gate off, every
push, count and export is exactly as before (127 proves
it for every client when it is applied; `test-fit.mjs` counts before and after).

**Fit scoring is kept for v2 (2026-11-20).** Clay had no fit score, so going live does
not wait for one: the rule, the scorer, the gate and their settings stay built and
switched off, and promotion no longer asks for any of them (no rule, model, gate or
score; `promotion.min_fit_score` is kept as stored and not read).

- **Tables (126):** `company_fit` (one score per company under its key: `domain`, its bare
  domain, never a free-mail, platform or directory domain, `fit_domain_exclusions`; else
  `name`, `lower(company)|lower(city)|STATE`), with its status (`scored`, `unscorable`,
  `manual`), model, rule version and inputs hash; `company_fit_keys` (every key the gate
  reads for a score: its own, its contacts' email domains, the name key promotion writes,
  a campaign lead's other key, each with `blocked` kept in step by triggers);
  `company_fit_queue` (priority 1: pushes waiting and the push-time check; 2: pipeline
  companies that pass, never a duplicate of another row since 164; 3: companies in
  campaigns); `fit_backfill_runs`,
  `fit_review_items`, `fit_review_leads`, `fit_removal_dry_runs`. `enrich_contacts` gains
  `promote_state`, `lead_id`, `batch_id`, `promoted_at`; `enrich_companies` gains
  `fit_reason`, `fit_key_kind`, `fit_key`, `fit_scored_at` (beside 124's `fit_score` and
  `home_office`); `bison_campaign_removals` gains `reason` (`misroute` or `fit`),
  `review_item_id`, `dry_run_id` and the status `fit_held`. **127:** `push_batches` gains
  the status `scoring` and `fit_total`, `fit_scored`, `fit_cursor`, `fit_claim_token`,
  `fit_claimed_at`, `fit_released_by`.
- **Functions:** `fn_bare_domain`, `fn_fit_domain_ok`, `fn_fit_domain_key(email, website)`,
  `fn_fit_name_key(company, city, state)`, `fn_fit_gate_settings()` (security definer),
  `fn_fit_gate_applies(tag)` (the gate on, the client's type in `fit_gate.client_types`,
  its tag or `*` on `fit_gate.tags`), `fn_fit_refresh_blocked()`, `fn_queue_fit_removals`
  (126); `fn_fit_condition()`, `fn_fit_for_leads(ids)` and new bodies of
  `fn_client_eligibility_conditions` and `fn_export_leads`, which append the fit condition
  only while the gate is on (127). ⚠ 127 refuses to run when either live body differs
  from 093's or 050's (a hash of the body; its own body passes, for a re-run), and
  refuses to commit when any client's eligibility would change with the gate off.
- **The scorer** (`scripts/lib/enrich/fit-score.mjs`, the enrich-worker's fit loop, its
  own loop beside the AI Ark loop): `fit_scoring.batch_size` companies a call (25),
  `calls_in_flight` at once (2), on `models.fit_score` (gpt-6-luna, reasoning effort low),
  no tools, one send per attempt; the rule is sent verbatim with a fixed format part (the
  companies as JSON with ids, and the answer format) that says nothing about fit. The
  facts sent are fields we hold (name, domain, place, industry, AI Ark's description, size
  and type, up to 5 titles of people held). A company missing from an answer is tried
  again alone, `unscorable` after 3 tries; an unchanged inputs hash skips the call; a
  manual score is never replaced. Before each call it checks the day's fit cap
  (`spend_caps.openai_usd_per_day.fit`, $25) and after it adds the cost. Idle while scoring
  is off, the rule or the model is unset, or `OPENAI_API_KEY` is missing; a billing
  refusal stops it until scoring is switched off and on again or the worker restarts.
  Scores are copied onto the pipeline's rows (`enrich_companies`), and the Companies
  template's `fit_score` and `home_office` columns (`fit_lookup`, free, never cached) show
  the shared score in the Clay section ("N of 5", "Could not be scored", "Likely a home
  office"); before 126 is applied they stay empty.
- **Promotion** (`scripts/lib/enrich/promote.mjs`, `src/lib/companies/promote-run.ts`;
  switch `promotion.promote_to_leads` with `promotion.tags`, set on the Companies tab's
  settings sheet like the other pipeline switches: admin, versioned, in the audit log):
  approved, usable, unheld contacts of listed companies blocked under no key. No fit score
  is needed: a company with no score is taken, and only one already scored under the
  gate's threshold (by the scorer or by hand), or found unscorable, is blocked (none while
  scoring is off and nobody scores by hand). The gate need not cover the client, and the
  rule and model need not be set. A person needs
  the outcome "Approved email" and no "*" in the name (a Preview's masked last name); an
  inbox's first name must not hold "undefined" (G#20's "<Company> Team" with no company).
  Promotion takes every address P#55 or G#44 can be traced to, as Clay does
  (`scripts/lib/enrich/email-verdict.mjs`, 2026-11-21; until then only Reoon's own
  approval counted). A person, in P#55's own order: Findymail (P#46), Prospeo (P#47),
  Anymail Finder with its own "valid" (P#48), Enrichley on Anymail Finder's address
  (P#49), AI Ark's own address (P#9) with Reoon's stamp (P#12) or Enrichley's (P#14),
  then the LinkedIn finders (P#51 Findymail, P#52 Prospeo, P#54 Enrichley on Anymail
  Finder's address). An inbox: Reoon (G#40), else Enrichley (G#42). The lead's
  `validation_status`: valid for Reoon, Anymail Finder and a VERIFIED Prospeo answer;
  valid or catch_all for Enrichley; NULL (sendable, no check claimed) for Findymail and an
  unverified Prospeo answer. Its source: the label alone for Reoon (exactly as before),
  else the label plus ", approved by Enrichley", ", found by Findymail" or ", found by
  Anymail Finder, approved by Enrichley". An address traced to none is held back, its
  `add_to_database` cell saying "No approval this address can be traced to (Reoon,
  Enrichley or an email finder's own answer)". Each contact carries its own source to
  `finishPromote`, which compares it. While `promotion.require_question` is on (it ships
  on), only contacts with a question, from a client that needs one: since 2026-12-21
  (`questionRequired` in `promote.mjs`, with the client's type and tag) a client whose
  `client_tags.client_type` is Non-Cleaning or OS (`QUESTION_EXEMPT_CLIENT_TYPES` in
  `scripts/lib/enrich/client-types.mjs`, letters only, any case) is promoted without one
  while personalisation does not cover it (personalisation off, or the client not on its
  list); on that list, with personalisation on, its question steps run (its own text or the
  shared one), so it needs one as before. Every other client needs one: a cleaning type, no
  type, and any other or misspelt type (fail closed: a new type waits for a question until it
  is listed). Only `client_type` counts: a tag ending "-OS" does not (`isOsClient` in
  `scripts/lib/questions/names.mjs` also counts such a tag as an OS client, for the export
  popup's question variable; this rule does not). The worker's `promoteDue` asks for it with
  each client's tag, and the readiness counts (`promoteCounts`, the fit panel's
  `question_for_client`) hold none back for want of one from a client that needs none.
  The Uploads page's engine imports them (strategy
  skip, never merged, `ON CONFLICT (email) DO NOTHING`), source "Companies (AI Ark)"
  (with who found or approved the address added, as above), in
  rounds of two batches (inboxes, then people, at most `batch_max`, 1,000, each), one
  round per client at a time. Started by a manager (`POST /api/companies/promote`) or by
  the worker (`POST /api/companies/promote/auto` with Bearer `AIARK_AUTO_ADD_KEY`; checked
  every minute, at most one round per client every 2 minutes, 10 before 2026-11-26; the path skips the session
  middleware). When the company has a score, the lead's keys become aliases of it; a
  company with none gets no key, score or alias from promotion.
  Promotion never takes an upload row (130): `projectContact()` writes no contact for
  one, and its found email goes to leads through the upload's own import instead (see
  "Upload no-email rows (migration 130)"). The leads a round makes can go on into the
  client's campaigns with no button: see "Automatic push of promoted leads (migration
  140)". A batch's final status is written after its contacts are settled (since
  2026-11-24), so a round still being settled stays live.
- **The gate** (switch `fit_gate.enabled` with `fit_gate.tags`; `threshold` 2,
  `client_types` Cleaning and Canada Cleaning, `require_scored` true). While it applies to
  a client: its eligibility gains the fit condition (counts, availability, the wizard's
  preview, the push-worker's final gate, retries, re-pushes and the validation worker);
  its pushes start in `scoring` (the push-batch route and `scripts/queue-repush.mts`) and
  the fit loop sets them `pending` once their companies are scored or unscorable; at push
  time, leads whose company has no score or no key are skipped ("company not scored yet",
  "no company key to score") and queued for scoring. While the gate is on at all: a push
  with no client tag is refused (409), the legacy `POST /api/bison/push` answers 410, and
  filtered and selected-row exports leave out bad fits (selected rows gain Fit score and
  Home office columns) unless an owner or admin asks for `includeBadFits`. A threshold or
  `require_scored` change marks `fit_gate_refresh.pending`, and the fit loop brings
  `blocked` up to date in batches of 20,000 ("Refresh pending" on the panel). An owner or
  admin can release a waiting push unscored (`POST /api/bison/push-batches/release`,
  logged); the push-time check still skips its unscored companies.
- **Companies already in campaigns:** a scoring run over every company in the Email Bison
  copy (`bison_leads`), started by an owner or admin after the estimate (companies, calls,
  dollars, days at the cap; `GET` and `POST /api/fit/scoring-run`), paged by key, 2 seconds
  between pages and no page while a push is gathering; it is also the "Re-score" after
  a rule or model change. The review list per client (`POST /api/fit/review/build`,
  `GET /api/fit/review`, `POST /api/fit/review/decide`; manager) groups the blocked
  companies by campaign (from push history and live campaign names; nurture campaigns
  never listed), with leads, sent, replied, interested and the oldest sync date; the copy
  is not re-synced first. `POST /api/fit/review/queue` (owner and admin, refused unless
  the gate covers the client) puts approved items in `bison_campaign_removals` as
  `fit_held` (never `pending`: a CHECK forbids it), leaving out repliers, interested and
  nurture leads.
- ⚠ **Removal is only by a person**, after a dry run:
  `node scripts/bison-campaign-removal-worker.mjs --reason=fit --tag=TAG --lanes=1 --dry-run`
  (reads each lead live, writes a `fit_removal_dry_runs` record, marks nothing), then
  `... --reason=fit --tag=TAG --lanes=1 --confirm=<dry run id>` (under 24 hours old,
  unused, the same client and install, its rows unchanged; each lead read live again
  before its DELETE). The live check fails closed: anything Bison's answer doesn't show
  is "cannot confirm" and skipped. `--reason` is required (the worker exits 1 without it);
  a misroute run needs `--reason=misroute` and never reads `fit_held` rows. The worker
  uses TLS only for a database that is not local.
- **Routes:** `GET /api/fit/state` (manager: the panel's status, never the rule's text);
  `GET`, `PUT /api/fit/settings` (admin: the rule and its version, the scoring switch,
  batch size, model; the only writer of `fit_rule`); `GET`, `PUT /api/fit/gate` (admin:
  logged, marks the refresh pending); `POST /api/fit/score` (admin: a manual score); the
  scoring run, review, promote and release routes above. Promotion's switch and client
  list are saved through `PUT /api/companies/settings` (the settings sheet). The fit
  panel sits on the Companies tab and on `/leads/companies/review?client=TAG`, and shows
  promotion's counts and Promote now; the push batches panel shows "N of M companies
  scored" and Release for a push waiting in `scoring`.
- **Settings (126):** `fit_rule` `{ prompt, version }` (null), `fit_scoring` `{ enabled,
  batch_size, calls_in_flight }`, `models.fit_score` `{ model: "gpt-6-luna",
  reasoning_effort: "low" }`, `promotion` `{ promote_to_leads, tags, min_fit_score,
  batch_max, require_question, source_label }` (the sheet edits only the switch and its
  tags; `min_fit_score` is not read since 2026-11-20), `fit_gate` `{ enabled, tags, threshold,
  client_types, require_scored }`, `fit_gate_refresh` `{ pending, since }`, and the fit cap
  in `spend_caps`. The tool stand-ins in `tool-standins.mjs` (our own guesses at a
  company name and a phone number, never Clay's) are used by no column: G#14 and P#29
  run the exact copy of Clay's normalize-company-name in `clay-tools.mjs` (2026-11-21),
  and G#35 and P#18 the exact copy of its normalize-phone-number (2026-11-21).
- **Tests:** stop the worker, then `node --env-file=.env.local scripts/test-fit.mjs`
  (local database only, migrations 125 to 127 applied; made-up `FTTEST_` clients and
  `.fttest.example` domains, removed at the end; about 30 s). No network: OpenAI, Email
  Bison and Google's DNS answer from stubs, the removal worker and the re-push script run
  as child processes with a Bison stub. The rule exists only in memory; the suite checks
  that with every switch off the counts, eligibility (against 093's body with 163's term
  helper), exports
  (against 050's), pushes and the AI Ark tab's auto-add list do not move. Promotion is
  switched on through the settings sheet's route and runs with no rule, no model, the
  gate off and `min_fit_score` 5; every row a sheet save writes is put back at the end.
  Promotion by verdict and the AI Ark pulls' people with no email (2026-11-21):
  `node --env-file=.env.local scripts/test-found-emails.mjs` (144 checks, about 1 s;
  made-up `PRTEST_A` and `PRTEST_B` with the fixture variant, leads under
  `.prtest.example`, all removed at the end; it turns `promotion` and `people_pipeline`
  on for its own tags only for the checks that need them and puts every settings row
  back): every verdict and source text; promotion end to end through the promote route
  and the real import (a Reoon person exactly as before, an Enrichley inbox, a Findymail
  person, an Anymail Finder and Enrichley person, an untraceable address held back, a
  second round adding nothing); the pulls' copy (off: nothing copied and no table made;
  on: the right rows held with their inputs, the `find_email` cells and the source row's
  counts; a second call copies nothing; a deleted People row is not put back; a run whose
  client's tables can't be made waits; a demo run and an unfinished run are never
  taken); the release, the hand-back and the AI Ark add with the finder's source and
  status and the question; and the worker's wiring.
- ⚠ **Rollout order:** 125, then 126, then 127 (run 127's read-only body check first),
  then the web push and the worker upload (its heartbeat must list `fit_scoring`). Put a
  client on `fit_gate.tags` only once the rule is set and scoring is on: until its
  companies are scored, its pushes wait in `scoring`. The gate covers a client before any
  removal for it, so a removed bad fit can't be pushed straight back. Promotion does not
  wait for the gate (since 2026-11-20).

### LinkedIn sources (migration 128)

> **Off the screens since 2026-12-14** (phase 3 of the Clay work, see "LinkedIn pulls on
> Clay's search"): the LinkedIn pull moved to Clay's own search on the Clay tab.
> `LINKEDIN_ON_SCREENS` (false, in `src/lib/linkedin/types.ts`) keeps the AI Ark tab's source pickers, the LinkedIn plan boxes,
> the LinkedIn (AI Ark data) card and the settings sheet's block from being drawn; migration 159
> (data only, run after the Clay pilot) switches `linkedin_sources` off with its client list
> kept. **Everything below is kept, so it can come back:** its data (the pulls, people runs,
> deliveries, rows and `client_linkedin_settings` with its log and Clay lists), its history
> (a pull's or run's `LINKEDIN_SHOWN` badge is still drawn), its stored labels, its engines, its
> routes (they refuse while the switch is off) and its settings (a sheet save sends them back
> unchanged). To bring it back: `LINKEDIN_ON_SCREENS = true` (one push), then the switch on
> again for its clients (`UPDATE enrich_settings SET value = jsonb_set(value, '{enabled}',
> 'true') WHERE key = 'linkedin_sources'`, with a go). Each client's own places and excluded
> keywords, which Clay's searches use too, are edited on the Clay tab's search panel now (the
> same card as `variant="clay"`). The lead runs' two LinkedIn steps start Clay pulls since step
> 4 of the Clay work: no lead run starts a LinkedIn (AI Ark data) search any more.

Phase 4: each client's two Clay LinkedIn searches ("Find companies" and "Find people")
rebuilt as AI Ark searches with the source `linkedin`: LinkedIn company pulls
(`aiark_company_runs.source`) and LinkedIn people runs (`aiark_people_runs.source`), worked
by the same engine, tables and Companies template as the AI Ark ones. **Ships off:**
`enrich_settings.linkedin_sources` `{ enabled: false, tags: [], people_per_company: 13 }`.
With it off, the AI Ark tab, company pulls, people runs, pushes and exports behave as
before 128; only viewing and editing each client's LinkedIn settings works, and that
spends nothing.

- **The same for every client** (`scripts/lib/aiark/standard-filters.mjs`, `filtersFor` with
  scope `linkedin`): the standard filters of `cleaning-filters.mjs` (titles, excluded
  titles, sizes, excluded industries, company types and keywords) whatever the client's
  type. A client's saved AI Ark people filters (`client_people_filters`) replace the titles,
  sizes and industries; the standard keywords and company types always go. The AI Ark tab
  keeps its own rule (standard filters for `Cleaning` clients only): one function, two scopes.
  Since P3 (2026-12-12) both scopes read one list order: a save, then the client's Clay lists,
  then the standard lists (see "One list order: the Clay lists in AI Ark searches (P3)").
- **Each client's own Clay search lists (migration 147, 2026-12-05, user: "load them", so a
  LinkedIn pull finds the people Clay did):** `client_linkedin_settings.clay_filters` holds,
  per client and kind, the job titles, the title match (Clay's smart is `SMART`, "contain"
  `WORD`, exact keyword match `STRICT`), titles left out, seniority, company sizes (Clay's
  bands as AI Ark ranges, touching ones joined, clipped to an employee range), industries
  to find and to leave out, and people a company of the client's Clay search
  (`scripts/lib/aiark/clay-lists.mjs`). When a row holds them and nothing is saved on the AI
  Ark tab, that client's LinkedIn searches use them in place of the standard ones
  (`filters.from` `clay`; the standard keywords, the competitors list and company types
  still go), and a LinkedIn people run takes its people a company over the settings sheet's
  (under a save too: a save holds no people a company). ⚠ Until P3 (2026-12-12) they also
  won over a save; since P3 a save on the AI Ark tab comes first, and the AI Ark searches
  read them too for a client on "Clay lists in AI Ark searches" (see "One list order: the
  Clay lists in AI Ark searches (P3)"). An industry is sent as AI Ark's exact catalog value
  (`scripts/lib/aiark/industries.mjs`: static.ai-ark.com/ark/industries.csv as read
  2026-12-05, 902 values, plus LinkedIn's pre-2022 names for the same industry, e.g.
  "Government Relations" is "government relations services"); LinkedIn's finer 2022
  industries ("Courts of Law", "Hospitals") have no AI Ark value and are not mapped to a
  broader one (that would leave out more than the client asked): they, Clay's job functions,
  its keywords to find and a seniority AI Ark lacks are kept in `not_sent` with why and shown
  on the AI Ark tab, never sent. Rebuilt by the seed from the Clay copy (each search's
  profile, then its delta, then `clay_form.fields`, as the copy's how_to_read says); a kind
  copied from the other kind, or a search the copy holds no settings for (22 of the 302
  picks), stores none and keeps the standard filters. `--clay-filters-only` (with
  `--apply`) writes this column alone into rows that exist, leaving places, keywords, notes
  and flags as stored; each write is logged. No person edits it, so a manager's save keeps it.
  Measured on the copy (280 searches): 0 errors; per search about 9 industries left out are
  not sent; 61 searches take 13 people a company, others 3 to 17.
- **Better people, no repeats, pulls on the Clay tab (2026-12-08, no migration; user: "fix
  both, check leads before buying", "it should be in clay tab section only").** The first live
  LinkedIn test (one client, 30 bought) found 22 founders of companies with 2 to 10 staff, no
  facility or office managers (21 of 982 seen: AI Ark ranks founders first, and a Look read
  500 of 10,565 matches a search), and 5 people already leads under another company spelling.
  - *By role* (`linkedinPeopleRequests` with the people tracks, `titlesByRole`): the client's
    titles go out in searches of their own per role, `ROLE_ORDER` facility and office,
    operations, owner or CEO, then the other titles; each `buildRequests` call is a role's
    titles x the place groups. The pages are spread so a Look reads no more than the unsplit
    search would (`pages_per_search` x unsplit searches, divided over the split ones, at
    least 1 each; stored as the run's `filters.pages_per_search`, the split in
    `filters.roles`). A split with a blocker or over `MAX_REQUESTS` goes out unsplit.
  - *Buy order* (`pickArea` with `order: AREA_PICK_ORDER`): facility and office first, then
    operations, then owners or CEOs, then other titles; companies still in the order AI Ark
    first showed them, which the role split makes facility-first. An owner or CEO at a
    company the Preview gives fewer than 11 staff (`smallCompanyOwner`) is neither bought nor
    copied; unknown size is kept. AI Ark tab people runs keep the old order and no skip.
  - *Leads before buying* (`byDomainAndMask` in `client-checks.mjs` lead_lookup): a masked name
    ("Pa***i") is looked for at the company's web domain. ⚠ Corrected 2026-12-08: this runs only
    when the domain is known, i.e. in AI Ark tab people runs (the Companies table's domain). A
    LinkedIn Look's People Preview carries no company domain (see "Preview has a masked last
    name and no LinkedIn or domain" above), so `factsOf`'s `company_domain` is always empty
    there and the check never fires; the tests passed on fixtures with `link.domain`. No cheap
    way to get it before a buy exists: AI Ark's company search has no company-id filter, a
    name search or People Search costs more than it saves, and the free sources
    (aiark_companies, aiark_people by company) covered 50 of the 913 companies of the 12-07
    Look and none of its 30 picks. A lead filed under another company spelling is caught
    after the buy, by its address. Lookups: first@, firstl@, first.l@ exactly, and narrow ranges of
    the email index for first.la…, firstla…, fla…, f.la…, first_la…, first-la… (3+ letters),
    read from the index alone; the name must fit (first name equal, last name fits the mask).
    ⚠ A whole first name as a range ("dan…", "michael…") read up to 70 MB a lookup on
    production, so it is never one; the Bison copy (plain index scan, a heap read per entry)
    gets the exact addresses only. About 0.2 s a person from outside Sydney, mostly the round
    trip. It would have caught 4 of the test's 5; the 5th's address belongs to a lead with
    another name.
  - *UI (2026-12-08 to 2026-12-12)*: the pull panels left the Companies tab for a sheet on
    the Clay tab (`src/components/clay/pull-sheets.tsx`, opened by **Pull companies** on a
    client's Companies table and **Find people** on its People table, and by the Companies
    tab's `/leads/clay?client=TAG&kind=people&pull=people`). Since 2026-12-12 they are on
    the AI Ark tab and the sheet is gone: see "Pulls on the AI Ark tab" below. The LinkedIn
    box's "Lists used" line says where the lists come from (`filtersFrom`: clay, saved or the
    standard ones), and its "Show the lists" shows them all (see "Every list in full" below).
  - *LinkedIn is the panels' default (2026-12-08, user: "make linkedin the default in the
    panels")*: Pull companies and Find people open on Search = LinkedIn whenever
    `linkedinWhyNot` finds nothing against it (switch on, client listed, the pipeline it needs
    on, a worker that does LinkedIn), and on AI Ark otherwise. A manager's own pick of a source
    stays until the section or the client changes (the panels are keyed per section and
    client, so it resets); the people panel waits for its setup before choosing, since a
    null reason while loading is not "usable". The switch was put on for 106 clients the same day (enrich_settings).
  - *A linked client never lands on another client's table (2026-12-08)*: the Clay tab's
    `?client=TAG` link (the Companies tab's Pull companies / Find people) used to fall back to
    the first client's Companies table when TAG had no table of that kind, and its pull sheet
    then opened for THAT client. Now TAG's own tables of another kind open first; with no
    tables at all, TAG keeps its own "no Clay tables yet" card (`bareTag`), which since
    2026-12-12 sends it to the AI Ark tab (Open the AI Ark tab: `?client=TAG&section=
    pull-companies`). Its first pull there makes all three tables (`ensureTemplateTable` and
    `createPeopleRun` call `ensurePipelineTables`).
- **Pulls on the AI Ark tab, and the name "LinkedIn (AI Ark data)" (2026-12-12, no
  migration; the client, testing: "Keep AI Ark and Clay separate in the UI: AI Ark company
  and people pulls live only in the AI Ark tab, and the Clay tab is only Clay. Data from
  both can still land in the same tables", and "Which source is 'LinkedIn'? Is it Clay's
  Find Companies/People from LinkedIn or AI Ark?").** This reverses 12-08's "it should be
  in clay tab section only" for the pulls: don't move them back.
  - *The AI Ark tab* has three sections once a client is picked (`?section=`,
    `src/lib/aiark/sections.ts`: `sectionOf`, and `aiArkHref`, the one link format):
    **Pull people** (the people pulls, unchanged, the default), **Pull companies** and
    **Find people** (`src/components/aiark/pull-panels.tsx`: the Clay sheet's body, moved as
    it was: read when the section opens, polled every 5 s while something is worked, else
    every 20 s, a hung request dropped after 30 s, Cancel, and the AI Ark balance read again
    when a pull starts or ends). The strip and the two panels need only the client, so
    they open even when the tab's own setup (`/api/aiark/setup`, up to 5 s for the
    balance) failed; Reload reads them again too. The client's rules, its People filters
    and the LinkedIn (AI Ark data) card stay on the left in every section; a section switch
    is a `router.replace` on the same page, so nothing on the left loses its edits. The
    panels' edit links (an `onEdit` callback, no navigation) scroll to the People filters
    (element id `people-filters`) or to the LinkedIn card (`linkedin-searches`), opened on
    the search they name (the page holds the card's `kind`). A People filters save, a
    LinkedIn save and Reload make the panels read their setup again (`reloadKey`), not
    remount them: a count stays while the versions it was made for are current, so a
    LinkedIn save leaves an AI Ark search's count standing.
    While the People filters hold edits not saved (`edited`, not `dirty`: a client with
    nothing saved and nothing changed has nothing to save), both sections say the pulls
    use the saved filters. The AI Ark source is "AI Ark search" in Pull companies and "At
    its companies (AI Ark)" in Find people (people at the companies in the client's
    Companies table).
  - *The Clay tab* has no Pull companies or Find people: its "no Clay tables yet" cards
    and an empty pipeline table point to the AI Ark tab. An old link
    (`/leads/clay?client=TAG&kind=…&pull=companies|people`) goes to
    `/leads/ai-ark?client=TAG&section=pull-companies|find-people` (with no `?client=`, the
    AI Ark tab asks for one), and no table opens while it does. Its "AI Ark runs" tab and
    run picker stay as they were (removing them was not agreed): the AI Ark tab's "Open
    table" lands there, and "Add to the database" for a cancelled pull lives there. Since
    2026-12-17 the Clay tab also holds the one pull (one size for AI Ark's and Clay's
    company searches and Clay's two people runs, a client run with the trigger `pull`): it
    starts AI Ark's company search as a stage of that run, never the AI Ark tab's panels,
    which stay on the AI Ark tab with their filters, their pulls and Count matches (see "The
    one pull on the Clay tab, and the Maps pull").
  - *The Companies tab*'s card (since 2026-12-17) says the one pull is on the Clay tab and
    links it first ("The one pull", `pullHref`), then its Pull companies and Find people
    buttons, which open those AI Ark tab sections.
  - *The name (all but the badges off the screens since 2026-12-14, `LINKEDIN_ON_SCREENS`):*
    every screen calls the source **LinkedIn (AI Ark data)** (`LINKEDIN_SHOWN`
    in `src/lib/linkedin/types.ts`): the source picker, run badges, the plan box, confirms,
    the Start button, the LinkedIn card (title, pill, preview, toasts), the settings
    sheet's switch, client list and hints, the candidates' hints and the Lists page. Its
    hint (`LINKEDIN_ABOUT`): "An AI Ark search that uses the client's places and keywords
    from its Clay LinkedIn search. It runs on AI Ark and uses AI Ark credits. Clay is not
    used." Nothing in the repo says where AI Ark's own data comes from, so no screen calls
    it LinkedIn's data. Stored values don't change: `LINKEDIN_LABELS` (`isLinkedinSource`
    matches row sources by the "LinkedIn" prefix), run and source values, audit details,
    and the server's and worker's messages (route refusals, plan notes, stop reasons),
    which `test-linkedin.mjs` pins. So a route's refusal toast, a plan note and the
    Companies list's stored "LinkedIn (AI Ark)" still say LinkedIn; the panels check the
    switch, the client list and the worker first, in the new words.
  - *Tests:* `node scripts/test-tab-split.mjs` (no database, no network): the move, the
    redirect, the links, the labels, the edit links, and `LINKEDIN_LABELS` unchanged.
- **Every list in full, and plain words (2026-12-12, no migration, web only; the client,
  testing: the filter summary "says 'and 7 more' without showing them", and "Too many
  terms: candidate, picked, bought before, outside service area, start look, most people.
  We don't need to see all of this; it just needs to run correctly. One lead showed both
  picked and bought before").** The "and 7 more" was most likely the 13 standard
  industries left out that a cleaning client with nothing saved gets (6 were shown).
  - *Lists:* no list on the pull panels, the people panel, the AI Ark tab or the LinkedIn
    card is cut any more. `FullList` (`src/components/companies/list-parts.tsx`) shows every
    value as a chip, with its count and where the list comes from; past 24 it opens with
    "Show all N" and then scrolls. The Company filters card (now "Company filters (AI Ark
    search)") shows both industry lists in full and says what the client's LinkedIn (AI Ark
    data) search uses instead (`setup.linkedin.filtersFrom`: its own Clay lists, these saved
    filters, or the standard lists). The AI Ark search card ("What an AI Ark search asks
    for", "Used when Search is AI Ark"; the Start button's reason names it) lists every
    place searched and left out ("N of M sent" past the 300 a search takes), the industries
    to find and to leave out, and splits the entries that can't be placed in two: places
    not searched, and places to leave out that are not sent as left out. The place lists
    come from `placeLists(targeting, geo)` (scripts/lib/aiark/filters.mjs; a place sent
    under several names, New York City (with its boroughs) or The Bronx, is listed once and the plan's note
    names them all), which
    `companyPlanView` (`placeList`, `excludePlaceList`) and the AI Ark tab's `planView`
    (`placeList`, its Locations row, with the entries that can't be placed listed in full
    there too) add for the page only: the builders' own answers don't
    change (test-companies' A2 hashes `buildRequests`' whole answer) and nothing stored on a
    run grows. The LinkedIn box gets "Show the lists" (GET
    /api/aiark/linkedin-settings?kind=, no AI Ark call; "These lists changed since this page
    loaded" when its `searchVersion` is not the plan's `version`): `LinkedinLists`
    (`src/components/aiark/linkedin-lists.tsx`) shows the Clay values not sent to AI Ark
    first, each group under its own reason (some have no AI Ark value; Clay's job functions
    and keywords to find are not carried over by choice), then titles, sizes, industries,
    every place (searched, not searched, narrowed, left out, not matched) and every keyword
    list. The LinkedIn card uses the same parts (`onCard` leaves out what it edits, and its
    not-searched places and checked-after keywords follow its unsaved preview); its narrowed
    places and a refused save's reasons show in full. The people panel lists the titles
    left out and each role's title words in full. Still counts only: a client's exclusion
    terms (listed on the Clients page, linked from the card) and the LinkedIn box's figures
    until Show the lists.
  - *Words* (`src/lib/companies/plain-words.ts`, no React, so the screens and test-people
    use the same ones): the people-found table has one **Result** column in place of
    Screen and Pick (`personResult(candidate, run status)`, its hint on hover): "Passed
    checks" while the run is queued, going or waiting for approval, "Passed checks, not
    chosen" once it ended; "Chosen to buy"; "Backup"; "Bought"; "Bought, no email found (no
    charge)"; "No answer from AI Ark (counted as 1 credit)"; a LinkedIn run's chosen person
    bought before reads "Chosen: reuse earlier copy free" (never "Picked" and "Bought before"
    together). A person bought in an earlier pull reads "Already bought: reused free" with a
    row, "Already bought" / "Already bought, not chosen" when we hold their email and this
    run didn't choose them, and "Already bought, no email: skipped" only when we hold none:
    `candidatesPage` now answers `has_email` (aiark_people), since a LinkedIn run copies
    nobody until it buys. Look is "search" ("Start people search", "Start demo search"),
    "Most people" is "Buy up to N people", "Waiting for Buy" is "Waiting for approval to
    buy", track is "role", held is "already in the database" (only that meaning: the Clay
    row status Held is another thing and stays), "copied free" is "reused free", a company
    pull's `bought_before` is "paid for again (already bought in an earlier pull)", settled
    is done. A run shows one line, "N found · N chosen (to buy or reuse) · N bought (N with
    an email) · N reused free · N credits" (a LinkedIn run's chosen include people it reuses
    free), plus its stop reason or error; who the free checks left out, titles per role,
    pages, page limits and AI Ark not answering go under a closed **Details** (`Details` in
    list-parts.tsx), as do plan notes and the long cost reasons on the pull panel, the people
    panel, the LinkedIn box and card, and the AI Ark tab (plan notes; a run's skipped
    counts). Blockers, stop reasons, errors and every credit figure in the confirms stay in
    view. The role words are described as the Clay templates' role steps, the same for
    every client (`people_tracks` is one shared setting). Also the Companies tab's chips,
    the settings sheet's people section (labels and hints, and the matching validation
    labels in `settingsInputOf`) and the people routes' refusals.
  - *The Clay grid:* the two `pulled_before` columns that meant opposite things under one
    name are now "Paid for again" (Companies table: AI Ark returned a company an earlier
    pull bought, and it was paid again) and "Reused free" (People table: a free copy of a
    person an earlier run bought). Display names only: the key, the cells and the AI Ark
    run tables' own "Bought before" column (and its outcome "Bought in an earlier run") are
    as they were. `syncTemplateColumns` writes the names, from the web (a pull or people
    run) and the worker alike, so a client's tables show them after their next sync, and
    until the enrich-worker carrying this commit runs, its syncs write the old names back.
  - *Kept as stored and as tests pin them:* verdict and pick codes, outcome values (the
    Companies tab's chip links filter on them), enrich_sources labels, the change-log texts
    ("most people a run"), "people tracks are not loaded" (people-runs.mjs and the people
    runs route), "No company of TAG is ready", the worker's stop reasons ("exclusion
    lists"), the grid value "Outside (head office)" and its note (the worker writes them:
    left out so old and new words don't mix), and the AI Ark tab's 600-character rule
    beside "Leave out industries".
  - *Tests:* `test-people.mjs` B14 (every verdict x pick x run state, the run line and
    Details, the route's `has_email`, no jargon left), `test-companies.mjs` A1b
    (`placeLists`, both plan views, the panel's source), a `placeLists` check in
    `test-aiark.mjs` A1, and `test-tab-split.mjs` (the candidates' hints now live in
    plain-words.ts).
- **Each client's own, per kind** (people, companies): places to search, places left out
  and excluded keywords in `client_linkedin_settings` (server-only, RLS on, no policy),
  in `client_targeting`'s place format. Seeded from the client's newest Clay search of each
  kind by `scripts/linkedin-seed.mjs --file <normalized.json> [--apply]` (a dry run unless
  `--apply`; the file is the Clay copy, version 3, read from outside the repo, which it
  refuses); Clay values it could not place are kept as "not placed", shown, never searched.
  The seed never writes over a person's save. Every save and seed write is logged with the
  lists before and after in `client_linkedin_settings_log` (server-only); the audit log
  gets one line of counts only, since every signed-in user can read it.
- **A client with no row** (no Clay search, and every later client) searches its rules'
  places (`client_targeting`, read live) and the shared starter keywords
  (`enrich_settings.linkedin_starter_keywords`, written by the seed, empty until then). Its
  first save on the AI Ark tab makes its own row from exactly what was shown. No row and no
  starter list: its searches are blocked.
- **Keywords sent:** the standard ones first, then the built-in competitors list (see "The
  built-in competitors list in AI Ark searches"), then the client's own, once each (case
  aside), on a company's name, industry and description, as far as AI Ark's request holds them
  (1,900 bytes and 300 values, `accountFilters`). The rest are **checked after the pull (AI
  Ark limit)**, never dropped: every keyword of the union (standard, the list and own) is checked
  after the pull, free, before anything more is spent on a company or person or a row is
  listed. A LinkedIn
  pull or run keeps the union in `filters.linkedin.keywords` (`union`, `sent`,
  `checked_after`); the matcher is AI Ark's own whole-word match (`companyKeywordHit` in
  `client-checks.mjs`, as `hasWords`: the keyword's words, in order and side by side,
  case-insensitive, in the name, industry and description), so a short keyword never
  excludes a longer word that holds it ("pub" is not "Public Safety", "housing" is not
  "Warehousing") and a plural is another word, as in the standard list's pairs ("cleaning
  company", "cleaning companies"). Company rows: `client_exclusions` reads the pull's union through the
  row's `linkedin_run` input and a match is Excluded, naming the keyword, so nothing later
  works it; a row with no `linkedin_run` is judged exactly as before 128. People: a Look
  excludes a person whose Preview company matches, and after a Buy the person's full company
  record (with its description) is checked again, with the sheet terms, before any email
  step: a match ends the person Excluded, with no People row. The sheet's `exclude_terms` are
  not sent on LinkedIn searches; they are checked after the pull, as for every row, with
  their own matcher (`companyTermHit`: the client term rule in the name and industry, whole
  words in the description), as the send gate matches them.
- **Places: never outside the sending rules.** A LinkedIn search covers only places the
  client's rules (`client_targeting.include_locations`) allow: an own place the rules cover
  (its city, state or country key) is searched; an own state or country they don't cover
  is searched as the rules' places inside it; an own city they don't cover is **not
  searched** and listed so ("not searched: outside the client's sending rules", on the AI
  Ark tab and in the run's `filters.linkedin`); places the rules leave out are left out. A
  client whose rules hold no places is not narrowed. Nothing left: the search is blocked,
  never sent without places. The stored lists never change for it: adding the places to
  the client's rules (Clients page or the onboarding sheet) brings them in. Rows are still
  judged against `client_targeting` (LinkedIn pull rows by their head office alone,
  `hq_only`; a people candidate outside the area is never bought). The narrowing is
  `narrowPlaces` in `linkedin-settings.mjs` (the resolver's `search`: `include`,
  `notSearched` with why, `replaced`); the builders send `search.include` only, and the run
  keeps `places`, `places_not_searched` and `places_replaced` in `filters.linkedin`.
- **LinkedIn company pulls** (`createCompanyRun(..., { source: "linkedin", targeting })` in
  `company-runs.mjs`, `targeting` = `linkedinTargeting(effective)`): the run's `source`
  column is `linkedin`, the bought rows' source kind `linkedin` (label `LinkedIn company pull
  (AI Ark)`), and the free registry copy takes only companies whose head office
  (`aiark_companies.hq_keys`, filled for rows bought before 128 when first read) is in the
  places searched. Every row it writes carries the inputs `hq_only` and `linkedin_run` (the
  pull's id): `client_office` judges the head office alone ("Outside (head office)" when it
  is outside the client's area, though AI Ark found the company by any office, so such a row
  is paid for) and `client_exclusions` the pull's keywords. **One row per company:** a later
  AI Ark pull that meets a LinkedIn row of the client (its free copy or a bought page) takes
  it over: both inputs cleared and the row queued again, judged from then on as an AI Ark row
  on any office. The Companies tab shows these rows' source as "LinkedIn (AI Ark)".
- **LinkedIn people runs** (by area, `scripts/lib/aiark/linkedin-people.mjs`, reached from
  `people-runs.mjs` through `peopleSourceInfo(source).look === "by_area"`, which hands it its
  own helpers so it never imports `people-runs.mjs` back):
  `createPeopleRun(..., { source: "linkedin", version })` refuses
  (409) unless `linkedin_people` is on for the client, with a run of either source going,
  on a changed version (`changed`) and with plan blockers; it needs no Companies table rows
  or tracks first. **Look:** each search paged up to `pages_per_search` (1 credit a page)
  with exclusion lists of the people this client's LinkedIn runs already looked at and the
  registry's bought people, inside the shared daily list budget (`listsMadeToday`, 45 a
  day, now counting people runs' lists); without the lists it needs, the run stops before
  paying for a page. Free screen: `no_company` (AI Ark gives no company), `outside` (the
  person's own place, or a Preview company whose offices are all outside the area),
  `excluded` (the client's terms or any LinkedIn keyword on the Preview company), held,
  bought before. Candidates keep AI Ark's order (`seq`) and no company row yet; the
  Preview's company objects are kept in `aiark_people_preview_companies` (server-only,
  removed with the run). **Pick:** at most `linkedin_sources.people_per_company` (13) a
  company, less the usable contacts already held there; people with a track phrase first,
  then AI Ark's order, every company's first person before any second; at most `max_people`
  bought (copies of people bought before with an email are free and not counted). **Buy**
  (a manager's click unless `auto_buy`): Export Single per pick after the registry is
  checked again; the full company record is checked again (terms, keywords, offices); the
  company is brought in from the registry, else the person's own company record (with its
  domain), else the Preview's object (no domain), never by a Company Search, labelled
  `LinkedIn people (AI Ark)` and judged on any office (no `hq_only`); the People row gets
  `found_by` `linkedin` and, as D13 says, the city and state of the company's office in the
  client's area (head office first). A LinkedIn people run is no people source
  (`PEOPLE_SOURCES` is `["ai_ark", "clay"]` since 2026-12-17, `clay` being run 2's live ask:
  see "The AI Ark company rows' hold" under "The one pull on the Clay tab, and the Maps
  pull"); its entry only counts as having looked, so the AI searches never wait for a
  LinkedIn run; P#27 stays behind `linkedin_profile_reads` (off). Known
  limit: a company first brought in from a Preview object keeps no domain, and later picks
  at it reuse that row.
- **Versions:** a save sends back the lists' version (409 `changed` when the row, or for a
  client with no row its rules or the starter list, changed since the page loaded them); a
  LinkedIn count, pull or people run sends back the search's version (`linkedinVersion`),
  which also covers the rules and the saved AI Ark filters.
- **The AI Ark tab** (`src/components/aiark/linkedin-settings-card.tsx`, under People
  filters; routes `GET`, `POST` (preview, nothing written) and `PUT
  /api/aiark/linkedin-settings`, manager and up): per kind, where the lists came from (the
  Clay search, copied from the other kind, saved by whom, or the rules and starter list),
  the seed's flags and notes, the editable lists, the values not placed (Use a suggestion,
  or Remove), the standard filters read only, what a search would send (searches, places
  searched, not searched, keywords checked after the pull, blockers), the switch for the
  client, and the log. Edits are kept per client while the page is open.
- **The pull and people panels** (the AI Ark tab's Pull companies and Find people since
  2026-12-12; the Companies tab until 12-08, then a sheet on the Clay tab): a Search control
  ("AI Ark search" or "At its companies (AI Ark)", and "LinkedIn (AI Ark data)") on the pull
  panel and the people panel; LinkedIn is disabled with its reason while the switch is
  off for the client, the pipeline it needs is off, or the worker lacks the capability.
  Counts, pulls and runs send `source: "linkedin"` and `linkedinVersion`; the pulls and
  people runs show their source.
  Refusals are 409s with the reason: LinkedIn off or the client not on its list, company
  pulls (for a company search) or people runs (for a people search) off or the client not
  on their list, a worker without `linkedin_sources`, a pull or run of either source going
  (one of each per client), the search changed, a balance under the people runs' minimum;
  a blocked plan is a 400 for a count or pull and a 409 for a run. A LinkedIn people run
  needs no Companies table or tracks first: it brings each bought person's company in. Its
  Buy (`POST /api/companies/people/runs/buy`) is also refused (409) while LinkedIn is off for
  the client or the worker lacks `linkedin_sources`, and the worker stops a LinkedIn run
  before its next paid call once the switch is off. Switching off does not stop a company
  pull already queued or running (as for AI Ark pulls): cancel it on the tab. A LinkedIn
  candidate not bought yet is listed with its company's name from the Preview.
- **Settings:** the settings sheet (admin) edits the switch, its client list and the people
  a company (1 to 100) for LinkedIn people runs. `linkedin_sources` is optional in `PUT
  /api/companies/settings`: left out, what is stored is kept. A LinkedIn company search also
  needs company pulls on for the client (`linkedin_companies`), a people search people runs
  (`linkedin_people`). The worker's heartbeat lists `linkedin_sources` once it works both.
- **Migration 128** adds `aiark_company_runs.source` (`ai_ark` for every older pull), the
  `linkedin` people run source and source kind, nullable `company_row_id` and `company_id` on
  `aiark_people_candidates` with the `no_company` verdict and `seq`,
  `aiark_people_preview_companies`, `aiark_companies.hq_keys` (GIN index), the
  `enrich_contacts` LinkedIn URL index, `client_linkedin_settings` and its log, and the
  settings rows `linkedin_sources` (off) and `linkedin_starter_keywords` (empty).
- ⚠ **Migration 128 must be in the database before this code runs:** the pulls list reads
  `aiark_company_runs.source`, every company pull writes it, and the worker's people runs
  and copy steps read the new columns. Order: 125, 126, 127, then 128.
- ⚠ **Migration 147 must be in the database before the code that reads `clay_filters`:** every
  read of a client's LinkedIn row selects it (the AI Ark tab's card, counts, pulls and people
  runs). It adds the nullable column and a check (an object or nothing), nothing else.
- **Tests:** stop the worker, then `LITEST_TMP=<folder outside the repo> node --env-file=.env.local
  scripts/test-linkedin.mjs` (local database only; made-up `LITEST_` clients, invented places
  and keywords, removed at the end; every setting put back). No network: AI Ark answers
  through the demo transport and `fetch` refuses every address. Part R runs the routes for
  real through the TypeScript loader. Part Q and C10d (147) cover the Clay lists: the industry
  list and renames, a search rebuilt from a made-up copy, its lists as AI Ark filters, the
  resolver and request bodies, a people run's people a company, the seed's writes, a
  manager's save keeping them and `--clay-filters-only`. The six suites of phases 2 and 3 must
  still pass.

### One list order: the Clay lists in AI Ark searches (P3, no migration)

2026-12-12, the user: "yes start step 3 and 4" (step 3 is the build plan's P3, "One list
order; AI Ark searches use Clay lists", with the decision "one list order for both
searches"). The AI Ark
searches and the LinkedIn (AI Ark data) searches pick their titles, sizes and industries in
one order (`filtersFor` in `scripts/lib/aiark/standard-filters.mjs`, written once):

1. the lists a manager saved on the AI Ark tab (`client_people_filters`, the People filters);
2. else the client's own Clay lists (`client_linkedin_settings.clay_filters`, migration 147,
   read through `clayFiltersOf`): the people lists for people searches, the company lists
   (sizes and industries only) for company searches;
3. else the standard cleaning lists (`cleaning-filters.mjs`; on AI Ark searches only for a
   client whose type is exactly `Cleaning`, on LinkedIn for every client);
4. else none: a non-cleaning client with no lists is refused with the plan's plain reason
   ("Choose job titles, seniority or departments first …", code `no_people_filters`), as
   before; its company pulls ask for any size and industry, as before. A weekly top-up pull
   of such a client is refused with "… has no lists for AI Ark searches …" (the Low places
   tab says "No lists for AI Ark searches").

- **LinkedIn's order changed to match:** before P3 its Clay lists won over a save. No client
  had a save (0 rows in `client_people_filters` on 12-11), so no live LinkedIn search
  changed. A save holds no people a company, so a LinkedIn people run keeps the Clay
  search's under a save. The resolver's `filters.clayStored` says the row holds Clay lists,
  used or not (the LinkedIn card says a save replaces them).
- **The switch "Clay lists in AI Ark searches"** (`enrich_settings.aiark_clay_lists`
  `{ enabled, tags }`, flag `aiark_clay_lists`; settings sheet, admins): **ships off, no
  client**, and a missing row reads as off, so it needs no migration (the sheet's first save
  that changes it makes the row). The AI Ark searches read the Clay lists only for a listed
  client (`aiArkClayLists` in `scripts/lib/aiark/start-run.mjs`: off, the lists are not even
  read, and every answer is exactly as before P3). It covers the AI Ark tab's Pull people
  (setup, count, `startRun`), the weekly top-up's pulls (`preparePull`, and `startRun` for
  their start), Pull companies (the companies setup, count and runs routes, the runs route
  through the shared `startCompanyPull`) and a lead run's AI Ark steps (P4: their plan,
  `engineInputs`, and their start, `startRun` and `startCompanyPull`). Not covered:
  the Companies people runs "At its companies (AI Ark)" (`excludedTitlesFor`: the tracks'
  titles, and a save's or the standard titles left out, as before). The plan's go: switch it
  on per client after comparing counts on 3 to 5 clients (count with the switch off, add the
  client, reload, count again).
- **Always sent, whichever lists are used:** the client's exclusion keywords
  (`client_targeting.exclude_terms` on AI Ark searches; its own LinkedIn keywords on
  LinkedIn), the places from its sending rules, and wherever the standard keywords go (every
  AI Ark search of a `Cleaning` client, every LinkedIn search) the standard keywords, the
  built-in competitors list and the company types. These are not lists of the order, so a
  save or the Clay lists never drop them. "Canada Cleaning" and other types still get no
  standard keywords or competitors list on AI Ark searches (D-P4-7, unchanged).
- **What a search keeps and checks:** `peopleFor` (start-run.mjs) answers `from`
  (`saved`, `clay`, `cleaning`, `none`), `defaultsFrom` `clay` with the Clay lists, their
  `clay.notSent`, `clay.renamed` and `clay.peoplePerCompany` (an AI Ark search has no
  people-a-company limit), and `listsVersion` (`saved:<updated_at>`, `clay:<16 hex of the
  sha256 of the checked lists>` from `clayFiltersOf`'s `version`, `cleaning`, `none`). The
  AI Ark tab sends `listsVersion` with a pull (`versions.lists` in `startRun`): a switch or
  Clay list changed since the page loaded answers 409 `changed`; the Low places tab and the
  topup-worker send none, so they are checked as before. A pull that used the Clay lists
  keeps `filters.lists_from` `clay` and `lists_version`; every other pull's filters are as
  before. Company filters (`companyFiltersFor` in company-filters.mjs) answer `defaultsFrom`
  `clay` and `clay` (not sent, renamed, version) with the Clay lists, and the shape of
  before without them; the routes' `filters.version` (sent back as `filtersVersion`) is the
  save's version as before, or `clay:<version>`, and a company pull keeps `defaults_from`
  `clay`. Parts of a pull in parts copy the first part's filters, so a switch flipped
  mid-chain changes nothing in it.
- **The AI Ark tab:** the People filters card says which lists are in use ("Saved on the AI
  Ark tab on <date>", "Using this client's Clay lists", "Standard cleaning lists", "No lists
  yet"), shows every list in full in the editor, and with the Clay lists the Clay values AI
  Ark can't take as "Not sent to AI Ark" under their reasons (`NotSent` from
  `linkedin-lists.tsx`: job functions and keywords to find are not carried over, industries
  and seniorities AI Ark lacks), the industries sent under AI Ark's name, and the Clay
  search's people a company. The editor starts from the lists in use, so a save changes only
  what the manager edits. A client's first save, while it holds Clay lists, asks first: a
  save replaces the Clay lists for both searches (AI Ark and LinkedIn (AI Ark data)), people
  and companies; it says when its company Clay lists hold other sizes or industries than the
  people lists the card starts from (`clayLists.companyListsDiffer`), and, for a client off
  the switch, that an admin can add it first so the editor starts from its Clay lists. A
  client off the switch with Clay lists is told its LinkedIn searches use them and its AI Ark
  searches will once it is added. The Pull companies panel's "Company filters (AI Ark
  search)" card says the same of the company lists, with their values not sent. The
  LinkedIn card reloads after a People filters save (`reloadKey`) and says a save replaces
  the Clay lists. **Since 2026-12-14** (LinkedIn (AI Ark data) off the screens, Clay's own
  search on the Clay tab): a save replaces the Clay lists in the AI Ark searches only, as the
  notes and the first-save confirm now say (the confirm asks only for a client on the switch);
  Clay's own searches always use the client's Clay lists, never a save here.
- ⚠ **Deploy:** web only; no migration. The topup-worker (hourly cron) prepares and starts
  the weekly top-up's pulls with this code (`preparePull`, `startRun`): until its service
  runs this commit it ignores the switch and pulls with the standard lists. Deploy it before
  putting on the switch a client whose top-up pulls are prepared or start on their own.
- **Tests:** `test-aiark.mjs` A6 (the people order, not sent, the competitors list and the
  sheet terms with the Clay lists, the switch's reader) and B20 (`startRun` and
  `preparePull` with the switch off, on, and on under a save, in rolled-back transactions);
  `test-companies.mjs` A11 (the company order) and B15 (the setup, count and runs routes and
  the settings sheet with the switch); `test-linkedin.mjs` Q4, Q5 (read live) and Q7
  (LinkedIn's new order: a save first, the Clay lists second, the standard lists third;
  keywords and the competitors list with each).

### LinkedIn pulls on Clay's search (migrations 158 and 159, 2026-12-14)

2026-12-14, the user: "lets build the linkedin pull from clay instead of ai ark build
now". The LinkedIn pull moved from AI Ark ("LinkedIn (AI Ark data)", see "LinkedIn
sources (migration 128)") to Clay's own search, as two pulls: **Find Companies from
LinkedIn (Clay)** and **Find People from LinkedIn (Clay)**. A manager starts them on the
Clay tab, and a lead run's two LinkedIn steps start the same pulls. AI Ark's own pulls
stay on the AI Ark tab. **All five phases are built, and everything ships off:** no
client is on the Clay searches, lead runs and their Clay steps are off, and no Clay key
is set. Nothing has asked Clay with a live key yet, so the shapes of Clay's answers
below come from its docs and OpenAPI spec until the pilot confirms them. (The probe of
2026-12-15 asked Clay's search for real, through the Clay CLI and never the key, for run 2,
the company-matched Find People pull: what it saw of Clay's people answers is in run 2's
part.)

This part is the map. The six parts after it say how each piece works: "The Clay
client, the allowance and the setting", "Find Companies from LinkedIn (Clay)", "Find
People from LinkedIn (Clay)" (run 1), "Find People from LinkedIn (Clay): at its
companies" (run 2, the company-matched run, 2026-12-15, migration 161), "LinkedIn (AI
Ark data) off the screens, and the lead runs' two LinkedIn steps on Clay", and "Count
first, then add" (C10: a count that reads every match into our own list before any row is
written; its steps 2 to 4, migration 166, the count settings, the count engine, and the
count routes with the count card, are built, and ship off: the counts' own switch and
client list read off with no client until an admin switches counts on).

- **What runs where.**
  - *The web app* (`lead-database`) holds no Clay key and never asks Clay. It draws the
    Clay tab's search panel (`clay-search-sheet.tsx`, opened by "Find companies (Clay)"
    on a client's Companies table and "Find people (Clay)" on its People table) and
    answers its routes under `/api/clay/search/`; since 2026-12-17 also the one pull's
    section beside it (`src/components/pull/`, routes under `/api/pull`, see "The one pull
    on the Clay tab, and the Maps pull"). Each route checks the caller's role
    itself: managers and up, and admins only to clear a pause. A Start
    (`startClayPull`) makes every check, compiles the client's tables and queues a
    `clay_runs` row. It learns whether the worker holds a key from the worker's
    heartbeat. The settings sheet's "Clay searches" block (admins) edits
    `enrich_settings.clay_search`.
  - *The enrich-worker* is the only service that talks to Clay. Its Clay loop
    (`clayLoop` and `advanceOneClayRun`, on a pool of its own) makes each pull's searches
    and reads their pages into the client's Companies or People (pipeline) table: one
    page a slice, each page written in one statement. Its free reads fill the
    heartbeat's `info.clay`. Its row loop then works the new rows through the
    templates' steps, the paid ones included (see the costs below). Its Lead runs step
    starts the two Clay steps with the same `startClayPull`, in lane 3 (a manager's pull
    too: its Find Companies, run 1 and run 2).
  - *The database* (158, all server-only): `clay_runs`, one row per pull;
    `clay_records` and `clay_client_records`, every record once and which client got it
    (the dedupe); and `clay_quota`, the allowance last read and any pause. Each pull also
    has a delivery (`enrich_sources` kind `clay`), and its rows are keyed `clay:<Clay
    id>`.
  - *Clay* (`https://api.clay.com/public/v0`, its search in query mode): `POST
    /search/query-mode {query}` makes a search, free; `POST /search/query-mode/{id}/run
    {limit, clamp_to_search_limit}` reads its next page, and every result counts. A
    search reads forward only. Clay allows 300 requests a minute a workspace, shared
    with every key and the Clay CLI; we send one at a time, at most `CLAY_RPS` (1) a
    second.
  - *The switches:* Find Companies needs the client on company pulls and on the Clay
    searches (`clay_search`, shipped off with no client). Find People needs people runs
    as well, since each person's company row is worked by the company pipeline. A lead
    run's Clay steps also need their own step switches
    (`client_runs.steps.people_linkedin` and `companies_linkedin`, off as seeded).
- **The key** (`CLAY_API_KEY`) lives **only on the enrich-worker**, and the owner sets
  it in the Railway dashboard. It never goes on the web service, never in a CLI flag
  (which ends up in shell history), and never in `~/.config/clay` (the Clay CLI's
  folder). A key that was ever pasted into a chat or a log is deleted in Clay and a new
  one made. The key goes in Clay's `clay-api-key` header (not Bearer) and nowhere else:
  never in a message, a log line, the heartbeat, a stats object or the database. The
  client replaces it in every text built from an answer (`scrub`) and refuses a key
  holding a space or a line break before any request (`keyProblem`). The heartbeat says
  only whether a key is set (`info.clay.key`), plus the key's workspace (`GET /me`, read
  once) and its data credits (`GET /credits/balance`, every 15 minutes). Both reads are
  free, and no email is kept. With no key, every Start is refused (`clay_key`) and
  nothing asks Clay.
- **The allowance and the reserve** (`quota.mjs`, table `clay_quota`). Clay counts
  **search results, not dollars**. Every person or company a page returns counts once
  against the workspace's allowance for the period, whether we keep it, skip it as
  already held, or lose the page.
  - *Clay's plans:* Free 100 a rolling 30 days; Trial 10,000; Paid 1,000,000 a rolling
    30 days; legacy paid 1,000,000 a calendar year, reset on 1 January UTC (the 12-07
    test search read "1M a year", so most likely ours); Enterprise 10,000,000 a 30 days.
    One request takes at most 500 results (50 on Free and Trial). In 2026 the clients'
    own Clay pulls ran at about 2.8M results a year (461,711 people and 1.93M companies
    to 13 November), so a yearly 1M must be rationed or raised by Clay Support.
  - *What we read:* each page's `period_quota` is kept and shown on the panel ("X of Y
    Clay search results left this period (it resets on …)"). An answer without one keeps
    the last read, and an allowance whose reset has passed reads as not known.
  - *The reserve is the one limit* (`clay_search.reserve_pct`, 15; no other cap): a pull
    never takes the workspace under 15% of the period's allowance. A Start past the room
    is refused with the largest size allowed (`clay_quota`). A page asks for no more
    than the room, and at the reserve the pull stops ("Stopped: pulling more would leave
    under 15% …"). While the allowance is unknown, or was read over an hour ago (others
    share it), a page asks for 25 at most, to read it again.
  - *Sizes:* a pull is 1 to 50,000 results (since 166 the database holds a pull there too,
    `clay_runs_pull_size_check`; only a count or an add may go up to 1,000,000, see "Count
    first, then add"); the panel offers 25, 100, 500, 1,000 or its
    own number. A lead run's Clay step takes `clay_search.run_sizes` (people 200,
    companies 500: small until the pilot, and editable), cut to the room above the
    reserve.
  - Clay's docs don't say whether a search also spends data credits. The pilot reads the
    free balance before and after.
- **Errors** (`client.mjs` sorts each answer; `runs.mjs` acts on it; a pull's row on the
  panel says why it waits or ended):

  | Clay answers | What happens |
  |---|---|
  | 400 | The pull ends with Clay's words. Nothing is charged, and the query is not sent again. |
  | 401 or 403 | The key is missing, wrong, deleted or has no access: the pull ends, naming the key. |
  | 402 per request | Asked once more with 50 (Free and Trial take 50 a request). |
  | 402 naming the period's limit | Every Clay pull of the workspace pauses until the reset: the first date in Clay's words still ahead, else the last reset read. Clay's words are kept and shown, with the free credit balance read beside them (to tell which limit was hit). |
  | Any other 402 (per search, credits, a usage limit, or words we can't read) | The same pause, but until a person clears it with "Clear the pause" on the Clay tab's panel (admins). |
  | 404 on a run | The search expired: it is made again from the top, with this pull's own records left out first. At most twice a query; the third time stops the pull. A count's search that had read more than `clay_search.count.remake_max` (20,000) is not made again: the count stops and says so, and Continue makes it again (C10 step 3). |
  | 429 | Waited out: Retry-After, else 2, 4 and 8 s; at most 60 s a wait, 3 waits and 2 minutes in all. Still limited, the pull tries again later (at most 6 tries; a count 12, about 1.8 hours of backoff). A stopping worker stops waiting at once. |
  | Server error or no answer, on a create | Asked once more after 2 s (a create is free). |
  | Server error or no answer, on a run | Asked once more only when no data came back, and the failed call counts as possibly used (`lost_results`). 3 such pages in a row stop the pull. |
  | 200 with no list of results | Counted as possibly used, and never asked again. |
  | The worker stopped between Clay's answer and our write | The page counts as possibly used and can't be read again (forward only). So upload the worker only when no Clay pull is mid-page. |
- **What Clay's search can't match, and how we cover it.**
  - *Their Clay searches' company lists.* For 77 clients, the Clay people search looked
    only inside a list of 25k to 39k companies. A query takes about 1,000 identifiers,
    and pointing at the Clay table needs an id from Clay's app. We search the client's
    area instead (its places, narrowed to its sending rules), as the AI Ark version did.
    Whether to stay inside their companies is a question for the client.
  - *Exclusion lists.* Clay can't hold all the records we already have. A query leaves
    out the client's newest held domains or LinkedIn addresses: at most `exclude_max`
    (200), and only as many as fit. After each page we skip the rest: a record from an
    earlier Clay pull, a domain already in the Companies table, or a person already in
    the People table by LinkedIn address or by name at the same company. Skipped rows
    still count as results. The database check (P#4) then stops finder spend on anyone
    already in the lead database.
  - *No count, preview or buy step.* Every row returned is counted, so a pull's size is
    what it may use. Instead of a count, the panel shows the results left and the last
    pull's numbers. Clay can't count before reading: a pull reads every match until Clay
    has no more, at most its size, and each pull's row says how far it read and whether
    Clay has more (2026-12-16, "The pull rows' words" under the panel below). C10 builds
    a count that reads every match into our own list and writes no row until a person
    presses Add ("Count first, then add"; steps 3 and 4, the count engine, its routes and
    the count card, are built and ship off; step 5, Add, is built and is refused until the
    worker that adds is uploaded).
  - *No emails or phones.* Every Clay person goes to the email finders.
  - *No filter on a company's name or on an industry's wording.* The pull's whole
    excluded-keyword list is checked after the pull, as whole words in the name, industry
    and description (`client_exclusions`, through `clay_run`). So a keyword cut from a
    long query costs results, never a send.
  - *The longest query is undocumented.* We send at most `query_chars` (8,000). Held
    records give way first, then excluded keywords (all checked after the pull), never
    the filters. When the filters don't fit, the places (and a role's titles) are split
    into several queries. A pull is blocked only when one place's filters alone don't
    fit.
  - *People a company across queries.* `limit N by clay_company_id` holds inside one
    query only, and Find People sends one query per role. So we keep to people a company
    ourselves (`over_room`), by company domain, else by company name.
  - *Smaller gaps:* no departments or job functions (no client's lists use them); no
    "main job only", so a side job can match; three standard excluded industries have no
    Clay value (legal, intellectual property, government) and are not sent, which only
    affects clients without Clay lists; and the Government Agency and Self Employed
    company types are always left out, as on AI Ark.
  - *What we gain:* each client's full industry lists (AI Ark left out about 9 a
    search), its "keywords to find", and no 300-value or byte limits.
- **The costs that follow a pull.** Clay's results are only the start: the rows a pull
  writes run the templates' paid steps. These stay under the daily caps that already
  exist, and no new cap is added: `spend_caps.vendor_calls_per_day` for each email
  finder and Enrichley (0 means no call), Reoon's share (`reoon_checks_per_day`) and
  OpenAI's dollars a day (`openai_usd_per_day`).
  - *Each new person* (Find People): the database check first, which is free. Then, only
    for a person inside the client's area and clear of its rules, the email finders and
    the checkers (Findymail, Prospeo, Anymail Finder, Reoon, Enrichley). That is about
    2.9 paid finder and checker calls a person, so roughly 8 per new approved email, and
    about 2.7 Clay people make one new approved email (a loose estimate from 11-30 to
    12-12). The personalisation steps run too (OpenAI). Current Employer does not run,
    because P#1 is filled.
  - *Each new company* (from Find Companies, and each company row built from a person's
    job): the company steps. These are the website search when Clay gave no domain, the
    general-email AI searches with their Reoon checks, and the decision-maker AI
    searches, whose people then go to the email finders too.
  - Prices per call are not in the repo, so these are counts of calls, not dollars.
- **Deploy order.** Each step needs a go. (158 and 159 kept their numbers: both were free
  on main at the push.)
  1. **Migration 158** in the SQL editor, after 156. It adds the Clay tables, widens the
     two checks (`enrich_sources` kind and `client_run_steps` engine) and seeds the
     setting off. Each widening takes a brief lock (`lock_timeout` 5 s). If it times
     out, run it again at a quiet moment: it is idempotent.
  2. **The push** to main. The web deploys by itself (the workflow): the Clay tab's
     panel and routes, the settings sheet's block, the lead runs' Clay steps, and
     LinkedIn (AI Ark data) off the screens (its switch stays on until 159). Every Clay
     Start is refused until the worker says `clay_search`.
  3. **The enrich-worker upload** from a clean clone of that commit
     (`RAILWAY_TOKEN=<project token> railway up --service enrich-worker --environment
     production --detach`), once big deliveries have drained; no Clay pull can be
     mid-page yet. Its heartbeat must list `clay_search` and `client_runs`, with
     `info.clay.key` false (`SELECT info->'capabilities', info->'clay' FROM
     enrich_worker_state ORDER BY last_seen DESC LIMIT 1;`). With no key, the Clay loop
     and the free reads ask Clay nothing.
  4. **The key.** The owner makes a new key in the chosen workspace and saves it as
     `CLAY_API_KEY` on the enrich-worker in the Railway dashboard. Applying it restarts
     the worker, and no Clay pull can be going then, since none starts without a key.
     The heartbeat then shows the key held, the workspace's name and its credits.
     Nothing is spent.
  5. **The pilot**, with a go that names the spend. Pick one client (not one held for
     ReplyRouter resets) and put it on company pulls, people runs and the Clay searches.
     On the Clay tab, run Find Companies 25, then Find People 25. The spend is up to 50
     Clay results; then the finder and Enrichley calls for up to 25 people (about 2.9
     each); and the company steps for up to 50 new companies (25 found, and up to 25
     built from the people's jobs). Read:
     - the allowance and its reset, and the data credits before and after;
     - whether Clay accepted the queries (a 400 shows Clay's words);
     - the company location's format (`headOfficeOf` assumes "City, State, Country")
       and the city spelling;
     - whether the people exclusions took the LinkedIn addresses;
     - each row's outcome, and `in_area` on the people;
     - the wording of any 402.
  6. **Migration 159** in the SQL editor, after the pilot: LinkedIn (AI Ark data)
     switched off, with its client list kept.
  7. **Then**, each with its own go: the agreed clients onto the Clay searches (on the
     settings sheet); `query_chars` raised only after the largest client's query has
     run; and the lead runs' two Clay steps, once lead runs are switched on. The go for
     the Clay steps names the spend each run brings: up to the Clay sizes in results
     (people 200 and companies 500 as shipped), then the finder, Enrichley and company
     steps for the rows they bring.
- **Unconfirmed until the pilot:**
  - the shapes of Clay's answers (the people record's `is_current` and `company_domain`
    are optional; the probe of 2026-12-15 saw neither on any of the 39 people its run-2
    queries returned);
  - whether Clay's validator accepts our queries, and the longest it takes;
  - the company location's format and the city spelling (a row the office check can't
    read is "Can't tell", and is never listed);
  - the people exclusions' form (we send `https://www.<key>`), and how `contains` reads
    titles;
  - a person's country, which we read from the last part of `location.name`;
  - how long a search lives;
  - the wording of Clay's 402s (one we can't read pauses until a person clears it,
    which is the safe side).
- **Not built:**
  - a Clay label on promoted leads (promotion still labels every lead "Companies (AI
    Ark)"; what it should say is a question for the client);
  - fetching a person's company from Clay (`people_company_lookup`, off: the company row
    is built from the person's job, free);
  - the seed filling `client_linkedin_settings.clay_search`, each client's original Clay
    settings (null for everyone, and nothing reads it);
  - the lead runs' P7 time limits, so a Clay step waiting on a pause that a person must
    clear keeps its run open until someone clears it (a manager's pull's Clay stage
    waits on a pause the same way);
  - lead runs doing run 2 (the one-button design's stage 7b): left out by the user's
    choice on 2026-12-17. The rest of that build is built: the one pull on the Clay tab
    (the `pull` trigger, the first-pass wait, the AI Ark rows' hold) and the Maps pull,
    see "The one pull on the Clay tab, and the Maps pull".
- **Questions for the client:** the two labels, and what a Clay lead's source should
  say; whether people searches stay inside their companies or search the whole area;
  whether a company must match both the industries and the "keywords to find"; and how
  many Clay results a month they expect.
- **Tests** (local database only, under the shared lock; Clay's stand-in
  `scripts/lib/clay/demo.mjs`, with fetch and DNS refused and a key made up at run
  time; nothing calls Clay):
  - `scripts/test-clay.mjs`: the client, the allowance, 158 and 159, the query builder,
    both engines, the routes, the worker's wiring, and the key in no line;
  - `test-pipeline-v2.mjs` C1b and L: a Clay company and a Clay person worked end to
    end;
  - `test-client-runs.mjs` X: the lead runs' Clay steps;
  - `test-tab-split.mjs` A, G and H: the Clay tab's two pulls, the step names, and
    LinkedIn (AI Ark data) off the screens;
  - `test-upload-enrich.mjs` and `test-upload-people.mjs`: the widened spend gate.

  No check depends on today's date: the made-up allowances that the engine reads with
  the real clock reset on 1 January 2099, and the stand-in's own on the next 1 January.

#### The Clay client, the allowance and the setting (phase 1, migration 158)

Phase 1 added Clay's client, the allowance's bookkeeping, the worker's free reads, the
setting and migration 158. By itself it searches nothing and spends nothing.

- **Clay's API** (developers.clay.com and its OpenAPI spec, read 2026-12-14; not yet
  called with a live key: the pilot confirms each shape). Base
  `https://api.clay.com/public/v0`; the key in the header `clay-api-key: <key>` (not
  Bearer). `POST /search/query-mode {query}` makes a search and answers `{search_id,
  source_type}` (free). `POST /search/query-mode/{id}/run {limit 1-500,
  clamp_to_search_limit}` answers the next page: `{data, has_more, source_type,
  exhaustion_reason (query_limit | no_more_results), period_quota?, search_quota?}`. A
  search reads **forward only**: no cursor, a page can't be asked for again. `GET /me`
  (the key's workspace) and `GET /credits/balance` (data credits) are free; both also
  carry the key owner's email, which is never kept. 300 requests a minute per
  workspace, shared by every key and by the Clay CLI another session uses.
- **The client** (`scripts/lib/clay/client.mjs`: `createClay`, `clayFor(mode)`). One
  call at a time per process, at most `CLAY_RPS` a second (default 1); `clayFor("live")`
  keeps one live client a process, so every caller shares that pace. Answers, each a
  `ClayError` whose `kind` the engine acts on:
  - **429** (`rate`): waited out in place, Retry-After first, else 2, 4, 8 s, with a
    little jitter; at most 60 s a wait, 3 waits and 2 minutes in all (`RATE_LIMIT_RETRY`
    in `http.mjs`). Never charged. **Every wait ends at once when the caller's
    `shouldStop()` turns true** (`stopped`), so a worker being stopped never sits out a
    long wait.
  - **400** (`bad_request`): Clay's message, nothing charged, not sent again.
  - **401, 403** (`key`): the key is missing, wrong, deleted, or has no access.
  - **402** (`quota`): Clay's message names the limit (`quota402`, below). One is handled
    in place: a per-request 402 with more than 50 asked is asked once more with 50 (Free
    and Trial allow 50 a request and 50 a search; paid plans 500 a request), and the
    answer says `requestMax: 50`.
  - **404** on a run (`expired`): the search expired or is unknown; the engine makes it
    again, at most twice a query. On a create: no workspace for the key (`key`).
  - **5xx or no answer**: on a create, asked once more after 2 s (a create spends
    nothing). On a run, asked once more **only because no data came back**, and the
    failed call counts as **possibly charged** (`possiblyCharged`: a retry re-serves the
    same page, and Clay may count it twice when the failure came after billing). A
    stopping worker never asks again. **3 such pages in a row stop a pull**
    (`lostPageStreak`, `LOST_PAGES_MAX`).
  - **A 200 with no list of results**: the page was served and is gone: counted as
    possibly charged, never asked again.
- **The key** lives only in the enrich-worker's environment (`CLAY_API_KEY`), set in
  the Railway dashboard (not with a CLI flag, which ends up in shell history); never on
  the web service. If a local copy is ever needed: a file of mode 600 outside the repo
  and outside `~/.config/clay` (the Clay CLI's own folder). It goes in the
  `clay-api-key` header and nowhere else: never in a message, a log line, the heartbeat,
  a stats object or the database. `keyProblem` refuses a key with a space or a line
  break before any request (Node's fetch would quote the header in its own error); every
  text built from an answer passes through the client's `scrub`, which replaces the key;
  a network error never uses the error's own message. The live-client cache tells keys
  apart by a 12-character sha256 fingerprint. The worker logs only "CLAY_API_KEY set" or
  "missing". Tests make a key up at run time and search every console line for it.
- **The allowance** (`scripts/lib/clay/quota.mjs`, table `clay_quota`). Clay counts
  **results, not dollars**: every person or company a run returns counts once against
  the workspace's period quota, including rows we then skip. Plans (Clay's docs): Free
  100 per rolling 30 days; Trial 10,000; Paid 1,000,000 per rolling 30 days (ages out
  daily at midnight UTC); legacy paid (Starter, Explorer, Pro) 1,000,000 a calendar
  year, reset January 1 UTC (the 12-07 test search read "1M a year": most likely this);
  Enterprise 10,000,000 per 30 days. `period_quota` comes back on run answers only and
  is optional: each one is kept (`recordPeriodQuota`), and **an answer without one keeps
  the last allowance read** (check issue 7c). **An allowance whose reset time has passed
  reads as not known** (`readClayQuota`, since phase 4): the period reset or aged out since it
  was read, so a reserve reached before the reset refuses no Start after it (the Clay tab's,
  or a lead run's Clay step waiting on `clay_quota`), and the pull's first page asks for 25
  to read it again. Before this, nothing read it again: only pages do.
  - **The reserve, the one limit (no other cap):** a pull never takes the workspace
    under `clay_search.reserve_pct` (15) of the period's limit. Each page asks for no
    more than the room above it (`pageAsk`); with no room the pull stops: "Stopped:
    pulling more would leave under 15% of Clay's search results for this period (it
    resets on …)". A Start for more than the room is refused with the largest size
    allowed (`startRoom`). While the allowance is unknown, or last read over an hour ago
    (others share it), a page asks for 25 at most, to learn it.
  - **A 402** (`quota402`; the engine calls `pauseAfter402`, which reads the free credit
    balance and calls `recordClayPause`): Clay's message is stored (at most 500
    characters) and shown as Clay wrote it. **Only a 402 that names the period's limit
    pauses until its reset** (the first date the message states that is still ahead,
    else the last reset read while still ahead); any other (per search, credits or a
    usage limit, a per-request one already asked again with 50, or words it can't read)
    **pauses until a person clears it**. The credit balance read with it (data credits,
    and the key owner's monthly limit; a failed read is left out) is kept beside the
    pause (never an email), to tell which limit was hit. A pause covers every Clay pull
    of the workspace. An admin clears one with "Clear the pause" on the Clay tab's
    search panel (`POST /api/clay/search/pause/clear`, admins only, with an audit line);
    if the web app is down, the same in the SQL editor (with a go):
    ```sql
    UPDATE clay_quota SET paused_at = NULL, paused_until = NULL, cleared_at = now()
     WHERE workspace_id = '<id>' AND demo = false AND paused_at IS NOT NULL;
    ```
- **Refusals** (`scripts/lib/clay/refusals.mjs`, the words the routes answer and the
  lead runs keep): `claySwitchRefusal` (company pulls for companies; people
  runs and company pulls for people, since each person's company row is worked by the
  company pipeline; then the Clay switch and its list: `pulls_off`, `not_listed`,
  `people_off`, `people_not_listed`, `clay_off`, `clay_not_listed`) and
  `clayStateRefusal` (`worker_clay`: the worker lacks the `clay_search` capability,
  which its Clay loop adds; `clay_key`: no key on the worker; `clay_paused`;
  `clay_quota`: the reserve, with the largest size allowed).
- **The worker's free reads** (`scripts/lib/clay/health.mjs`, a step every 60 s beside
  the rows, not awaited, waited for at shutdown): with `CLAY_API_KEY` set, the key's
  workspace once (`GET /me`, tried again every 15 minutes until it answers) and the data
  credits every 15 minutes (`GET /credits/balance`), never on every heartbeat. The
  heartbeat's `info.clay`: `key` (set or not), `demo`, `workspace {id, name}`, `credits
  {balance, action_balance, user_limit, user_balance, read_at}`, `error` (the last
  failed read in plain words) and the calls made. No email, no person's name, no key.
  The Companies tab's `workerView` reads it as `clay`. Check after an upload:
  `SELECT info->'clay' FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1;`
- **The setting** (`enrich_settings.clay_search`, seeded off by 158; read by
  `claySearchFrom` in `scripts/lib/enrich/settings.mjs`, saved through the settings
  sheet's "Clay searches" block, checked by `cleanClaySearch`; a field left out keeps
  its stored value, a key the sheet doesn't know is kept). Defaults, all editable:
  `enabled` false, `tags` none; `page_size` 100 (1 to 500); `people_per_company` 13 (1
  to 100); `reserve_pct` 15 (0 to 90); `run_sizes` people 200, companies 500 (1 to
  50,000: small on purpose until the pilot); `query_chars` 8,000 (1,000 to 100,000:
  raised only after the pilot runs the largest client's query); `exclude_max` 200 (0 to
  1,000); `people_company_lookup` false (**not built yet**: a person's company row is
  always built from their job, free, whatever it says; once built, on: fetched from Clay
  at 1 result each; the settings sheet says so). Switches: `clay_search` (on and
  listed), `clay_companies` (with company pulls), `clay_people` (with people runs and
  company pulls). The queries come from each client's Clay lists for the kind
  (`client_linkedin_settings.clay_filters`, with its places and keywords from the one
  resolver), else the standard lists: never the AI Ark tab's saved filters (those are
  AI Ark's).
- **Migration 158** (apply after 156, which it widens): `clay_runs`
  (one row per pull, either kind, live or demo: status, size 1 to 50,000, its tables and
  deliveries, the workspace, `queries` (one per role or place group, with its search id
  and how far it was read), `filters` (with `client_run` when a lead run started it,
  indexed), `progress` (the page in flight, the run of failed pages), the counters
  `fetched`, `written`, `already_held`, `seen_before`, `over_room`, `skipped`,
  `lost_results`, `company_lookups`, claim and retry fields; one open pull per client
  and kind); `clay_records` (every record once per kind and Clay id: domain, LinkedIn key,
  the record, first pull, times seen); `clay_client_records` (which client got which
  record, with the dedupe keys `domain`, `linkedin_key`, `company_key`, `name_key`, the
  row made, what the first pull did with it; the client's newest go into the next
  query's exclusions); `clay_quota` (above). `enrich_sources` kind `'clay'` and
  `client_run_steps` engine `'clay_runs'`: **each check is rebuilt from its live
  definition** (read with `pg_get_constraintdef`, the new value added), so a value
  production gained since is kept; a check of any other shape stops the migration and
  changes nothing. `client_linkedin_settings.clay_search` (jsonb, an object or null):
  each client's original Clay settings for when the seed can read the Clay copy (outside
  the repo); null for every client, nothing reads it yet. Server-only (RLS on, no
  policy, nothing for anon or authenticated, any sequence they own revoked too: none
  today). Idempotent, with an end-state check that rolls everything back if the result
  is not exactly that.
- **Lane plan for the Clay steps** (decided in phase 1, built in phase 4; 158 needs no new
  lane, so the lane check stays 1 to 4): lane 1 `people_aiark`, then `push` (as now);
  lane 2 `companies_aiark`, then `decision_makers` (decision makers need AI Ark company
  ids, so they wait for the AI Ark company pull and its rows' first pass only, counting
  AI Ark rows, never for a Clay pull they can't use); lane 3 `people_linkedin`, then
  `companies_linkedin` (both Clay pulls, engine `clay_runs`, in the client's order: they
  share Clay's allowance, its pause and the one Clay loop, and spend no AI Ark credits,
  so no AI Ark step waits on them and they wait on none); lane 4 `companies_maps` (as
  now). Phase 4 kept `PAID_STEPS` for money and added `ENGINE_STEPS`, the list of the
  steps that start an engine (the paid steps and the two Clay steps), which a step's
  start, the preview's plan and the run's end read, and `clay_runs` in
  `src/lib/client-runs/types.ts`'s engine union (see "The lead runs' two LinkedIn steps on
  Clay" below).
- **Deploy:** 158 is step 1 of the deploy order above, and the key is step 4 (its
  heartbeat then shows the key held and the workspace: the query above). What is still
  not built is listed above too.
- **Tests:** `scripts/test-clay.mjs` (local database only, under the shared lock; the
  stand-in `scripts/lib/clay/demo.mjs`, fetch and DNS refused, a key made up at run
  time): the setting and its save, the switches, every answer above on the stand-in
  (429 with and without Retry-After, the bounds, a stop ending a wait; a 5xx or no
  answer before and after billing, twice, and while stopping; a 200 with no list; each
  402; 404, 400, 401, 403), paging to its end, one call at a time at its pace, the
  reserve, the pause and its clearing in `clay_quota`, 158 (server-only, applied twice,
  each widened check rebuilt from the live list in rolled-back transactions, a check of
  another shape refused), the route's save with its audit line, the worker's free reads,
  and the key in no error, result, stats object or console line.

#### Find Companies from LinkedIn (Clay) (phase 2, 2026-12-14; no migration)

A manager pulls a client's companies from Clay's search into its Companies (pipeline)
table on the Clay tab; the pipeline then works each row as it works an AI Ark company
(the office, the rules, the database checks, the website, the general emails, the AI
searches under `people_pipeline.ai_searches`, listing and promotion). Ships off: it
needs company pulls and the Clay searches switched on, and the client on both lists.

- **The lists** (the default decided 2026-12-14, for the user to change): the client's
  own Clay lists for companies (`client_linkedin_settings.clay_filters`, read with
  `clayFiltersOf`), else the standard lists (`cleaning-filters.mjs`): **never the AI Ark
  tab's saved filters** (those are AI Ark's). The places and the excluded keywords come
  from the one resolver (`linkedinSettingsFor`): the client's own LinkedIn places
  narrowed to its sending rules (override O2), and the keyword union (the standard
  keywords, the built-in competitors list, the client's own). `start.mjs clayPlan`.
- **The query** (`scripts/lib/clay/query.mjs companyQueryPlan`; values from
  `fields.mjs`, pinned from Clay's reference: 457 industries, the 9 size buckets, the
  8 company types, the countries). One `select from companies where ...`: the head office
  in the places (`locations.any(is_headquarters = true and (country_name ... and
  state_or_province ... and city in (...)))`, cities grouped by state, New York City under all
  its names and its boroughs', The Bronx under both (see "New York, the Bronx and accents"); the state's full
  name from the geo reference); `not locations.any(...)` for the client's places left
  out; `industry in (...)` in Clay's spelling (an AI Ark value is Clay's name matched
  ignoring case and "&", with LinkedIn's other name of the same industry when Clay lists
  it, `industries.mjs LINKEDIN_RENAMES`, and the client's Clay industries AI Ark could not
  take); Clay's keywords to find as `description contains (...)`, with the industries (a
  company must match both: an open question for the client); `company_size in (...)` for
  bands on bucket edges, else `estimated_employee_count` ranges; `(industry is_null or
  industry not_in (...))`; `(company_type is_null or company_type not_in ("Government
  Agency", "Self Employed"))`; `(description is_null or not (description contains
  (...)))` for the excluded keywords (condensed: a phrase holding a shorter one sent adds
  nothing to a whole-word match); then `clay.exclude_company_identifiers((...))` with the
  client's newest held domains. Empty fields are kept (`is_null`). A value Clay doesn't
  list, or one holding a double quote, a backslash or a control character, is not sent
  and the plan says why; no stored value holds one today.
- **The longest query** (`clay_search.query_chars`, 8,000; issue 1). What gives way, in
  order: the held domains (at most `exclude_max`, 200, and only as many as fit in the room
  the rest leaves; the others are skipped after each page and count as results), then
  the excluded keywords (as many as fit, in the union's order; every keyword is checked
  after the pull anyway), never the filters: when the filters alone are too long with
  every place, the places are split into queries (each group's filters at most 60% of the
  limit, so keywords still fit), read one after another until the pull has its size; a
  pull is blocked only when one place's filters alone don't fit. No places at all is a
  blocker (the search would reach companies everywhere).
- **A Start** (`start.mjs startClayPull`, for the route and for step 4's lead runs): the
  size (1 to 50,000 results; the Clay tab offers 25, 100, 500, 1,000 or its own number,
  and `run_sizes.companies`, 500, first), the client's Clay lock, the switches, one open
  pull per client and kind (a Clay pull may run beside an AI Ark pull), the worker
  (online, `pipeline_v2`, `clay_search`, `CLAY_API_KEY` held for a live pull, `CLAY_DEMO=1`
  for a demo one), no companies_v1 table, the originals loaded, the client, Clay not
  paused, the reserve (refused with the largest size allowed), the plan's blockers and
  the version the page loaded (409 `changed`). Then `createClayRun`: the client's three
  pipeline tables made or compiled again (`ensurePipelineTables`, under the tables lock),
  so the Companies table has the `clay_id` and `clay_run` inputs before the first Clay
  row; the delivery (`enrich_sources` kind `clay`, "Find Companies from LinkedIn
  (Clay)"); the queued `clay_runs` row with its queries (text, the text without the held
  domains, places, search id) and filters (where the lists came from, the version, the
  keywords' whole union, what was sent and not, the notes; `client_run` when a lead run
  started it).
- **The engine** (`scripts/lib/clay/runs.mjs advanceOneClayRun`, one slice a call under a
  10-minute lease, `claim_token`): a page asked for while the last slice died
  (`progress.inflight`: the worker stopped between Clay's answer and our write) is
  counted as possibly used and never asked again (a search reads forward only); the
  switches (off: stopped, saying why); Clay's pause (the pull waits, looking again every
  15 minutes or at the reset); the size left (results read and possibly used count
  against it); the query it is on; the page's size (`pageAsk`: `page_size`, 100, never
  past the room above the reserve, 25 while the allowance is unknown or over an hour
  old); the search, made when the query has none (free; a 400 ends the pull with Clay's
  words); then one page, clamped, **written in one statement**: new rows (key
  `clay:<clay_company_id>`, queued for the row loop) and their input cells
  (`map.mjs clayCompanyInputs`: company, the bare domain, `https://<domain>`, LinkedIn,
  industry, size, type, description, the head office read from Clay's one `location`
  text and its country as the one office, `hq_only` "true" since Clay was asked for the
  head office, `clay_id`, `clay_run`, the source, the client's tag), `clay_records`
  (each record once), `clay_client_records` (which client got it, with its row and what
  the pull did with it), the pull's counters and cursor. A page id
  (`progress.last_page`) makes a retried write count once; a write whose answer was lost
  is read back. Then the allowance Clay said is kept (`clay_quota`). The pull ends when it
  has its size, when every query has no more ("All matches pulled", or "Reached the
  query's limit"), at the reserve ("Stopped: pulling more would leave under 15% ..."),
  after 3 lost pages in a row, or when Clay's search expired 3 times.
- **The dedupe after each page** (whatever the query left out): a record this client got
  from an earlier Clay pull (`seen_before`), a domain already in its Companies table from
  any source (AI Ark, Google Maps, Clay; `already_held`), or the same record twice on a
  page and a record with no Clay id (`skipped`, why in `progress.skipped_why`) is not
  written. Every one still counts against the allowance, as Clay counted it.
- **What Clay answers** (client.mjs, above): a 5xx or no answer is asked once more only
  because no data came back and the failed call counts as possibly used
  (`lost_results`); 3 such pages in a row stop the pull; a 429 is waited out, and still
  limited, the pull backs off; a 402 pauses the workspace (`pauseAfter402`) and the pull
  waits; a 404 makes the search again from the top, this pull's own domains left out
  first, at most twice a query; a 401 or 403 ends it naming the key. A cancel is seen
  before each page is asked; a page Clay already answered is still written.
- **The rows on the template** (issue 4; a template change, no migration): `clay_id` and
  `clay_run` are Companies inputs (`COMPANY_CLAY_INPUT_KEYS`, in `COMPANY_INPUT_KEYS_V2`);
  `rule_match` passes `clay_run`, and `client_exclusions` (`client-checks.mjs`) checks the
  pull's whole keyword union (`clay_runs.filters.keywords.union`, `clayKeywordsOf`) as
  whole words in the name, industry and description, as Clay matches them; `office`
  passes `clay_id`, so the office check words a Clay row's notes as Clay's ("Clay gave
  no location ...", "Clay was asked for head offices only"). A Clay row projects as
  `LinkedIn (Clay)` on the Companies tab (`project-company.mjs`, `labels.mjs`: every
  label starts "Find", never "LinkedIn", so a Clay row is never taken for a LinkedIn
  (AI Ark) row, whose head-office judgement an AI Ark pull clears). Its decision makers
  come from the template's AI searches: AI Ark's "At its companies" people runs skip it
  (no AI Ark id).
- **The worker** (`scripts/enrich-worker.mjs`): `clayLoop` beside the AI Ark loop, never
  sharing its throttle, on a pool of its own (2 connections); the heartbeat lists the
  capability `clay_search` (and since C10 step 3 `clay_count`: it counts, and works a count or
  a pull put back in the queue; it never claims an add) and `info.clay.loop` (slices, the
  pull last worked, idle, the last error). **A stopping worker asks Clay nothing new** (every wait ends,
  `shouldStop`), writes the page in flight and is waited for (`await clays`) before the
  pools close; a draining worker (`ENRICH_ONCE`) exits only once the Clay loop is idle
  and no Clay pull is due (`clayRunDue`; issue 3). **Upload the worker only when no Clay
  pull is mid-page**: a page Clay answered and the worker never wrote is counted as
  possibly used, and can't be read again. Before 158 the loop is idle.
- **The Clay tab's panel** (`src/components/clay/clay-search-sheet.tsx`, read when it
  opens, polled every 5 s while a pull is going, else 20 s): why a pull can't start; the
  size; "X of Y Clay search results left this period (it resets on ...), read ... ago",
  shared with everything in the workspace, the reserve and the largest pull now ("not
  read yet" until a first page); Clay's pause with Clay's words and, for an admin,
  "Clear the pause"; Start with a confirm ("It uses up to N of Clay's search results,
  counted whether or not the client already has them"); the last pull's numbers; the 10
  newest pulls with their progress (how far each read, new, already in the table, from
  an earlier Clay pull, skipped, possibly used by lost answers, the query it is on, why it
  waits) and Cancel; and "What Clay will be asked" (the lists in use, the places searched,
  left out and not searched, the industries, sizes, types, keywords to find, the excluded
  keywords in the query and those checked after only, the held domains left out, what is
  not sent and why, the notes, and "Show the query" with each query's exact text). Clay
  has no count before a pull, so there is none; since C10 step 4 the count card ("How many
  match?") sits above the Start: a count reads every match into our own list and writes no
  row ("Count first, then add" below), and the 10 newest pulls are pulls only. The panel
  polls every 5 s while a pull or a count is going.
  - *The pull rows' words* (2026-12-16, C10 step 1, web only: `src/lib/clay/sheet.ts`
    holds them; no migration, no worker change). The words had misled: a finished row
    kept "N of 50,000 read" and a part-full bar after every match was read, a running
    row never said whether Clay had more, and the allowance line named the room above the
    reserve as the largest pull while the 50,000 cap was the real limit. Now:
    - The Pull card: "Clay can't count before reading. A pull reads every match until
      Clay has no more, at most 50,000, and every result counts against the workspace's
      search results, even one the client already has (those are left out of the
      table)." The allowance line: "The largest pull now is N", N the smaller of the size
      limit (`CLAY_SIZE_MAX`, 50,000) and the room above the reserve (`largestPull`; the
      Start's own refusal still names the room, which is then the smaller).
    - A row's size: "Reads every match, at most N" (the pull's own size). Run 2 keeps
      "Up to N", the most Clay results it may use.
    - Running: "N read so far · M new · K already in the table · Clay has more". Clay
      has more while the pull runs, has read something and has a search still to end
      (`progress.ended` lacks a query). Queued: "0 read so far".
    - Finished with every search ended with Clay having no more (`progress.ended` names
      every query, each `no_more_results`; the stop reason "All matches pulled…"): "All N
      matches read" and a full bar, also when the last page reached the size too (that
      pull has no stop reason: the size check comes first in the engine).
    - The same with answers lost on the way (`lost_results` above 0: a page in flight
      when the worker stopped, or one whose answer never came back): "At least N match,
      up to L may be missing" (L the lost results, also "L possibly used by answers that
      were lost" as before), no "Clay has more", and the bar short of full (the share
      read of at most N + L), since a search reads forward only and a page Clay served
      can't be asked for again. The lost-answers stop on the last page lands here too.
      The stored stop reason ("All matches pulled…", the engine's words) is shown below
      as before.
    - Finished at its size with a search not read to its end: "N read, the most one pull
      reads" at 50,000 ("the most this pull reads" under it) and "Clay has more".
    - Anything else finished (stopped, cancelled or failed short of the size, a search
      cut short at its own allowance or a limit Clay stopped at, and a row with no
      `progress.ended`): today's words, "N of its size read" with the bar by the size,
      and its stored stop reason on the line below, as before.
    - A Find People pull in its places with two job types or more adds "By job type:
      Facility and office N (all) · Operations N (all) · Owner or CEO N so far · Other
      titles: not read yet": (all) once that type's searches ended with Clay having no
      more ("N, Clay had no more" instead when the pull lost answers: the lost results
      aren't kept by query, so any job type may miss some), "so far" while it is read,
      "N, Clay has more" when it was cut short, "not read" once the pull ended before
      it. The words are the run's own, as planned (`filters.sent.roles`).
    - What the web reads: `CLAY_RUN_FIELDS` (start.mjs) now also lists `read` and
      `ended` (`progress.read`, `progress.ended`, keyed by the query's place from 0) and
      run 1's `query_roles` (each query's role and its words). Only the web lists pulls
      with it (the poll and the Start's answer), so the worker's copy changes nothing it
      reads; its upload can wait. The engine has kept `progress.read` and
      `progress.ended` since its first version.
    - The "Last pull" line beside the Start keeps its words ("read N of size", its
      stored stop reason), and says "Clay may have more." when the pull ended at its size
      with no stop reason only while a search was not read to its end (`readToEnd`): not
      when the last page reached the size as every search ended, which the row below
      lists as "All N matches read".
- **The routes** (each checks the caller's role itself; nothing on the web holds a Clay
  key or asks Clay): `GET /api/clay/search/setup?tag=&kind=companies` (manager; the
  panel), `GET /api/clay/search/runs` (manager; the poll), `POST /api/clay/search/runs
  {tag, kind, mode, size, version}` (manager; audit `clay_search_run`; a people pull's
  `who`, places or companies, picks run 1 or run 2: see run 2's part), `POST
  /api/clay/search/runs/cancel {id}` (manager; audit `clay_search_cancel`), `POST
  /api/clay/search/pause/clear {mode}` (admin; ends the workspace's pause, Clay's words
  kept, the waiting pulls looked at again now; audit `clay_search_pause_clear`). Kind
  `people` is Find People from LinkedIn (Clay), below.
- **Deploy and the pilot:** see the deploy order above (the push, the worker upload,
  the key, then the pilot). Nothing is asked of Clay until an admin puts a client on
  company pulls and the Clay searches and a manager starts a pull. The spend that
  follows a pull is in "The costs that follow a pull" above.
- **Tests:** `scripts/test-clay.mjs` parts Q (the query builder and the mapping, no
  database), E (the engine on the stand-in with scripted pages: every refusal, the
  tables, slices, the dedupe, every answer, a worker that stopped mid-page, cancel, the
  reserve, the switches, a stopping worker, a lead run's stamp, the row checks), R (the
  routes, roles and audit lines) and H2 (the worker's wiring); `test-pipeline-v2.mjs` C1b
  (a Clay row worked end to end: its pull's keyword caught, its head office judged);
  `test-tab-split.mjs` A (the one pull the Clay tab starts is Clay's own search) and J
  (the pull rows' words, answers lost on the way, the Last pull line and the largest pull
  now); `test-clay.mjs` E6 lists a pull whose page in flight was lost before its search
  ended as the sheet does (at least the read match, never every match).

#### Find People from LinkedIn (Clay) (phase 2, 2026-12-14; no migration)

A manager pulls a client's people from Clay's search into its People (pipeline) table on
the Clay tab ("Find people (Clay)" on the People table's bar, the "no tables yet" view,
or `?client=TAG&clay=people`). Clay returns no emails: each new person gets a company
row and the database check, and the email finders look for the rest. Ships off: it
needs people runs, company pulls and the Clay searches switched on, and the client on
all three lists (`claySwitchRefusal`: `people_off`, `people_not_listed`, then the
companies checks). Since 2026-12-15 the sheet first asks who to look for: this part is
run 1, "People in the client's places" (the default); "People at its companies with no
good lead yet" is run 2, in the next part.

- **The lists** (the default, for the user to change): the client's own Clay lists for
  people (`client_linkedin_settings.clay_filters` of kind people: titles, the title
  match, titles left out, seniority, sizes, industries, people a company), else the
  standard lists (`CLEANING_DEFAULTS`: 287 titles matched as whole words); never the AI
  Ark tab's saved filters. Places and excluded keywords from the one resolver, as for
  companies.
- **The queries** (`scripts/lib/clay/query.mjs peopleQueryPlan`): one per role, the
  titles split by the people tracks as the LinkedIn search on AI Ark splits them
  (`titlesByRole`: facility and office, then operations, then owner or CEO, then the
  other titles; one query with every title when the tracks are missing), read in that
  order until the pull has its size. Each: `select from people where` the person's own
  place (`location_country`, `location_state`, `location_city`, New York City under all its
  names and its boroughs', The Bronx under both; the places left out
  under `not`), then one `experiences.any(is_current = true and ...)` holding every
  condition about the current job (so Clay returns the job it matched): the role's
  titles (SMART `is_similar_to`, WORD `contains` with Clay's " (General)" dropped and
  "A (B)" sent as A and B, STRICT `in`), `not (job_title contains (...))` for the titles
  left out, `seniority in (...)` (AI Ark's codes as Clay's levels, `claySeniority`; a
  level Clay lacks is not sent), the employer's size, industries in and out and types
  (`company.` prefix, empty kept with `is_null`), Clay's keywords to find on the
  employer's description (an inference), and the excluded keywords on
  `company.description` and `company_name`; then the standard keywords on the person's
  `headline` and `about` (as AI Ark's HEADLINE and SUMMARY); then
  `clay.exclude_people_identifiers((...))` with the client's newest held LinkedIn
  addresses (`heldPeople`: "https://www." and the key; which identifiers Clay takes is
  undocumented, the pilot checks); and last `limit N by clay_company_id` (people a
  company: the client's Clay lists', else `clay_search.people_per_company`, 13).
- **The longest query** (issue 1, as for companies): the held addresses give way first,
  then the excluded keywords (as many as fit; every one is checked after the pull), never
  the filters. A role too long with every place is split: its titles into smaller lists
  and its places into groups, the room beyond the fixed filters shared between them (60%
  of the longest query, then 80%, then all of it, only while the queries are more than
  one pull holds, 100). Blocked only when one title with one place doesn't fit, when the
  queries are still too many, with no places, or with no titles and no seniority.
- **A Start** (`startClayPull`, kind people): the companies checks plus people runs; then
  `createClayRun` makes the three tables (the People table gets `person_clay_id` and
  `clay_run` before the first row), two deliveries (`enrich_sources` kind `clay`: "Find
  People from LinkedIn (Clay)" on the People table, "Find People from LinkedIn (Clay):
  their company" on the Companies table) and the run (`table_id` the People table,
  `companies_table_id`, `company_source_id`, `filters.people_per_company`,
  `filters.tracks`, each query with its role). The version a Start sends back also names
  people a company and a hash of the queries' text (so the tracks count).
- **The page** (`runs.mjs sortPeople` and its one-statement write): each person, the
  first that applies: `skipped` (no Clay id, twice on the page, or no job with a company
  name or domain: `progress.skipped_why`); `seen_before` (an earlier Clay pull of the
  client got them; from this pull, `already_held`; one that was not written then, past
  the room, with no company or at another company than run 2 asked about, is weighed
  again); `already_held` (in the client's People table from any source by
  LinkedIn address, the source object's, the worked-out one or an upload's, or by name at
  the same company: its domain, else its name; or twice on the page under another id);
  `over_room` (people a company, less the People rows the client's table holds at that
  company with a usable email or still to be worked, this pull's own held rows among
  them, so the room holds across the role queries, and those written earlier on the
  page); else `written`. Every one counts against the allowance, as Clay counted it.
  Written people become **held** People rows keyed `clay:<clay_profile_id>` (the people
  release, `releaseHeldPeopleRows`, queues them while the client is on people runs, at
  most 2,000 open a table) with their input cells (`map.mjs clayPersonInputs`):
  - **P#1** (`find_people_from_linkedin_company_url`, check issue 2), built by
    `personSourceObject` the way `sourceObject()` builds it from an AI Ark person: `name`,
    `last_name`, `latest_experience_title` and `latest_experience_company` (the current
    matched job's), `url` (the LinkedIn address), `location_name`, `domain` (the job's
    company domain). Filled, **the paid Current Employer web search (P#27) never runs**
    (its condition asks for no `latest_experience_company`), and full name, title,
    LinkedIn URL and company come from it;
  - `found_by` clay, `stage` found (so the Outcome reads "No email yet", never "AI Ark
    found none"), track and rank (`trackOf`, the pull's tracks), the person's own place
    as `written_city` and `written_state` and `person_city`, `person_state`,
    `person_country` (the last part of `location.name`, an inference), `company_website`
    (`https://<the job's domain>`), `person_clay_id`, `clay_run`, the source, and
    `company_row`: the client's Companies row with that domain from any source (since 164 a
    company's own row before a duplicate of it, `PERSON_COMPANY_ROW_SQL`), else the
    company row the page builds from the job (free, `personCompanyInputs`: key
    `clay-co:<domain>`, or `clay-co:name:<name>` with no domain; queued; company,
    domain, website, the job's place and the person's own as offices, any of them
    counting, no `hq_only`; `clay_run`, so its office notes are Clay's and its rule check
    reads the pull's keywords). Rows a lead run's pull writes carry its id, both kinds.
- **The pipeline on a Clay person** (the People template, check issue 4; a template
  change, no migration): `person_clay_id` and `clay_run` are People inputs;
  `rule_match` passes `clay_run`, so the pull's whole keyword union is checked on the
  person's company; **the database check (P#4) reads the row's own company domain**
  (from `company_website`) while its company row has none yet, as an upload's row does,
  so a person already in the lead database (by likely address or by name and company)
  is "Already in the database" before any finder runs; and **the spend gate an upload's
  rows have covers a Clay row** (`UPLOAD_SPEND_GATE`, `UNSCREENED_FOUND_BY`): the
  finders, Reoon and Enrichley run only for a person inside the client's area and clear
  of its rules, since nobody checked either before the row was written (an AI Ark
  person is screened before being bought), and such a person can't become "Approved
  email" anyway. Current Employer and the personalisation steps are not kept from a
  Clay row (their answers reach its lead). The rest goes through the finders as usual.
- **The panel** (the same sheet, kind people): the person's places ("Living in"), the
  titles by role with their match, the titles left out, seniority, people a company, the
  employer's industries, size and types, the keywords, the held LinkedIn addresses left
  out, each query's text with its role; the size (`run_sizes.people`, 200, first); the
  pulls with "past the people a company" counted, and each one's job types (how many each
  read, and whether its search ended: "The pull rows' words" above); "People table" link.
  The routes are the same (`kind=people`).
- **Deploy:** in the deploy order above. The push carries the template change: every
  client's People and Companies tables take the new inputs and formula text at their
  next compile, and non-Clay rows behave as before. The spend that follows a Find People
  pull (the finders and Enrichley for its new people, and the company steps for the
  company rows it builds) is in "The costs that follow a pull" above.
- **Tests:** `scripts/test-clay.mjs` Q5 to Q7 (the people queries, P#1 and the inputs,
  the template's Clay parts) and P (on the stand-in: the refusals, the Start, slices with
  every outcome, the company rows, the release, a second pull's exclusions and an expired
  search, the room freeing, the stamp, the routes); `test-pipeline-v2.mjs` L (a Clay
  person worked: P#1 read, Current Employer not run with it filled and run without, the
  database check at the row's own domain stopping a held person with no finder call, the
  finders for a new one, the gate for one outside the area and one the pull's keyword
  excludes, the company row built from the job); `test-upload-enrich`/`test-upload-people`
  pin the widened gate; `test-tab-split.mjs` A (the Clay tab's two Clay pulls) and J (the
  pull rows' words, the job types and the largest pull now, run for real); `test-clay.mjs`
  E4, E6, P3 and P8c list the pulls through `CLAY_RUN_FIELDS` as the sheet does.

#### Find People from LinkedIn (Clay): at its companies (run 2, 2026-12-15; migration 161)

2026-12-15, the user's priority: ship the company-matched Clay people run now, as an option on
the Clay tab's Find People sheet, ahead of the bigger one-button build (see "The one-button
build" below, built on 2026-12-17). **Run 2** asks Clay's people search for the people working now at the
client's **own** Companies (pipeline) rows that qualify (they pass its rules and their office is
inside its area) and still have no good person lead: by the companies' web addresses, one role
at a time in the client's order, **one person a company a pull**. Each person found is written
under the company row asked about and judged for the area by that company's office (D13). Run 1,
"People in the client's places", is the Find People pull of the part above and stays the
default. **Nothing starts run 2 by itself:** only a manager's Start on the sheet, or since
2026-12-17 the one pull's last stage (see "The one pull on the Clay tab, and the Maps pull"),
under run 1's rules (the Clay searches on with the client listed, company pulls, people runs;
Clay's 15% reserve and its pause; one Find People pull a client at a time). Lead runs are
unchanged: their Clay step starts run 1 only. It is built on what the probe of 2026-12-15 saw of real Clay (a
throwaway script outside the repo that asked Clay's search through the Clay CLI, never the key,
about a pilot client's companies: 39 results, the database read only); where the design and the
probe differed, the probe won.

- **Starting one: the sheet.** On the Clay tab, a client's "Find people (Clay)" (or
  `?client=TAG&clay=people`) opens the Find People sheet, which now asks **who to look for**:
  "People in the client's places" (run 1, picked each time the sheet opens) or "People at its
  companies with no good lead yet" (run 2; `src/lib/clay/sheet.ts` holds the words,
  `clay-search-sheet.tsx` draws them). With run 2 picked, the sheet shows:
  - its companies: how many qualify now of those that pass the client's rules, how many of them
    carry on a round, and the main reasons the others are left out, the largest first (four,
    the rest summed);
  - the size: the most Clay results the pull may use (1 to 50,000), offered at
    `clay_search.at_companies.run_size` (200; at 0, `run_sizes.people`). A pull asks about at
    most as many companies as its size; under the size the sheet says how many a pull of that
    size asks (the rest wait for a later pull) and about how many results it would use at the
    pilot client's rate, one for every four companies asked, never more than the size;
  - "What Clay will be asked": the query's parts (below, with the state guard on or off), the
    days before a company is asked again, what is not sent, the notes and the first query;
  - why it can't start, the first reason in plain words (the Start stays off until then).

  Start asks first, naming the companies and the most results the pull may use, then sends
  `POST /api/clay/search/runs {tag, kind: "people", mode, size, version, who: "companies"}`
  with run 2's own version (the setup's `atCompanies.version`). Manager and up; the audit line
  (`clay_search_run`) names run 2 and the companies it asks about. A body with no `who` starts
  run 1, as before; `who` "companies" is for Find People only.
- **Its refusals** (`start.mjs startClayPull` with who "companies", `refusals.mjs`; each in plain
  words, with nothing written): run 1's checks (the switches, the worker and the key, the
  originals, Clay's pause, the reserve with the largest size allowed); **the worker's heartbeat
  must list `clay_at_companies`** (an older worker: "Deploy the latest worker first"); run 2's
  own blockers: no job titles or seniority, no country (neither the rules' countries nor the
  places'), or no keywords of the client's own with the starter list not loaded; no company
  that qualifies (409 `no_companies`, each reason with how many); its companies not counted
  within the read's 5 s (503 `not_counted`, never read as none); a Find People pull of either
  kind going for the client (one open people pull a client, the `clay_runs_one_open` index; the
  words name the other kind); a stale version (409 `changed`); and a company the worker's sweep
  settled between the sheet's read and the Start's lock (409 `companies_changed`). After a
  refusal about its companies the sheet reads itself again. Run 1's blockers (no places,
  queries too long) never block run 2: a client with no places gets run 2 when its rules name a
  country.
- **The pulls list.** Each Find People pull carries a chip, "In its places" or "At its
  companies". A run-2 pull shows the companies asked, the role it is on while it goes, the
  people found (each one a Clay result), those written, those at another company (not
  written), the rest as run 1 has them and the web addresses Clay refused; its bar fills by the
  queries read. Cancelling one says its unfinished companies carry on in the next pull.
- **The company rule** (`scripts/lib/clay/companies.mjs`, `atCompaniesFor` and
  `atCompaniesCounts`, both from one read, so the counts always match the list: one read-only
  statement through `enrich_cells`' primary key and `enrich_cells_filter_idx`, never a scan,
  under a 5 s timeout of its own). A Companies row passes when its summary passes the client's rules (the Master
  Filter), it is not never-contact nor a duplicate of another row (since 164: its company's own
  row is asked about instead), its outcome is neither Error nor Waiting for a key, and its
  office is inside the area (`in_area`). A passing row is then left out under the first of these
  that applies, and asked about only when none does:
  1. its first pass is not done (queued, running, held or waiting, or the database check has not
     answered): asked by a later pull, never waited for;
  2. it has no domain;
  3. it has a good person lead: someone the database check counted (`held_people`), a People row
     under it with a usable email or waiting for Enrichley, a People row at its domain with
     "Approved email", "Already in the database" or "Waiting for Enrichley", or an AI Ark tab
     person at its domain "Ready to add" or "Already in the database" (a general inbox we hold
     doesn't count: this is about people);
  4. someone under it is still being worked (held, queued, running or waiting);
  5. another run has it: an open lead run's stamp on its row, an open AI Ark people run, or an
     open Clay pull asking about it;
  6. it was asked recently: settled within `recheck_days` (90), or every role of its round asked
     and not settled yet;
  7. its web address can't be asked about (not a domain, an IP, a directory or link page, a
     website builder, or a subdomain: a host that is not its own registrable domain), or its
     name, industry or description holds one of the pull's excluded keywords;
  8. its registrable domain is held by two or more of the client's Companies rows (a parent, a
     franchise or a portal; every row counts, qualifying or not).

  The rest are ready: those carrying on a round first, then the lowest row id. Domains are
  compared by registrable domain (`tldts`).
- **The query: T3, and why** (`query.mjs atCompaniesParts` and `atCompaniesQueries`; the parts
  are kept on the pull, `filters.parts`, so every role is asked from the same):
  ```
  select from people
  where ((location_country = "United States" and location_state in ("California", "Washington")) or (location_country = "Canada"))
    and experiences.any(
      is_current = true
      and company.domain in ("a.example", "b.example", ...)
      and job_title is_similar_to ("Facilities Manager", ...)
      and not (job_title contains ("intern", ...))
      and seniority in (...)
      and (company.company_type is_null or company.company_type not_in ("Government Agency"))
      and (company.company_size is_null or company.company_size in ("1", "2-10", "11-50", "51-200"))
    )
    and (headline is_null or not (headline contains (...)))
    and (about is_null or not (about contains (...)))
    and clay.exclude_people_identifiers(("https://www.linkedin.com/in/...", ...))
  limit 1 by clay_company_id
  ```
  - **Why T3:** the companies sit in the same `experiences.any` as the role's titles and
    `is_current = true`, so the person holds the title now at a company asked about. The
    design's first form, T1 (one `clay.filter_to_companies((...))` at the top level), lets the
    title match any other job: in the probe, 14 of the 29 people it returned held the title at
    none of the companies asked about (side jobs, other employers). Clay took T3.
  - Each company is sent by its **registrable domain** (`tldts`): in the probe a subdomain host
    found nobody.
  - Compared with run 1 it leaves out the person's city, the client's industries, its keywords
    to find and the employer keyword exclusions: these companies already passed its rules, and
    every keyword is still checked after the pull (`rule_match` reads the pull's keyword union,
    which `atCompaniesRunFilters` keeps).
  - **Only Government Agency is left out; Self Employed is allowed** (on a run-2 person that
    label would be the asked company's own; the probe's test of leaving it out too was too small
    to tell).
  - The size cap is Clay's `company_size` buckets from 1 up to the top of the client's sizes,
    never its lower end, and keeps a company with no size.
  - The held addresses left out are the people the client holds at the query's own companies
    first (`start.mjs heldPeopleAt`: the People rows under them, then Clay records at their
    domains), then this pull's own, then the newest.
  - When a query is too long, the held addresses give way first, then the headline and about
    keywords; never the companies, the role's block or the place guard. A role whose block
    leaves no room for even one company blocks run 2, in words.
- **100 companies a query, and Clay's 1,000 identifiers.** Clay took a query of 1,000 inline
  identifiers and refused 1,001 ("Maximum 1000 inline identifiers allowed."), so a run-2 query
  holds **at most 1,000 in all, its companies and its held addresses together**
  (`AT_INLINE_IDS_MAX`; the held addresses at most `exclude_max`, 200, and only what the
  companies leave). A query asks about **100 companies** (`at_companies.batch_ids`, at most 500;
  a stored value over 500 reads as 100): in the probe, more companies a query left more people
  at none of them. Run 2's own longest query is **12,000 characters**
  (`at_companies.query_chars`, 1,000 to 30,000; the probe saw 31,979 taken); run 1 keeps
  `query_chars` (8,000). The companies take at most 60% of the room the rest of a query leaves
  (80%, then all of it, only while the batches of every role still to ask don't fit the queries
  left). A pull holds at most 100 queries, with room kept for every role still to ask, and asks
  about at most as many companies as its size; the rest wait for a later pull, with a note.
- **The state guard** (`at_companies.state_guard`, on). Where the person lives, per country as
  run 1's places are built: the client's countries (`client_targeting.countries` in Clay's
  names, else its places' countries), each kept to the client's own states (`location_state`; a
  city's place counts as its state), or whole where its places hold the whole country or the
  client has no places at all. A country of the rules that none of its places is in is not
  sent, with why. In the probe, without the guard every extra person (2 of 2) lived out of
  state. Off, only the countries are sent (and the version moves). Where the person lives never
  places them; the company's office does (below).
- **Clay sends no `company_domain` and no `is_current`: the match back by name**
  (`map.mjs matchedJobAt`). None of the probe's 39 people carried
  `matched_experiences[].company_domain` or `is_current`. Each person is matched back to the
  query's companies tier by tier: the job's domain, its registrable domain, then **the company
  name as our exact copy of Clay's normalize-company-name reads it** (`clay-tools.mjs`),
  compared as lower-case words: the only tier the probe saw used. A tier places the person only
  when exactly one company of the query matches, over all of their current jobs: two or more is
  a tie, refused, and a looser tier never settles it. A job counts as current when Clay marks it
  so, or when Clay leaves `is_current` out and the query asked for `is_current = true`
  (`asksCurrentJob`: every run-2 query does); never one with an end date or marked not current.
  - A person placed nowhere is `other_company`: counted in skipped (`progress.matched` holds
    why, `past_job`, `tie` or `none`, beside the tiers that placed the others), never written,
    and weighed again when a later pull returns them, as one past the room is.
  - A person placed is written under that row. No company row is built. `written_city` and
    `written_state` are its office inside the area (its office cell; the state's name), so
    `in_area` judges the office (D13); a cell that no longer says inside leaves the person's own.
    `person_city`, `person_state` and `person_country` stay their own, so someone living abroad
    is still Outside. P#1 holds the matched job (its title and company, the row's domain);
    `company_website` is `https://<the row's domain>`; the source is "Find People from LinkedIn
    (Clay): at its companies" (it starts with the people label, so `isClaySource` holds). The
    record keeps the row's domain and company key, so later queries leave the person out.
  - Then the row goes as any Clay person's: held for the people release, the database check
    first, and the finders only for someone inside the area and clear of the rules.
- **One person a company a pull; the roles carried on across pulls** (`clay_company_asks`, 161:
  one row per company row and mode, so a demo ask never blocks a live one, holding the roles of
  its round asked, asking or settled (found, all_roles or refused, and when), the person found,
  the last pull to ask, and Clay's words for a refused web address).
  - A Start asks each ready company its own next role (a new round: the client's first), and
    writes each company's asks row in the same transaction as the pull: asking, this pull the
    last to ask, a settled round begun again or a round in progress carried on. The rows are
    locked first and checked against the read.
  - The roles go in the client's order: facility and office, operations, owner or CEO, the
    other titles. Each query keeps `limit 1 by clay_company_id`, and a company's room is one
    person, counting who the People table already holds there with a usable email or still in
    work.
  - Each page's own statement (fenced on the claim, and on this pull's rows still asking) marks
    a company's role asked once its search has ended with nobody more (a search Clay cut short,
    at its own allowance or a limit it names, marks only the companies that returned someone),
    or once it returned someone there; keeps the person written as `found_row_id`; and settles
    `all_roles` when the last role is asked with nobody written in the round.
  - When every query has been read, the companies still open (their role marked, still asking,
    nobody matched back in this pull, nobody under the row usable or still being worked) are
    asked their next role, appended as a new pass within the 100 queries and the results left.
    The pull finishes when nothing more is appended. A company where Clay returned someone is
    not asked again in the same pull: one person a company a pull.
  - A pull can end part way (its size, the 100 queries, the reserve, a cancel). The next Start
    asks each company still asking its own next role, those first, so a round never asks a role
    twice. A person written there who ends with no usable email leaves the company open for its
    next role.
  - **The sweep** (`scripts/lib/clay/asks.mjs settleClayAsks`): the worker's Clay loop, between
    slices and at most every 5 minutes, settles a company still asking once its last pull has
    ended and nobody under it is held, queued, running or waiting: `found` (someone there has a
    usable email or waits for Enrichley, from any source) or `all_roles` (every role of its round
    asked, nobody usable). At most 500 a sweep, lowest row first; each statement 30 s; a row a
    Start or a page holds is skipped (`FOR UPDATE SKIP LOCKED`), never waited for. It asks Clay
    nothing. Besides the asks rows it writes one thing (since 2026-12-17): it queues again the AI
    Ark company rows whose live ask has settled, so their own AI searches run ("The AI Ark
    company rows' hold" under "The one pull on the Clay tab, and the Maps pull"). The heartbeat
    counts both (`info.clay.loop.asks`). The engine settles `refused` itself (below).
  - **The 90-day recheck:** a settled company (found, all_roles or refused) is left out for
    `recheck_days` (90, 0 to 365) from `settled_at`, so from when its round really ended; then
    its next Start begins a new round at the first role. A company with every role asked but not
    settled yet counts as asked recently until the sweep settles it.
- **A refused query** (`runs.mjs`). A 400, 409 or 422 when a run-2 search is made, or on its
  first page (nothing came back, nothing was charged), splits its companies in two inside the
  query's entry (a queue, so the 100 queries never grow, and a search is free to make), down to
  one company. One refused alone, once Clay has taken a query of the same role, is its web
  address: settled `refused` with Clay's words and listed on the pull. Before Clay has taken
  any query of the role, the first such company is held as a suspect and the next one tried; a
  second refusal means Clay refuses the query itself, and the pull ends in error with Clay's
  words, nothing settled. More than 10 lone refusals in one pull also end it in error. A 400 on
  a later page ends it in error, as run 1's does. A 404 makes the search again from run 2's own
  base, its companies kept and the people at them left out first. The other stops are run 1's:
  the size, the reserve, the pause after a 402, three lost pages in a row, a cancel and the
  switches.
- **The settings** (`clay_search.at_companies`, 161, not seeded: a missing key reads as these
  defaults, each field on its own): `run_size` 200 (0 to 50,000), `recheck_days` 90 (0 to 365),
  `batch_ids` 100 (1 to 500), `query_chars` 12,000 (1,000 to 30,000), `state_guard` true. The
  settings route reads, saves and audits them (admins), and a settings sheet save sends them
  back as it read them, but the sheet has no fields for them yet: an admin changes one in the
  SQL editor, with a go, for example
  ```sql
  UPDATE enrich_settings
     SET value = jsonb_set(value, '{at_companies}', coalesce(value->'at_companies', '{}'::jsonb) || '{"recheck_days": 60}'::jsonb)
   WHERE key = 'clay_search';
  ```
  `run_size` is meant as run 2's size in a lead run; until lead runs make a run 2 it is only the
  size the sheet offers (the one pull sizes its run 2 from its own split, `client_runs.pull`).
  Run 2's version (what the sheet sends back) moves with what its queries
  are built from (the titles, the places, the guard, its numbers) and `recheck_days`, never
  with the company list.
- **What it costs.** Clay counts a result only for each person it returns, so a company where it
  finds nobody costs nothing, and a pull uses at most its size. On the pilot client's sample,
  asking companies every role used about 0.24 results a company (one for every four), and 13 of
  160 companies gave someone new (8%). Each person written then costs what a run-1 person does:
  the database check first, then, only inside the area and clear of the rules, about 2.9 paid
  finder and checker calls ("The costs that follow a pull"). No AI Ark credits, and no company
  rows, so no company steps.
- **The one-button build** (built 2026-12-17, on the Clay tab rather than the AI Ark page, by
  the user's choice: see "The one pull on the Clay tab, and the Maps pull"):
  - *The `pull` trigger* makes one client run per click: the company searches, then run 1, then
    run 2 at its share of the one size. `maps_runs` (161) holds the Maps pull button's runs
    (the scraper app's C5 contract).
  - *The first-pass wait* is the pull's: its run 2 waits for the rows its own company searches
    wrote to have their first pass, at most `first_pass_hours` (6) after run 1 ended. Run 2
    started on the sheet still never waits: a company still in its first pass is left out,
    counted, and asked by a later pull.
  - *The AI Ark rows' hold* is built: run 2's live ask is a `clay` people source in
    `people_at_company`, and the worker's sweep queues an AI Ark company row again once its ask
    settles, so its own AI decision-maker searches (C#41, C#56) run after run 2 asked it with
    nobody found.
  - **Still left out:** *lead runs* (their `people_linkedin` step starts run 1 only, it sends no
    `who`, `decision_makers` is as it was, and nothing reads `at_companies.run_size` for them:
    the design's stage 7b, left out on 2026-12-17); the settings sheet's fields for
    `at_companies` and for the pull (`client_runs.pull`, SQL only); and the Clay tab keeps its
    Find buttons (their removal is a later decision of the user's).
- **Migration 161** (`supabase/migrations/161_pull_trigger_clay_company_asks.sql`; the number
  is final, since 160 went to the campaign swap). Apply after 156 and 158. One transaction (`lock_timeout` 5 s): the
  `client_runs` trigger check rebuilt from its live definition plus `pull` (a check of another
  shape stops the file with nothing changed); `clay_company_asks` (above: keyed
  `(company_row_id, demo)`, no foreign key, indexed by client, demo, state and `settled_at`);
  and `maps_runs`. Both tables are server-only (RLS on, no policy, nothing for anon or
  authenticated), and no setting is seeded. Safe to run twice; it ends with a check that rolls
  everything back unless the end state holds. Back-out only while no code reads them (`DROP
  TABLE IF EXISTS clay_company_asks, maps_runs;`).
- **Deploy order** (each step with a go; nothing starts until a manager clicks):
  1. **161** in the SQL editor, before the push. Without it run 2's part of the sheet can't be
     read (run 1's is untouched: run 2 is read in a savepoint of its own), and the worker's
     sweep logs once that 161 is missing and does nothing.
  2. **The push** to main; the web deploys by itself (the workflow): the sheet's choice. Every
     run-2 Start is refused ("Deploy the latest worker first") until the worker lists
     `clay_at_companies`.
  3. **The enrich-worker upload** from a clean clone of that commit, once no Clay pull is
     mid-page (`SELECT count(*) FROM clay_runs WHERE claim_token IS NOT NULL AND claimed_at >
     now() - interval '10 minutes';` reads 0). Its heartbeat must then list
     `clay_at_companies` (`SELECT info->'capabilities', info->'clay'->'loop'->'asks' FROM
     enrich_worker_state ORDER BY last_seen DESC LIMIT 1;`).
  4. **The first run-2 pull**: a manager's Start on a pilot client's sheet, with a go naming
     the spend: at most its size in Clay results (about one for every four companies asked, as
     measured), then the finder and Enrichley calls for each person written.
- **Tests** (local database only, under the shared lock; Clay's stand-in answers a run-2 query
  in Clay's real shape, with no `company_domain` and no `is_current`, and refuses more than
  1,000 inline identifiers; nothing calls Clay): `scripts/test-clay.mjs` Q5b (the query), Q6b
  (the match back), B11 (the stand-in), P9 (the company rule, and its plan on 20,000 rows), P7b
  and P7c (the held people, the pages), P1b, P2b to P2f, P8b and P8c (the Start, its refusals,
  the routes and the sheet's words), P10 (the engine), P11 (the sweep), M5 (161's table), A1,
  A3 and S (the settings) and H2 (the worker's wiring); `test-pipeline-v2.mjs` L2 (a run-2
  person Inside by the office, the database check before the finders); `test-tab-split.mjs` I
  (the sheet's words, run for real); `test-client-runs.mjs` A7 to A9 and B5 to B7 (the pull's
  settings and 161).

#### LinkedIn (AI Ark data) off the screens, and the lead runs' two LinkedIn steps on Clay (phases 3 and 4, 2026-12-14; migration 159)

Phase 3 takes LinkedIn (AI Ark data) off the screens, keeping everything else of it so it can
come back; phase 4 makes the lead runs' two LinkedIn steps start Clay's own search. Ships off:
lead runs and the Clay searches are off, and 159 is run only after the Clay pilot.

- **Off the screens (phase 3):** `LINKEDIN_ON_SCREENS` (false, `src/lib/linkedin/types.ts`).
  Not drawn: the AI Ark tab's source picker ("Search": AI Ark or LinkedIn (AI Ark data)) in
  Pull companies and Find people, and its LinkedIn plan box (each panel reads
  `setup.linkedin` only under the flag, so a pull is the AI Ark search alone); the LinkedIn
  (AI Ark data) card under the People filters; the settings sheet's LinkedIn (AI Ark data)
  block. The texts that named it now say what is true: the AI Ark tab's header and section
  hints (AI Ark only); its People filters notes (a save replaces the Clay lists in its AI Ark
  searches, Clay's own searches keep the Clay lists; the first-save confirm asks only when
  the client is on "Clay lists in AI Ark searches"); the settings sheet's "Clay lists in AI
  Ark searches" hint; the Companies tab's note; the Clay tab's People note; the Lists page's
  competitors note (the Clay searches leave those terms out too, and check them after the
  pull). **Kept:** its data and history (a pull's or run's `LINKEDIN_SHOWN` badge, the
  candidates' hints for its old runs), `LINKEDIN_SHOWN` and `LINKEDIN_ABOUT`,
  `LINKEDIN_LABELS` and `isLinkedinSource`, the engines, the routes (they refuse while its
  switch is off), the worker's `linkedin_sources` capability, the settings and their save
  (the sheet sends `linkedin_sources` back as it read it). To bring it back: see "LinkedIn
  sources (migration 128)".
- **The places and keywords editor is on the Clay tab now.** Clay's searches read each
  client's own places and excluded keywords (`client_linkedin_settings`, through the one
  resolver). With the card off the AI Ark tab, the Clay tab's search panel draws it below
  "What Clay will be asked" (`<LinkedinSettingsCard variant="clay" kind={kind}>`, for the
  panel's kind): the same route (`/api/aiark/linkedin-settings`, manager and up), saves and
  log; without what only an AI Ark request needs (the kind picker, the LinkedIn (AI Ark
  data) switch's pill, the AI Ark request's preview); with the places not searched (outside
  the client's sending rules, which Clay's query leaves out too). A save reads the panel's
  plan again, so a Start sends the new version.
- **Migration 159** (`159_linkedin_sources_off.sql`; data only; needs
  128, not 158; run after the pilot, with a go): `linkedin_sources.enabled` false and nothing
  else (its clients, people a company, any other key and `updated_by` cleared as a
  migration's), in one transaction with `lock_timeout` 5 s, ending with a check that rolls it
  back unless it reads off with every other key as before. Safe twice (a switch already off is
  not rewritten); a missing row, or a value that isn't an object, reads as off already and is
  left as it is. Undo (with a go): `UPDATE enrich_settings SET value = jsonb_set(value,
  '{enabled}', 'true') WHERE key = 'linkedin_sources'`. Applied in production on 2026-12-14
  (and twice locally, where it was off already).
- **The lead runs' two LinkedIn steps on Clay (phase 4):** `people_linkedin` is Find People
  from LinkedIn (Clay) and `companies_linkedin` Find Companies from LinkedIn (Clay), engine
  `clay_runs` (158 added it to the engine check), in lane 3 in the client's order (the lane
  plan above). In `scripts/lib/client-runs/`:
  - *The start* is the Clay tab's own (`startClayPull`: the switches, one open pull per
    client and kind, the worker with `clay_search` and `CLAY_API_KEY` held (demo pulls:
    `CLAY_DEMO=1`), no companies_v1 table, the originals, the client, Clay's pause, the
    reserve), with no version (the worker reads the current lists) and the run kept in
    `filters.client_run`, so every row the pull writes carries `enrich_rows.client_run_id`.
    The worker hands the look its own Clay part of its heartbeat (`clayInfo:
    clayHealth.info()`: the key held or not, never the key; the key's workspace); a look
    without it reads the latest heartbeat.
  - *The size:* `clay_search.run_sizes` for the kind (people 200, companies 500 as shipped,
    editable on the settings sheet), cut to the room above Clay's reserve when the
    allowance is known (the plan says so); no room at all: the step waits (`clay_quota`).
    No other cap.
  - *No AI Ark money:* no share of the budget (`CLAY_STEPS`, not `STEP_BUDGET_GROUP`: the
    people and companies shares now go whole to the AI Ark people and company searches),
    nothing held, nothing of the batch's credits, no AI Ark balance check. `PAID_STEPS`
    stays the money's list; `ENGINE_STEPS` (the paid steps and the Clay steps) decides a
    step's start, the preview's plan and the run's end (check issue 5).
  - *Before the start* (`CLAY_GATE`): the price per credit, the receive rule, the campaigns,
    then Clay (`clay`): paused after a 402 (Clay's words; a line for you when a person clears
    it on the Clay tab's panel, for a vendor when it ends at Clay's reset) or no room above
    the reserve (a line for you): the step waits and is looked at again by itself. The
    start's own refusals: the switches skip it (in the Clay tab's words); `worker_clay`,
    `clay_key` and `demo_off` need our team (deploy the worker; set `CLAY_API_KEY` in the
    Railway dashboard); `clay_paused`, `clay_quota` and `pull_active` wait; `blocked` needs
    you.
  - *Watch and end:* `engineEnd` reads `clay_runs` (no credits); a stop at the reserve raises
    a line for you, a switch turned off one for information, lost answers or an expired
    search one for our team.
  - *The numbers* (`tally.mjs clayStepCounts`, marked `clay: true`): results read, new rows,
    already in the client's table, from an earlier Clay pull, past the people a company,
    skipped, possibly used by lost answers, the pull still going; a company pull's rows by
    outcome as a company pull's; a people pull's People rows (in work, held for the people
    release, good emails) and the company rows built from their jobs. The run's totals add
    `clay_results` (read plus possibly used) and `clay_people`; its companies add a Clay
    company pull's new rows, and "already had" what Clay returned that the client had. The
    run's note on closing and on a cancel names the Clay results used before the AI Ark
    credits ("Done. 60 Clay search results used. 0 AI Ark credits spent.").
  - *Finishing* waits for the run's held rows too (a Clay people pull's People rows wait for
    the people release), at most `finishing_days`, as before.
  - *Decision makers* follow the AI Ark company search in lane 2: they wait for it and the
    first pass of the run's `aiark:` rows only, never for a Clay pull or its rows (they need
    AI Ark ids); no AI Ark company from the run, and they are skipped, saying so. Clay's
    companies get their people from Find People from LinkedIn (Clay) and the template's AI
    searches.
  - *General emails* are watched while a Clay people pull runs too (its company rows).
  - *Cancel* stops each Clay pull of the run with the Clay tab's own cancel
    (`cancelClayRun`: nothing more asked of Clay, the page in flight still written); the step
    ends cancelled with no AI Ark credits; the route's audit line counts them.
  - *The screens:* the steps are named `CLAY_LABELS` (words.ts `STEP_LABELS`); a Clay step's
    card says the Clay results used of its size; its pulls are listed (`kind: clay_runs`,
    results read and new rows), linking to the Clay tab's panel of their kind
    (`/leads/clay?client=TAG&clay=people|companies`); their counts and a preview's plan in
    plain words; the totals add "People from Clay" and "Clay search results used"; a
    preview records the Clay check ("Clay's search results: not paused, and room above the
    reserve") when a Clay step is on; the money line adds the Clay results.
  - A run made before step 4 (its LinkedIn steps on AI Ark engines; none in production) is
    still watched, counted and shown by its engines.
- **Deploy:** in the deploy order above. Phase 3 goes out with the push, and 159 is
  step 6, after the pilot. Phase 4 goes out with the push and the worker upload. Lead runs
  stay off until switched on. Their two Clay steps are off in the lead run settings as
  seeded, and need the client on the Clay searches too. The go for switching them on names
  the spend each run brings (step 7 of the deploy order, and "The costs that follow a
  pull").
- **Tests:** `scripts/test-client-runs.mjs` part X (the two Clay steps on the stand-in) and
  the parts the budget split and the lanes changed; `scripts/test-tab-split.mjs` G (the run
  words read `CLAY_LABELS`) and H (off the screens, the editor on the Clay tab, 159);
  `scripts/test-clay.mjs` M4 (159, rolled back).

#### Count first, then add (C10; step 2, migration 166 and the count settings, step 3, the count engine, step 4, the count routes and the count card, and step 5, Add from the count, 2026-12-18)

C10's plan (2026-12-16): Clay can't count a search without reading it, and every result it
returns counts against the workspace's search results for the year, so a count costs what a
pull costs. So a **count** reads every match into our own list (`clay_records` and
`clay_client_records`, outcome `counted`) and writes no row, so no enrichment, finder call or
disk growth starts; the card says "N match · M new"; and **Add** then writes the counted
records as rows, asking Clay nothing more. "Pull up to N" stays as it is for small pulls and
the lead runs (at most 50,000): the live ceiling is not lifted. The build, each step with its
own go:
1. honest words on today's pulls (web only, live since 2026-12-16: "The pull rows' words"
   above);
2. **migration 166 and the count settings, inert** (this part);
3. **the count engine, inert until step 4's routes** (this part: the worker's page statement
   for counts, its own duplicates, the check-in, Keep counting, Stop here, Continue for counts
   and pulls, exact or at-least words, 12 tries, `remake_max`, and the Start with the disk line;
   the heartbeat lists `clay_count`);
4. **the count routes and the count card (web), off until an admin switches counts on for a
   client, and refused until the worker's heartbeat lists counts** (this part: `POST
   /api/clay/search/count`, Stop here and Continue; the card "How many match?" on Find
   Companies and Find People; the counts' own switch and client list; the settings sheet's
   check-in, ceiling and page size);
5. **Add from the count (worker and web), refused until the heartbeat lists adds** (this
   part: `POST /api/clay/search/add`, the add engine, Add all and Add 1,000 now on the count
   card, Stop adding);

then, each when its trigger comes: 6, repeat pulls take from the list first; 7, the count in
the one pull's section ("The one pull on the Clay tab", below; AI Ark's Count matches and
`POST /api/companies/count` stay); 8, parts for very big searches; 9, run 2 over every
qualifying company.

**Step 2 ships inert.** By itself nothing makes a count or an add, no code reads
`clay_runs.purpose`, and the count settings read as their defaults with nothing reading them
but the settings route.

**Step 3 ships inert too.** Nothing calls `startClayCount`, `continueClayRun` or
`stopCountHere` until step 4's routes, so the push changes nothing the web does, and with no
count in the table the worker's count path never runs. What the worker upload changes for
pulls is listed under its deploy step below.

**Step 4 ships off.** Its push puts the count card on the Find sheets, but Count matches,
Keep counting and Continue counting are refused in words until both hold: the counts' own
switch is on with the client on its list (`clay_search.count.enabled` and `.tags`, not
seeded: off with no client, so the push alone starts nothing, even with step 3's worker
uploaded), and the worker's heartbeat lists `clay_count` (step 3's upload). Switching counts
on for a client is its own go: from then a manager's click spends Clay search results. The
pulls themselves, their words and their routes are as before, but for three things the push
changes: the Pulls list and the one pull's history hold pulls only (a count is on its card),
a pull's Start names a count going (they share the slot, as step 3 made them), and Cancel
words its audit line for a count.

- **Migration 166** (`supabase/migrations/166_clay_count_add.sql`). Apply after 158. One transaction (`lock_timeout` 5 s: the
  worker writes both tables), safe to run twice, ending with a check of the end state that
  rolls everything back unless it holds:
  - `clay_runs.purpose`: text, not null, default `pull`. `pull` is today's Find Companies or
    Find People (reads Clay, writes rows; every row before 166 is one); `count` reads every
    match into our own list and writes no row; `add` writes counted records as rows and asks
    Clay nothing. A constant default, so the table is not rewritten.
  - **The size by what a row is for.** `clay_runs_size_requested_check` is rebuilt from its
    live definition (158's 1 to 50,000) to 1 to 1,000,000: a count's ceiling, an add's size.
    The new `clay_runs_pull_size_check` keeps a pull at 50,000 in the database, as
    `CLAY_SIZE_MAX` keeps it in the code (`CLAY_COUNT_SIZE_MAX` is the 1,000,000).
  - **One open.** `clay_runs_one_open` is rebuilt from its live definition to one open pull
    **or count** a client and kind: they share the slot (both read Clay for the same table,
    and Clay's one loop makes one call at a time), so a long count holds the client's next
    pull of that kind, as a long pull does. The new `clay_runs_one_open_add` allows one open
    add beside them, so a long paced add never holds up the next count or pull.
  - **`clay_client_records_counted_idx`** (new): `(client_tag, kind, demo, last_seen_at)`
    where `outcome = 'counted' AND row_id IS NULL`, the records a count kept that no add has
    written yet: what an add reads, and what a later pull takes first within `keep_days`.
    158's outcome check already takes `counted` (and step 3's `duplicate`). Since step 3 a
    record a count only listed (outcome `counted` or `duplicate`, `row_id` null) takes what
    the next pull or count did with it (written, with its row; already held; counted again),
    so the list stays the records no row was made for; read "counted and not added" as
    `outcome = 'counted' AND row_id IS NULL`, as the index does. Step 5's add sets the
    `row_id` of what it writes.
  - A size check or one-open index of any other shape (a hotfix made since 158, or missing)
    stops the file with nothing changed. No table is added, so the access rules stay 158's
    (server-only).
  - `startClayPull` still refuses a Start while any row of the client and kind is open (since
    step 3 it reads `purpose`, through `to_jsonb`, only to name a count going), which is the
    same rule while every row is a pull or a count: so step 2's push changes nothing with or
    without 166. Step 5 narrows that check to pulls and counts, so a pull can start beside an
    open add.
  - **Back-out** (the lines in the file's comment, in one transaction): refused while any row
    is a count or an add; otherwise it drops the two new indexes and the column and puts
    158's size check and one-open index back. Only while no count or add exists. Step 3's
    worker runs without 166 too (it reads `purpose` through `to_jsonb`, so every row is a
    pull), and a count's Start is refused without it (`not_migrated`).
- **The count settings** (`clay_search.count`, not seeded: a missing key, or a block that
  isn't an object, reads as the defaults; each field read on its own, a value of the wrong
  type or out of range as its default; `clayCountFrom` in `scripts/lib/enrich/settings.mjs`,
  which `claySearchFrom` uses):

  | Field | Default | Range | What it is for (read by step 3's engine and Start; the switch by step 4's routes) |
  |---|---|---|---|
  | `enabled`, `tags` | off, no client | a client tag each | the counts' own switch and client list (step 4): a count's Start, Keep counting and Continue counting need it on for the client, on top of the Clay searches' switch and the pipelines its kind needs (`flagOn` `clay_count`; refused `count_off`, `count_not_listed`); a count already going reads on to its check-in or its end when it is switched off (Cancel stops it). Since step 5 an Add's Start needs it too, and in the same way an add already going reads on when it is switched off: the pipelines' or the Clay searches' switch, or Stop adding, stops an add going, not this one |
  | `check_in` | 25,000 | 1 to 50,000 | results a count reads before it stops, at the end of the search it is on, to ask "Keep counting" or "Stop here"; inside one search it reads at most what one pull reads (`CLAY_SIZE_MAX`) before it asks |
  | `ceiling` | 200,000 | 1 to 1,000,000, and at least the check-in | the most one count reads in all ("Keep counting" raises its size to this); a stored check-in over it reads as the ceiling |
  | `page_size` | 500 | 1 to 500 | results a call asks Clay for in a count; pulls keep `clay_search.page_size` (100) |
  | `keep_days` | 90 | 0 to 365 | days a counted record no add has written stays for a later pull to take first (step 6; 0: none) |
  | `remake_max` | 20,000 | 0 to 1,000,000 | a search Clay dropped (404) after reading more than this is not read again from the top (each result read again counts again): the count stops and says so, and Continue lets a person choose |
  | `disk_line_gib` | 118 | 1 to 100,000, whole GiB | the database plus its WAL (`pg_database_size` and `pg_ls_waldir()`, as the disk watcher reads them) at or over which a count is refused at its Start and an add waits; 118 is the line agreed with the database session on 2026-12-17 for the 135 GB disk |

  The settings route (`PUT /api/companies/settings`, admins; field `clay_search.count`,
  checked by `cleanClaySearch`) reads them, saves them and puts each change in the
  `enrich_settings` audit line (eight lines: "Clay counts off to on", "Clay counts' clients
  no client to TAG", then one a number). A field left out keeps what is stored, a bad one
  is refused in words (`CLAY_COUNT_LABELS`), and a check-in over the ceiling is refused,
  whether both are sent or the ceiling alone is lowered under the stored check-in. The
  settings sheet (step 4) shows the switch, its clients, the check-in ("Results before a
  count asks"), the ceiling ("Most one count reads") and the page size ("Results a count
  page"); `keep_days`, `remake_max` and the disk line keep what is stored (the disk line is
  set with the database session). Once step 3 is in, a change here changes what a count may
  spend: each with its own go.
- **The count engine** (step 3; `scripts/lib/clay/runs.mjs`, with a count's numbers and words in
  `scripts/lib/clay/count.mjs`). A count is a `clay_runs` row of purpose `count`. The Clay loop
  works it as a pull (the claim and its 10-minute lease, the switches, the pause, the reserve
  page by page, the search, one page a slice, every answer Clay gives), but each page is
  written by one statement fenced as a pull's (`COUNT_SQL`): `clay_records`,
  `clay_client_records` (outcome `counted`, or `already_held`, `duplicate`, `seen_before`,
  `over_room` or `skipped`; no `row_id`), the counters and the cursor, counted once by its page
  id. No row, cell, company row or delivery, so no first pass, OpenAI or finder call.
  - *Pages* ask `clay_search.count.page_size` (500; pulls keep 100), 25 while the allowance is
    unknown or over an hour old, never past the room above the reserve. Each page's Clay answer
    time is kept (`progress.answer`: the pages timed, the last, the longest and the sum, in ms;
    a pull's too), since a 500-result page is not measured yet.
  - *Its dedupe* is a pull's plus its own records, since it writes no row: the same Clay record
    again (under a second job type, or read again after Clay dropped a search) is already held
    and counted once (`progress.dupes.record`); another record with a web address it counted
    (one live pull's 260 "already in the table" were all these), or a person with a LinkedIn
    address or a name at the same company it counted, is a `duplicate` (`dupes.web`,
    `dupes.person`: the same company or person, never
    held by the client); a record from an earlier pull that has its row is `seen_before`; a
    domain or a person in the client's tables (any source) is `already_held`; and the room at a
    company counts the People table's people there and the people this count counted there (by
    the domain index; a company known only by its name, among the records the count read first).
    The counters: `fetched` (the results Clay returned), `progress.counted` (new to the client),
    `already_held` (the duplicates in it), `seen_before`, `over_room`, `skipped`.
  - *Weighed again.* A record a count only listed (`counted` or `duplicate`, no row) is new to
    the client until a row is made: every later pull and count, of both kinds, weighs it again
    and it takes what that run did with it (the pulls' statements too). The held lists
    (`heldDomains`, `heldPeople`, `heldPeopleAt`) never leave it out of a query, except a
    count's own when its search is made again.
  - *The check-in.* A count's size is its check-in (`check_in`, 25,000). Once it has used that
    many results it reads on to the end of the search it is on, at most `search_max` (50,000,
    what one pull reads) inside one search, then stops (status `stopped`, code `check_in`) to
    ask. **Keep counting** raises its size to the ceiling as set then, and it reads on (in the
    same search when it stopped mid-search) with no second question. **Stop here** keeps what
    it counted (code `by_you`).
  - *How it ends* (its stop code; its words from `countStopWords`): `done` when every search
    ended, exact ("All 6,242 matches counted: Clay had no more companies for this search.")
    only when every search ended with Clay having no more and no page is missing, else "At
    least N match: ..."; `ceiling` (status done: "At least 200,000 match: one count reads at
    most 200,000 of Clay's search results (a setting)."); and, stopped, `check_in`, `by_you`,
    `reserve`, `lost` (3 lost answers in a row), `expired` (Clay dropped its search 3 times) and
    `remake`. N counts each record once. A page is missing (`progress.missing`) only when Clay
    may have served it and it never reached us: a page in flight when the worker stopped, or a
    200 with no list. An answer lost and asked again is served again, so it is only possibly
    charged twice (`lost_results`), never missing.
  - *Tries.* A failing slice backs off from 30 s, doubling to 15 minutes: a count gets 12 tries
    (about 1.8 hours) before it ends in error; a pull keeps 6.
  - *Expired searches.* Under `remake_max` (20,000 read), Clay's dropped search is made again
    from the top with the count's own records left out first (a record read again is counted
    once, though Clay counts it again; `progress.dropped`), at most twice. Past it the count
    stops (code `remake`), saying how many would be read again, and Continue makes it again
    anyway (`progress.remake_ok`).
  - *Its tables* are only read: a client with none yet holds nothing, and the count looks them
    up again each slice while it has none. *Demo:* a demo count (`CLAY_DEMO=1` on the worker)
    reads the stand-in's made-up matches.
  - The claim and the due check take pulls, counts and (since step 5) adds, and read `purpose`
    through `to_jsonb`, so the worker runs before 166 too (every row a pull).
  - What step 4's card reads (all in the row): the counters above, `size_requested` (the
    check-in, then the ceiling), `filters.count`, `stop_code`, `stop_reason`, `attempts` and
    `next_try_at` ("try 3 of 12"), and in `progress`: `counted`, `dupes`, `read` and `ended` by
    search, `query`, `answer`, `missing`, `dropped`, `remade`, `continued`.
- **The Start, Keep counting, Stop here and Continue** (step 3; `scripts/lib/clay/start.mjs`,
  for step 4's routes; each in the caller's transaction):
  - `startClayCount`: run 1 only (`who` places: the companies run 2 would ask about are counted
    from our own tables, free); 166 applied (`not_migrated`); under the client's Clay lock, the
    switches; one open pull or count of the client and kind (they share the slot, so a count
    open also makes a pull's Start, and the one pull's Clay stage, wait: `pull_active`); the
    worker online with the pipeline's originals, the Clay searches and the key (demo:
    `CLAY_DEMO`), and its heartbeat listing `clay_count` (`worker_count`); no phase 1 table, the
    originals loaded (an add writes rows they work), the client; Clay not paused, and its
    check-in within the room above the reserve (`clay_quota`: "A count that reads 25,000 before
    it stops to ask would leave under 15% ..."); the database and its WAL under
    `disk_line_gib` (`disk_line`; a size that can't be read, `disk_unknown`); the plan's version
    and blockers. Then the row: purpose `count`, its size its check-in, today's plan of
    searches, and `filters.count` (`check_in`, `ceiling`, `remake_max`, `search_max`) as set at
    its Start. No table, delivery or row is written: it names the client's tables when it has
    them, only to read them.
  - `continueClayRun` puts a stopped, cancelled or failed count or pull back in the queue, the
    same row (`finished_at` cleared, as 158's closed check allows): its counters, records and
    progress kept; its stop code, words, error, tries and run of lost answers cleared
    (`progress.continued` counts the times). A count at its check-in, stopped there by a person
    or at its ceiling has its size raised to the ceiling as set now (`keep: true` is Keep
    counting, only at the check-in); any other reads on to its own most. A search Clay dropped
    too often (or, for a count, past `remake_max`) is made again. Refused: an add, one still
    going, one a worker's slice still holds (cancelled mid-page: `finishing`, until it lets go
    or its claim is older than the lease), run 2 (a new pull carries each company on), a lead
    run's pull (its run has moved on), one whose every search was read, one at its size or
    ceiling; then a Start's checks for
    what is left (the switches, the slot, the worker and `clay_count`, the pause, some room
    above the reserve; for a count, the disk line).
  - `stopCountHere`: a count waiting at its check-in becomes stopped by the person (`by_you`:
    "At least N match. You stopped counting here."); Continue still reads on to its ceiling.
  - `databaseSize`: `pg_database_size`, and `pg_ls_waldir()` where the role may read it
    (`pg_monitor`), as the disk watcher reads them.
- **The count routes** (step 4; manager and up, each in one transaction, each refusal a 409
  or 400 in plain words with nothing written, each audited):
  - `POST /api/clay/search/count {tag, kind, mode, version}` (`src/app/api/clay/search/count/
    route.ts`): `startClayCount` with the plan's version the page loaded (400 without it;
    `who` other than places 400: run 2's companies are counted free, below); its refusals
    are a pull's Start in a count's words plus the counts' own switch and client list
    (`count_off`, `count_not_listed`), 166 (`not_migrated`), the worker's heartbeat listing
    `clay_count` (`worker_count`) and the disk line (`disk_line`, `disk_unknown`). 201 with
    the count as the card shows it. Audit `clay_search_count` (what it reads before it asks,
    its ceiling, its searches, "no row written").
  - `POST /api/clay/search/count/stop {id}` (Stop here): `stopCountHere`; 409
    `not_at_check_in` for a count not waiting at its check-in, 404 for none. Audit
    `clay_search_count_stop`.
  - `POST /api/clay/search/runs/continue {id, keep}` (Continue counting; `keep: true` is Keep
    counting): `continueClayRun`, for a count or a pull (the card uses it for counts; the
    Pulls list offers no Continue yet); its refusals are step 3's (`going`, `finishing`,
    `read_to_end`, `at_ceiling`, `not_at_check_in`, `run2`, `client_run`, an add, then a
    Start's checks, for a count with the counts' switch and the disk line). Audit
    `clay_search_continue`.
  - `POST /api/clay/search/runs/cancel` cancels a count too ("count ... cancelled at N
    results read, M new counted (no row written)"): what it counted stays in the list, and
    Continue reads on.
  - `GET /api/clay/search/setup` carries `count` (in a savepoint of its own, so a failure
    there leaves the panel; `countError`): the count settings now, why a count can't start
    before a click (the switches and the counts' own, each mode's worker with `clay_count`,
    the disk line, its size read only for a client the switches allow a count for), and the
    newest count of the kind with a few of its counted
    records (`clayCountExamples`, 5, newest first, by 166's counted index) and, for people,
    the companies they work at and those the client has no row for yet
    (`clayCountCompanies`: by web address in the Companies table, any source, or a company
    row a Clay people pull built; within 3 s, else null, never none), both read free from
    its own list once it has stopped. `GET /api/clay/search/runs` (the poll) carries the
    newest count's numbers (`count`), and its pulls list (`clayRunsFor`) holds pulls only;
    so does the one pull's history (`src/lib/pull/server.ts clayEntries`).
- **The count card** (step 4; "How many match?", `src/components/clay/clay-search-sheet.tsx`
  `CountCard`, its words in `src/lib/clay/sheet.ts`, its numbers from `count.mjs
  countCardOf`): above the Pull card on Find Companies and on Find People in its places ("Pull
  up to N" stays below it for small pulls and the lead runs, at most 50,000). On Find People
  at its companies (run 2) the card is run 2's free count instead ("K of TAG's companies have
  no good lead yet and qualify now ... This number is free"), read from the client's own
  tables.
  - *Before counting:* Clay can't count without reading; a count spends search results as a
    pull does and adds nothing ("adding what was counted comes in a later step"). "Count
    matches (asks you after 25,000 Clay search results)", and under it the results left, what
    is kept back, where a count stops to ask (at most 50,000 in one search) and its ceiling.
    Refused in words, first reason first (`countRefusal`): the card not read, the switches
    and the counts' own, 166, the worker and `clay_count`, Clay's pause, the plan or its
    blockers, a count going, a pull going (one slot), the disk line, the check-in past the
    room above the reserve. A confirm names the spend before anything is asked.
  - *While it goes* (polled every 5 s): "Counting: 4,100 found so far · 3,950 new to TAG ·
    150 already in TAG's tables · Clay has more · 2 minutes so far", by job type for people
    ("Facility or office 2,720 (all) · Operations 491 (all) · Owner or CEO 1,200 so far, Clay
    has more · Other: next") or by search for companies with more than one, the results used
    so far, its waits ("Waiting: ..." for Clay's pause, or a failed slice "Trying again at
    3:15 PM (try 3 of 12)"), and Cancel.
  - *Once it stops:* "6,242 companies match · 5,982 new to TAG · 260 sharing a web address
    with another match" (exact only when every search ended with Clay having no more and
    nothing is missing, else "At least N ..."), each record by where it landed (new, in the
    client's tables, the same company or person as another match, from an earlier Clay pull,
    past the room at one company, no company, no Clay id); its stop words; what came back
    twice ("1,673 people came back under a second job type. They're counted once here, but
    Clay counted each one."); a search Clay dropped and read again; "Counted on 16 December
    2026. This count used 6,242 Clay search results; 967,541 are left this period."; 5
    examples read free from the list (companies: Company, Website, Head office, Employees,
    Industry; people: Name, Job title, Company, Lives in); and the Add estimate, marked as
    one, with how many never became leads on the rows it comes from ("about 1 in 6" companies,
    "about 1 in 3" people) and that adding is a later step.
  - *The Add estimate* (`ADD_ESTIMATE` in sheet.ts, per new record, from one client's
    December 2026 rows as C10's plan measured them per Clay result, turned per new record
    and with the database's own memory of each row added; WAL aside): companies $0.0401 of
    OpenAI, 1.16 paid finder and checker calls, 74.7 kB and 0.34 worker-hours a thousand;
    people $0.0276, 2.53 calls, 67.3 kB and 0.32 worker-hours a thousand (with the company
    rows built for them: "they work at about N companies TAG doesn't have yet"). Rounded to
    two figures. Vendor prices are recorded nowhere, so these stay estimates.
  - *Next:* at its check-in, its question (going on costs one result a match, up to the
    ceiling as set now; a search Clay dropped is read again from the top) with Keep counting
    and Stop here; after Stop here, at the ceiling (once the ceiling setting is past what it
    used), cancelled, failed, at the reserve or on lost answers, Continue counting; after
    Clay dropped a search past `remake_max`, Continue counting anyway (its confirm names the
    results read again). Nothing once every search was read to its end.
- **Add from the count** (step 5; the engine in `scripts/lib/clay/runs.mjs` `advanceAdd`, an
  add's numbers and words in `scripts/lib/clay/add.mjs`, the Start in `scripts/lib/clay/start.mjs`
  `startClayAdd`). An add is a `clay_runs` row of purpose `add`: it writes the records a count
  kept in our own list (outcome `counted`, no row, the count the last run to see them) as rows,
  and asks Clay nothing, so it uses no Clay search result.
  - *Add all* takes as many records as are left in the count's list at its Start: its size is
    that number (`createClayAdd`), never more, so the manager gets no more rows than the "Add
    all N" they confirmed. It takes the oldest sightings first, so the records its count lists
    later (Keep counting, Continue) mostly wait for the next Add; if some of those left at its
    Start leave the list another way meanwhile (a pull takes them), a later-listed record can
    take their place, within the same number. *Add N* takes at most N (1 to `CLAY_ADD_SIZE_MAX`, 1,000,000), its size the
    smaller of N and what is left; the rest stays counted for the next Add. The card offers Add
    all, and on Find Companies Add 1,000 now (`CLAY_ADD_SOME`) when more is left. Its filters
    are its count's (the keyword union every row's rule check reads by the row's `clay_run`, a
    people count's tracks and room), less `count`, with `add`: `count_id`, `all` and `left`
    (what was in the list at its Start: the card's "of N"). No query; its count's workspace;
    its delivery (`Find Companies from LinkedIn (Clay)` or `Find People ...`, a people add's
    second one for the company rows it builds), the client's tables made or compiled as a
    pull's Start makes them.
  - *Its Start* (`startClayAdd`, each refusal in words with nothing written): the size (400);
    166 (`not_migrated`); the count there (404) and stopped (`going`); under the client's Clay
    lock a count's switches (the pipelines its kind needs, the Clay searches, the counts' own
    switch and client list); one open add a client and kind (166's `clay_runs_one_open_add`:
    `add_active`); the worker (`addModeRefusal`: online, the pipeline, the Clay searches and its
    heartbeat listing `clay_add`, `worker_add`; no Clay key and no `CLAY_DEMO`); no phase 1
    table, the originals, the client; the disk line (`addDiskRefusal`: `disk_line`, or
    `disk_unknown` when the size can't be read); something left in the list (`nothing_left`).
    An add has its own slot: a pull or count of the kind going doesn't hold it, and an add going
    holds no pull or count (`openClayRun`, the lead run's `clayOpen` in
    `scripts/lib/client-runs/pull.mjs` and `startClayPull` read pulls and counts only).
  - *Its slices* (`advanceAdd`, the Clay loop's claim, no Clay client): the switches (the
    pipelines its kind needs and the Clay searches; off: it stops, code `switch`, "Stopped: ...
    so nothing was added after that." The counts' own switch is not one of them: as a count
    going reads on, an add going reads on when counts are switched off, and Stop adding ends
    it); the disk line (the database and its WAL at or over `disk_line_gib`, or its size
    unread: it waits, code `disk`, looking again every 5 minutes); the rows its tables still
    have to work (held, queued, running or waiting: 2,000 or more in the table it writes, or
    for people in the Companies table too, and it waits, code `rows`, looking again every
    minute: `addRoom`). Either wait first looks whether anything is left in the list
    (`ADD_LEFT_SQL`): with nothing left (its last slice took the rest, or a later pull or count
    took it meanwhile) it ends `done` instead, so its slot and its delivery's counts never wait
    for room it no longer needs. Then the next 500 records still in the list (`ADD_LIST_SQL`,
    by 166's counted index, oldest sighting first), at most its size and the room (so a slice
    may take fewer than 500, and an Add N over 500 takes several), sorted again as a pull sorts
    a page against the tables as they are now (`sortCompanies`, `sortPeople`: one that reached
    the client's tables after the count is held, people past the room at their company now are
    over room, a record the sort can't place is skipped) and written by a pull's one statement
    in its add form
    (`writeSql`/`writePeopleSql` with `add`): rows and cells (companies queued; people held,
    each under a company row built free from their job, queued, in the second delivery), each
    record taken leaving the list in the same statement (written with its row, or what it is
    now; its times seen kept: an add is no sighting; no registry write), the counters
    (`fetched` stays 0) and `progress.taken`, counted once by a page id, and written only while
    the add is running and its claim is still this slice's (`addParts`' `live`: `status =
    'running' AND coalesce(claim_token = $2, false)`). So a Stop adding before the write, or a
    claim another worker took over after the 10-minute lease (or took and let go), leaves the
    rest counted: no row, no record off the list, no counter, no cursor, and the slice ends
    on its lost claim. A pull writes its page even then (Clay charged for it); an add loses
    nothing by not writing. Why it waits is kept in `progress.waiting` (`why`, `code`, `since`)
    and cleared when it writes. A failing slice backs off as a pull's (6 tries) and drops its
    wait, so the card shows the failure ("The last try failed (...)"), not the old wait.
  - *How it ends* (`addStopWords`): `done` when the list had no more ("Every record left in
    the count's list was taken (30): 29 added, 1 already in the client's tables now (they
    reached them after the count)."; a people add adds "N company rows were built for
    them."), `size` when it took its size and the list still holds more ("10 taken from the
    count's list, as asked: 10 added. The rest stays counted, and Add takes it later."; an Add
    all whose count listed more since: "50 taken from the count's list, as many as were left when
    adding started: 50 added. The count has listed more since: they stay counted, and Add
    takes them later."; one that took its size and emptied the list is `done`). With nothing
    left at all: "Nothing was left in the count's list to add." Its delivery received what it
    took and created what it wrote; a people add's second delivery the company rows it built. **Stop
    adding** is the cancel route (`cancelClayRun` gives an add's deliveries their counts now):
    what was added stays and is worked, the rest stays counted. An add is never continued
    (`not_continued`): Add takes what is left.
  - *On the card* (`src/lib/clay/server.ts` `addSetup`, `addView`, `latestAdd`; the words in
    `src/lib/clay/sheet.ts`; `AddNow` in the sheet): under the newest count once it has
    stopped, and while an add goes whatever the count's state (a count can go again beside it:
    Keep counting, Continue or a new count; its progress and Stop adding stay in view), the
    newest add while it goes ("Adding: 2,000 of 5,982 added · 1,210 through their first steps ·
    12 skipped (they reached ABC's tables after the count)", the rows through their first
    steps being its delivery's rows done, waiting or error, by `enrich_rows_source_status_idx`),
    why it waits or its last failed try, Stop adding, or how this count's last add ended; then
    Add all / Add 1,000 now with its question (how many, into which table, no Clay search
    result, what each row then costs, 500 at a time while the tables have room), the spinner on
    the button pressed, refused in words first (`addRefusal`: the switches, 166, the worker and
    `clay_add`, nothing counted, the count going, an add going, the disk line, what is left not
    read in time (`clayCountLeft` within 3 s) or none). What is left in the list is the setup's
    read, and only for the count it was read for (`addLeftOf`: the poll can show a newer count
    than the setup read; for another count it reads as not read). The poll lists the newest
    add, so the sheet polls every 5 s while it goes; the setup is read again when the add ends,
    whatever else goes (a pull of its kind can run beside it), so the buttons, the refusal, the
    confirm and the estimate never name what was left before it. The count card's lead and the
    Add estimate now say adding uses no more Clay search results, and the estimate prices what
    is left in the list (none once nothing is left; every record the count found new while
    that is not read).
- **Deploy order** (each step with a go):
  1. **Migration 166** in the SQL editor, before the push. If it times out
     on the 5 s lock wait, run it again at a quiet moment: it is idempotent. Then check:

     ```sql
     -- 'pull'::text, and only pull rows:
     SELECT column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'clay_runs' AND column_name = 'purpose';
     SELECT purpose, count(*) FROM clay_runs GROUP BY 1;
     -- Both named:
     SELECT to_regclass('public.clay_runs_one_open_add') AS add_index, to_regclass('public.clay_client_records_counted_idx') AS counted_index;
     -- A pull still stops at 50,000: CHECK (((purpose <> 'pull'::text) OR (size_requested <= 50000)))
     SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'clay_runs_pull_size_check';
     ```
  2. **The push** of step 2 to main. The web deploys by itself: the settings route reads,
     saves and audits `clay_search.count` (its defaults until saved). Nothing else changes,
     and there is no worker upload: the worker's copies of `settings.mjs` and `start.mjs`
     change only what it doesn't read, so its upload waits for step 3.
  3. **Step 3's push** to main (after 166; with step 2's if that is not pushed yet). The web
     deploys by itself and changes nothing it does: no route calls `startClayCount`,
     `continueClayRun` or `stopCountHere` until step 4, and with no count in the table the
     held lists and a Start's words are as before.
  4. **Step 3's enrich-worker upload**, with its own go, from a clean clone, only when no Clay
     pull is mid-page (`SELECT count(*) FROM clay_runs WHERE claim_token IS NOT NULL AND
     claimed_at > now() - interval '10 minutes';` reads 0). Then check that its heartbeat lists
     the capability:

     ```sql
     -- true once the new worker beats:
     SELECT info -> 'capabilities' ? 'clay_count' AS counts FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1;
     ```

     What it changes for pulls: a pull whose last page fills its size and ends its last
     search now ends "All matches pulled: ..." (it ended with no words); each page's Clay
     answer time is kept (`progress.answer`), and a page lost to a worker stop or an answer
     with no list in `progress.missing`. A pull's tries (6), its expired searches (made again
     twice, then it stops) and how it reads and writes are as before, and the rules for
     records a count listed act only once a count exists. No count can be made until step 4.
  5. **Step 4's push** to main (after step 3's; web only, no migration, no worker upload: the
     worker's copies of `settings.mjs`, `start.mjs`, `count.mjs`, `refusals.mjs` and
     `companies.mjs` change only what it doesn't read). The web deploys by itself: the count
     card appears on the Find sheets, refused in words ("Clay counts are off. An admin can
     switch them on in the settings."), so nothing is counted, and while counts are off it
     reads only the count table (no disk size, no record); the Pulls list and the one
     pull's history hold pulls only (there is no count yet), and the settings sheet shows the
     counts' switch, clients, check-in, ceiling and page size. Then check the switch reads
     off with no client:

     ```sql
     -- null or false, and null or []: no client can count
     SELECT value #> '{count,enabled}' AS counts_on, value #> '{count,tags}' AS counts_clients FROM enrich_settings WHERE key = 'clay_search';
     ```
  6. **Counts switched on for a client**, its own go (the settings sheet: Clay counts on, the
     client on its list): from then a manager's Count matches spends Clay search results (each
     match one of the period's, whether or not it is ever added), up to the check-in before it
     asks and the ceiling in all. Before any count larger than one client's usual pull, the
     disk line is confirmed with the database session; any live count names its spend.
  7. **Step 5's push** to main (after step 4's; no migration: 166 already allows adds). The
     web deploys by itself: Add shows under a stopped count, refused in words ("The worker
     that is running can't add counted Clay records yet. Deploy the latest worker first.")
     until the upload. A pull's Start and a lead run's Clay stage no longer wait for an add
     (there is none yet).
  8. **Step 5's enrich-worker upload**, its own go, from a clean clone, with the same
     mid-page check as step 3's. Then its heartbeat lists `clay_add`
     (`SELECT info -> 'capabilities' ? 'clay_add' FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1;`).
     From then a manager's Add writes rows that the pipeline works (OpenAI and paid finder
     calls); an Add starts only for a client whose counts are switched on. Once going, an add
     is stopped by the pipelines' or the Clay searches' switch, or by Stop adding, not by the
     counts' own switch (as a count going reads on when counts are switched off). Before any
     Add, the disk line is confirmed with the database session.
     **Rolling the worker back past step 5:** an older worker never claims an add, and its
     Starts and lead runs' Clay stages take an open add for a pull going (`pull_active`, looked
     at again every 5 minutes), so stop every open add first. Find them with
     `SELECT id, client_tag, kind FROM clay_runs WHERE purpose = 'add' AND status IN ('queued', 'running');`
     and stop each with Stop adding on its card, or the cancel route
     (`POST /api/clay/search/runs/cancel` with `{"id": ...}`): what was added stays, the rest
     stays counted. The web then refuses a new Add (`worker_add`) until the worker that adds is
     back.
- **Files:** step 2's: `supabase/migrations/166_clay_count_add.sql`;
  `scripts/fixtures/migration-166.mjs` (apply, back-out and status of 166 on the shared local
  test database, until 166 is on main); `scripts/lib/enrich/settings.mjs`
  (`CLAY_SEARCH_RANGES.count`, the defaults, `clayCountFrom`, `cleanClaySearch`,
  `CLAY_COUNT_LABELS`); `scripts/lib/clay/start.mjs` (`CLAY_PURPOSES` and `CLAY_COUNT_SIZE_MAX`
  beside `CLAY_SIZE_MAX`); `src/lib/companies/types.ts` (`ClayCountSettings`),
  `src/lib/companies/server.ts` (the copies and the audit lines) and
  `src/app/api/companies/settings/route.ts` (its comment). Step 3's:
  `scripts/lib/clay/count.mjs` (new: `clayPurposeOf`, `countNumbersOf`, `countAhead`,
  `countMost`, `countMatchesOf`, `countExact`, `countStopWords`, `COUNT_ATTEMPTS`,
  `COUNT_SEARCH_MAX`; pure, so step 4's card can read it without the engine);
  `scripts/lib/clay/runs.mjs` (`COUNT_SQL`, the count's sort, its stops, `PULL_ATTEMPTS`, the
  weighed-again rules, the claim never taking an add, the pulls' end words);
  `scripts/lib/clay/start.mjs` (`startClayCount`, `continueClayRun`, `stopCountHere`,
  `databaseSize`, the held lists, `clayWorkerView`'s `count`); `scripts/lib/clay/refusals.mjs`
  (`CLAY_COUNT_CAPABILITY`, `countWorkerRefusal`, `countDiskRefusal`, a count's words);
  `scripts/lib/clay/quota.mjs` (`startRoom` and `reserveStopText` in a count's words);
  `scripts/enrich-worker.mjs` (the heartbeat lists `clay_count`). Step 4's:
  `src/app/api/clay/search/count/route.ts`, `src/app/api/clay/search/count/stop/route.ts` and
  `src/app/api/clay/search/runs/continue/route.ts` (new); `src/app/api/clay/search/runs/
  cancel/route.ts` (a count's words), `runs/route.ts` and `setup/route.ts` (their comments);
  `src/lib/clay/server.ts` (`countView`, `countViewFull`, `latestCount`, the setup's `count`,
  the poll's `count`, `beforeCount`); `src/lib/clay/types.ts` (`ClayCountCard`,
  `ClayCountView`, `ClayCountSetup`, the examples); `src/lib/clay/sheet.ts` (the card's words,
  `countRefusal`, `ADD_ESTIMATE`, `COUNT_GOING_FOR_PULL` in `startRefusal`);
  `src/components/clay/clay-search-sheet.tsx` (`CountCard`, `CountNow`, `AtFreeCountCard`,
  the poll); `src/components/companies/settings-sheet.tsx` (the count's switch, clients and
  three numbers); `src/lib/pull/server.ts` (the history holds pulls only);
  `scripts/lib/clay/count.mjs` (`countCardOf`); `scripts/lib/clay/start.mjs`
  (`CLAY_COUNT_FIELDS`, `clayCountsFor`, `clayCountById`, `clayCountExamples`,
  `countExampleOf`, `clayCountCompanies`, `hasPurposeColumn` exported, `clayRunsFor` pulls
  only, `cancelClayRun` answering what it was for, the counts' switch in the Start and
  Continue); `scripts/lib/clay/refusals.mjs` (`countSwitchRefusal`);
  `scripts/lib/clay/companies.mjs` (`rowsWithin` exported); `scripts/lib/enrich/settings.mjs`
  (`count.enabled` and `.tags`, `flagOn` `clay_count`); `src/lib/companies/types.ts`,
  `server.ts` and `src/app/api/companies/settings/route.ts` (the switch's copies, audit
  lines and comment). Step 5's: `scripts/lib/clay/add.mjs` (new: `addRoom`, `addDiskWait`,
  `diskGibOf`, `addCardOf`, `addStopWords` with Add all's own words at its size, the slice and
  the waits); `scripts/lib/clay/runs.mjs` (`advanceAdd`, the add forms of the write statements
  fenced on the add running and its claim, `addWaits` ending an add with nothing left, `endAdd`,
  a failing slice dropping its wait, the claim taking adds, `finish` giving an add's delivery
  what it took); `scripts/lib/clay/start.mjs` (`startClayAdd`, `createClayAdd` with Add all's
  size what is left, `addModeRefusal`, `clayCountLeft`, `CLAY_ADD_FIELDS`, `clayAddsFor`,
  `clayAddById`, `clayAddWorked`, `openClayAdd`, `openClayRun` reading pulls and counts only,
  `cancelClayRun` for an add, `clayWorkerView`'s `add`);
  `scripts/lib/clay/refusals.mjs` (`CLAY_ADD_CAPABILITY`, `addWorkerRefusal`,
  `addDiskRefusal`); `scripts/enrich-worker.mjs` (the heartbeat lists `clay_add`);
  `scripts/lib/client-runs/pull.mjs` (`clayOpen` without adds);
  `src/app/api/clay/search/add/route.ts` (new); `src/app/api/clay/search/runs/cancel/route.ts`
  (an add's words); `src/lib/clay/server.ts` (`addView`, `addViewFull`, `latestAdd`, `addSetup`,
  `beforeAdd`, the poll's `add`); `src/lib/clay/types.ts` (`ClayAddCard`, `ClayAddView`,
  `ClayAddSetup`); `src/lib/clay/sheet.ts` (the add's words, `addLeftOf`, the lead, the
  estimate's last sentence and what it prices); `src/components/clay/clay-search-sheet.tsx`
  (`AddNow` while an add goes whatever the count's state, the button pressed, the add kept and
  polled, the setup read again when an add ends).
- **Tests** (local database only, under the shared lock; this branch applies 166 for each
  suite's run and backs it out after with the fixture, comparing the two tables' state
  before and after): `scripts/test-clay.mjs` A1 and A3 (the count settings read and checked),
  S (the route: read, saved, audited, refused), and M6 (166 in a transaction rolled back:
  applied twice, every earlier row a pull, the purposes, the sizes, the one-open rules, the
  counted index serving an add's read, a shape it refuses, its end-state check and its
  back-out). Step 3's: part K (made-up clients `CLTEST_K...`, the count's settings small, the
  stand-in with each search's own scripted pages, or the demo stand-in itself): K0 the
  numbers and words with no database; K1 a Start's refusals in words with nothing written, and
  the count (no table, delivery or row); K2 and K3 the dedupe across pages and the records
  weighed again by a later pull and count, the next query never leaving a listed record out;
  K4 and K5 the check-in, Keep counting, the ceiling, Stop here and Continue after it; K6 a
  people count (duplicates by LinkedIn address and name across job types, the room with the
  table's people and its own, no row) and a later people pull writing listed people; K7 to
  K12 lost answers and Continue (exact: nothing missing), Continue for a pull and its
  refusals, a search dropped under and past `remake_max`, a third expiry, a 402 pause, a 429
  backing off to a count's twelfth try (a pull's sixth), a cancel; K13 the pulls' end words;
  K14 a demo count through `clayFor`; K15 the claim never taking an add (rolled back). H2
  checks the worker lists `clay_count`. Every count made is removed, so 166's back-out finds
  none after the run. Step 4's: A1 to A3 and S the counts' switch and client list (read off
  with no client, `flagOn` `clay_count`, `countSwitchRefusal`, saved and audited, refused in
  words); K1, K5 and K8 a count's Start and Continue refused while counts are off (a pull's
  Continue is not); K16 `countCardOf` on a companies and a people count (every record by
  where it landed), the examples read free from the list, a people count's companies (within
  its time limit), the count list and the Pulls list apart; K17 the routes (roles, a count's
  Start and its refusals in words before a click and after, one slot with pulls, the poll,
  Cancel, Continue, Stop here at the check-in, Keep counting refused after it, Continue to
  the end, the audit lines, the one pull's history without counts); K18 a people count on
  the card. `scripts/test-tab-split.mjs` M: the card's words run for real (every refusal in
  order, the live and stopped lines, by search and job type, what came back twice, a
  dropped search, the results used and left, the check-in, the waits, what it offers next
  and its confirms, the examples, the Add estimate, run 2's free count, a pull's Start
  refused while a count holds the slot), the sheet wired to the routes and the poll, the
  routes manager and up, and the settings sheet's count fields. Step 5's: `test-clay.mjs`
  part L (made-up clients `CLTEST_L...`): L0 an add's numbers and words with no database (the
  room, the disk, its refusals, the worker it needs, its card, its stop words, Add all's at its
  size); L1 its Start's refusals in words with nothing written, the add (Add all's size what
  is left at its Start, its filters, its delivery, no query, one open add, a pull starting
  beside it), a lead run's Clay Find Companies stage (`planPull`) running beside an open add
  and waiting (`pull_active`) beside an open count; L2 Stop adding (queued: nothing taken, the
  delivery's counts, everything left counted, never continued; landing mid-slice through the
  disk hook: nothing written; after 1,990 rows still to work let a slice take exactly 10 and
  the next wait, and one row worked let the next take 1 more, already in the table (no row):
  the delivery received 11 and created 10);
  L3 a slice whose claim was taken over, or taken and let go, before its write (no row, nothing
  off the list, no counter, the lost claim logged), then Add all (queued rows in one slice, a
  record that reached the table after the count held, each record leaving the list, its times
  seen and the registry untouched, the rows' Clay run the add, nothing left after); L4 Add N
  then Add 99 with 20 left (done), the card's reads; L5 the waits (2,000 rows still to work, a
  failing slice after it dropping the wait, the disk line, its size unread, counts switched off
  reading on, a pipeline switched off stopping it) and Add again; L6 a people add (held rows
  under company rows built in the second delivery, the room weighed again now, no registry
  write and the times seen kept); L7 the routes (roles, bad bodies, `worker_add` before a click
  and after, Add all, the poll, Stop adding, the setup after); L8 Keep counting beside a queued
  Add all (the add takes the 50 left at its Start and ends at its size in Add all's words, the
  50 listed since waiting), and an add whose list a later count took while it waited at the
  disk line or for room (it ends done at its next look); L9 Add 600 over 610 records (two
  slices, 500 then 100, ending at its size); L10 a people add's room (2,000 held People rows,
  2,000 rows still to work in its Companies table, the room left taken) and its Stop adding
  (each delivery's counts). K15 now checks the claim takes an add (one naming no count ends in
  error), and H2 that the worker lists `clay_add`. `test-tab-split.mjs` M: the estimate pricing
  what is left in the list; N: the add's buttons, every refusal in order (what is left only as
  read for the count shown, `addLeftOf`), its question, its progress, waits and ends, Stop
  adding's question, the sheet's wiring (Add drawn while an add goes whatever the count's
  state, the setup read again when an add ends, the spinner on the button pressed) and the
  route.

### The one pull on the Clay tab, and the Maps pull (C2 and C5, 2026-12-17; no migration)

2026-12-17, the user: "yes move it to the clay section". **One size and one click for one
client** make one client run with the trigger `pull` (161) on the lead-run engine: AI Ark's
company search and Clay's Find Companies side by side, then Clay's Find People in the client's
places (run 1), then Clay's Find People at its companies with no good lead yet (run 2) once the
new companies have had their first pass. The **Maps pull** (C5: the scraper app's contract v1 of
2026-12-15) sits beside the button. Where the build differs from the C2 design, the user's
changes won:
- the section lives on the **Clay tab**, not the AI Ark page;
- AI Ark's **Count matches** and `POST /api/companies/count` stay (a seam is left for the Clay
  counts, C10's S7, not built);
- the Clay tab's **Find Companies (Clay) and Find People (Clay) sheets stay** (their removal is
  a later decision of the user's);
- the **AI Ark tab keeps** its filters and its own pulls (below, "What stays where");
- **lead runs' own steps are unchanged** (the design's stage 7b is not built).

No migration: 161 already holds the trigger, `clay_company_asks` and `maps_runs`. Nothing is
pulled until a manager clicks. The click is refused until the enrich-worker's heartbeat lists
`client_runs_pull`, and the Maps pull says "Not connected yet" until the owner saves
`GMAPS_UI_URL` and `MAPS_RUN_KEY` on the web service.

- **What a pull is** (`scripts/lib/client-runs/pull.mjs`; `createClientRun` with trigger `pull`
  and the engine in `advance.mjs`). One `client_runs` row with only four steps:
  - `companies_aiark` (lane 2): AI Ark's company search, a company pull in parts started with
    `startCompanyPull`. It takes no count and no versions: the worker reads the current lists,
    in P3's one list order;
  - `companies_linkedin` (lane 3): Clay's Find Companies;
  - `people_linkedin` (lane 3): run 1, then run 2, two Clay pulls on one step, kept in
    `client_run_steps.links.pull` (phase `run1`, `gate`, `run2`; each run's planned size, the
    results passed on to it, its pull id and how it ended);
  - `general_emails`: watched only.

  The run keeps `settings.engine_mode` (live or demo, chosen per pull). Its engines, Clay's
  workspace, allowance and pause are read in that mode, whatever the worker's own. The run also
  keeps the shares and sizes, the versions, `first_pass_hours` and any receive block. Its
  `cycle_date` is NULL, and its budget says it has none.
- **One size and the split** (`client_runs.pull`, not seeded: a missing key reads as its
  default; `pullSizes` in `scripts/lib/client-runs/settings.mjs`, which the page and the engine
  share). The size N is 1 to 50,000 and counts Clay search results plus AI Ark companies: the
  most the pull uses.
  - Default 500; presets 100, 250, 500, 1,000 and 2,500 (1 to 8 sizes, rising).
  - The split is 20/20/30/30 over AI Ark companies, Clay companies, run 1 and run 2: whole per
    cents adding to 100. Each share is rounded down, and what rounding leaves goes to the Clay
    stage with the largest share (run 2 on a tie), never to AI Ark or to a share of 0. So 500
    gives 100/100/150/150. A share of 0 skips its stage.
  - `first_pass_hours` is 6 (1 to 48). `client_runs.triggers.pull` is on unless stored false.
  - Admins change them on the pipeline settings sheet (Settings on the Companies tab, the
    Pulls part; C2 stage 9a): the switch, the default size, the sizes offered, the four shares
    (their sum shown) and run 2's most hours. The save (`PUT /api/companies/settings`, field
    `pulls`, checked by `cleanClientRuns`) writes only `triggers.pull` and the `pull` block,
    and only when they change; the lead runs' own switch, triggers, steps and the rest of the
    row stay as stored (they are still changed in the SQL editor). A field left out keeps its
    stored value; a bad one is refused in words. Each change is in the `enrich_settings` audit
    line.
  - Run 2's own numbers (`clay_search.at_companies`) are on the same sheet, under the Clay
    searches: the days before a company is asked again, the companies in one query, its
    longest query and the state guard. Its size in a lead run stays off the sheet until lead
    runs make a run 2 (stage 7b).
  - Clay results a Clay stage leaves unused pass on: Find Companies to run 1 (else run 2), and
    run 1 to run 2. A cancelled stage passes none, and AI Ark's share never turns into Clay
    results.
  - Each Clay stage is cut, in order, to the room above Clay's 15% reserve: in the plan, and
    again when it starts. Every page still stops at the reserve.
- **The order** (one look a minute, under the lead runs' lease):
  - Both company searches start side by side. Run 1 starts once both have ended.
  - When run 1 ends, run 2's wait begins, unless run 1 stopped at the reserve, stopped on a
    switch, or was cancelled. In those cases the step ends with run 1, since run 2 would stop
    the same way. The Clay engine now keeps how a pull ended (`progress.stop_code`: `reserve`,
    `switch`, `lost`, `expired`, else its status), so this never reads the words.
  - A run 1 that would not run (a share of 0, its plan blocked) goes straight to the wait, its
    clock starting then. With run 2 skipped too, the step is skipped.
- **The first-pass wait** (`firstPassCounts`, `gateStep`). Run 2 waits while any row the pull's
  company searches wrote is still in its first pass (queued, running, waiting or held), or has
  someone under it still being worked. These rows are the sources of its AI Ark parts and of
  its Clay company pull, read by index. The wait lasts at most `first_pass_hours` after run 1
  ended. Then run 2 starts on the companies ready; the rest wait for a later pull.
  - Run 2's start (`startRun2`) is one transaction: the step, then the run, locked as cancel
    takes them, then every check of the sheet's Start (`startClayPull` with who `companies`).
  - Its size is its share plus what the earlier Clay stages left unused, cut to the room.
  - Clay paused, another Find People pull going, the worker offline, or the companies not
    counted in time or moved (`RUN2_RETRY`, `run2Waits`): it stays in its wait and is tried
    again every 5 minutes (a look before then reads and asks nothing, so a slow companies read
    is not repeated every minute), with a needs-attention line saying who can clear it: our
    team for the companies not counted (`not_counted`) or the worker, you for another pull
    going, an info line for companies that moved; Clay's pause keeps its own line. Never past
    a deadline: an hour after the later of the first-pass wait's end and the first such
    refusal. Then the step ends with run 1's end and "Run 2 was not started: <why> It was
    tried again from ... to ...", the line kept, and the pull closes (the client's one open
    run with it). Started, the lines are marked fixed. The button row shows such a wait as
    Waits (not as the first pass).
  - Any other refusal ends the step with run 1's end and why run 2 did not start, with a line
    for our team when a worker or the pipeline is at fault.
- **None of A4's money rules.** A pull never reads the client list, the receive rule (churn
  aside), the price per credit, the campaigns, AI Ark's 10,000-credit floor, the batch day's
  credits or the lead runs' master switch. It has no push and no preview. It still obeys:
  - the client's own switches (`switchedOff`, `scripts/lib/client-runs/switches.mjs`, shared
    with the lead runs; the Clay searches' own refusals);
  - Clay's 15% reserve and its pause (a paused Clay stage waits, a line saying who clears it;
    no room above the reserve: skipped);
  - each engine's own brakes and floors. The AI Ark search's hold is its own brake
    (`companyChainBrake`), and company pulls keep `company_pipeline.min_balance`.
- **Closing and cancel.** A pull closes as soon as its engine steps have ended, with no
  finishing wait. Its numbers freeze then, and its note counts the rows still in work, which
  carry on. The people step counts run by run (`counts.phases`: run 1; run 2 with the companies
  asked, found and at another company). Cancel is the run page's, or "Cancel the pull" in the
  section (`POST /api/client-runs/cancel`). It stops every engine the pull started and says
  which run was going, or that run 2 was still waiting and is never started.
- **The click's refusals** (`createPull` in advance.mjs; each in plain words, nothing written).
  Right after the request's own checks (the first four below), a client with any client run
  open, whatever its trigger, gets that run back: the route answers 409 `already_open`. In
  order:
  1. a mode other than live (a pull has no preview);
  2. the size (a whole number from 1 to 50,000);
  3. the engines' mode (live or demo);
  4. the versions' shape;
  5. pulls off (`trigger_off`);
  6. not a client (404);
  7. churned (its status holds "churn") or its churn date past or within 15 days (`churned`,
     `churning`);
  8. the receive block not confirmed (below);
  9. the worker offline (`worker_offline`), or without `client_runs_pull` (`worker_old`:
     "Deploy the latest worker first");
  10. the plan moved since the page read it (409 `changed`, for the versions sent only);
  11. every stage skipped (`nothing_to_run`: "Nothing would run", each stage's reason).
- **The receive block** (review check 6's second confirm). A client that can't receive leads
  for a reason other than churn (`fn_client_receive_block`: its status, group, the Groups tab,
  its places) may still be pulled, since a pull only fills the database. The route refuses it
  with 409 `receive_block`, the block named, until the click sends the block as it is now. The
  page's second confirm names it and sends it as `receive_block`. `createPull` takes the block
  seen as an opt-in (`blockSeen`), so no other caller changes.
- **The plan** (`planPull`, read only; the page shows it and the click checks it). For each
  stage it gives the share, the size, whether it would run, wait or be skipped and why, and its
  version:
  - skipped: a share of 0; the client's switches; the worker in this mode (either engine: the
    worker online with `pipeline_v2`; AI Ark: its key or `AIARK_DEMO`, `company_runs`, and
    `company_parts` for more than one part; Clay: `clay_search`, its key or `CLAY_DEMO`, and
    `clay_at_companies` for run 2); the engines' plan blockers; no room above the reserve;
  - waits: another pull of its kind going, or Clay paused.

  Run 2's ready companies are shown for information only: none ready now is not a skip,
  because the pull's own new companies join once their first pass is done. The plan also gives
  the allowance in the pull's mode, and `nothingText` when every stage is out.
- **The AI Ark company rows' hold** (`scripts/lib/enrich/pipeline-actions.mjs`,
  `scripts/lib/clay/asks.mjs`).
  - `PEOPLE_SOURCES` is `ai_ark` and `clay`. `clay` is run 2's live asks row: looking while it
    asks, settled once its round settles, which settles every track. A demo ask is never read.
  - A track is settled when no source is still looking and at least one has settled it. With
    run 2 never having asked, the rule is exactly as before.
  - The worker's Clay-loop sweep (`settleClayAsks`) then queues again, in a transaction of its
    own, each AI Ark company row (one with an AI Ark id) that meets all of these:
    - its live ask settled in the last 2 days, by the engine or the sweep;
    - the row is done, waiting or in error;
    - its `people_at_company` cell does not read run 2 as settled yet;
    - its pass ended less than 30 minutes after the settle, so a row can't go round for ever.

    At most 500 a sweep; a row a worker holds is left for the next. Rows with no AI Ark id
    (Google Maps places, Clay's companies) are never queued. The heartbeat counts them
    (`info.clay.loop.asks.requeued`).
  - **New spend:** with `people_pipeline.ai_searches` on for the client, an AI Ark company row
    that run 2 asked with nobody found now runs its own C#41 and C#56 AI decision-maker
    searches, under `openai_usd_per_day`.
  - Not adopted (review check 9): treating a track as settled when no source can look. The AI
    Ark tab keeps its people runs, and adopting it would start AI searches on clients outside
    Clay. Worth a user decision if those runs are ever removed.
- **The routes** (manager and up; each checks its caller with `requireRole("manager")`).
  - **`GET /api/pull?tag=&size=&mode=`** (read only, 15 s; size defaults to the setting's,
    mode to live; `src/lib/pull/server.ts`, shapes in `src/lib/pull/types.ts`). It answers:
    - the plan, shaped for the page;
    - each engine's live and demo readiness, and Clay's allowance in the pull's mode;
    - AI Ark's brake and its credits left (a free read after the transaction, only when its
      stage would run), with the floor and the low-balance warning;
    - the receive block, and why the button can't start;
    - the client's open run. For an open pull, each stage as it stands in words (run 2's wait
      with its counts and latest start, then its role and companies), its good emails so far
      counted live, and its links;
    - the Maps pull's state (read here only);
    - `count`, the seam for C10's S7: `aiark` names `/api/companies/count`, `clay` is null
      until S7, `run2Ready` is run 2's free count.
  - **`POST /api/pull {tag, size, mode, versions, receive_block}`**: `createClientRun` with
    trigger `pull`, who clicked from the session. 201 `{run, created: true}`; 409
    `already_open` with the run going; every refusal with its code. Audit `pull` ("TAG: pull
    of up to N queued (run ...)", demo said so).
  - **`GET /api/pull/history?tag=&kind=&before=`**: every pull kind of the client, newest
    first, 20 a page (a cursor to the microsecond).
    - Pulls and lead runs each come as one entry with their steps. A pull's good emails are
      counted live, each count kept a minute: a pull closes while its people are still worked.
    - Then the engine runs no client run started: AI Ark tab pulls and weekly top-ups, company
      pulls (one entry a pull, its parts in it), people runs (Buy and Cancel while one waits
      for its Buy click), Clay pulls, Maps pulls (with the places received under their run
      id), and Maps places that came on their own (one entry a day).
    - Chips: `pulls`, `companies`, `people`, `maps`, `topups`. Each entry names its own tab's
      cancel route. `anyOpen` sets the page's pace.
  - The Maps routes are below. `GET /api/client-runs?trigger=pull` lists pulls only.
- **The section on the Clay tab** (`src/components/pull/pull-section.tsx`, a sheet beside the
  two Find sheets; its words and rules in `src/lib/pull/page.ts`, pure, which the tests run for
  real).
  - *Where it opens:* the **Pull** button at the top of the tab (the table's client); a
    client's "no tables yet" view; the "No Clay tables yet" view ("Pull for a client": it asks
    for one); and `?client=TAG&clay=pull` (`pullHref`, `src/lib/pull/href.ts`, which the run
    page and the history link to). Closing it takes `?clay=` out of the address.
    `?clay=companies|people` still open the Find sheets.
  - *The Pull card* (`pull-card.tsx`) reads `GET /api/pull` for the size and mode on screen:
    at once, then 400 ms after a change. It shows:
    - three rows: the company searches side by side, run 1, and run 2 with the first-pass
      wait. Each stage has its chip (Will run, Waits, Skipped), its size, why, and a "What it
      asks" fold. A Clay stage's fold opens the client's Find sheet in the section's place;
      AI Ark's points to its company filters and Count matches on the AI Ark tab;
    - From (Live or Demo), only when both engines' demo is ready;
    - Size: the presets or a number, with the split line under it (computed as the click
      splits it);
    - the cost box: AI Ark in credits (about 0.1 a company, at most its brake, its balance,
      the floor, the low-balance warning); Clay's results this pull may use of those left,
      the reset, the share kept back and the largest pull now; run 2's companies ready now;
      and after the pull, the free database check, the finders at about 2.9 paid calls a
      person (naming finders the worker holds no key for) and the company steps;
    - Clay's pause, with Clear for admins;
    - the first reason the button can't start.
  - *The click:* one confirm that adds up every stage's spend, then a second confirm naming any
    receive block. Every answer is in words; 409 `changed` and 409 `receive_block` read the
    plan again.
  - *While a pull or a lead run is open,* its progress replaces the stages, read every 20 s:
    each stage's line, the good emails so far, its tables, its run page and Cancel the pull. A
    table link closes the section, so the table shows.
  - *The history* (`pull-history.tsx`): the chips, Newer and Older. It is read every 5 s while
    an entry other than a Maps pull is going, else every 20 s; a Maps pull runs for hours, and
    its own panel reads it. An entry's Cancel, or Buy, comes after a confirm, and the page
    calls only the routes listed in `ACTION_ROUTES`.
  - Pulls switched off: "Pulls are off. An admin can switch them on in the pipeline settings
    (Settings on the Companies tab, under Pulls)." (`TRIGGER_OFF.pull`), the switch the sheet
    now holds.
  - A Clay stage's "What it asks" opens the client's Find sheet at the stage's own view
    (`clayLinkOf`): Find Companies; Find People in the client's places for run 1, and at its
    companies for run 2 (the sheet's optional `initialWho`), never run 1's view for run 2.
  - *Run now* while a pull holds the client's one open run answers 409 `already_open` with
    that run, named a pull: "TAG has a pull going (from the Clay tab), so nothing new was
    started: one run per client at a time." (`alreadyOpenWords`, the route, its toast and the
    dialog alike), never "a lead run going".
- **What stays where** (the user's decisions of 2026-12-17):
  - *The AI Ark tab* keeps:
    - its client rules and People filters (the editor; the one pull's AI Ark stage reads the
      same company filters);
    - Pull people, Pull companies with **Count matches** (`POST /api/companies/count`: 0.5
      credit, plus 0.1 a further search) and Find people, with their routes
      (`/api/aiark/count`, `/api/aiark/runs`, `/api/companies/runs`,
      `/api/companies/people/runs`) and their cancels;
    - the weekly top-ups' pulls.

    Those pulls are separate from the one pull. A tab pull needs its count; the one pull's AI
    Ark stage takes none.
  - *The Clay tab* keeps its **Find Companies (Clay)** and **Find People (Clay)** sheets as they
    were (run 1 or run 2 by hand; `POST /api/clay/search/runs`), its tables, the Inbound URLs and
    setup sheets.
  - *The Companies tab*'s strip says the one pull is on the Clay tab and links it first, beside
    its two AI Ark tab links.
- **The Maps pull** (C5, the contract v1 of 2026-12-15, agreed with the scraper app's side;
  `src/lib/pull/maps.ts`, `maps-pull-button.tsx`). It asks the scraper app (gmaps-ui) to scrape
  **one client in full**, and nothing is picked here. The scraper app takes:
  - every category it holds for the client, with its numbered family;
  - every keyword-sheet keyword of those families, less those containing one of the client's
    `exclude_terms` (from the places feed, read at the start);
  - every town with a Google location id.

  A repeat run pays for every search again; only places the scraper app already sent the client
  are dropped. Places come back as always, through the client's inbound URL (held until the
  client is on company pulls), each chunk now carrying `extra.run_id`.
  - *The connection:* `GMAPS_UI_URL` (the https address alone; http only on 127.0.0.1 or
    localhost, for the tests) and `MAPS_RUN_KEY` (32+ characters, no spaces), both on the web
    service only. Either one missing or malformed: "Not connected yet", naming the variable,
    and nothing is called.
  - *The calls,* server to server only: `POST /api/database/runs` (a start, or `dry_run`: a
    preview, nothing made), `GET /api/database/runs?client_tag=` (the client's newest runs),
    `GET /api/database/runs/{run_id}` and `POST /api/database/runs/{run_id}/cancel`.
    - Every call sends `Authorization: Bearer MAPS_RUN_KEY` and never follows a redirect.
      Timeouts: 60 s for a start or a dry run, 30 s for a read or a cancel.
    - A 3xx, an answer without a JSON `code`, a 5xx, a dropped connection or
      `request_in_progress` all mean "no answer yet"; a 4xx with a code is a refusal.
    - The key and the address are never logged, stored, answered, audited or put in an error.
      Every kept text is cleaned of both.
  - *This database's checks before a start* (the contract's section 12, `mapsChecks`):
    - a client, not churned and not churning;
    - not on the scraper cards job's `hold_tags`;
    - its card checked, with `state` `ok` or `changed`;
    - the dry run shows exactly one active URL on the card, and sending not paused.

    Off the company pulls' list is a note only: the places are kept, held.
  - *The flows* (`/api/pull/maps`, manager and up):
    - `POST {tag, dry_run: true}` is the confirm's preview: the searches, whether the towns come
      from onboarding, the active URLs, and the client's newest run from the scraper app's
      list. Nothing is made, nothing spent.
    - `POST {tag}` is always a new request (the contract's section 12: "A new click gets a new
      request_id"). It reads the open run again first; a start still inside its 15 minutes is
      left to the poll (409, nothing sent), and one past them is settled from the scraper
      app's list first (below). It then makes the checks and the dry run, writes a
      `maps_runs` row 'starting' under a per-client lock (one open row per client), and sends
      START with that row's new `request_id`. So a lost answer is sent again (by the poll)
      with the same request_id, and can never make a second run.
    - The answers: 201 made; 200 the same request answered again; 202 no answer yet;
      409 `run_open` (that run is followed, kept under its own request_id); 503 when a start
      past its 15 minutes can't be settled yet (its list unreadable: a new request might be a
      second run); every refusal code of the contract's section 11, in plain words.
    - Only the first answer to a start can say nothing was made: a refusal of the first send
      is kept as 'refused'. A refusal of a later send (after one whose answer was lost: a key
      changed on one side first, say) keeps the row 'starting', since the scraper app checks
      the key before it looks the request up; and 'refused' is this database's inference, so
      an answer that carries a run with the row's own request_id (a dry run's `run_open`,
      followed) moves the row to that run's status, where it can be cancelled.
    - It sends `source` `aiark_tab` (the contract's only value for the button; renaming it
      needs the scraper app's side) and `requested_by`, the manager's user id. Audit
      `maps_pull`.
  - *The poll:* `GET /api/pull/maps?tag` gives the button's state (not connected, blocked with
    the first check that fails, ready, open), the checks, the open run and the client's Maps
    pulls with the places received under each run id.
    - The panel reads it every 60 s while a run is open, and every 30 s while a start waits
      for its answer.
    - The open run is read again from the scraper app at most every 30 s. Statuses only move
      forward, and a read that fails keeps the last numbers and says so.
    - A start still 'starting' is sent again (the same request) by the poll only, for 15
      minutes after the click (`MAPS_RETRY_WINDOW_MS`), never while its first send may still
      be waiting for its own answer (its first minute). A click never sends it; the button is
      off while a start waits.
    - Past the 15 minutes and the last send's minute (`MAPS_SETTLE_AFTER_MS`) it is never
      sent again: the poll (or a click) reads the scraper app's list of the client's runs
      (`settleStarting`, 20 runs). A run with its request_id is followed on the row, whatever
      its status; none: nothing was made, and the row is closed as 'refused' with the code
      `not_made` (what it last heard kept beside it). The list unreadable: still 'starting',
      read again at the next poll. Settled, a click is a new request with the checks, the dry
      run and the confirm first; so a start left days ago is never sent again unchecked.
  - *Cancel* (`POST /api/pull/maps/cancel {request_id}`, audit `maps_pull_cancel`):
    - scraping or delivering: cancelled, `cancelled_by` the user id. No further search is
      sent; searches already sent were paid for, and their places still come;
    - preparing: 409 `run_preparing` (cancel again in minutes);
    - already cancelled: 200;
    - done, failed or refused: 409;
    - still starting: 409, nothing to cancel yet.

    The button draws Cancel only while scraping or delivering.
  - *The statuses* (the contract's section 7):
    - preparing: the searches are being saved, about 5 to 15 minutes per 100,000;
    - scraping;
    - delivering: it stays so while the client's sending is paused or its card has no active
      URL;
    - done: nothing of the client's left in the scraper app's buffer, 60 minutes after the
      last search;
    - failed: `save_failed`, `interrupted`, `searches_failed` or `client_removed`;
    - cancelled.

    A small client is done within hours; a big run takes 1 to 3 days.
  - *`maps_runs`* (161, server-only) keeps:
    - `request_id`, the key, made here;
    - `run_id`, unique, from the scraper app's answer;
    - `status`: starting, refused, preparing, scraping, delivering, done, failed or cancelled;
    - `last_answer` (cleaned), `counts`, `requested_by` and `source`.
  - *The places of each run:* the intake keeps a valid `extra.run_id` in the delivery's
    `meta.run_id` (see "Inbound URLs"). Each Maps pull counts its deliveries, places and new
    rows by it. Places whose run id no `maps_runs` row knows (the scraper app's own form) show
    as Maps places that came on their own.
  - *Not in v1:* choosing categories, keywords or towns; a URL per run; place counts from the
    scraper app; skipping pairs scraped recently; a plan hash between the preview and the start;
    cancel while preparing. A lead run's Maps step would use the same start (source
    `lead_run`), and is not built.
- **What a pull spends** (counts, not dollars; under the daily caps that already exist):
  - AI Ark credits for its share: about 0.1 a company, at most the brake.
  - Up to the Clay shares in Clay search results (80% of N with the default split). Each
    result counts, even one the client already has.
  - For each new person: the free database check first, then, only for a person inside the
    area and clear of the rules, about 2.9 paid finder and checker calls.
  - For each new company (both company searches, and each company row built from a run-1
    person's job): the company steps.
  - For AI Ark company rows run 2 asked with nobody found: their AI searches (above).

  A Maps pull spends the scraper app's searches (keywords times towns, each paid there, a
  repeat run paying again), then the company steps of its places once the client is on company
  pulls.
- **Deploy order** (each step with a go; nothing is pulled until a manager clicks):
  1. **161 must be in.** Check in the SQL editor that
     `SELECT to_regclass('public.maps_runs'), to_regclass('public.clay_company_asks');`
     names both. If not, apply 161 first (run 2's deploy order, step 1).
  2. **The push** to main. The web service deploys by itself on the push: the section, the
     routes, the run page's words and the intake's run id. The Pull button is refused ("Deploy
     the latest worker first") until step 3, and the Maps pull says "Not connected yet". The
     Find sheets and the AI Ark tab work as before.
  3. **The enrich-worker upload** from a clean clone of that commit, once no Clay pull is
     mid-page (`SELECT count(*) FROM clay_runs WHERE claim_token IS NOT NULL AND claimed_at >
     now() - interval '10 minutes';` reads 0). The go names what the upload changes by itself:
     AI Ark company rows whose live run-2 ask settled in the last 2 days are queued once, and
     for clients with the AI searches on, their C#41 and C#56 searches then run (OpenAI, under
     `openai_usd_per_day`). Its heartbeat must then list `client_runs_pull` and
     `clay_at_companies` (`SELECT info->'capabilities', info->'clay'->'loop'->'asks' FROM
     enrich_worker_state ORDER BY last_seen DESC LIMIT 1;`).
  4. **The first pull:** a manager's click for one pilot client at the smallest preset, with a
     go naming the spend. At 100 that is 20 AI Ark companies (about 2 credits, at most the
     brake), then up to 80 Clay results (20 companies, 30 people in its places, 30 at its
     companies). After that come the finder and Enrichley calls for each person written
     (about 2.9 each), and the company steps for up to 20 + 20 new companies and the rows
     built from run 1's people. Read the run page as it goes: both searches, run 1, run 2's
     wait and start, and the close.
  5. **The Maps pull, by the contract's rollout:**
     - The scraper app's side deploys first, with `MAPS_RUN_KEY` unset there: its four paths
       answer 503 `not_set_up`.
     - The owner makes the key (at least 32 characters, no spaces, a value of its own that
       differs from every other key; for example `openssl rand -hex 32`), never pasted in a
       chat. He saves it as
       `MAPS_RUN_KEY` on gmaps-UI and on the lead-database web service, with `GMAPS_UI_URL`
       on the web service only. Saving a variable on gmaps-UI redeploys it: do it only when no
       Maps run is preparing and no scrape form is saving. Variables saved in the Railway
       dashboard wait as staged changes until Deploy is clicked; the web service then
       redeploys with them.
     - The button then shows "Maps pull", or a client's first failed check, instead of "Not
       connected yet".
     - Dry runs first: a click shows the dry run's confirm; answer no, and nothing is made or
       spent.
     - Then the first real run: the smallest client by searches, with the owner's go,
       watched with Cancel ready.
- **Not built, or open:**
  - lead runs doing run 2 (stage 7b), with run 2's lead-run size on the settings sheet;
  - the Clay counts (S7);
  - a lead run's Maps step;
  - removing the Find sheets (a later user decision);
  - unmeasured on production: `atCompaniesFor`'s cost on a large client (the card reads the
    plan, run 2's count included, every 20 s while a pull is open), and the history's scan of
    the client's Maps deliveries on each read;
  - the design's measure of the first pull (its read-only SQL), which is not in the repo.
- **Tests** (local database only, under the shared lock; made-up clients; the stand-ins only:
  AI Ark's demo, Clay's stand-in, and a scraper app stand-in on 127.0.0.1 with a made-up key;
  nothing reaches a network):
  - `scripts/test-client-runs.mjs` part U: every refusal of the click; the plan; the run and
    its four steps with lead runs and A4 off; end to end on the stand-ins; unused results
    passed on; the first-pass wait; no run 2 after the reserve or a switch; cancel in each
    stage; a demo pull while the live workspace is paused; the worker's capability.
  - `test-client-runs.mjs` part V: the routes, their roles, the receive block's confirm, the
    history, and the card's parts rendered from the routes' own answers.
  - `scripts/test-maps-pull.mjs` M1 to M13: not connected; each check; the preview; the start
    and its request; every status, and the 30 s limit; cancel in each state; every refusal
    code; every kind of no answer, with the same request_id sent again by the poll only (a
    click inside the window sends nothing); a lost answer; the 15 minute window, then the
    settle from the scraper app's list (followed, closed as not_made, or unreadable: a click
    starts nothing); a start left three days with the client now held (settled, then refused
    by the checks, nothing sent); a later send's refusal keeping the row starting; a refused
    row whose run turns up followed and cancelled; a run followed; the intake's run id and the
    places per run; the roles; the key and the address never printed, answered, stored or
    audited; the button in every state.
  - `test-client-runs.mjs` U10: run 2's start refused with its companies not counted in time
    (the asks table held by another session, the read's own limit): it waits with a line for
    our team, no read before its next try, starts once counted (the line fixed), and past its
    deadline ends the step without run 2 and closes the pull. V4: Run now while a pull is open
    names the pull.
  - `scripts/test-clay.mjs` part S: the settings route's `pulls` (read, saved with only the
    pull trigger and the pull block written and the lead runs' fields kept, each change
    audited, refused in words, left out kept).
  - `scripts/test-tab-split.mjs` part K (no database): the Clay tab's wiring, the section's
    routes, polls and confirms, page.ts run for real (each Clay stage's Find sheet view
    included), and the AI Ark tab's pulls and Count matches kept; part L: the settings
    sheet's Pulls and run 2's numbers, and Run now's words while a pull is open.
  - `scripts/test-clay.mjs` P11h (the queue again), P9f (its plan uses indexes), P10d and E9
    (the stop codes), and H (the heartbeat's count).
  - `scripts/test-pipeline-v2.mjs` C8b: `people_at_company`'s combinations, and C#41 and C#56
    waiting and then running through the engine.

### Inbound URLs (migration 129)

Each client has its own address for the GMaps Scraper app's chunks: `POST
/api/enrich/intake/<token>`. The token decides the client. A chunk's Google Maps
places land in the client's Companies (pipeline) table as **held** rows: nothing runs
or is spent on them until the client is on the Company pulls switch. Decided with the
owner on 2026-11-18. Nothing changed in the scraper app (gmaps-UI) or the external
scraper: a URL is pasted on the client's card there like a Clay URL.

- **The URLs** (`enrich_inbound_urls`, server-only: RLS on, no policy): one live URL per
  client and target (`companies` only; People and General get one when
  something sends to them). The token is 32 random bytes made on the server
  (`makeToken()`, base64url, 43 characters), kept in plain text as `api_tokens` are, so
  the Clay tab can show the URL again. The full URL is `NEXT_PUBLIC_SITE_URL` +
  `/api/enrich/intake/` + the token, never the request's origin; without the site
  address no URL is made or shown. A rotation revokes the old URL at once (it answers
  404) and carries its accepted names over. Each row also keeps the last delivery
  (`last_used_at`, written at most once a minute), the last Test (time and the name it
  sent, if any), the last refusal (time and why, in plain words) and `refused_name`,
  the client name of the last chunk refused for its name. Shared helpers:
  `src/lib/enrich/inbound.ts` (token, URL, mask, the name check, the answer texts).
- **Receiving** (`src/app/api/enrich/intake/[token]/route.ts`; the session
  middleware lets every path under `/api/enrich/intake` through): the token's shape
  first (a malformed token is refused before any query), then the size (5 MB, by
  Content-Length and by the bytes read), then one of 3 intake slots in the web
  process (a 2 s wait), then one transaction with a 15 s statement timeout: the URL by
  token, the JSON, the Test, the chunk's shape, the name check, the client's Companies
  (pipeline) table (made or brought up to date under a per-client lock when it is
  missing or older than the Maps inputs), the places, then `last_used_at`. Every place of every task and result becomes one row
  (`placeInputs`, `scripts/lib/enrich/maps-place.mjs`): name, place id, website,
  domain, phone, the Maps category as `industry`, one office (the place itself, as
  the head office), `source` "Google Maps", the client tag, and the inputs
  `actual_city`, `actual_state` (the place's own) and `call_city`, `call_state`,
  `call_category` (what the scrape searched). The row key is `maps:` and the place id,
  so a place is stored once per client and never meets an `aiark:` row. **The cid
  fallback (2026-11-24):** a place Google sent with no place id (or one that is not
  text, or over 1,000 characters) is keyed `maps:cid:` and its cid (Google's other id
  for the place, 1 to 30 digits, kept as the hidden input `cid`), so it is stored once
  all the same; the office check treats it as a Google Maps row. A place with neither
  is skipped and counted. In practice that is a Google Maps ad (DataForSEO
  `maps_paid_item`: a name and a rating, no place id, cid or address), and an ad is
  never keyed by a cid (`placeInputs` gives it none). Each delivery's meta counts the
  ads it skipped (`skipped_ads`, 0 when none; a delivery from before has no such
  key), and Recent deliveries show it in the Skipped column ("12 (ads)", "12 (10
  ads)"), the reason as its title. In one client's real run (40 chunks, 2026-11-19), 119
  of 119 ordinary places had a place id and the 3 skipped items were ads; the scraper app re-sends items without a
  place id on every scrape (it can't dedupe them), so a repeat scrape is mostly ads.
  A blank search city, state or category is fine.
  Each chunk is one `enrich_sources` row of kind `maps`, with `inbound_url_id`; its
  repeat key is the scraper app's `<task>-<chunk>` taskId (or taskId and chunkIndex,
  or taskId), so a chunk delivered twice adds nothing. The 200 comes only after the
  commit. Receiving writes no audit line. **The run id (2026-12-17, the C5 contract):**
  a chunk of a search the scraper app ran for a run carries `extra.run_id`; a valid one
  (letters, digits, `_` and `-`, at most 64: `chunkRunId` in `src/lib/enrich/gmaps.ts`) is
  kept in the delivery's meta as `run_id`, anything else left out, never a refusal. Each
  Maps pull counts its places by it (see "The one pull on the Clay tab, and the Maps
  pull"). On a `maps` delivery `meta.run_id` is the scraper app's run; on an `ai_ark` or
  `registry` delivery it is the AI Ark pull's id, which `pullKeywordsOf` reads (those two
  kinds only).
- **The answers**, chosen for what the scraper app does with each (gmaps-UI
  `src/lib/clay-pool.ts`): it counts a try for every failed answer except 429, parks
  a chunk after 10 tries, disables a URL for good on 404 or 410, and keeps an answer's
  first 200 characters on the card.

  | Status | When | What the scraper app does |
  |---|---|---|
  | 200 | stored now, or a delivery seen before (`duplicate_delivery`); or a Test | deletes its copy; Test passes |
  | 404 | a malformed, unknown or revoked token | disables the URL for good |
  | 413 | a body over 5 MB | one try used |
  | 422 | not JSON, or no `postbackData.tasks` list | one try used |
  | 429 | no slot within 2 s, or a passing database problem (`isPassingDbError`) | no try used, sent again later |
  | 429 | the chunk's client name does not fit the URL, or there is none | no try used: the chunk waits |
  | 429 | the client's Companies table can't be made (originals missing, a companies_v1 table) | no try used: the chunk waits |
  | 500 | anything else (logged without the token, a URL or the body) | one try used |

  Never 410. No answer holds the scraper app's "full" phrases, the chunk's client name
  or the token. A 429 keeps the client's queue at the head in the scraper app, so a URL
  on the wrong card holds that client's chunks until the card is fixed or a manager
  accepts the name.
- **The name check** (`checkName`): every chunk carries the scraper app's own name for
  the client (`extra.client`), which is not always the tag. It fits when it is the tag,
  a name a manager accepted for the URL (at most 20), or when one of its parts is the
  tag (split on `&`, `/` and the word AND, as the targeting sync splits a sheet tag).
  No name, or no `extra` block, does not fit.
- **The Test**: the scraper app's Test sends `{ test: true }` and shows only the status.
  The intake answers 200 with the client tag, the table and whether the client is
  switched on, notes the time (and a client name, if one is ever sent), and makes
  nothing. So after Test, check that the Clay tab's Inbound URLs show it on this
  client's row: on another client's row, the URL is on the wrong card; on no row, the
  URL is wrong, even though the card said the Test passed (the scraper app follows
  redirects).
- **The location filter** (migration 139, optional): a chunk may say what its scrape
  was limited to, in `extra.location_filter = { version: 1, name?, countries?:
  [ISO2], include?: [{country, state?, city?}], exclude?: [...], zips?: [string],
  radius?: { miles, center: {city?, state?, country?} | {lat, lng} }, text? }` (the
  contract is in `src/lib/enrich/gmaps.ts`'s header). `parseLocationFilter()`
  (maps-place.mjs) keeps the known keys only, cleans text as the meta's (no NUL,
  single spaces, well formed), keeps a list's first 500 entries (noted), and keeps
  nothing (a note says why) for an unknown version, a known key of the wrong shape,
  or a filter over 4,000 characters once cleaned. It never refuses a chunk and never
  throws. A chunk that sends one has `meta.location_filter` (as kept, or null) and
  `meta.location_filter_note` on its source, and each of its places the hidden
  input `location_filter` (compact JSON); a chunk that sends none has neither. It
  filters nothing yet: whether it replaces or narrows the client's places is a later
  decision. A Companies table counts as ready for Maps places only with every Maps
  input (`COMPANY_MAPS_INPUT_KEYS`: seven since 139, eight with `cid` since the cid fallback), so an older one is compiled
  again before such places land (one that can't be compiled now but has the place
  id input takes them as before, without the newer inputs). A Test that sends a
  top-level `location_filter` is answered `location_filter: { accepted, version,
  note }`. Recent deliveries above a Companies (pipeline) table show a Filter column
  (the version and counts, or the note), from the table route's
  `deliveries[].filter`.
- **Held rows** (`enrich_rows.run_status = 'held'`): the worker claims queued rows
  only, so a held row is never worked and costs nothing. Only the worker releases
  held rows (to queued), and only in `companies_v2` tables whose client
  `fn_enrich_company_switch_on(tag)` says is on: the `company_pipeline` switch read
  exactly as `flagOn("company_pipeline", tag)` reads it (each listed tag trimmed and
  upper-cased, as `settingsFrom()` keeps them). The guard
  `trg_enrich_rows_release_guard` refuses any other change from held while the client
  is off (SQLSTATE 23514), whatever code sends it, so every statement that requeues
  rows in bulk must leave held rows out itself: the Run route does, and says how many
  it left alone (`skippedHeld`). Changing other columns of a held row, and deleting
  it, are allowed. A place already in the table is a duplicate and stays as it is.
  Switching a client off later: new places arrive held again, and rows already
  released finish, as AI Ark rows do.
  Since 130 the guard reads the switch of the row's own table: a held row of a People
  (pipeline) table (an upload's no-email row) is released only under `people_pipeline`,
  and a held row of any other table that is not a Companies (pipeline) table never (see
  "Upload no-email rows (migration 130)"). `releaseHeldRows()` still releases Companies
  (pipeline) rows only.
- **The Clay tab** (manager and up): "Inbound URLs" in the header opens a sheet
  (`src/components/clay/inbound-urls.tsx`) listing every client, Active first, with
  its URL masked (the address, the path and the token's first 6 characters), Eye and
  Copy, Rotate and Revoke behind a confirm, when it was made, last delivered to and
  last tested, its last refusal with "Accept this name" when a chunk's name did not
  fit, the accepted names, "Switched off: places wait, held" or "Switched on" with
  the held count, a warning when the client has no targeting rules (its places stop
  at the area check), and Create, which also makes the client's three pipeline tables
  (free, as a first pull does). Above a Companies (pipeline) table a strip shows the
  URL, the held places and why, and the 10 newest Maps deliveries. "Held" is a row
  status pill, and a held row's steps show "Held". Routes: `GET
  /api/enrich/inbound[?tag=]` and `POST /api/enrich/inbound { action, tag, name? }`
  with `create`, `rotate`, `revoke`, `reveal`, `accept_name`, `drop_name`. Each change
  writes one audit line naming the tag, never a token or a URL.
- **The daily caps of the email finders and Enrichley** (decision 9):
  `enrich_settings.spend_caps.vendor_calls_per_day` `{ findymail, prospeo,
  anymail_finder, enrichley }`, whole paid calls a day, 0 to 100,000, counted in
  `enrich_spend_daily` under `<vendor>_calls`. **0, the default, means not set: no
  call is made and those steps wait**, as when today's Reoon share is used up, until
  an admin sets a number. Edited on the Companies tab's settings sheet (admin), under
  the spend caps; optional in `PUT /api/companies/settings` (left out, the stored caps
  are kept; sent, all four are checked, 400 with the reason), one audit line per
  change ("Findymail calls a day 0 to 200"). Since C8 the same object holds `anyapi`
  (the Facebook steps' AnyAPI calls, 0 by default; see "Facebook emails (C8, migration
  167, 2026-12-18)"), which a sheet opened before it may leave out: the stored one is
  then kept.
- **The release** (`scripts/lib/enrich/held.mjs`, `releaseHeldRows()`): the worker's
  60-second block runs it right after the stale sweep. Held rows become queued in
  pages of 5,000, oldest first, at most 20 pages a minute, and only in `companies_v2`
  tables whose client `fn_enrich_company_switch_on()` says is on. The database reads
  the switch live, so the worker's 30-second settings play no part. A client switched
  off just before its page makes the guard refuse that page (23514): the worker
  catches it and releases nothing more for that table this round. Paused tables are
  released too, and the claim still skips them. Before 129 is applied the worker logs
  once that held rows are not released. The worker reports `held_release` in its
  heartbeat's `info.capabilities`; the Clay tab warns while the worker running lacks
  it.
- ⚠ **`UPDATE ... WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)` can update
  more than n rows.** The planner may run the pick again for each row, and rows the
  statement already updated are skipped as locked, so the page keeps growing (a page
  of 2 released 3 rows locally). `held.mjs` picks its page in a `MATERIALIZED` CTE
  instead.
- **The caps on each keyed step** (`email-vendors.mjs`, `spend.mjs`
  `takeVendorCall()`): right before each request to Findymail, Prospeo, Anymail Finder
  or Enrichley, one call is counted in `enrich_spend_daily` (`findymail_calls`,
  `prospeo_calls`, `anymail_finder_calls`, `enrichley_calls`) in one statement, so two
  workers can't both take the last one. The originals' "Anymail Finder validate"
  steps (P#49, P#54) are Enrichley calls and count against Enrichley's cap. A step that
  sends nothing (no input, no key, an answer already remembered, the lost-send
  refusal) counts nothing. With no cap set the cell waits, noted "No daily cap is set
  for Findymail yet (Companies settings)" (the same for the other three); with
  today's calls used up, "Today's Findymail calls are used up" (Prospeo, Anymail
  Finder alike) or "Today's Enrichley checks are used up". The waiting sweep (every 5
  minutes, `requeueWaitingTemplateRows`) knows these notes: it queues such a row again once
  the vendor's calls have room (the next UTC day, or a higher cap), never while the cap
  is 0. The heartbeat's `spend_today` carries the four counts beside Reoon and OpenAI.
  `test-pipeline-v2`'s `HIGH_CAPS` sets the four caps high, since its section E calls
  the vendors' stand-ins.
- **Maps rows in the steps:** the office check (`clientOffice`, T#17, which reads
  `place_id`) judges a Maps row by the place itself, its one office, and its notes
  speak of "the place" and "Google Maps gave ..."; `hq_only` is ignored on a Maps row.
  The Companies tab shows its source as "Google Maps" (`project-company.mjs`).
- **Removed:** the shared-key route `POST /api/enrich/intake` (Bearer
  `ENRICH_INTAKE_KEY`, never set, never called) and `scripts/test-enrich-intake.mjs`.
  `intakeKeyStatus()` stays: it is the `AIARK_AUTO_ADD_KEY` check of `POST
  /api/aiark/add/auto` and `POST /api/companies/promote/auto`. A hand-seeded Companies
  table takes CSV imports only.
- **Per client, by hand** (the scraper cards job does this for every client that has a
  card: see "Scraper cards (migration 143)"): create the URL on the Clay tab; add it on the client's card
  in the scraper app and click Test; check the Test shows on this client's row; then
  delete the client's Clay URLs from the card at once (while both are there, the
  scraper app splits the client's chunks between them, it never copies). Places then
  arrive held. To work them, switch the client on (Company pulls on, the client on its
  list).
- ⚠ **A chunk that still reaches 10 failed tries** (an outage of several minutes, or a
  bug) stays parked in the scraper app's buffer, and nothing on its screens puts it
  back: that takes one SQL statement in the scraper app's database, with the owner's
  OK. Never set the external scraper's fallback `WEBHOOK_URL` to an inbound URL: its
  chunks come with `extra: null` and are refused. A scraper app name that holds two
  tags fits either client's URL.
- ⚠ **"Maps companies get the company side only"** holds only while the client is off
  people runs with AI searches: C#48 needs no AI Ark people data, so with those
  switches on a Maps row also runs C#48 to C#51, as an AI Ark row does.
- ⚠ **Migration 129 must be in the database before this code runs:** the Clay tab and
  the table route read `enrich_inbound_urls` and `enrich_sources.inbound_url_id`, and
  the intake writes held rows.
- **Tests:** stop the worker, then `node --env-file=.env.local scripts/test-inbound.mjs`
  (local database only, 129 applied; made-up `IBTEST_A` to `IBTEST_C` clients with the
  made-up Clay originals as their own variants, `.ibtest.example` places, removed at
  the end; the settings it changes are put back; about 25 s, one check waits out the
  15 s statement timeout; since 139 it also checks the location filter, T7). No
  network: `fetch` refuses every address. The routes run
  for real through the TypeScript loader (`routeLoader`), whose `call()` passes a
  route's `params` and gives the request `text()`. The worker's side: `node
  --env-file=.env.local scripts/test-held-caps.mjs` (local database only, 129 applied;
  made-up `IBTEST_HA` and `IBTEST_HB` clients; the worker is not started for it: its
  claim runs in a transaction that is rolled back, the release and the sweeps as
  exported). It covers held rows, the guard, the switch check against `flagOn()`, the
  release, Maps rows in the template and the vendor caps. It writes the
  `company_pipeline` switch and today's spend for the run and puts both back, and it
  refuses to run while any row is held or any client is on the switch's list.
  `test-companies.mjs` lost its E1 (the shared-key intake), so it counts 167; the seven
  suites of phases 2 to 4 must still pass.

### Scraper cards (migration 143)

The enrichment worker puts each client's inbound URL on its card in the GMaps Scraper
app and switches the card's other URLs off, so no one pastes URLs by hand and a new
client is covered on its own. Asked for on 2026-12-04: every client gets its URL, the
existing URLs on the scraper cards come off, the database URL goes on. Ships OFF
(`enrich_settings.scraper_cards` `{ enabled: false, mode: "dry_run", every_minutes: 15,
tags: [], hold_tags: [] }`).

- **How it reaches the scraper app:** the scraper app keeps a card's URLs in its own
  database (`clay_webhooks`: `client_id`, `url`, `label`, `status` active | full |
  disabled, `last_error`, `priority`, unique per card and URL) and sends a client's
  places to its active URLs in turn, lowest priority number first (gmaps-UI
  `src/lib/clay-pool.ts`). Its add route needs a signed-in user and its screens can't
  switch a disabled URL back on (only a full one), so the job uses that database's
  REST API (PostgREST) with its service key. Only the worker holds it:
  `GMAPS_SUPABASE_URL` (https) and `GMAPS_SUPABASE_SERVICE_KEY`, plus
  `NEXT_PUBLIC_SITE_URL` (public https: no http, localhost, private address or .local
  name) to build the full URL. Nothing in the scraper app's code changes.
- **Which clients** (`scripts/lib/enrich/scraper-cards.mjs` `runScraperCards()`), in
  `client_tags` order, only those on `tags` when that list is set (a pilot), plus held
  ones: a held client is put back first, whatever its status (below). Every other client
  is looked at whatever its status, churned or none (2026-12-04: every scraper card is
  to carry the database URL, and since bf81c9e the client list and the scraper app's are
  both the onboarding tab, so they hold the same clients). A client whose newest URL
  was revoked on the Clay tab (revoked, no `replaced_by`) is left alone until someone
  creates a new one. A client
  with no card gets nothing, not even a URL (the card is the scraper client whose slug
  is the tag in lower case; a tag the two apps split differently shows "No card" and is
  done by hand).
- **A run:** reads the scraper app's clients and every card URL first (a run that can't
  read them changes nothing anywhere). Before each client it reads the setting again
  from the database (the worker reads it with no cache for this job), so Off, a change
  of mode or a change of either client list stops the run before the next client; a
  save of the setting (its `updated_at` trigger) also makes the next run due at once.
  For each client: makes its URL when it has none, with its three pipeline tables,
  under the Create button's per-client lock (one audit line, "Inbound URL created for
  X by the scraper cards job"); reads the card again and plans from that read; sends
  the intake's Test to the URL (`probeUrl()`, source `JOB_TEST_SOURCE`, so the intake
  answers it as any Test but notes nothing and the Clay tab's "Last Test" stays the
  scraper app's: a 200 from this database's intake naming the client, no redirect
  followed), and changes nothing on the card when it fails; records the plan as
  `applying`; adds the URL to the card (label "Lead database", priority 100) or
  switches it back on, and only once that went through switches every other URL on
  the card off: status `disabled` with `OFF_NOTE` ("Switched off by the lead database
  (scraper cards job)") in its `last_error`, never deleted, each one written to the
  client's undo list (`switched_off`) as soon as it is off. A URL this database made
  for the client before (rotated or revoked), or for another client, is switched off
  too. A card a run left `applying` (cut off half way) or `error` (a change failed part
  way) has its plan's switched-off URLs that are off now added to the undo list at the
  next look, in either mode (that touches no card), before anything rewrites the record. One audit line per changed card ("Scraper
  card for X: database URL added, 2 other URLs switched off"). Clients the scraper app
  has and `client_tags` does not are counted in the run's note and left alone.
- **A busy intake (2026-12-11):** a Test answered 429 (the intake works 3 deliveries at
  once across all clients, so it is busy while the scraper app sends) is sent again
  after 2, 4 and 8 s (`TEST_BUSY_WAITS_MS`, at most 4 sends) before it counts as
  failed; any other answer, or none, counts at once. On 12-10, 19 of 152 cards failed
  their Test with 429 and waited 15 minutes for the next run.
- **Held clients** (`hold_tags`), the undo (`planRestore()`): each URL in the client's
  undo list that is not this database's (Clay's and the like), still on the card, still
  off and not marked dead by the scraper app ("Clay 404" or "Clay 410", or from 2026-12-11
  "HTTP 404" or "HTTP 410": the scraper app drops the word Clay; both are read) is switched
  back on to its status before (active or full), once per row (a row in the list twice,
  because the scraper app marked it full in between, comes back as its latest entry
  says). Its note is not required: the scraper app clears `last_error` when a forward
  that was already on its way goes through. Then this database's URL is switched off
  with `HELD_NOTE`, but only when the card will have another active URL that is not this
  database's (another client's URL of ours is refused by name, an old one answers 404);
  otherwise it stays on, so the card is never left with nothing to send to (a card moved
  by hand has nothing to put back). The put-back happens on
  Apply only (a dry run lists it). Taking a client off the list hands it back to the
  job, which puts its card back on the database URL at the next apply.
- **Dry run** plans all of it and changes nothing: no URL made, no Test sent, no card
  touched. The plan is kept per client.
- **When:** the worker looks once a minute (`CARDS_LOOK_MS`); a run starts when none of
  the same mode started in the last `every_minutes` (5 to 1440) and none of any mode
  is still going (a run left going over 10 minutes no longer counts), checked under
  a transaction lock. A switch of mode therefore runs at the next look. A stopping
  worker ends the run after the client it is on.
- **Records** (server-only: RLS on, no policy, the run counter's sequence revoked too):
  `enrich_scraper_cards` (one row per client: `state` ok | would_change | applying |
  changed | held | no_card | no_url | skipped | error, a `note` saying why, the last
  `plan` or what was done, `switched_off` with each row's id, kind, label and status
  before (what a hold puts back), `checked_at`, `changed_at`, `last_error`) and
  `enrich_scraper_card_runs` (one row per run with its counts and a note). Plans,
  records, errors and logs never hold an address (a Clay webhook URL is a secret) or
  the key: labels and errors go through `safeText()`, the REST client takes the key
  out. Card URLs are read in pages until an empty page.
- **The Clay tab:** the Inbound URLs sheet shows "Scraper cards" with Off, Dry run and
  Apply (admin only), "Only these clients" and "Held clients", the address the worker
  builds URLs on, the newest run in words, and a warning while the worker lacks the
  capability (`scraper_cards` in its heartbeat), a setting (the heartbeat's
  `scraper_cards.missing` names them, never a value), or builds URLs on another address
  than this site's (the heartbeat's `scraper_cards.origin`). The lists are saved on
  their own ("Save the lists" sends only them, so a sheet loaded under Apply can't turn
  Apply back on), and the switch waits while they have unsaved edits (a typed list is
  never dropped by a change of mode). Apply asks first and names exactly the clients it
  changes ("these clients only: ..." or "EVERY client ..."); saving a different pilot
  list while Apply is on asks too. Each client's row shows its card (right, the dry
  run's plan, being changed, what was changed and when, held, left alone and why, no
  card yet, or the error), when it was checked, the URLs a hold would put back, and
  whether it is off the pilot list. Routes: `GET /api/enrich/inbound` carries `cards`
  (null before 143) and each client's `card`; `POST /api/enrich/inbound { action:
  "card_settings", cards: { enabled?, mode?, every_minutes?, tags?, hold_tags? } }`
  (admin; `version` is required: the setting's `updated_at` as the sheet loaded it,
  `CardsSummary.version`, and a save is refused with 409 `changed` when the setting
  moved since, so a stale sheet can't widen Apply or undo someone's Off; anything left
  out is kept; the lists sent must name clients in `client_tags`; `cleanScraperCards()`;
  turning Apply on is refused with 409 while the worker isn't deployed with the job,
  lacks a setting, or builds on another address, while a save with Apply already on
  goes through; one audit line naming each change).
- ⚠ **Apply moves every client's places off Clay.** Once a card holds only its database
  URL, its Google Maps places come only to the lead database, held until the client is
  on the Company pulls switch. Check the dry run first, and start with one or two
  clients on "Only these clients".
- **The Maps pull reads this job's records** (2026-12-17, see "The one pull on the Clay tab,
  and the Maps pull"): a client on `hold_tags`, one whose card this job has not checked, or
  one whose `state` is anything but `ok` or `changed` can't start a Maps pull (its places
  would go to another URL, or wait), and the scraper app's dry run must show exactly one
  active URL on the card.
- **Tests:** stop the worker, then `node --env-file=.env.local
  scripts/test-scraper-cards.mjs` (local database only, 143 applied; made-up `SCTEST_*`
  clients, one with the made-up Clay originals as its own variant; a stand-in scraper
  app in memory and a stand-in Test; everything removed at the end and the setting put
  back). It covers the plans and the put-back (notes cleared by the scraper app, dead
  URLs, a card left with nothing on), the setting and partial saves, churned and
  no-status clients done like any other, the REST client (paging, headers, errors without the key or an
  address), the Test, dry run and apply runs, a failed Test (nothing changed), the Test
  against a busy intake (429 then 200: the card changes; 429 every time: the same
  error as before; a 500 is not sent again), the plan
  kept before the first change, a switch-off failing part way (the undo list already
  holds the first), a card left `applying` recovered, a rotated URL, held clients put
  back (a churned one too) and handed back, a pilot list, switching off or changing
  the lists mid-run, a save making a run due, an unreadable scraper app, the timing,
  access to the tables, the route (admin only, Apply refusals, lists alone, audit
  lines) and the intake answering the job's Test without noting it. No network: `fetch`
  refuses every address.

### New clients join the pipeline lists (2026-12-16, no migration)

Every new Active client joins the five pipeline client lists by itself: `enrich_settings`
`company_pipeline`, `people_pipeline`, `personalisation`, `promotion` and `clay_search`, each
at `value.tags` (a Non-Cleaning or OS client every one but personalisation, below). These are
the settings sheet's "Company pulls: clients", "People runs: clients", "Personalisation:
clients", "Promotion into leads: clients" and "Clay searches: clients". The enrichment worker
does it (`scripts/lib/enrich/new-client-lists.mjs` `sweepNewClients()`), every 15 minutes.

- **Why:** a client the roster sync added (the `client-sync` cron,
  `scripts/sync-clients-from-sheet.mjs`, and "Sync with sheet") joined no list, so its pulls
  were refused ("X is not on the company pipeline's client list, so nothing was started. An
  admin adds it in the settings.") until an admin edited five fields. On 2026-12-16 four
  Active clients were missing from all five lists and were added by hand.
- **The owner's decision, 2026-12-16:** "give the go for auto-adding new clients"; "all the
  leads should go to campaign if there is space; this is universal". Promotion is included,
  so a joined client's approved contacts are promoted and, with `promotion.auto_push` on,
  pushed into its campaigns.
- ⚠ **D46's one exception:** every other paid or send switch ships off and covers no client;
  this one is **ON while its row is missing**. It never switches a list on (each list keeps
  its own `enabled`) and never changes anything of a list's row but `tags`.
- **Who joins:**
  - a `client_tags` row whose status is Active or Healthy (`lower(btrim(status))`, the same
    test as the Clients page, `fn_client_receive_block_of` and `isActiveStatus`);
  - whose tag the settings sheet takes (`^[A-Z0-9][A-Z0-9_&-]{0,63}$` after trim and upper
    case). Any other tag would make every later sheet save fail with "is not a client tag",
    so it is never added, and the log says so once;
  - that the sweep has not handled before.

  A client whose `client_type` is Non-Cleaning or OS (`scripts/lib/enrich/client-types.mjs`,
  2026-12-21, Spencer's "cleaning-only Question AI") joins every list but personalisation: the
  shared cleaning question text is never written for it, and promotion needs no question from
  it while it is off that list. Its tag is kept in `personalisation_skipped` (below). An admin
  can still add it to personalisation by hand, with its own text; promotion then waits for its
  question again (`questionRequired`: on the list, with personalisation on, a Non-Cleaning or
  OS client needs one). Any other type, a misspelt one or none joins all five (fail closed).
  Only `client_type` counts: a client typed Cleaning whose tag ends "-OS" joins all five
  (`isOsClient` in `scripts/lib/questions/names.mjs` also counts such a tag as an OS client,
  for the export popup's question variable; this rule does not).

  A retype (2026-12-21): the sweep reads a client's type when it handles it, and the roster
  sync may change the type later. Every sweep looks again at the handled clients in
  `personalisation_skipped`:
  - one found on personalisation (an admin added it) just leaves `personalisation_skipped`,
    Active or not, no list written;
  - one not on personalisation, Active, whose type is no longer Non-Cleaning or OS joins
    personalisation only, as a joiner like any other (the same append, the list's 2,000, the
    holds, counted toward `max_per_sweep`, named in the audit row and the log line, "X
    (personalisation)"), and leaves `personalisation_skipped`;
  - one not on personalisation that is not Active stays, whatever its type, and so does one
    still Non-Cleaning or OS.

  Only while personalisation is one of the sweep's `lists` and usable. So an admin's removal
  from personalisation sticks: a handled client is in `personalisation_skipped` only while it
  is off personalisation, from the sweep that left it off until a sweep finds it there (an
  admin added it, the client Active or not) or adds it (a retype). The limit: a sweep sees
  the lists as they are when it runs, so an admin's add and removal both made between two
  sweeps (15 minutes; longer while the sweep is off, held or can't use a list, or leaves
  personalisation out of its `lists`) are not seen; the client stays in
  `personalisation_skipped` and joins personalisation once it is retyped and Active. A client
  of a cleaning type when it joined and retyped Non-Cleaning or OS later stays where it is: on
  personalisation, promotion keeps waiting for its question (an admin takes it off).

  A client that is not Active is not marked, so one that becomes Active later (or is
  un-churned on the Clients page, which writes Healthy) joins then, unless its held rows
  make it wait (Holds). A handled client is never added again (except a retype, above: one
  in `personalisation_skipped` whose type is no longer Non-Cleaning or OS joins
  personalisation), so an admin's removal sticks, across churn and back too. A client is
  appended at the end of each list it is missing from, and only there: an entry in another
  case or with spaces counts as present. A client deleted from the roster stays where it is;
  a tag renamed in the roster is a new client.
- **The memory**, `enrich_settings.new_client_lists`. It is not on the settings sheet (not in
  `SETTING_KEYS`), so a sheet save never reads or writes it:

  | Key | Meaning |
  |---|---|
  | `enabled` | false: the sweep does nothing at all. Absent, or the whole row missing: on |
  | `lists` | which lists a new client joins (some of the five, each once; absent: all five) |
  | `max_per_sweep` | 1 to 500 (absent: 20); more clients needing to join at once and none joins |
  | `max_held_rows` | 0 to 10,000,000 (absent: 2,000); a client whose join would set more held rows to work waits for an admin (see Holds) |
  | `seen` | every client handled (joined, found on every list it would join already, or Active at the first run); never added again, except to personalisation after a retype (one in `personalisation_skipped`, see "A retype" above). Absent: the next sweep is a first run |
  | `baseline_at`, `baseline_unlisted` | when the first run counted who was there, and the Active clients then not on every list (left as they were) |
  | `last_joined_at` | the last sweep that added anyone (the audit rows say who and where) |
  | `personalisation_skipped` | the handled Non-Cleaning or OS clients the sweep left off personalisation (2026-12-21), sorted, once each; a retyped one joins personalisation and leaves it, one an admin added leaves it, Active or not (see "A retype" above). Written only when it changes, never by the first run. Absent: none |

  With a value it can't read (enabled not true or false, lists empty or unknown,
  max_per_sweep or max_held_rows out of range, seen or personalisation_skipped not a list)
  the sweep does nothing, logged once. A key it doesn't know is kept. The first run writes
  `max_per_sweep` and `max_held_rows` into a new row, so both show.
- **The first run** records every Active client as handled and adds nobody ("from now on").
  One audit row and one log line; `baseline_unlisted` names any Active client then not on
  every list. With no Active client it waits, so an empty roster is never the start.
  Dropping `seen`, or deleting the row, starts again from now.
- **A sweep** (run by the enrich-worker every 15 minutes, the first at once; never in a
  draining run, `ENRICH_ONCE`, which only the test suites use):
  - one transaction, `lock_timeout` 5 s, `statement_timeout` 15 s;
  - the setting row and the five list rows locked in key order (`ORDER BY key FOR UPDATE`),
    as the sheet's save locks them, so the two never deadlock, and read under the lock, so a
    save that went through while it waited is what it sees;
  - each new client appended only where missing, at the end, in SQL from the locked row; the
    statement checks that nothing but `tags` changed and that no list passes 2,000 clients,
    else nothing is written;
  - marked handled (and `personalisation_skipped` brought up to date); one audit row
    (`action` `enrich_settings`, `performed_by` null), "Pipeline settings: new clients joined
    the pipeline lists automatically: A, B (company pulls, people runs, personalisation,
    promotion, Clay searches)"; one log line ("new client lists: ...").

  The list rows' `updated_at` moves, so a settings sheet loaded before a join answers 409 on
  save: reload it and save again (a stale sheet can't drop the client). A lock wait over 5 s
  gives up quietly and tries again a minute later. A client already on every list it would
  join is only marked, and a sweep that only brings `personalisation_skipped` up to date
  writes no list (outcome seen, no audit row). After a join the worker's 30 s settings cache
  is cleared, so its own steps see the new lists at once; its held Maps and People rows are
  released at the next housekeeping minute (the database checks those switches itself), at
  most `max_held_rows` of them without an admin (below).
- **Holds** (nothing is written for those held, logged once, on the heartbeat):
  - more than `max_per_sweep` (20) clients needing to join at once (a broken roster sync
    flipping statuses, a tag re-split): none joins. It ends when the roster is fixed, when
    `max_per_sweep` is raised (they then join together, one audit row), or when some are
    marked handled. Joining 20 at a time instead would let a broken sync drain every
    non-Active client (147 in production on 2026-12-16, none of them in `seen`) into the paid
    and send lists, 20 every 15 minutes;
  - a list in `lists` that is missing, not `{tags: [...]}`, or would pass 2,000: nobody joins
    (and `personalisation_skipped` is not changed) until it is fixed (never made or repaired
    here), so a handled client is always on every list it would join;
  - an unreadable setting: nothing is done;
  - ⚠ **a held backlog** (added after the production review of 2026-12-16): a client whose
    join would set more than `max_held_rows` (2,000) held rows to work waits on its own. It
    is not added and not marked; the others in the sweep join, and it doesn't count toward
    `max_per_sweep`. Counted for the lists it would join, in every table, paused ones too:
    the release queues a paused table's held rows as well, and they run as soon as it is
    unpaused, with no admin asked (the first version left paused tables out; fixed after the
    post-deploy review of 2026-12-16). What counts: the held Maps places of its
    Companies (pipeline) table for company pulls, an upload's held no-email rows of its
    People (pipeline) table for people runs. Why: joining company pulls releases the whole
    held backlog at the next housekeeping minute (up to 100,000 rows a minute), released rows
    are never held again (`held.mjs`, decision 2), and the daily caps are no brake (see
    below). On 2026-12-16 one churned client, on no list, held 33,863 Maps rows (its scraper
    card delivers whatever its status): up to about 237,000 web searches, about $2,370 in
    search fees alone at $0.01, before tokens, the finders and Reoon, then promotion and the
    push, on one status flip. A new client normally joins within 15 minutes of the roster
    sync, before its first places arrive, so it has none. The wait is logged (again when it
    changes) and on the heartbeat (`backlog`), every sweep, until an admin decides: add the
    client on the settings sheet's lists by hand (its held rows then run, and the sweep finds
    it listed and marks it handled), raise `max_held_rows` (for every client), or keep it off
    by marking it handled (the `seen` statement below). Pulls for it are refused meanwhile,
    as before this sweep ("... is not on the company pipeline's client list ...").
- **What joining does** (intended): pulls, people runs and Clay searches can be started;
  promotion promotes and, with `auto_push`, pushes; held Maps and People rows are released at
  the next housekeeping minute and worked, at most `max_held_rows` of them without an admin
  (Holds). Only while each list's own switch is on. ⚠ The daily caps don't bound it: on
  2026-12-16 production allowed $10,000 of OpenAI a day for the pipeline and 100,000 calls a
  day for each email finder, Enrichley and Reoon. Personalisation still needs the client's
  own originals unless shared text is allowed.
- **SQL** (by hand; `TAG` is the client's tag):

  ```sql
  -- Switch it off (works with or without the row):
  INSERT INTO enrich_settings (key, value) VALUES ('new_client_lists', '{"enabled": false}') ON CONFLICT (key) DO UPDATE SET value = enrich_settings.value || '{"enabled": false}';
  -- On again (a row the line above made before any sweep has no seen, so its first sweep is a first run):
  UPDATE enrich_settings SET value = value || '{"enabled": true}' WHERE key = 'new_client_lists';
  -- Its state:
  SELECT value->'enabled' AS enabled, value->'lists' AS lists, value->'max_per_sweep' AS max_per_sweep, value->'max_held_rows' AS max_held_rows, jsonb_array_length(value->'seen') AS seen, value->>'baseline_at' AS baseline_at, value->'baseline_unlisted' AS baseline_unlisted, value->>'last_joined_at' AS last_joined_at, value->'personalisation_skipped' AS personalisation_skipped, updated_at FROM enrich_settings WHERE key = 'new_client_lists';
  -- The worker's side, and whether the deployed worker has the sweep:
  SELECT info->'new_client_lists' AS sweep, info->'capabilities' ? 'new_client_lists' AS deployed FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1;
  -- Who joined, and where:
  SELECT created_at, details FROM audit_logs WHERE action = 'enrich_settings' AND performed_by IS NULL AND details LIKE 'Pipeline settings: new clients%' ORDER BY created_at DESC LIMIT 50;
  -- Let a held batch join (then set it back to 20):
  UPDATE enrich_settings SET value = value || '{"max_per_sweep": 60}' WHERE key = 'new_client_lists';
  -- A client's held rows, per table (what its join would set to work: companies_v2 for company pulls, people_v1 for people runs; paused tables count too):
  SELECT t.template, t.is_paused, count(r.id) AS held FROM enrich_tables t LEFT JOIN enrich_rows r ON r.table_id = t.id AND r.run_status = 'held' WHERE t.client_tag = 'TAG' AND t.template IN ('companies_v2', 'people_v1') GROUP BY t.id, t.template, t.is_paused ORDER BY t.template;
  -- Keep one client off before it joins (after the first run: the row has seen):
  UPDATE enrich_settings SET value = jsonb_set(value, '{seen}', (value->'seen') || '["TAG"]') WHERE key = 'new_client_lists';
  -- Have a handled client added again, to every list it is missing from (but personalisation for a Non-Cleaning or OS client; after the first run):
  UPDATE enrich_settings SET value = jsonb_set(value, '{seen}', coalesce((SELECT jsonb_agg(t ORDER BY t) FROM jsonb_array_elements_text(value->'seen') t WHERE t <> 'TAG'), '[]')) WHERE key = 'new_client_lists';
  -- Leave a list out (putting it back covers later clients only):
  UPDATE enrich_settings SET value = value || '{"lists": ["company_pipeline", "people_pipeline", "personalisation", "clay_search"]}' WHERE key = 'new_client_lists';
  -- Start again from now (the next sweep is a first run):
  UPDATE enrich_settings SET value = value - 'seen' WHERE key = 'new_client_lists';
  ```

  To undo a join, take the client off on the settings sheet: the sweep won't put it back.
  ⚠ Rows the join already released stay released and are worked (released rows are never
  held again, `held.mjs` decision 2): taking the client off only holds the places that
  arrive after.
  ⚠ Hand SQL or a migration that changes several of these rows must lock them in key order
  first (`SELECT key FROM enrich_settings WHERE key = ANY(...) ORDER BY key FOR UPDATE`), as
  the 2026-12-16 hand fix did, or switch the sweep off for the duration: in another order it
  can deadlock with a sweep, and Postgres aborts one of the two.
- **Heartbeat:** the capability `new_client_lists`, and `info.new_client_lists`: `last_look`
  (the last sweep's outcome: baseline, joined, seen, nothing, no_clients, off, bad_setting,
  held, backlog (only clients waiting on their held rows), lists_unusable, locked, raced,
  unready or error; null before the first and in a draining run), `last_run` (`at`,
  `outcome`, `added`, `held`, `backlog` (each waiting client's `tag`, `rows` and `lists`),
  `marked_seen`, `unfit`, `unusable`, `why`), `added` (since the start), `held` and
  `backlog` (now) and `last_error`.
- **Deploy:** no migration, and the client-sync cron and the web are unchanged (the web's
  only edit is a comment). Push, then upload the enrich-worker from a clean clone of that
  commit (`RAILWAY_TOKEN=<project token> railway up --service enrich-worker --environment
  production --detach`), once no Clay pull is mid-page (the `clay_runs` check above). After
  the upload:
  - the heartbeat lists `new_client_lists`; `last_look` reads baseline, then nothing;
  - the row holds the Active clients in `seen` (91 on 2026-12-16) and `baseline_unlisted` `[]`
    (anyone listed there: add them by hand, or take them out of `seen` and the next sweep
    adds them), and `max_held_rows` 2,000;
  - there is one "first run" audit row.

  To ship it off instead, run the switch-off statement before the upload.
- **Tests:** stop the worker, then, under the shared lock, `node --env-file=.env.local
  scripts/test-new-client-lists.mjs` (local database only; made-up `NCLTEST_*` clients and a
  setting key of its own, `new_client_lists_ncltest`, every sweep scoped to its clients;
  the lists, the sheet's rows and the roster put back). It covers reading the setting, the
  tag format against the sheet's (three copies), the plan, the texts and log lines, Active
  by the same test as `isActiveStatus`, the first run (and one waiting for a client), a join
  (only `tags` changed, the cache cleared), a removal that sticks, a partial join, a client
  already everywhere, the hold and raising it, a narrowed `lists`, off and bad settings,
  unusable and full lists, `seen` by hand, a lock wait, the sheet's save locking against a
  sweep both ways (no deadlock, no lost update), two sweeps and two first runs at once, a
  failure before COMMIT, the settings route (a stale sheet answers 409; a removal sticks), a
  held backlog waiting (made-up Companies and People tables: only held rows, only for the
  lists a client would join, paused tables counted too, a client whose only held rows are in
  paused tables waiting, the others joining, the limit raised, an admin adding it by hand),
  a Non-Cleaning or OS client left off personalisation and kept in `personalisation_skipped`
  (one with a held row too, so the plan made again with the held rows is checked), a client
  retyped after it joined (joining personalisation alone, counted toward `max_per_sweep`; one
  not Active kept; one an admin added only taken out, Active or churned; an admin's removal
  sticking, also for a churned client the admin added and took off again, later retyped and
  Active), the worker's wiring and every SQL statement above.
  `scripts/test-companies.mjs` checks that a draining worker never sweeps.

### Duplicate rows (C6, migration 164, 2026-12-17)

The owner's rule (2026-12-16, decisions 1 to 4, and the street rule of 2026-12-18): inside
each client's Companies (pipeline) table a row's **base** is its cleaned name plus its city
and state (the company key below), and a company is one **street** of its base: rows at two
or more different streets stay separate companies (option B, the owner's decision of
2026-12-18, which replaced 12-16's "whatever the street"), unless rows at them share a
**website of their own** (the website refinement, the owner's decision relayed 2026-12-18/19:
"same name + town + website = one company, whatever the street"). A later row of the same company
reads "Duplicate of row N" and makes no paid step. Nothing is deleted, nothing is matched
across clients, and phone is never read. It ships **off** (`company_pipeline.duplicates`
`{enabled: false, tags: []}`: on for a client only while `enabled` is true and its tag is
listed), and the 3-month general email rule (next section) keys its records by the company
key as before, sharing an answer only within one company (one answer per search for a name,
city and state: its item 4 says what that costs). The review of 2026-12-19 is folded in
below. The deploy order, the bulk write limit, what writes what and the decisions the review
left to the owner ("Open owner decisions") are in "C6 and C7: what writes what, the bulk
write limit and the deploy order" below.

- **The company key** (`scripts/lib/enrich/company-key.mjs`: plain JS with no database
  code and no node imports, so the worker, the scripts and the web share it;
  `companyKeyOf(input, lists)`, `noKeyReason`, `ledgerKeyOf`, `parseCompanyKey`). It is the
  base: the street rule (below) reads the street beside it, and the key itself is unchanged,
  byte for byte (C7's seeded records depend on it):
  - *Name:* NFC, lower case, then only letters, accents (marks) and digits: punctuation and
    spaces go, no word is dropped ("Q. Fizzlewick Company" = "QFizzlewick Company", "4-Fizzlewick" =
    "4 Fizzlewick"; "Pool Inc" is not "The Pool", "Café" is not "Cafe"). A name that cleans to
    nothing or to a placeholder (N/A, None, Null, Nil, Unknown, Undefined) is no name.
  - *City and state:* the row's chosen office (`use_city`, `use_state`); the key never reads
    the street. The city is `cityKey`'s ("St. Louis" is `stlouis`; "Saint Louis" stays another
    city), pinned to `cityKey`, never `cityKeyIn`; the state is the office's code.
  - *Site:* the bare domain of the row's input `domain` cell, known before any paid step (the
    website C#24 finds later never changes a key), and only when it is the business's own:
    never a directory, social, review or booking page, a website builder, a link page or an
    IP address (`domain.mjs`, which now holds `DIRECTORY_BLOCKLIST`, `WEBSITE_BUILDERS`,
    `LINK_PAGES` and `hostProblem`; their old homes re-export them unchanged), a
    `freemail_domains` or `fit_domain_exclusions` domain, or a **shared site**: a domain, or a
    parent of it, that more than 3 different cleaned names use over every client's Companies
    rows (`enrich_shared_sites`).
  - *The forms:* `n1|<name>|<ST>|<city>` (rule 1: a name, a city and a state);
    `s1|<site>|<ST>|<city>` (rule 2: no name, its own site, a city and a state);
    `ns1|<name>|<site>` (rule 4: a name and its own site, but no city or no state; never the
    name alone). Anything else has no key and is never matched. A part longer than its cap
    (name 200, city 100, state 20, site 253 characters) is cut and ends in `~` and a hash, so
    every key fits 164's length checks. A reviewer's split keys a row `<key>|r<row id>`.
  - It **fails closed**: without the lists, or before the shared sites' first refresh (the
    `enrich_settings` row `shared_sites`), no website makes a key; rule 1 still does.
  - The listing key is unchanged: `listingKeyOf()` gives `enrich_companies.company_key`
    (`domain|STATE|cityKey(city)`) as before, so "Listed under another row" means what it did.
- **The lists** (`scripts/lib/enrich/company-key-lists.mjs`): `keyLists()` reads the
  free-mail and exclusion domains (as the fit gate reads them), the shared sites and the
  splits, keeps them 10 minutes, and looks every 30 s at the shared sites' stamp and the
  splits (either change reloads them at once; a failed look keeps the lists it has).
  `refreshSharedSites()` pages `enrich_companies` by row id, counts each domain's distinct
  cleaned names in JS (no SQL copy of the rule), replaces `enrich_shared_sites` in one
  transaction (under a savepoint inside a caller's) and stamps `shared_sites`
  (`refreshed_at`, `domains`, `rows_read`, `names_over`); `countSharedSites()` is the count
  alone, for the dry runs. The worker refreshes it daily; the backfill and the seed refresh
  it first.
- **The street rule** (option B; `scripts/lib/enrich/company-street.mjs`, pure: only
  `company-records.mjs`, `duplicate-backfill.mjs` and the tests import it, never C7's
  modules or the key modules, which a test checks). One client at a time, for a row whose
  key is an unsplit `n1` or `s1` key K (the base):
  - A street is **live** while a row of K at that street passes the client's rules (a row
    parked in error counts while it holds, or is marked under, its street's record; a row
    with no city or state that rule 4 joined is no row of K and never keeps a street live).
    Each live street is one company, every row of K at that street in it, passing or not,
    unless rows at two live streets share a website of their own: then those streets are one
    company (the website refinement, below).
  - A row with **no street** belongs to the company of K's only live street. With none, or
    two or more, the rows of K with no street are one company of their own, **the company
    with no street**, worked only when one of them passes (the owner's default of
    2026-12-18: joining the first street worked instead would depend on the order rows are
    worked). It pays once more in such a town.
  - A row that fails the client's rules at a street that is not live is **free**: never
    marked, never paid for (it pays nothing anyway).
  - As before: a split row (`K|r<row id>`) is its own company whatever its street, a row with
    no key is never matched, and a row with no city or state keeps rule 4 (below).
  - *The street* is the row's chosen office's, `office.office.street`, the office the row
    shows (`client_office`): Google Maps' `address_info.address` (the place is the row's only
    office), AI Ark's street as written (the office in the area, the head office first).
    Clay never gives one, and neither does a place with only "City, ST", a PO box, a unit
    alone ("Suite 100") or a placeholder ("N/A", "Unknown", Google's "Unnamed Road"): those
    rows have **no street**. The step reads it through its street input, the backfill from
    the done office cell; never `enrich_companies.address`. Every office cell has carried it
    since 6b50adc, so no row is worked again for it.
  - *The street key* (`streetKey`): accents dropped, lower case; "P.O. Box", "Post Office
    Box", "PO Drawer", and "POB" before a number read "po box" (a number glued on, "PO
    Box123", is parted); the text is cut into parts at commas, semicolons and line breaks; a
    part that says there is no street goes ("N/A", "None", "Unknown", "Not available", "TBD",
    "Unnamed Road" and the like), and a part of numbers alone joins the next part when that
    one starts with a letter ("100, Main St" is "100 Main St"). A PO box part goes ("PO Box
    ...", "Box 12", "Drawer 9"). "Ste" between the house number and a name is Sainte ("100
    Ste. Rosalie Ave" is `100strosalieave`). A unit (`#`, ste, suite, unit, apt, room, bldg,
    floor, dept, pmb and the like, or glued as "ste220"; space, trailer, department and lot
    only before a unit's id: "Lot 4", never "Parking Lot Rd") at the start of a part goes
    with the word after it, and later in a part cuts it there, as do an ordinal before floor
    ("3rd floor"), "po box", and "fl" with a number after a street type ("Elm St Fl 2"; "fl"
    right after the house number is a road: "FL-123"). A "#" after words that only name a
    numbered road is dropped and its number kept ("County Road #12" is `cr12`, "Highway #7"
    `hwy7`). The street is the first part that starts with a number and has a word with a
    letter after it, else the first part with a letter, else none. "U.S." and "United States"
    before a highway or route word or a number read "us"; a first word one to ten is its
    digits; directions, ordinals and street types are written one way ("North" n, "Fifth"
    5th, "Street" st, "Avenue" ave, "Boulevard" blvd, "Wy" way, "Sainte" st); "US Highway"
    and "US Route" read "us", "State Road" "sr", "County Road" and "County Route" "cr", and
    the row's own state code (never first) before a number, or before "Route" or "Highway"
    and a number, "sr" (so a Florida row's "100 FL-123" and "100 FL Route 123" are "100 State
    Road 123", and a Pennsylvania row's "100 PA Route 611" is "100 SR 611"; a direction code
    such as Nebraska's "NE" never is). The words are joined with nothing, with a "-" between
    two digit runs, so "2222 Fifth Ave" (`2222-5thave`) is never "222 25th Ave"
    (`222-25thave`); over 120 characters it is cut and ends in `~` and a hash. So "482 South
    Maple Street, Suite 310", "482 S Maple St Ste 310" and "Maple Court Building, 482 S. Maple
    St #310" are all `482smaplest`, "250 US-9 #14", "250 U.S. Highway 9, Suite 14" and "250
    US Route 9" are all `250us9`, and "100 Space Center Blvd" is not "100 Center Blvd". A
    building's name before the number with no comma between stays in the key (the review's
    A4 d, left as it is).
  - *The records* (`enrich_company_records` and `enrich_company_duplicates`, no migration):
    `K|a<street key>` is one street's company; K alone is the company with no street, and
    while K has exactly one live street it is held by that street's own row too, its alias,
    so a row with no street finds the company; `K|r<row id>` is a split row; `ns1` keys are
    as before. A row with no street that is a street company's own row (the **adopter**: it
    was worked first, as a Clay row often is) holds that street's record and K. A street row
    is marked under its street's record and a row with no street under K, always naming that
    record's holder, so whether a street is live is read from the records and the marks,
    never guessed from other rows. So a row that loses a street's record to another row is
    marked under that record only when it is at that street, and a row with no street under K
    only when K goes to the new holder; else it is not marked (an adopter that keeps K is its
    own company's own row, a row now at another street is another company's): a passing mark
    under a street's record keeps that street live. A row with no city or state that rule 4
    joined is marked under the record it matched, a street's record too, but it is no row of
    the base: the base's reads leave its mark out (`BASE_ROW_MARK`: a mark whose row's office
    cell is done with no city or no state; every other mark counts, a row of the base parked
    after a failed office step as its last claim left it). The read is exact because the
    worker keeps a row's office cell and its mark in step (the review's NF1): it writes the
    cells a pass worked out before the claim runs (`engine.mjs` `hooks.flush`), so a mark is
    never written beside an earlier pass's office cell, or none; and before it writes a
    Companies row's office cell again (a new place, a failed office step) it gives that
    row's rule-4 mark up (`giveUpNoPlaceMark`, only while the cell as stored is done with no
    city or no state), so a rule-4 row's mark never outlives the cell that made it one (a
    parked row with no city is no one's duplicate until retried; its "Duplicate of" is an
    error, so nothing paid runs). The backfill writes a rule-4 mark only while the row's
    office cell is done with no city or no state, and leaves a row with no city or state
    whose office cell is not done to the live step. Before, such a mark counted for the rest
    of a new row's pass and for as long as the row stayed parked: the model found a
    duplicate paying (19 of 20,000 runs at '20000 12 0.15 0.8 0 0.2') and bases ending
    outside the rule. "a" sorts before "r" (`COLLATE
    "C"`), so `[K|a, K|b)` holds exactly a base's street records and never a split key, and a
    name's range never takes in a longer name's ("spring" against "springfield"). The longest
    keys (n1 447 characters, s1 500) fit 164's 600 and its `^(n1|s1|ns1)\|.` check, and the
    row index is not unique, so one row may hold two records.
  - *The lock:* the street claim is one transaction on a client of the worker's pool
    (`SET LOCAL lock_timeout` 5 s and `statement_timeout` 30 s) under the **base locks**:
    `pg_advisory_xact_lock(164, hashtext('<tag>|<base>'))` for every base the row touches (its
    own, and the bases of the records it holds and of its mark), their ids in ascending order,
    one statement each (the two-int key space never meets the codebase's one-key locks; the
    backfill takes the same locks in the same order). It reads the row again under them (its
    bases changed: it starts over), reads the base (`BASES_READ_SQL`: K and `[K|a, K|b)`, each
    holder's row, office cell and input domain; `BASES_MARKS_SQL`: the base's rows' passing marks
    under its street keys by key and website, up to two rows each, a record under the key or
    not, never a rule-4 row's; the website refinement below) and decides (`decideBase`). Every write must change a row (a
    claim or an add inserts, a compare-and-set or a drop finds its holder, a mark finds its
    row), else the base changed under it: it rolls back and reads again, at most 4 times, then
    the cell is an error that is retried. A record taken from a deleted holder by
    compare-and-set takes that row's recorded general email answers with it (C7's item 4).
    Then SETTLE (the records it keeps, its mark), the queues (the rows of a record given up:
    done, waiting or error; the rows a takeover or a move concerns: done or waiting;
    `recheck_at` on a running one), the no-place holder nudged for an n1 row that newly owns
    (inside the transaction: a failed queue fails the claim, which is tried again whole), the
    look at every locked base after the writes (`baseCheck`: K moved to the one company's own
    row, or every holder queued whose own pass would change anything; the rows marked under a
    holder's records are queued with it only when this claim changed the base (a write, a
    record given up, its mark written, changed or removed) or the look moved K, so a
    company's duplicates no longer queue each other for the whole of its own row's pass), and
    COMMIT. A lock waited on over 5 s, or a deadlock, is a cell error that is retried, and the
    gate keeps every paid step from running meanwhile.
  - *The decision* (`decideBase`, in summary; a record is bad when its holder is deleted or
    parked in error, or the record fails; the live streets count this row's when it passes):
    - *A street row:* its street not live: free. It holds its street's record: free when it
      fails; with one street live and K held by a worked row with no street, it hands the
      record to that row and is its duplicate (a claiming row never takes a company from a
      worked row: it yields); else it is the own row (keeping K too while one street is
      live). Another row holds the record: a bad holder is taken over (by K's worked row with
      no street while one street is live, else by this row when it passes; the old holder is
      marked under that record when it is at that street, under K when it has no street and K
      goes to the new holder, else not at all, and a deleted one never); a holder at this
      street, or one with no street while one street is live, is this row's own row; a holder
      of another company (another street, or no street while two or more are live) gives it to
      this row when it passes, else this row is free. No record at its street: with no other
      live street, K's worked row with no street adopts the street (this row is its
      duplicate; nothing is paid), else this row claims it (K too when K's holder is bad);
      with another live street, it claims it.
    - *A row with no street:* one live street: it is that company's (its own row when it is
      the adopter; it takes a bad holder's record over when it passes; else it is the
      street's own row's duplicate under K, K added to that row when missing, or moved to it
      from the row that held it, which is marked and queued: a merge). None or two or more:
      the company with no street, on K (a claim when K is free and it passes; a duplicate of
      a worked holder with no street; K taken from a bad holder, or from a holder at a
      street, when it passes; else free).
    - When K leaves a row that is bad or has no street, that row's street records go too
      (dropped, their rows queued).
    - *Unsure:* K's holder is being worked (or, not parked in error, its office cell is not
      done) and holds K and a street's record, so its street can't be read. Every street it
      may be at is tried; when the decisions differ, this row is its duplicate for now
      (nothing paid): it keeps its own street's record when it holds it (so no row of that
      company is queued to claim it and pay again; for that pass it holds a record and has a
      mark, and the gate skips its paid steps), gives up any other and sets `recheck_at` on its
      own mark, so the sweep queues it once that row is not running. Since the website
      refinement every holder whose street can't be read is tried, and a street row that does
      not hold its street's record is marked under it, adding it first for the holder it waits
      on when it is missing (a reservation, below).
    - K's holder parked in error with its office cell not done (its office step failed, so
      its claim never ran) counts as a row with no street: it is taken over either way, so it
      no longer makes every other row of the base unsure, pass after pass, until a person
      retries it; and its holding a street's record keeps no street live (a passing row
      marked under that record still does).
  - It was checked against a model of random interleaved passes (stale office cells, street
    and pass changes, deletions, paid steps in error, retries and the sweep; since the review
    of 2026-12-19 also office steps failing, rows with no city or state marked under the
    base's records, harsher settings, and a street paid twice counted): no row of a company
    pays while another row holds its record, every base settles into the rule after the queue
    and the sweep, and a mark always names its record's holder. One way a street can still
    pay twice is left open (the yield, "Left as they are"). The backfill's plan of a base is a
    fixed point of the decision (`checkPlan`). The website refinement (next) was checked the
    same way, with websites changing and becoming shared too.
- **The website refinement** (`company-street.mjs`; no migration, no new input: the
  "Duplicate of" column reads the input `domain` already). Two live streets of a base are
  **one company** when a passing row at one and a passing row at the other have the same
  website of their own; a company is a connected component of the live streets under that
  relation (a street whose rows hold two websites joins the companies of both; a row with no
  website at a joined street is that street's, so the company's). Only streets whose rows
  have different websites, or none, stay separate companies.
  - *The website* (`siteKeyOf(domain, lists)`): the row's input `domain` cell only, written
    once when the row is inserted (the listing's domain for a Maps row, AI Ark's, Clay's),
    cleaned exactly as `companyKeyOf` cleans a site (`siteProblem` null, `bareDomain`, cut to
    253 characters), else none: never C#24's later website, `use_domain` or
    `enrich_companies.domain`, so the companies never move after a paid step. Shared sites
    never join streets: a social, directory, review or booking page, a website builder, a
    link page, an IP address, a free-mail or excluded domain, a domain more than 3 names use
    (`enrich_shared_sites`); with the lists not loaded no website joins anything (a company a
    street). A subdomain is a site of its own. Only passing rows' websites join, so the
    companies are a function of the rows, never of the order they arrive in.
  - *s1 bases* (no name, keyed by the site) are never split by street: every row has the
    key's site.
  - *Rows with no street* keep option B's rule, read per company: with exactly one company
    in the base they join it; with none, or two or more, they are the company with no street,
    even when their website is one of those companies' (the owner's open decision D6 in the
    deploy section: such a row pays once more for that town).
  - *Records and marks* keep option B's shapes: a company's own row holds the record of each
    of its streets (and K while the base has one company); a row is marked under its own
    street's record. The read gives each holder's input domain, and the base's rows' passing
    marks under `[K|a, K|b)` by key and website, a record under the key or not: a mark under
    a key whose record was given up or dropped (its row queued to claim again) keeps that
    street live with its website, unless its row is parked in error. Every reader shares the
    statements (`BASES_READ_SQL`, `BASES_MARKS_SQL`, `readBaseSnapshots`: the claim, its look
    after, the sweep and the backfill). Three invariants hold: a street row that holds a street
    record holds its own street's, and a row with no street holds street records only with K
    (I1); a mark under a street's key is a row at that street, or a rule-4 row (I2); every
    passing row known by its last claim is visible to the read, through a record or a mark
    under its own street's key, unless it is parked in error (I3).
  - *The decision* (option B's table with a street's company its component; the model shows
    each piece below is needed, each taken out breaking a property): a row of a company a good
    row owns is that row's duplicate, adding its street's record for that row when it is
    missing (adopted by the company); two own rows of one company merge on one (a street row
    before one with no street, then a done row, then the lowest id), the other's records
    moved by compare-and-set and that row marked under its own street's record and queued; a
    claiming row never takes a company from a good row (it yields); a company's records held
    by bad or wrong rows are taken over together. A row that loses its company's records keeps
    no other street record (dropped, their rows queued), loses K when it is at a street and
    the base has two or more companies, and keeps a mark under its own street's key when that
    record is dropped; K goes with the records of the row that lost them while the base has
    one company. Every holder whose street can't be read (being worked, or its office cell
    not done, holding K and a street record, or two or more street records) is tried at each
    street it may be at (at most 64 combinations, else unsure); when the decisions differ the
    row is unsure: a street row is marked under its own street's record and, when that record
    is missing, first adds it for the holder it waits on (a **reservation**: the next row at
    that street is unsure too, never a new own row, until that holder's pass is over).
  - *The look after a claim and the sweep's look* now look at **every holder** of a base, not
    K's alone: one not being worked whose own pass would change anything is queued (with the
    rows under its records when the claim changed the base). The sweep's bases (`BASES`) are
    those where a holder holds two or more of the base's records (a company of two or more
    streets, an adopter, an alias: one that can split with no claim running, its gluing row
    deleted or its website made shared) or K sits beside a street record another row holds.
    Two single-street companies a website joins only once it stops being shared merge when one
    of their rows is worked again.
  - *The words:* "Same company as row N: the same name, city and state (...) and the same
    website (...); row N is at another street of this company, this row at ..." (an s1 row's
    detail names the website already), "This row is the company's own row: rows of this client
    with the same name, city and state at its 2 streets (joined by the same website) are
    marked as its duplicates.", and "the name is 2 companies there (at streets with no website
    of their own in common)" where option B said "the name is at 2 streets there". The
    backfill's mark reads "same name, city and state and website (...), at another street".
  - *The capability:* the worker lists `company_records_site` (`COMPANY_SITE_CAPABILITY`):
    a worker with the street rule but not the website would take a company of two or more
    streets apart again (each street's row taking its record from the company's own row) and
    pay, so the backfill's `--apply` refuses until every worker lists it.
  - *Checked* against the model of record (option B's with the website refinement, kept
    outside the repository; `test-company-records.mjs` B5 ports it): 0 runs with a
    duplicate paying and 0 failing to settle into the rule at every setting run (20,000 to
    50,000 runs of 12 to 50 events; paid steps and office steps failing, rows with no city or
    state, input websites changing, a website made shared), with websites "", x and y and
    with "", x / "", x, y, z / x alone; the backfill's plan a fixed point on 30,000 random
    bases; the 50 sample groups replayed in 50 orders each ending in the plan's companies
    (2,500 of 2,500). With no websites the model is option B's. Payments in all fall about 16%
    (5,000 runs of 30 events: 23,788 payments against option B's 28,433). A differential run
    (every claim, look after a claim and sweep look of the model compared with `decideBase`,
    `baseCheck` and `sweepBase` on the same base, read as the code reads it) found no
    difference in 6,840,684 claims, 6,840,684 looks after a claim and 1,031,848 sweep
    looks. A street can pay twice in more ways than under option B (a row that decided "own"
    just before the glue arrived; a merged own row moving its street; a company that splits
    again later): counted, never a duplicate paying, with payments in all fewer.
  - *Its effect* (production, 2026-12-19, a bound only): option B adds 6,284 companies over
    the 12-16 rule in 3,030 bases; at most 4,773 of them share a website with another street
    of their base, so at least 1,511 stay (at most 2,338 bases change; at least 692 keep two
    or more companies). The exact number needs the re-measure before go 6 (deploy section).
    On the review's 50 groups: 37 agree with the judges (option B 43, the 12-16 rule 32): 3
    fixed (one business at two streets on one website) and 9 joined that the judges called
    "all different" (branches of one brand in one town on one website: the owner's call, the
    deploy section's open decisions); 64 companies against option B's 100.
- **The step** ("Duplicate of", key `duplicate_of`, action `company_record` in
  `scripts/lib/enrich/company-records.mjs`: free, never cached), compiled right after
  `passes_filters` and before `held_email`, so it runs before every paid step; `config.flag`
  `company_duplicates`; inputs company, `use_city`, `use_state`, the input `domain`,
  `passes_filters` and **street** (`{{office}}?.office?.street`: the office is upstream
  already, so the order is unchanged, and a failed office blocks the input, so the gate still
  fails closed); no run condition. While the switch is off for the client the cell reads
  "Switched off: company_duplicates" and gates nothing. On, each pass makes one claim
  (`claimCompanyRecord`): an unsplit n1 or s1 key the street claim above; a split key, and an
  ns1 key once rule 4 found nothing, the single-key claim (one read, and a write only when
  something changed); no key, nothing. Both follow the same rules:
  - **Only a row that passes the client's rules holds its company** (the review's "trim the
    records"): the first passing row worked claims the record (`enrich_company_records`,
    primary key `(client_tag, key)`) with `INSERT ... ON CONFLICT DO NOTHING`, so two rows
    worked at once give one own row (the base lock makes that so for a row with no street and
    a street row of one name too). A row that doesn't pass only looks its company up: it is a
    duplicate when a passing row holds the company, else neither (it pays nothing either way,
    since every paid step needs the client's rules).
  - A later row is the holder's duplicate, unless the holder's row was deleted or is parked
    in error and this row passes: then it takes over by compare-and-set, and the earlier row
    is marked its duplicate and queued, so it marks itself (under the street rule only as
    *The records* above says). A deleted holder is never marked: its recorded general email
    answers go to the new holder in the same transaction, in the street claim and the
    single-key claim alike (C7's item 4). A takeover queues done or waiting rows only: an
    earlier row parked in error stays parked (marked) until a person retries it, so a company
    whose paid steps fail on every row never moves back and forth between its rows (each
    takeover goes to a row that has not failed yet).
  - A holder that stops passing, whose name, office or street changes, or that loses its key
    gives the record up, and the record's duplicates are queued at once (a running one gets
    `recheck_at`), so a passing duplicate claims it.
  - Rule 4: a row with no city or state first joins the oldest own row with the same name and
    the same website (a range scan of the records' primary key, `COLLATE "C"`, in the row's
    state when it has one, over the bases' bare keys and street records; ties by claim time,
    then row id, then key; the first 200; never a split key or a base split for the row).
    It is marked under the base's bare key K when that own row holds K too (a street's alias,
    or an adopter), else under the street's record it found; it is no row of that base, so
    its mark never keeps a street live (`BASE_ROW_MARK`, above). Only with none does it claim
    its `ns1` key, so it never takes a placed row's key. A placed row that newly holds its
    company queues the `ns1` holder, which then marks itself: inside the street claim's
    transaction (a failed queue fails the claim, which is tried again whole; after its commit
    the retry would find the company held and queue nobody), and after its statements on the
    split-key path.
  - In-memory rows (id 0) are never checked.
  - A column compiled before the street rule (no street input) **fails closed**: the cell is
    an error that is retried, "The duplicate check needs the street input: run
    scripts/recompile-pipeline-tables.mjs --apply --kinds=companies", never the rule of 12-16;
    after its third try the row is parked in error, its paid steps not run, until a person
    retries it (the deploy section's off switches have the statement that queues them all
    once the input is back). Older code takes the input away: a pull of a web older than the
    street rule (a revert of the push), or a recompile from a clone older than it. So the
    check goes off before either (the off switches), and this code's recompile refuses to
    take an input of the "Duplicate of" column away. A worker without
    `company_records_street` runs the rule of 12-16, so the recompile and the backfill refuse
    until every worker lists it, and the check goes off before an older worker runs.

  What the cell says (`claimCell`; the street claim's words are `streetNote`'s): the own row
  is empty, "This row is the company's own row: no earlier row of this client has the same
  name, city and state at this street (482 S Maple St)." ("... later rows of this client with
  the same name, city and state at this street are marked as its duplicates." once it holds
  it; with no street "... the same name, city and state and no street; the name is 2
  companies there (at streets with no website of their own in common)."; an adopter "This row is the company's own row;
  it has no street, and the name has one street there."; after a takeover "This row is now
  the company's own row: row N was deleted.", "... stopped with an error.", "... does not pass
  the client's rules.", or "... row N, which held it, is not at a street of this company."); a duplicate
  is done, value `{row_id, key, rule}` (key: the record it is marked under; plus the
  backfill's `was` and `marked` while the own row and key stay), shown "Duplicate of row N",
  its note "Same company as row N: the same name, city and state (Lantern Bakery,
  Springfield, IL) at the same street (482 S Maple St Ste 310). This row makes no paid step;
  nothing on it is deleted." (its own row having no street "...; row N has no street, and
  the name is one company there, at this row's street (482 S Maple St)."; a row with no street
  "...; this row has no street, and the name is one company there." or "..., and neither has a
  street."; its own row at another street joined by a website, the website refinement's words
  above; with no name "no name, and the same website, city and state (...)"; while K's
  holder is worked "Duplicate of row N for now: row N is being worked and its street can't be
  read; this row is checked again when that is done."); a row with no key is empty, "Not
  checked for duplicates: no city or state, and no website of its own (a name alone is never
  matched)." (or "no name, and no website of its own.", "no name, and facebook.com is a shared
  site."); a row that doesn't pass, with no passing row in its company, is empty, "Not a
  duplicate: no row of this client that passes the client's rules has the same name, city
  and state at this street (482 S Maple St) yet. ..."; a database error is an error, retried.
- **The gate** (`engine.mjs`, `duplicateGate`): in a `companies_v2` table that has the
  column, every action that is not free (`impl.cache !== false`: the AI steps C#24, C#31,
  C#32, C#41, C#48, C#50 and C#56, the website check C#27, Reoon, the write-tos) is gated after
  its run condition and before its inputs, the hash, the cell cache, shared memory, the key
  checks and every spend gate. On a duplicate a saved done or empty answer is kept exactly
  as it is, whatever its hash (the steps after it read it), and anything else is skipped:
  "Not run: this row is a duplicate of row N". No force gets past it (Re-run this cell,
  column or row, Retry errors). It **fails closed**: while the check errored (a database
  error, a column with no street input, a base lock waited on over 5 s), waits or has not run
  this pass, a paid step with no saved answer is an error, "Not run: the duplicate check has
  not finished for this row (tried again)", and the row is tried again; a saved answer is
  kept (the review's nit 7). The free checks still run (held inbox, held people, SAFE TO RUN,
  people at the company, the fit lookup). A table without the column has no gate. Actions now
  also get the saved cell (`prev`) and the column (`column`).
- **No company is left without a worked or listed row** (the review's fix a), whatever
  order the worker takes rows in. `enrich_company_duplicates` keeps each mark (its key, the
  own row it was marked under, whether it passes, `recheck_at`). Besides the queueing above,
  the worker's sweep (`sweepCompanyDuplicates`, in the 60-second block at most every 5
  minutes, for the clients on the check) queues a marked row with `recheck_at` once it is not
  running, a done or waiting duplicate whose own row no longer holds its key, a passing one
  whose own row was deleted or is parked in error (it takes over), the rows of a key a
  reviewer split, a key's own row whose general email search took an answer from a row a
  reviewer took out of the key (C7: its next pass drops it), and, for the street rule, every
  holder (done or waiting) of a base where a holder holds two or more of its records or K
  sits beside a street record another row holds, when its own pass would change anything
  (`sweepBase`, counted as `why.base`: a base can change with no claim running, a deletion, a
  street's last passing row gone, the row whose website joined two streets gone, a website
  made shared). That base look reads at most 5,000 records a sweep, in (client, key) order,
  each sweep after the record where the last one stopped and back to the first after the end,
  so every base is looked at in turn however many match; the worker process keeps where it
  stopped, so a restart starts from the first (its read at production size after go 6 is not
  measured yet). It runs on its own: a
  look that fails (an error, the pool's 70 s query timeout) is logged, "duplicate rows: the
  street rule's look at the bases failed (the other repairs were queued): <error>", and the
  sweep's other repairs (takeovers, rechecks, splits) are queued all the same. The sweep
  drops the marks of deleted rows (every client). Held rows are never queued, and neither
  the sweep nor a takeover queues a row in error because of its own row's state, so nothing
  loops (the review of 12-17 found a takeover that queued the errored own row back, which
  then took the company back once the new own row failed too, over and over). The admin
  delete route has no hook for the marks (it only puts back the contacts an own row lists
  for its duplicates, below): after an own row is deleted, the sweep queues its passing
  duplicates within about 5 minutes (one that doesn't pass stays marked: it pays for nothing
  either way). A street record held by a deleted row stays until a row at that street takes
  it over, and the row that takes it gets the deleted row's recorded general email answers
  (C7's item 4).
- **A reviewer's "not the same company"** (the review's fix d; `enrich_company_splits`:
  `row_id` 0 splits the whole key, every row its own company; a row id takes that row out of
  its base). A split names a base K (the review file's `key`), never a street record
  (`splitKeyOf` refuses one), and a split row keys `<K>|r<row id>` whatever its street, which
  no other row shares; the rows a split concerns are those holding or marked under K or its
  street records. The claim, the backfill and C7 all read the splits through `companyKeyOf`,
  so none of them merges what a reviewer split, and the no-place lookup skips split keys.
  The street rule never writes a split: it keeps streets apart by itself. `addCompanySplit`
  and `removeCompanySplit` write or take back a verdict and queue the rows it concerns; the
  backfill's `--verdicts` writes the review file's answers (row splits only); by hand, see the
  statements below. C7 never hands a row's general email answer to the rest of the company
  once a reviewer took that row out: the search skips it, `addCompanySplit` also takes the
  row's answers out of the company's search record, and an own row that took one is queued
  and drops it (a split written by hand leaves the record as it is; the search still skips
  it, and the sweep queues that own row).
- **Where a duplicate goes:**
  - Its Outcome reads "Duplicate of another row", a line after the client's rules and the
    never-contact list (the review's nit 5: a duplicate that fails the client's rules keeps
    its own reason; the gate reads the cell, not the line), in `COMPANY_OUTCOMES`; the run
    pages file it under "we already had it" (`src/lib/client-runs/words.ts`).
  - `enrich_companies.duplicate_of` holds the own row (from the cell: `companySummaryV2` and
    the projection's upsert). `relist()` never lists a duplicate, and a duplicate that was
    listed hands its listing key to a row of the same company and office that waited
    "Listed under another row" (`relistFreedKey`).
  - No picker takes it (`AND e.duplicate_of IS NULL`): people runs' `eligibleCompanies` and
    `eligibilityCounts` (a client run's decision makers too), Clay run 2's
    `AT_COMPANIES_SQL`, and fit's three pipeline pickers. Clay run 1 puts a person under the
    client's row with their domain, the company's own row before a duplicate
    (`PERSON_COMPANY_ROW_SQL`, `scripts/lib/clay/runs.mjs`).
  - The Companies tab's counts strip has the chip "Duplicate (same name, town and street or
    website)" (hover: "Another row of this client is the same company: the same name, city and
    state at the same street, or at streets that share the same website of its own (a row with
    no street counts with the name's one company there, its streets each with a row that
    passes the client's rules; with no such company, or two or more, the rows with no street
    are a company of their own; with no name, the same website, city and state; with no city
    or state, the same name and website). It makes no paid step. Opens these rows in the Clay
    section."), which opens those rows in the Clay section. The settings sheet's sentence says
    the same (`duplicatesSentence`).
- **Contacts follow the company's own row** (build stage 10, the owner's answer to the
  design's question 1 on 2026-12-17: move them). A contact (an inbox or People row's summary
  in `enrich_contacts`) found under a row marked "Duplicate of row N" is listed under row N,
  the company's own row: `company_row_id` is row N and `moved_from` the row it was found
  under (null for every contact under the row it was found under; migration 164). So the
  duplicate's counts drop to 0, the own row is listed with them (it takes the listing key a
  listed duplicate gave up), and promotion, which takes the listed rows' contacts, sees them
  there. By the design's count of 2026-12-16 about 1,100 such emails are usable and new (162
  general, 936 people; 21 and 107 of them on the 301 listed rows that become duplicates;
  counted under the rule of 12-16, so the street rule's are fewer). Nothing is deleted.
  - *Where it happens* (`scripts/lib/enrich/project-contacts.mjs`): `projectContact` puts a
    contact there when its row finishes (the found row's summary locked `FOR SHARE`, so a
    mark written after the write waits for it, and its `followOwnRows` moves the contact),
    and relists both rows. A mark written while the write waits for that lock is not seen
    whole (Postgres reads the locked row again, but not the own row its mark names), and
    the own row can be marked meanwhile, so once the write is in `projectContact` reads the
    marks again in a statement of its own and, when they no longer put the contact where it
    landed, follows them. `followOwnRows` (one statement, writing only the contacts that
    change, so a second call changes nothing) moves the contacts of rows whose mark changed:
    each company row's projection (a row the live step marks takes its contacts' listing to
    its own row; a row that is no longer a duplicate, after a takeover, a split or the check
    switched off, gets them back; an own row also takes the contacts that waited under the
    rows marked under any record it holds, `keyDuplicateRows`), and the backfill's `--apply`
    and `--undo`. The rows the contacts left are relisted first (a listing key one gives up is
    free), then the rows they reached. A move leaves `updated_at` as it is: it is not a
    re-work, so promotion takes a held-back contact again only once its row is worked again.
  - *A mark not settled:* while the own row is itself marked (a takeover, until the rows'
    next passes) or has no summary, a contact waits under the row it was found under, never
    listed. The own row's next projection takes it: it follows the contacts of every row
    marked under its company (`enrich_company_records` and `enrich_company_duplicates` by
    the key), so a duplicate whose pass ended first, while the new own row was still marked,
    leaves nothing waiting. A found row deleted leaves its moved contacts under the own row.
  - *Deleting an own row* in the Clay section (`src/app/api/enrich/rows/route.ts`) first puts
    the contacts it lists for its duplicates back under the rows they were found under, in
    the same transaction (`enrich_contacts.company_row_id` cascades on delete); the sweep then
    queues a passing duplicate, which takes over.
  - A Clay person whose domain only a duplicate holds still goes under that duplicate
    (`PERSON_COMPANY_ROW_SQL`: its People row's fields are the row its domain matched), and
    its contact is listed under the duplicate's own row.
  - A client run's "general emails" step (`scripts/lib/client-runs/tally.mjs`) counts each
    inbox under the row it was found under (`moved_from` when set), so a run's numbers don't
    change when its rows are marked later. So do the paid steps that ask whether someone is
    found at a company: a people run's settle (`people-runs.mjs`: a company marked during
    its run still sees the person bought there and buys no other) and a LinkedIn people
    run's room (`linkedin-people.mjs`, a company's usable contacts). Clay run 2's sweep
    (`scripts/lib/clay/asks.mjs`) settles a round found by a person found under its company
    or listed under it, so a round that found someone before its row was marked still ends
    found, and so does its own row's (whose picker, `companies.mjs`, reads the listed ones).
- **Today's duplicates** (`scripts/mark-duplicate-companies.mjs`, its rules in
  `scripts/lib/enrich/duplicate-backfill.mjs`, the street rule's from `company-street.mjs`;
  exit 0 done, 2 refused or stopped, 1 failed): rows worked before the step was on, grouped
  and marked as the step would mark them.
  - `node --env-file=.env.local scripts/mark-duplicate-companies.mjs [--client=ABC,XYZ]
    [--review-out=<file>] [--verdicts=<file>] [--verbose]`: the **dry run** (the default).
    It reads every worked row in read-only transactions, with its office cell's street (only
    when that cell is done: a row whose office cell is not done is left to the live step),
    keyed with the worker's lists (the shared sites counted in memory, as `--apply`'s refresh
    will count them), and prints the groups (companies of two or more rows), the rows it would
    mark (how many pass the client's rules, how many are listed today and would be unlisted),
    the rows with no city or state matched by name and website, the street rule's line ("The
    street rule: N bases (a name, or a website, in a town); N streets; N street companies; N
    rows with no street joined to their base's one company; N companies with no street in
    bases with two or more companies; N bases the 12-16 rule merged are now kept apart; N rows
    in no company"), the website refinement's ("Streets joined by a website of their own: N
    companies of two or more streets (N rows, N streets in all); N bases are one company only
    through a website (option B would have kept their streets apart)."), the rows left to the live step ("Left to the live step (they check
    themselves when worked): N queued, N running, N held; N rows whose office cell is not done
    (N bases left whole: such a row holds one of their records); N bases or keys left whole
    while a row in its first pass (no summary yet), queued or being worked holds one of their
    records, or would be given one; N rows left by the self-check (expected 0)", each
    parenthesis and the bases or keys only when above 0), the records ("Company records: N to
    claim, N to replace (N held by deleted rows: their general email answers go to the new
    holder), N to drop.", the parenthesis only when above 0), and the riskiest merges:
    companies with two or more websites of their own, or two or more streets joined by one (and
    how many hold two or more listed rows), listed rows folding into an own row with another website or none, and rows of
    another company that a freed listing key would list; and the contacts that would move to
    their company's own row (stage 10: the General and People emails under the rows it would
    mark, how many are usable and new, so promotable once the own row is listed, how many were
    promoted before, and, the review's count, how many usable new ones are at the duplicate's
    own website where its own row has another), and the listing check's rows (the re-review's
    NF4: "  Listing check: N of the M Companies rows in scope are out of step with their
    contacts or their mark now (N duplicates still listed, N with an Outcome that disagrees
    about "Duplicate of another row", N whose stored counts are not their contacts': a relist
    may list one that qualifies), and N listing keys rows wait on with no row listing them.
    --apply relists every one of them after its passes, not only the rows it marks.": every
    such row of the clients, read only as `repairListing` reads them, `listingCheckDryRun`;
    `--undo --dry-run` prints the same count). Nothing is written. The plan follows the live
    step: the rows of each base are planned together (`planBase`): its companies by the
    street rule and its website refinement (each row's website `siteKeyOf` of its domain
    input), each company's own row one of its records' holders already (a live or earlier
    claim wins: of those still members that pass, are not in error and hold a record that
    passes, the first by the order below) while that row is still a member, passes and is not in error, else of the
    passing members one not in error, then a done one (a row waiting, queued or running has
    paid steps still to run: as the own row they would run, as a duplicate they are skipped),
    the listed one, then the lowest row id; its own row holds each of its streets' records,
    and K too when it has rows with no street; every other member marked under its own street's
    record (a row with no street under K). A base is left whole to the live step (nothing written, its marked rows not queued;
    the catch-up and the next run look again) while one of its records is held by a row whose
    office cell is not done, by a row the scan does not see (a row in its first pass has no
    summary until the pass ends, though its live claim may hold the record), or by a row
    queued or being worked (its summary is its last pass's), and while the plan would give a
    company to a row being worked (its claim may have run in this pass already); split and
    ns1 keys alike. So a live claim the scan can't judge always wins, and the rows pulls,
    client runs, scraper cards, Maps deliveries and Clay adds insert during a run keep their
    live claims. Then the self-check (`checkPlan`): every planned row not in error, decided
    again against the planned records and marks, must change nothing, else the base is left
    to the live step (counted). Split rows and the rows with no city or state are planned as
    before (their own row in the same order: not in error, done, listed, lowest id); rule 4
    runs over the records as the claims will leave them, ordered as the live lookup orders
    them (claim time, holder id, key; the first 200), marked under K when the record's
    holder holds it. A company with no passing row is not marked. (The design's counts of
    2026-12-16, under the rule of 12-16 and before the trim: 7,712 groups and 14,649 rows to
    mark, 6,668 passing, 301 listed; the street rule marks fewer rows and keeps more own
    rows: on the 50-group sample of 2026-12-18, 37 marks against 89 and 100 own rows against
    50.)
  - `--review-out=<file>`: the 55-company review file, a CSV with one line per row (its
    street as read and its street key) and a blank `your_verdict`, written only outside this
    repository (a path inside it is refused: it names clients). `key` is the base (what a
    verdict splits), `company` the company's record key (its first street's `K|a<street key>`,
    or K for the company with no street), `streets` the base's street companies,
    `company_streets` and `company_websites` the company's streets and the websites at them
    (two or more streets: joined by a website of their own). The sample (55 companies), on a
    fixed seed (`--seed`), over-samples the street rule's riskiest merges (fix d): first 5
    companies of two or more streets joined by a website (a chain's branches in one town would
    be joined so: the owner's first call, the deploy section's open decisions), then 10 street companies
    joined by rows with no street with two or more websites (half with two or more listed
    rows), 5 companies with no street where the name has two or more streets, 5 single
    streets with two or more websites, 5 generic names, 5 rows with no city or state, then
    mixed sources, same-street pairs and the sizes (3 to 5, 6 to 20, over 20 rows).
  - `--verdicts=<file>`: the reviewed file. "no" takes that row out of its base (a row
    split), "all different" takes every row of that company out (a row split each, never a
    split of the whole key, so the base's other companies stay as they are), blank or "yes"
    is the same company; any other word stops the run with its line. A file without the
    `company` column was drawn before the street rule (as the file of 2026-12-18) and is
    refused whole: exit 2, nothing written, "the file was drawn before the street rule; draw a
    new review file", and so is one with `company` but no `street_key` ("the file lacks the
    column(s) street_key"). Each verdict carries its line's company and street key: it is
    written only while its row is still in that base at the street the reviewer saw (its done
    office cell's street key now); else it is left out and named, in the dry run and
    `--apply` alike ("  N verdict line(s) whose row has changed since the review left out
    (--apply leaves them out too): line L: <why>; ...", why being "the row is gone, or is
    another client's", "the row's company key has changed since the review", "the row's street
    has changed since the review" or "the row's street is not known now (its office cell is
    not done)"). With `--client` only those clients' lines are read ("  N verdict line(s) of
    clients outside --client left out."). The dry run shows what the verdicts change;
    `--apply` writes them first.
  - `--apply [--verdicts=<file>]`, only with the owner's go after the review. It refuses
    (exit 2) until the worker running lists `company_records`, `general_search`,
    `company_records_street` and `company_records_site` (the website refinement), while a Companies table in scope lacks the "Duplicate of"
    column or its street input (run the recompile of the Companies tables first, go 4), and
    at or over the bulk write limit (asked again every minute between pages). Then it
    refreshes the shared sites, writes the verdicts (its clients' lines that still fit their
    rows), and claims each base's records under its base lock (up to 200 bases a
    transaction, the live claim's locks in the live claim's order; a base whose records,
    deleted holders included, changed since the scan is left to the live step and the
    catch-up, counted: "Company records: N claimed, N replaced, N dropped; N bases changed
    since the scan, left to the live step."). A record held by a deleted row is taken over by
    compare-and-set when the plan keeps its key, and that row's recorded general email
    answers go to the new holder in the same transaction (`moveGoneRowAnswers`, as the live
    claim gives them: for a base the search record is the base's, and they go with a street
    record the deleted row held, never with K alone (the re-review's NF2); for a split or ns1
    key, that key's), "  N of the records replaced
    were held by deleted rows; their general email answers went to the new holders (M search
    records)." when above 0; a deleted row's record that no company keeps is dropped, and one
    of a base or key the plan does not write is left to the live step. Then it switches the
    check on for every client in scope that has a Companies table (an audit row), waits 35 s
    (`--settle-seconds`) for the worker to read it, and marks in pages: the page's base locks
    first, then its rows (`FOR UPDATE SKIP LOCKED`, done, waiting or error only), each keyed
    again and its street read again; a street mark is written only when the row's decision on
    its base as it now is (`decideBase`) is that very duplicate and changes nothing, else it
    is left to the live step ("changed"); a page decides again up to 3 times, so a failing row
    whose street is live only through a passing row marked in the same page is marked too.
    For each mark: the "Duplicate of" cell (`was` keeps the Outcome it had, for `--undo`: the
    Outcome cell's answer, or on a row whose Outcome already reads "Duplicate of another row"
    the `was` its "Duplicate of" cell kept; its note "Marked on <day> with today's duplicates:
    same company as row N (same name, city and state, at the same street). Its outcome before
    was '<outcome>'. ..." or the street rule's other reasons; a row whose Outcome reads
    "Duplicate of another row" with no `was` kept, because the live step marked it first, gets
    neither `was` nor `marked` and the note "Same company as row N (<why>): marked again with
    today's duplicates on <day>. Its outcome before the duplicate check is not known, so
    --undo queues it. ...", and `--undo` counts it among the worker's marks), the Outcome
    cell (on a done row that passes the client's rules and is not never-contact), the mark,
    `duplicate_of` and the row's contacts moved under its own row (`followOwnRows`): the
    page's transaction holds the base and row locks for those decisions and writes only (a
    live claim waits at most 5 s for a base lock). After its commit, on the pool, each tried
    again up to 3 times on a transient failure: the marked rows' contacts followed once more
    (a contact the worker wrote while the page held its row), the marked rows relisted, then
    any other row the contacts left, then the own rows that gained contacts or waited "Listed
    under another row", then each listing key a listed duplicate gave up. Rows no longer
    marked (a mark of the rule of 12-16 at another street, a row now free) are queued; one
    catch-up pass follows, then the listing check ("Listings checked: N rows relisted (out of
    step with their contacts or their mark), M listed on a key no row held.": every Companies
    row of the clients in scope whose listing is out of step with its contacts or its mark,
    not only the rows this run touched, never one queued or being worked, `repairListing`; a
    row it lists makes its contacts promotable; the dry run counts these rows beforehand, the
    re-review's NF4; skipped when the run stopped at the bulk write limit; about 110 read pages
    of 5,000 rows over all clients, not yet timed at that size).
    It prints how many contacts moved. Nothing is deleted. A base lock held
    elsewhere through 3 waits of 5 s stops the run (exit 1) with that page unwritten; a
    failed `--apply` or `--undo` ends "Run it again: it goes on from what was written." Run it
    again about an hour later (it changes only the rows finished in between), and after any
    run that stopped or failed part way (it goes on from what was written and puts the
    listings right). It keeps about 1.4 KB a worked row in memory (about 600 MB for 430,000
    rows): run it in `--client` batches if that is too much.
  - `--undo [--client=ABC] [--dry-run]`: switches the check off (for those clients, or for
    all) and waits 35 s, puts each mark of this script that the worker has not touched back
    (the Outcome cell's answer and the relist base: no row is queued, nothing is paid), clears
    the marks the worker made and queues those rows (done or waiting: they then work as before
    the switch and may pay), moves every contact the marks moved back under the row it was
    found under (exactly, by `moved_from`: the rows they leave are relisted first, then the
    rows put back; last, any moved contact of the clients whose row is no longer marked),
    queues each company's own row whose general email search holds another row's answer (with
    the check off a row keeps only its own answers, so it searches for itself and may pay; an
    answer the claim gave it from a deleted own row is its own, and stays), drops the
    clients' company records (street records too), keeps the reviewer's splits, and ends with
    the same listing check ("Listings checked: ..."), so an `--undo` stopped part way is put
    right by the next. A marked row that is running is left (its contacts under its own row,
    and the records kept): run it again. The bulk write limit applies; `--dry-run` counts what
    it would do.
- **The statements** (TAG: a client's tag; KEY: a base, as the review file's `key` column
  gives it, or the part of a "Duplicate of" cell's `key` before `|a`). The backfill's
  `--apply` and `--undo` switch with an audit row; these don't:

  ```sql
  -- The duplicate check (on for a client: enabled, and its tag listed), with 164's other two settings:
  SELECT value->'duplicates' AS duplicates, value->'general_search_days' AS general_search_days, value->'bulk_write_limit_gib' AS bulk_write_limit_gib FROM enrich_settings WHERE key = 'company_pipeline';
  -- On for one more client (the others kept), e.g. a client whose Companies table was made after the backfill:
  UPDATE enrich_settings SET value = jsonb_set(value, '{duplicates}', jsonb_build_object('enabled', true, 'tags', (SELECT jsonb_agg(DISTINCT t ORDER BY t) FROM jsonb_array_elements_text(coalesce(value #> '{duplicates,tags}', '[]') || '["TAG"]') t))) WHERE key = 'company_pipeline';
  -- Off for one client (then: node scripts/mark-duplicate-companies.mjs --undo --client=TAG):
  UPDATE enrich_settings SET value = jsonb_set(value, '{duplicates,tags}', coalesce((SELECT jsonb_agg(t ORDER BY t) FROM jsonb_array_elements_text(value #> '{duplicates,tags}') t WHERE t <> 'TAG'), '[]')) WHERE key = 'company_pipeline';
  -- Off for every client, the list kept (then: node scripts/mark-duplicate-companies.mjs --undo):
  UPDATE enrich_settings SET value = jsonb_set(value, '{duplicates,enabled}', 'false') WHERE key = 'company_pipeline';
  -- Who switched it, and when (the backfill's --apply and --undo):
  SELECT created_at, details FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE 'company_pipeline.duplicates%' ORDER BY created_at DESC LIMIT 20;
  -- Own rows and records per client, the records by kind (bare K, a street's K|a..., a split row's ...|r<id>, a row with no city or state's ns1|...):
  SELECT client_tag, count(DISTINCT row_id) AS own_rows, count(*) AS records, count(*) FILTER (WHERE key ~ '^(n1|s1)\|[^|]+\|[^|]+\|[^|]+$') AS bare, count(*) FILTER (WHERE key ~ '^(n1|s1)\|[^|]+\|[^|]+\|[^|]+\|a') AS street, count(*) FILTER (WHERE key ~ '\|r[0-9]+$') AS split, count(*) FILTER (WHERE key ~ '^ns1\|[^|]+\|[^|]+$') AS no_place FROM enrich_company_records GROUP BY client_tag ORDER BY 2 DESC;
  -- Marks per client (marks waiting for their row to finish: to_recheck):
  SELECT client_tag, count(*) AS marked, count(*) FILTER (WHERE recheck_at IS NOT NULL) AS to_recheck FROM enrich_company_duplicates GROUP BY client_tag ORDER BY 2 DESC;
  -- One client's duplicates, and how many are listed (always 0):
  SELECT count(*) FILTER (WHERE duplicate_of IS NOT NULL) AS duplicates, count(*) FILTER (WHERE duplicate_of IS NOT NULL AND listed) AS listed_duplicates FROM enrich_companies WHERE client_tag = 'TAG' AND template = 'companies_v2';
  -- Contacts listed under a company's own row that were found under one of its duplicates (stage 10), per client:
  SELECT client_tag, count(*) FILTER (WHERE kind = 'general') AS general, count(*) FILTER (WHERE kind = 'person') AS people FROM enrich_contacts WHERE moved_from IS NOT NULL GROUP BY client_tag ORDER BY 2 DESC;
  -- A reviewer's "not the same company" by hand: row_id 0 splits the whole base, a row's id in its place takes that row out (the sweep queues its rows within 5 minutes):
  INSERT INTO enrich_company_splits (client_tag, key, row_id, note) VALUES ('TAG', 'KEY', 0, 'not the same company') ON CONFLICT DO NOTHING;
  -- Take it back (row_id 0, or the row's id), then queue the rows the key's splits hold, so they key as one company again:
  DELETE FROM enrich_company_splits WHERE client_tag = 'TAG' AND key = 'KEY' AND row_id = 0;
  UPDATE enrich_rows SET run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now() WHERE run_status IN ('done', 'waiting', 'error') AND id IN (SELECT row_id FROM enrich_company_records WHERE client_tag = 'TAG' AND key >= 'KEY|r' AND key < 'KEY|s');
  ```
- **Left as they are** (each a choice or a question for the owner):
  - The switch has a client list: `--apply` lists every client in scope with a Companies
    table, and a client whose Companies table is made later is not on it until someone adds
    it (the statement above); the new-client sweep does not add it.
  - Taking over from an own row parked in error makes the new own row pay its chain again
    (C#24, C#41 and so on) rather than retrying the errored row (the review's nit 6, which
    conflicts with fix a as worded). The errored row is not queued back, so each row of a
    company pays at most once more however its paid steps fail, as it would without C6.
  - Duplicate rows are still inserted and kept, only marked; no grid filter hides them (the
    review's nit 17).
  - No index on `enrich_companies.duplicate_of` (`enrich_company_duplicates` is what is
    looked up).
  - By the street rule, the same name in one town at two streets is two companies unless
    their rows share a website of their own: branches of one website are one company (the
    website refinement; the review of 2026-12-18 judged 9 such groups "all different": the
    owner's call), and a firm that moved, a community's entrance and a street inside it, and
    neighbouring lots of one place are one company when their rows share a website, two when
    not (the review judged 6 of its 50 groups one business at two or more streets; the
    refinement agrees with the review on 37 of 50, option B on 43). The same street written two ways is one company
    (units, floors, building names and PO boxes dropped). Two pages of one office at one
    suite (one office's page and one of its people's) stay one company: the owner's default
    of 2026-12-18 writes no split; the split statement above with that row's id would. Names
    that differ by a word stay apart ("Acme Dental" and "Acme Dental LLC"), and so do towns
    spelled apart ("St. Louis" and "Saint Louis"). A domain that passes 3 names between the
    daily refreshes can still key a nameless or no-place row for up to a day.
  - A row that leaves a base by the single-key paths (its key split, or now an ns1 key) gives
    up its street records without that base's lock; its marked rows are queued and the
    sweep repairs any stale mark within about 5 minutes (no duplicate pays meanwhile).
  - A street can still pay twice through a yield: a street's own row that handed its street
    to the company with no street (one street live, K held by a worked row with no street) is
    that company's duplicate, and when that company splits again (a second street goes
    live), the street's next claim may go to another row, which pays again. Option B's model
    counts it in 16 of 20,000 random runs of 30 events and 3 of 20,000 of 12 (open since the
    review of 2026-12-19); the model of record, with websites, counts a street paid twice
    through the yield alone in 29 of 20,000 runs of 30 events and 5 of 20,000 of 12, and a street paid twice in other ways
    too (the website refinement above: never a duplicate paying, and payments in all fewer).
  - Branches of one website in one town (one company now), rows with no street beside two or
    more companies (the company with no street even on one of their websites), a company's own
    row parked after a failed office step (it no longer joins its streets until retried), one
    office written two ways by two sources, and C7's one answer per search for a name, city
    and state: "Open owner decisions" in the deploy section.
- **Tests** (local database only, 164 applied, under the shared lock): `scripts/test-company-records.mjs`
  (made-up `KRTEST_` clients; the key, its lists and their cache, the settings and the
  sheet's sentences, the bulk write limit, 164 run twice and its checks, C7's rules and
  statements, the recompile's rules (R1 C8's paid columns, R2 an input of the "Duplicate
  of" column never taken away), and the statements and file map in this file's C6 and C7
  sections, each statement in a rolled-back transaction; B1 to B7, the street rule with no
  database: the street key's table and pairs on made-up streets (with the review of
  2026-12-19's spellings: U.S., county and state routes, PO boxes and placeholders, Sainte,
  a road's "#", the long unit words, a lone number part, "Fl 2"), the record keys and their
  range, C7's keys byte for byte against a golden of d8c0fbb with a street in every input,
  who may import the module, every case of the decision (with the review's: an adopter in
  error not marked under a street it lost, an unsure row keeping its street's record, K's
  holder parked in error with its office cell not done) and each refusal's message, the
  look after a claim and the sweep's, the model's random interleaved passes ported (20,000
  scenarios in each read; harsher settings, office steps failing, rows with no city or
  state, both together, a street paid twice counted; the read as `BASE_ROW_MARK` computes
  it, and the worker's two rules of NF1 left out to show a duplicate paying without them;
  since the website refinement the model of record's runs, websites "", x and y, changing and
  made shared, with no websites option B's, and its mechanisms taken out one at a time to show
  a property breaking), the backfill's plan as a fixed point on 30,000 bases with websites
  (a done own row first), and the review sample's 50 shapes, made up with their websites: 37
  of 50 (option B 43), the 13 differences pinned, each replayed through the claim's
  decision in the model's simulator; B8 the website (`siteKeyOf`: what is cleaned, what is
  none, the lists not loaded, an s1 row's site its key's) and C7's deleted holder's answers
  going with the record of the company it searched for (NF2);
  C12t the street claim's error paths on a made-up pool: a base that keeps changing read
  again 4 times then the error, every client handed back, a lock timeout not read again);
  `test-pipeline-v2.mjs` C12 (switched off and on, the same street a duplicate and another
  street a company of its own, two rows at once, a row with no street and a street row at
  once 20 times, the gate with no paid call of any kind, saved answers kept with stale
  hashes, forcing, failing closed (a column with no street input, a base lock held over
  5 s), the column first, no column no gate, every takeover with the duplicate worked first,
  a takeover whose new own row fails too with neither row queued again, rules 2 and 4
  (marked under K or the street's record), splits widened to the street records, listing,
  the outcome; C12k to C12m the street rule's own cases: adoption, K added for the street's
  own row, a second street splitting the company with no street off and one street merging
  it back, a yield, a row unsure while K's holder is worked, checked again through
  `recheck_at` and the sweep; C12n to C12r the review's: a rule-4 row's passing mark under a
  street's record never keeping that street live (C12n2, NF1: its mark written beside its
  office cell in its first pass and never counted, given up when its office step fails so
  that a parked row with no city keeps no street live, given up before its new office
  cell is written when it gets a place; a placed row's mark kept when its office step
  fails), a claim that changed nothing queueing no
  other duplicate while its own row is worked (a new duplicate's fresh mark counted), the
  sweep's base look moving on through the bases on a client of its own and a failed look
  stopping none of the other repairs, a failed nudge undoing the claim, a marked duplicate
  moved to another street of its town; C12s to C12z the website refinement: a second street
  on one website its duplicate and the note naming it, a third with another website its own
  company, two own rows glued and merged with the contacts following, the glue deleted and
  the company split by the sweep, a shared website joining nothing and one made shared
  splitting a company through the sweep, a race of two streets on one website giving one own
  row, the unsure row's reservation, a released street's queued rows keeping it live and
  joined; C13w a company a website joins sharing its own row's answers) and H1 to H3 (the recompile, the street input a free
  change, an input of the "Duplicate of" column never taken away, the backfill run as
  commands on worked rows at one street each, the stamped day read either side of midnight,
  the global state they touch put back) and H5 (`--kinds=companies` run again for the street
  input); `test-duplicate-backfill.mjs` (made-up `DBFTEST_` clients, F0 to F9, about 22 s:
  the review file and verdicts under the street rule (a client's lines only, each with its
  line's company and street key), the plan's own cases (a deleted holder's record taken over
  with its answers, a base or key left whole while a row the scan can't judge holds its
  record or would get it, the no-place rows' own row a done one, a row with no city or
  state whose office cell is not done left to the live step), the review sample's shapes
  made up (one street joined by a row with no street, the company with no street at two
  streets, a failing row at another street, one suite of one website's two pages, eight rows
  behind a building's name, a row with no city or state; 3 risky merges), the dry run's
  lines, the refusals (a file drawn before the street rule, no `company_records_street`, no
  street input, the bulk write limit, the verdicts of other clients and of rows changed
  since), `--apply` with row splits equal to the live step (every row decided again by
  `decideBase` and by the live claim itself, the catch-up writing nothing), the base locks
  (waited for, ascending, a base changed since the scan left; F8: `writeMarks` under a held
  base lock, past the retries, a page at a time, no relist inside a page, which waits 15 s
  on purpose), marks decided again (12-16's marks re-marked keeping their `was`, or queued; a
  row the live step marked first), F9 (a stopped run put right by the listing check, a
  deleted own row's answers taken over with its street record and its ns1 key, the base
  read leaving a rule-4 row's mark out, a rule-4 mark not written once the row's office
  step has failed since the scan, the verdicts against the rows as they are now) and
  `--undo`; F10 the website refinement: the plan, the dry run's lines and the listing check's
  count, the review file's company_streets, company_websites and new stratum, a reviewer's "all
  different" giving row splits, `--apply` equal to the live step, a shared website's streets
  kept apart, the out-of-step row relisted, `--undo`); `test-companies.mjs` (the listing key, the settings read-only and kept by a
  save, the chip and its hover), `test-people.mjs`, `test-clay.mjs` (P9b, P9g), `test-fit.mjs`
  (the pickers) and `test-client-runs.mjs` (the outcome's group). The worker's 60-second
  block checks in `test-found-emails.mjs`, `test-upload-enrich.mjs` and
  `test-rate-limit-retry.mjs` include the sweep. Contacts following the own row (stage 10):
  `test-company-records.mjs` C12s (the move in SQL: under the own row and back exactly, a
  second call changing nothing, the counts and the freed listing key, `projectContact`,
  promotion, a mark not settled, a found row deleted, a contact written while its found
  row's mark is written in another transaction (it waits for the row's lock) ending under
  the own row, and a takeover projected out of order: the duplicate first, then the new own
  row, which takes its contacts) and `test-pipeline-v2.mjs` C12h, C12j (a person found under
  a duplicate listed and promoted under its own row, back after a split, never deleted with
  an own row deleted through the route) and H2/H3 (the dry run's counts, `--apply` moving
  the marked rows' contacts, `--undo` putting every one back); `test-client-runs.mjs` (a
  run's general emails counted by the row they were found under; P2, a company marked a
  duplicate during its people run still buys one person); `test-clay.mjs` P11i (run 2's
  rounds at a marked company and at its own row both settle found); `test-linkedin.mjs`
  (a contact listed under another row still takes room at the company it was found at).

### The 3-month general email rule (C7, migration 164, 2026-12-17)

The client's rule: a company's general email is not searched again for 90 days after a
search, even when nothing came back. Every general email search of a Companies (pipeline)
row that a provider answers (C#31 `email_extraction_claygent`, C#32
`email_extraction_claygent_2`) is recorded against the company in `enrich_search_ledger`
(kind `general_email`, keyed `(client_tag, key)` by `ledgerKeyOf`: the company key of
"Duplicate rows" above, else the row's own `r1|<row key>|<ST>|<city>|<site>`), **always**,
whatever the days or the duplicates switch. Within the days a row takes the recorded answer
instead of searching. The rule is `scripts/lib/enrich/search-ledger.mjs`, its words
`search-ledger-words.mjs`. C#24 (the website search) is not part of it.

- **What is recorded:** only a real provider answer (`ai_web` done, with a model; an "N/A"
  counts). "Empty prompt", errors, cap waits and skips are not. A shared-memory hit on C#31
  or C#32 is recorded too, dated at the memory row's `created_at` (the payer's search); a
  payer of the same client is named, another client's row never is (the answer then names
  this row, `memory: true`). Each column keeps one answer: `{status, value, display, at,
  found, emails, row_id}` (`found`: C#34's regex finds an address in its
  `company_emails_found`), with `memory` and `nothing_since` when they apply, and
  `searched_by` on an answer C6's claim gave to the row that took a deleted row's company
  over (item 4). `searched_at` is the newest search of either column; `reuses` counts the
  takings.
- **The merge** (one statement, `LEDGER_UPSERT`, the live path's and the seed's): a newer
  answer replaces an older one and dates never move back; within the days a nothing-found
  answer never replaces a found one (the found one stays, `nothing_since` notes the later
  search). An entry the merge leaves as it was is not written.
- **In the engine** (`generalSearchPass`: after C6's gate, the inputs and the hash; before
  the cell cache, shared memory and every spend gate; in-memory rows never read or write the
  record):
  1. *A search asked for on purpose* (Re-run this cell, Re-run this column: `run_force`
     names the column) on a done, empty or skipped cell searches, and the date moves
     ("Searched again on request."). Re-run row (`'*'`) and a retry of an error, waiting or
     running cell read the record like any pass. No force gets a duplicate past C6's gate.
  2. *The row's own saved answer with the same hash keeps counting, inside the days and after
     them* (the review's fix b): Run all, a free column's re-run, Re-run row, a C6 takeover and
     the backfill's `--undo` never turn it into a paid search because the days passed, and its
     record is not even read. So the run route's "unchanged paid answers are reused" still holds.
  3. Otherwise the record is read, once a pass for both columns. C#31 takes the recorded C#31
     answer; with none it steps aside when C#32 has one (skipped, "Not searched: this company's
     general email was searched on 2026-12-01 by the second email search (row 48211). It can be
     searched again from 2027-03-01.", read as empty), and C#32 then takes that. C#32 takes the
     recorded C#32 answer, else a C#31 answer that found an address; it searches when the
     recorded C#31 found nothing and no C#32 answer is inside the days.
  4. **Another row's answer is taken only while the duplicate check is on for the client**
     (`company_duplicates`, the review's fix c): until the owner has reviewed the key and
     switched it on, nothing is copied between rows, though every search is recorded. Nor is
     the answer of a row a reviewer took out of the company (fix d), by either search. And
     only **within one company** (C6's street rule, option B): another row's answer is taken
     only when both rows have the same C6 own row (`OWN_ROWS`, `OWN_ROWS_SQL` in
     `search-ledger-words.mjs`: a row's own row is itself while it holds a company record,
     else the row its mark names, else none). It is read once a pass for the rows not read
     yet, only with the check on and another row's answer in the record; a failed read is an
     error that is retried, unless the saved answer stands. So a new own row after a takeover
     takes its company's answers, a row at another street (another company) searches for
     itself, and a row always takes its own (its inputs changed inside the days). A company
     whose streets a website joins (C6's website refinement) has one own row, which holds all
     its streets' records, so its rows at every street share its answers; a split of it
     (a reviewer's, or the website made shared) gives the split-off rows another own row, and
     they search again, as another company should. With the
     check on, a duplicate never reaches C#31 or C#32, so the record serves the own row's
     repeats, a new own row after a takeover, and the tracking. What it costs, plainly (C7 is
     not re-keyed, this round's decision of 2026-12-19, which the owner may change: "Open
     owner decisions" in the deploy section):
     - *One answer per search for a name, city and state.* The record's key is still the base
       (its keys unchanged), and it keeps one answer per column, so the companies at a name's
       different streets replace each other's answers: a company whose answer was replaced
       searches again, and pays, inside the days, at its next own row after a takeover or a
       re-work with changed inputs (a re-work with unchanged inputs keeps its own saved
       answer). The settings sheet's sentence says so.
     - *A deleted own row's answers are taken.* C6's claim gives them to the row that takes
       its company over (a takeover, a hand-over, or K moved; the single-key ns1 takeover
       too), in the claim's transaction: their `row_id` becomes that row, `searched_by` the
       deleted row (kept through later moves), so that row takes them with no call, as 12-17
       did. The notes name the row that searched, "row 48100, deleted since", and the cell
       panel "by row 48100 (deleted since)". Such an answer is that row's own: kept with the
       check off and after `--undo`, and it leaves the company with that row on a reviewer's
       split. They go with the record of the company the deleted row searched for: with a
       street record it held, the first one taken (a merged company's own row holds several),
       never with K alone when it held a street record too (the re-review's NF2: an adopter's
       K goes to the company with no street once its base has two or more companies, which is
       not the company it searched for; `goneAnswerMoves`, and the backfill's
       `goneAnswersTo`); with K when it held K only.
     - *A deleted own row's answers can be left behind* (NF3, left as it is): when the claim
       drops its street records rather than taking them (no row of that company passes then,
       or the decision drops them beside K going to the company with no street), its answers
       stay with the deleted row, which has no own row, so no one takes them and that
       company's next own row searches again, and pays, inside the days.
     - *A row that gave its company up, or moved, keeps its answers.* A row that stopped
       passing (it gives its record up and holds no record and no mark) or moved to another
       street keeps its answers under its own name, so its former company's next own row does
       not take them and searches again inside the days, at most once per such change (that
       search is then its own).
  5. A taken answer keeps its status, value and display; its value gains `reused_search`
     (`on`, `again_from`, `row`, `found`, `from`, `at`, `key`, `input_hash`, and `memory`),
     and it is saved with `runs` 0 and `input_hash` NULL, so every later pass reads the record
     again. Its note: "Not searched again: this company's general email was searched on
     2026-12-01 (row 48211, nothing found). It can be searched again from 2027-03-01." The
     record's `reuses` rises once each time a taken answer changes, not once a pass. A first
     search that steps aside carries the same kind of marker on its skipped cell
     (`reused_search` `{aside: true, row, from, at, key, input_hash}`). After the days, or at
     0 days, a taken answer or a step-aside whose inputs are unchanged counts as the row's own
     (fix b), while it is still the row's to keep: its own answer always; another row's only
     while the duplicate check is on, under the same key, with the same C6 own row, and not
     from a row a reviewer took out of the company. Otherwise (the check switched off,
     `--undo`, a reviewer's split, the rows no longer one company) it is dropped, and the
     column takes what the record still gives or searches.
  6. Past the days, a row with no answer of its own searches ("Searched again: the last
     search was on 2026-09-01, more than 90 days ago."). A recorded search's note ends
     "General email searched for this company on 2026-12-16. Not searched again before
     2027-03-16."

  Nothing searches again by age alone: past the days a company is searched again when its
  email search is re-run on purpose, or when a row with no answer of its own is worked. A
  later re-check run only has to set `run_force` to the two columns (it should show the
  number of companies and the cost first).
- **Failures:** a record that can't be read makes the cell an error that is retried ("The
  search record could not be read: ..."), unless a saved answer stands (it is kept). A failed
  write leaves the answer standing, its note ending "(not recorded for the 3-month rule:
  ...)". A 42P01 naming `enrich_search_ledger` turns the rule off with one log line ("the
  3-month general email rule is off for now: enrich_search_ledger is missing (migration 164);
  trying again in 5 minutes"); it is tried again every 5 minutes and comes back with no
  restart. Any other missing relation is a cell error.
- **The Outcome** gains "Searched before, nothing found", after "No working website" (it
  reads C#32's `reused_search` when C#32 has a value, else C#31's, and needs `found` false, so
  a taken answer that found an address still reaches "General emails sent to checks"), in
  `COMPANY_OUTCOMES`; the run pages file it under "we already had it".
- **Tracking:** the Clay cell panel of C#31, C#32 and the Outcome of a Companies row shows the
  record's line, read at display time by the cell route (`general_search`, under a savepoint,
  behind a cached `to_regclass`): "General email last searched on Dec 1, 2026 by row 48211:
  nothing found. Not searched again before Mar 1, 2027." ("... by row 48100 (deleted since)
  ..." for an answer the claim gave to the row that took a deleted row's company over; "No
  general email search recorded for this company yet." with none). It covers unlisted rows
  and the searches the seed filled in. The Companies tab shows "General email searched Dec 1,
  2026" under each listed company (`listCompanies`, one extra read a page,
  `src/lib/enrich/search-ledger.ts`) and the chip "Searched before, nothing found". The
  screens key a row exactly as the worker does (its cells, the worker's lists and splits).
  For a client on the duplicate check the panel's line and the Companies tab's date read
  only the answers the row's own company may take, as the worker takes them
  (`answersForRow`: its own, and those of rows with the same C6 own row not taken out by a
  reviewer, the own rows read with `OWN_ROWS_SQL`, one statement, only when the record holds
  another row's answer), so another street's company's search never shows as this one's
  (with none left: "No general email search recorded for this company yet."); with the check
  off they read the whole record.
- **The setting** `company_pipeline.general_search_days` (a whole number from 0 to 3650,
  default 90; anything else reads 90), read by the worker within 30 s, no deploy. 0 is the off
  switch: no column is skipped, and every search is still recorded. It doesn't touch
  `memory_days`. The settings sheet shows it read-only.
- **The seed** (`scripts/seed-search-ledger.mjs`, its rules in `ledger-seed.mjs`; exit 0
  done, 2 refused or stopped, 1 failed) fills the record from the searches made before the
  worker recorded them. `node --env-file=.env.local scripts/seed-search-ledger.mjs
  [--client=ABC,XYZ] [--verbose]` is the dry run (read-only, the shared sites counted in
  memory): how many company rows were searched since when, and how many companies it would
  record. `--apply` refuses until the worker running lists `general_search`, and at or over
  the bulk write limit (asked again every minute between batches); then it refreshes the
  shared sites, keys every paid C#31 and C#32 answer (done, `runs > 0`, dated at its newest
  answered run; taken answers left out) as the engine does, folds each key's answers oldest
  first with the live merge, and writes 500 a statement with the live statement: an entry the
  worker wrote since keeps its newer answers, and a second run writes nothing. About 128,700
  entries (the design's count, 2026-12-16): run it off-peak.
- **Pruning:** the worker's daily upkeep drops the answers of companies not searched for
  twice the days (at least 180), keeping their dates (`pruneAnswers`).
- **The statements** (TAG and KEY as above):

  ```sql
  -- The rule off (no column is skipped; every search is still recorded; the worker reads it within 30 s):
  UPDATE enrich_settings SET value = jsonb_set(value, '{general_search_days}', '0') WHERE key = 'company_pipeline';
  -- Back at 90 days (or another whole number of days up to 3650):
  UPDATE enrich_settings SET value = jsonb_set(value, '{general_search_days}', '90') WHERE key = 'company_pipeline';
  -- One company's record (KEY: its company key, or its r1 key):
  SELECT searched_at, reuses, answers FROM enrich_search_ledger WHERE kind = 'general_email' AND client_tag = 'TAG' AND key = 'KEY';
  -- The record per client: companies, takings, and companies searched in the last day:
  SELECT client_tag, count(*) AS companies, sum(reuses) AS reuses, count(*) FILTER (WHERE searched_at > now() - interval '1 day') AS searched_last_day FROM enrich_search_ledger WHERE kind = 'general_email' GROUP BY client_tag ORDER BY 2 DESC;
  -- The shared websites' last count (the worker's daily upkeep):
  SELECT value FROM enrich_settings WHERE key = 'shared_sites';
  ```
- **Not built:** the re-check run above; "a new source may run once" (the client's rule
  gives no exception); a `general_searched_at` on `enrich_companies` for unlisted companies
  (a product question: the cell panel has it for every row). "Re-run this column" on C#31 for
  every row still pays for every row: an explicit, audited choice.
- **Tests:** `test-pipeline-v2.mjs` C13 (made-up `PVTEST_S` with the duplicate check off and
  `PVTEST_R` with it on: what is recorded, the key, a row's own answer kept after the days,
  another row's answer only with the check on, taking and stepping aside (a step-aside kept
  after the days too), the reuse count, 0 days, forcing, failures and cap waits, memory hits,
  a missing `enrich_search_ledger`, a held inbox or a duplicate never reading the record, a
  reviewer's split (by hand and by `addCompanySplit`, of a row or a whole company) and the
  check switched off dropping a copied answer, `--undo`'s copied rows, C13q's street rule (one
  record per name, city and state as before; a row at another street searching for itself, a
  row with no street that took its company over taking the answer), C13t (an own row
  deleted: the takeover takes its answers with no call, in the street claim and the
  single-key ns1 claim), C13u (the own rows' read failing: a retryable error, no paid call,
  or the saved answer kept), C13v (the panel's line and the Companies tab's date per company
  with the check on), the cell panel's line through the cell route) and H4 (the seed as a
  command); `test-company-records.mjs` C13 and C13s (the pure rules, a split row's answer
  never taken, the words (the deleted searcher's among them), a record as one row's company
  sees it (`answersForRow`), the merge in SQL, a split row's answers taken out of the
  record, a deleted row's answers given to the row that took its record
  (`moveGoneRowAnswers`), pruning); `test-companies.mjs` D1b and D3b (the date, a missing
  table, the chip); `test-client-runs.mjs` (the outcome's group); `test-held-caps.mjs`
  deletes its record rows.

### C6 and C7: what writes what, the bulk write limit and the deploy order (migration 164)

- **Migration 164** (`supabase/migrations/164_company_records_search_ledger.sql`; the number
  is final, since 162 and 163 went to other work): five small server-only tables, all empty
  (`enrich_company_records`, `enrich_company_duplicates`, `enrich_company_splits`,
  `enrich_search_ledger`, `enrich_shared_sites`; RLS on, no policies, nothing granted to
  anon or authenticated), the nullable `enrich_companies.duplicate_of` and
  `enrich_contacts.moved_from` (stage 10), with a partial index of the moved contacts
  (catalog-only columns, last, each under a 3 s lock wait of its own; the index reads the
  230k-row table once; skipped on a second run, so that takes no lock on `enrich_companies`
  or `enrich_contacts`), and three settings written only when missing
  (`company_pipeline.duplicates` `{enabled: false, tags: []}`, `general_search_days` 90,
  `bulk_write_limit_gib` 118). One transaction (`lock_timeout` 5 s) that ends with a check of
  the end state, or rolls everything back. Its header has the back-out (every moved contact
  put back first).
- **What writes what:**
  - *The engine* (`engine.mjs`, `runRow`), its own writes: the shared memory of paid answers
    (`enrich_memory`) and, for C#31 and C#32 of a saved Companies (pipeline) row, the
    search record (`enrich_search_ledger`: a provider's answer or a memory hit, merged per
    column, and the reuse count when a taken answer changes). Everything else a pass decides
    goes back to the worker as cells and run records; the actions it runs write their own
    tables (the "Duplicate of" step's below).
  - *The "Duplicate of" step* (an action, `company-records.mjs`): `enrich_company_records`
    (claims, takeovers, keys given up; the street rule's records too, its inserts,
    compare-and-sets and drops in one transaction under the base locks),
    `enrich_company_duplicates` (marks, and `recheck_at` on its own while unsure) and
    `enrich_search_ledger` (a record taken from a deleted holder takes that row's recorded
    general email answers to the new holder, in the claim's transaction), and it queues the
    rows a change concerns in `enrich_rows` (never a held or running row: a running one gets
    `recheck_at`; a takeover never queues one in error).
  - *The worker*: the cells a pass worked out are written before the "Duplicate of" claim
    (`hooks.flush`), and a write of a Companies row's office cell first deletes that row's
    mark when the row has no city or state (`enrich_company_duplicates`,
    `giveUpNoPlaceMark`); the projection writes `enrich_companies.duplicate_of`, moves contacts to and
    from the company's own row (`enrich_contacts.company_row_id` and `moved_from`:
    `projectContact`, `followOwnRows`, stage 10) and relists (`relist`, `relistFreedKey`);
    the 60-second block's sweep queues rows (the street rule's base look among them, at most
    5,000 bases a sweep, each after where the last one stopped), clears `recheck_at` and
    drops the marks of deleted rows; the daily upkeep (looked at every 10
    minutes on a pool of its own, never in a draining run; tried again an hour after a
    failure) replaces `enrich_shared_sites` and its `shared_sites` stamp once a day, then
    prunes old answers of `enrich_search_ledger`.
  - *The scripts*, only with `--apply` or `--undo`: the recompile (the chosen tables' columns,
    all three unless `--kinds` says otherwise, through `ensurePipelineKinds`, which
    `ensurePipelineTables` is with all three; no cell), the seed (`enrich_shared_sites`,
    `enrich_search_ledger`), the backfill (`enrich_shared_sites`, `enrich_company_splits`,
    `enrich_search_ledger` (a row its verdicts take out of a company leaves the company's
    record; a deleted holder's answers go to the row its claims give the record,
    `moveGoneRowAnswers`), `enrich_company_records` (each base's records under its base
    lock), the switch with an audit row, two cells of each marked row,
    `enrich_company_duplicates`, `enrich_companies.duplicate_of`, the marked rows' contacts
    (`enrich_contacts.company_row_id` and `moved_from`) and listings, the listing of any
    Companies row of the clients in scope that is out of step with its contacts or its mark,
    not only the rows it touched (`repairListing`, through `relist` and `relistFreedKey`;
    never a row queued or being worked), and queued rows). Their dry runs write nothing.
  - *The web* writes none of these tables: the cell route and the Companies tab read the
    record (a savepoint, a cached `to_regclass`) and, for a client on the duplicate check,
    the rows' C6 own rows (`enrich_company_records` and `enrich_company_duplicates`, one
    statement, `OWN_ROWS_SQL`), and the settings sheet's saves keep the three settings as
    stored. The Clay section's row delete puts the contacts a deleted own row lists for its
    duplicates back under them first (`enrich_contacts`, stage 10).
- **The bulk write limit** (the review's fix e, `scripts/lib/enrich/headroom.mjs`): every
  write the three scripts offer (the recompile's, the seed's and the backfill's `--apply`,
  and the backfill's `--undo`) refuses to start while `pg_database_size` plus the files in
  `pg_wal` (`pg_ls_waldir()`) is at or over `company_pipeline.bulk_write_limit_gib` (118 as
  seeded, 1 to 100,000), printing the numbers; a size it can't read refuses too. The seed's and
  the backfill's `--apply` ask again every minute between batches and stop there. The dry runs
  always work. 118 is the line agreed with the database session on 2026-12-17, once the disk
  had grown to 135 GB (production read 81.22 GiB, 79.22 database + 2.00 WAL, on 2026-12-16 at
  23:20 UTC: over the 78 first seeded). Another line is a settings write with its own go (the
  statement below).
- **The worker check** (`scripts/lib/enrich/worker-check.mjs`): the scripts' writes refuse
  until every worker seen in the last 2 minutes (and not stopping) lists the capability they
  need (`company_records`, `general_search` and `company_records_street`, the street rule,
  for the recompile and the backfill, `company_records_site` too for the backfill (the
  website refinement: it plans streets a website joins as one company), and `facebook_emails`
  too for the recompile, which adds C8's Facebook steps; `general_search` for the seed); a
  worker that can't be seen counts as no. The recompile asks in the order `company_records`, `general_search`, `facebook_emails`,
  `company_records_street` and names only the first one missing.
- **The recompile** (`scripts/recompile-pipeline-tables.mjs`, its rules in
  `scripts/lib/enrich/recompile.mjs`; exit 0 done, 2 refused or stopped, 1 failed): a table
  is recompiled only when a pull brings it up to date (a Maps delivery never recompiles a
  table that is ready), so most Companies tables (235 of 239 on 2026-12-16) would never get
  the "Duplicate of" column or the Outcome's two lines without it, nor, since C8
  (2026-12-18), its six Facebook columns and the Outcome's four Facebook lines. `node
  --env-file=.env.local scripts/recompile-pipeline-tables.mjs [--kinds=companies]
  [--client=ABC,XYZ] [--except=ABC] [--verbose]` is the dry run: each client's three pipeline
  tables compiled in memory (`compilePipelineTables`, `ensurePipelineTables`' read-only half)
  and every column compared as the upsert compares them (`diffTemplateColumns`), in read-only
  transactions. It stops, writing nothing, when a column that is not free would change its
  action, config, inputs, kind, run condition or phase (its hash: saved answers would be paid
  for again), when a new paid column would be added (but C8's three Facebook paid columns,
  each added behind `facebook_emails`: `RECOMPILE_NEW_PAID`), when a column would be removed
  with its cells, when the "Duplicate of" column would lose an input it has ("Stopped: the
  input street of duplicate_of (Companies) would be taken away ...": `KEPT_INPUTS`, the
  review's D2; without its street input every row of a client on the check fails closed.
  It guards this code and later templates: a recompile from a clone older than the street
  rule has no such refusal, so the check goes off before one, the off switches below), or
  when a formula other than the Outcome's would change; free steps' changes (an input added
  or changed among them) and cosmetic ones are listed. `--apply` plans the same, then one
  transaction a client under its pipeline-tables lock, planned again under the lock, then
  `ensurePipelineTables()`. Rows are
  not worked again and no cell is touched: each row's next pass reuses its saved answers. A
  client already current is not written. `--kinds=companies[,inboxes,people]` (`inboxes` is the
  General table; all three when it is not given, the command as it was) limits all of it to
  those tables: only their columns are planned, refused and written (`ensurePipelineKinds` in
  `templates.mjs`, which `ensurePipelineTables` is with all three), under the same lock with
  the plan made again under it, and behind the same worker check and bulk write limit. A
  refusal in a kind left out never stops the run: the dry run (and `--apply`'s plan) prints
  one line for each such kind, what it would have refused in its tables or that it would
  refuse none, and `--apply` leaves those tables exactly as they are (their note, columns and
  cells). A client whose chosen tables are current is not written. `test-pipeline-v2.mjs` H5
  runs it as a command on a made-up client (`PVTEST_KINDS`) whose People table lags two paid
  steps' run conditions: a run of all three refused, `--kinds=companies` planning and writing
  the Companies table alone with the People and General tables byte for byte as they were
  (table rows, columns, rows, cells, input hashes, counters), the guards kept, and a second
  run writing nothing. The street rule's street input on the "Duplicate of" column (option B)
  is a free step's change: in a table that has the column from an earlier run, the dry run
  lists `companies.duplicate_of (inputs, description)` among the free steps' changes and
  refuses nothing, and `--apply` writes it with no cell touched (H1 for all three kinds, H5
  for `--kinds=companies`); a compile that would take an input of it away is refused (H1,
  with a made-up input that this code's template lacks).
- **The People tables' lag** (production's dry run, read only, 2026-12-18): the recompile of
  all three tables stopped (exit 2) for every client. In 233 People (pipeline) tables ten paid
  steps would change their run condition (`reoon_validation`, `enrichly_validation`,
  `find_work_email_findymail`, `find_work_email_prospeo`, `find_work_email_anymail_finder`,
  `validate_email_anymail_finder_find_work_email`, `find_work_email_from_linkedin_url_findymail`,
  `find_work_email_and_enrich_person_from_linkedin_url`,
  `find_work_email_from_linkedin_url_anymail_finder`,
  `validate_email_anymail_finder_from_linkedin`): those tables lag template changes made since
  they were compiled (Clay phase 2's, the uploads' gates and the client term rule's among
  them). The refusal is right: recompiling them would pay again for saved answers. C6/C7
  needs only the Companies tables (the "Duplicate of" column, the Outcome's two lines and
  the Companies tables' free changes), so go 4 runs `--kinds=companies`. The People tables
  keep their old definitions until a pull recompiles them (a pull's `ensurePipelineTables()`
  compiles all three) or a later decision; the recompile's dry run keeps the lag in sight
  (its People line).
- **Open owner decisions** (the review of 2026-12-19 left these to the owner; today's
  behaviour stays until the owner decides; the measures are read-only production reads before
  go 6):
  - *Chains and branches* (the website refinement, 2026-12-19). One website in one town is
    one company, whatever the street: on the 50-group sample it joins 9 groups the judges
    called "all different" (branches or franchise locations of one brand on one website), so
    only the own row gets the paid steps (its general email search, C7, and the listing key
    `domain|STATE|city` were shared anyway, but each branch's own people searches no longer
    run). A client wanting branches worked apart has a reviewer's row split (a verdicts file;
    the review file's first stratum is these companies), or a per-client switch, not designed.
  - *Rows with no street beside two or more companies* (D6, variant a as built). Such a row
    is the company with no street even when its website is one of those companies' (option
    B's rule, read per company), so it pays once more for that town; joining it to the
    company of its website (variant b) needs a website alias record and about twice the
    no-street half of the decision. At most 115 bases had passing rows with no street beside
    two or more live streets before the refinement, fewer after it.
  - *A joined company's own row parked after a failed office step* (B2). It reads as a row
    with no street until a person retries it, so its website no longer joins its company's
    streets and the company may split: a row of a split part may then pay, as option B
    accepts for an own row in error.
  - *The re-measure before go 6* (the website refinement's exact effect: option B's 6,284
    extra companies, of which at most 4,773 share a website with another street of their
    base): one paged read-only run, keyed with `keyLists` (the shared sites included), the
    website `siteKeyOf(domain_input, lists)` only, the components over each base's live
    streets; it reads every Companies row (137 pages, about 29 minutes on 2026-12-19: not a
    light statement), so it runs only with the owner's go, when the database is off its IOPS
    cap.
  - *Two street companies of one website in one town* (CC1): settled by the website
    refinement (they are one company now). What follows is the cost option B had. The listing key is unchanged
    (`domain|STATE|city`, one listed row a key), so of a name's street companies in one town
    that share a website only one can be listed: each other one shows "Listed under another
    row" and its contacts are never promoted, yet it is an own row and pays every paid step
    the database checks don't stop (and C7 gives it none of the others' recorded answers).
    Rows with no street, as Clay adds bring, usually on the same website, form the company
    with no street in such a town and fare the same. On the 50-group sample of 2026-12-18,
    35 of the 67 street companies in the 20 groups with two or more live streets share their
    website with another street company of their base (in 13 groups). To measure: per client,
    the planned own rows (the backfill's dry run's plan) whose listing key equals another
    planned own row's, and the paid steps such a row runs. The choices: list by street, keep
    the rows of one website at one name and town one company, or accept the cost.
  - *One office written two ways by two sources* (CC6). Google Maps' street
    (`address_info.address`) and AI Ark's (its own text) may write one office differently (a
    building's name, a second line with no comma), giving two street keys: two companies, both
    paid, where the rule of 12-16 merged them. No sample group has both a Maps and an AI Ark
    street (104 of the sample's 118 Maps rows and 3 of its 4 AI Ark rows have one), so it was
    never measured. To measure: the bases with rows from both Google Maps and AI Ark or
    LinkedIn whose street keys (not empty) differ, and a dozen of them by shape.
  - *C7's record per name, city and state* (D4). Not re-keyed (this round's decision): one
    answer per search a base, so the companies at a name's different streets replace each
    other's answers, and the one replaced searches again, and pays, inside the days (C7's
    item 4). A record per company (the street record's key) would need every record
    re-keyed.
- **Deploy order** (each step with a go; nothing in it pays for anything by itself). The
  street rule (option B, 2026-12-18) is folded into 12-17's gos: it adds no migration and
  keeps C7's keys, so 164 and the seed are not run again for it, and what is left runs in
  this order, the worker before the push and the push before the recompile. It sits on main
  after C10, C8 and G4 (2026-12-18, all three deployed): its worker upload ships their worker
  code again, and its recompile adds C8's Facebook columns wherever they are missing (go 4).
  1. **Read-only checks, before any go** (a database session; the statements below). No
     company record, mark, split, `duplicate_of` or moved contact may exist, and the switch
     must read `{enabled: false, tags: []}`: only the backfill's `--apply` and `--verdicts`
     and hand SQL write them, and the switch ships off, so none should exist, but hand SQL
     can't be ruled out. If not, stop: run the current dry run, take marks and records
     written under the rule of 12-16 back with `--undo` (it keeps splits), and review any
     split by hand (a split re-keys those rows' C7 records). Then how many Companies tables
     have the "Duplicate of" column and its street input (whether go 4 ran), and the size
     against the bulk write limit (under 118 GiB).
  2. **Before the push:** the quick gate (every suite under the shared lock, `npx tsc
     --noEmit`, eslint on the changed files, `next build`, and a scan of the added lines for
     client tags, names, addresses and websites, and anything key-shaped).
  3. **Go 1: migration 164** in the SQL editor, before the worker upload and the push: the new
     web and the new worker both read `enrich_companies.duplicate_of` (the people panel's counts,
     Clay run 2's companies, fit's pickers) and write `enrich_contacts.moved_from` (the worker's
     projections, the Clay section's row delete). If a 3 s lock wait on `enrich_companies` or
     `enrich_contacts` times out, nothing changed: run it again at a quiet moment (it is
     idempotent). The street rule needs nothing more: its records use 164's tables as they are.
  4. **Go 2: the enrich-worker upload**, from a clean clone of the final commit (`railway up
     --service enrich-worker`, see "Clay tab and AI Ark tab"), once no Clay pull, count or add
     is mid-page (`SELECT count(*) FROM clay_runs WHERE claim_token IS NOT NULL AND
     claimed_at > now() - interval '10 minutes';` reads 0, as for C10's uploads). Its
     heartbeat must list `company_records`, `general_search`, `company_records_street` and
     `company_records_site` (the website refinement; the statement below), and still C8's
     `facebook_emails` (go 4's recompile waits for it too) and C10's `clay_count` and `clay_add`.
     From then every paid general email search is recorded, and for 90 days a row takes its
     own recorded answer instead of searching again (its inputs changed); nothing is copied
     between rows and no row is marked while the duplicate check is off (the column is
     skipped, so the street rule changes nothing yet, and C7's filter, an answer shared
     only within one own row, acts only for clients on the check). On its first start the
     daily upkeep finds no stamp and counts the shared sites once (it reads all of
     `enrich_companies`). To start the skip only at go 6, set `general_search_days` to 0
     before this upload (recording continues) and back to 90 at go 6. An older worker that
     meets the new column treats its unknown switch as off and skips it; one without
     `company_records_street` would run the rule of 12-16 once the check is on, which is why
     the recompile and the backfill wait for every worker to list it, and one without
     `company_records_site` would take a company of two or more streets apart again and pay,
     which is why the backfill waits for that too; once go 6 has switched the check on, the
     check goes off before an older worker runs (the off switches below).
  5. **Go 3: the push to main.** The web deploys by itself: the chip "Duplicate (same name,
     town and street or website)", the date, the cell panel's line, the settings sentences and the run
     pages' words; and from then a pull compiles the "Duplicate of" column with its street
     input. It comes before the recompile, so an older web's pull can't compile the input
     away again; for the same reason, once the check is on, a revert of this push waits for
     the check to be off (the off switches below).
  6. **The bulk write limit,** a check: 164 seeds 118 GiB (the line agreed for the 135 GB
     disk, see above). Read the size (the statement below) before gos 4 to 6, which refuse at
     or over the limit; another line is a settings write with its own go.
  7. **Go 4: the recompile.** Its first run, or its second for the street rule. With
     `--kinds=companies` (the People tables' lag, above): the dry run must report no paid step
     changing in the Companies tables (it refuses otherwise); "Duplicate of" is listed as a
     column added in a table that never had it, or as `companies.duplicate_of (inputs,
     description)` among the free steps' changes in one that has it from the first run (its
     street input and the street rule's description); its People line shows the lag, which
     this go leaves as it is. A Companies table compiled before C8 and not recompiled since
     (C8's go 5 recompiles only its pilot's; a pull, a table it brings up to date) also lists
     C8's six Facebook columns as added (`facebook_link`, `facebook_search`, `facebook_page`,
     `facebook_page_contact`, `facebook_email`, `facebook_email_write_to`: the three paid ones
     behind `facebook_emails`, so nothing is refused) and the Outcome's four Facebook lines in
     its formula change. Then `--apply --kinds=companies` (it waits for every worker to list
     `facebook_emails` too): about 240 clients, minutes, one transaction a client. It adds the
     "Duplicate of" column (switched off) or its street input, the Outcome's two lines and the
     Companies tables' free changes (the `clay_id` and `clay_run` columns, the `office` and
     `rule_match` definitions), and in those tables C8's six columns and four lines, switched
     off for every client not on `facebook_emails` (no AnyAPI call: "Switched off:
     facebook_emails" on a row's next pass); the General and People tables are not written. No
     cell is touched and no row is queued: each row reads its street on its next pass. Then
     the read-only count again: `with_street` must equal `tables`.
  8. **Go 5: the seed,** the dry run, then `--apply` off-peak. Run once, before the street
     rule; not run again for it (C7's keys are unchanged, so the seeded records stay valid).
  9. **The backfill's dry run** with `--review-out=<a path outside the repo>` and no
     `--verdicts`: the counts (the contacts that will move to their own rows among them) and
     the 55 companies. Expect "Already marked: 0", 0 to replace and 0 to drop, "Marked before
     but not a duplicate now" 0, 0 rows left by the self-check, few bases or keys left whole
     for a row being worked (the catch-up and the rerun plan them), and plausible counts of
     streets, street companies, rows with no street joined to their one company, companies
     with no street, and companies of two or more streets joined by a website (against the
     re-measure above); a listing check count (the rows `--apply` relists though it marks
     none of them: the re-review's NF4) small enough to accept, else look at those rows before
     go 6; spot-check a few companies in the file, the "streets joined by a website" stratum
     first. The owner reviews them only if
     they want verdicts on the street rule's companies (a verdict on each line). Question 1
     is answered (2026-12-17: the contacts move; stage 10 is built). The open owner
     decisions above are measured before go 6.
  10. **Go 6: the backfill's `--apply`**, first with `--client=<one small client>`, then for
      all, **without** the review file of 2026-12-18 (drawn before the street rule, it is
      refused anyway); `--verdicts=<file>` only with a new file the owner reviewed. The one
      same-street pair the review judged two companies stays one company (the owner's
      default of 2026-12-18); the split statement in "Duplicate rows" with that row's id
      would split it. It refuses unless every worker lists `company_records_street` and
      `company_records_site`, every Companies table's "Duplicate of" has its street input,
      and the database is under the limit. Then the shared sites, the splits, the claims under the base locks, the switch
      on for the clients (an audit row), 35 s, the marks, the marked rows' contacts moved
      under their own rows, the relists, a catch-up pass and the listing check. Run it again
      about an hour later, and after any run that stopped or failed part way (it goes on from
      what was written and puts the listings right). Nothing needs a pause meanwhile. People
      runs and client runs count a person by the row it was found under, so a company marked
      during its run buys no one more. And the Companies tables' inflows (pulls, client runs'
      company stages, scraper cards, Maps deliveries, Clay adds) keep their live claims: a
      row they insert has no summary until its first pass ends, so the scan can't see it,
      and a base or key whose record such a row (or a queued or running one) holds, or that
      would go to a running row, is left whole to the live step (the dry run's "Left to the
      live step" line counts them; the review's C-01 and CC3); the rerun an hour later plans
      those bases once their rows are done.
  11. **The next day:** the counts below and in the two sections above (the records by kind:
      bare K against street records), one client's "Duplicate (same name, town and street or website)"
      chips and their cells' street notes, its "Searched before, nothing found" chip, and C7's
      taken answers only within one own row (the statement below, for that client: it reads
      the client's Companies table's two search columns through `enrich_cells_filter_idx`,
      under `SET LOCAL statement_timeout`, never `enrich_cells` by value; expect `not_same` 0,
      or only rows not worked since their company changed, each of which drops or takes again
      its answer on its next pass).

  **Off switches:** the duplicate check off for a client or for all (the statements in
  "Duplicate rows"), which the worker reads within 30 s, so no row is gated from its next
  pass; then `--undo` (with `--client` for one) to put the marked rows' outcomes, listings and
  contacts back and drop the records (street records too). No migration to back out and no
  seed to run again. ⚠ `--undo` is under the bulk write limit too: over it, the switch is off
  but the marked rows stay unlisted (their contacts listed under their own rows) until each
  is worked again or the limit is raised and `--undo` runs. The 3-month rule:
  `general_search_days` 0 (recording continues).

  ⚠ **Older code once go 6 has switched the check on** (the review's D2 and CC2). Switch the
  duplicate check off for every client (the statement in "Duplicate rows") and wait 30 s
  before any of these, and keep it off until this code is back:
  - a revert of the push (the reverted web's pulls compile "Duplicate of" without its street
    input);
  - any recompile from a clone older than the street rule, C8's and C10's own clones among
    them (it takes the street input away; this code's recompile refuses to);
  - an enrich-worker from a commit older than the street rule (a Railway rollback, or an
    upload from an older clone): it runs the rule of 12-16, whose claim reads only the bare
    key and gives up the street records its own rows hold, so a street's company is later
    claimed by another of its rows, which pays again.

  With the check off no row is gated (a duplicate worked meanwhile pays as before C6). Once
  this code is back (every worker listing `company_records_street`, `with_street` equal to
  `tables`): the backfill's dry run, then `--apply`, which plans every base again as the rule
  has it (its records, and the marks of the rows worked meanwhile) and switches the check
  back on with an audit row (not the switch statement alone). If the input was taken away
  while the check was on, a column without it fails closed: every pass of the client's rows
  ends in error, a row is parked in error after its third try, its paid steps not run, and
  once the input is back the sweep's takeovers of the own rows parked so would pay their
  companies' chains again. Then leave the check on, put the input back at once (this code's
  recompile, go 4's `--apply --kinds=companies`, or the push again), and queue the parked
  rows right away (the statement below): queued, an own row is no longer parked in error, so
  no duplicate takes its company over, and every row is checked again behind the gate.

  ```sql
  -- Before any go of the street rule: nothing written yet (all 0), the switch {enabled: false, tags: []}:
  SELECT (SELECT count(*) FROM enrich_company_records) AS records, (SELECT count(*) FROM enrich_company_duplicates) AS marks, (SELECT count(*) FROM enrich_company_splits) AS splits, (SELECT count(*) FROM enrich_companies WHERE duplicate_of IS NOT NULL) AS dup_of, (SELECT count(*) FROM enrich_contacts WHERE moved_from IS NOT NULL) AS moved, (SELECT value->'duplicates' FROM enrich_settings WHERE key = 'company_pipeline') AS switch;
  -- The Companies tables, those with the "Duplicate of" column (go 4 ran for them) and those whose column has the street input (after go 4 for the street rule, with_street = tables):
  SELECT count(*) AS tables, count(c.table_id) AS with_column, count(*) FILTER (WHERE c.inputs ? 'street') AS with_street FROM enrich_tables t LEFT JOIN enrich_columns c ON c.table_id = t.id AND c.key = 'duplicate_of' WHERE t.template = 'companies_v2';
  -- The workers seen in the last 2 minutes, and whether each lists the four capabilities (the recompile refuses until every one lists all four, the backfill all but facebook_emails, the seed general_search):
  SELECT id, last_seen, info->'capabilities' ? 'company_records' AS company_records, info->'capabilities' ? 'general_search' AS general_search, info->'capabilities' ? 'company_records_street' AS company_records_street, info->'capabilities' ? 'company_records_site' AS company_records_site, info->'capabilities' ? 'facebook_emails' AS facebook_emails FROM enrich_worker_state WHERE last_seen > now() - interval '2 minutes' ORDER BY last_seen DESC;
  -- What the bulk write limit compares, in GiB:
  SELECT round(pg_database_size(current_database()) / 1024.0 ^ 3, 2) AS db_gib, (SELECT round(coalesce(sum(size), 0) / 1024.0 ^ 3, 2) FROM pg_ls_waldir()) AS wal_gib;
  -- The bulk write limit, in GiB (118 as seeded, the line agreed for the 135 GB disk; another line only with its own go):
  UPDATE enrich_settings SET value = jsonb_set(value, '{bulk_write_limit_gib}', '118') WHERE key = 'company_pipeline';
  -- 164's objects (all true once it is applied):
  SELECT to_regclass('public.enrich_company_records') IS NOT NULL AS records, to_regclass('public.enrich_company_duplicates') IS NOT NULL AS duplicates, to_regclass('public.enrich_company_splits') IS NOT NULL AS splits, to_regclass('public.enrich_search_ledger') IS NOT NULL AS ledger, to_regclass('public.enrich_shared_sites') IS NOT NULL AS shared_sites, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_companies'::regclass AND attname = 'duplicate_of' AND NOT attisdropped) AS duplicate_of, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.enrich_contacts'::regclass AND attname = 'moved_from' AND NOT attisdropped) AS moved_from;
  -- The street input back (with_street = tables, every worker listing company_records_street) after it was taken away with the check on: queue the rows parked in error for it (their "Duplicate of" cell the error naming the street input), so each is checked again behind the gate (the off switches above):
  UPDATE enrich_rows r SET run_status = 'queued', next_run_at = now(), attempts = 0, last_error = NULL, updated_at = now() FROM enrich_cells c WHERE c.table_id = ANY (ARRAY(SELECT t.id FROM enrich_tables t WHERE t.template = 'companies_v2')) AND c.column_key = 'duplicate_of' AND c.status = 'error' AND starts_with(coalesce(c.note, ''), 'The duplicate check needs the street input') AND r.id = c.row_id AND r.run_status = 'error';
  -- The next day (step 11), one client: C7's taken answers (C#31 or C#32 holding a recorded answer, or stepping aside for one) and whether each row and the row it took from have the same C6 own row now (not_same: expected 0, or only rows not worked since their company changed); read-only, one client's two columns through enrich_cells_filter_idx:
  BEGIN READ ONLY; SET LOCAL statement_timeout = '60s'; SELECT count(*) AS taken, count(*) FILTER (WHERE x.took = c.row_id) AS its_own, count(*) FILTER (WHERE x.took <> c.row_id AND o.own = f.own) AS same_own_row, count(*) FILTER (WHERE x.took <> c.row_id AND (o.own IS NULL OR o.own IS DISTINCT FROM f.own)) AS not_same, (array_agg(c.row_id ORDER BY c.row_id) FILTER (WHERE x.took <> c.row_id AND (o.own IS NULL OR o.own IS DISTINCT FROM f.own)))[1:20] AS not_same_rows FROM enrich_cells c CROSS JOIN LATERAL (SELECT (c.value #>> '{reused_search,row}')::bigint AS took) x CROSS JOIN LATERAL (SELECT coalesce((SELECT c.row_id WHERE EXISTS (SELECT 1 FROM enrich_company_records r WHERE r.row_id = c.row_id)), (SELECT d.holder_row_id FROM enrich_company_duplicates d WHERE d.row_id = c.row_id)) AS own) o CROSS JOIN LATERAL (SELECT coalesce((SELECT x.took WHERE EXISTS (SELECT 1 FROM enrich_company_records r WHERE r.row_id = x.took)), (SELECT d.holder_row_id FROM enrich_company_duplicates d WHERE d.row_id = x.took)) AS own) f WHERE c.table_id = ANY (ARRAY(SELECT t.id FROM enrich_tables t WHERE t.client_tag = 'TAG' AND t.template = 'companies_v2')) AND c.column_key IN ('email_extraction_claygent', 'email_extraction_claygent_2') AND c.status IN ('done', 'skipped') AND c.value ? 'reused_search'; ROLLBACK;
  ```

### Facebook emails (C8, migration 167, 2026-12-18)

A company's general email from **its own location's Facebook page**, for the companies the whole email chain found
no address for (for a franchise, the market's own page, not the brand's). Behind the switch `facebook_emails`, which
ships off for every client, and AnyAPI's daily calls, which ship at 0 (no call at all). The push alone spends nothing
and changes no outcome.

- **Which rows run it** (`FACEBOOK_ELIGIBLE`, `scripts/lib/enrich/company-template-v2.mjs`, on all six columns): the
  company passes the client's rules (C#17) and is safe to run (C#13), holds no usable general inbox (T#25) and no
  first general email (C#30's place), is not a duplicate (C6), has a city and a state, and C#36 wrote no address.
  Exactly the rows that would end "No working website", "Searched before, nothing found" or "No general email found".
  Strict mode holds: a failed or waiting C#31, C#32, C#34 or C#36 makes the Facebook columns fail or wait with it.
  Not covered: companies whose found addresses were all rejected later by the General checks (a later build).
- **The six columns, cheapest first** (between `general_email_write_to` and `people_at_company`; actions in
  `scripts/lib/enrich/facebook-actions.mjs`, helpers in `scripts/lib/enrich/facebook.mjs`):
  1. `facebook_link` (Facebook link, free): a page the row already points at: its website on record (a Google Maps
     listing's), the page its website redirects to (C#27's final address), or a link the email searches' page read
     found on the company's own site (recorded in C#31's or C#32's run record as `request.pages.facebook`, only for a
     client on the switch; used only when `siteProblem` finds the site is the business's own and the link names a
     word of the company, or is its only one). Of the two reads, the newest that found links counts, else the newest
     that found none: a later read that failed (a timeout, a 403 on C#32's second read of the site) records `[]` and
     never hides the link an earlier read found. Empty, with what was looked at, when there is none.
     **A page link** (`normFb`): only facebook.com and its `www.`, `m.`, `web.` and `mbasic.` hosts (never
     `developers.`, `graph.`, `business.`); never a share, group, event, photo, login or search link, `about`, `docs`,
     `settings`, `messages`, any `.php` script but `profile.php?id=`, an API version (`/v2.12/plugins/page.php`), a
     name under 5 characters or a number under 6 digits (the `2008` of the `xmlns:fb` namespace). So a site whose only
     Facebook text is a share button or the namespace holds no link, and its search still runs.
  2. `facebook_search` (Facebook page search, AnyAPI `google.search`, at most $0.0009): only with no free link and a
     usable company name; `"<company> <city> <ST> facebook"`, the first 10 results kept. Remembered 90 days
     (`facebook_search_v1`, the query in lower case) for every row and client. No name: its run condition is not met;
     a placeholder ("N/A", "Unknown": `keyName`) or only legal words ("The Company LLC"): the step answers empty and
     sends nothing ("No usable company name ... nothing was sent"), as no result could name it.
  3. `facebook_page` (Facebook page, free): the free link, else the first result that is a Facebook page whose title
     names the company and the city followed by its state; `{url: null, why}` when none passes. **Names the
     company** (`namesCompany`): 60% of its distinctive words, a word counting inside a word written together only
     where that word starts or right after another of the name's words ("ZqxfbShine"), or anywhere in a link's name
     written as one word (never "rose" in "Primrose Zqxfb Florist"); and, when the name has words that name a trade
     (generic words, less those that only say how a business is set up: "Services", "Group", "Solutions",
     "Associates", "Commercial", "Home" and the like, so "Zqxfb Services LLC" still names "Zqxfb Cleaning Co."),
     one of them or a word of its family ("Cleaners" for "Cleaning", "Moving" for "Movers") in the title or the
     link's name: "Johnson Roofing" does not name "Johnson Plumbing", nor "Elite Fitness" "Elite Cleaning", nor
     "Starzqxfb Coffee" "Star Cleaning Services". A page whose name drops the trade word ("Zqxfb Shine" for "Zqxfb
     Shine Cleaning") is passed over unless its link's name carries it. **The city followed by its state**
     (`cityIn`): "Springfield, IL"; never "Springfield Ave", "Springfield, MO", or another town built on the name,
     the word before it in the same part of the text being north, south, east, west, n, s, e, w, new, port, fort, ft,
     mount, mt, lake, upper, lower or old ("West Springfield, MA", "South Portland, ME", "North Las Vegas"), unless the
     row's own city starts with it ("100 Main St S, Springfield" still counts: the comma ends the street). A state
     outside the US is matched as written, and a Canadian province or territory or an Australian state also as its
     code or its name ("Vancouver, BC" and "Vancouver, British Columbia" are a BC row's city; "Vancouver, WA" is not).
  4. `facebook_page_contact` (Facebook page contact, AnyAPI `facebook.page_contact`, at most $0.0012): that one
     page's email, phone, website, address and category. Facebook's "no such page" and AnyAPI's refusal of a link
     (400 `provider_rejected_request`) cost nothing and are kept like a found page. Remembered a year
     (`facebook_page_contact_v1`, the page key) for every row and client.
  5. `facebook_email` (Facebook email check, free): `no_page`, `no_email`, `rejected` (the page's name does not name
     the company: a listing's or redirect's page need only share a word, a searched or site-linked page must name it
     as step 3 does, trade word included; its address is another place's: a listing's or redirect's page by its
     state, "West Virginia" read as WV, never VA, a searched or site-linked page by its city followed by its state;
     a matching phone passes both; or a company in another city already has the address as its general email, a brand
     or head-office address) or `email`, with the why. **The brand check** reads the finished General rows' contacts
     (`enrich_contacts`) and the General rows a write-to already made for another company row and not yet finished
     (their `row_key` `w:<company row>:<email>`, found through 122's trigram index `enrich_rows_search_trgm`, as their
     search text starts with the address; their city and state cells). A row that already holds the address (its
     contact or its own General row) keeps it. **Known gap:** a write-to makes its General row right after this check,
     in the same pass (the next column, tens of milliseconds). Two locations of one brand whose checks both fall inside
     that moment, worked side by side as in a backlog batch, both accept the address, as they did before. That needs
     both rows to reach this step within those milliseconds of each other, after page reads that take seconds: about
     1 in 100 pairs of a brand's locations in flight at once, far fewer for rows worked minutes apart. A person
     opening the accepted pages (Go 7) sees it.
  6. `facebook_email_write_to` (Facebook email to General): C#36 compiled a second time, reading `facebook_email`
     where C#36 reads C#34, its mapping and inboxes cap C#36's own. One General row, found in `facebook`.
- **The same checks as every general email.** The General row runs the client's own General columns unchanged
  (G#4 the database, G#37 the brand list, G#38, Reoon, Enrichley, the outcome); `projectContact` counts it only when
  Approved or Already in the database, `relist()` lists the company ("Has a general email", found by `facebook`,
  which needs 167), and promotion takes it on its own terms. The Facebook columns write no lead, contact or company
  summary themselves.
- **The Outcome:** four lines right after "General emails sent to checks": "Facebook email sent to checks",
  "Facebook page not this location's", "No email on its Facebook page", "No Facebook page found" (chips on the
  Companies tab; "Found by Facebook page"; Facebook page in the found-by filter; the run pages' found group). A row
  switched off, skipped for the key or not eligible keeps its outcome.
- **Never paid twice:** the shared memory (above), the cell cache, one Idempotency-Key per request (`ohfb1-` and 40
  hex of the sha256 of `<api>|<cap>|<body>`: AnyAPI answers a retry or a second row in flight from the first call,
  409 while it runs, then replayed, for 24 hours), the C6 gate on duplicates, and the run conditions.
- **The switch:** `enrich_settings.facebook_emails` `{enabled, tags}`; no migration, a missing row reads as off. On
  for a client only while its company pulls are on (`flagOn`). Set on the Companies tab's settings sheet ("Facebook
  emails", admin), with audit lines. A save that switches it on or adds a client is refused (400, "Facebook emails
  need migration 167 ...") while `enrich_companies_found_by_check` does not allow `'facebook'` (`facebookFoundByReady`,
  `src/lib/companies/server.ts`); switching it off or taking clients off never is. Never one of the new-client
  sweep's lists: every client is added by hand.
- **The cap:** AnyAPI in `spend_caps.vendor_calls_per_day.anyapi` (the sheet's "AnyAPI" beside the email finders),
  one cap for both APIs, 0 by default: no call, and the rows wait ("No daily cap is set for AnyAPI yet"). One call is
  taken right before each request (a 429 waited out in place takes no second; a row's retry does). What AnyAPI said
  it charged goes to `enrich_spend_daily.anyapi_usd` (no cap; the heartbeat's `spend_today`): its `costUsd` (the cap
  when it gives none), a 5xx's charged amount, nothing for a replay, but for a replay that answers the cell's own
  lost send (a timeout or a reset after AnyAPI ran it, counted by the lost-send guard): AnyAPI billed that send and
  nothing counted it then, so the replay's `costUsd` is counted (the cell's note: "replayed: the lost send's $...
  counted now"; the run record: `lost_send_counted`). Still not counted: a call AnyAPI ran whose answer a proxy's 5xx
  with no payment block replaced (its retry's replay counts $0), and a lost send whose request another row sent next
  (that row's replay counts $0; this row then reads the shared memory). The per-call caps
  (`max_cost_usd` 0.0009 and 0.0012) are constants in `scripts/lib/enrich/anyapi.mjs`, never settings: the worst
  case is the cap times $0.0012 a day.
- **The key:** `ANYAPI_API_KEY`, on the enrich-worker only (an optional key: the heartbeat says whether it is held,
  never its value). Without it the two AnyAPI columns are skipped ("Needs ANYAPI_API_KEY (not held)") and no row
  waits; the waiting sweep queues them again once it is set. AnyAPI receives the company name, city and state, and
  the page link, never a client tag or a row id.
- **Refusals and pauses** (in the worker's memory; a restart clears them; the heartbeat's `anyapi.paused`): a 401 or
  403 pauses every AnyAPI call 60 minutes; a 402, or a 429 that is not a rate limit (a balance, spend-limit, quota,
  credit or billing word in it: never waited out in place), until the next UTC day, the why naming its HTTP status; a
  refusal that no source is within the call's cap pauses that API 15 minutes; an answer that cost more than its cap
  is used and pauses every call until the next UTC day. A paused cell waits with a note that starts "AnyAPI calls are
  paused until HH:MM UTC"; the waiting sweep queues it again only once no pause is in force, and then one call tries
  again while the others wait for its answer. A 409, a 429 past its waits, a 5xx and no answer are errors the row
  tries again (the lost-send guard stops a cell after 2 sends with no answer); a 400 on a search is an error a person
  looks at.
- **Migration 167** (`supabase/migrations/167_facebook_found_by.sql`): `enrich_companies_found_by_check` takes
  `'facebook'`, NOT VALID under a 3 s lock wait, then validated and checked. Widening only, idempotent. It stops
  with nothing changed unless the live check is 125's or
  already 167's, validated or not: its guard ignores the " NOT VALID" Postgres writes on a check whose VALIDATE never
  ran (as 161's does), so running the file again after a cut-off VALIDATE (a timeout, a dropped session, a cancel), its
  own or its back-out's, completes it. Its header has the back-out, which refuses while any company says found by
  facebook. On the shared local database it is applied only for this branch's runs and backed out after
  (`scripts/fixtures/migration-167.mjs`); `test-companies.mjs` (E4) runs it again through that file from both
  not-validated states and checks the settings route's refusal without it.
- **What the push alone changes:** nothing a client sees but the sheet's switch (off, no client) and AnyAPI's row
  (0), the found-by filter's Facebook page (0 companies) and four chips that show only at 1 or more. Tables compiled
  after it (a pull's `ensurePipelineTables`, the recompile) carry the six columns, switched off: "Switched off:
  facebook_emails" cells, every outcome as before. An older worker meeting them reads the unknown switch as off. No
  AnyAPI or OpenAI call, no spend.
- **Deploy order** (each step with its own go; nothing here spends by itself):
  1. **Before the push:** the gate (every suite under the shared lock with 166 and 167 applied for its run, `npx tsc
     --noEmit`, eslint on the changed files, `next build`, a scan of the added lines for client tags, names, emails,
     keys and local paths), and the owner's go on the design.
  2. **Go 1: migration 167** in the SQL editor; check that the constraint shows `'facebook'`
     and is validated (the statement below). Pure widening: safe before the code. If it is not validated, run the
     file again: it completes it. Until 167 is in, the sheet refuses to switch the step on.
  3. **Go 2: the push to main**, after C10's push (this branch sits on C10's commits). The web deploys by itself.
  4. **Go 3: the enrich-worker upload**, from a clean clone of the pushed commit (`railway up --service
     enrich-worker`, when no Clay pull is mid-page), after C10's own worker upload: that commit holds C10's worker
     too, so this upload must not be the one that ships it. Its heartbeat must list `facebook_emails`, beside C10's
     `clay_count` and `clay_add`, say `keys.ANYAPI_API_KEY` false, and show `spend_today.anyapi_calls` 0.
  5. **Go 4: the AnyAPI key**, by the account holder (we never see or type it): the old key deleted, a new "Run APIs"
     key with a daily spend limit (about $1 a day for a pilot) and response retention set to none, saved as
     `ANYAPI_API_KEY` on the enrich-worker. Check `keys.ANYAPI_API_KEY` true; still no call (switch off, cap 0).
  6. **Go 5: the pilot client's tables:** `scripts/recompile-pipeline-tables.mjs --kinds=companies --client=<TAG>` dry
     run (the six columns added, nothing refused; it also proves C#36's instance compiles on the real originals), then
     `--apply --kinds=companies --client=<TAG>` (it waits for a worker listing `facebook_emails`). The six columns are
     all in the Companies table; a run of all three is refused while the client's People table lags (C6/C7's "The
     People tables' lag"). Run it from main as it is then: once the street rule (C6, option B) is pushed, `--apply`
     also waits for `company_records_street` and gives the client's "Duplicate of" its street input (a free step's
     change); never from an older clone, whose template has no street input and would take it away (a client on the
     duplicate check fails closed without it: "Duplicate rows").
  7. **Go 6: the cap:** "AnyAPI" in the sheet's paid calls a day, 20 for the first day, then a working number.
     Rows waiting for the cap count as rows still to work for C10's adds: once 2,000 of them wait in the client's
     Companies table, its Clay adds (companies and people) wait too and move only as fast as the cap clears them
     (nothing is lost or overspent), so pick a pilot client with no Clay add going.
  8. **Go 7: the switch for that client**, after the owner's written yes on the Facebook terms question: "Facebook
     emails" on, the client listed. On the first day read the first run records (HTTP status and lane); before the
     cap goes up, a person opens about 50 accepted pages in a browser and checks they are the location's.
  9. **Go 8, each batch: the backlog.** The rows of that client (the statement below), at most 5,000 ids a request
     and no more than the day's cap, through `POST /api/enrich/run {table, scope: "rows", rows}` with force off. Only
     the Facebook columns pay; every other answer comes from the cell cache. Rows past the cap wait for the next day.
  10. **More clients**, one go each, after the pilot's numbers.

  **Turning it off:** take the client off the list, or switch it off (the next pass skips the columns; nothing is
  deleted); setting AnyAPI's cap to 0 stops every call at once (the rows wait).

  ```sql
  -- 167 applied (both true once it is; validated false: run the file again):
  SELECT position('''facebook''' IN pg_get_constraintdef(oid)) > 0 AS facebook_allowed, convalidated AS validated FROM pg_constraint WHERE conrelid = 'public.enrich_companies'::regclass AND conname = 'enrich_companies_found_by_check';
  -- The switch and AnyAPI's cap as stored (no facebook_emails row: off, no client):
  SELECT (SELECT value FROM enrich_settings WHERE key = 'facebook_emails') AS facebook_emails, (SELECT value #> '{vendor_calls_per_day,anyapi}' FROM enrich_settings WHERE key = 'spend_caps') AS anyapi_cap;
  -- Today's AnyAPI calls and dollars:
  SELECT kind, used FROM enrich_spend_daily WHERE day = (now() AT TIME ZONE 'utc')::date AND kind IN ('anyapi_calls', 'anyapi_usd');
  -- A client's backlog, read-only (TAG made up here; at most 5,000 ids a request):
  SELECT e.row_id FROM enrich_companies e WHERE e.client_tag = 'TAG' AND e.passes AND NOT e.listed AND e.duplicate_of IS NULL AND e.outcome IN ('No working website', 'No general email found', 'Searched before, nothing found') ORDER BY e.row_id LIMIT 5000;
  -- What the Facebook steps did for a client's rows (verdicts):
  SELECT c.value ->> 'verdict' AS verdict, count(*) FROM enrich_cells c JOIN enrich_tables t ON t.id = c.table_id WHERE t.client_tag = 'TAG' AND c.column_key = 'facebook_email' AND c.status = 'done' GROUP BY 1;
  ```
- **The files:** see "── Facebook emails (C8 ..." in Key Files. Not in this build: a small-model pick of the page (the
  12-16 test found it would add 1 right page in 43), the company's LinkedIn page from the same search, the rows whose
  found addresses were all rejected later, AI Ark's own Facebook link, fb.me short links, a backup source, any direct
  Facebook fetch, login or proxy.

### Upload no-email rows (migration 130)

An upload's rows with no usable email still go to its "No-email rows" download,
exactly as before. Since 130 they also go into the People (pipeline) table of the
upload's client as **held** rows: nothing is worked or spent on them until the client
is on People runs (the `people_pipeline` switch, with the client on its list). The
email finders then look for each person's email within the daily vendor caps, and a
person whose Outcome is "Approved email" is added to `leads` through the Uploads page's
own import, with the upload's rule for duplicates, its tags and its fields. So a found
person becomes the lead the upload would have made had the row had that email. Built
on 2026-11-18 at the owner's go ("yes and build"); the decisions below still wait for
the owner's OK. Everything ships off.

- **What an upload records** (`src/app/api/uploads/process/route.ts`, and
  `scripts/import-csv-folder.mts`): `upload_batches.add_tags`, the tags the import
  stamps exactly as `importRows` gets them (trimmed; `[]` for none), and
  `override_fields`, the replace rule's fields (text only). Both are null on every batch
  made before 130: unknown, and never guessed from a file name. Nothing else about an
  upload changed. `source_batch_id` links a round of found emails to its upload.
- **Which client** (`routeTagOf()`, `scripts/lib/enrich/upload-people.mjs`): the one tag
  of the upload that is a client tag (`client_tags`, compared trimmed and upper case).
  No client tag, or two, means not sent (`no_tag`, `not_client`, `several`). Only an
  upload counts: `batch_type 'leads'`, no `source_label`, a field mapping (an Email
  Bison export keeps no rows back), a final status and kept-back rows.
- **`upload_people`** (server-only: RLS on, no policy): one row per upload with
  kept-back rows. `state` is `moving` (rows being copied from `next_seq` on; `reason`
  says what the copy waits for: `originals_missing`, `retired_v1`), `moved`, or
  `not_sent` (with its reason, and no client). `table_id` and `source_id` are set null
  when the People table is deleted; `sent_by` is the admin who sent it by hand.
- **The move, the People release and the template gates** (the worker; the detail
  follows). The worker decides each new upload, then copies its
  kept-back rows into the client's People table in chunks of 1,000 (at most 5 a
  minute), each a held row keyed `upload:<batch id>:<seq>` with `found_by` "upload",
  `stage` "uploaded", the Source "Upload: <file>" and the person, company and place
  cells of the row (`uploadPeopleInputs()`), and one `enrich_sources` row of kind
  `upload` per upload (`external_id` the batch id). A row an admin deletes is not put
  back. Held People rows of clients on People runs are released at most 2,000 of a
  table queued, running or waiting at once. 130's guard reads the switch of the row's
  own table: `companies_v2` under `company_pipeline` (as in 129), `people_v1` under
  `people_pipeline`, any other table never. On an upload row the finders and Enrichley
  run only for a person inside the client's area and clear of its rules, Current
  Employer and the personalisation steps never run, Reoon has no email to check, and
  P#51 (Findymail by LinkedIn) never runs (its original needs the company row lookup).
  The worker reports `upload_people` in its heartbeat's capabilities, and
  `info.upload_people.found_auto` when it asks for found emails by itself.

- **The move** (`moveUploadRows()`, `scripts/lib/enrich/upload-move.mjs`), in the
  worker's 60-second block right after the Maps release:
  - **Deciding:** at most 50 finished uploads a round, oldest first. An upload is
    decided when it is `leads`, has no `source_label`, has a field mapping, records
    `add_tags`, is `complete` or `error`, has kept-back rows and has no `upload_people`
    row. With exactly one client tag among its tags (`routeTagOf()`) it becomes
    `moving`; otherwise `not_sent` with `no_tag`, `not_client` or `several`. The worker
    never decides an upload made before 130 (no `add_tags`).
  - **Copying:** the kept-back rows go in as held rows, one chunk of 1,000 a
    transaction, at most 5 chunks a minute, each row with the `uploadPeopleInputs()`
    cells that are input columns of the table. One source row per upload and table
    (kind `upload`, "Upload: <file>", `external_id` the batch id) counts the rows
    received, created and duplicates. `next_seq` marks how far the copy got: a
    deleted row is never put back, and a repeat inserts nothing.
  - **The client's tables** are made or brought up to date once a round per client,
    under the per-client lock and in a savepoint, before any of its rows go in, so the
    upload gates are in the People table's columns before an upload row is worked.
    When they can't be made, the upload stays `moving` with `originals_missing` or
    `retired_v1` and is tried again after 10 minutes, and the other uploads go on. A
    chunk that fails for any other reason is logged and tried again after 10 minutes.
  - It queues nothing, pays nothing and writes no leads.
- **The People release** (`releaseHeldPeopleRows()`, `scripts/lib/enrich/held.mjs`),
  right after the move: People (pipeline) tables whose client
  `fn_enrich_people_switch_on()` says is on, the oldest held row first, pages of 500,
  at most 20 pages a minute, and only while the table has fewer than 2,000 rows
  queued, running or waiting (every row of the table counts, AI Ark rows too). A
  client switched off mid-round makes the guard refuse (23514); the release catches it
  and leaves that table for the round. `releaseHeldRows()` is unchanged and never
  takes a People row. Since 2026-11-21 the block runs the move, then the copy of AI
  Ark pulls' people with no email, then this release, then the pulls' hand-back (see
  "People with no email go to the email finders"); the release takes the pulls' held
  rows like the uploads'.
- **The upload gates** (`people-template.mjs`): a new change on a run condition,
  `{ in: "run_if", and: <clause> }` (`applyChanges()`), makes it `(<original>) &&
  <clause>`, so the clause can't bind to the last term of an original whose top level
  has `||`. Reoon, Enrichley and the six finder steps (`UPLOAD_AREA_GATED`) run on an
  upload row only for a person inside the client's area and clear of its rules; P#27,
  P#58, P#60 and P#61 (`UPLOAD_NEVER`) never run on one. Since 158 the area gate
  (`UPLOAD_SPEND_GATE`, over `UNSCREENED_FOUND_BY`) covers a Find People from LinkedIn
  (Clay) row too, which is written unscreened as an upload's is; `UPLOAD_NEVER` stays
  uploads' only. On every other row the clause is true without reading the area or the
  rules: an AI Ark row works as before (test-upload-enrich W3). An upload row's
  `in_database` looks for likely addresses at its own website's domain (a Clay row's
  too, while its company row has no domain yet). P#51 never runs on an upload row: its
  original run condition needs the company row lookup.
- **On an upload row:** a person outside the area, excluded by the rules, or with no
  state the check can place ends with no paid call (a row of placeholders only has no
  place, so it ends "Outside the client's area"). A person nobody finds ends "No email
  yet" and stays in the table. `projectContact()` writes nothing for an upload row, so
  the Companies tab and promotion never take one. lead_lookup's notes now say "This
  person came with no usable email" on every row (they named AI Ark before).
- **The hand-off, worker side** (`scripts/lib/enrich/upload-found.mjs`): with
  `AIARK_AUTO_ADD_URL` and `AIARK_AUTO_ADD_KEY` (32 characters or more) set, every
  minute the worker runs `FOUND_DUE_SQL` (uploads with an approved person still to add
  and no live round), then POSTs `{batch}` to the URL's origin +
  `/api/uploads/found/auto`, the key as a Bearer token, waiting at most 30 s. It asks
  at most once per upload every 10 minutes, whatever the answer, so a failed request
  is asked again 10 minutes later. The web's `add_to_database` cell is the once-only
  mark per person. One log line per request; off while either variable is missing.
- **On a database without 130** the worker logs once for each of its three new steps
  (the move, the People release, the found-email timer) and the Maps release goes on.
  The AI Ark pulls' copy and hand-back (2026-11-21) do the same.

- **Adding the found emails** (`src/lib/uploads/found.ts`, `src/lib/uploads/found-run.ts`):
  one round of an upload at a time (an advisory lock on the upload). A round takes the
  upload's People rows whose Outcome is "Approved email" and whose `add_to_database`
  cell is not settled (`FOUND_TAKE_SQL`, at most 1,000, oldest first; a row being worked
  is left for later), and makes one `upload_batches` row for them: `source_label`
  "Emails found", `source_batch_id` the upload, the upload's `duplicate_strategy`, its
  tags (the client's added when missing: `foundTags()`) and `override_fields`, its header
  row and mapping, file name "Emails found · <file> · <time> UTC". The answer comes as
  soon as that batch exists; the import runs after it (Next `after()`) through
  `importRows()`, the mail provider lookup on as for uploads. Each row is the kept-back
  row with the found address (lower case) in every email column and the cells that
  described the missing address blank (`validation_status`, `is_bounced`, `esp`,
  `email_type`), so the address gets its own mail provider and email type and no
  validation status. An upload that mapped no email column gets an "Email" column added.
  Then each person's cell is settled (3 tries):

  | Cell | Shows | Means |
  |---|---|---|
  | running `{batch_id}` | Adding… | a round has them |
  | done `{added: true, lead_id, batch_id}` | Added | the round made the lead: its 'created' history line is not older than the round |
  | done `{added: false, reason: "lead", lead_id, batch_id}` | Already in the database | a lead with the address was there; the upload's rule applied to it |
  | error `{batch_id}` | Not added | the import could not store them; only the button takes them again |
  | done `{added: false, reason: "address", batch_id: null}` | Not added | the found address is not one the import stores; never taken again |
  | done `{added: false, reason: "row", batch_id: null}` | Not added | their kept-back row is gone; never taken again |

  "Mine" reads the 'created' history line, not `created_at`: an upload may map a Created
  Date column. A cell that is done is never written over, and only cells still running
  for the round are settled, so a round that finished meanwhile keeps its words.
- **Who starts a round:** the worker (`POST /api/uploads/found/auto {batch}`, Bearer
  `AIARK_AUTO_ADD_KEY`, outside the session middleware; at most one request an upload
  every 10 minutes, and only while `AIARK_AUTO_ADD_URL` and `AIARK_AUTO_ADD_KEY` are set
  on it), or the Uploads page's "Add the found emails now" (`POST /api/uploads/people
  {action: "add_found", batch}`, manager and up, a manager only for their own upload),
  which also takes again the people a round could not store. 409 while a round of the
  upload is live, or when its rows are in no People table (the reason in plain words);
  404 for no such upload. One audit line `upload_found`
  (`<tag>: upload <id>, <n> to add, <m> settled, round <id>`; "(automatic)" for the
  worker's, and none for a worker's round that found nobody). No address is ever logged.
  ⚠ Setting the two variables also starts the automatic add of finished AI Ark pulls.
- **Retries:** a round still `processing` after 3 hours is dead: the next round of the
  upload marks it an error ("Stalled", as the upload route's sweep does), and takes its
  people again, except those whose lead it had already made, which are settled as added
  by it. A dead web process loses nothing: the same rows under the same rule add and
  merge nothing the second time.
- **Sending by hand** (`POST /api/uploads/people {action: "send", batch, tag}`, admin and
  up): an upload made before 130, or one marked not sent, goes to the People table of the
  client the admin picks (a client tag only, compared trimmed and upper case). Never one
  already sent, never one whose tags the worker has still to read, never a file name.
  It writes `upload_people` (`moving`, `sent_by`) and the worker copies the rows like
  any other upload's, held. One audit line `upload_people_send` naming the upload and
  the tag. The found emails of an upload made before 130 get the client's tag only.
- **Where the rows stand** (`GET /api/uploads/people?batch=<id>` or `?batches=<id>,…`,
  at most 20; manager and up, a manager only their own uploads, as the no-email download;
  read only): per upload the state (`moving`, `moved`, `not_sent`, `undecided` (the
  worker reads its tags within a minute), `before` (made before 130), `processing`,
  `none`), the reason and the same in plain words, the client, its People table, whether
  it is on People runs and has targeting rules, the rows kept back and copied, the
  People rows by status (held, queued, running, waiting, done, error), found (an approved
  email, or an add result), not found (worked to the end with none), added, already in
  the database, being added, not added, and the 5 newest rounds; and the worker: online,
  whether it copies upload rows, whether it adds found emails by itself. The counts go
  through the upload's own rows (`enrich_rows_source_status_idx`), the approved-email
  cells (`enrich_cells_approved_idx`) and the table's `add_to_database` cells, never a
  whole table.
- **The Uploads page** (admin, as before): once an upload is final, its progress panel
  has a People box (where the rows went or why not, the counts, the client's switch, a
  warning when the client has no targeting rules (its rows stop at the area check, so
  no finder runs) or the worker can't copy them, the rounds, "Add the found emails now"
  and Send). The "No email" tile and the box under it say the rows also go to the
  client's People table and that the download still has every one; the download links
  are as before. The history leaves the rounds out (no `source_batch_id`, and no
  "Emails found" label, which a round keeps when its upload is deleted; AI Ark adds and
  promotions stay listed) and gains a "People table" column with Send for an upload that
  was not sent. It reads `GET /api/uploads/people` every 2.5 s while something moves and
  every 10 s otherwise, only while the page is visible.
- **The Clay tab:** a held row of a People (pipeline) table says "Held: a no-email row
  of an upload. It is worked once its client is on People runs." (the cell route returns
  the table's `template`, and a held People row's title is the name and company it was
  given); one the worker copied from an AI Ark pull (its Source "AI Ark pull <day>: no
  email") says "Held: a person an AI Ark pull bought with no email. ..." instead
  (2026-11-21). Above a People (pipeline) table a strip lists the uploads that fed it (the
  table route's `uploads`: its 10 newest upload sources, each with its rows still held;
  `deliveries` stay Maps only), the held rows and why, and a warning while the worker
  running lacks `upload_people`. The table picker reads "from people runs and uploads".
  The Companies tab's settings: the People runs hint says the switch also starts the
  no-email rows of the clients' uploads.
- **The decisions** (the owner's OK pending): (1) an upload goes to a People table only
  with exactly one client tag among its tags; (2) none, or two, is not sent, and the page
  says why; (3) finders and Enrichley run on an upload row only inside the client's area
  and clear of its rules (a row with no state the check can place is not searched);
  (4) no OpenAI step runs on an upload row; (5) only "Approved email" goes to leads, and
  the found address gets no validation status (the alternative: mark it valid); (6) the
  found address is not checked against never contact or the Bison copy before the import,
  as an uploaded row isn't; (7) the import uses the upload's own rule, tags and fields,
  with the address cells blank; (8) at most 2,000 rows of a People table in work or
  waiting at once; (9) found emails are added by themselves only with the auto-add
  variables set, else by the button; (10) rows already released finish if the client is
  switched off; (11) one set of daily caps for everything; (12) every kept-back row goes
  in; (13) a person in two uploads is two People rows (answers already paid for are
  reused); (14) a row deleted from the People table is not put back; (15) earlier
  uploads go in only by an admin's Send, never from a file name.
- **Per client, by hand:** after 130 and the deploy, set the four vendor caps (see
  "Inbound URLs (migration 129)"), upload a list with the client's tag, check that the
  Uploads page and the Clay tab show its rows held, then put the client on People runs.
  Press "Add the found emails now", or set the auto-add variables.
- ⚠ **Migration 130 must be in the database before this code runs:** the upload route
  and the folder script write `add_tags` and `override_fields` (an upload fails
  without them), the Uploads page's history filters on `source_batch_id`, and the
  routes read `upload_people`.
- **Tests:** stop the worker, then `node --env-file=.env.local
  scripts/test-upload-enrich-web.mjs` (local database only, 129 and 130 applied; made-up
  `UPTEST_C` and `UPTEST_D` clients, users, uploads and People tables, people under
  `.upweb.uptest.example`, all removed at the end; it turns `people_pipeline` on for
  `UPTEST_C` for one check and puts it back, and refuses to run while any row is held or
  any client is on that switch's list; about 1 s). It runs the upload route (the record
  of the tags, with a stand-in Supabase client), both found-email routes and the Uploads
  page's route through the real import: rounds under merge and skip compared field for
  field with a direct upload of the row with the email typed in, a second round taking
  nobody, a dead round, the button taking again those not stored, Send, the counts, the
  manager rule, the Clay tab's routes, and the history's query through the local
  Supabase API. No network: fetch refuses every address but the local Supabase API, DNS
  is refused, and the mail provider lookup is a stub. The worker side:
  `scripts/test-upload-enrich.mjs` (87 checks: the move, the release per template,
  upload rows worked against stubbed vendors, the hand-off against stand-ins, the
  worker's wiring; made-up `UPTEST_A` and `UPTEST_B`, uploads named `upenrich-…`,
  people under `.uptest.example`; it refuses to run while any row is held, any client
  is on either switch's list, or any upload is in `upload_people` or waiting to be
  decided, and it needs the local `default` originals, as test-people part C does).
  The shared module, 130's objects, the found-email SQL and the same import path:
  `scripts/test-upload-people.mjs` (54 checks). Run the three one at a time: the two
  worker-side suites remove leads under `.uptest.example`, which takes in the web
  suite's.

## Churn dates and who can receive (migration 132, 2026-11-20)

Overlap sharing, share pushes and the weekly top-up only ever reach a client that
can receive, and that is one SQL rule: `fn_client_receive_block(tag)` (132), null
when the client can receive, else the reason. Built on 2026-11-20 with everything
off; the decisions it raised wait for the owner's OK in the rollout file.

- **Where churn dates come from.** The tracker's Groups tab (gid `239723744`) has a
  Churn Date column beside each group's tag column. The client-sync cron
  (`npm run sync-clients`), "Sync with sheet" and "Sync groups" read that tab with
  `valueRenderOption=UNFORMATTED_VALUE` and `dateTimeRenderOption=SERIAL_NUMBER`
  (`GROUPS_TAB_RENDER` in scripts/lib/bison-groups.mjs, passed to
  `readRange(token, id, a1, options)` in src/lib/google/sheets.ts), so a date cell
  comes as a day number whatever its display format. Every other tab keeps the
  formatted read, and `readRange` with no options is unchanged.
- **Finding the column.** `parseGroupsTab` takes the first header holding "churn
  date" (any case, a line break counts as a space) right of a group's tag column and
  left of the next group's tag column. A tab with no such column still gives its
  groups, but `churn` is null and `churnError` says why.
- **What a cell means** (`churnCellOf` in scripts/lib/overlap-topup.mjs):
  - a day number from 2000-01-01 to 2100-12-31, or strict M/D/YYYY text, is a date
    (state `date`);
  - a blank cell is no date (`empty`);
  - dashes (the plain one or the two long dash characters), N/A, NA and none, any
    case, are no date and are listed (`non_answer`);
  - anything else (TBD, 2026-12-31, 12/31) is `unreadable`, and blocks the client
    until the cell is fixed.
- **A tag listed twice.** The first group keeps the tag, as before. For the cell an
  unreadable one wins, then the earliest date (`mergeChurnCells`). The duplicate is
  reported.
- **Recording a read.** Each good read is recorded in the same transaction as the
  group writes: `recordGroupsTab` (scripts/lib/bison-groups.mjs) calls
  `fn_client_groups_tab_record(jsonb)`. Every `client_tags` row gets `on_groups_tab`
  and `groups_tab_read_at`; listed clients get `churn_date`, `churn_cell` and
  `churn_cell_state`; unlisted clients have them cleared. It is not a COALESCE, so a
  cleared cell clears the date. The function refuses a malformed read (a tag twice,
  an unknown state, a bad date, an empty list) and then writes nothing.
- **When nothing is recorded.** When the tab cannot be read, or has no Churn Date
  column, nothing is recorded and the last good read stands. The record runs in a
  savepoint after a `to_regprocedure` check, so on a database without 132, or for a
  read the function refuses, the group writes still land and a warning is logged
  (the cron still exits 0) or returned (`warnings` in the routes' answers). The
  visible sign of a record that keeps failing is the Clients page's "Groups tab read
  <time>" going stale.
- **One lock.** The three readers now rewrite every `client_tags` row, so each one's
  write transaction starts with `pg_advisory_xact_lock(hashtext('client-tags-sync'))`.
- **Dry run.** `npm run sync-clients -- --dry-run` also prints the churn dates, the
  non-answers, the unreadable cells, the tags listed twice, and every Active or
  Healthy client the tab does not list. It writes nothing.
- **The receive rule** (`fn_client_receive_block`; the first reason that applies,
  in this order, exactly these texts): `not a client`; `status <status>` or `status
  blank` (anything but Active or Healthy, trimmed, any case); `no group`; `not on the
  Groups tab`; `churn cell unreadable`; `churn date YYYY-MM-DD` (a date on or before
  today + 15, UTC, past dates included); `no rules row`; `no places`; `a place with
  no country`; `a country-wide place` (an include entry with no state).
  `fn_client_can_receive(tag)` is the same as a yes or no, and
  `fn_client_receive_block_of(...)` holds the rule on plain values for checks. All
  are server-only. Callers: the share step's receivers, the share push, the push
  worker's cancel of share and top-up pushes, the top-up pass and pulls, and the AI
  Ark slice of a top-up run.
- **Until the first good read** after 132, every client reads "not on the Groups
  tab" and nothing can receive. That is the safe side: sharing and the top-up ship
  off.
- **Clients page.** The churn date shows under the Status badge, red when it blocks;
  "Groups tab" shows under Routing; a Sharing column shows the pool or "isolated",
  and "can receive" or "cannot receive: <reason>"; "Low places" (the latest
  finished top-up pass, "-" when none) and "Shared in, last 7 days" are counts; a
  notice lists Active clients the tab does not list, or says the tab has not been
  read yet. `GET /api/clients` reads everything with `getPool()` and adds, per row,
  `churn_date`, `churn_cell`, `churn_cell_state`, `on_groups_tab`,
  `groups_tab_read_at`, `receive_block`, `pool`, `low_places` and `shared_7d`, and
  at the top `groupsTabReadAt`, `missingFromTab` and `receiveRule`. Each newer
  table or function is checked first (`to_regclass`, `to_regprocedure`), so the
  page works on a database without it. The page reloads after a status toggle,
  since the reason depends on the status.
- **Visibility.** `client_tags` keeps its authenticated SELECT policy, so the churn
  columns are readable by any logged-in session, like the rest of the table.
- **Rollout.** Apply 132, deploy the web app and redeploy client-sync, press Sync
  groups once, then read the notice.
- **Tests.** `npx tsx scripts/test-bison-groups.mts` (pure, 66 checks; its live pass
  needs GOOGLE_SERVICE_ACCOUNT_B64 and reaches Google).
  `node --env-file=.env.local scripts/test-churn-dates.mjs` (local, 137 checks,
  made-up `CHTEST_` clients): every reader's write path with the sheet stubbed, the
  receive reasons, a cleared cell, a client dropped from the tab, the Clients
  route's new fields. It never commits: each reader's begin and commit become
  savepoints inside one transaction that is rolled back.

## Overlap sharing (migrations 133 and 134, 2026-11-20)

When an import adds new leads for one client, the share step checks them against
every other client in the same sharing pool that can receive, and logs, per lead and
receiver, whether the lead is shared and why not. Nothing reaches a lead or a
campaign until a share is applied; pushes and tag writes have switches of their
own. Built on 2026-11-20; everything ships off (`overlap_sharing.enabled` false, no
client listed, mode preview, `since` empty), and the decisions it raised wait for the
owner's OK in the rollout file.

### The setting and the pools

- **`enrich_settings.overlap_sharing`** (134 seeds it; defaults in
  `SETTINGS_DEFAULTS`, scripts/lib/enrich/settings.mjs): `enabled` false; `tags` []
  (the clients taking part, as origin and as receiver); `mode` "preview" (anything
  but "apply" reads preview); `pools` {"cleaning": ["Cleaning", "Canada
  Cleaning"]}; `isolated_tag_suffixes` ["-OS"]; `push_tags` [] (receivers whose
  shares are pushed; must be inside `tags`); `push_every_minutes` 15;
  `push_max_per_job` 1000; `push_max_per_day` 2000; `held_retry_days` 7;
  `write_tags` false; `tag_rows_per_day` 20000; `since` null; `wait_location_minutes`
  180; `recheck_days` 7. A value out of its range reads as its default.
- **Switches** (`flagOn`, each fails closed): `overlap_sharing` (enabled and the
  tag on `tags`; the SQL twin is `fn_overlap_sharing_on(tag)`), `share_push` (that,
  and the tag on `push_tags`), `share_tag_writes` (enabled and `write_tags`).
- **Pools** (`clientPool(settings, tag, type)`; SQL `fn_client_pool_value` and
  `fn_client_pool(tag)`, checked to agree on 956 cases). A tag ending in one of
  `isolated_tag_suffixes` is isolated. Otherwise the client type, trimmed and in any
  case, is matched against each pool's types, pools taken in code point order of
  name, and the first match wins. No type, or a type in no pool, is isolated. An
  isolated client never receives a share and its imports are never shared. An empty
  `pools` object isolates every client.
- **Editing.** The Companies settings sheet (admin; `PUT /api/companies/settings`
  takes `overlap_sharing`, checked by `cleanOverlapSharing(input, { previous, now })`,
  written only when it changes). Switching on with `since` empty sets `since` to
  now; with `since` empty the step looks at nothing. A button adds every Active
  client of one type to the list; a new client never joins by itself.

### The worker side (`scripts/lib/share/`, run by the enrich-worker)

- **Lead lists** (src/lib/uploads/import-rows.ts, 133's `upload_batch_leads`):
  while `overlap_sharing.enabled` is true and the table exists (read once per import
  by `leadListOn()`; any error means no list), each chunk lists the leads it
  inserted (outcome `new`, from the insert's RETURNING, raced emails left out) and
  the ones it changed (`updated`), in the chunk's own transaction. A dry run rolls
  them back. With the switch off an import makes one extra read and nothing else.
- **The batch's client and run.** An AI Ark add's batch records the run's client
  tag in `add_tags` and the run in `upload_batches.aiark_run_id` (133;
  `beginAdd(..., { clientTag, runId })`, called so by src/lib/aiark/add-run.ts); a
  promotion's batch records its client tag. **Apply 133 before deploying this
  code**: the add writes `aiark_run_id`, and without the column every AI Ark add
  fails.
- **cron_runs** (133): scripts/backfill-lead-locations.mjs records
  `location_backfill`, `started_at` before it reads any lead and, at the end,
  `finished_run_started_at` (the start of the run that finished, never moved back).
  Not with `--dry-run`; a database without the table records nothing. Until
  location-worker runs this code, every share job waits its full limit.
- **The share step** (scripts/lib/share/step.mjs): every 60 s, not awaited, with a
  busy flag, on its own pool of 2 connections (70 s query timeout, each statement in
  a transaction with its own `statement_timeout`). The worker reports the `sharing`
  capability, `info.sharing.push_auto` and `info.sharing.refusals` (the push timer's
  failed asks, item 7) in its heartbeat. Off, or with no `since`, it runs no
  statement. A missing migration (42P01, 42703, 42883) is said once and
  the step stays idle. Each round, in order:
  1. **Discover** (`discoverJobs`, jobs.mjs): up to 50 finished `leads` batches with
     a field mapping, made at or after `since`, with no job (a batch left
     `processing` 3 hours counts as finished at created_at + 3 hours). Each gets one
     `share_jobs` row: `skipped` with its reason (`before`, `no_tag`, `not_client`,
     `several` from `routeTagOf`; `origin_not_on_list`; `origin_isolated`;
     `no_new_leads`), `no_lead_list` (rows inserted but no list: an old copy of the
     code, or sharing was off), or `waiting`. A job is `topup` when the batch's AI Ark
     run has `filters.topup`.
  2. **Wait** for places: a waiting job is taken once
     `cron_runs.location_backfill.finished_run_started_at` is later than its
     `batch_done_at`, or at `place_wait_until` (batch_done_at +
     `wait_location_minutes`). Taken at the limit, it gets `place_wait_hit_at` (a red
     notice on the Sharing page) and a log line.
  3. **Decide** (decide.mjs, `decideJob` in jobs.mjs). The origin is checked again
     (still a client, on the list, in a pool; else the job is skipped). Receivers are
     chosen once: listed clients other than the origin, in its pool, that can
     receive (`fn_client_can_receive`) and have an include entry in a (country,
     state) of the job's placed new leads; plus the origin for a top-up job
     (`own_topup`). Leads with no usable place (location status other than resolved
     or partial) are counted in `leads_no_place` and never written. Receivers are
     decided a Bison group at a time, each stored in its own transaction
     (`receivers_done`), so a stop or a crash carries on; a round decides for at most
     45 s. Per receiver: `fn_share_fits` in chunks of 2,000 ids (always anchored on
     the ids), then the first reason that applies: `filtered_inbox` (a general inbox
     the loaded Clay General inboxes filter matches), `already_sent`, `in_flight` (an
     item pending or pushing in a push being gathered or processed, or a push of the
     receiver still pending, scoring or gathering whose `selected_ids` hold the
     lead), `already_shared` (an applied, live share from another job),
     `already_tagged` (exact, comma bounded, any case; never for `own_topup`),
     `same_install` (the same push tests, sent included, for any other client of the
     receiver's group; and, for a receiver in the origin's own group, every lead that
     fits the origin's own rules: `sameGroupRule()`, kept in one function until Nick
     answers about shared sending groups), then `also_fits` for all but one receiver
     of a group (the one whose list names the lead's city, then the one with fewer
     available leads there in `client_location_coverage`, then tag order; a share
     already applied, or stored for a receiver decided earlier, keeps the lead), else
     `shared` (`own_topup` for the origin). `matched_place` is the city entry when
     the lead's `location_id` is one of its geoname ids, else the state entry. Only
     leads that fit get a row; `counts[receiver]` = `{checked, fits, <outcome>: n}`.
     A decide never changes an applied or undone row.
  4. **Settle.** When the job's mode and the setting are both `apply`, each receiver
     with open shares is applied, unless its shares are pushed (`share_push`) and it
     is over `push_max_per_job` or `push_max_per_day` (rows applied with a push state
     since the UTC day began): then it goes on `receivers_over_cap` for an admin. The
     job is `applied` when nothing is open in apply mode, else `previewed`. The mode
     used is kept on the job, so a job decided in preview never applies itself later.
  5. **Recheck**: once a day while `recheck_until` is ahead, the job's leads with no
     share row that changed since the last look (`leads.updated_at`) and now have a
     place are decided against the clients that may receive them now.
  6. **Settle ended pushes** (settle.mjs, 2026-11-20): share and top-up pushes that
     ended give each of their rows still `pushed` an end state, as "Settling ended
     share pushes" under Share pushes says. It runs before the push timer, so the
     same round's timer already sees the rows it held.
  7. **Push timer** (upkeep.mjs): for each receiver with queued shares, at most once
     every `push_every_minutes`, `POST /api/sharing/push/auto { receiver }` with
     Bearer `SHARE_PUSH_KEY`, to `SHARE_PUSH_URL` or the origin of
     `AIARK_AUTO_ADD_URL`; once a day per receiver with held shares inside
     `held_retry_days`, with `retryHeld`; at most 10 asks a round, 120 s per answer.
     A 409 or a failure is tried again after `push_every_minutes`. Without the key
     and the address the shares stay queued and the step says so once. Each failed
     ask (a 409, any other error, or no answer) is kept per receiver in the worker's
     memory (`pushRefusals`: when, the status, the error, `kept`, and whether held
     shares were being tried again) and reported in the heartbeat's
     `info.sharing.refusals`, at most 200. The next ask for that receiver that goes
     through clears it, and so does nothing waiting for that receiver any more. A
     worker restart forgets them until the next try.
  8. **Tags.** While `write_tags` is on, applied live `shared` rows get the
     receiver's exact `client_tags.tag` on the lead (`fn_merge_tags`, only where the
     lead lacks it) with a `lead_history` row ("Shared from AAA to BBB"), in one
     transaction; `tag_added_at` marks every row looked at, `tag_added` the ones
     written. Undone shares whose tag was written get it taken off (`fn_remove_tag`)
     whenever sharing is on, `write_tags` or not. At most 2,000 rows a round and
     `tag_rows_per_day` a UTC day, adds and removals together.
  9. **Prune**, at most hourly: lead lists 30 days after their job is done (never a
     waiting, deciding or error job's, nor while a recheck is ahead), lists of batches
     with no job after 30 days, and rows that are not shares 90 days after they were
     decided.
- **The Sharing page's actions** (scripts/lib/share/actions.mjs, called by the
  routes, which check the role and write the audit row): `previewShareJob` (decides
  again and writes nothing: per receiver the stored counts, the counts now, and
  whether applying would pass a push cap); `applyShareJob` (decides again, stores it,
  applies in chunks of 2,000, push_state queued for a receiver on `push_tags`; an
  admin may apply a receiver over a cap; a receiver off the list, in another pool or
  unable to receive is skipped with the reason; refused while sharing is off);
  `undoShareJob` (marks the shares undone; queued and held pushes become dropped with
  note `undone`; a share push still pending, scoring or gathering that holds one is
  cancelled, its undone shares dropped and other jobs' shares in it queued again;
  tags written are taken off by the paced writer; answers how many leads were
  already pushed); `retryShareJob` (a job in error, or one decided at its place
  limit, goes back to waiting with a fresh limit). They throw `ShareActionError` with
  400, 404, 409 or 503.
- **The seed for older imports** (`scripts/share-seed.mjs --tag <ORIGIN> --batch <id>
  [--batch <id>] [--write]`, plan 1.9): for imports made before their batch could
  list its leads. Dry by default: per batch, the leads made inside its window
  (created_at to completed_at) that carry the origin's tag, beside the batch's
  inserted rows; any difference stops it. Windows that overlap are counted together
  and go to the first batch's one job. `--write` writes the lists (outcome new) and
  one share job per batch forced to preview, nothing else. It prints counts only.

### Share pushes (`src/lib/sharing/push.ts`)

- **`POST /api/sharing/push/auto` `{receiver, retryHeld?}`** is the share step's push
  timer. It is outside the session middleware (src/middleware.ts) and takes a Bearer
  `SHARE_PUSH_KEY` only: its own key, at least 32 characters, so sharing never turns
  on AI Ark adds; unset means 503, a wrong key 401. It answers 200 `{receiver,
  pushed, batches, held, dropped, left, note}`, or 409 `{error, kept}` when sharing is
  off or the campaign search reported any error; then nothing changes and the rows
  stay queued.
- **One receiver's push** (`pushReceiverShares`). Rows: applied, live `shared` or
  `own_topup` rows with push_state `queued`; with `retryHeld` also held rows whose
  `held_since` is within `held_retry_days`.
  - A receiver that cannot receive has its rows held "cannot receive: <reason>"; one
    off the push list, "not on the push list".
  - It reads the receiver's campaigns live with the export popup's client search
    (src/lib/bison/client-campaigns.ts, moved out of the campaigns route, no cache),
    keeps Active or Draft campaigns, then picks with `autoPickCampaigns`
    (src/lib/sharing/pick.ts). Nothing picked holds every row with the pick's reason.
    The routing stamp is worked out over the client's main campaigns that are not
    archived, paused ones included (TASK-5B Step 2): while a bucket's own campaign
    is paused (the SEG hold), its leads are held and tried again, never sent to an
    Active old catch-all (see "Campaign routing").
  - A lead goes only to picked campaigns on its own side's install; a side with none
    holds its leads ("no B2C campaign" or "no B2B campaign"). That is stricter than
    "every saved install" and avoids the one-install misplacement of 117.
  - It drops leads the Bison mirror shows in the picked campaigns (`in_campaign`)
    and leads that are gone or have no email (`no_lead`).
  - It inserts one push batch per source (`share`, `topup`) and side, at most 25,000
    ids each, `email_side` set to the side, `push_options` `{source,
    skipAlreadySent: true}`, the status from `scoringStatusFor`, no creator, and a
    target_market snapshot. The same transaction marks exactly those rows pushed with
    their batch. Everything after the Bison read runs in one transaction under
    `pg_advisory_xact_lock(hashtext('share-push:' || receiver))`, and the switch,
    the receive rule and the push list are read again under it. At most 100,000 rows
    a call; the rest stay queued and show in `left`.
- **push_note**: a held row's note is plain words; a dropped row's is `in_campaign`,
  `undone` or `no_lead`, or, from the settle below, `already_sent`, `not_eligible`
  or `bison_refused` (src/lib/sharing/labels.ts says each in words).
- **"Push shared"** (`POST /api/sharing/push` `{batchId?, receiver?, held?, dryRun?}`,
  admin): queues applied, live, never pushed rows (and held ones with `held`) of
  clients on the push list, then pushes each client at once. `dryRun` gives the
  counts the confirm names. Audited as "Shares Queued For Push". Adding a client to
  `push_tags` never queues its older shares; "Push shared" does.
- **The push route's 24-hour guard** (src/app/api/bison/push-batch/route.ts) leaves
  out batches whose `push_options.source` is `share` or `topup`, and names them in
  `sharePushes` (only when there are some, so the answer is otherwise as before).
  The guard reads with SQL through `getPool()`; a failed read still finds no clash,
  and is logged.
- **The push worker** (scripts/push-worker.mjs), right after the claim: a share or
  top-up batch that lists no lead is cancelled ("a share push with no lead ids"), and
  so is one whose client cannot receive ("<tag> cannot receive (<reason>)"), both
  fenced on `gathering`. With `skipAlreadySent` its selected-ids gather leaves out
  leads already sent for the client, as the filters path does. Nothing else changed.
  ⚠ Redeploy push-worker and its four install workers before any client is on
  `push_tags`: an old worker gathers a share batch with no receive check and no
  skipAlreadySent.
- **Settling ended share pushes** (scripts/lib/share/settle.mjs, item 6 of the share
  step's round, 2026-11-20; it closes the gap where rows of a cancelled share push
  stayed `pushed` for good). A share or top-up push that ended (complete, cancelled
  or error), with no item pushing and, when cancelled, none pending, gives each of
  its rows still `pushed` an end state, by the first rule that applies:
  - its item was sent: it stays `pushed`;
  - undone: dropped `undone`;
  - no item although the push gathered (the gather left the lead out): dropped
    `no_lead` (gone or no email), `already_sent` (sent for the client by another
    push) or `not_eligible`;
  - skipped for a reason a retry cannot change (`permanentSkipNote`): not eligible
    at push time, dropped `not_eligible`; bounced or unsubscribed in the workspace,
    refused by Bison, or not added even with parallel sending on, dropped
    `bison_refused`; already in sequence in the client's own live campaign, dropped
    `in_campaign`. With parallel sending (f65874a) the push worker records one
    reason per refused campaign ("#<id>: <reason>; ..."): the skip is permanent only
    when every reason is. "In sequence in another campaign ... and parallel sending
    is off" is held ("not sent: in another client's sequence while parallel sending
    is off") and retried, since switching parallel sending on changes it. The
    reasons come from scripts/lib/push-attach.mjs and push-worker.mjs, and
    test-share-gaps part U builds them with those functions, so a reworded reason
    fails the test;
  - a cancelled push: held "cannot receive: <reason>" (the push worker's receive
    check) or "push cancelled: <why>" (its no-ids cancel, or an undo's). Any other
    cancel was an operator's on the Exports page: held "push cancelled on the
    Exports page" with `held_since` NULL, so the daily held retry never takes it
    and "Push shared" (held) sends it;
  - its item failed: held "push failed for this lead";
  - any other skip: held with a note in words ("not sent: company not scored yet
    (fit gate)", "not sent: no company key to score (fit gate)", "not sent: the
    client's B2B and B2C installs are not set", "not sent: no campaign for its side
    or mail provider", "not sent: its push was cancelled", "not sent: skipped by the
    push worker");
  - a push in error: held "push failed: Bison refused the key", "push failed: the
    gather failed" or "push failed: the push stopped with an error".

  Held rows other than an operator's cancel keep their `held_since` (or get now)
  and are retried daily for `held_retry_days`. `push_batch_id` and `pushed_at` stay
  on every row, so the job detail still lists the push. The push is then stamped
  `push_options.sharesSettledAt` and never looked at again. At most 20 pushes a
  round, and none started after 15 s. Each push is one transaction under
  `pg_try_advisory_xact_lock(hashtext('share-settle:' || id))`, its rows locked
  before the push row, as the undo locks them. Notes never carry the raw error
  (it can hold an email); that stays on the push and its items (Exports page).
  One log line per push that moved rows. While sharing is off, or the enrich-worker
  runs older code, nothing settles and rows stay `pushed` (nothing pushes share
  rows then either).
- **The Exports page's Retry** (`POST /api/bison/push-batches/retry`) leaves share
  and top-up pushes out: `{batchId}` of one answers 409 ("its leads are pushed again
  from the Sharing page (Held tab), not from here"), and `{all: true}` requeues only
  other pushes' failed items. A share is pushed again only from the Sharing page, in
  a new push with `skipAlreadySent`, so a lead sent before is never gathered again.
  It also leaves out routed pushes queued before the routing stamps (see "Campaign
  routing").
- Unchanged from before: `skipAlreadySent` leaves out only leads with a `sent` item,
  so a routine export-popup push of the same client can gather a lead that a share
  push holds pending; Bison's own sequence refusal stops the second attach.
- src/lib/bison/push-stamp.ts holds the side, bucket and routing stamping
  (`stampCampaigns`) and the freemail split, shared by the push route, the share
  push, the promotion push and client runs.

### The Sharing page and its routes

- `/leads/sharing`, in the sidebar next to Clay and AI Ark. Managers view it; admins
  apply, undo, push and retry. Tabs: Jobs (state, "no lead list" and "waited the
  limit" shown, counts per receiver; the detail has a table per receiver, sample rows
  and a CSV of email, company, city, state, matched place, outcome, receiver, push
  state, note (a held or dropped row's note in words), applied and undone, up to
  200,000 rows), Clients (pool or "isolated", "cannot
  receive: <reason>"), Held (age and reason; leads with no usable place, by place
  text; installs the mirror does not cover), Low places (the weekly top-up), Backfill
  (the database backfill, 138) and General inboxes (never-contact inboxes). A warning
  shows when the running worker lacks the `sharing` capability.
- **How a push ended, and refused pushes** (2026-11-20). The job detail's line for
  each push names how it ended (`cancelled on the Exports page`, the push worker's or
  the undo's reason, or the note of a push in error; built on the server, never the
  raw error) and, once it ended, says `settled` or `not settled yet`. The Held tab
  marks the groups of a push cancelled on the Exports page "Not retried: Push shared
  sends them", aged from when they were held, and its footer says such shares are
  never tried again by themselves. Above the held table, **Pushes refused** lists the
  push timer's last failed ask per receiving client as the newest worker's heartbeat
  reports it (when, the status or "no answer", the error, how many shares stay
  queued, and whether held shares were being tried again); entries that are not
  well formed are left out, and when the worker is offline the block says this is
  what it reported last. The drop notes read in words in the job detail, the lead
  detail and the job CSV's note column (src/lib/sharing/labels.ts pushNoteText).
- Routes under src/app/api/sharing/: `jobs`, `job`, `csv`, `clients`, `held`,
  `batches?ids=` (the Uploads page's "Shared to N clients"), `lead?id=` (the lead
  detail's shares) for managers; `apply` (with `preview: true` for the confirm),
  `undo`, `retry` and `push` for admins (audited "Share Job Applied", "Share Job
  Undone", "Share Job Retried", "Shares Queued For Push"); `push/auto` for the
  worker. They read the server-only tables with `getPool()`.
- **Database backfill jobs** (138: `share_jobs.kind` `backfill`, origin `DATABASE`)
  are listed with the imports' jobs, as "Database backfill" from "the database
  (backfill)", with a source filter on the Jobs tab. Only Undo and Push shared apply
  to them: `previewShareJob`, `applyShareJob` and `retryShareJob` answer 409 ("A
  database backfill job is made by the backfill; only Undo applies to it."). See
  "Database backfill (migration 138, 2026-11-21)".

### Keys, tests and rollout

- **Keys** (the owner sets them, never in code): `SHARE_PUSH_KEY` (32 characters or
  more) on the web service and the enrich-worker; `SHARE_PUSH_URL` on the worker only
  if the web origin is not the origin of `AIARK_AUTO_ADD_URL`.
- **Tests.** `node --env-file=.env.local scripts/test-sharing.mjs` (local, 178 checks,
  `SHTEST_` clients and `.shtest.example` leads, a made-up stand-in filter; it runs
  the location backfill twice, as test-aiark does, and puts the settings and the
  `location_backfill` row back; its EXPLAIN checks turn off the planner's
  small-table shortcuts, because the local leads table is small).
  `node --env-file=.env.local scripts/test-share-push.mjs` (local, 118 checks,
  `SPTEST_` clients, the campaign search and Bison stubbed, no network; the push
  worker's statements and stop rule are read from its file and run in transactions
  that are rolled back; the settings route's three new keys).
  `node --env-file=.env.local scripts/test-share-gaps.mjs` (local, 95 checks,
  `GSTEST_` clients and `.gstest.example` leads, no network: the settle's rules and
  statements, with the push worker's own texts and statements read from its file;
  the Exports Retry; the retry window after settling; never sending twice; the
  refusals; and the held and job routes through the TypeScript loader with a
  stand-in campaign search and push route). It refuses to run while the database
  holds share jobs, shares or lead lists that are not its own, an ended share push
  not settled, a failed push item, or a cancelled push with items still pending.
- **Rollout.** Apply 133 and 134 before deploying. Redeploy location-worker
  (cron_runs), upload the enrich-worker, redeploy push-worker and its install
  workers. Update every copy of the repo used for folder imports: an old copy
  imports fine, and its batches show as "no lead list". The settle and the refused
  pushes (2026-11-20) need no migration and leave push-worker as it was: deploy the
  web app (Retry route, Held tab, job detail) before or with the enrich-worker
  upload, because an old Retry route could reopen a share push a new worker has
  settled.

## Weekly top-up (migration 135, 2026-11-20)

Every week the top-up flags each Active cleaning client's places that hold fewer
good leads than the client's minimum, and can buy more with AI Ark people pulls
limited to those places, inside a weekly credit budget. What a pull adds reaches
leads through the automatic AI Ark add, and from there sharing (own_topup into the
client's own campaigns, behind the same push switch). Built on 2026-11-20;
everything ships off.

- **The setting** (`enrich_settings.weekly_topup`, 135): `enabled` false;
  `client_types` ["Cleaning", "Canada Cleaning"] (matched trimmed, any case);
  `default_minimum` 500; `pull_mode` "off" (prepare or auto; anything else reads
  off); `pull_tags` []; `weekly_credits` 25000 and `client_weekly_credits` 25000
  (credits over the last 7 days, in all and per client); `max_pull_size` 1000;
  `pulls_per_day` 3 (0 to 4). Switches: `weekly_topup` (enabled, and the client's
  type on `client_types`), `topup_pull` (that, `pull_mode` prepare or auto, and the
  tag on `pull_tags`). Edited on the Companies settings sheet
  (`cleanWeeklyTopup`).
- **The minimum** (`client_targeting.min_leads_per_place`, empty means
  `default_minimum`). Set in the Rules dialog; `PUT /api/clients/targeting` sets or
  clears it when sent (a whole number 1 to 100,000, or null) and keeps it when left
  out; the sheet sync never writes it.
- **Coverage** (scripts/lib/coverage.mjs, the one computation for the refresh
  script, the coverage route and the pass): "available" leaves out the general
  inboxes the loaded Clay General inboxes filter matches (whether or not the
  never-contact apply has run; nothing changes while no filter is loaded), and the
  live count of `/api/clients/availability` does the same. The refresh writes each
  client's own minimum as its `threshold` (`--threshold N` forces one number for
  all); the coverage route's default is the client's minimum, and the Leads page
  (Recheck included) no longer sends 500. Before 135 the refresh and the route fall
  back to the default minimum.
- **topup-worker** (scripts/topup-worker.mjs, `npm run topup-worker`, hourly Railway
  cron, build command `echo 'worker service: no next build'`, DATABASE_URL only: it
  creates AI Ark runs, which the enrich-worker works with its own key). Each firing
  (scripts/lib/topup/run.mjs) holds a `worker_locks` lease named `topup-worker`, has
  a 50-minute watchdog and works for at most 40 minutes, in this order:
  - **(a) Cancel:** queued or running top-up runs (`filters ? 'topup'`) of clients
    that `fn_client_receive_block` blocks are cancelled, the reason as stop_reason.
    Runs started by hand are never touched; the Low places tab lists those going
    for clients that cannot receive (below).
  - **(b) The pass** (scripts/lib/topup/pass.mjs): when `weekly_topup` is on and the
    last finished pass is 7 or more days old, or someone pressed Run now. It visits
    every Active or Healthy client. Covered types get flag rows (`topup_flags`):
    `low` (fewer good leads than the minimum), `unresolved` (a place the geo
    reference does not know; never bought for), or one row `all_ok`, `no_places` or
    `no_rules`. Every other client gets one `not_covered` row. Every row carries
    `receive_block` at pass time. A stored coverage row is used only when it is
    newer than the rules, under 24 hours old and counted with the current filter
    (`payload.generalInboxFilter`); otherwise coverage is computed again and stored.
    A pass carries on across firings through `clients_done`; a client that fails two
    firings is left out and named in `counts.failed_tries`; a pass still open after
    3 days ends as error, and after an error the schedule waits 6 hours. The pass
    also counts "free first" (below).
  - **(c) Pulls** (scripts/lib/topup/pulls.mjs), only for clients with
    `flagOn("topup_pull")` and no receive block. A pull covers the client's low
    places the geo reference knows (at most 200); its requests come from
    `buildRequests` on a copy of the rules holding just those places, exclusions
    kept. Size is the sum of (minimum minus available), capped by `max_pull_size`;
    the brake is `brakeFor` (scripts/lib/aiark/runs.mjs). A client that is not
    exactly "Cleaning" (Canada Cleaning included) needs saved people filters, else
    the flag says `no_people_filters`. In prepare mode a manager counts and starts
    the pull on the Low places tab. In auto mode the worker starts it (single
    strategy, no count, live; `TOPUP_RUN_MODE=demo` for local work). An auto pull
    that cannot start yet (budget, `pulls_per_day`, a run going, the enrich-worker
    off) waits as prepared and is tried hourly, and shrinks to fit the budget left;
    a refusal that will not fix itself sets it to skipped. A new pass expires older
    pulls nobody started.
  - **(d) Never contact:** the never-contact inboxes sweep (next section).
- **Budget** (scripts/lib/topup/budget.mjs; credits over the last 7 days, in all and
  per client): used is the credits of top-up runs created in the window plus the
  credits of their counts (`topup_pulls.count_credits`); reserved is, for each
  top-up run still going, its brake (`topup_pulls.brake`, rewritten to the run's own
  brake when it starts) minus what it has used. A start needs used + reserved + its
  brake within both `weekly_credits` and `client_weekly_credits`; a count also adds
  its searches. `pulls_per_day` counts pulls started since 00:00 UTC, including ones
  a manager starts. Live and demo runs both count.
- **AI Ark.** scripts/lib/aiark/start-run.mjs is the one start function (the run
  route's checks: one run per client, the worker online for live, saved or standard
  people filters, versions, plan blockers), used by `POST /api/aiark/runs` and the
  worker; src/lib/aiark/server.ts re-exports its helpers. The runs and count routes
  take optional `places` (only the client's own include entries) and `topupPullId`
  (a prepared pull of that client with the same places). A top-up start marks
  `aiark_runs.filters.topup = {pass, pull, places}` and must run as single and at
  most its prepared size (a manager may start it smaller). A count for a top-up pull
  adds its credits to `topup_pulls.count_credits`. runs.mjs cancels a claimed top-up
  run before any paid call when its client can no longer receive. The runs route's
  error answers now carry `code`.
- **Automatic adds** (answers file D-AUTOADD): production already sets
  AIARK_AUTO_ADD_URL and AIARK_AUTO_ADD_KEY, so finished top-up pulls are added to
  leads, and reach sharing, on their own.
- **Low places tab** (on the Sharing page) and its routes: `GET /api/topup`
  (manager: the latest pass and its flags per client, available against minimum,
  action, run link, "Copy list", the client's tag count, prepared pulls, the budget
  used and reserved) and `POST /api/topup/run` (admin, audited `topup_run_now`;
  refused while the top-up is off or a pass is open). Count and Start of a prepared
  pull go through the AI Ark count and runs routes with `topupPullId` (manager).
- **Free first** (plan 2.4, scripts/lib/topup/free-first.mjs, 2026-11-20). For each
  covered client with a low city place, the pass counts the leads already in the
  database that a place fix would count there, at no cost:
  - `partial`: contactable leads with location_status `partial`, no location_id and
    city text, in the (country, state) of its low city places. They count for no city
    place today, and the Locations page cannot fix them yet. State-wide low places
    get no partial count (partial leads already count there).
  - `unresolved`: contactable unresolved leads whose place text (the Locations
    page's queue text, lower-cased, letters only) is the key of one of its low
    cities, in any state, so a same-named city elsewhere counts too.
  - Contactable is coverage's `ELIGIBLE` and, while a General inboxes filter is
    loaded, not a general inbox it matches. Once a pass it also counts every
    unresolved lead (`unresolved_total`, no filter).
  - Stored on the pass as `counts.free_first`: `at`, `unresolved_total`, `states`
    {"US|IL": n} and `clients` {tag: {partial, unresolved, states, cities}};
    `cities` lists low cities with unresolved leads, most first, at most 10.
  - Each state and the unresolved map are counted at most once a firing; states an
    earlier firing of the same pass counted are read back from the pass. Each
    statement runs in its own read-only transaction with a 120 s `SET LOCAL
    statement_timeout`, through the state and location status indexes. A count that
    fails reads "not counted" (null) and never stops the pass; a client re-flagged
    with no low city loses its entry; the finished pass keeps `free_first` next to
    `failed_tries`. Nothing is counted when the tab loads.
  - The Low places tab shows the total with a link to `/locations?tab=unresolved`
    (the Locations page opens its Unresolved queue for that parameter), a "Free
    first" pill per client and a line in its open part. A pass from before this has
    no `free_first` and shows nothing new.
- **Runs started by hand** (plan 2.7, scripts/lib/topup/hand-runs.mjs). `GET
  /api/topup` also lists AI Ark runs started by hand (`aiark_runs` without
  `filters.topup`) that are queued or running for a client `fn_client_receive_block`
  blocks now: live, read only, oldest first, with who started each (full name, else
  email) and the reason. The hourly cancel never touches them; the tab says to cancel
  one on the AI Ark tab. Shown whether or not the top-up is on; Companies pipeline
  runs are not listed. Until the first good Groups tab read after 132, every hand run
  going is listed ("not on the Groups tab").
- **Tests.** `node --env-file=.env.local scripts/test-topup.mjs` (local, 105 checks,
  `TPTEST_` clients, the AI Ark demo transport only, no paid call). It refuses to
  run while the database has an open pass, a top-up run or pull, an AI Ark run due or
  a lease. `node --env-file=.env.local scripts/test-topup-gaps.mjs` (local, 76
  checks, `GTTEST_` clients, `.gttest.example` leads, made-up users and a made-up
  stand-in filter, no network, no AI Ark run worked: free first and the hand-run
  list, with plan checks on 2,000 seeded leads). It refuses to run while the
  database has an open pass, a topup-worker lease, a `GTTEST_` leftover or a lead
  with an empty email.
- **Rollout.** Apply 135. Redeploy client-sync (until it runs this code the pass
  computes every covered client's coverage again once a filter is loaded), upload the
  enrich-worker (the slice check), and the owner creates the topup-worker service.
  Flags first; pulls in prepare mode for a few clients before auto. Free first and
  the hand-run list (2026-11-20) need no migration: the web app shows them, and the
  topup-worker must run this code for the pass to count free first. While
  `weekly_topup` is off no pass runs, so the free-first fields stay empty.

## Never-contact general inboxes (migration 136, 2026-11-20)

The client's Clay General table runs its paid and sending steps only for
inboxes its exclusion filter does not match (legal, complaints, no-reply and the
like). The client wants those inboxes never contacted and not counted as good leads.
The filter is the client's own text: it lives only in the database (`enrich_originals`,
the inboxes kind), is read from there by a seed step and stored in the setting, and
is never in the repo, a migration or a log. Built on 2026-11-20; ships off, with no
filter loaded.

- **The setting** (`enrich_settings.never_contact_inboxes`, 136): `enabled` false,
  `pattern` null, `source`, `sha256`, `read_at`, `rows_per_day` 5000, `chunk_rows` 500.
  The filter is "loaded" only when `inboxPatternOf()` (scripts/lib/enrich/settings.mjs)
  and its SQL twin `fn_never_contact_inbox_pattern()` take it: 1 to 4,000 characters
  of letters, digits, `@ _ . -` and the escape `\.`, alternatives joined by `|`, none
  empty, and a sha256 that matches. Switch `never_contact_inboxes`: enabled and
  loaded. The settings sheet edits only `enabled` and the pace
  (`cleanNeverContactInboxes`, merged over the stored row so the filter keys stay; it
  refuses switching on while nothing is loaded) and shows the filter as loaded or
  not, with its source, read time and the first 12 characters of the sha, never the
  pattern.
- **Scope.** Only `email_type = 'general'` leads are ever looked at: the filter also
  matches law-firm domains, so a personal address is never touched.
- **Seed:** `node scripts/never-contact-inboxes.mjs --seed [--variant v]` (default
  variant `default`) takes the `!/<re>/i.test(...)` filter that most of the General
  table's run conditions share. It must contain `customerservice@`; a tie or none is "not
  loaded". It stores pattern, source, sha256 and read_at, prints the source, the
  number of parts and the first 12 characters of the sha, never the filter, and
  leaves the switch and the pace alone. Reading a different filter stops any apply
  that is going.
- **Dry run:** `--dry-run`, or "Count now" on the General inboxes tab (admin). It
  counts matching general inboxes not yet on the list, with a count and up to 5
  addresses for each part of the filter, and stores a `dry_run` row
  (`never_contact_inbox_runs`). It writes no mark. The tab and the CLI show each part
  with its count and sample, never the whole pattern as one string.
- **Apply** (admin, only after the owner approves the count; never automatic): it
  must name a dry run of the current filter made within 24 hours, with the switch
  on. The topup-worker then sweeps leads in `(created_at, id)` order, in windows of
  20,000 leads, up to the dry run's bound, passing up to `chunk_rows` matching ids a
  call to `fn_suppress_general_inboxes`, at most `rows_per_day` a UTC day. Once the
  backlog is done it follows new imports (leads created up to 5 minutes ago) while
  the switch is on (state `following`). **Stop** is admin only. Dry runs, applies and
  stops are audited (`never_contact_inboxes_dry_run`, `_apply`, `_stop`).
- **The one writer.** `fn_suppress_general_inboxes(lead_ids, sha256, run, by,
  by_name)` is the only writer of the reason `clay_general_filter`; nothing else in
  this build writes `suppressed_emails`. It refuses while the switch is off, the
  filter is not loaded or the sha differs, and enforces the daily cap itself. It
  inserts into `suppressed_emails` (ON CONFLICT DO NOTHING, so an address already on
  the list keeps its reason), sets `leads.is_suppressed` and queues the Bison
  unsubscribe with `fn_enqueue_bison_unsubscribe(emails, 'unsubscribe', by)`, as the
  Never contact action does.
- ⚠ **Limits.** The Bison unsubscribe is one-way in practice: "Restore all" for the
  `clay_general_filter` group on the Admin page lifts the block and queues a
  reactivate on Bison for every address in it. Leads with no created_at are never
  swept, and leads inserted with an old created_at (only import-bison-drive.mjs does
  that) land behind the cursor.
- **Tests.** `node --env-file=.env.local scripts/test-never-contact-inboxes.mjs`
  (local, 70 checks, `NCTEST_` clients, `.nctest.example` addresses and made-up
  variants `nctest_a` to `nctest_g` with made-up stand-in filters, never the real
  `default` variant).
- **Rollout.** Apply 136; on production the lead runs the seed, then a dry run; the
  owner approves the count; then the switch goes on and an admin applies.

## Database backfill (migration 138, 2026-11-21)

Overlap sharing looks only at an import's new leads. The database backfill looks
at leads already in the database: each hourly firing finds, for each client on its
list that can receive, leads that fit the client's rules and places and were never
sent, shared or tagged for it, and queues them for the client's campaigns as
shares. From there the existing share push takes them (Active or Draft campaigns,
`push_options.source` `share`), so no push file changed. Built on 2026-11-21 with
everything off; no service runs it yet (the owner creates `backfill-worker` later).

- **The setting** (`enrich_settings.database_backfill`, 138), read by `backfillFrom`
  in scripts/lib/backfill/settings.mjs, never through scripts/lib/enrich/settings.mjs
  (the push-worker imports that file): `enabled` false; `tags` []; `mode` "preview"
  (anything but "apply" reads preview); `max_per_run` 5000 (1 to 50,000);
  `max_minutes` 40 (5 to 50); `recheck_days` 7 (1 to 90); `untagged` true (take leads
  carrying no client's tag, besides leads of other clients of the pool). A value out
  of range reads as its default. Edited on the Companies settings sheet ("Database
  backfill": on, mode, clients with a button that adds every Active client of a type,
  the caps; `cleanDatabaseBackfill`, merged over the stored row, written only when it
  changes). For its shares to be written a client also needs overlap sharing's push
  list (`flagOn("share_push")`), and the caps a firing and a day are overlap
  sharing's `push_max_per_job` and `push_max_per_day`.
- **Who is served:** the listed clients. A client is skipped, with the reason in the
  run's counts, when it is not a client, cannot receive (`fn_client_receive_block`),
  is isolated (its leads are never offered to others either), is not on the push list
  (apply mode only), has no places, or has reached the day cap. Clients with a place
  under their minimum go first, then the least recently served, then tag order. A
  client tagged `DATABASE` stops the firing with an error run.
- **Where it reads:** an include entry with a city and a state is a city place (its
  geoname ids resolved as `fn_location_entry_condition` does; an unknown city is never
  read); one with only a state is a state place. Places under the minimum
  (`min_leads_per_place`, else `weekly_topup.default_minimum`) are read first, fewest
  available first from the stored coverage, then the rest, then the uncounted. A place
  is read a window of lead ids at a time: the uuid space is cut by its first byte, one
  window up to 50,000 leads, else the smallest power of two that leaves at most 25,000
  a window (at most 256). The statements use `idx_leads_state_code` or
  `idx_leads_location_id` with `leads_pkey` for the id range, never a scan of `leads`.
- **Cursors** (`share_backfill_cursors`, one per client and place): a pass's windows
  and the next one to read. A window is passed once its shares are written; a window
  a cap stopped is read again at the next firing. A done place is read again after
  `recheck_days`, or at once when the client's rules change
  (`client_targeting.updated_at`). A place removed from the client's list loses its
  cursor. A preview never writes a cursor.
- **What a window decides** (scripts/lib/backfill/decide.mjs): candidates are the
  place's contactable leads that do not carry the receiver's tag; then
  `fn_share_fits`; then `other_pool` (a lead of a client in another pool, isolated
  clients included) and `untagged_off`; then, as sharing decides them,
  `filtered_inbox`, `already_sent`, `in_flight`, `already_shared` and
  `same_install`. `already_shared` means ANY earlier share row of the lead for the
  client, so a lead is offered to a client once and an undo is final. `same_install`
  means a group mate's push, a live share to a group mate, or an owner in the
  receiver's Bison group whose own rules the lead fits. Anything left is shared, with
  the include entry it matched. "Already in one of the client's campaigns" is checked
  when the push runs (the Bison mirror drops them, as for every share).
- **Writes** (apply mode): one transaction per client and window under
  `pg_advisory_xact_lock(hashtext('share-backfill:' || tag))`, reading the switch, the
  push list, the receive rule and today's count again first. The firing's first write
  makes an `upload_batches` row (type `backfill`, label "Database backfill", kept off
  the Uploads page) and a `share_jobs` row (kind `backfill`, origin `DATABASE`,
  applied). Each share is a `lead_shares` row: outcome shared, applied, `applied_by`
  null, push_state queued. From there the share step's push timer and the share push
  take them like any share (Held tab, settle, Push shared, Undo, and the tag writer
  behind `write_tags`, which writes "Shared from DATABASE to <client>"). A firing that
  shares nothing makes no batch and no job.
- **Caps:** 1,000 a client a firing and 2,000 a client a UTC day (counting every
  source, as sharing's cap check does); `max_per_run` a firing; `max_minutes` of work,
  each client getting at most max(60 s, time left / clients left). A cap reached
  mid-window writes only what it allows, in id order.
- **Runs** (`share_backfill_runs`): one row per firing, preview or apply, with counts
  per client and how it ended: done, stopped (`time`, `run_cap`, `switched_off`) or
  error. A lead's email is never written there.
- **The cron script** `scripts/backfill-worker.mjs` (`npm run backfill-worker`;
  `--preview` runs a preview firing even while off, writing its run row only; `--tag
  X` serves only that client). It needs DATABASE_URL only, takes a `worker_locks`
  lease named `backfill-worker`, and has a 50-minute watchdog. When off, or without
  138, it logs one line, exits 0 and writes nothing.
- **The Backfill tab** (Sharing page): `GET /api/sharing/backfill` (manager) shows the
  switch and caps, warns when it is on and no firing ran in 2 hours ("the
  backfill-worker service may not be running"), and lists the newest 20 runs and the
  listed clients with their passes. `?preview=TAG` is a read-only preview of one client
  (25 s at most, else 504). On a database without 138 the route answers `ready: false`
  and the tab says so; every other code path reads such a database as before.
- **Known limit:** like the push gate, candidates are read by a lead's primary place
  only (`location_id` or `state_code`); a lead's other locations are not read.
- **Tests:** `node --env-file=.env.local scripts/test-backfill.mjs` (local, 107
  checks, `BFTEST_` clients and `.bftest.example` leads, no network but the local
  Supabase API). It applies 138 twice and runs its back-out in a transaction that is
  rolled back, and it refuses to run while foreign share jobs, shares, backfill runs
  or cursors exist, while a `backfill-worker` lease is held, or while a client is
  tagged `DATABASE`.
- **Rollout.** Apply 138 in the SQL editor (the code reads a database without it, so
  any order works) and deploy the web app. Later the owner creates the
  `backfill-worker` service (hourly, build command `echo 'worker service: no next
  build'`). Switch it on in preview for a few clients and read their previews and runs
  on the Backfill tab; then put those clients on overlap sharing's push list and set
  the mode to apply.

## Question variables (migration 139, 2026-11-23)

A client can send its own question variable instead of the default `{QUESTION}`: a
Bison custom variable such as "acme-os question", written `{ACME-OS QUESTION}` in
campaign copy, whose value the enrich-worker writes for the leads about to be pushed
(a research call per company with web search, then a question call per lead), and
which the push sends with the batch. Built for OS clients (client type OS, or a tag
with an isolated ending, default "-OS"), offered for every client. **Ships off:**
`enrich_settings.question_variables` is `{enabled: false, tags: []}`, and nothing is
written, checked or sent for a client until it is on and lists that client
(`questionSwitchOn`, `scripts/lib/questions/settings.mjs`).

- **The data** (139, all server-only: RLS on, no policies): `question_variables`
  (name lower case and unique, never one of the 11 fixed names; services, client
  context, a research prompt, a People and a General question prompt, max words 4
  to 40; `version` for saves, `prompt_version` bumped by any change to what gets
  written; archived, not deleted) with `question_variable_log`;
  `client_question_settings` (a client's choice, null = the default `{QUESTION}`);
  `question_research` (one answer per variable and company); `lead_question_values`
  (one value per variable and lead: done, error or skipped; an error never replaces
  a done value); `question_jobs` and `question_job_items`; and
  `push_batches.question_variable_id` / `question_variable_name`. Names, copy tags
  and the OS rule: `scripts/lib/questions/names.mjs`.
- **Placeholders** (`scripts/lib/questions/render.mjs`): `{{Company}}`, `{{Company
  Website}}` (the domain, else the email's), `{{Category}}`, `{{Sub-Category}}`,
  `{{Additional Category}}`, `{{Title}}`, `{{City}}`, `{{State}}`, `{{First Name}}`,
  `{{Services}}`, `{{Client Context}}`, `{{Service Area}}` and, in the question
  prompts, `{{research.<field>}}`; names match in any case and spacing. The research
  prompt takes company-level ones only (its answer is shared by the company's
  leads). An unknown name, an empty pair, an unclosed `{{` or a stray `}}` is refused
  at save. `{{Service Area}}` is the pipeline's own service area (`serviceAreaFor`,
  see "Places edited by hand win"), read by `scripts/lib/questions/service-area.mjs`.
- **The writer** (`writer.mjs`; db, fetch and env are handed to it, so the tests run
  offline): research once per company (`company_key` = the domain, else
  company|city|state; a done answer of the current prompt version is reused) on the
  OpenAI Responses API with `web_search` (at most `max_searches` calls; 0 sends no
  tool) and a strict schema `{company_summary, service_spaces, best_fit}`, on
  `research_model`, else the pipeline's `people_claygent` model; then a question per
  lead (the People prompt for a personal address, the General prompt for anything
  else; no tool; strict `{question}`; `question_model`, else `people_question_ai`).
  The answer must be at most max words, with no long dash and no curly brace: a broken
  rule is asked once more with a short correction, then dashes become a comma or a
  space and braces are taken out; still too long, the value is an error "over N
  words". The value is the answer with its first letter lower case, as Clay's
  "question" column writes it. Priced as the pipeline's AI steps (`openAiCost`);
  every call adds to `enrich_spend_daily` kind `openai_usd_questions`, its own kind:
  the pipeline's caps are untouched and the Companies tab's spend pills do not show
  it (the jobs card does). At or over `usd_per_day` the job pauses until the next UTC
  day.
- **Jobs** (`jobs.mjs`, `gather.mjs`): a job writes the variable for the leads the
  export popup's push would send for the same selection (the push-batch route's
  checks, copied in `src/lib/questions/selection.ts`, and the push-worker's
  `gatherCycle`, copied in `gather.mjs`; the suite pins both), minus leads holding a
  current done value unless `rewrite`, at most `maxLeads` (else 250,000). It goes
  queued, gathering (a snapshot in pages of 5,000, `SET LOCAL` only), running (slices
  of `concurrency * 5` items, `concurrency` at a time, 3 tries a lead), then done,
  error or cancelled. One step holds a job at a time (a claim token, taken over after
  10 minutes). A job pauses with its reason (the switch off for its client, the
  variable archived, the day's budget, no OpenAI key or model, a key or billing
  refusal) and resumes by itself. Finished jobs' items are not pruned yet.
- **The enrich-worker** runs one question step a loop, not awaited, on a pool of its
  own (3 connections), looking every 10 s while idle; its heartbeat lists the
  capability `question_jobs` and a `questions` block, and the routes start no job
  while the worker running lacks it. Without 139 the step logs once and idles.
- **Routes** (`src/app/api/questions/`, `requireRole` + `withTx`, audit lines with
  lengths only; answer types in `src/lib/questions/types.ts`): `variables` (GET the
  client's choice and every variable, manager; POST create, admin, 201),
  `variables/<id>` (GET, manager; PUT with `version`, admin, 409 `{changed}`),
  `variables/<id>/archive` (admin), `client` (PUT the client's choice, manager),
  `context` (the onboarding sheet's target answer, for "Fill from onboarding"),
  `bison` (GET whether each of the client's installs, `b2b_instance` and
  `b2c_instance`, has the variable, live; POST makes it where missing, admin),
  `readiness` (counts over the push set, read only, 20 s, else 504), `jobs` (GET the
  20 newest; POST start, 409 without the worker's capability, with the switch off, or
  with a job of the same client and variable open), `jobs/cancel`, `values` (the
  newest values for review, never an email) and `copy-check` (whether each picked
  campaign's copy uses `{X}`, and whether it still uses `{QUESTION}`; 20 campaigns at
  most).
- **The Clay tab:** Client setup, Question variable (`question-variable-tab.tsx`): the
  client's choice (Default `{QUESTION}` or a variable), the OS badge, the switch and
  worker state; the editor (name fixed after create, with its copy tag and rules;
  services; client context with Fill from onboarding; the three prompts with
  placeholder chips; max words; Start from another variable; Save with `version`, a
  409 loads again; Archive and Restore); a Bison card with Create in Bison; the jobs
  card (progress, spend, note, cancel; read every 4 s while one is open); the newest
  20 values. Edits are admin only. No job starts here: jobs start from the export
  popup, where the selection is.
- **Settings** (Companies tab, Settings sheet, admin): Question variables: on or off,
  the clients, OpenAI dollars a day, max words (a new variable's default), most web
  searches, the research and question models.
- **The export popup** (`column-selector.tsx`, `question-variable-row.tsx`): a
  Question variable row in the client's panel, for every client, open and highlighted
  for an OS client; picking one saves the client's choice. With the switch on for the
  client and a variable picked: "N of M leads have {X} · K to write (about C
  companies)" for the popup's selection (`src/lib/exports/push-selection.ts` builds the
  same selection the push sends), "Write {X} for K leads" starts a job and follows it,
  an install without the variable blocks the push ("Create {X} in Bison first", with a
  link to `/leads/clay?setup=TAG&tab=question`), and a picked campaign whose copy does
  not use `{X}` gets a warning. The confirm says "Leads without {X} are skipped".
  `questionVariableId` is sent only with `clientTag`.
- **The push** (`POST /api/bison/push-batch`): `questionVariableId` only with
  `clientTag`; 400 when it is not an id, the switch is off for the client, or the
  variable is unknown or archived. The batch stores its id and name; the audit
  metadata gets the name, never a value. The Exports page shows `{X}` beside the
  client tag. A push without one is stored and answered exactly as before.
- **The push-worker** (`scripts/lib/push-question-var.mjs`), for a batch that names a
  variable: the cycle reads its items' done values once, one statement per variable
  (a value of an older prompt version is sent as written); a lead with no value is
  skipped, "no {X} written yet"; before the first create or attach on an install it
  checks the install has the variable (GET /api/custom-variables, cached 10 minutes, a
  miss read again after 1 minute) and else fails the lead, "{X} isn't set up on
  <install>: create it on the Clay tab"; a new lead gets it after the 11 fixed names;
  a lead the install already holds gets a PATCH with only that variable, unless it
  holds the same value (PUT clears every field it is not sent, so it is never used for
  this; after the "taken" PUT a PATCH follows). A batch whose variable was deleted
  after it was queued skips its leads. For every batch, Bison's missing-variable
  error is read for the whole name (quoted, or up to ". Please"); only the 11 fixed
  names are learned and dropped, and any other refused name fails the lead at once
  with Bison's message (it used to loop 7 passes). Share and top-up pushes and
  `scripts/queue-repush.mts` make batches without a variable.
- **Tests:** `node --env-file=.env.local scripts/test-question-variables.mjs` (161
  checks, about 2 s; made-up `XQ3A-OS`, `XQ3B` and `XQ3C` clients and
  `.xq3.xxtest.example` leads; OpenAI and Bison stubbed; it refuses while a worker's
  heartbeat is fresh): placeholders, the writer's rules, the gather against the
  push-worker's own `gatherCycle` (cut from its source) and the pinned lines, every
  route through the TypeScript loader, the Bison routes, jobs end to end, the settings
  and the worker wiring. `node --env-file=.env.local scripts/test-push-question-var.mjs`
  (94 checks, about 2 s; made-up `XQ4A-OS`, `XQ4B` and `XQ4C-OS` clients and `xq4`
  variables): the pure module, the selection helper against the old push body, the
  push-worker run once per made-up install (`PUSH_WORKER_ONCE=1`) against a made-up
  Bison, and the push routes; it needs no other active push batch locally. Both need
  139 locally and the shared database lock.
- **Rollout** (migration 139 as a whole: this section, "Per-client prompt edits" and
  "Places edited by hand win"; everything ships off): apply 139 first. Deploy the web
  app and upload the enrich-worker together: the worker compiles clients' tables too
  (an older one drops prompt edits and the `prompt_source` marks when it recompiles a
  client's tables), runs the `service_area` column (an older one fails that cell:
  upload it before any client is on People runs or personalisation) and runs the
  question step (the routes start no job until its heartbeat lists `question_jobs`);
  save no prompt edit until both run this code. Redeploy client-sync and
  targeting-worker, which run the sheet sync: an older sync ignores `locations_locked`
  and would overwrite places edited by hand. Redeploy push-worker and its four install
  workers while no batch is processing, all before the question variables switch is on
  for any client: an older push-worker ignores `question_variable_id` and would push
  those leads without the variable.

## Automatic push of promoted leads (migration 140, 2026-11-24)

Clay's General table pushed each approved inbox straight into the client's Email Bison
campaigns. Promotion stopped at the leads table, so a person had to push from Leads,
Export. The switch `promotion.auto_push` (ships off; "Push into campaigns" on the
Companies tab's settings sheet, beside "Promotion into leads"; it covers the clients on
`promotion.tags`, flagOn `promotion_push`) pushes the leads a promotion round makes into
the client's campaigns, the way an Exports push of those rows would.

- **Queued at the settle.** While the switch is on (and 140 is applied: `startPromote`
  checks both), `finishPromote` marks each contact it settles 'added' `auto_push_state
  = 'queued'` in the same fenced statement, so a contact is queued once and only for a
  lead its own batch made. A contact whose lead was there first (in_database, in_bison,
  never_contact) is never queued, and neither is one settled while the switch was off:
  nothing older is pushed unasked. The `add_to_database` cell's note says so.
- **A batch's final status comes after its settle** (`importAndSettle`). Until then the
  batch stays live, so another round never retakes its contacts and settles them as
  already in the database (which would lose their push), and the push never takes a
  round that is still being settled.
- **Ready once placed.** The push worker checks the client's targeting again at push
  time, where `require_location` needs a country: a lead pushed before its place is
  known is skipped there. The import leaves a lead's place to the location job, so
  since 2026-11-26 promotion places a batch's new leads itself, right after the settle
  and before the batch's final status (`placeAdded`), with the location job's own
  passes, now in `scripts/lib/lead-places.mjs` and called by
  `scripts/backfill-lead-locations.mjs` too: what it writes for a lead is what the cron
  would have written. Only the batch's 'added' leads, in one transaction (30 s at
  most); a failure is logged ("placing the new leads of … failed") and changes nothing
  else. A round is ready as soon as nothing is left for the location job to write for
  any of its leads (`leftToPlaceSql`: each placed, or one the job leaves as it is, with
  no place text or a state text naming no state, so an unplaceable lead never holds a
  round), or as before: a location run that started after the round finished
  (`cron_runs.location_backfill`, as the share step waits), or 180 minutes after it
  (`PUSH_WAIT_MINUTES`), which is what a failed placement leaves it to. A round's two
  batches (made in one transaction, one `created_at`) go together, and nothing is taken
  while a round of the client is still importing (`scripts/lib/enrich/promote-push.mjs`).
  The push's targeting check at push time is unchanged.
- **Asked by the worker.** On the promotion minute, beside the promotion asks but with
  a busy flag of its own, the enrich-worker asks `POST /api/companies/promote/auto/push
  {tag}` (Bearer `AIARK_AUTO_ADD_KEY`, the `AIARK_AUTO_ADD_URL` origin: no new setting;
  the path is under the middleware's `api/companies/promote/auto` exception) for a
  client with ready leads, at most once every 2 minutes per client. Its heartbeat lists
  the capability `promotion_push`.
- **The push** (`src/lib/companies/promote-push.ts`): the client's campaigns read live
  with the export popup's own search (any error, "partial" included: 409, the leads stay
  queued for the next ask), picked exactly as the popup pre-selects them
  (`autoPickCampaigns`: every campaign that takes a lead bucket, or none on a clash;
  TASK-5B Step 2), then sent through the push route's
  own checks, now in `src/lib/bison/push-batch-core.ts` and used by the route too
  (campaign ids, installs, Nurture, archived, lead ids, the sides across installs, the
  group to save), and stamped as the route stamps them, the routing worked out over the
  pick and the campaigns it left out. Those are named in the answer (`left_out`) and at
  the end of the batch's audit line ("Left out: …"). In one transaction under
  `pg_advisory_xact_lock(hashtext('promote-push:' || tag))` it queues ONE `push_batches`
  row: those campaigns, exactly the ready lead ids (at most 25,000), the client's tag, no
  email side, no filters, `created_by` NULL, the fit gate's status, and `push_options`
  `{ includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false, source:
  "promote", skipAlreadySent: true, force: true }`. The same transaction marks exactly
  those contacts 'pushed' with the batch (fenced on 'queued'). An empty id list is never
  inserted. The worker treats a `promote` batch as any batch (not a share source), and
  the push route's 24-hour guard leaves it out, as it leaves shares out. The audit log
  gets a `bison_push_batch_queued` row worded as the route words it.
- **Held or dropped, with the reason** (`auto_push_note`, the cell's note, a
  `promotion_push_held` or `promotion_push_dropped` audit row, and the fit panel's "Into
  campaigns" line with the last held reason). Held, left for a push from Leads, Export
  and never taken again: nothing picked (the popup's own reason, for example no
  campaign named "TAG: …", or two taking the same lead bucket on one install), a route check refusing, no
  picked campaign on the lead's B2B or B2C side (Clay put a freemail inbox in the B2C
  install), a Mimecast address (the Leads page and shares leave Mimecast out by
  default), the client's question variable (its new leads have no value written for
  it), or the client missing from `client_tags`. Dropped: the lead is gone, or it is in
  one of the client's pushes already.
- **Migration 140** adds to `enrich_contacts` `auto_push_state` (queued, pushed, held,
  dropped), `auto_push_note`, `auto_push_batch_id` (no foreign key) and `auto_push_at`,
  two validated checks (a state only on an 'added' contact; a pushed one names its
  batch) and a partial index on `(client_tag, auto_push_state)`. The settings sheet
  refuses to switch the push on until 140 is applied, and no code reads the columns
  before. Back-out steps are at the end of the file.
- **Rollout:** apply 140 by hand, then deploy the web app and the enrich-worker (until
  the new worker runs, the fit panel says "The worker running does not push yet"), then
  switch "Push into campaigns" on. The push-worker needs no change. The placement at
  once needs no migration: the web app places, and the worker's ask and the web app's
  push read the new readiness; with either one older, rounds wait for the location
  cron as before.
- **Tests:** `node --env-file=.env.local scripts/test-auto-push.mjs` (local database
  only, 140 applied, under the shared lock; made-up `APTEST_` clients on two made-up
  installs, `*.aptest.example`, whose campaign search a stand-in answers; no network;
  about 2 s): the switch and the sheet, switched off, the queue, the wait for places
  and the wait limit when the placement fails (a made-up failure), the placement at
  once (before the batch's final status, ready and pushed with no location run,
  unplaceable leads never holding a round, one left for the job holding it, and the
  location backfill, run once on twin leads, writing exactly what the promotion
  wrote), one forced batch for exactly the new leads, never twice (a second ask, a
  second round, two asks at once, a retried settle), held and dropped with their
  reasons, the route's key, the worker's ask and wiring, the fit panel.

## 50K campaign cap, step 1: the push guard (2026-12-04)

The team's rule (2026-12-02): no campaign holds more than 50,000 leads. Step 1
is the push worker's guard; the trim of over-cap campaigns (step 2) and the
1st/15th refill (step 3) come later. ReplyRouter caps its own attach paths
(its hard-reset import records each lead it holds as a skipped push item with
the same reason, for the refill).

- **Switch:** `enrich_settings.campaign_cap` = `{"enabled": true, "limit": 50000}`.
  No row, or `enabled` anything but `true`, is off, and the worker then does
  exactly what it did before (it reads no campaign count). The worker reads the
  switch at most every 30 s, so no deploy is needed to turn it on or off. A
  failed read keeps the last value; with none read yet the cycle stops before it
  claims anything.
- **What it does** (`scripts/lib/campaign-cap.mjs`, `scripts/push-worker.mjs`):
  each cycle first reads the count (`GET /api/campaigns/{id}`, `total_leads`) of
  every campaign the claimed batches can attach to, at most once a minute a
  campaign. A campaign read as full holds its leads before any lookup or create.
  At attach time the room is checked again before each chunk (under 2 chunks of
  room, the count is read again before every chunk); what does not fit is held.
- **Held leads** are recorded like any other "will not go in": the item ends
  `skipped` with `error = 'campaign at the 50K cap'` (`CAP_REASON`), or `sent`
  with `partial: not added to #<id>: campaign at the 50K cap` when another
  target took it. The refill looks for exactly this text. One log line per cycle
  says what was held, per campaign.
- **Bison's count trails an attach on an active campaign.** The tracker keeps
  the last count read plus what this process attached since, and while this
  process attached to the campaign within 10 minutes a new read never lowers
  that (and never counts the same lead twice). After 10 minutes without an
  attach from here a read is taken as it is again, so trimmed leads, or leads
  Bison silently left out, stop counting.
- **What it cannot see:** another process attaching at the same moment (the
  span worker and an install worker can share a campaign). Each reads before it
  attaches, so the overshoot is at most about a chunk or two. Accepted.
- **Count unreadable** (an error, a 404, an answer without `total_leads`):
  nothing is attached to that campaign and its leads are tried again, failing
  after MAX_ATTEMPTS like any other attach error. Never attached on a guess.
- **`POST /api/bison/push`** (the synchronous route no screen calls) answers 410
  while the cap is on, as it does while the fit gate is on.
- **Not changed:** the share settle (`scripts/lib/share/settle.mjs`) gives the
  cap's skip its generic held note ("not sent: skipped by the push worker") and
  retries it daily; a share push into a full campaign is held, never sent.
- **Tests:** `node --env-file=.env.local scripts/test-push-cap.mjs` (local
  database only, under the shared lock; made-up client `XQ5A`, made-up leads at
  `xq5.xxtest.example`, a made-up Bison whose campaigns keep a count, one of them
  trailing every attach; no network; about 25 s): the pure module, the worker
  off (no count read) and on (exactly the room, with the count trailing or not;
  a full campaign holds every lead before any Bison call; a count that cannot be
  read attaches nothing; the switch's limit; one open and one full target gives
  the partial note), off again, and the route's switch.

## ReplyRouter's exclusions and service-area removals on every push (migration 144, 2026-12-04)

ReplyRouter keeps contacts out of campaigns: its exclusion list (opt-outs, wrong
person and similar) and each client's service-area removals. Our pushes applied
neither (ReplyRouter's ask, 2026-12-04, "that applies to today's pushes too").
Now every push does, in the push worker (`scripts/lib/replyrouter-lists.mjs`).

- **Switch:** `enrich_settings.replyrouter_lists` = `{"enabled": true}`. No row
  is off, and pushes run exactly as before.
- **The copies** (144: `rr_exclusions`, `rr_service_area_blocks`,
  `rr_service_area_places`, `rr_sync_state`; server-only, RLS on, no browser
  grants). Any push worker with `REPLYROUTER_URL`, `EXCLUSIONS_API_KEY` and
  `SERVICE_AREA_API_KEY` copies the lists, whether the check is on or not: one
  pass at start, then every 30 s; each list at most every 5 minutes; one worker
  at a time per list (a lease in `rr_sync_state`); a failed copy is tried again
  after a minute, and the last good copy stays in use.
  - Exclusions: `GET /api/exclusions/blocked`, as the changes since the last row
    read (`since` + `after` = its change time and address, ReplyRouter's own
    paging rule; 5,000 a page, at most 40 pages a pass, the rest at once after).
  - Service area: `GET /api/service-area/blocked?tag=` for every client with a
    push open. The contacts in full the first time and once a day, else the
    changes since ReplyRouter's `next_since`; `removed_places` is the full list
    on every read and replaces the client's rows (a cancelled change drops out).
- **The check** (`RR_GATE_SQL`, one statement per client per cycle, before any
  Bison call for the lead):
  - excluded: skipped `ReplyRouter exclusion: <category>`, for every client;
    scope `others` lets the clients in its `own_tags` keep the contact (an
    untagged batch counts as another client);
  - taken out of this client's service area: skipped for this client only;
  - in a place this client removed, from its removal date (UTC): a ZIP place is
    the first 5 digits of `leads.postal_code`; a city place is the city (case and
    spaces aside) and the state together; a state place is `state_code`, a code
    in `state`, or the state's name (`geo_admin1`). Exact, no radius, US leads
    only (no country counts as US); other clients are not affected.
  - A skipped lead is never retried and never reaches the refill.
- **Never blind, never stuck:** with the check on, no push runs until the
  exclusion list has been read to the end once. A client whose service-area list
  was never copied waits for the first read (its leads go back to the queue
  untouched and the worker sleeps a poll). If that read FAILS (ReplyRouter refused
  the key, timed out or answered badly), its leads go ahead with the exclusion
  list only, the worker warns once a minute ("no service-area list yet for …"),
  and the client's service-area removals apply from the first read that works.
  (2026-12-07: ReplyRouter refused the service-area key and every push waited
  about two hours, until the check was switched off.)
- **`POST /api/bison/push`** answers 410 while the check is on, as for the cap.
- **Not changed:** the share settle gives these skips its generic held note.
- **Rollout:** apply 144; add the three variables to the push-worker services;
  Deploy Latest Commit on them; wait for the "copied" log lines; switch on.
- **Tests:** `node --env-file=.env.local scripts/test-push-rr-lists.mjs` (local
  database only, 144 applied, under the shared lock; made-up clients `XQ6A` to
  `XQ6C`; a made-up ReplyRouter paging and filtering exactly as its code at
  2ac16ff; no network; about 10 s): the module, the copy (pages, changes only,
  leases, failures, places replaced, readiness), the check's statement on
  crafted leads (every scope, contacts, ZIP / city+state / state places, removal
  dates, US only, other clients, untagged), the worker end to end (off; on with
  the reasons and no Bison call for a skipped lead; a client never read waits;
  a client whose read failed goes with the exclusion list only, then its
  removals apply once a read works; no exclusion copy = nothing pushed;
  untagged) and the route's switch.

## 50K campaign cap, step 2: the trim (migration 145, 2026-12-04)

Takes the excess out of every campaign over the cap that can still send:
contacts never emailed in that campaign, newest lead first, until the campaign
is at the cap. Every contact taken out is recorded for the refill (step 3) to
put back first. A person runs it (`scripts/campaign-cap-trim.mjs`, rules in
`scripts/lib/campaign-cap-trim.mjs`); nothing runs on its own.

```
node scripts/campaign-cap-trim.mjs --dry-run [--tag=ABC,XYZ] [--instance=…] [--campaign=<install>#<id>]
node scripts/campaign-cap-trim.mjs --confirm=<plan id> [--only=<install>#<id>,…] [--max=N] [--lanes=2] [--rps=4]
node scripts/campaign-cap-trim.mjs --status=<plan id>
```

- **The plan (`--dry-run`)** reads Bison's campaign lists (every page, or a
  failure: a short list must never look complete) and plans every campaign over
  the cap with its excess (`total_leads` minus the cap; on 2026-12-02 that count
  equalled the listed contacts in 338 of 354 campaigns). Left alone, with why:
  finished or archived, Nurture (ReplyRouter's), no client in the name, an
  unknown client, not on the client's installs, worked by the trim in the last
  hour (Bison's count may trail it), the client's ReplyRouter hard reset still
  running. It reads each planned campaign's newest 30 contacts and says how many
  would go. Removes nothing; works with the switch off.
- **What may go** (`pickVerdict`, fails closed: anything missing, null or of
  another type stays): this campaign's entry `in_sequence` with `emails_sent` 0
  (a contact emailed by another campaign may go: a reply to that email belongs
  there); no reply and no interest in any campaign entry, and the lead's own
  reply count 0; not bounced, unsubscribed or inactive in the workspace. Bison's
  campaign lead list carries all of it per row (checked live 2026-12-04).
  Since 2026-12-14 (D9, `trimKeepWhy` in scripts/lib/campaign-swap.mjs) it also
  never takes a new lead by our records (an item of the client's marked `new`, a
  promotion or swap push, or in the database under 30 days and not the Email
  Bison copy: the walk meets those first) nor a contact in a Nurture campaign or
  in one the install does not know (names read from the install). A contact we
  don't hold may still go, as before.
- **The real run (`--confirm`)** needs: the plan made in the last 24 hours (or
  already started: run it again within 7 days to carry on), the cap switch ON
  with the plan's limit (read again per campaign: switched off or a new limit
  stops the run), and `REPLYROUTER_URL` + `HARD_RESET_FEED_KEY` (each client's
  reset is read again right before its campaigns). One run at a time
  (`worker_locks` `campaign-cap-trim`, renewed every 5 minutes). Per campaign it
  takes out at most the plan's excess and at most the live excess, walking
  Bison's lead list newest lead id first (`GET /api/campaigns/{id}/leads`,
  cursor `{"leads.id":N}`, 15 a page) and removing in calls of up to 100
  (`DELETE /api/campaigns/{id}/leads`) within 10 s of reading them. Picks are
  split into calls of at most `--per-call`, and a pick that would go later (a
  429's wait, retries, a slow page read) is dropped and its page read again,
  never removed late (fixed 2026-12-14: the old check ran only after the next
  page read).
  - A listed contact someone else took out first (the 422 names it) is not
    recorded and counts toward the cap; near the end the live count is read once
    more, so others' removals never push a campaign under the cap.
  - Each contact is written `removing` BEFORE its call and `waiting` once Bison
    says it is out; a run cut off between the two reads those contacts live
    next time. A lost answer followed by a 422 = removed by us.
  - After the first removal in a campaign two removed contacts are read live;
    if Bison still has them `in_sequence`, that campaign stops `failed`.
  - 429 = wait (Retry-After, else 45 s), every lane on that install. A first
    SIGINT/SIGTERM or `--watchdog=<min>` stops between calls; run again to carry on.
- **Order:** newest lead id first: the team's default until Nick answers
  (Bison's list goes by lead id, which is close to "added last").
- **Held at push are not here:** the push guard's held leads stay `push_items`
  `skipped` with `campaign at the 50K cap`, as ReplyRouter's hard-reset import
  records its own; the refill reads both.
- **Tables (145, server-only, RLS on, no browser grants):**
  `campaign_cap_trim_runs` (a plan and its real run), `campaign_cap_trims` (one
  per campaign over the cap: planned or skipped, progress, cursor, what it left
  in by why; a CHECK keeps `removed <= planned`), `campaign_cap_backlog` (one row
  per contact: Bison id, address as Bison spells it, our `lead_id` when we hold
  it, `removing` → `waiting`, later `restored` / `dropped` by step 3; one open row
  per contact and campaign).
- **For step 3:** a trimmed contact still has its `sent` push item, so the
  refill's put-back batches carry no `skipAlreadySent` (see the refill section).
- **Size (12-03 numbers):** about 1.25M contacts in 45 campaigns; about 85K list
  pages and 12.5K removal calls, so hours at 4 req/s and 2 lanes per install,
  resumable.
- **Rollout:** apply 145; the cap switch on; a dry run; then `--max=100` on one
  campaign and look (Bison's count, a removed contact); then the rest.
- **Tests:** `node --env-file=.env.local scripts/test-campaign-cap-trim.mjs`
  (local database only, 145 applied, under the shared lock; made-up clients
  `XQ7A` to `XQ7C`, a made-up Bison on two installs keeping its state in a file,
  a made-up ReplyRouter feed; the cap is 20; no network; about 35 s): the rules
  one by one; the plan (planned, skipped and why, the newest-30 look, paging, a
  tag search, one campaign, no feed, worked in the last hour); every refusal and
  the lease; `--max` then carrying on (newest first, exactly the excess, each
  contact's record, calls of at most `--per-call`); too few that may go
  (`short`); a 429; others' removals before and during the run; a lost answer;
  a run that dies after a removal; Bison answering OK but keeping the contacts;
  a reset; the watchdog; `--status`.

## 50K campaign cap, step 2b: the swap (migration 160, 2026-12-14)

New leads held at the cap for a full campaign wait with no end date: nothing
makes room. The swap does, once a day: per campaign where new leads wait, it
takes out as many never-emailed reused contacts as there are new leads waiting
(plus any excess over the cap), newest Bison contact first, records each as
`swapped`, and queues the waiting new leads into that room as ONE ordinary push
batch, so the push worker still checks every lead. It is a mode of the trim
tool (its walk, write-ahead record, 429 handling and spot check); rules and
statements in `scripts/lib/campaign-swap.mjs`. Migration 160.

```
node scripts/campaign-cap-trim.mjs --swap --auto                       # the cron (npm run campaign-swap)
node scripts/campaign-cap-trim.mjs --swap --dry-run [--tag=ABC,XYZ]    # a plan; removes nothing, works with the switch off
node scripts/campaign-cap-trim.mjs --swap --confirm=<plan id> [--only=<install>#<id>] [--max=N]
node scripts/campaign-cap-trim.mjs --swap --status[=<run id>]
node scripts/campaign-cap-trim.mjs --swap-undo=<run id>
```

- **Switch:** `enrich_settings.campaign_swap`, seeded OFF by 160:
  `{"enabled": false, "max_per_campaign": 5000, "max_per_day": 20000, "leave_out": [], "new_days": 30, "placed_days": 14}`.
  Read again before every campaign (off, or a client put on `leave_out`, stops
  or skips it mid-run). A `leave_out` that is not a list of tags turns it off
  (the cron's run is then red). The hard-reset clients go on `leave_out` by hand
  in the SQL editor (tags live in the database only) until ReplyRouter's reset
  session says they are done; the reset feed is checked on top. Every swap that
  removes needs the cap ON with the plan's limit and `REPLYROUTER_URL` +
  `HARD_RESET_FEED_KEY` (refused without them).
- **A waiting new lead** (`WAITING_NEW_SQL`, read batch by batch): an item of
  the client's `skipped` with `CAP_REASON` for the campaign (not in a
  bounce-recovery put-back), marked `new` by A3 or in a new-lead push (source
  `promote`, which the client runs' push of AI Ark pull leads uses too, or
  `swap`); still the lead's latest item for the client (a `batch cancelled` skip
  in a swap batch aside); not on its way in an open push; and passing every check
  a push makes: the base gate, the client's rules and never-contact (the worker's
  per-client statement, with the fit gate's check while it applies),
  ReplyRouter's lists while their check is on, a written question value when the
  client's pushes send one. Each lead waits for, and goes to, the campaign of its
  own ESP bucket (`putBackTarget`, by its `esp` and address; TASK-5B Step 2): its
  campaign while that is live and still takes the lead's bucket (or names none),
  else the one live main campaign of the install that takes it, also when its own
  is archived or finished. So a lead held for an old SEGs that a Proofpoint
  campaign now shadows goes to the Proofpoint one, and a renamed campaign keeps
  only the leads its new name takes. None, or two: it waits.
- **How many leave:** need = live `total_leads` + new leads already on their way
  (counted per lead, for the campaign each will really go to: its side and ESP
  bucket) + waiting − the cap. Left alone this run, with why: busy (an open push
  of any other kind names it: the worker serves older batches first), paused,
  Bison's count still trailing the last removal (more than 100 above what that
  removal should have left), worked by the trim or the swap in the last hour, or
  a need over `max_per_campaign` (the cron calls it "needs the trim"; only a
  person's `--confirm` of a dry run's plan takes that out). At most `max_per_day`
  a UTC day (every swap of the day counted), and `--max`.
- **Who may leave:** the trim's `pickVerdict`, then `swapKeepWhy`: ours (we hold
  the lead), not new by our records (marked new, a new-lead push, or in the
  database under `new_days` and not the Email Bison copy), in no Nurture campaign
  and none the install's list does not know, a `sent` push item of the client's
  with this campaign attached (so an ordinary export can never take it straight
  back), not a bounce-recovery put-back, not put back into the campaign in the
  last 30 days (backlog `restored`, or a refill / bounce-recovery put-back), not
  placed in it by any push in the last `placed_days` (14: a fresh ReplyRouter
  reset set, whose import is `complete` at once, is left to settle; also one
  refill cycle; short enough that campaigns filled by the 11-18 and 11-20 loads
  can make room), and no open backlog row for it there. One index-backed
  statement a page (`ourRecordsSql`).
- **The walk** is the trim's (newest first, write-ahead `removing` → `waiting`,
  calls of at most 100, the 10 s read window, the spot check), with a page
  budget: 100 pages in a row with nothing that may go, or 3,500 in all, ends it
  `short`.
- **The queue:** after the walk the count is read again (up to 3 times, a minute
  apart, until it shows the removals); then, in ONE transaction under the
  client's lock (`campaign-refill:<tag>`, the refill's and the bounce-recovery
  put-back's), busy and in-flight are read again, and the waiting leads go in,
  oldest hold first, up to the room, as one push batch: the campaign with its
  side and no bucket, `push_options {source: 'swap', kind: 'new', run, trim_id,
  force, skipAlreadySent, routing: 2}`, the client's rules and question variable,
  the fit gate's status, one audit line. What the worker holds again waits for
  the next run (need is worked out again from the live count, so a count that
  lagged costs no extra removal). A campaign renamed since the run read Bison's
  lists so that its name gives another bucket (or none) is left for the next
  run, before its walk: its waiting leads were matched to it by the old name.
- **The swap and the refill never run at once:** a swap holds the trim's lease
  (`campaign-cap-trim`) and the refill's (`campaign-refill`).
- **Record (160):** `campaign_cap_trim_runs.kind = 'swap'` (+ `settings`,
  `undone_at`/`undone_by`); a row per campaign in `campaign_cap_trims` (+
  `waiting_new`, `in_flight`, `queued`, `batch_ids`, and `placed` / `held_again`
  / `refused` once the batch is finished: each run settles the earlier ones);
  each contact in `campaign_cap_backlog` with reason `swapped` (`trim_id` points
  at the swap's campaign row). The refill puts them back after new leads.
- **Undo:** `--swap-undo` cancels the run's swap batches still open and queues
  the contacts it took out back as room allows, each to the campaign of its own
  ESP bucket (`putBackTarget`, the lead found by id or address), in the refill's
  put-back shape (source `refill`, `swap_undo: <run>`, `routing: 2`); the next
  swap or refill settles them.
  New leads already sent stay in. A removal itself cannot be undone in Bison;
  every removed contact was never emailed there.
- **The push route's 24-hour guard** leaves out `swap`, `refill` and
  `reply-router-hard-reset` batches (no email_side), as it leaves out promotion's
  (`scripts/lib/cap-push-sources.mjs`, plain, read by the route).
- **Rollout** (each with a go): EXPLAIN the new statements on production; 160
  in the SQL editor; the push; `--swap --dry-run` from this Mac (writes plan
  rows); the switch on with `leave_out` = the hard-reset clients; a canary
  (`--swap --confirm=<plan> --only=<install>#<id> --max=100`: read back the count,
  two removed contacts, the batch's new leads); the rest; then the Railway cron.
- **Tests:** `DATABASE_URL=<local> node scripts/test-campaign-swap.mjs` (local
  database only, 144-146, 152, 155 and 160 applied, under the shared lock, no
  other push batch open; made-up clients `SWQA` to `SWQH`, leads in West
  Virginia; a made-up Bison on three installs that can make a removal wait past
  the read window, let its count trail a removal, or change the database at a
  given call; no network; about 50 s): every rule; the plan with every reason a
  campaign is left alone and every keep reason; the guards and both leases;
  exactly need, newest first, the record, a slow page read and a late 429 (picks
  read again, never removed late), the batch and its shape,
  leave_out and the switch changed mid-run, the page budget, the day's limit, a
  person's confirm; `--status`; the undo; the trim's D9 rules; the per-provider
  routing (each waiting lead and each contact of the undo by its own bucket, a
  campaign renamed mid-run, `routing: 2` on every batch); and end to end
  through the real push worker (new leads in and marked new, a trailing count,
  a lead held again, a busy push under the lock, the settle).

## 50K campaign cap, step 3: the refill on the 1st and 15th (migration 146, 2026-12-05)

Tops each client's live main campaigns up to the cap twice a month, by
queueing ordinary push batches (`push_options.source = 'refill'`), so the push
worker still checks every lead: the client's rules, never-contact,
ReplyRouter's lists, the fit gate and the cap itself. New first since
2026-12-14 (Spencer, 2026-12-10, replacing the 2026-12-02 "previously removed
contacts first, then new ones"; shipped with the swap, step 2b, or the refill
would put the reused contacts the swap took out straight back in front of new
leads). It never runs while a swap does: the swap holds its lease.

- **Runs as** the Railway cron service `campaign-refill`, daily (05:00 UTC
  suggested: its batches then clear before the team's own pushes queue behind
  them, as the worker takes batches oldest first), start command
  `node scripts/campaign-refill.mjs`, build command
  `echo 'worker service: no next build'`. Env: `DATABASE_URL`,
  `EMAILBISON_KEYS`, `REPLYROUTER_URL`, `HARD_RESET_FEED_KEY`.
- **Switch:** `enrich_settings.campaign_refill` =
  `{"enabled": true, "new_leads": false, "days": [1, 15], "max_new_per_campaign": 500}`.
  No row is off. `new_leads` is off unless exactly `true` (put-backs only);
  `days` 1 to 28, default the 1st and 15th; `max_new_per_campaign` optional.
  It also needs the cap switch on (the push guard keeps a campaign at the cap)
  and the hard-reset feed (refused, a red run, without it).
- **The cycle** is the latest cycle day (UTC) on or before today. It runs on its
  day or the first run after it; a campaign left `busy` (a push to it still being
  gathered, the client's ReplyRouter reset running) or `failed` is tried again
  the next day; the cycle is finished once nothing is busy or failed, and is
  never run twice (`campaign_refill_runs`, one live run per cycle). A run
  limited with `--client` never finishes a cycle.
- **Each run first settles** the trimmed contacts it queued before, by their
  push item in the refill batch: sent = `restored`; held at the cap again, a
  cancelled push or a failed batch = `waiting` again; refused = `dropped` with
  the push's reason; left out at gather (bounced, not valid) = `dropped`.
- **Per client** that can receive (`fn_client_receive_block`), and per campaign:
  room = the cap − Bison's `total_leads` − what open pushes already bring it
  (unfinished items, ids not gathered yet). Filled in this order (D8):
  1. new leads a push held back at the cap whose latest item for the client is
     still that hold (marked `new` by A3, or in a promotion or swap push:
     `heldIsNew`), oldest first;
  2. with `new_leads` on, new pulls never pushed to the client (A3's rule: not
     the Email Bison copy, in the database under 30 days, `NEW_PULL_SQL`);
  3. contacts the trim or the swap took out of it (`campaign_cap_backlog`
     `waiting`, reason `trimmed` or `swapped` and no other: `TRIMMED_SQL` reads
     the reasons it names), oldest first, found by address when the trim had no
     lead id;
  4. reused leads a push held back at the cap (ours, and ReplyRouter's
     hard-reset import's), oldest first;
  5. with `new_leads` on, the client's other database leads.
  New leads (2 and 5) go only to a slot's one campaign, and are of its side and
  of the lead buckets the slot is read for (`leadBucketSql(side) = ANY(…)`, below):
  `fn_lead_filter_conditions` with the client's rules (`applyClientTargeting`),
  the side, Mimecast left out (the Leads page's default), the push's base gate,
  never sent to the client, nothing tried for it in the last 30 days, not held;
  by lead id, at most `max_new_per_campaign` for both lanes together. The held
  leads are read batch by batch (`HELD_SQL`, 2026-12-14: the plain join it
  replaced scanned the whole 263 MB claim index and about 0.86M skipped items of
  every client, for each client; same rows).
- **Slots, by the per-provider routing** (TASK-5B Step 2, `campaignSlots`): one
  per install and role, the client's one live main campaign of that role, with
  the lead buckets it alone receives among the client's live main campaigns on
  the install (paused ones count, so an old catch-all never takes a bucket whose
  own campaign exists). Two live campaigns of one role (a March and a June set,
  or a bespoke campaign next to Google + Custom on B2B) make no slot: new leads go
  to neither, as the export popup leaves it. A slot whose buckets are none (a
  SEGs campaign on a B2C install, an old catch-all every bucket of which has its
  own campaign) or only Mimecast (left out by default) runs no new-lead
  statement, and its line says why. A line's bucket is its campaign's role.
- **Where a contact goes back** (held or trimmed), one contact at a time
  (`putBackTarget`, by its lead's `esp` and address; `HELD_SQL` and `TRIMMED_SQL`
  return both, `TRIMMED_SQL` finding the lead by id, else by address): its own
  campaign while that is a live main campaign of the client and takes the
  contact's bucket, or names no bucket (a bespoke campaign keeps its contacts);
  else the one live main campaign of the install that takes the bucket, also
  when its own is archived or finished; with none, or two, it waits with why. So
  after ReplyRouter renames "SEGs" to "Other SEGs", a Proofpoint contact held for
  it goes to the Proofpoint campaign, never to Other SEGs.
- **The batches** (at most 25,000 ids each), as the promotion push makes them:
  no creator, the client's rules kept (`target_market`), forced, the fit gate's
  status (`scoring` for a gated client), the client's question variable when its
  pushes send one (then only leads with a written value go; the rest wait), one
  audit line each, `push_options.routing = 2`. A put-back names the campaign with
  its side and no bucket or routing stamp (the routing was decided per contact)
  and carries no `skipAlreadySent` (a trimmed contact was sent before); a
  new-leads batch names the slot's role and its routing stamp (`{v: 2, side,
  covers}`: the slot's lead buckets) and carries `skipAlreadySent`. One
  transaction per campaign writes its batches, marks its trimmed contacts
  `queued` and its line, under an advisory lock on the client.
- **Report:** `campaign_refill_lines`, one per client and campaign (and one per
  client left out as a whole): room, in flight, trimmed / held / new, what waits
  and why, batch ids, status `queued` / `full` / `nothing` / `skipped` / `busy` /
  `failed`. `node scripts/campaign-refill.mjs --report[=<run id>]` prints a run;
  `--preview [--client=…]` writes what a cycle would queue and queues nothing.
- **Until step 5** (finished contacts out), a full campaign stays full: the
  refill mostly fills campaigns under the cap (new leads, once on) and puts back
  contacts only where room appears.
- **Tests:** `node --env-file=.env.local scripts/test-campaign-refill.mjs`
  (local database only, 145, 146, 152 and 160 applied, under the shared lock, no other
  push batch open; made-up clients `XQ8A` to `XQ8I`, leads in Wyoming and
  Vermont, a made-up Bison on three installs keeping its state in a file, a
  made-up ReplyRouter feed; the cap is 40; no network; about 7 s): the rules one
  by one (`leadBucketSql(side)` checked against `espBucket(esp, side, email)` in
  the database, the slots and put-backs through both changeovers, the copied
  constants against their TypeScript sources); the guards; a preview; the
  batch-by-batch `HELD_SQL` against the old join (same rows) and the backlog read
  by reason; a live cycle (the new-first order, retargeting, room, in-flight,
  question variable, fit gate, churned, ambiguous, busy, the same day again, the
  next day, a finished cycle); the next cycle (settling, new pulls ahead of
  trimmed contacts, new leads by every rule, a per-campaign limit); two cycles
  with ReplyRouter's renames between them (B2B: the old SEGs next to the four
  gateway campaigns, then renamed Other SEGs; B2C: SEGs already Other (Legacy),
  then Google + Custom renamed Gmail; held and trimmed contacts, the stamps, an
  archived old SEGs, a bespoke campaign); and end to
  end through the real push worker (a trimmed contact sent before goes back in,
  a bounced one is refused, one is held at the cap again), settled by the next
  run.

## Known issues / TODO

- [ ] Reoon bulk endpoint batch size — confirm exact cap from docs before tuning `VALIDATION_BATCH_SIZE`
- [ ] "(general)" field location — voice memo wasn't precise; current detection covers first_name/last_name/job_title. Adjust regex when a sample Email Bison export is available.
- [ ] Email Bison webhook for live bounces — out of scope for v1; CSV upload + bounce-worker polling
- [ ] Initial validation cost — first export of imported leads will validate from scratch. Recommend opt-in per pull rather than bulk run; cap with `VALIDATION_DAILY_BUDGET` if needed.
- [ ] `loadGeo()` (`scripts/lib/aiark/geo.mjs`) sends its three queries at once on one client (`Promise.all`). pg 8 only warns ("already executing a query"), but pg 9 will refuse it, and the AI Ark and Companies routes pass it a transaction's client. Run them one after another before upgrading pg.
- [ ] **Clay search: what only the pilot can confirm.** The shapes of Clay's answers, the longest query Clay takes, the company location's format and the city spelling, the people exclusions' form, the wording of a 402, and whether a search spends data credits. See "Unconfirmed until the pilot" under "LinkedIn pulls on Clay's search".

### Open after the 2026-08-17 incident

- [x] ~~Loop `categorize-worker` on `fn_sync_companies(p_propagate_limit)`~~ — **DONE.**
      `syncCompanies()` now loops on `SELECT * FROM fn_sync_companies($1)` [50000],
      accumulating until `leads_propagated < LIMIT` (80-round safety cap). ⚠ The
      `worker_locks` lease is **still held** — the worker stays parked until the AI
      tier is green-lit (see Category enrichment).
- [x] ~~Refresh the bounce classifier test corpus~~ — **DONE.** The three
      policy-block NDRs now expect `policy`; `--test-classifier` is 30/30.
- [ ] **Make the 4 module-scope Supabase clients lazy** so no worker service can be
      broken again by a web-route env var (see Railway services above).
- [ ] **Fix `infer-company-locations.mjs` C1 OFFSET-over-GROUP-BY pagination** (keyset
      instead), add a LIMIT to the cohort query, and stop setting `statement_timeout = 0`.
      Lower priority now: the Bison mirror resolved most of the no-location cohort.
- [ ] **The daily GitHub Action that curls `/api/dashboard/refresh` is a silent no-op.**
      The route sits behind the session middleware, so the Action gets a 307 to `/login`
      (`curl --fail` treats a redirect as success); since 2026-12-10 the route also checks
      the caller itself (manager and above). Either add token auth plus a Railway cron,
      or delete the workflow and keep the button.
- [x] ~~`/api/leads/filter` uses the service-role key with no in-route auth check~~ —
      **DONE 2026-12-10**: `getUser()` 401 first, as in `/api/leads/count` (see "The
      middleware verifies nobody" under Permissions).
