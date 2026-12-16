/**
 * Verifies that selecting a client on the Leads page applies its targeting
 * CORRECTLY — i.e. that city+state stay paired.
 *
 * Regression under test (2026-08-19): locations used to be flattened into the
 * flat City/State chips. Those chips AND independently and cannot express a
 * pair, so the state was discarded and the City chip held bare city names that
 * match in ANY state. Client BBS saw Washington DC, Rockville MD and Syracuse
 * NY leads for a Utah/Nevada target list.
 *
 * This drives the REAL reducer and the REAL buildRpcFilters, then pushes the
 * result through the REAL fn_lead_filter_conditions in Postgres and counts, so
 * it exercises the whole path rather than a reimplementation of it.
 *
 *   npx tsx scripts/test-client-targeting.mts            # all clients
 *   npx tsx scripts/test-client-targeting.mts BBS ABM    # named clients
 */
import { Client } from "pg";
import { filterReducer } from "../src/lib/hooks/use-filters";
import { DEFAULT_FILTER_STATE, normalizeFilterState, needsClientTargeting } from "../src/types/filters";
import { buildRpcFilters } from "../src/lib/filters/build-rpc-filters";
import type { TargetingPatch } from "../src/lib/hooks/use-filters";
import type { LocationTargetEntry } from "../src/types/filters";
import { cityKeyIn } from "./lib/aiark/geo.mjs";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");

let pass = 0;
let fail = 0;
const ok = (name: string, cond: boolean, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

interface TargetingRow {
  client_tag: string;
  include_locations: LocationTargetEntry[] | null;
  exclude_locations: LocationTargetEntry[] | null;
  include_terms: string[] | null;
  exclude_terms: string[] | null;
}

// Mirrors the patch that leads/page.tsx builds on client select.
function patchFor(t: TargetingRow): TargetingPatch {
  return {
    locations: { include: t.include_locations ?? [], exclude: t.exclude_locations ?? [] },
    categorySearchInclude: t.include_terms ?? [],
    keywordExclude: [],
    categorySearchExclude: t.exclude_terms ?? [],
  };
}

const applied = (t: TargetingRow) =>
  filterReducer(DEFAULT_FILTER_STATE, { type: "APPLY_CLIENT_TARGETING", patch: patchFor(t) } as never);

async function main() {
  const only = process.argv.slice(2).map((s) => s.toUpperCase());
  const db = new Client({ connectionString: DB });
  await db.connect();
  // Transaction-scoped timeout: DATABASE_URL is the 6543 TRANSACTION pooler, where a
  // session-level SET leaks onto a shared backend (2026-09-16 push-worker outage).
  const tq = async <R extends import("pg").QueryResultRow = any>(sql: string, params?: unknown[]) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    await db.query("begin");
    try { await db.query("set local statement_timeout = '180s'"); const r = await db.query<R>(sql, params); await db.query("commit"); return r; }
    catch (e) { await db.query("rollback").catch(() => {}); throw e; }
  };

  const { rows } = await tq<TargetingRow>(
    `select client_tag, include_locations, exclude_locations, include_terms, exclude_terms
       from client_targeting
      where jsonb_array_length(coalesce(include_locations::jsonb,'[]'::jsonb)) > 0
      order by client_tag`
  );
  const targets = only.length ? rows.filter((r) => only.includes(r.client_tag)) : rows;
  console.log(`\nTesting ${targets.length} client(s) with location targeting\n`);

  // ---- Structural invariants, every client ----------------------------------
  console.log("── structural invariants (all clients) ──");
  let cityChipPolluted = 0, pairsLost = 0, stateMissing = 0, roundTripDirty = 0;

  for (const t of targets) {
    const s = applied(t);
    const entries = t.include_locations ?? [];
    const withCity = entries.filter((e) => e.city);
    const coveredStates = [...new Set(entries.filter((e) => e.state).map((e) => e.state))];

    // 1. THE BUG: bare city names match that city in EVERY state, so they must
    //    never be the ONLY location filter. The City chip is allowed to show
    //    them for visibility, but locationTargets must always carry the pairs.
    if (s.location.city.include.length > 0 && s.locationTargets.include.length === 0) cityChipPolluted++;

    // 2. Every city entry must survive as a PAIR in locationTargets.
    const paired = new Set(s.locationTargets.include.map((e) => `${e.country}|${e.state ?? ""}|${e.city ?? ""}`));
    if (withCity.some((e) => !paired.has(`${e.country}|${e.state ?? ""}|${e.city ?? ""}`))) pairsLost++;

    // 3. Every covered state must be visible in the State chip.
    if (coveredStates.some((st) => !s.location.state.include.includes(st as string))) stateMissing++;

    // 4. Deselecting must restore the default state exactly.
    const back = filterReducer(s, { type: "REMOVE_CLIENT_TARGETING", patch: patchFor(t) } as never);
    if (back.locationTargets.include.length !== 0 ||
        back.locationTargets.exclude.length !== 0 ||
        back.location.state.include.length !== 0 ||
        back.location.city.include.length !== 0) roundTripDirty++;
  }

  ok("bare city names are never the only location filter", cityChipPolluted === 0, `${cityChipPolluted} client(s) unpaired`);
  ok("every city entry survives as a city+state pair", pairsLost === 0, `${pairsLost} client(s) lost pairs`);
  ok("every covered state is visible in the State chip", stateMissing === 0, `${stateMissing} client(s) missing states`);
  ok("deselecting a client restores a clean slate", roundTripDirty === 0, `${roundTripDirty} client(s) left residue`);

  // 5. Targeting EDITED while the page is open (2026-09-21 incident: JPCA's
  //    cities were saved at 16:14, an export at 16:40 still ran without them,
  //    scanned all 9M leads and timed out). The page now stores the row's
  //    updated_at with the patch and swaps remove-then-apply; this checks the
  //    swap leaves the new rules and NONE of the old ones.
  {
    const withCities = targets.find((t) => (t.include_locations ?? []).some((e) => e.city));
    if (!withCities) {
      ok("stale-targeting swap", false, "no client with city targeting to test against");
    } else {
      const oldPatch: TargetingPatch = {
        locations: { include: [], exclude: [] },      // rules BEFORE the edit: terms only, no cities
        categorySearchInclude: [],
        keywordExclude: [],
        categorySearchExclude: ["stale term"],
      };
      const newPatch = patchFor(withCities);
      const stale = filterReducer(DEFAULT_FILTER_STATE, { type: "APPLY_CLIENT_TARGETING", patch: oldPatch } as never);
      ok("before the swap the page is in the broken state (terms, no cities)",
        stale.categorySearch.exclude.includes("stale term") && stale.locationTargets.include.length === 0);
      // What the fix does on re-check: remove the old patch, then apply the new.
      const swapped = filterReducer(
        filterReducer(stale, { type: "REMOVE_CLIENT_TARGETING", patch: oldPatch } as never),
        { type: "APPLY_CLIENT_TARGETING", patch: newPatch } as never);
      const cities = (withCities.include_locations ?? []).filter((e) => e.city);
      const paired = new Set(swapped.locationTargets.include.map((e) => `${e.country}|${e.state ?? ""}|${e.city ?? ""}`));
      ok("after the swap the new cities are applied",
        cities.length > 0 && cities.every((e) => paired.has(`${e.country}|${e.state ?? ""}|${e.city ?? ""}`)),
        `${swapped.locationTargets.include.length} targeted locations`);
      ok("after the swap no value from the old rules survives",
        !swapped.categorySearch.exclude.includes("stale term"),
        `categorySearch.exclude still has: ${swapped.categorySearch.exclude.filter((v) => v === "stale term").join(", ")}`);

      // 6. A saved search / shared link that NAMES a client but carries no
      //    territory. Shared search babb4aff… was exactly this and its export
      //    timed out after scanning all 9M leads; loading it must pull the
      //    client's targeting in. A search that DID narrow the cities by hand
      //    must be left alone.
      const tag = withCities.client_tag;
      ok("a client search with no territory asks for targeting",
        needsClientTargeting({ clientTag: tag, locationTargets: { include: [], exclude: [] } }) === tag);
      ok("a client search that narrowed the cities by hand is left alone",
        needsClientTargeting({ clientTag: tag, locationTargets: { include: [(withCities.include_locations ?? [])[0]], exclude: [] } }) === null);
      ok("a search with no client tag asks for nothing",
        needsClientTargeting({ clientTag: null, locationTargets: { include: [], exclude: [] } }) === null);
      ok("an exclude-only targeting still counts as its own",
        needsClientTargeting({ clientTag: tag, locationTargets: { include: [], exclude: [{ country: "US", state: "AL" }] } }) === null);
    }
  }

  // ---- Behavioural check against the database ------------------------------
  // Location part only, so any difference is attributable to the pairing fix.
  const sample = only.length ? targets : targets.slice(0, 6);
  console.log(`\n── database behaviour (${sample.length} client(s)) ──`);

  for (const t of sample) {
    const s = applied(t);
    const rpc = buildRpcFilters(normalizeFilterState({
      ...DEFAULT_FILTER_STATE,
      locationTargets: s.locationTargets,
      location: { ...DEFAULT_FILTER_STATE.location, state: s.location.state, city: s.location.city },
    } as never));

    const { rows: [{ w }] } = await tq<{ w: string }>(
      `select array_to_string(fn_lead_filter_conditions($1::jsonb), ' AND ') as w`, [JSON.stringify(rpc)]
    );
    if (!w) { ok(`${t.client_tag}: produced a location condition`, false, "empty WHERE"); continue; }

    // fn_location_entry_condition resolves a city+state entry to GEONAME IDS and
    // matches l.location_id, so the authority on where a lead is is its resolved
    // geo row — NOT the free-text l.city column, which can disagree with it
    // (BBS has 6 such rows, e.g. city text "Austin" resolving to Las Vegas, NV).
    // Assert against the resolved place, and against the state the client covers.
    // A pair's city as the gate keys it (migration 163): accents folded, then the state's aliases (cityKeyIn).
    const coveredStates = [...new Set((t.include_locations ?? []).filter((e) => e.state).map((e) => e.state))];
    const pairs = (t.include_locations ?? []).filter((e) => e.city).map((e) => {
      const state = String(e.state ?? "").toUpperCase();
      return `${cityKeyIn(String(e.country ?? "").toUpperCase(), state, e.city)}|${state}`;
    });

    const { rows: [r] } = await tq<{ total: string; out_of_state: string; off_target: string }>(
      `with m as (
         select l.state_code, g.city_key, a.state_code as geo_state
           from leads l
           left join geo_locations g on g.geoname_id = l.location_id
           left join geo_admin1 a on a.country_code = g.country_code and a.admin1_code = g.admin1_code
          where ${w} and l.is_bounced = false)
       select count(*) as total,
              -- the client's actual complaint: a lead outside the covered states
              count(*) filter (where state_code is not null and upper(state_code) <> all($1::text[])) as out_of_state,
              -- pairing: resolved place must be one of the client's city+state pairs
              count(*) filter (where city_key is not null
                                 and (city_key || '|' || upper(geo_state)) <> all($2::text[])) as off_target
         from m`,
      [coveredStates, pairs]
    );
    const total = Number(r.total), oos = Number(r.out_of_state), off = Number(r.off_target);
    ok(`${t.client_tag}: 0 out-of-state leads (of ${total.toLocaleString()} matched)`, oos === 0, `${oos.toLocaleString()} outside ${coveredStates.join("/")}`);
    ok(`${t.client_tag}: every matched lead resolves to a targeted city+state`, off === 0, `${off.toLocaleString()} off-target`);
  }

  await db.end();
  console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"} — ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
