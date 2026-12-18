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
 * Its last part (migrations 162 and 169) writes made-up leads that an alias,
 * the lead rule or a borough placed and checks the City chip and the pairs
 * take them: an entry "New York City" takes its five boroughs (169), a "New
 * York" lead with no ZIP is on Manhattan (the lead rule, 2026-12-19), and an
 * excluded borough drops out of both. On the local database only (removed at
 * the end; skipped anywhere else). 162 and 169 must be applied there
 * (scripts/fixtures/migration-169.mjs apply, and back-out after, until 169 is
 * on main).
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
import { entryKeysIn } from "./lib/aiark/geo.mjs";
import { CITY_ALIASES, CITY_PARTS, entryNames, keptSpellings, MANHATTAN_ID } from "./lib/city-aliases.mjs";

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

  // 7. The client term rule (migration 163). Picking a client must match its terms as the push gate does
  //    ("rule": 5 characters or fewer as whole words, longer anywhere), or every read built from the page's
  //    filters (the count, exports, send-preview, the direct push, push-batch) drops leads the gate lets
  //    through. Made-up terms; scripts/test-term-rule.mjs (C4) runs the same page code against the database.
  console.log("\n── the client term rule on the Leads page (migration 163) ──");
  {
    const patch: TargetingPatch = {
      locations: { include: [], exclude: [] }, categorySearchInclude: ["spa"], keywordExclude: [], categorySearchExclude: ["bar", "pub", "cleaning"],
    };
    const s = filterReducer(DEFAULT_FILTER_STATE, { type: "APPLY_CLIENT_TARGETING", patch } as never);
    ok("picking a client sets the client term rule on both Category sides its terms fill",
      s.categorySearch.excludeMode === "rule" && s.categorySearch.includeMode === "rule", JSON.stringify(s.categorySearch));
    // What a server route reads: the page's filters as JSON, through normalizeFilterState, then buildRpcFilters.
    const wire = normalizeFilterState(JSON.parse(JSON.stringify(s)));
    const cs = (buildRpcFilters(wire) as unknown as { categorySearch: Record<string, unknown> }).categorySearch;
    ok("... the mode survives the trip to a server route (normalizeFilterState) and reaches the Leads filter (buildRpcFilters)",
      wire.categorySearch.excludeMode === "rule" && wire.categorySearch.includeMode === "rule" &&
        cs.excludeMode === "rule" && cs.includeMode === "rule" && cs.matchMode === "contains",
      JSON.stringify(cs));
    const handTyped = filterReducer(
      { ...DEFAULT_FILTER_STATE, categorySearch: { ...DEFAULT_FILTER_STATE.categorySearch, exclude: ["typed"], excludeMode: "exact" } },
      { type: "APPLY_CLIENT_TARGETING", patch } as never);
    ok("a side already holding terms typed by hand keeps its own mode; the empty side takes the rule",
      handTyped.categorySearch.excludeMode === "exact" && handTyped.categorySearch.exclude.includes("bar") && handTyped.categorySearch.includeMode === "rule");
    const back = filterReducer(s, { type: "REMOVE_CLIENT_TARGETING", patch } as never);
    ok("deselecting the client takes the rule back off the sides it empties: the Category search is the default again",
      JSON.stringify(back.categorySearch) === JSON.stringify(DEFAULT_FILTER_STATE.categorySearch), JSON.stringify(back.categorySearch));
    const handBack = filterReducer(handTyped, { type: "REMOVE_CLIENT_TARGETING", patch } as never);
    ok("... and leaves a side still holding a hand-typed term as it was",
      handBack.categorySearch.excludeMode === "exact" && JSON.stringify(handBack.categorySearch.exclude) === JSON.stringify(["typed"]) &&
        handBack.categorySearch.includeMode === undefined,
      JSON.stringify(handBack.categorySearch));
    const others = normalizeFilterState({
      jobTitle: { include: ["x"], exclude: [], operator: "OR", includeMode: "rule" }, customTags: { include: ["y"], exclude: [], excludeMode: "rule" },
    } as never);
    ok("'rule' belongs to the Category search alone: any other field still drops it", others.jobTitle.includeMode === undefined && others.customTags.excludeMode === undefined);
    ok("... and an unknown mode is still dropped there",
      normalizeFilterState({ categorySearch: { include: [], exclude: ["x"], excludeMode: "fuzzy" } } as never).categorySearch.excludeMode === undefined);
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
    // A pair's city as the gate keys it (migrations 162 and 169): accents folded, then the state's aliases, and the
    // places the entry covers (entryKeysIn: an entry "New York City" also its five boroughs).
    const coveredStates = [...new Set((t.include_locations ?? []).filter((e) => e.state).map((e) => e.state))];
    const pairs = (t.include_locations ?? []).filter((e) => e.city).flatMap((e) => {
      const state = String(e.state ?? "").toUpperCase();
      return entryKeysIn(String(e.country ?? "").toUpperCase(), state, e.city).map((k: string) => `${k}|${state}`);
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

  // ---- Leads an alias, the lead rule or a borough placed (162, 169) --------
  // Through an alias or the lead rule the location job keeps a lead's city as
  // written: "New York" with no ZIP or a Manhattan ZIP on Manhattan, with
  // another ZIP on New York City, "Bronx" on The Bronx. An entry "New York
  // City" covers its five boroughs (169). The City chip (an exact, case-blind
  // match on the text, next to the pairs) must hold every text a lead on the
  // entry's places can hold, or the Leads page, its counts, exports and push
  // batches drop leads the send gate takes; an excluded borough drops out of
  // the pairs and the chip. Made-up leads under a made-up domain and made-up
  // rules (no client of the database); the leads are removed at the end. It
  // writes, so the local database only: anywhere else the part is skipped and
  // the rest of this file stays read-only.
  console.log(`\n── leads an alias, the lead rule or a borough placed (162, 169) ──`);
  if (!["127.0.0.1", "localhost"].includes(new URL(String(DB)).hostname)) {
    console.log("  (skipped: it writes made-up leads, so it runs on the local database only)");
  } else {
    ok('keptSpellings: New York City and "New York" for New York City, "New York" for Manhattan (the lead rule), The Bronx and "Bronx" for The Bronx, nothing elsewhere',
      JSON.stringify([
        keptSpellings("US", "NY", "newyorkcity"), keptSpellings("US", "NY", "manhattan"), keptSpellings("US", "NY", "thebronx"),
        keptSpellings("US", "TX", "newyork"), keptSpellings("US", "NY", "brooklyn"), keptSpellings("US", "TX", "manhattan"),
      ]) === JSON.stringify([["New York City", "New York"], ["New York"], ["The Bronx", "Bronx"], [], [], []]));
    const n = entryNames("US", "NY", "newyorkcity", "New York City", { leaveOut: ["statenisland"] });
    ok("entryNames: New York City's own names, then its boroughs' (an excluded one left out); a borough or any other city alone",
      JSON.stringify(n) === JSON.stringify({ own: ["New York City", "New York"], parts: ["Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx"] }) &&
        JSON.stringify(entryNames("US", "NY", "brooklyn", "Brooklyn")) === JSON.stringify({ own: ["Brooklyn"], parts: [] }) &&
        JSON.stringify(entryNames("US", "TX", "austin", "Austin")) === JSON.stringify({ own: ["Austin"], parts: [] }));

    const DOMAIN = "ctt162.example";
    const NYC = CITY_ALIASES.find((a) => a.alias === "newyork")!.id;
    const BRONX = CITY_ALIASES.find((a) => a.alias === "bronx")!.id;
    const part = (key: string) => CITY_PARTS.find((p) => p.key === key)!.id;
    const { rows: [ref] } = await tq<{ tx: string | null; austin: string | null }>(
      `select (select g.geoname_id from geo_locations g where g.geoname_id = any(fn_city_ids('US', 'TX', 'New York'))
                order by g.population desc nulls last, g.geoname_id limit 1)::text as tx,
              (select g.geoname_id from geo_locations g where g.geoname_id = any(fn_city_ids('US', 'TX', 'Austin'))
                order by g.population desc nulls last, g.geoname_id limit 1)::text as austin`);
    // name, city text, state, ZIP, the place the location job gives it
    const leads: Array<[string, string, string, string | null, number | string | null]> = [
      ["bronx-alias", "Bronx", "NY", "10451", BRONX],
      ["bronx-name", "The Bronx", "NY", null, BRONX],
      ["brooklyn", "Brooklyn", "NY", null, part("brooklyn")],
      ["manhattan-name", "Manhattan", "NY", null, MANHATTAN_ID],
      ["manhattan-nozip", "New york", "NY", null, MANHATTAN_ID],
      ["manhattan-zip", "New York", "NY", "10013", MANHATTAN_ID],
      ["nyc-alias-zip", "NEW YORK", "NY", "11201", NYC],
      ["nyc-name", "New York City", "NY", null, NYC],
      ["queens", "Queens", "NY", "11375", part("queens")],
      ["staten", "Staten Island", "NY", null, part("statenisland")],
      ["tx-austin", "Austin", "TX", null, ref.austin],
      ["tx-newyork", "New York", "TX", null, ref.tx],
    ];
    const clean = () => tq(`delete from leads where email like $1`, [`%@${DOMAIN}`]);
    await clean();
    try {
      for (const [n, city, st, zip, loc] of leads) {
        await tq(
          `insert into leads (email, company, city, state, country, state_code, country_code, postal_code, location_id, location_status, location_source)
           values ($1, 'ctt162 test', $2, $3, 'USA', $3, 'US', $4, $5::bigint, 'resolved', 'source')`,
          [`${n}@${DOMAIN}`, city, st, zip, loc]);
      }
      const rowFor = (include: LocationTargetEntry[], exclude: LocationTargetEntry[] = []): TargetingRow =>
        ({ client_tag: "CTT162", include_locations: include, exclude_locations: exclude, include_terms: [], exclude_terms: [] });
      /** The made-up leads the Leads page's filters take: the reducer's state through buildRpcFilters and fn_lead_filter_conditions. */
      const takes = async (s: ReturnType<typeof applied>) => {
        const rpc = buildRpcFilters(normalizeFilterState({
          ...DEFAULT_FILTER_STATE,
          locationTargets: s.locationTargets,
          location: { ...DEFAULT_FILTER_STATE.location, state: s.location.state, city: s.location.city },
        } as never));
        const { rows: [{ w }] } = await tq<{ w: string }>(`select array_to_string(fn_lead_filter_conditions($1::jsonb), ' AND ') as w`, [JSON.stringify(rpc)]);
        const { rows } = await tq<{ n: string }>(
          `select split_part(l.email, '@', 1) as n from leads l where ${w} and l.email like $1 order by 1`, [`%@${DOMAIN}`]);
        return rows.map((r) => r.n);
      };
      const NY = (city: string): LocationTargetEntry => ({ country: "US", state: "NY", city });
      const MANHATTAN_LEADS = ["manhattan-name", "manhattan-nozip", "manhattan-zip"];
      const NYC_LEADS = ["bronx-alias", "bronx-name", "brooklyn", ...MANHATTAN_LEADS, "nyc-alias-zip", "nyc-name", "queens", "staten"];
      const NYC_CHIP = ["New York City", "New York", "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"];
      const cases: Array<[string, LocationTargetEntry[], LocationTargetEntry[], string[], string[], string[] | null]> = [
        ["a Manhattan entry (a \"New York\" lead with no ZIP is Manhattan's)", [NY("Manhattan")], [], MANHATTAN_LEADS, ["manhattan-name"], ["Manhattan", "New York"]],
        ["a New York City entry (its five boroughs too)", [NY("New York City")], [], NYC_LEADS, ["nyc-name"], NYC_CHIP],
        ["an entry spelled New York, NY", [NY("New York")], [], NYC_LEADS, ["manhattan-nozip", "manhattan-zip", "nyc-alias-zip"],
          ["New York", "New York City", "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"]],
        ["a New York City entry with Staten Island excluded", [NY("New York City")], [NY("Staten Island")], NYC_LEADS.filter((x) => x !== "staten"), ["nyc-name"],
          NYC_CHIP.filter((c) => c !== "Staten Island")],
        ["a New York City entry with Manhattan excluded (its \"New York\" leads with no ZIP go too)", [NY("New York City")], [NY("Manhattan")],
          NYC_LEADS.filter((x) => !MANHATTAN_LEADS.includes(x)), ["nyc-name"], ["New York City", "New York", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"]],
        ["a The Bronx entry", [NY("The Bronx")], [], ["bronx-alias", "bronx-name"], ["bronx-name"], ["The Bronx", "Bronx"]],
        ["a Brooklyn entry (no parts)", [NY("Brooklyn")], [], ["brooklyn"], ["brooklyn"], ["Brooklyn"]],
        ["Texas' New York", [{ country: "US", state: "TX", city: "New York" }], [], ["tx-newyork"], ["tx-newyork"], ["New York"]],
        ["Manhattan and New York City together", [NY("Manhattan"), NY("New York City")], [], NYC_LEADS, ["manhattan-name", "nyc-name"], null],
      ];
      for (const [label, include, exclude, want, namesOnly, chip] of cases) {
        const s = applied(rowFor(include, exclude));
        const got = await takes(s);
        ok(`${label}: the City chip [${s.location.city.include.join(", ")}] and the pairs take ${want.join(", ")}`,
          JSON.stringify(got) === JSON.stringify(want) && (chip === null || JSON.stringify(s.location.city.include) === JSON.stringify(chip)),
          `took ${got.join(", ") || "none"}; chip ${s.location.city.include.join(", ")}`);
        // What the chip took with the entries' own names alone.
        const before = await takes({ ...s, location: { ...s.location, city: { ...s.location.city, include: include.map((e) => e.city as string) } } });
        ok(`... with the entries' names alone the chip would take only ${namesOnly.join(", ")} (the check sees the drop)`,
          JSON.stringify(before) === JSON.stringify(namesOnly), `took ${before.join(", ") || "none"}`);
        const back = filterReducer(s, { type: "REMOVE_CLIENT_TARGETING", patch: patchFor(rowFor(include, exclude)) } as never);
        ok("... and deselecting takes every name back out", back.location.city.include.length === 0 && back.locationTargets.include.length === 0 &&
          back.locationTargets.exclude.length === 0, back.location.city.include.join(", "));
      }
      const both = applied(rowFor(cases[cases.length - 1][1]));
      ok('"New York" is in the chip once for Manhattan and New York City together',
        both.location.city.include.filter((c) => c.toLowerCase() === "new york").length === 1, both.location.city.include.join(", "));
    } finally {
      await clean();
    }
  }

  await db.end();
  console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"} — ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
