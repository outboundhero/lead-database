// Targeting sync: non-answers and echoed examples (scripts/lib/targeting-answers.mjs).
//
//   node scripts/test-targeting-answers.mjs
//
// Pure: no AI, no database, no network. The real prompts are read from the sync
// script's source, so a reworded example line fails here instead of silently
// turning the echo check off. The exclusion prompt is also held to the client
// term rule (migration 163) its lists are matched by: its rule 10 names the
// pipeline's whole-word limit (WHOLE_WORD_MAX), and its worked example holds
// no bare generic word. And a reply's exclusion keywords are cleaned and
// capped, never cut (cleanKeywords, EXCLUDE_KEYWORDS_MAX); test-client-location
// runs the sync itself over a reply above the cap.
// The onboarding categories (migration 168, scripts/lib/target-categories.mjs):
// a reply's list (stored spelling, unknown names and names on both sides out,
// code-unit order), each client's plan, the value stored, a target-only change,
// and by source: the categories' own statement names no other column, and the
// row's write still writes no include list. test-target-categories runs the
// sync itself against the local database.
import { readFileSync } from "node:fs";
import { clientTermTest, WHOLE_WORD_MAX } from "./lib/enrich/client-checks.mjs";
import { cleanKeywords, echoesExample, exampleItems, EXCLUDE_KEYWORDS_MAX, isNonAnswer, partExclusionWords, said } from "./lib/targeting-answers.mjs";
import { categoriesFromReply, categoriesPlan, categoriesValue, targetOnlyChange } from "./lib/target-categories.mjs";

let passed = 0, failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ""}`); }
};

// ── Non-answers ─────────────────────────────────────────────────────────────
console.log("non-answers");
const NOT_ANSWERS = [
  "", "   ", "\n", "N/A", "n/a", "NA", "n.a.", "N / A", "None", "none.", "NO", "nil", "null", "Nothing",
  "-", "--", "\u2014", "\u2013", "...", "_", "x", "TBD", "tba", "Unknown", "not sure", "Not applicable",
  "same", "Same as above", "same as before", "see above", "See attached", "see email", "As discussed",
  "Already Provided", "already provided!", "Provided", "provided above", "Already sent", "sent already",
  "given", "shared previously",
];
for (const v of NOT_ANSWERS) check(`no answer: ${JSON.stringify(v)}`, isNonAnswer(v));
check("null and undefined are no answer", isNonAnswer(null) && isNonAnswer(undefined));

const ANSWERS = [
  "No restaurants", "None of: schools, churches", "residential", "salons, residential, bakeries",
  "N/A for Texas, but exclude Austin", "Already provided: Phoenix, Tempe", "Phoenix, AZ", "Tucson, Arizona 30 mile radius",
  "na. residential", "Provided list: gyms, schools", "TX", "Not sure about Mesa, include Phoenix",
];
for (const v of ANSWERS) check(`an answer: ${JSON.stringify(v)}`, !isNonAnswer(v));
check("said keeps an answer, trimmed", said("  salons, gyms ") === "salons, gyms");
check("said turns a non-answer into an empty string", said("Already Provided") === "" && said(null) === "");

// ── The real prompts' examples ──────────────────────────────────────────────
console.log("the prompts' worked examples");
const source = readFileSync(new URL("./sync-client-targeting-from-sheet.mjs", import.meta.url), "utf8");
const promptText = (name) => {
  const start = source.indexOf(`const ${name} = \``);
  if (start < 0) return "";
  const from = start + `const ${name} = \``.length;
  return source.slice(from, source.indexOf("`;", from));
};
const EXCLUSION_PROMPT = promptText("CLIENT_EXCLUSION_PROMPT");
const TERMS = exampleItems(EXCLUSION_PROMPT, "such as:\n");
const PLACES = exampleItems(promptText("CLIENT_LOCATION_PROMPT"), "returns:\n");
check("the exclusion prompt's example holds its 22 terms", TERMS.size === 22, `got ${TERMS.size}: ${[...TERMS].join(", ")}`);
check("from salon to wholesale bakery", TERMS.has("salon") && TERMS.has("wholesale bakery") && TERMS.has("homeowners association"));

// The client term rule (migration 163): a term of WHOLE_WORD_MAX characters or fewer is a whole word, a longer one
// matches anywhere. The prompt says so, and its example is a list that works under it.
console.log("the exclusion prompt and the client term rule");
const rule10 = EXCLUSION_PROMPT.slice(EXCLUSION_PROMPT.indexOf("\n10. "), EXCLUSION_PROMPT.indexOf("\n11. "));
check(`rule 10 says how a list is matched: ${WHOLE_WORD_MAX} characters or fewer only as a whole word, plurals with s or es, a longer keyword anywhere`,
  rule10.includes(`a keyword of ${WHOLE_WORD_MAX} characters or fewer only matches a whole word (its plural with s or es too)`) &&
    rule10.includes("a longer keyword matches anywhere, even inside another word"), rule10.slice(0, 200));
check("... and asks for compound spellings, Google's category spellings, and no bare generic word",
  /also list its compound spellings as keywords of their own/.test(rule10) && /brewpub and gastropub for pubs/.test(rule10) && /nightclub for clubs/.test(rule10) &&
    /the spelling Google uses for the business category/.test(rule10) && /day care center, homeowners' association, steak house, night club/.test(rule10) &&
    /Never list a bare generic word, short or long \(barber, club, shop, store, home, house, park\)/.test(rule10));
check("the output rule is the last one, 11, and the sync's comment names it so",
  /\n11\. Return only one comma-separated list\./.test(EXCLUSION_PROMPT) && !/\n12\. /.test(EXCLUSION_PROMPT) && source.includes("// Their rule 11: one comma-separated list"));
const RULE_PAIRS = [["1", "2"], ["2", "3"], ["3", "4"], ["4", "5"], ["5", "6"], ["6", "7"], ["7", "8"], ["8", "9"], ["9", "10"], ["10", "11"]];
check("the rules run 1 to 11 in order, each once", RULE_PAIRS.every(([n, next]) => {
  const at = EXCLUSION_PROMPT.indexOf(`\n${n}. `);
  return at >= 0 && EXCLUSION_PROMPT.indexOf(`\n${n}. `, at + 1) < 0 && EXCLUSION_PROMPT.indexOf(`\n${next}. `) > at;
}));
const GENERIC = ["barber", "barbers", "club", "clubs", "shop", "shops", "store", "stores", "home", "homes", "house", "houses", "park", "parks"];
check("the worked example holds no bare generic word (no bare barber since 2026-12-17)", GENERIC.every((w) => !TERMS.has(w)), [...TERMS].filter((t) => GENERIC.includes(t)).join(", "));
check("... and both spellings where a compound or Google's spelling differs: barbershop and barber shop, bakeshop and bake shop, homeowners association and homeowners' association",
  ["barbershop", "barber shop", "bakeshop", "bake shop", "homeowners association", "homeowners' association"].every((t) => TERMS.has(t)));
// What the example's input asks for, and what the rule makes of its list (made-up business names): every compound or
// spaced spelling is caught by a term of its own, and none of what a bare generic word used to catch is.
const catches = (name) => [...TERMS].some((t) => clientTermTest(t)?.(name));
const MEANT = ["Joe's Barbershop", "Uptown Barber Shop", "Main Street Bakeshop", "Corner Bake Shop", "Lakeview Homeowners' Association",
  "Hair Salon", "Salons of Elm", "Nail Salon & Spa", "Residential Properties LLC", "Sweet Bakery", "Wholesale Bakery Supply"];
const NOT_MEANT = ["Barber College", "Barberton Dental", "Glen Oaks Country Club", "Auto Repair Shop", "Coffee House"];
check("under the rule the example's list catches every made-up business its input names", MEANT.every(catches), MEANT.filter((t) => !catches(t)).join(", "));
check("... and none a bare generic word would have caught (a barber school, a town, a country club, a repair shop)",
  NOT_MEANT.every((t) => !catches(t)), NOT_MEANT.filter(catches).join(", "));
const cleaningAt = source.indexOf("const CLEANING_INDUSTRY_EXCLUSIONS = [");
const CLEANING = [...source.slice(cleaningAt, source.indexOf("];", cleaningAt)).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
check(`every cleaning client's own-industry term has more than ${WHOLE_WORD_MAX} characters, so each matches anywhere ("cleaning" catches "Drycleaning"), as the sync's comment says`,
  cleaningAt >= 0 && CLEANING.length >= 20 && CLEANING.every((t) => [...t].length > WHOLE_WORD_MAX) && clientTermTest("cleaning")?.("Drycleaning Express") === true,
  CLEANING.filter((t) => [...t].length <= WHOLE_WORD_MAX).join(", "));
check("the location prompt's example holds its 16 towns, without the state label", PLACES.size === 16 && PLACES.has("andrews") && PLACES.has("wink") && !PLACES.has("texas: andrews"), `got ${PLACES.size}`);
check("the sync script reads the examples with the same markers", source.includes('exampleItems(CLIENT_EXCLUSION_PROMPT, "such as:\\n")') && source.includes('exampleItems(CLIENT_LOCATION_PROMPT, "returns:\\n")'));
check("a missing marker gives an empty set, not an error", exampleItems("no example here", "such as:\n").size === 0);

// ── Echoed examples ─────────────────────────────────────────────────────────
console.log("echoed examples");
const ALL_TERMS = [...TERMS];
check("the 22 terms for an unrelated answer are an echo", echoesExample(ALL_TERMS, TERMS, "restaurants, schools, government"));
check("the 22 terms for a non-answer that slipped through are an echo", echoesExample(ALL_TERMS, TERMS, "Already Provided"));
check("the 22 terms when the client only named residential are still an echo", echoesExample(ALL_TERMS, TERMS, "No residential"));
check("the 22 terms for the example's own input are a real answer", !echoesExample(ALL_TERMS, TERMS, "salons, residential, bakeries, hair salons, barbershops"));
check("the old example's 21 terms (bare barber, no bakeshop or homeowners' association) for an unrelated answer are an echo too",
  echoesExample([...ALL_TERMS.filter((t) => t !== "bakeshop" && t !== "homeowners' association"), "barber"], TERMS, "restaurants, schools, government"));
check(
  "a real salon answer that shares a few example words is not an echo",
  !echoesExample(["salon", "salons", "beauty salon", "hair salon", "nail salon", "spa", "day spa", "med spa"], TERMS, "salons, nail salons, spas")
);
check(
  "a real housing answer is not an echo",
  !echoesExample(["residential", "residential property", "apartment complex", "apartments", "condominium", "condo", "homeowners association", "hoa"], TERMS, "residential, apartments, condos, HOAs")
);
check("four example terms are never enough for an echo", !echoesExample(["salon", "bakery", "barbershop", "condominium", "gym"], TERMS, "gyms"));
check("terms outside the example never count", !echoesExample(["school", "church", "government", "university", "college", "hospital"], TERMS, "schools"));
check("upper case and spaces in a reply still match", echoesExample(ALL_TERMS.map((t) => ` ${t.toUpperCase()} `), TERMS, "restaurants"));

const ALL_TOWNS = [...PLACES];
check("the 16 towns for an Arizona answer are an echo", echoesExample(ALL_TOWNS, PLACES, "Phoenix, Tempe, Mesa and Scottsdale", { unlessText: ["texas", "tx"] }));
check("the 16 towns for a non-answer are an echo", echoesExample(ALL_TOWNS, PLACES, "N/A provided on the call", { unlessText: ["texas", "tx"] }));
check("the 16 towns for a client in Midland, Texas are a real answer", !echoesExample(ALL_TOWNS, PLACES, "Midland, Texas and Odessa, 45 miles", { unlessText: ["texas", "tx"] }));
check("a client that writes TX is never an echo", !echoesExample(ALL_TOWNS, PLACES, "Odessa TX", { unlessText: ["texas", "tx"] }));
check("tx inside another word does not count as Texas", echoesExample(ALL_TOWNS, PLACES, "Phoenix, textiles district", { unlessText: ["texas", "tx"] }));

// ── The exclusion keywords: cleaned, capped, never cut ─────────────────────
// Until 2026-12-17 the sync kept a reply's first 200 keywords and dropped the rest with a console warning, so the
// compound and Google spellings rule 10 asks for could push a whole excluded type the sheet named off the end.
console.log("the exclusion keywords: cleaned, capped, never cut");
const kws = (n) => Array.from({ length: n }, (_, i) => `xq kind ${String(i).padStart(3, "0")}`);
const tidy = cleanKeywords([" Brewpub ", "BREWPUB", "", "  ", null, "x".repeat(61), "x".repeat(60), "Gastropub"]);
check("cleanKeywords: trimmed, lower case, blanks and items over 60 characters dropped, once each, in the reply's order",
  JSON.stringify(tidy) === JSON.stringify(["brewpub", "x".repeat(60), "gastropub"]), JSON.stringify(tidy));
check("... never cut to a length: 250 keywords (over the old 200) come back whole, the last one too",
  cleanKeywords(kws(250)).length === 250 && cleanKeywords(kws(250)).at(-1) === "xq kind 249");
check("... and anything that is not a list gives none", cleanKeywords(undefined).length === 0 && cleanKeywords("a, b").length === 0);
check(`the cap is ${EXCLUDE_KEYWORDS_MAX}, above the old 200, and a reply is counted after its own duplicates`,
  EXCLUDE_KEYWORDS_MAX === 300 && cleanKeywords([...kws(EXCLUDE_KEYWORDS_MAX), ...kws(40)]).length === EXCLUDE_KEYWORDS_MAX);
check("the sync stores the cleaned reply, fails a reply over the cap instead of cutting it, and keeps no cut of its own",
  source.includes("const cleaned = cleanKeywords(keywords);") && source.includes("if (cleaned.length > EXCLUDE_KEYWORDS_MAX) {") &&
    source.includes("exclRes.out[c.tag] = cleaned;") && !/cleanList|\.slice\(0, max\)/.test(source));
check("... and a failed pass keeps a stored client's exclusions whole (exclude_terms too), with the reason on its line",
  source.includes("const exclFailed = Boolean(ex) && (bFail || cFail);") &&
    source.includes("const baseTerms = keepAllExcl ? (ex?.exclude_terms ?? []) : [...exclInd, ...exclKw];") && source.includes("exclusions kept as stored ("));

// ── The onboarding categories (migration 168) ──────────────────────────────
console.log("the onboarding categories: a reply's list");
const SAME = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Made-up lead_categories names, as the sync's catByLower maps them (lower case -> stored spelling).
const CAT = new Map(["TCTEST Zeta", "TCTEST alpha", "TCTEST Beta", "TCTEST Gamma", "TCTEST Delta"].map((n) => [n.toLowerCase(), n]));
const list = categoriesFromReply(
  { include: ["tctest zeta", "  TCTEST alpha ", "TCTEST Beta", "TCTEST Gamma", "TCTEST Nowhere", "tctest BETA", "TCTEST Delta"], exclude: ["tctest gamma", "TCTEST Elsewhere"] }, CAT);
check("include names in lead_categories' spelling (trimmed, case ignored), each once, unknown names dropped, a name on both sides left out, code-unit order (Zeta before alpha)",
  SAME(list, ["TCTEST Beta", "TCTEST Delta", "TCTEST Zeta", "TCTEST alpha"]), JSON.stringify(list));
check("... an empty include list is an empty list; a missing exclude list takes nothing out",
  SAME(categoriesFromReply({ include: [], exclude: ["TCTEST Beta"] }, CAT), []) && SAME(categoriesFromReply({ include: ["TCTEST Beta"] }, CAT), ["TCTEST Beta"]));
check("... items that are not names are dropped (null, a number, an object)",
  SAME(categoriesFromReply({ include: [null, 5, {}, "TCTEST Beta"], exclude: "TCTEST Beta" }, CAT), ["TCTEST Beta"]));
check("a reply that is not one (not an object, an array, no include list, include not a list) is null: a failed pass, never an empty list",
  [undefined, null, "TCTEST Beta", ["TCTEST Beta"], {}, { exclude: [] }, { include: "TCTEST Beta" }].every((r) => categoriesFromReply(r, CAT) === null));

check("the sync keeps every name a reply maps to (catByLower over every lead_categories name): the feed sends only the families marked at each read",
  source.includes("catByLower, at: catsAt, model: MODEL,") && !source.includes("familyByLower") && source.includes("SELECT name FROM lead_categories ORDER BY name"));
const revertSource = readFileSync(new URL("../src/app/api/clients/sync-rules/revert/route.ts", import.meta.url), "utf8");
check("the Sync-rules revert restores target_categories only while the column exists (a job snapshotted under 168 stays revertable after its back-out)",
  revertSource.includes("column_name = $1") && revertSource.includes("if (hasCategories && Object.hasOwn(row, CATEGORIES_FIELD)) {"));
check("the sync writes each client in the sheet's order, whichever path it takes (one pass over the clients), as a Sync-rules job does",
  source.includes("for (const c of clients) {\n        if (fullTags.has(c.tag)) await writeFull(c);\n        else if (ownTags.has(c.tag)) await writeOwn(c);"));

console.log("the onboarding categories: each client's plan");
const OK = { status: "ok", categories: ["TCTEST Beta"], text: "Gyms and pools", exclusion: "No bars", at: "2026-12-01T00:00:00.000Z", model: "gpt-6-luna" };
const plan = (stored, target, exclusion = "No bars", opts) => categoriesPlan(stored, { target, exclusion, locations: "Peoria" }, opts);
const PLANS = [
  ["nothing stored, a real target: parse", plan(null, "Gyms"), "parse", "not parsed yet"],
  ["pending (a pass failed before): parse again", plan({ ...OK, status: "pending", categories: [] }, "Gyms"), "parse", "the last pass failed"],
  ["no_answer, now a real target: parse", plan({ ...OK, status: "no_answer", categories: [], text: null }, "Gyms"), "parse", "a target answer now"],
  ["ok from this very text and exclusion: none", plan(OK, "Gyms and pools"), "none", "current"],
  ["... the cell trimmed as said() trims it: still none", plan(OK, "  Gyms and pools \n"), "none", "current"],
  ["ok from another target text: parse", plan(OK, "Gyms, pools and spas"), "parse", "the target answer changed"],
  ["ok from another exclusion text: parse (the reply's exclude side is taken out of the list)", plan(OK, "Gyms and pools", "No bars or clubs"), "parse", "the exclusion answer changed"],
  ["ok made with a non-answer exclusion, now another non-answer: none", plan({ ...OK, exclusion: "" }, "Gyms and pools", "N/A"), "none", "current"],
  ["a non-answer target, nothing stored: no_answer (no AI call)", plan(null, "N/A"), "no_answer", "no target answer"],
  ["... a blank one, pending stored: no_answer", plan({ ...OK, status: "pending" }, ""), "no_answer", "no target answer"],
  ["a non-answer target over an ok list: none, the list is kept (no answer, no change)", plan(OK, "Already Provided"), "none", "kept: no target answer in the sheet"],
  ["a non-answer target over no_answer: none", plan({ ...OK, status: "no_answer", categories: [], text: null }, "none"), "none", "no target answer"],
  ["--recompute-categories: a current list is parsed again", plan(OK, "Gyms and pools", "No bars", { recompute: true }), "parse", "recompute"],
  ["... but a non-answer target still keeps an ok list", plan(OK, "N/A", "No bars", { recompute: true }), "none", "kept: no target answer in the sheet"],
  ["a stored value that is not an object reads as nothing stored", plan("ok", "Gyms"), "parse", "not parsed yet"],
  ["... an array too, with a non-answer target: no_answer", plan(["TCTEST Beta"], "-"), "no_answer", "no target answer"],
];
for (const [name, got, want, why] of PLANS) check(`plan: ${name}`, got.do === want && got.why === why, JSON.stringify(got));

console.log("the onboarding categories: the value stored");
const AT = "2026-12-18T12:00:00.000Z";
const cell = { target: " Dental offices and gyms ", exclusion: "No bars", locations: "Peoria" };
const reply = { include: ["tctest zeta", "TCTEST Beta", "TCTEST Gamma"], exclude: ["TCTEST Gamma"] };
const v = (planned, args) => categoriesValue(planned, { cell, catByLower: CAT, at: AT, model: "gpt-6-luna", ...args });
check("parse with a reply: ok, the list, the target text it was made from (trimmed), the exclusion, when and the model",
  SAME(v("parse", { reply }), { status: "ok", categories: ["TCTEST Beta", "TCTEST Zeta"], text: "Dental offices and gyms", exclusion: "No bars", at: AT, model: "gpt-6-luna" }),
  JSON.stringify(v("parse", { reply })));
check("no_answer: an empty list, no text and no model (no AI call), the exclusion as said() gives it",
  SAME(v("no_answer", { cell: { ...cell, target: "N/A", exclusion: "n/a" } }), { status: "no_answer", categories: [], text: null, exclusion: "", at: AT, model: null }));
check("a failed pass (no reply) with nothing stored: pending, an empty list, the text it tried",
  SAME(v("parse", { reply: undefined, stored: null }), { status: "pending", categories: [], text: "Dental offices and gyms", exclusion: "No bars", at: AT, model: "gpt-6-luna" }));
check("... a reply that is not one counts as a failed pass", v("parse", { reply: "TCTEST Beta", stored: null })?.status === "pending");
check("... with an ok list or a pending value stored: nothing to write (the stored value stays, tried again next run)",
  v("parse", { reply: undefined, stored: OK }) === null && v("parse", { reply: { exclude: [] }, stored: { ...OK, status: "pending" } }) === null);
check("a plan of none writes nothing", v("none", { reply }) === null);
const shapes = [v("parse", { reply }), v("no_answer", {}), v("parse", { reply: undefined })];
check("every value has the shape migration 168's check takes: an object, status ok, no_answer or pending, a categories list",
  shapes.every((x) => x && typeof x === "object" && ["ok", "no_answer", "pending"].includes(x.status) && Array.isArray(x.categories)));

console.log("the onboarding categories: a target-only change");
const RAW = { target: "Gyms", exclusion: "No bars", locations: "Peoria" };
const cells = (over) => ({ ...RAW, ...over });
check("only the target moved: a target-only change (keys in any order)",
  targetOnlyChange(RAW, cells({ target: "Gyms and pools" })) && targetOnlyChange({ locations: "Peoria", target: "Gyms", exclusion: "No bars" }, cells({ target: "Pools" })));
check("... a non-answer target is one too (its categories are kept, sheet_raw moves on)", targetOnlyChange(RAW, cells({ target: "N/A" })));
check("nothing moved, or the exclusion or the places moved too: not one (the full path, as before)",
  !targetOnlyChange(RAW, cells({})) && !targetOnlyChange(RAW, cells({ target: "Pools", exclusion: "No clubs" })) &&
    !targetOnlyChange(RAW, cells({ target: "Pools", locations: "Decatur" })) && !targetOnlyChange(RAW, cells({ exclusion: "No clubs" })));
check('after "Follow the sheet again" (sheet_raw without locations) or with another key: not one, so the places are read again',
  !targetOnlyChange({ target: "Gyms", exclusion: "No bars" }, cells({ target: "Pools" })) && !targetOnlyChange({ ...RAW, notes: "x" }, cells({ target: "Pools" })));
check("no sheet_raw, or one that is not an object: not one", [null, undefined, "Gyms", [RAW]].every((raw) => !targetOnlyChange(raw, cells({ target: "Pools" }))));

console.log("the onboarding categories: the sync's statements");
// The categories' own statement: from the helper's first line to its end.
const writerAt = source.indexOf("const writeCategories = async (db, c) => {");
const writer = writerAt < 0 ? "" : source.slice(writerAt, source.indexOf("\n    };\n", writerAt));
check("the categories are written by a compare-and-set UPDATE of target_categories (and a target-only change's sheet_raw target) alone",
  /UPDATE client_targeting SET \$\{sets\.join\(", "\)\} WHERE client_tag = \$1 AND target_categories IS NOT DISTINCT FROM \$2::jsonb/.test(writer) &&
    writer.includes("target_categories = $${params.length}::jsonb") && writer.includes("jsonb_set(sheet_raw, '{target}', to_jsonb($${params.length}::text))"),
  writer.slice(0, 300));
check("... it never names updated_at, sheet_synced_at, source, places, the terms or the include lists, and never inserts",
  writer.length > 0 && !/updated_at|sheet_synced_at|\bsource\b|countries|include_|exclude_|INSERT/i.test(writer));
const upsertAt = source.indexOf("`INSERT INTO client_targeting (");
const upsert = upsertAt < 0 ? "" : source.slice(upsertAt, source.indexOf("RETURNING", upsertAt));
check("the row's write still sets the include lists empty and never names target_categories (its own statement does)",
  upsert.includes("include_terms = '{}'") && upsert.includes("include_industries = $4::text[]") && upsert.includes("include_keywords = $5::text[]") &&
    source.includes("[c.tag, countries, JSON.stringify(locs), [], [], exclInd, exclKw,") && !upsert.includes("target_categories"));
check("the target cell is judged by categoriesPlan alone (scripts/lib/target-categories.mjs): the sync checks no isNonAnswer(c.target)",
  !/isNonAnswer\(c\.target\)/.test(source) && source.includes("categoriesPlan(storedCats(c.tag), c, { recompute: recomputeCategories })"));
check("before 168 (no target_categories column) the sync reads none and writes none, and says so once",
  source.includes("to_jsonb(t) -> 'target_categories' AS target_categories") && source.includes("column_name = 'target_categories'") &&
    source.includes('console.log("categories: migration 168 not applied'));

// ── An excluded borough (migration 169) ─────────────────────────────────────
console.log("an excluded borough: the sync warns, a person adds the exclusion");
check("exclusion wording next to New York City or a borough is found, lower case, spaces single, once each, from either cell",
  JSON.stringify(partExclusionWords("All of NYC except Staten Island", "No restaurants, no   Bronx")) === JSON.stringify(["except staten island", "no bronx"]) &&
    JSON.stringify(partExclusionWords("Manhattan and Brooklyn, but not the Bronx")) === JSON.stringify(["but not the bronx"]) &&
    JSON.stringify(partExclusionWords("New York City excluding Queens", "Queens (excluded); Staten Island - not included")) ===
      JSON.stringify(["excluding queens", "queens (excluded)", "staten island - not included"]) &&
    JSON.stringify(partExclusionWords("Every borough other than Manhattan")) === JSON.stringify(["other than manhattan"]));
check("no warning for a place list of the boroughs, other exclusions, bare New York, other places or a blank cell",
  [
    "new york: bronx, brooklyn, manhattan, new york, queens", "No restaurants, no bars", "Not New York state", "Boston metro excluding Cambridge",
    "Long Island and Westchester, no Long Island City", "Queensbury, NY", "", null, undefined,
  ].every((t) => partExclusionWords(t).length === 0));
check("the sync puts the warning on the client's line and on the dry run's listing, never writing an exclusion",
  source.includes("partExclusionWords(c.locations, c.exclusion)") && (source.match(/\$\{boroughCheck\(c\)\}/g) ?? []).length === 2 &&
    !/exclude_locations\s*=/.test(source.slice(source.indexOf("const boroughCheck"), source.indexOf("const boroughCheck") + 900)));

// ── The sync script keeps the test guard's rule ────────────────────────────
console.log("guards");
check(
  "the sync script still never names AI Ark's cleaning lists (scripts/test-aiark.mjs guard)",
  !/cleaning-filters|CLEANING_(TITLES|EXCLUDE|DEFAULTS|EMPLOYEE)/.test(source)
);
check("non-answers are checked before every AI pass", (source.match(/!isNonAnswer\(c\.(locations|exclusion)\)/g) ?? []).length === 3);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
