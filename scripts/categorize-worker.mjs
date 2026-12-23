#!/usr/bin/env node
// categorize-worker.mjs — FALLBACK category enrichment, cached per company.
//
// Bison is the PRIMARY category source: leads arrive with category /
// subcategory / additional category personalization variables which the import
// ingests directly (category_source='bison'). This worker only handles leads
// that arrived WITHOUT category data, and it works at the COMPANY level so a
// company name that has ever been categorized — by Bison or by this worker —
// is never re-processed:
//
//   Step 1  Company sync in short, resumable units (migration 172), each the
//           three steps of fn_sync_companies over a few thousand leads: upsert
//           companies (name+city+state identity), seed company categories from
//           categorized leads, propagate cached company categories to
//           uncategorized leads.  All free.
//           1a  leads created since the last run, newest first
//               (fn_sync_companies_new; watermark in company_sync_state);
//           1b  a rolling sweep over the leads heap in block ranges
//               (fn_sync_companies_range): it catches leads whose key changed
//               (city/state rewrites) or that were categorized later. Full
//               speed (a "fast" pass) until two passes are done, then 1/7 of
//               the heap a UTC day. Each pass keeps a total of the lead writes
//               it had to leave (the daily cap, the dead-row guard); a fast
//               pass that ends with some left, while lead writes are on, makes
//               the next pass fast too.
//   Step 2  Companies still uncategorized -> keyword tier (taxonomy keywords
//           vs company name / domain / sample question).  Free.  A cursor in
//           company_sync_state carries on where the last run stopped. A
//           company that a categorized lead of its key can seed ("seedable",
//           held Clay leads included) is left to the seed: Bison/Clay >
//           keyword > AI.
//   Step 3  Remainder -> AI (gpt-6-luna by default, or Claude Haiku), 25
//           companies per call, strict JSON schema restricted to the taxonomy
//           names (or 'Other'). Gated on OPENAI_API_KEY / ANTHROPIC_API_KEY
//           (no key = keyword-only).
//   Step 4  The companies steps 2-3 categorized -> their uncategorized leads
//           (fn_propagate_companies).
//   Step 5  Leads with NO company name in each range the sweep reads: read and
//           classified before the range's unit, written in its transaction.
//
// Order in a run: 1a; then, during the catch-up (sweep_cycle <
// sweep_fast_until), 1b with 5 before 2-4, so that seeding comes first;
// otherwise 2-4 before 1b with 5. last_run.catch_up.done: two passes complete
// and the last one left no lead write behind (also in the log).
//
// Every statement runs in its own transaction with SET LOCAL statement_timeout,
// lock_timeout and idle_in_transaction_session_timeout (30 s); no statement
// reads all of leads. Before every unit: the yield, the guards, the deadline,
// then the lease is renewed (owner-checked). A row-lock wait (55P03) or a
// deadlock (40P01) in a unit or in step 5 is retried up to 3 times, 30 s apart;
// then that step stops and the run goes on (57014 likewise stops the step). The
// guard read is retried the same way; then the run stops.
//
// WINDOW. A run starts and stops inside CATEGORIZE_WINDOW_UTC (default
// 03:00-04:45; a window outside 03:00-04:50, or a CATEGORIZE_MAX_MINUTES that
// would pass 04:50, is refused), so a start at another hour (a deploy, a late
// cron) exits at once: no lease, no write. The lease never runs past the
// deadline + 5 min (04:50) and a watchdog ends the process 4 min after the
// deadline: the Clay loads (Stage 1, Stage 2, Companies) start again at 05:00
// and must find no lease. A supervised run at another hour needs
// --outside-window --max-minutes N (N <= 60) and the database session's prior
// agreement (it pauses Stage 2 first).
//
// YIELD. No new unit starts while the location backfill may be reading leads:
// during the UTC minutes CATEGORIZE_YIELD of each half hour (default 1-9, both
// ends included: hh:01:00-hh:09:59 and hh:31:00-hh:39:59), and while cron_runs
// shows location_backfill running (started_at after finished_at, within 15
// min of its start). A unit that started before can run into it, for at most
// its statement timeout.
//
// LEAD WRITES are off by default (CATEGORIZE_MAX_LEAD_UPDATES=0: companies
// only). The owner sets the cap per UTC day once the Clay loads are done; the
// run's first log line says "lead writes today X/CAP" or "lead writes off
// (companies only)".
//
// CLAY HOLD (migration 172). 'clay' categories stamped in [clay_hold_from,
// clay_hold_to) are held: they seed no company, and a held company is not
// propagated. The first run that takes the lease sets clay_hold_to to its
// lease-acquire time, once, in its first unit's transaction; a run that exits
// on a park, outside the window or as a dry run never sets it. Sign-off:
// UPDATE company_sync_state SET clay_hold_from = NULL, then --full-pass-next.
//
// PARK. A run that finds the lease held by another owner exits 0 at once with
// "parked until <time> (lease held by another owner): exiting" and writes
// nothing; it never touches the park. A park is a lease with a new owner that
// ends on its own:
//   INSERT INTO worker_locks (key, owner, locked_until)
//   VALUES ('categorize-worker', gen_random_uuid(), '<UTC time>')
//   ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until;
// With more than 2h05m left the loaders read it as a park and go on writing;
// in its last 2h05m they wait, as for a run. Unpark before then:
//   DELETE FROM worker_locks WHERE key = 'categorize-worker';
// A running worker notices a park (or a deleted lease) before its next unit.
//
// Manual assignments (category_source='manual') are never overwritten. Every
// run that writes is recorded in company_sync_state.run_history; the data
// back-out keys on those windows: supabase/backout/172_categorize_data_backout.sql.
//
// Usage:
//   node scripts/categorize-worker.mjs                 run (inside the window)
//   node scripts/categorize-worker.mjs --dry-run       classify companies, write nothing
//   node scripts/categorize-worker.mjs --keyword-only  skip the AI tier
//   node scripts/categorize-worker.mjs --limit 500     cap companies this run
//   node scripts/categorize-worker.mjs --outside-window --max-minutes 15
//                                                      supervised run at another hour
//   node scripts/categorize-worker.mjs --full-pass-next
//                                                      the next run sweeps all of leads
//                                                      from block 0 at full speed (refused
//                                                      while a run holds the lease)
//
// Env:
//   DATABASE_URL           required — Supabase pooler URL
//   CATEGORIZE_LIMIT       optional — max companies per run (default 50000)
//   OPENAI_API_KEY         optional — enables the AI tier (gpt-6-luna)
//   ANTHROPIC_API_KEY      optional — alternative provider (claude-haiku-4-5)
//   CATEGORIZE_PROVIDER    optional — force 'openai' or 'anthropic'
//   CATEGORIZE_MODEL       optional — override the model id
//   CATEGORIZE_AI_BATCH    optional — companies per AI call (default 25)
//   CATEGORIZE_PAGE        optional — companies per DB page (default 1000)
//   CATEGORIZE_MAX_LEAD_UPDATES, CATEGORIZE_MAX_DEAD_LEADS, ... — see CFG below
//
// Railway: cron service `0 3 * * *`, start command
// `node scripts/categorize-worker.mjs --keyword-only`.

import pg from "pg";
import { randomUUID } from "crypto";
import { realpathSync } from "fs";
import { fileURLToPath } from "url";
import Anthropic from "@anthropic-ai/sdk";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const KEYWORD_ONLY = args.includes("--keyword-only");
const FULL_PASS_NEXT = args.includes("--full-pass-next");
// Cap per run: --limit flag, else CATEGORIZE_LIMIT, else 50k companies — never
// unbounded (the uncategorized backlog can exceed 1M companies).
const LIMIT = (() => {
  const i = args.indexOf("--limit");
  const raw = i >= 0 ? args[i + 1] : process.env.CATEGORIZE_LIMIT ?? "50000";
  const n = parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`Invalid --limit / CATEGORIZE_LIMIT value: ${raw ?? "(missing)"}`);
    process.exit(1);
  }
  return n;
})();

// A run outside its window needs both flags: a run lease pauses Stage 1/2 and
// the Companies load for as long as it is held.
const OUTSIDE_WINDOW = args.includes("--outside-window");
const MAX_MINUTES = (() => {
  const i = args.indexOf("--max-minutes");
  if (i < 0) return null;
  const n = parseInt(args[i + 1], 10);
  if (!Number.isInteger(n) || n < 1 || n > 60) {
    console.error(`Invalid --max-minutes value (1-60): ${args[i + 1] ?? "(missing)"}`);
    process.exit(1);
  }
  return n;
})();
if (OUTSIDE_WINDOW && MAX_MINUTES === null) {
  console.error("--outside-window needs --max-minutes N (1-60).");
  process.exit(1);
}

// Lease-row lock (worker_locks table) so overlapping cron runs exit cleanly.
// Deliberately NOT a pg advisory lock: DATABASE_URL is the transaction-mode
// pooler (port 6543), where session-scoped locks stick to arbitrary pooled
// backends — a crashed run could poison a backend and disable the worker
// permanently. A lease row is pooler-safe and self-expires.
// A run holds a 30-minute lease and renews it, owner-checked, before every
// unit. Stage 1/2 and the Companies load wait while the lease has <= 2h05m
// left and treat a longer one as a park, so a run lease must stay short; 30
// minutes also bounds how long a killed run (SIGKILL, lost network) keeps them
// waiting. Every other exit releases it. The lease never runs past LEASE_END
// (the run's deadline + 5 min, 04:50 UTC for the nightly run): a killed run's
// lease is gone before the loads resume at 05:00.
const LOCK_KEY = "categorize-worker";
const LOCK_LEASE = "30 minutes";
const RENEW_EVERY_MS = 4 * 60_000; // during a pause only; a unit always renews first
const LEASE_GRACE_MS = 5 * 60_000;
const LOCK_OWNER = randomUUID();
let LEASE_END = null; // ISO timestamp, set in main() from the deadline

// The lease row as it is now: who holds it, until when, and whether the
// loaders read it as a park (more than 2h05m left). A read: no lock, no write.
const LEASE_SQL = `
  SELECT owner::text AS owner, to_char(locked_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS until,
         locked_until > now() AS held, locked_until - now() > interval '2 hours 5 minutes' AS parked
    FROM worker_locks WHERE key = $1`;

async function readLease(client) {
  const { rows } = await tx(client, 10, () => client.query(LEASE_SQL, [LOCK_KEY]));
  return rows[0] ?? null;
}

// Takes an absent or expired lease. Returns the lease-acquire time (the
// transaction's now(), as text so that no precision is lost), or null.
async function acquireLock(client) {
  const { rows } = await tx(client, 10, () =>
    client.query(
      `INSERT INTO worker_locks (key, owner, locked_until)
       VALUES ($1, $2, LEAST(now() + $3::interval, $4::timestamptz))
       ON CONFLICT (key) DO UPDATE
         SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until
         WHERE worker_locks.locked_until < now()
       RETURNING now()::text AS acquired_at`,
      [LOCK_KEY, LOCK_OWNER, LOCK_LEASE, LEASE_END]
    )
  );
  return rows[0]?.acquired_at ?? null;
}

// Only while we still own it: an expired lease taken by another run, a park
// written over it (the park sets a new owner) or a deleted lease is not
// renewed, and the run stops before its next unit.
async function renewLease(client) {
  try {
    const { rowCount } = await tx(client, 10, () =>
      client.query(
        "UPDATE worker_locks SET locked_until = LEAST(now() + $3::interval, $4::timestamptz) WHERE key = $1 AND owner = $2",
        [LOCK_KEY, LOCK_OWNER, LOCK_LEASE, LEASE_END]
      )
    );
    if (rowCount === 1) run.lastRenew = Date.now();
    else run.stop ??= "the lease was lost (parked, deleted, or taken by another run)";
  } catch (err) {
    run.stop ??= `the lease could not be renewed (${err.code ?? err.message})`;
  }
}

async function releaseLock(client) {
  try {
    await tx(client, 5, () => client.query("DELETE FROM worker_locks WHERE key = $1 AND owner = $2", [LOCK_KEY, LOCK_OWNER]));
    return true;
  } catch {
    return false;
  }
}

// Provider: OpenAI (gpt-6-luna, default when OPENAI_API_KEY is set) or
// Anthropic (claude-haiku-4-5). Force with CATEGORIZE_PROVIDER=openai|anthropic.
const PROVIDER =
  process.env.CATEGORIZE_PROVIDER ||
  (process.env.OPENAI_API_KEY ? "openai" : "anthropic");
const MODEL =
  process.env.CATEGORIZE_MODEL ||
  (PROVIDER === "openai" ? "gpt-6-luna" : "claude-haiku-4-5");
// gpt-6-luna is a reasoning model. It runs with its reasoning off, as gpt-4o-mini
// ran, so no reasoning tokens share the token cap; any other model gets no effort.
const REASONING_EFFORT = PROVIDER === "openai" && /^gpt-6/i.test(MODEL) ? "none" : null;
const AI_BATCH = parseInt(process.env.CATEGORIZE_AI_BATCH ?? "25", 10);
const PAGE = parseInt(process.env.CATEGORIZE_PAGE ?? "1000", 10);
const OTHER = "Other";

// ─── Keyword tier ────────────────────────────────────────────────────────────

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// One combined alternation regex per category (fast at 2,700+ keywords across
// millions of companies: ~40 regex tests per field instead of ~2,700).
// Lookarounds instead of \b: \b silently fails when a keyword starts/ends with
// a non-word char ('café', 'c++', '... (soy, oat, almond)'). Global flag so
// classifyByKeywords can see WHICH keywords matched, not just that one did.
function buildMatchers(categories) {
  return categories
    .filter((c) => c.keywords.length > 0)
    .map((c) => ({
      name: c.name,
      regex: new RegExp(
        `(?<![\\w])(?:${c.keywords.map(escapeRegex).join("|")})(?![\\w])`,
        "gi"
      ),
    }));
}

// Name hits weigh 3 (a trade in the company name is a near-certain signal),
// question/domain hits weigh 1. Assign only on a single strict winner whose
// evidence includes a keyword of length >= 4 or 2+ distinct keywords — a lone
// hit on a short junk token ('cc', 's4') is left for the AI tier.
function classifyByKeywords(subject, matchers) {
  const fields = [
    [subject.name ?? "", 3],
    [subject.question ?? "", 1],
    [subject.domain ?? "", 1],
  ];
  let best = null;
  let bestScore = 0;
  let tied = false;
  let bestKeywords = null;

  for (const m of matchers) {
    let score = 0;
    const hits = new Set();
    for (const [text, weight] of fields) {
      const found = text.match(m.regex);
      if (found) {
        score += weight;
        for (const h of found) hits.add(h.toLowerCase());
      }
    }
    if (score > bestScore) {
      best = m.name; bestScore = score; tied = false; bestKeywords = hits;
    } else if (score === bestScore && score > 0) {
      tied = true;
    }
  }

  if (bestScore === 0 || tied) return null;
  const strongEvidence =
    bestKeywords.size >= 2 || [...bestKeywords].some((k) => k.length >= 4);
  if (!strongEvidence) return null;
  const confidence = Math.min(
    0.95,
    0.6 + 0.1 * bestScore + 0.05 * (bestKeywords.size - 1)
  );
  return { category: best, confidence };
}

// ─── AI tier ─────────────────────────────────────────────────────────────────

function buildSystemPrompt(categories) {
  const lines = categories.map(
    (c) => `- ${c.name}: ${c.keywords.join(", ")}${c.description ? ` (${c.description})` : ""}`
  );
  return `You classify businesses into categories.

Categories (with example keywords):
${lines.join("\n")}
- ${OTHER}: use when none of the categories fit.

For each numbered business you receive (company name, an optional line about the business, and its website domain), pick exactly one category from the list above. Judge what the BUSINESS does, not the words alone. Report a confidence between 0 and 1.`;
}

function buildSchema(categoryNames) {
  return {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            index: { type: "integer" },
            category: { type: "string", enum: [...categoryNames, OTHER] },
            confidence: { type: "number" },
          },
          required: ["index", "category", "confidence"],
          additionalProperties: false,
        },
      },
    },
    required: ["results"],
    additionalProperties: false,
  };
}

function numberedList(subjects) {
  return subjects
    .map(
      (s, i) =>
        `${i}. company: ${s.name ?? "-"} | about: ${(s.question ?? "-").slice(0, 200)} | domain: ${s.domain ?? "-"}`
    )
    .join("\n");
}

// Both providers enforce the same strict JSON schema, so the model can only
// answer with taxonomy category names (or 'Other') — never invented labels.
// Returns { results, usage: { input, output } }.
async function classifyByAI(anthropic, subjects, systemPrompt, schema) {
  const numbered = numberedList(subjects);

  if (PROVIDER === "openai") {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_completion_tokens: 4096,
        ...(REASONING_EFFORT ? { reasoning_effort: REASONING_EFFORT } : {}),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: `Classify these businesses:\n${numbered}` },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "classification", strict: true, schema },
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
    }
    const json = await res.json();
    const choice = json.choices?.[0];
    if (choice?.finish_reason === "length") {
      throw new Error("AI response truncated (max_completion_tokens) — lower CATEGORIZE_AI_BATCH");
    }
    const { results } = JSON.parse(choice?.message?.content ?? "{}");
    return {
      results: results ?? [],
      usage: { input: json.usage?.prompt_tokens ?? 0, output: json.usage?.completion_tokens ?? 0 },
    };
  }

  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: `Classify these businesses:\n${numbered}` }],
    output_config: { format: { type: "json_schema", schema } },
  });

  if (response.stop_reason === "max_tokens") {
    throw new Error("AI response truncated (max_tokens) — lower CATEGORIZE_AI_BATCH");
  }
  const text = response.content.find((b) => b.type === "text")?.text ?? "{}";
  const { results } = JSON.parse(text);
  const u = response.usage;
  return {
    results: results ?? [],
    usage: {
      input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      output: u.output_tokens ?? 0,
    },
  };
}

// Model output is untrusted: only integer indexes in [0, n) count, duplicated
// indexes are dropped entirely (can't tell which copy is right), and mismatches
// are logged. Subjects with no usable result stay unresolved for the next run.
function indexResults(results, n, label) {
  const byIndex = new Map();
  let invalid = 0;
  for (const r of results) {
    if (!Number.isInteger(r.index) || r.index < 0 || r.index >= n) {
      invalid++;
      continue;
    }
    if (byIndex.has(r.index)) {
      byIndex.set(r.index, null);
      invalid++;
      continue;
    }
    byIndex.set(r.index, r);
  }
  for (const [k, v] of byIndex) if (v === null) byIndex.delete(k);
  if (invalid > 0 || byIndex.size < n) {
    console.error(
      `  AI index mismatch (${label}): ${byIndex.size}/${n} usable results, ${invalid} invalid/duplicate indexes`
    );
  }
  return byIndex;
}

// ─── Persistence ─────────────────────────────────────────────────────────────

// Returns the ids it categorized (step 4 propagates them).
async function persistCompanies(client, rows) {
  if (rows.length === 0) return [];
  const { rows: done } = await client.query(
    `UPDATE companies SET
       category = v.category,
       category_source = v.source,
       categorized_at = now()
     FROM (
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[])
         AS t(id, category, source)
     ) v
     WHERE companies.id = v.id AND companies.category IS NULL
     RETURNING companies.id`,
    [rows.map((r) => r.id), rows.map((r) => r.category), rows.map((r) => r.source)]
  );
  return done.map((r) => r.id);
}

// Returns the number of leads written. Only leads still uncategorized: a
// category set since they were read (by anyone, 'manual' included) is kept.
async function persistLeads(client, rows) {
  if (rows.length === 0) return 0;
  const { rowCount } = await client.query(
    `UPDATE leads SET
       category = v.category,
       category_confidence = v.confidence,
       category_source = v.source,
       categorized_at = now(),
       updated_at = now()
     FROM (
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::real[], $4::text[])
         AS t(id, category, confidence, source)
     ) v
     WHERE leads.id = v.id AND leads.category IS NULL`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.category),
      rows.map((r) => r.confidence),
      rows.map((r) => r.source),
    ]
  );
  return rowCount;
}


// ─── Run budget, guards and units ────────────────────────────────────────────

function envNum(name, dflt) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`Invalid ${name}: ${raw}`);
    process.exit(1);
  }
  return n;
}

// Sizing: see the design note for migration 172. Every leads UPDATE leaves a
// dead row and is never HOT (the category columns are indexed), and Stage 2 /
// the Companies load stop writing above 1.5M dead rows on leads.
const CFG = Object.freeze({
  maxLeadUpdates: envNum("CATEGORIZE_MAX_LEAD_UPDATES", 0), // lead rows this worker writes per UTC day; 0 = companies only
  maxDeadLeads: envNum("CATEGORIZE_MAX_DEAD_LEADS", 600_000), // no lead writes at or above this leads n_dead_tup
  maxDeadCompanies: envNum("CATEGORIZE_MAX_DEAD_COMPANIES", 1_200_000), // stop the run at this companies n_dead_tup
  maxWalGb: envNum("CATEGORIZE_MAX_WAL_GB", 5), // pg_wal (GiB) over this: wait up to 10 min, then stop
  maxDbGb: envNum("CATEGORIZE_MAX_DB_GB", 116), // database + pg_wal (GiB) over this: the same
  window: process.env.CATEGORIZE_WINDOW_UTC || "03:00-04:45", // a run starts in it and stops by its end; within 03:00-04:50
  maxMinutes: envNum("CATEGORIZE_MAX_MINUTES", 100), // and runs at most this long (window start + this <= 04:50)
  statementS: envNum("CATEGORIZE_STATEMENT_TIMEOUT_S", 90), // per unit statement (SET LOCAL)
  lockTimeoutS: Math.max(1, envNum("CATEGORIZE_LOCK_TIMEOUT_S", 10)), // SET LOCAL lock_timeout
  lockRetryS: envNum("CATEGORIZE_LOCK_RETRY_S", 30), // pause before retrying after 55P03 / 40P01
  lockRetries: 3, // retries of the same unit before its step stops
  sweepBlocks: envNum("CATEGORIZE_SWEEP_BLOCKS", 2000), // first range; then sized to about 20 s a unit
  sweepDays: Math.max(1, envNum("CATEGORIZE_SWEEP_DAYS", 7)), // steady state: one pass over leads in N UTC days
  newBatch: Math.max(1, envNum("CATEGORIZE_NEW_BATCH", 5000)), // new leads per unit
  propagateBatch: envNum("CATEGORIZE_PROPAGATE_BATCH", 2000), // lead rows per statement
  keywordMinutes: envNum("CATEGORIZE_KEYWORD_MINUTES", 15), // steps 2-4 share of a run
  watchdogS: envNum("CATEGORIZE_WATCHDOG_S", 240), // the process ends this long after the deadline, whatever it is doing
  // No new unit in these UTC minutes of each half hour, both ends included ("1-9": hh:01:00-hh:09:59 and
  // hh:31:00-hh:39:59, when the location backfill's runs read leads; cron_runs showed 10:01:03-10:05:08 and
  // 09:02:40-09:08:03; "off" disables).
  yieldWindow: (() => {
    const raw = process.env.CATEGORIZE_YIELD ?? "1-9";
    if (raw === "" || raw === "off") return null;
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(raw);
    if (!m || +m[1] > +m[2] || +m[2] > 29) {
      console.error(`Invalid CATEGORIZE_YIELD: ${raw} (a-b, 0 <= a <= b <= 29)`);
      process.exit(1);
    }
    return [+m[1], +m[2]];
  })(),
  // Also no new unit while cron_runs shows the location backfill running ("off" disables).
  yieldLocation: (process.env.CATEGORIZE_YIELD_LOCATION ?? "on") !== "off",
});
const GiB = 1024 ** 3;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const STOPPED = Symbol("stopped"); // a retry found the run stopping (deadline, lease, signal)

const run = {
  stop: null, // why the run is stopping: a signal, the lease, the deadline, a guard, the watchdog
  deadline: 0,
  lastRenew: 0,
  acquiredAt: null, // lease-acquire time (database text)
  marked: false, // this run's entry in run_history (and clay_hold_to) is committed
  budgetUsed: 0, // lead rows written today (UTC), persisted with each unit
  leadRoom: Infinity, // CFG.maxDeadLeads - leads n_dead_tup at the last guard read
  propCap: CFG.propagateBatch, // lead rows per statement; halved after a sweep unit times out (floor 100), doubled back after 10 clean units
  cleanUnits: 0,
  locationYield: CFG.yieldLocation,
  guards: null,
  orphanAi: 5000, // AI calls for company-less leads stay at the old 5,000 a run (AI is off in production)
  counts: {},
  notes: [],
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isTimeout = (err) => err?.code === "57014";
const isLockWait = (err) => err?.code === "55P03" || err?.code === "40P01";
class StateChanged extends Error {
  constructor() {
    super("company_sync_state changed under this run");
    this.code = "state_changed";
  }
}
function note(msg) {
  if (run.notes.includes(msg)) return;
  run.notes.push(msg);
  console.log(`  note: ${msg}`);
}

// Every statement runs in its own transaction with SET LOCAL limits: a session
// SET leaks onto other services' connections through the transaction pooler,
// and a function's own SET cannot extend the statement that is already running.
// idle_in_transaction_session_timeout ends a transaction whose process died
// between two statements (the server has no other backstop).
async function tx(client, timeoutS, fn) {
  if (client._inTx) throw new Error("a transaction is already open on this connection");
  client._inTx = true;
  try {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL statement_timeout = '${Math.round(timeoutS)}s'`);
      await client.query(`SET LOCAL lock_timeout = '${Math.round(CFG.lockTimeoutS)}s'`);
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '30s'");
      const out = await fn();
      await client.query("COMMIT");
      if (client._marking) run.marked = true;
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    client._inTx = false;
    client._marking = false;
  }
}

// The run's first unit that commits: sets clay_hold_to (once, ever) to this
// run's lease-acquire time and records the run in run_history. Called inside
// every writing unit's transaction until one commits; never in a dry run.
async function markRun(client) {
  if (run.marked || DRY_RUN) return;
  await client.query(
    "UPDATE company_sync_state SET clay_hold_to = $1::timestamptz WHERE id = 1 AND clay_hold_to IS NULL",
    [run.acquiredAt]
  );
  await client.query(
    `UPDATE company_sync_state
        SET first_run_at = COALESCE(first_run_at, $1::timestamptz),
            run_history = run_history || jsonb_build_array(jsonb_build_object(
              'started_at', $1::timestamptz, 'lease_end', $2::timestamptz, 'ended_at', NULL, 'outside_window', $3::boolean)),
            updated_at = now()
      WHERE id = 1`,
    [run.acquiredAt, LEASE_END, OUTSIDE_WINDOW]
  );
  client._marking = true;
}

// A short statement on the worker's own state (open a pass, read the heap
// size): a lock wait or a timeout stops the step, not the run.
async function stateStep(client, label, fn) {
  try {
    return await tx(client, 30, fn);
  } catch (err) {
    if (!isTimeout(err) && !isLockWait(err)) throw err;
    note(`${label}: ${err.code}, the step continues next run`);
    return STOPPED;
  }
}

// A unit wrapped in up to CFG.lockRetries retries after a lock wait or a
// deadlock (CFG.lockRetryS apart, each after the usual checks). Returns the
// unit's result or STOPPED; throws the last error.
async function lockRetry(client, label, estimateMs, attempt) {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!isLockWait(err) || i > CFG.lockRetries) throw err;
      run.counts.lockRetries = (run.counts.lockRetries ?? 0) + 1;
      console.log(`  ${label}: ${err.code}, retry ${i}/${CFG.lockRetries} in ${CFG.lockRetryS} s`);
      await pause(client, CFG.lockRetryS * 1000);
      if (!(await beforeUnit(client, estimateMs))) return STOPPED;
    }
  }
}

// The nightly window: inside [03:00, 04:50] UTC, or refused.
const WINDOW_FLOOR = 3 * 60;
const WINDOW_CEIL = 4 * 60 + 50;
const hhmm = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

export function parseWindow(raw) {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(raw ?? "");
  if (!m || +m[2] > 59 || +m[4] > 59) return { error: "not HH:MM-HH:MM" };
  const from = +m[1] * 60 + +m[2];
  const to = +m[3] * 60 + +m[4];
  if (from < WINDOW_FLOOR || to > WINDOW_CEIL || from >= to) return { error: "must lie within 03:00-04:50 UTC" };
  return { from, to };
}

// Why the nightly configuration is refused, or null.
export function windowConfigError(window, maxMinutes) {
  const w = parseWindow(window);
  if (w.error) return `CATEGORIZE_WINDOW_UTC=${window}: ${w.error}`;
  if (!(maxMinutes >= 1) || w.from + maxMinutes > WINDOW_CEIL) {
    return `CATEGORIZE_MAX_MINUTES=${maxMinutes}: a run that starts at ${hhmm(w.from)} would pass 04:50 UTC`;
  }
  return null;
}

// The run's deadline (ms), or null when `now` is outside the window.
export function runDeadline(now, { window, maxMinutes, outsideMinutes = null }) {
  if (outsideMinutes) return now + outsideMinutes * 60_000;
  const w = parseWindow(window);
  if (w.error) throw new Error(`CATEGORIZE_WINDOW_UTC=${window}: ${w.error}`);
  const d = new Date(now);
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (minute < w.from || minute >= w.to) return null;
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return Math.min(day + w.to * 60_000, now + maxMinutes * 60_000, day + WINDOW_CEIL * 60_000);
}

// Is a UTC minute inside the clock yield? [a, b] of each half hour, both ends included.
export function inClockYield(date, win) {
  if (!win) return false;
  const half = date.getUTCMinutes() % 30;
  return half >= win[0] && half <= win[1];
}

const GUARD_SQL = `
  SELECT pg_database_size(current_database())::bigint AS db_bytes,
         (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir())::bigint AS wal_bytes,
         (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relid = 'public.leads'::regclass)::bigint AS dead_leads,
         (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relid = 'public.companies'::regclass)::bigint AS dead_companies`;

// companies' autovacuum trigger in dead rows, from its reloptions or the server settings.
const COMPANIES_AV_SQL = `
  SELECT greatest(c.reltuples, 0)::float8 AS reltuples,
         COALESCE((SELECT o.option_value FROM pg_options_to_table(c.reloptions) o WHERE o.option_name = 'autovacuum_vacuum_threshold'),
                  current_setting('autovacuum_vacuum_threshold'))::float8 AS threshold,
         COALESCE((SELECT o.option_value FROM pg_options_to_table(c.reloptions) o WHERE o.option_name = 'autovacuum_vacuum_scale_factor'),
                  current_setting('autovacuum_vacuum_scale_factor'))::float8 AS scale_factor,
         NULLIF(current_setting('autovacuum_vacuum_max_threshold', true), '')::float8 AS max_threshold,
         current_setting('autovacuum')::bool
           AND COALESCE((SELECT o.option_value FROM pg_options_to_table(c.reloptions) o WHERE o.option_name = 'autovacuum_enabled'), 'true')::bool AS enabled
    FROM pg_class c WHERE c.oid = 'public.companies'::regclass`;

// The worker's companies limit must be above the table's own autovacuum
// trigger, or the dead rows can stall in between: every run stops at its first
// guard read and nothing vacuums the table.
async function checkCompaniesAutovacuum(client) {
  let a;
  try {
    ({ rows: [a] } = await tx(client, 30, () => client.query(COMPANIES_AV_SQL)));
  } catch (err) {
    if (!isTimeout(err) && !isLockWait(err)) throw err;
    note(`companies autovacuum settings not read (${err.code})`);
    return;
  }
  let trigger = a.threshold + a.scale_factor * a.reltuples;
  if (a.max_threshold !== null && a.max_threshold >= 0) trigger = Math.min(trigger, a.max_threshold);
  trigger = Math.round(trigger);
  run.companiesAvTrigger = trigger;
  if (!a.enabled || trigger >= CFG.maxDeadCompanies) {
    const msg = !a.enabled
      ? "autovacuum is off for companies"
      : `companies autovacuum starts at ${trigger} dead rows, not below this worker's limit of ${CFG.maxDeadCompanies}`;
    console.warn(`  WARNING: ${msg}: once companies dead rows reach the limit, every run stops at its first guard read and nothing vacuums the table. Check migration 172's companies settings (pg_class.reloptions), or lower CATEGORIZE_MAX_DEAD_COMPANIES.`);
    note(`WARNING: ${msg}`);
  }
}

// The database session's limits, read before every unit (they are the ones
// Stage 2 stops at, less a margin). A timeout or lock wait on the read is
// retried like a unit; then the run stops.
async function checkGuards(client) {
  for (let waits = 0, fails = 0; ; ) {
    let g;
    try {
      ({ rows: [g] } = await tx(client, 30, () => client.query(GUARD_SQL)));
    } catch (err) {
      if (!isTimeout(err) && !isLockWait(err)) throw err;
      if (++fails > CFG.lockRetries || run.stop) {
        run.stop ??= `the guards could not be read (${err.code})`;
        return false;
      }
      console.log(`  guards: ${err.code} reading them, retry ${fails}/${CFG.lockRetries} in ${CFG.lockRetryS} s`);
      await pause(client, CFG.lockRetryS * 1000);
      if (run.stop) return false;
      continue;
    }
    const m = { db: Number(g.db_bytes), wal: Number(g.wal_bytes), deadLeads: Number(g.dead_leads), deadCompanies: Number(g.dead_companies) };
    run.guards = m;
    if (m.deadCompanies >= CFG.maxDeadCompanies) {
      run.stop ??= `companies has ${m.deadCompanies} dead rows (limit ${CFG.maxDeadCompanies})`;
      return false;
    }
    run.leadRoom = Math.max(0, CFG.maxDeadLeads - m.deadLeads);
    if (run.leadRoom === 0 && CFG.maxLeadUpdates > 0) note(`leads has ${m.deadLeads} dead rows (limit ${CFG.maxDeadLeads}): no more lead writes this run`);
    const over =
      m.wal > CFG.maxWalGb * GiB ? `pg_wal is ${(m.wal / GiB).toFixed(2)} GB (limit ${CFG.maxWalGb})`
      : m.db + m.wal > CFG.maxDbGb * GiB ? `database + pg_wal is ${((m.db + m.wal) / GiB).toFixed(2)} GB (limit ${CFG.maxDbGb})`
      : null;
    if (!over) return true;
    if (waits >= 10 || run.stop || Date.now() + 60_000 > run.deadline) {
      run.stop ??= over;
      return false;
    }
    waits++;
    note(`${over}: waiting`);
    await pause(client, 60_000);
  }
}

// A pause keeps the lease alive (renewed at most every RENEW_EVERY_MS); no
// unit runs during it, and the next unit renews first anyway.
async function pause(client, ms) {
  const until = Date.now() + ms;
  while (!run.stop && Date.now() < until) {
    await sleep(Math.min(5000, until - Date.now()));
    if (Date.now() - run.lastRenew >= RENEW_EVERY_MS) await renewLease(client);
  }
}

// cron_runs as the location backfill writes it. Not finished_run_started_at:
// it is stored with millisecond precision against started_at's microseconds,
// so it reads as running after a run has ended.
const LOCATION_RUNNING_SQL = `
  SELECT (started_at > coalesce(finished_at, 'epoch') AND started_at > now() - interval '15 minutes') AS running
    FROM cron_runs WHERE name = 'location_backfill'`;

async function yieldReason(client) {
  if (inClockYield(new Date(), CFG.yieldWindow)) {
    return `the clock yield (minutes ${CFG.yieldWindow[0]}-${CFG.yieldWindow[1]} and ${CFG.yieldWindow[0] + 30}-${CFG.yieldWindow[1] + 30} UTC)`;
  }
  if (!run.locationYield) return null;
  try {
    const { rows } = await tx(client, 10, () => client.query(LOCATION_RUNNING_SQL));
    return rows[0]?.running ? "the location backfill is running (cron_runs)" : null;
  } catch (err) {
    if (err?.code === "42P01" || err?.code === "42501") {
      run.locationYield = false;
      note(`cron_runs is not readable (${err.code}): only the clock yield this run`);
      return null;
    }
    if (isTimeout(err) || isLockWait(err)) return null; // the clock yield still holds
    throw err;
  }
}

// Before each unit: stay out of the location backfill's runs, read the
// guards, stop by the deadline, and renew the lease (owner-checked: a park or
// a deleted lease stops the run here, before the unit).
async function beforeUnit(client, estimateMs) {
  for (;;) {
    if (run.stop) return false;
    if (Date.now() + estimateMs > run.deadline) {
      run.stop = "deadline";
      return false;
    }
    const why = await yieldReason(client);
    if (!why) break;
    note(`yielding while ${why}`);
    await pause(client, 15_000);
  }
  if (!(await checkGuards(client))) return false;
  if (Date.now() + estimateMs > run.deadline) {
    run.stop ??= "deadline";
    return false;
  }
  await renewLease(client);
  return !run.stop;
}

// Lead rows the next statement may write.
function leadLimit() {
  if (CFG.maxLeadUpdates <= 0) return 0;
  const n = Math.max(0, Math.min(run.propCap, CFG.maxLeadUpdates - run.budgetUsed, run.leadRoom));
  if (n === 0 && run.budgetUsed >= CFG.maxLeadUpdates) note(`lead-write budget of ${CFG.maxLeadUpdates} for today used: no more lead writes`);
  return n;
}
function shrinkPropCap() {
  run.propCap = Math.max(100, run.propCap >> 1);
  run.cleanUnits = 0;
}
function cleanUnit() {
  if (run.propCap >= CFG.propagateBatch) return;
  if (++run.cleanUnits < 10) return;
  run.propCap = Math.min(CFG.propagateBatch, run.propCap * 2);
  run.cleanUnits = 0;
  console.log(`  propagation: 10 clean units, ${run.propCap} lead rows a statement again`);
}
const SAVE_BUDGET = "budget_day = (now() AT TIME ZONE 'UTC')::date, budget_used = $1, updated_at = now()";

const STATE_SQL = `
  SELECT new_floor::text AS new_floor, new_top::text AS new_top, new_below_at::text AS new_below_at,
         new_below_id::text AS new_below_id, sweep_next_block::bigint AS sweep_next_block, sweep_cycle,
         sweep_fast_until, sweep_cycle_started_at IS NOT NULL AS cycle_open,
         COALESCE((now() AT TIME ZONE 'UTC')::date - (sweep_cycle_started_at AT TIME ZONE 'UTC')::date, 0)::int AS cycle_age_days,
         sweep_pass_left::bigint AS sweep_pass_left, sweep_last_pass_left::bigint AS sweep_last_pass_left,
         keyword_after_id::text AS keyword_after_id,
         CASE WHEN budget_day = (now() AT TIME ZONE 'UTC')::date THEN budget_used ELSE 0 END AS budget_used,
         to_char(clay_hold_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS clay_hold_from,
         to_char(clay_hold_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS clay_hold_to
    FROM company_sync_state WHERE id = 1`;

async function loadState(client) {
  try {
    const { rows } = await tx(client, 30, () => client.query(STATE_SQL));
    if (rows.length !== 1) throw new Error("company_sync_state has no row");
    const st = rows[0];
    for (const k of ["sweep_next_block", "sweep_cycle", "sweep_fast_until", "sweep_pass_left", "budget_used"]) st[k] = Number(st[k]);
    st.sweep_last_pass_left = st.sweep_last_pass_left === null ? null : Number(st.sweep_last_pass_left);
    return st;
  } catch (err) {
    if (err?.code === "42P01" || err?.code === "42703") throw new Error("company_sync_state is missing or old: apply migration 172 first");
    throw err;
  }
}

// The hold window as each unit reads it, in its own statement (no timestamp
// passes through this process).
const HOLD_JOIN = "company_sync_state s CROSS JOIN LATERAL";
const HOLD_ARGS = "s.clay_hold_from, s.clay_hold_to";

// Step 1a: leads created since the last pass, newest first. A pass covers
// created_at in (new_floor, new_top]; the next one starts an hour below this
// one's top, for transactions that committed late.
async function syncNewLeads(client, st) {
  const t = (run.counts.newLeads = { units: 0, leads: 0, inserted: 0, seeded: 0, propagated: 0, left: 0, passDone: false });
  if (!st.new_top) {
    const res = await stateStep(client, "new leads", () =>
      client.query(
        `UPDATE company_sync_state SET new_top = now(), new_floor = COALESCE(new_floor, now() - interval '1 day'),
                new_below_at = now(), new_below_id = $1::uuid, updated_at = now()
          WHERE id = 1
          RETURNING new_floor::text AS new_floor, new_top::text AS new_top,
                    new_below_at::text AS new_below_at, new_below_id::text AS new_below_id`,
        [MAX_UUID]
      )
    );
    if (res === STOPPED) return;
    Object.assign(st, res.rows[0]);
  }
  let batch = CFG.newBatch;
  while (await beforeUnit(client, 60_000)) {
    let r;
    try {
      r = await lockRetry(client, "new leads", 60_000, () => {
        const limit = leadLimit();
        return tx(client, CFG.statementS, async () => {
          await markRun(client);
          const { rows: [u] } = await client.query(
            `SELECT f.batch_rows, f.next_at::text AS next_at, f.next_id::text AS next_id,
                    f.companies_inserted, f.companies_seeded, f.leads_propagated, f.leads_left
               FROM ${HOLD_JOIN} fn_sync_companies_new($1::timestamptz, $2::timestamptz, $3::uuid, $4, $5, ${HOLD_ARGS}) f
              WHERE s.id = 1`,
            [st.new_floor, st.new_below_at, st.new_below_id, batch, limit]
          );
          const done = u.batch_rows < batch;
          const budget = run.budgetUsed + u.leads_propagated;
          const { rowCount } = await client.query(
            `UPDATE company_sync_state SET ${SAVE_BUDGET},
                    new_floor = CASE WHEN $2 THEN new_top - interval '1 hour' ELSE new_floor END,
                    new_top = CASE WHEN $2 THEN NULL ELSE new_top END,
                    new_below_at = CASE WHEN $2 THEN NULL ELSE $3::timestamptz END,
                    new_below_id = CASE WHEN $2 THEN NULL ELSE $4::uuid END
              WHERE id = 1 AND new_below_at = $5::timestamptz AND new_below_id = $6::uuid`,
            [budget, done, u.next_at, u.next_id, st.new_below_at, st.new_below_id]
          );
          if (rowCount !== 1) throw new StateChanged();
          return { ...u, done, budget };
        });
      });
    } catch (err) {
      if (isTimeout(err) && batch > 250) {
        batch = Math.max(250, batch >> 1);
        note(`new leads: a unit timed out, ${batch} leads a unit now`);
        continue;
      }
      if (isTimeout(err) || isLockWait(err) || err instanceof StateChanged) {
        note(`new leads: ${err.code}, the pass continues next run`);
        break;
      }
      throw err;
    }
    if (r === STOPPED) break;
    run.budgetUsed = r.budget;
    t.units++;
    t.leads += r.batch_rows;
    t.inserted += r.companies_inserted;
    t.seeded += r.companies_seeded;
    t.propagated += r.leads_propagated;
    t.left += r.leads_left;
    if (r.done) {
      t.passDone = true;
      break;
    }
    st.new_below_at = r.next_at;
    st.new_below_id = r.next_id;
  }
  console.log(
    `  new leads: ${t.leads} in ${t.units} unit(s), companies+${t.inserted} seeded=${t.seeded} leads-propagated=${t.propagated} (left ${t.left}); pass ${t.passDone ? "complete" : "continues next run"}`
  );
}

// Step 4: the companies steps 2-3 just categorized -> their uncategorized
// leads, 500 companies a statement. What the budget or the run end leaves
// is reached later by the sweep.
async function propagateCompanies(client, queue, flush) {
  const t = (run.counts.keywordLeads ??= { propagated: 0, companiesLeft: 0 });
  while (queue.length >= 500 || (flush && queue.length > 0)) await propagateIds(client, queue.splice(0, 500), t);
}

async function propagateIds(client, ids, t) {
  for (;;) {
    if (leadLimit() === 0 || !(await beforeUnit(client, 60_000))) {
      t.companiesLeft += ids.length;
      return;
    }
    let r;
    try {
      r = await lockRetry(client, "step 4", 60_000, () => {
        const limit = leadLimit();
        return tx(client, CFG.statementS, async () => {
          await markRun(client);
          const { rows: [u] } = await client.query(
            `SELECT f.leads_propagated, f.leads_left
               FROM ${HOLD_JOIN} fn_propagate_companies($1::uuid[], $2, ${HOLD_ARGS}) f
              WHERE s.id = 1`,
            [ids, limit]
          );
          const budget = run.budgetUsed + u.leads_propagated;
          await client.query(`UPDATE company_sync_state SET ${SAVE_BUDGET} WHERE id = 1`, [budget]);
          return { ...u, budget };
        });
      });
    } catch (err) {
      if (isTimeout(err) && ids.length > 1) {
        const half = ids.length >> 1;
        await propagateIds(client, ids.slice(0, half), t);
        await propagateIds(client, ids.slice(half), t);
        return;
      }
      if (isTimeout(err) || isLockWait(err)) {
        note(`step 4: ${err.code} on ${ids.length} company(ies), left for the sweep`);
        t.companiesLeft += ids.length;
        return;
      }
      throw err;
    }
    if (r === STOPPED) {
      t.companiesLeft += ids.length;
      return;
    }
    run.budgetUsed = r.budget;
    t.propagated += r.leads_propagated;
    if (r.leads_left === 0 || r.leads_propagated === 0) return;
  }
}

// Step 5, read side: the company-less, uncategorized leads of a range the sweep
// is about to read, classified now (outside any transaction: an AI call never
// holds one open). The unit writes them.
const ORPHANS_SQL = `
  SELECT id, company AS name, question, domain FROM leads
   WHERE ctid >= $1::tid AND ctid < $2::tid
     AND category IS NULL AND (company IS NULL OR TRIM(company) = '')`;

async function classifyOrphans(client, from, to, ctx) {
  const got = await lockRetry(client, "step 5", 45_000, () =>
    tx(client, 60, () => client.query(ORPHANS_SQL, [`(${from},0)`, `(${to},0)`]))
  );
  if (got === STOPPED) return STOPPED;
  const resolved = [];
  const aiQueue = [];
  for (const lead of got.rows) {
    const hit = classifyByKeywords(lead, ctx.matchers);
    if (hit) resolved.push({ id: lead.id, category: hit.category, confidence: hit.confidence, source: "keyword" });
    else aiQueue.push(lead);
  }
  if (ctx.aiEnabled && run.orphanAi > 0 && aiQueue.length > 0) {
    const queue = aiQueue.slice(0, run.orphanAi);
    run.orphanAi -= queue.length;
    for (let i = 0; i < queue.length; i += AI_BATCH) {
      const chunk = queue.slice(i, i + AI_BATCH);
      try {
        const { results, usage } = await classifyByAI(ctx.anthropic, chunk, ctx.systemPrompt, ctx.schema);
        ctx.tokens.input += usage.input;
        ctx.tokens.output += usage.output;
        const byIndex = indexResults(results, chunk.length, "leads");
        chunk.forEach((lead, j) => {
          const r = byIndex.get(j);
          if (r) resolved.push({ id: lead.id, category: r.category, confidence: Math.max(0, Math.min(1, r.confidence)), source: "ai" });
        });
      } catch (err) {
        ctx.counts.errors++;
        console.error(`  AI chunk failed (${chunk.length} company-less leads): ${err.message}`);
      }
    }
  }
  return resolved;
}

// One sweep unit: fn_sync_companies_range over [from, to), the range's
// company-less leads (step 5) within what the limits leave, and the cursor
// moved to `to`, all in one transaction. The lead writes it had to leave are
// added to the pass's total.
async function rangeUnit(client, from, to, orphans) {
  const limit = leadLimit();
  return tx(client, CFG.statementS, async () => {
    await markRun(client);
    const { rows: [u] } = await client.query(
      `SELECT f.* FROM ${HOLD_JOIN} fn_sync_companies_range($1, $2, $3, ${HOLD_ARGS}) f WHERE s.id = 1`,
      [from, to, limit]
    );
    const room = CFG.maxLeadUpdates <= 0 ? 0
      : Math.max(0, Math.min(run.propCap, CFG.maxLeadUpdates - run.budgetUsed - u.leads_propagated, run.leadRoom - u.leads_propagated));
    const take = orphans.slice(0, room);
    const written = await persistLeads(client, take);
    const orphanLeft = orphans.length - take.length;
    const left = u.leads_left + orphanLeft;
    const budget = run.budgetUsed + u.leads_propagated + written;
    const { rowCount } = await client.query(
      `UPDATE company_sync_state SET ${SAVE_BUDGET}, sweep_next_block = $3, sweep_pass_left = sweep_pass_left + $4
        WHERE id = 1 AND sweep_next_block = $2`,
      [budget, from, to, left]
    );
    if (rowCount !== 1) throw new StateChanged();
    return { ...u, orphansWritten: written, orphanLeft, left, budget };
  });
}

// The same range again, propagation only (more candidates than one statement
// may write); the cursor stays at `to`, the pass total takes the difference.
async function repeatUnit(client, from, to, leftBefore, orphanLeft) {
  const limit = leadLimit();
  return tx(client, CFG.statementS, async () => {
    const { rows: [u] } = await client.query(
      `SELECT f.* FROM ${HOLD_JOIN} fn_sync_companies_range($1, $2, $3, ${HOLD_ARGS}) f WHERE s.id = 1`,
      [from, to, limit]
    );
    const left = u.leads_left + orphanLeft;
    const budget = run.budgetUsed + u.leads_propagated;
    const { rowCount } = await client.query(
      `UPDATE company_sync_state SET ${SAVE_BUDGET}, sweep_pass_left = GREATEST(0, sweep_pass_left + $3)
        WHERE id = 1 AND sweep_next_block = $2`,
      [budget, to, left - leftBefore]
    );
    if (rowCount !== 1) throw new StateChanged();
    return { ...u, left, budget };
  });
}

// Step 1b (+5): the rolling sweep. Ranges of heap blocks from the persisted
// cursor; while sweep_cycle < sweep_fast_until as far as the run allows (a
// fast pass), after that 1/CATEGORIZE_SWEEP_DAYS of the heap per UTC day.
async function sweep(client, st, ctx) {
  const t = (run.counts.sweep = { units: 0, blocks: 0, leads: 0, inserted: 0, seeded: 0, propagated: 0, left: 0, orphans: 0, passes: 0 });
  let blocks = Math.max(125, CFG.sweepBlocks);
  let nblocks = 0;
  sweeping: for (;;) {
    const h = await stateStep(client, "sweep", () => client.query("SELECT (pg_relation_size('public.leads') / 8192)::bigint AS n"));
    if (h === STOPPED) break;
    nblocks = Number(h.rows[0].n);
    if (!st.cycle_open) {
      const opened = await stateStep(client, "sweep", () =>
        client.query(
          "UPDATE company_sync_state SET sweep_cycle_started_at = now(), sweep_next_block = 0, sweep_pass_left = 0, updated_at = now() WHERE id = 1"
        )
      );
      if (opened === STOPPED) break;
      Object.assign(st, { cycle_open: true, cycle_age_days: 0, sweep_next_block: 0, sweep_pass_left: 0 });
    }
    const fast = st.sweep_cycle < st.sweep_fast_until;
    // After the two companies passes a fast pass is there for lead writes: it
    // stops for the night when none are left today, instead of reading on.
    const leadsPass = fast && st.sweep_cycle >= 2 && CFG.maxLeadUpdates > 0;
    const target = fast ? nblocks : Math.min(nblocks, Math.ceil((nblocks * (st.cycle_age_days + 1)) / CFG.sweepDays));
    let next = Number(st.sweep_next_block);
    while (next < target) {
      if (leadsPass && leadLimit() === 0) {
        note("sweep: no lead writes left today: the full-speed pass continues next run");
        break;
      }
      if (!(await beforeUnit(client, 45_000))) break;
      const to = Math.min(next + blocks, target);
      const t0 = Date.now();
      let r;
      try {
        const orphans = await classifyOrphans(client, next, to, ctx);
        if (orphans === STOPPED) break;
        r = await lockRetry(client, `sweep at block ${next}`, 45_000, () => rangeUnit(client, next, to, orphans));
      } catch (err) {
        if (isTimeout(err)) shrinkPropCap(); // a smaller update next time too
        if (isTimeout(err) && blocks > 125) {
          blocks = Math.max(125, blocks >> 1);
          note(`sweep: a unit timed out, ${blocks} blocks a unit now`);
          continue;
        }
        if (isTimeout(err) || isLockWait(err) || err instanceof StateChanged) {
          note(`sweep: ${err.code} at block ${next}, the sweep continues next run`);
          break;
        }
        throw err;
      }
      if (r === STOPPED) break;
      cleanUnit();
      run.budgetUsed = r.budget;
      t.units++;
      t.blocks += to - next;
      t.leads += r.leads_read;
      t.inserted += r.companies_inserted;
      t.seeded += r.companies_seeded;
      t.propagated += r.leads_propagated;
      t.orphans += r.orphansWritten;
      let left = r.left;
      // More candidates than one statement may write: the same range again while the budget lasts.
      while (r.leads_left > 0 && r.leads_propagated > 0 && leadLimit() > 0 && (await beforeUnit(client, 45_000))) {
        let r2;
        try {
          r2 = await lockRetry(client, `sweep at block ${next}`, 45_000, () => repeatUnit(client, next, to, left, r.orphanLeft));
        } catch (err) {
          if (isTimeout(err)) shrinkPropCap();
          if (isTimeout(err) || isLockWait(err) || err instanceof StateChanged) {
            note(`sweep: ${err.code} repeating block ${next}, its leads wait for the next pass`);
            break;
          }
          throw err;
        }
        if (r2 === STOPPED) break;
        cleanUnit();
        run.budgetUsed = r2.budget;
        t.propagated += r2.leads_propagated;
        left = r2.left;
        r = { ...r, leads_left: r2.leads_left, leads_propagated: r2.leads_propagated };
      }
      t.left += left;
      st.sweep_pass_left += left;
      next = to;
      st.sweep_next_block = to;
      blocks = Math.max(125, Math.min(4000, Math.round((blocks * 20) / Math.max((Date.now() - t0) / 1000, 1))));
      if (t.units % 25 === 0) {
        console.log(`  sweep: block ${next}/${nblocks}, companies+${t.inserted} seeded=${t.seeded} leads-propagated=${t.propagated}, lead writes today ${run.budgetUsed}`);
      }
    }
    if (next < nblocks) break; // run end, a guard, a step stop, or this UTC day's share of a steady pass is done
    const bump = CFG.maxLeadUpdates > 0;
    let c;
    try {
      ({ rows: [c] } = await tx(client, 30, () =>
        client.query(
          `UPDATE company_sync_state
              SET sweep_cycle = sweep_cycle + 1, sweep_cycle_done_at = now(), sweep_next_block = 0, sweep_cycle_started_at = NULL,
                  sweep_last_pass_left = sweep_pass_left, sweep_pass_left = 0,
                  sweep_fast_until = CASE WHEN sweep_cycle < sweep_fast_until AND sweep_pass_left > 0 AND $2::boolean
                                          THEN GREATEST(sweep_fast_until, sweep_cycle + 2) ELSE sweep_fast_until END,
                  updated_at = now()
            WHERE id = 1 AND sweep_next_block = $1
            RETURNING sweep_cycle, sweep_fast_until, sweep_last_pass_left::bigint AS last_left`,
          [next, bump]
        )
      ));
    } catch (err) {
      if (!isTimeout(err) && !isLockWait(err)) throw err;
      note(`sweep: ${err.code} closing pass ${st.sweep_cycle + 1}, closed next run`);
      break;
    }
    if (!c) {
      note("sweep: company_sync_state changed under this run, the sweep continues next run");
      break;
    }
    t.passes++;
    const bumped = c.sweep_fast_until > st.sweep_fast_until;
    Object.assign(st, {
      sweep_cycle: c.sweep_cycle, sweep_fast_until: c.sweep_fast_until, cycle_open: false, sweep_next_block: 0,
      sweep_last_pass_left: Number(c.last_left), sweep_pass_left: 0,
    });
    console.log(
      `  sweep: pass ${c.sweep_cycle} over leads complete, ${c.last_left} lead write(s) left${bumped ? `: pass ${c.sweep_cycle + 1} runs at full speed too` : ""}`
    );
    if (c.sweep_cycle >= c.sweep_fast_until || run.stop) break sweeping; // steady state: the next pass starts next run
  }
  console.log(
    `  sweep: ${t.blocks} blocks (${t.leads} leads) in ${t.units} unit(s), companies+${t.inserted} seeded=${t.seeded} leads-propagated=${t.propagated} (left ${t.left}), company-less leads classified ${t.orphans}; cursor ${st.sweep_next_block}/${nblocks}`
  );
}

// Steps 2-3 (+4): uncategorized companies, from where the last run stopped.
// seedable: a categorized lead of the same key exists (held Clay leads too),
// found through idx_leads_company_norm and then the city/state of the key; the
// seed, not the keyword tier, categorizes such a company.
const PAGE_SQL = `
  SELECT c.id, c.name, c.domain,
         (SELECT l.question FROM leads l
          WHERE l.company IS NOT NULL
            AND lower(TRIM(l.company)) = lower(TRIM(c.name))
            AND l.question IS NOT NULL
          LIMIT 1) AS question,
         EXISTS (SELECT 1 FROM leads l
                  WHERE lower(TRIM(l.company)) = lower(TRIM(c.name))
                    AND l.category IS NOT NULL
                    AND lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, ''))) = c.company_key) AS seedable
  FROM companies c
  WHERE c.category IS NULL AND c.id > $1
  ORDER BY c.id LIMIT $2`;

async function classifyCompanies(client, st, ctx) {
  const { matchers, aiEnabled, anthropic, systemPrompt, schema, counts, tokens } = ctx;
  let lastId = st.keyword_after_id ?? ZERO_UUID;
  let processed = 0;
  let page = PAGE;
  const queue = [];
  const until = Date.now() + CFG.keywordMinutes * 60_000;

  while (processed < LIMIT && Date.now() < until && (await beforeUnit(client, 30_000))) {
    let companies;
    try {
      ({ rows: companies } = await tx(client, 60, () => client.query(PAGE_SQL, [lastId, Math.min(page, LIMIT - processed)])));
    } catch (err) {
      if (isLockWait(err)) {
        note(`companies: ${err.code} reading a page, the keyword tier continues next run`);
        break;
      }
      if (!isTimeout(err)) throw err;
      if (page > 1) {
        page = Math.max(1, page >> 1);
        note(`companies: a page timed out, ${page} a page now`);
        continue;
      }
      // One company whose sample-question lookup alone runs out of time: step over it.
      const { rows: [nx] } = await tx(client, 30, () =>
        client.query("SELECT id FROM companies WHERE category IS NULL AND id > $1 ORDER BY id LIMIT 1", [lastId])
      );
      if (!nx) break;
      note(`companies: skipped ${nx.id}, its sample-question lookup timed out`);
      lastId = nx.id;
      continue;
    }
    if (companies.length === 0) {
      // The end of the table: the next run starts again from the first id.
      if (!DRY_RUN) await stateStep(client, "companies", () => client.query("UPDATE company_sync_state SET keyword_after_id = NULL, updated_at = now() WHERE id = 1"));
      break;
    }
    lastId = companies[companies.length - 1].id;
    processed += companies.length;

    const resolved = [];
    const aiQueue = [];
    for (const company of companies) {
      if (company.seedable) {
        counts.seedable++; // a lead of its key will seed it (Bison/Clay > keyword)
        continue;
      }
      const hit = classifyByKeywords(company, matchers);
      if (hit) {
        resolved.push({ id: company.id, category: hit.category, source: "keyword" });
        counts.keyword++;
      } else {
        aiQueue.push(company);
      }
    }

    if (aiEnabled && aiQueue.length > 0) {
      for (let i = 0; i < aiQueue.length; i += AI_BATCH) {
        const chunk = aiQueue.slice(i, i + AI_BATCH);
        try {
          const { results, usage } = await classifyByAI(anthropic, chunk, systemPrompt, schema);
          tokens.input += usage.input;
          tokens.output += usage.output;
          const byIndex = indexResults(results, chunk.length, "companies");
          chunk.forEach((company, j) => {
            const r = byIndex.get(j);
            if (!r) { counts.unresolved++; return; }
            resolved.push({ id: company.id, category: r.category, source: "ai" });
            if (r.category === OTHER) counts.other++;
            else counts.ai++;
          });
        } catch (err) {
          counts.errors++;
          counts.unresolved += chunk.length;
          console.error(`  AI chunk failed (${chunk.length} companies): ${err.message} — will retry next run`);
        }
      }
    } else {
      counts.unresolved += aiQueue.length;
    }

    if (!DRY_RUN) {
      let ids;
      try {
        ids = await lockRetry(client, "companies", 30_000, () =>
          tx(client, 60, async () => {
            await markRun(client);
            const done = await persistCompanies(client, resolved);
            await client.query("UPDATE company_sync_state SET keyword_after_id = $1, updated_at = now() WHERE id = 1", [lastId]);
            return done;
          })
        );
      } catch (err) {
        if (!isLockWait(err) && !isTimeout(err)) throw err;
        note(`companies: ${err.code} writing a page, the keyword tier continues next run`);
        break;
      }
      if (ids === STOPPED) break;
      queue.push(...ids);
      await propagateCompanies(client, queue, false);
    }
    console.log(
      `  companies: ${processed} scanned | keyword=${counts.keyword} seedable=${counts.seedable} ai=${counts.ai} other=${counts.other} unresolved=${counts.unresolved}`
    );
  }
  if (!DRY_RUN) await propagateCompanies(client, queue, true);
}

// --full-pass-next: the next run sweeps all of leads from block 0 at full
// speed. Refused while a run holds the lease (a park is no run).
const FULL_PASS_SQL = `
  UPDATE company_sync_state
     SET sweep_fast_until = GREATEST(sweep_fast_until, sweep_cycle + 1), sweep_next_block = 0,
         sweep_cycle_started_at = NULL, sweep_pass_left = 0, updated_at = now()
   WHERE id = 1
     AND NOT EXISTS (SELECT 1 FROM worker_locks
                      WHERE key = $1 AND locked_until > now() AND locked_until <= now() + interval '2 hours 5 minutes')
   RETURNING sweep_cycle, sweep_fast_until`;

async function fullPassNext() {
  const client = newClient({ connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    const { rows } = await tx(client, 10, () => client.query(FULL_PASS_SQL, [LOCK_KEY]));
    if (rows.length === 0) {
      console.error("categorize-worker: a run holds the lease: nothing changed; ask again after it ends.");
      process.exitCode = 1;
      return;
    }
    console.log(
      `categorize-worker: the next run sweeps all of leads from block 0 at full speed (pass ${rows[0].sweep_cycle + 1}; full speed until pass ${rows[0].sweep_fast_until}).`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

let mainClient = null;
let auxClient = null; // second connection: releases the lease while the main one is busy
let leaseHeld = false;
let releasing = null;

function newClient(extra = {}) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL, keepAlive: true, ...extra });
  c.on("error", (err) => {
    console.error(`categorize-worker: database connection error: ${err.message}`);
    if (c === auxClient) auxClient = null;
    else if (c === mainClient) run.stop ??= "connection error";
  });
  return c;
}

// Release the lease on every way out: the end of the run, an error, a signal,
// the watchdog. Never on a connection that is inside a transaction.
function releaseNow() {
  if (!leaseHeld) return Promise.resolve();
  releasing ??= (async () => {
    for (const c of [auxClient, mainClient]) {
      if (c && !c._inTx && (await Promise.race([releaseLock(c), sleep(5000).then(() => false)]))) {
        leaseHeld = false;
        return;
      }
    }
    try {
      const c = newClient({ connectionTimeoutMillis: 5000 });
      await c.connect();
      if (await Promise.race([releaseLock(c), sleep(5000).then(() => false)])) leaseHeld = false;
      await Promise.race([c.end(), sleep(2000)]);
    } catch { /* the lease runs out on its own: 30 minutes at most, never past the deadline + 5 min */ }
  })();
  return releasing;
}

function exitAfterRelease(code) {
  setTimeout(() => process.exit(code), 20_000).unref(); // even if a release hangs
  releaseNow().finally(() => process.exit(code));
}

const hhmmIso = (iso) => iso.slice(11, 16);

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }
  if (FULL_PASS_NEXT) return fullPassNext();
  if (!OUTSIDE_WINDOW) {
    const why = windowConfigError(CFG.window, CFG.maxMinutes);
    if (why) {
      console.error(`categorize-worker: refusing: ${why} (a run at another hour: --outside-window --max-minutes N, N <= 60).`);
      process.exit(1);
    }
  }
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      if (run.stop === sig) process.exit(130);
      run.stop = sig;
      console.log(`categorize-worker: ${sig} — releasing the lease and exiting (the unit in flight rolls back)`);
      exitAfterRelease(sig === "SIGINT" ? 130 : 143);
    });
  }
  process.on("unhandledRejection", (err) => {
    console.error("categorize-worker fatal (unhandled):", err);
    exitAfterRelease(1);
  });

  const aiKey = PROVIDER === "openai" ? process.env.OPENAI_API_KEY : process.env.ANTHROPIC_API_KEY;
  const aiEnabled = !KEYWORD_ONLY && !!aiKey;
  const anthropic = aiEnabled && PROVIDER === "anthropic" ? new Anthropic() : null;

  const startedAt = new Date();
  const deadline = runDeadline(startedAt.getTime(), { window: CFG.window, maxMinutes: CFG.maxMinutes, outsideMinutes: OUTSIDE_WINDOW ? MAX_MINUTES : null });
  if (deadline === null) {
    console.log(`categorize-worker: outside ${CFG.window} UTC — nothing to do, no lease taken (a supervised run at another hour: --outside-window --max-minutes N).`);
    return;
  }
  run.deadline = deadline;
  LEASE_END = new Date(deadline + LEASE_GRACE_MS).toISOString();

  const client = (mainClient = newClient());
  await client.connect();

  // Another owner's lease (a park, or another run): exit without a write and
  // without touching it.
  const held = await readLease(client);
  const acquiredAt = held?.held ? null : await acquireLock(client);
  if (!acquiredAt) {
    const h = held?.held ? held : await readLease(client);
    console.log(
      h?.parked ? `categorize-worker: parked until ${h.until} (lease held by another owner): exiting, nothing written.`
      : `categorize-worker: lease held by another owner until ${h?.until ?? "(just released)"} (another run, or a park in its last 2h05m): exiting, nothing written.`
    );
    await client.end();
    return;
  }
  leaseHeld = true;
  run.acquiredAt = acquiredAt;
  run.lastRenew = Date.now();
  // Last resort (a hung statement or network): release and exit, before LEASE_END.
  setTimeout(() => {
    run.stop = "watchdog";
    console.error("categorize-worker: watchdog — still running past the deadline; releasing the lease and exiting");
    exitAfterRelease(1);
  }, Math.max(0, deadline + CFG.watchdogS * 1000 - Date.now())).unref();
  auxClient = newClient();
  await auxClient.connect().catch((err) => {
    console.error(`categorize-worker: no second connection (${err.message}); the lease is released on the main one`);
    auxClient = null;
  });

  const counts = { keyword: 0, seedable: 0, ai: 0, other: 0, unresolved: 0, errors: 0 };
  const tokens = { input: 0, output: 0 };
  let failure = null;
  let st = null;
  try {
    const { rows: categories } = await tx(client, 30, () =>
      client.query("SELECT name, keywords, description FROM lead_categories ORDER BY name")
    );
    if (categories.length === 0) {
      console.error("No taxonomy in lead_categories — seed it first (npm run seed-categories).");
      process.exitCode = 1;
      return;
    }
    const ctx = {
      matchers: buildMatchers(categories),
      systemPrompt: buildSystemPrompt(categories),
      schema: buildSchema(categories.map((c) => c.name)),
      aiEnabled, anthropic, counts, tokens,
    };
    st = await loadState(client);
    run.budgetUsed = st.budget_used;
    console.log(
      `categorize-worker: ${CFG.maxLeadUpdates > 0 ? `lead writes today ${run.budgetUsed}/${CFG.maxLeadUpdates}` : "lead writes off (companies only)"}; ` +
        `until ${new Date(deadline).toISOString().slice(11, 16)} UTC, lease ends by ${hhmmIso(LEASE_END)} UTC; ` +
        `${categories.length} categories, ${aiEnabled ? `model ${PROVIDER}/${MODEL}` : "keyword only"}${DRY_RUN ? "; DRY RUN" : ""}` +
        (OUTSIDE_WINDOW ? "; OUTSIDE the nightly window: agreed with the database session first? (it pauses Stage 2 before this run)" : "")
    );
    console.log(
      `  clay hold: ${st.clay_hold_from ? `'clay' categories stamped from ${st.clay_hold_from} to ${st.clay_hold_to ?? `${run.acquiredAt} (this run's start, set by its first unit)`} are held` : "off"}`
    );
    await checkCompaniesAutovacuum(client);
    if (await checkGuards(client)) {
      const g = run.guards;
      console.log(
        `  guards: leads dead rows ${g.deadLeads}, companies dead rows ${g.deadCompanies} (autovacuum at ${run.companiesAvTrigger}), pg_wal ${(g.wal / GiB).toFixed(2)} GB, database ${(g.db / GiB).toFixed(1)} GB`
      );
      const catchUp = st.sweep_cycle < st.sweep_fast_until;
      console.log(`  order: ${catchUp ? "1a, 1b with 5, then 2-4 (catch-up: seeding first)" : "1a, 2-4, then 1b with 5"}`);
      if (!DRY_RUN) await syncNewLeads(client, st); // step 1a
      if (catchUp) {
        if (!DRY_RUN && !run.stop) await sweep(client, st, ctx); // step 1b (+5)
        if (!run.stop) await classifyCompanies(client, st, ctx); // steps 2-4
      } else {
        if (!run.stop) await classifyCompanies(client, st, ctx); // steps 2-4
        if (!DRY_RUN && !run.stop) await sweep(client, st, ctx); // step 1b (+5)
      }
    }
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    const [inRate, outRate] = PROVIDER === "openai" ? (OPENAI_RATES[MODEL] ?? [0.15, 0.6]) : [1, 5]; // haiku-4-5: [1, 5]
    const estCost = (tokens.input / 1e6) * inRate + (tokens.output / 1e6) * outRate;
    const catchUp = st && {
      done: st.sweep_cycle >= 2 && st.sweep_last_pass_left === 0,
      passes: st.sweep_cycle, fast_until: st.sweep_fast_until,
      last_pass_left: st.sweep_last_pass_left, this_pass_left: st.sweep_pass_left, cursor: st.sweep_next_block,
    };
    if (catchUp) {
      console.log(
        `  catch-up: ${catchUp.done ? "done" : "not done"}: ${catchUp.passes} pass(es) over leads complete, the last one left ${catchUp.last_pass_left ?? "-"} lead write(s); ` +
          `this pass so far ${catchUp.this_pass_left}${catchUp.passes < catchUp.fast_until ? `; full speed until pass ${catchUp.fast_until}` : ""}`
      );
      if (!catchUp.done && catchUp.passes >= catchUp.fast_until && CFG.maxLeadUpdates > 0 && (catchUp.last_pass_left ?? 0) > 0) {
        note(`${catchUp.last_pass_left} lead write(s) were left on the last pass and the sweep is at 1/${CFG.sweepDays} a day: --full-pass-next makes the next run a full-speed pass`);
      }
    }
    console.log(
      `categorize-worker ${failure ? "failed" : "done"}: keyword=${counts.keyword} seedable=${counts.seedable} ai=${counts.ai} other=${counts.other} unresolved=${counts.unresolved} errors=${counts.errors}` +
        ` | ${CFG.maxLeadUpdates > 0 ? `lead writes today ${run.budgetUsed}/${CFG.maxLeadUpdates}` : "lead writes off"} | stop: ${failure ? failure.message : run.stop ?? "work done"}` +
        (aiEnabled ? ` | AI tokens in=${tokens.input} out=${tokens.output} (~$${estCost.toFixed(2)})` : "")
    );
    const summary = {
      started_at: run.acquiredAt, ended_at: new Date().toISOString(), lease_end: LEASE_END, outside_window: OUTSIDE_WINDOW,
      stop: failure ? `error: ${failure.message}`.slice(0, 300) : run.stop ?? "work done",
      lead_writes_today: run.budgetUsed, lead_write_cap: CFG.maxLeadUpdates, catch_up: catchUp,
      clay_hold: st && { from: st.clay_hold_from, to: st.clay_hold_to ?? (run.marked ? run.acquiredAt : null) },
      companies: counts, steps: run.counts, guards: run.guards, companies_autovacuum_at: run.companiesAvTrigger ?? null,
      notes: run.notes.slice(0, 20),
    };
    for (const writer of DRY_RUN ? [] : [mainClient, auxClient].filter((c) => c && !c._inTx)) {
      const ok = await tx(writer, 30, async () => {
        await writer.query("UPDATE company_sync_state SET last_run = $1::jsonb WHERE id = 1", [JSON.stringify(summary)]);
        if (run.marked) {
          await writer.query(
            `UPDATE company_sync_state
                SET run_history = (SELECT COALESCE(jsonb_agg(CASE WHEN (h.e->>'started_at')::timestamptz = $1::timestamptz
                                                                  THEN jsonb_set(h.e, '{ended_at}', to_jsonb(now())) ELSE h.e END ORDER BY h.o), '[]'::jsonb)
                                     FROM jsonb_array_elements(run_history) WITH ORDINALITY AS h(e, o))
              WHERE id = 1`,
            [run.acquiredAt]
          );
        }
        return true;
      }).catch((err) => console.error(`  could not write last_run: ${err.message}`));
      if (ok) break;
    }
    await releaseNow();
    await Promise.all([mainClient, auxClient].map((c) => c?.end().catch(() => {})));
  }
}

// $/MTok (in, out) by model; an OpenAI model not listed is priced as gpt-4o-mini.
const OPENAI_RATES = { "gpt-6-luna": [0.1, 0.5], "gpt-4o-mini": [0.15, 0.6] };

// Run only as the entry point: the tests import the window functions above.
const IS_MAIN = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (IS_MAIN) {
  main().catch(async (err) => {
    console.error("categorize-worker fatal:", err);
    await releaseNow();
    process.exit(1);
  });
}
