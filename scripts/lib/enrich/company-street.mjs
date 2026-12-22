// C6's street rule (option B, the owner's decision of 2026-12-18) with the
// website refinement (the owner's decision of 2026-12-18/19: "same name +
// town + website = one company, whatever the street"): inside a client's
// Companies table, rows at two or more different streets are different
// companies unless rows at those streets share a website of their own. This
// module is pure: the street key, the website, the record keys, the claim's
// decision for one base, the look at a base after a claim, the sweep's look,
// and the backfill's plan and its self-check. Only company-records.mjs (the
// live claim), duplicate-backfill.mjs (the backfill) and the tests import it.
// C7 (search-ledger.mjs, ledger-seed.mjs, src/lib/enrich/search-ledger.ts) and
// the key modules (company-key.mjs, company-key-lists.mjs) never do:
// companyKeyOf is unchanged, so the seeded C7 records keep their keys.
//
// The rule, one client at a time. A row's base K is its companyKeyOf key
// (n1|name|ST|city, or s1|site|ST|city) when it is not split.
//   - A street is live when a row of K at that street passes the client's
//     rules. A row parked in error counts while it holds, or is marked under,
//     its street's record.
//   - A row's website is its input domain cleaned as companyKeyOf cleans a
//     site (siteKeyOf), "" when it has none or the site is shared (a social,
//     directory, builder or link page, a free-mail or excluded domain, a
//     domain more than 3 names use). Two live streets are one company when a
//     passing row at one and a passing row at the other have the same
//     website; a company is a connected component of the live streets under
//     that relation, every row of K at its streets in it, passing or not. An
//     s1 base (keyed by the site) is never split: every row has the key's site.
//   - A row with no street belongs to K's only company. With none, or two or
//     more, the rows of K with no street are one company of their own ("the
//     company with no street"), worked only when one of them passes.
//   - A row that fails at a street that is not live is free: never marked,
//     never paid for.
// Split rows (K|r<id>), rows with no key and rows with no city or state (rule
// 4, ns1) are as before (company-records.mjs).
//
// Record keys, in enrich_company_records and enrich_company_duplicates (no
// migration): K|a<street key> is one street's record; a company holds the
// records of all its streets, on its own row. K alone is the company with no
// street; while K has exactly one company, K is instead held by that
// company's own row too, as its alias. A street row is marked under its own
// street's record, a row with no street under K. "a" sorts before "r" in
// COLLATE "C", so [K|a, K|b) holds exactly a base's street records and never
// a split key. Every mark sits under the record of its row's own street, so
// whether a street is live, and its websites, can be read from the records,
// their holders and the marks, with no guessing about other rows. The
// decision keeps three invariants the read needs: I1, a street row that holds
// a street record holds its own street's (a row with no street holds street
// records only with K); I2, a mark under a street's key is a row at that
// street (or a rule-4 row, which the read leaves out); I3, every passing row
// the system knows by its last claim can be seen by the read, through a
// record or a mark under its own street's key (one under a key whose record
// was given up included), unless it is parked in error.
//
// The street key (streetKey): the row's chosen office's street (office.street),
// folded so that "482 South Maple Street, Suite 310" is "482 S Maple St Ste 310":
// units, PO boxes, building names and floors go; numbers, directions, ordinals
// and street types are written one way; digit runs keep a "-" between them,
// so "2222 Fifth Ave" (2222-5thave) is never "222 25th Ave" (222-25thave).
// "" means no street: every Clay row, a place with only "City, ST", a PO box,
// a unit alone, a placeholder ("N/A", "Unknown", "Unnamed Road").
//
// decideBase is the claim's decision table, from what the claim reads under
// the base's lock; baseCheck is the look at the base after the claim's writes
// (in the same transaction, at every holder of a record of the base);
// sweepBase is the sweep's look at every holder; planBase is the backfill's
// plan for one base, and checkPlan its self-check (the plan must be a fixed
// point of decideBase). They were checked against a model of random
// interleaved passes (plans/c6-street-model; scripts/test-company-records.mjs
// ports it): no row of a company pays while another row holds its record,
// every base settles into the rule after the queue and the sweep, and a mark
// always names the holder of its record; with office steps failing (a holder
// parked with its office cell not done), with rule-4 rows marked under the
// base's records, with input websites changing and websites becoming shared.

import { capKeyPart, KEY_PART_MAX, parseCompanyKey, siteProblem } from "./company-key.mjs";
import { bareDomain } from "./domain.mjs";

// ── The street key ──────────────────────────────────────────────────────────

/** The most characters a street key keeps; longer, it is cut and a hash of it ends it (company-key.mjs's cut). */
export const STREET_KEY_MAX = 120;

/** Words of a unit (a suite, an apartment, a room, a floor, a box): never the street. */
const UNITS = new Set(["#", "ste", "suite", "unit", "apt", "apartment", "rm", "room", "bldg", "bldng", "building", "dept", "trlr", "spc", "pmb", "flr", "floor"]);
/** Long forms of units that streets are named with too ("Space Harbor Blvd", "Parking Lot Rd"): a unit only before a unit's id. */
const UNITS_BEFORE_ID = new Set(["space", "trailer", "department", "lot"]);
/** A unit glued to its number ("ste220", "unit5b"). */
const GLUED_UNIT = /^(ste|suite|unit|apt|rm|room|bldg|flr|floor|spc|pmb|dept)\d+[a-z]?$/;
/** "3rd floor", "2nd fl": a floor cuts the street there. A bare "fl" is a floor only after a street type ("Elm St Fl 2"), never right after the number (Florida's "FL-528"). */
const FLOOR_WORDS = new Set(["floor", "flr", "fl"]);
/** Words of a street's type as written (before the folds): after one, "fl" and a number is a floor. */
const STREET_TYPES = new Set(["st", "street", "str", "ave", "avenue", "av", "avn", "rd", "road", "blvd", "boulevard", "boul", "dr", "drive", "drv", "ln",
  "lane", "ct", "court", "pl", "place", "pkwy", "parkway", "pky", "hwy", "highway", "hiway", "trl", "trail", "cir", "circle", "ter", "terrace", "sq",
  "square", "plz", "plaza", "ctr", "center", "centre", "expy", "expressway", "fwy", "freeway", "tpke", "turnpike", "rte", "route", "rt", "xing",
  "crossing", "way", "wy", "aly", "alley", "loop", "pike", "row", "run", "path", "walk", "pt", "point", "sta", "station", "jct", "junction", "hts", "heights"]);
/** Words that name a numbered road with no name of its own ("County Road #12", "Highway #7"): a "#" after them is the road's number. */
const ROAD_WORDS = new Set(["county", "co", "state", "us", "u", "s", "united", "states", "highway", "hwy", "hiway", "road", "rd", "route", "rte", "rt", "cr",
  "sr", "fm", "rr", "rural", "township", "twp", "interstate", "i"]);
/** "U.S." and "United States" read "us" before these (as written) or a number. */
const US_ROAD = new Set(["hwy", "highway", "hiway", "rte", "route", "rt"]);
/** What a source writes for no street ("N/A", "Unknown", Google's "Unnamed Road"), as a part's words joined. */
const NO_STREET = new Set(["na", "none", "null", "nil", "undefined", "unknown", "tbd", "tba", "notavailable", "notprovided", "noaddress",
  "addressnotavailable", "unnamedroad", "unnamedrd", "generaldelivery"]);
// Maps, not plain objects: a word like "constructor" must never be read off Object's prototype.
const DIRECTIONS = new Map([["north", "n"], ["south", "s"], ["east", "e"], ["west", "w"], ["northeast", "ne"], ["northwest", "nw"], ["southeast", "se"], ["southwest", "sw"]]);
const DIRECTION_CODES = new Set(DIRECTIONS.values());
const SUFFIXES = new Map([
  ["street", "st"], ["str", "st"], ["avenue", "ave"], ["av", "ave"], ["avn", "ave"], ["road", "rd"], ["boulevard", "blvd"], ["boul", "blvd"],
  ["drive", "dr"], ["drv", "dr"], ["lane", "ln"], ["court", "ct"], ["place", "pl"], ["parkway", "pkwy"], ["pky", "pkwy"], ["highway", "hwy"],
  ["hiway", "hwy"], ["trail", "trl"], ["circle", "cir"], ["terrace", "ter"], ["square", "sq"], ["plaza", "plz"], ["center", "ctr"],
  ["centre", "ctr"], ["expressway", "expy"], ["freeway", "fwy"], ["turnpike", "tpke"], ["route", "rte"], ["rt", "rte"], ["crossing", "xing"],
  ["point", "pt"], ["wy", "way"], ["mount", "mt"], ["mountain", "mtn"], ["fort", "ft"], ["saint", "st"], ["sainte", "st"], ["heights", "hts"],
  ["junction", "jct"], ["alley", "aly"], ["station", "sta"], ["interstate", "i"],
]);
const ORDINAL_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth",
  "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth"];
const ordinalEnd = (/** @type {number} */ n) => (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th");
/** "first" to "twentieth" as 1st to 20th. */
const ORDINALS = new Map(ORDINAL_WORDS.map((w, i) => [w, `${i + 1}${ordinalEnd(i + 1)}`]));
/** A first word "one" to "ten" as its digits ("One Harbor Plaza" = "1 Harbor Plz"). */
const NUMBER_WORDS = new Map([["one", "1"], ["two", "2"], ["three", "3"], ["four", "4"], ["five", "5"], ["six", "6"], ["seven", "7"], ["eight", "8"],
  ["nine", "9"], ["ten", "10"]]);

const isUnit = (/** @type {string} */ t) => UNITS.has(t) || GLUED_UNIT.test(t);
const isOrdinal = (/** @type {string} */ t) => /^\d+(st|nd|rd|th)$/.test(t) || ORDINALS.has(t);
const hasLetter = (/** @type {string} */ t) => /\p{L}/u.test(t);
const startsWithDigit = (/** @type {string | undefined} */ t) => t !== undefined && /^\d/.test(t);
/** A unit's id after its word: a number, one letter, a letter or two before a number ("4", "b", "b200"), or "#". */
const isUnitId = (/** @type {string | undefined} */ t) => t !== undefined && (/^\d/.test(t) || /^\p{L}$/u.test(t) || /^\p{L}{1,2}\d/u.test(t) || t === "#");
/** Word i of a part is a unit: a unit's word, a glued unit, or a long form before a unit's id. */
const unitAt = (/** @type {string[]} */ t, /** @type {number} */ i) => isUnit(t[i]) || (UNITS_BEFORE_ID.has(t[i]) && isUnitId(t[i + 1]));
/** A part that is a PO box (or drawer): "po box ...", "box 12", "drawer 9". */
const isBox = (/** @type {string[]} */ t) => (t[0] === "po" && t[1] === "box") || ((t[0] === "box" || t[0] === "drawer") && startsWithDigit(t[1])) || /^box\d/.test(t[0]);
/** The "#" at word i of a part is a road's number sign: every word before it (after a house number) names a numbered road. */
const roadNumberAt = (/** @type {string[]} */ t, /** @type {number} */ i) => {
  const before = startsWithDigit(t[0]) ? t.slice(1, i) : t.slice(0, i);
  return before.length > 0 && before.every((w) => ROAD_WORDS.has(w));
};
/** A part's words: "#" is a word of its own; any other run of characters that are not letters or digits separates words. */
const wordsOf = (/** @type {string} */ part) => part.replace(/#/g, " # ").split(/[^\p{L}\p{N}#]+/u).filter(Boolean);

/**
 * A street's key: letters and digits only (a "-" between two digit runs; a
 * "~" and a hash when cut), "" for no street. state: the row's own state code,
 * so that "FL-528" on a Florida row reads as "State Road 528" (a direction
 * code, like Nebraska's "NE", is never read so).
 *
 *   1. null or blank: "". Otherwise NFKD, accents (marks) dropped, lower case, trimmed.
 *   2. "p.o. box", "p o box", "pobox", "po drawer", "post office box" and "pob" before a number read "po box", a number
 *      glued to them parted ("PO Box123").
 *   3. Parts at ",", ";" and line breaks; words as wordsOf splits them. A part that says there is no street ("N/A",
 *      "None", "Unknown", "Not available", "TBD", "Unnamed Road", ...) goes; a part of numbers alone joins the part
 *      after it when that one starts with a letter ("100, Main St" is "100 Main St").
 *   4. A PO box part goes ("po box ...", "box 12", "drawer 9"). "Ste" between the house number and a name is Sainte
 *      ("100 Ste. Rosalie Ave"), read "st". A unit at the start of a part goes with the word after it (a glued unit
 *      alone), again while there is one; later in a part, a unit, an ordinal before floor/flr/fl, "po box", or "fl"
 *      and a number after a street type ("Elm St Fl 2"), cuts the part. space, trailer, department and lot are units
 *      only before a unit's id ("Lot 4"; never "Parking Lot Rd"). A "#" after words that name a numbered road and
 *      nothing else ("County Road #12", "Highway #7") is dropped and the number kept.
 *   5. The street is the first part starting with a number that has a word with a letter after it; else the first
 *      part with a letter; else there is none.
 *   6. "U.S." (u s) and "United States" before a highway or route word or a number read "us"; a first word one to ten
 *      is its digits; directions, ordinals and street types are written one way; then "us hwy"/"us rte" read "us",
 *      "state rd"/"state rte"/"state hwy" "sr", "county rd"/"county rte"/"co rd"/"co rte" "cr", and the row's own state
 *      code (not first) before a number, or before "rte"/"hwy" and a number, "sr".
 *   7. The words joined, with "-" between two digit runs; cut to STREET_KEY_MAX.
 *
 * @param {unknown} street  the office's street (office.office.street)
 * @param {{ state?: unknown }} [opts]
 * @returns {string}
 */
export function streetKey(street, { state = null } = {}) {
  let key = "";
  for (const x of streetWords(street, { state })) key += key && /\d$/.test(key) && /^\d/.test(x) ? `-${x}` : x;
  return capKeyPart(key, STREET_KEY_MAX);
}

/**
 * A street's words as streetKey folds them (its steps 1 to 6), before they are joined: [] for no street. streetKey
 * joins them; streetCompare (the Facebook steps, C8) reads the house number and the street's name from them.
 *
 * @param {unknown} street
 * @param {{ state?: unknown }} [opts]
 * @returns {string[]}
 */
export function streetWords(street, { state = null } = {}) {
  let s = (street == null ? "" : String(street)).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
  if (!s) return [];
  s = s.replace(/\bp\s*\.?\s*o\s*\.?\s*(?:box|drawer)(?=\d|\b)/g, "po box ").replace(/\bpost office box\b/g, "po box ").replace(/\bpob(?=\s*\d)/g, "po box ");
  const own = String(state ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const raws = s.split(/[,;\r\n]+/).map(wordsOf).filter((t) => t.length > 0 && !NO_STREET.has(t.join("")));
  /** @type {string[][]} */
  const parts = [];
  for (let j = 0; j < raws.length; j++) {
    let t = raws[j];
    if (j + 1 < raws.length && t.every(startsWithDigit) && /^\p{L}/u.test(raws[j + 1][0])) t = [...t, ...raws[++j]];
    if (isBox(t)) continue;
    if (t[1] === "ste" && startsWithDigit(t[0]) && t[2] !== undefined && /^\p{L}{2,}$/u.test(t[2]) && !unitAt(t, 2)) t = [t[0], "st", ...t.slice(2)];
    while (t.length && unitAt(t, 0)) t = t.slice(UNITS.has(t[0]) || UNITS_BEFORE_ID.has(t[0]) ? 2 : 1);
    /** @type {string[]} */
    const kept = [];
    for (let i = 0; i < t.length; i++) {
      const w = t[i];
      if (w === "#" && startsWithDigit(t[i + 1]) && roadNumberAt(t, i)) continue;
      if (unitAt(t, i) || (isOrdinal(w) && FLOOR_WORDS.has(t[i + 1])) || (w === "po" && t[i + 1] === "box") ||
        (w === "fl" && startsWithDigit(t[i + 1]) && t.slice(0, i).some((x) => STREET_TYPES.has(x)))) break;
      kept.push(w);
    }
    if (kept.length) parts.push(kept);
  }
  const line = parts.find((t) => /^\d/.test(t[0]) && t.slice(1).some(hasLetter)) ?? parts.find((t) => t.some(hasLetter));
  if (!line) return [];
  /** @type {string[]} */
  const words = [];
  for (let i = 0; i < line.length; i++) {
    const z = line[i + 2];
    if (((line[i] === "u" && line[i + 1] === "s") || (line[i] === "united" && line[i + 1] === "states")) && (US_ROAD.has(z) || startsWithDigit(z))) {
      words.push("us");
      i++;
    } else {
      words.push(line[i]);
    }
  }
  const folded = words
    .map((x, i) => (i === 0 ? NUMBER_WORDS.get(x) ?? x : x))
    .map((x) => DIRECTIONS.get(x) ?? ORDINALS.get(x) ?? SUFFIXES.get(x) ?? x);
  /** The row's own state code at word i, read as a state road ("FL-528", "PA Route 611"): never first, never a direction code. */
  const ownRoad = (/** @type {number} */ i) => own !== "" && folded[i] === own && !DIRECTION_CODES.has(own) && i > 0;
  const digits = (/** @type {string | undefined} */ x) => x !== undefined && /^\d+$/.test(x);
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < folded.length; i++) {
    const x = folded[i];
    const y = folded[i + 1];
    if (x === "us" && (y === "hwy" || y === "rte")) {
      out.push("us");
      i++;
    } else if (x === "state" && (y === "rd" || y === "rte" || y === "hwy")) {
      out.push("sr");
      i++;
    } else if ((x === "county" || x === "co") && (y === "rd" || y === "rte")) {
      out.push("cr");
      i++;
    } else if (ownRoad(i) && (y === "rte" || y === "hwy") && digits(folded[i + 2])) {
      out.push("sr");
      i++;
    } else if (ownRoad(i) && digits(y)) {
      out.push("sr");
    } else {
      out.push(x);
    }
  }
  return out;
}

/** The street types as streetWords writes them ("street" is "st", "avenue" "ave"): never a word of a street's name. */
const TYPE_WORDS = new Set([...STREET_TYPES].map((w) => SUFFIXES.get(w) ?? w));

/**
 * The house number and the street of an address (a street, or a whole address with its city, state and ZIP): the
 * words streetWords reads, when they start with a house number. The street ends with its type (the run of type words
 * after a word of its name, "Zqxfb Center Dr"), and a direction right after it ("Qwert Line Rd W"); the words after
 * that (a town, a state, a ZIP, a unit's letter) are not the street's. A type word before any word of the name is a
 * word of the name ("Center St", "Plaza Dr"). The name leaves out directions and types and reads "43rd" as "43"; the
 * directions are kept apart ("N Main St" is not "S Main St"). With no type word (typed false), every word after the
 * number is the name's but its directions, less a lone letter at its end (a unit's: "4500 Qwert B"); the name may then
 * run on into the town ("120 Zqxfb Springfield IL"). Null with no house number or no name.
 *
 * @param {unknown} address
 * @returns {{ number: number, name: string[], dirs: string[], typed: boolean } | null}
 */
export function streetParts(address) {
  const w = streetWords(address);
  const first = /^(\d+)[a-z]?$/.exec(w[0] ?? "");
  if (!first) return null;
  const rest = w.slice(1).map((x) => x.replace(/^(\d+)(?:st|nd|rd|th)$/, "$1"));
  /** @type {string[]} */
  const name = [];
  const dirs = new Set();
  let typed = false;
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i];
    if (DIRECTION_CODES.has(x)) {
      dirs.add(x);
      continue;
    }
    if (TYPE_WORDS.has(x) && name.length > 0) {
      let j = i;
      while (j + 1 < rest.length && TYPE_WORDS.has(rest[j + 1])) j++;
      if (j + 1 < rest.length && DIRECTION_CODES.has(rest[j + 1])) dirs.add(rest[j + 1]);
      typed = true;
      break;
    }
    name.push(x);
  }
  if (!typed) while (name.length > 1 && /^\p{L}$/u.test(/** @type {string} */ (name.at(-1)))) name.pop();
  return name.length ? { number: Number(first[1]), name, dirs: [...dirs], typed } : null;
}

/** A street's direction as written ("N", "north", "NW"). */
const isDirection = (/** @type {string | undefined} */ x) => x !== undefined && (DIRECTIONS.has(x) || DIRECTION_CODES.has(x));

/**
 * The words of one part of an address (cut at commas) that come after its street, as written: for a part that starts
 * with a house number and ends its street with a type, the words after the type (a run of type words, "Plaza Dr"),
 * a direction right after it ("Main St W") and the units and floors after that ("Ste 4", "# 4", "3rd Floor", "Fl 2"),
 * as streetParts ends a street: "150 Main St Peoria IL 61602" gives ["Peoria", "IL", "61602"]; "150 Main St Ste 4"
 * gives []. None when the part has no house number, when a unit comes before any type, or when the street has no type
 * word: such a name may run on into its town ("120 Zqxfb Springfield IL"), and no one can tell where. The Facebook
 * check reads a town in them (C8, facebook.mjs townsIn: the C8 fix's re-review, F1).
 *
 * @param {unknown} part
 * @returns {string[]}
 */
export function streetTail(part) {
  const words = String(part ?? "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/#/g, " # ").split(/[^\p{L}\p{N}#]+/u).filter(Boolean);
  if (!/^\d/.test(words[0] ?? "")) return [];
  const low = words.map((w) => w.toLowerCase());
  let named = false;
  for (let i = 1; i < low.length; i++) {
    if (isDirection(low[i])) continue;
    if (STREET_TYPES.has(low[i]) && named) {
      let j = i;
      while (j + 1 < low.length && STREET_TYPES.has(low[j + 1])) j++;
      if (isDirection(low[j + 1])) j++;
      const floorAt = (/** @type {number} */ k) => (isOrdinal(low[k]) && FLOOR_WORDS.has(low[k + 1])) || (low[k] === "fl" && startsWithDigit(low[k + 1]));
      let k = j + 1;
      while (k < low.length && (unitAt(low, k) || floorAt(k))) k += floorAt(k) || UNITS.has(low[k]) || UNITS_BEFORE_ID.has(low[k]) ? 2 : 1;
      return words.slice(k);
    }
    if (unitAt(low, i)) return [];
    named = true;
  }
  return [];
}

/**
 * Two addresses' streets compared (the Facebook steps, C8: a page's address against the row's office street, a
 * holder's address against it): "same" (the same house number and the same street), "near" (that street, house
 * numbers less than 100 apart: one block), "conflict" (both have a street, neither of those), or null (either has
 * none: no house number, or no name). The same street: the same name (a name with no type may run on into its town,
 * so the other's name need only start it), and no two directions that differ ("100 N Main St" is not "100 S Main
 * St"; a direction one of them leaves out is no difference). The type is not compared: one road is written "St" in
 * one source and "Rd" in another, and what it alone would decide is left to the steps that read the name and the town
 * (the C8 fix's review, M4). Neither is the town: the caller reads it (a block away in another town is another place).
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {"same" | "near" | "conflict" | null}
 */
export function streetCompare(a, b) {
  const x = streetParts(a);
  const y = streetParts(b);
  if (!x || !y) return null;
  const starts = (/** @type {string[]} */ p, /** @type {string[]} */ q) => p.length <= q.length && p.every((t, i) => q[i] === t);
  const sameName =
    x.typed && y.typed
      ? x.name.length === y.name.length && starts(x.name, y.name)
      : x.typed
        ? starts(x.name, y.name)
        : y.typed
          ? starts(y.name, x.name)
          : starts(x.name, y.name) || starts(y.name, x.name);
  const dirsDiffer = x.dirs.length > 0 && y.dirs.length > 0 && !x.dirs.some((d) => y.dirs.includes(d));
  if (!sameName || dirsDiffer) return "conflict";
  if (x.number === y.number) return "same";
  return Math.abs(x.number - y.number) < 100 ? "near" : "conflict";
}

// ── Record keys ─────────────────────────────────────────────────────────────

/**
 * The record a row of base K counts under: K|a<street key> for a row at a
 * street, K for a row with no street.
 *
 * @param {string} base  the base K (an unsplit n1 or s1 key)
 * @param {string} st  the row's street key ("" for none)
 */
export function homeKeyOf(base, st) {
  return st ? `${base}|a${st}` : base;
}

/**
 * A row's record key from its company key (companyKeyOf): an unsplit n1 or s1
 * key with a street gives K|a<street key>; anything else (no street, a split
 * key, an ns1 key) is the company key itself. Null for no key.
 *
 * @param {{ key: string, rule: string, split?: boolean } | null | undefined} companyKey
 * @param {string} st  the row's street key ("" for none)
 * @returns {string | null}
 */
export function recordKeyOf(companyKey, st) {
  if (!companyKey) return null;
  return (companyKey.rule === "n1" || companyKey.rule === "s1") && !companyKey.split && st ? `${companyKey.key}|a${st}` : companyKey.key;
}

/**
 * A record key's parts: a street record (n1 or s1 base, then "a" and a street
 * key) gives parseCompanyKey's parts of its base, the base and the street;
 * any other key gives parseCompanyKey's parts with street null. Null for what
 * is not a key: a street on an ns1 or split key, "|a" with nothing after it.
 *
 * @param {unknown} key
 * @returns {(NonNullable<ReturnType<typeof parseCompanyKey>> & { street: string | null }) | null}
 */
export function parseRecordKey(key) {
  if (typeof key !== "string" || !key) return null;
  const parts = key.split("|");
  if ((parts[0] === "n1" || parts[0] === "s1") && parts.length === 5 && parts[4].startsWith("a")) {
    const street = parts[4].slice(1);
    const base = parts.slice(0, 4).join("|");
    const p = street ? parseCompanyKey(base) : null;
    return p && !p.splitRow ? { ...p, base, street } : null;
  }
  const p = parseCompanyKey(key);
  return p ? { ...p, street: null } : null;
}

/**
 * The range of a base's street records in enrich_company_records' primary key
 * (key COLLATE "C"): from <= key < to. No split key ("<base>|r...") and no
 * other base ("<base>field|...") falls in it.
 *
 * @param {string} base
 */
export function baseRange(base) {
  return { from: `${base}|a`, to: `${base}|b` };
}

// ── The website ─────────────────────────────────────────────────────────────

/**
 * A row's website as the street rule reads it: its input domain (the domain cell, written once when the row is
 * inserted; never C#24's later website, never enrich_companies.domain or .website), cleaned exactly as companyKeyOf
 * cleans a site (bareDomain, cut to KEY_PART_MAX.site), or "" when it has none or the site is not the business's own
 * (siteProblem: a directory, social, review or booking page, a website builder, a link page, an IP address, a free-mail
 * or fit-exclusion domain, a domain more than 3 names use, or the lists not loaded: then no website joins anything). So
 * the site that makes a key is the site that joins streets, and every row of an s1 base has its key's site. A subdomain
 * is a site of its own, as for keys.
 *
 * @param {unknown} domain  the row's input domain cell
 * @param {import("./company-key.mjs").KeyLists | null} [lists]  keyLists' lists
 * @returns {string}
 */
export function siteKeyOf(domain, lists = null) {
  return siteProblem(domain, lists) === null ? capKeyPart(/** @type {string} */ (bareDomain(domain)), KEY_PART_MAX.site) : "";
}

// ── The decision for one base ───────────────────────────────────────────────

/** The most combinations of unknown holders' streets one decision tries (the model never needed more than 4); more is unsure. */
export const HYP_CAP = 64;

/**
 * One record of the base, as the claim reads it under the base's lock (BASES_READ_SQL in company-records.mjs; baseSnapshot
 * turns its rows into these):
 *   key            K, or K|a<street key>
 *   holder         the holding row's id (text)
 *   passes         the record's passes (a record that fails is a takeover reason, as today's claim reads it)
 *   holderGone     the holding row is deleted
 *   holderStatus   its run_status (null when gone)
 *   holderRunning  its run_status is 'running' (read from holderStatus when left out)
 *   holderSt       its office cell's street key when that cell is done, else null
 *   holderSite     its website (siteKeyOf of its input domain cell; "" for none)
 * @typedef {{ key: string, holder: string, passes: boolean, holderGone: boolean, holderStatus: string | null,
 *             holderRunning?: boolean, holderSt: string | null, holderSite?: string }} BaseRecord
 *
 * The passing marks of the base's own rows under its street keys ([K|a, K|b): BASES_MARKS_SQL in company-records.mjs), a
 * record under the key or not, grouped by key, website (siteKeyOf of the marked row's input domain) and whether the
 * row is parked in error (run_status 'error'), with up to two of the group's row ids (two are enough to tell whether a
 * row other than any one row is in it). Never a rule-4 row's mark (a row with no city or state is no row of the base:
 * BASE_ROW_MARK).
 * @typedef {{ key: string, site: string, parked: boolean, rows: string[] }} BaseMark
 * @typedef {{ base: string, records: BaseRecord[], marks?: BaseMark[] }} BaseSnapshot
 *
 * A write, applied in order under the base's lock; one that touches no row means the base changed (read again):
 *   claim, add    INSERT ... ON CONFLICT DO NOTHING RETURNING 1, for the deciding row (claim) or another row (add)
 *   cas           UPDATE ... SET row_id = to, passes = true, claimed_at = now() WHERE key AND row_id = from RETURNING 1
 *   drop          DELETE ... WHERE key AND row_id = holder
 *   markEarlier   MARK_EARLIER: `row` marked under `key` with holder_row_id `holder` and `passes` (when its row exists);
 *                 under a key whose record is gone too (a row whose own street's record was dropped: it stays visible
 *                 at its street, with its website, until it claims again)
 * @typedef {{ op: "claim" | "add", key: string, holder: string } | { op: "cas", key: string, from: string, to: string }
 *   | { op: "drop", key: string, holder: string } | { op: "markEarlier", row: string, key: string, holder: string, passes: boolean }} Write
 *
 * The decision. how:
 *   own        first (a new record), held (kept), took_over (records taken from a deleted or errored holder, or one
 *              whose record fails), took_from_wrong (from a holder that is not of this company: at another company's
 *              street, or a row with no street holding a street record or K while the base has two or more companies)
 *   duplicate  same (of the record's holder), adopted (this street's record added for K's holder, a row with no street),
 *              adopted_by_company (added for the company's own row, at another street joined by a website), joined (K
 *              added for the one company's own row), yielded (this row handed its records to K's holder, a row with no
 *              street), yielded_to_company (to the company's own row at another street), handed (a failed holder's
 *              record handed to the company's own row), merged (records of two own rows of one company gathered on one,
 *              or K moved to the one company's own row), unsure (a holder's street can't be read and the decision
 *              hangs on it; the row keeps its own street's record when it holds it)
 *   free       street_not_live, gave_up (it held a record and fails), holder_gone, other_company (the record is
 *              another company's row and this row fails), no_passing_row, no_passing_streetless
 * keep: the records this row keeps (SETTLE gives up the rest); mark: its mark (none when null); queueKeys: the rows
 * marked under these keys are queued, this row left out (done or waiting; recheck_at while running); queueRows: these
 * rows are queued the same way; recheckSelf: recheck_at on this row's own mark (the sweep queues it once it is not
 * running). streets: the base's companies (null when unsure); holderSt: the mark holder's street as decided (null: not
 * known); site: for a duplicate whose own row is at another street of its company, the website that joins this row's
 * street to it; from: the row a record was taken from.
 * @typedef {{ base: string, kind: "own" | "duplicate" | "free", how: string, st: string, streets: number | null,
 *   writes: Write[], keep: string[], mark: { key: string, holder: string } | null, holderSt: string | null, site: string | null,
 *   from: { row: string, why: "gone" | "error" | "fails" | "elsewhere" } | null, queueKeys: string[], queueRows: string[],
 *   recheckSelf: boolean }} Decision
 *
 * @typedef {{ gone: boolean, status: string | null, running: boolean, cellSt: string | null, site: string }} HolderInfo
 * @typedef {{ base: string, recs: Map<string, { holder: string, passes: boolean }>, info: (h: string) => HolderInfo,
 *   holds: (h: string) => string[], stOfKey: (k: string) => string, pm: (key: string, except: string | null) => boolean,
 *   pmSites: (key: string, except: string | null) => string[], markKeys: () => string[] }} View
 * @typedef {{ id: string, st: string, pass: boolean, site: string }} Me
 */

const GONE = Object.freeze({ gone: true, status: "gone", running: false, cellSt: null, site: "" });

/** Row ids in number order (saved ids are whole numbers with no leading zero). */
const idOrder = (/** @type {string} */ a, /** @type {string} */ b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
/** Two texts in code unit order (as COLLATE "C" orders keys). */
const textOrder = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The base as the decision reads it: its records with their holders (status, office street, website), and its rows'
 * passing marks under its street keys. pm(key, except): another row (not `except`) has a passing mark under the key;
 * pmSites: those rows' websites; markKeys: the street keys with a passing mark. Under a key with no record (given up or
 * dropped: its rows are queued to claim again), a row parked in error is left out: it counts only while its street's
 * record stands, as a row parked in error always has.
 *
 * @param {BaseSnapshot} snapshot
 * @returns {View}
 */
function viewOf(snapshot) {
  const base = typeof snapshot?.base === "string" ? snapshot.base : "";
  const p = parseCompanyKey(base);
  if (!p || (p.rule !== "n1" && p.rule !== "s1") || p.splitRow) throw new TypeError(`"${base.slice(0, 80)}" is not a base (an unsplit n1 or s1 key)`);
  const prefix = `${base}|a`;
  /** @type {Map<string, { holder: string, passes: boolean }>} */
  const recs = new Map();
  /** @type {Map<string, HolderInfo>} */
  const infos = new Map();
  /** @type {Map<string, string[]>} */
  const held = new Map();
  for (const r of snapshot.records ?? []) {
    const key = String(r.key);
    if (key !== base && !(key.startsWith(prefix) && key.length > prefix.length)) {
      throw new TypeError(`"${key.slice(0, 120)}" is not a record of the base ${base.slice(0, 80)}`);
    }
    const holder = String(r.holder);
    recs.set(key, { holder, passes: r.passes !== false });
    if (!infos.has(holder)) {
      infos.set(holder, r.holderGone === true
        ? GONE
        : { gone: false, status: r.holderStatus ?? null, running: r.holderRunning ?? r.holderStatus === "running", cellSt: r.holderSt ?? null,
            site: typeof r.holderSite === "string" ? r.holderSite : "" });
    }
    const list = held.get(holder);
    if (list) list.push(key);
    else held.set(holder, [key]);
  }
  /** @type {Map<string, Array<{ site: string, parked: boolean, rows: string[] }>>} */
  const marks = new Map();
  for (const m of snapshot.marks ?? []) {
    const key = String(m.key);
    if (!(key.startsWith(prefix) && key.length > prefix.length)) throw new TypeError(`"${key.slice(0, 120)}" is not a street record key of the base ${base.slice(0, 80)}`);
    const g = { site: typeof m.site === "string" ? m.site : "", parked: m.parked === true, rows: (m.rows ?? []).map(String) };
    if (!g.rows.length) continue;
    const list = marks.get(key);
    if (list) list.push(g);
    else marks.set(key, [g]);
  }
  /** The marks that count under a key: a row parked in error only while the key's record stands. */
  const counted = (/** @type {string} */ key) => (marks.get(key) ?? []).filter((g) => !g.parked || recs.has(key));
  return {
    base, recs,
    info: (h) => infos.get(h) ?? GONE,
    holds: (h) => held.get(h) ?? [],
    stOfKey: (k) => k.slice(prefix.length),
    pm: (key, except) => counted(key).some((g) => g.rows.some((id) => id !== except)),
    pmSites: (key, except) => [...new Set(counted(key).filter((g) => g.site && g.rows.some((id) => id !== except)).map((g) => g.site))],
    markKeys: () => [...marks.keys()].filter((k) => counted(k).length > 0),
  };
}

/** Two decisions the same in what they do (the writes, what is kept, the mark). */
function sameDecision(/** @type {any} */ a, /** @type {any} */ b) {
  const s = (/** @type {any} */ d) => JSON.stringify({ k: d.kind, w: d.writes, keep: [...d.keep].sort(), m: d.mark });
  return s(a) === s(b);
}

/**
 * The live streets, their websites and their companies, as row r reads the base (streetOf: each holder's street, an
 * unknown one as hypothesized). A street counts from its record (a passing row marked under it, or its holder there and
 * the record passing; r's own street when r passes), or from a passing mark under its key alone (its record was given
 * up or dropped, and its rows are queued to claim again: a row parked in error not counted there). W(x): the websites
 * of the passing rows at street x the read sees (the record's holder when it is there and the record passes, the rows
 * marked under x's key, r when it is at x and passes). The companies: the connected components of the live streets,
 * two joined when their websites meet; each named by its first street (code unit order).
 *
 * @param {View} v
 * @param {Me} r
 * @param {{ holderOf: (k: string) => string | undefined, info: (h: string) => HolderInfo, gone: (h: string) => boolean,
 *   streetOf: (h: string) => string | undefined }} c
 */
function analyze(v, r, { holderOf, info, gone, streetOf }) {
  const K = v.base;
  const { recs } = v;
  const SK = (/** @type {string} */ x) => `${K}|a${x}`;
  const solid = (/** @type {string} */ k) => {
    const x = v.stOfKey(k);
    const h = /** @type {string} */ (holderOf(k));
    if (v.pm(k, r.id)) return true;
    if (h === r.id) return r.st === x && r.pass;
    if (gone(h)) return false;
    if (recs.get(k)?.passes === false) return false;
    return streetOf(h) === x;
  };
  /** @type {Set<string>} */
  const T = new Set();
  const keys = new Set([...recs.keys()].filter((k) => k !== K));
  for (const k of v.markKeys()) keys.add(k);
  for (const k of keys) {
    const x = v.stOfKey(k);
    if (x === r.st) continue;
    if (recs.has(k) ? solid(k) : v.pm(k, r.id)) T.add(x);
  }
  if (r.st) {
    const H = SK(r.st);
    if (r.pass || (recs.has(H) && solid(H))) T.add(r.st);
  }
  /** @type {Map<string, Set<string>>} */
  const W = new Map([...T].map((x) => [x, new Set()]));
  for (const x of T) {
    const k = SK(x);
    const w = /** @type {Set<string>} */ (W.get(x));
    for (const s of v.pmSites(k, r.id)) w.add(s);
    if (recs.has(k)) {
      const h = /** @type {string} */ (holderOf(k));
      if (h !== r.id && !gone(h) && recs.get(k)?.passes !== false && streetOf(h) === x && info(h).site) w.add(info(h).site);
    }
    if (r.st === x && r.pass && r.site) w.add(r.site);
  }
  const S = [...T].sort(textOrder);
  /** @type {Map<string, string>} */
  const parent = new Map(S.map((x) => [x, x]));
  const find = (/** @type {string} */ x) => {
    let y = x;
    while (parent.get(y) !== y) y = /** @type {string} */ (parent.get(y));
    return y;
  };
  for (let i = 0; i < S.length; i++) {
    for (let j = i + 1; j < S.length; j++) {
      const wi = /** @type {Set<string>} */ (W.get(S[i]));
      const wj = /** @type {Set<string>} */ (W.get(S[j]));
      if (![...wi].some((s) => wj.has(s))) continue;
      const a = find(S[i]);
      const b = find(S[j]);
      if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
    }
  }
  /** @type {Map<string, string>} */
  const comp = new Map(S.map((x) => [x, find(x)]));
  return { T, W, comp, nL: new Set(comp.values()).size };
}

/**
 * The decision of row r on base v (the table of the street rule). A holder's street can be unknown (it is being
 * worked, or queued again with its office cell not done, and holds K and a street record, or two or more street
 * records): every street each such holder may be at is tried (up to HYP_CAP combinations), and when the decisions
 * differ, this row is unsure.
 *
 * @param {View} v
 * @param {Me} r
 */
function decideIn(v, r) {
  const K = v.base;
  const { recs } = v;
  const SK = (/** @type {string} */ x) => `${K}|a${x}`;
  const holderOf = (/** @type {string} */ k) => recs.get(k)?.holder;
  /** @type {(h: string) => HolderInfo} */
  const info = (h) => (h === r.id ? { gone: false, status: "running", running: true, cellSt: r.st, site: r.site } : v.info(h));
  const gone = (/** @type {string} */ h) => info(h).gone;
  // A holder's street: its office cell when it is not being worked (the cell its last claim read: the worker writes a
  // pass's cells before its claim); while it is being worked, or its office cell is not done, what it holds tells (K
  // alone: no street; one street record and not K: that street). A holder parked in error whose office cell is not
  // done (its office step failed, so its claim never ran) counts as a row with no street: it is taken over either way,
  // and it never makes a street live, or joins a website, by holding a record (a passing row marked under that street's
  // record still does). Anything else is unknown.
  /** @type {(h: string) => string | undefined} */
  const rawStreetOf = (h) => {
    if (h === r.id) return r.st;
    const i = info(h);
    if (i.gone) return undefined;
    if (!i.running && i.cellSt !== null && i.cellSt !== undefined) return i.cellSt;
    const hk = v.holds(h);
    const hasK = hk.includes(K);
    const sts = hk.filter((k) => k !== K).map(v.stOfKey);
    if (!hasK && sts.length === 1) return sts[0];
    if (hasK && sts.length === 0) return "";
    return i.status === "error" && !i.running ? "" : undefined;
  };
  const holders = [...new Set([...recs.values()].map((x) => x.holder))];
  const unknown = holders.filter((h) => h !== r.id && !gone(h) && rawStreetOf(h) === undefined).sort(idOrder);
  // Each unknown holder's possible streets: none when it holds K, and each street it holds a record of (I1: a street row
  // holding a street record holds its own street's; a row with no street holds street records only with K).
  const cands = unknown.map((u) => [...(v.holds(u).includes(K) ? [""] : []), ...v.holds(u).filter((k) => k !== K).map(v.stOfKey)]);
  const combos = cands.reduce((n, c) => n * Math.max(1, c.length), 1);
  if (combos <= HYP_CAP) {
    /** @type {Array<Map<string, string>>} */
    let hyps = [new Map()];
    unknown.forEach((u, i) => {
      hyps = hyps.flatMap((m) => cands[i].map((c) => new Map([...m, [u, c]])));
    });
    const results = hyps.map((hyp) => {
      /** @type {(h: string) => string | undefined} */
      const streetOf = (h) => (hyp.has(h) ? hyp.get(h) : rawStreetOf(h));
      const view = analyze(v, r, { holderOf, info, gone, streetOf });
      return decideKnown(view, { K, SK, v, holderOf, info, gone, streetOf, r });
    });
    if (results.length && results.every((x) => sameDecision(x, results[0]))) return results[0];
  }
  // Not sure (a holder's street can't be read, and the decision hangs on it): this row pays for nothing now and looks
  // again once that row's pass is over (recheck_at). u: K's holder when its street is the unknown one (option B's), else
  // the holder of this row's own street's record when it is, else the lowest unknown holder. A street row keeps its
  // street, and its website, visible: it keeps its own street's record when it holds it (it stays that company's own
  // row: nothing is given up, so none of its rows is queued to claim it and pay again), marked under K when u holds K,
  // else under that record; otherwise it is marked under its street's record, holder u, and when that record is
  // missing it is first added for u (a reservation: until u's pass is over, the next row at this street is unsure too,
  // never a new own row). A row with no street is marked under K.
  const kh = holderOf(K);
  const homeHolder = r.st ? holderOf(SK(r.st)) : kh;
  const u = kh !== undefined && unknown.includes(kh) ? kh : homeHolder !== undefined && unknown.includes(homeHolder) ? homeHolder : unknown[0];
  /** @type {Write[]} */
  const writes = [];
  /** @type {Set<string>} */
  const keep = new Set();
  /** @type {{ key: string, holder: string }} */
  let mark = { key: K, holder: u };
  if (r.st) {
    const H = SK(r.st);
    if (holderOf(H) === r.id) {
      keep.add(H);
      mark = kh === u ? { key: K, holder: u } : { key: H, holder: u };
    } else {
      if (!recs.has(H)) writes.push({ op: "add", key: H, holder: u });
      mark = { key: H, holder: u };
    }
  }
  return {
    kind: "duplicate", how: "unsure", streets: null, writes, keep, mark, holderSt: null, site: null, from: null,
    queueKeys: [], queueRows: [], recheckSelf: true,
  };
}

/**
 * The table once every holder's street is known (or assumed).
 *
 * @param {{ T: Set<string>, W: Map<string, Set<string>>, comp: Map<string, string>, nL: number }} view
 * @param {{ K: string, SK: (x: string) => string, v: View, holderOf: (k: string) => string | undefined,
 *   info: (h: string) => HolderInfo, gone: (h: string) => boolean, streetOf: (h: string) => string | undefined, r: Me }} c
 */
function decideKnown(view, c) {
  const { K, SK, v, holderOf, info, gone, streetOf, r } = c;
  const { recs } = v;
  const { T, W, comp, nL } = view;
  const out = {
    kind: /** @type {"own" | "duplicate" | "free"} */ ("free"), how: "", streets: /** @type {number | null} */ (nL),
    writes: /** @type {Write[]} */ ([]), keep: /** @type {Set<string>} */ (new Set()),
    mark: /** @type {{ key: string, holder: string } | null} */ (null), holderSt: /** @type {string | null} */ (null), site: /** @type {string | null} */ (null),
    from: /** @type {{ row: string, why: "gone" | "error" | "fails" | "elsewhere" } | null} */ (null),
    queueKeys: /** @type {string[]} */ ([]), queueRows: /** @type {string[]} */ ([]), recheckSelf: false,
  };
  /** Who holds each record once this decision's writes are done. */
  const post = new Map([...recs].map(([k, x]) => [k, x.holder]));
  const badRec = (/** @type {string} */ k) => {
    const rec = /** @type {{ holder: string, passes: boolean }} */ (recs.get(k));
    const i = info(rec.holder);
    return i.gone || i.status === "error" || rec.passes === false;
  };
  /** Why a row is a takeover's reason (deleted, in error, a record that fails), or null. */
  const whyBad = (/** @type {string} */ h) => {
    const i = info(h);
    return i.gone ? "gone" : i.status === "error" ? "error" : v.holds(h).some((k) => recs.get(k)?.passes === false) ? "fails" : null;
  };
  /** The row its records were taken from, and why (the first loser that is bad, else the first). */
  const fromOf = (/** @type {Iterable<string>} */ losers) => {
    const l = [...losers];
    const bad = l.find((h) => whyBad(h) !== null);
    const row = bad ?? l[0];
    return row === undefined ? null : { row, why: /** @type {"gone" | "error" | "fails" | "elsewhere"} */ (whyBad(row) ?? "elsewhere") };
  };
  const own = (/** @type {string} */ how, /** @type {{ row: string, why: any } | null} */ from = null) => Object.assign(out, { kind: "own", how, from });
  const dup = (/** @type {string} */ key, /** @type {string} */ holder, /** @type {string} */ how) => {
    const hs = streetOf(holder);
    Object.assign(out, { kind: "duplicate", mark: { key, holder }, how, holderSt: hs ?? null, keep: new Set() });
    // The website that joins this row's street to its own row's, when that is another street of the company.
    if (r.st && hs && hs !== r.st && comp.has(r.st)) {
      const root = comp.get(r.st);
      const elsewhere = new Set([...T].filter((y) => y !== r.st && comp.get(y) === root).flatMap((y) => [...(W.get(y) ?? [])]));
      out.site = [...(W.get(r.st) ?? [])].filter((s) => elsewhere.has(s)).sort(textOrder)[0] ?? null;
    }
    return out;
  };
  const free = (/** @type {string} */ how) => Object.assign(out, { kind: "free", how, keep: new Set(), mark: null });
  const cas = (/** @type {string} */ key, /** @type {string} */ from, /** @type {string} */ to) => {
    out.writes.push({ op: "cas", key, from, to });
    post.set(key, to);
  };
  const claim = (/** @type {string} */ key) => {
    out.writes.push({ op: "claim", key, holder: r.id });
    post.set(key, r.id);
  };
  const add = (/** @type {string} */ key, /** @type {string} */ holder) => {
    out.writes.push({ op: "add", key, holder });
    post.set(key, holder);
  };
  const drop = (/** @type {string} */ key, /** @type {string} */ holder) => {
    out.writes.push({ op: "drop", key, holder });
    post.delete(key);
    out.queueKeys.push(key);
  };
  /** A row's mark passes as the records it held did (a holder passed at its last claim). */
  const rowPasses = (/** @type {string} */ row) => v.holds(row).every((k) => recs.get(k)?.passes !== false);
  const markEarlier = (/** @type {string} */ row, /** @type {string} */ key, /** @type {string} */ holder) => {
    if (!gone(row) && row !== holder && row !== r.id) out.writes.push({ op: "markEarlier", row, key, holder, passes: rowPasses(row) });
  };
  // A row that lost a record to `holder` is marked under the record of its own street when `holder` holds it after this
  // decision, under K when it has no street and `holder` holds K after it; otherwise it is not marked (a row with no
  // street that keeps K is its own company's row; a row at another company's street is that company's). So a mark under
  // a street's key is always a row at that street (I2), and K's holder losing K at a street is never marked under K.
  const markLost = (/** @type {string} */ row, /** @type {string} */ holder) => {
    const s = streetOf(row);
    if (s === undefined || row === r.id) return;
    if (s !== "" && post.get(SK(s)) === holder) markEarlier(row, SK(s), holder);
    else if (s === "" && post.get(K) === holder) markEarlier(row, K, holder);
  };
  const kh = holderOf(K);
  /** @type {Set<string>} */
  const moved = new Set();
  // K moves to another row. When it leaves a row with no street, or a deleted or errored one, that row's other street
  // records are dropped and their rows queued (a row with no street holds street records only with K); one parked in
  // error keeps a mark under its own street's key (the record dropped), so once it is retried it is seen at its street,
  // with its website, until it claims again.
  const moveK = (/** @type {string} */ from, /** @type {string} */ to) => {
    cas(K, from, to);
    moved.add(K);
    if (badRec(K) || streetOf(from) === "") {
      const fs = streetOf(from);
      for (const k of v.holds(from)) {
        if (k === K || moved.has(k)) continue;
        drop(k, from);
        if (fs && k === SK(fs) && !gone(from) && from !== r.id) out.writes.push({ op: "markEarlier", row: from, key: k, holder: to, passes: rowPasses(from) });
      }
    }
  };
  /** K's holder, when it is a row with no street that is worked as it should be (not this row, not bad). */
  const kValidStreetless = () => kh !== undefined && kh !== r.id && !badRec(K) && streetOf(kh) === "";
  /** The own row among good holders: a row at a street before one with no street, then a done row, then the lowest id. */
  const pick = (/** @type {Iterable<string>} */ hs) =>
    /** @type {string} */ ([...hs].sort((a, b) =>
      (streetOf(a) === "" ? 1 : 0) - (streetOf(b) === "" ? 1 : 0) || (info(a).status === "done" ? 0 : 1) - (info(b).status === "done" ? 0 : 1) || idOrder(a, b))[0]);
  /**
   * The company of live street x: its streets, its records that exist, the rows that may be its own row (a row at one
   * of its streets; a row with no street while the base has one company), and its good holders other than this row
   * (rightful, their record not bad; and K's holder with no street while the base has one company).
   */
  const companyOf = (/** @type {string} */ x) => {
    const root = comp.get(x);
    const streets = [...T].filter((y) => comp.get(y) === root);
    const recsC = streets.map(SK).filter((k) => recs.has(k));
    const rightful = (/** @type {string} */ h) => {
      const s = streetOf(h);
      return s !== undefined && (streets.includes(s) || (s === "" && nL === 1));
    };
    /** @type {Set<string>} */
    const good = new Set();
    for (const k of recsC) {
      const h = /** @type {string} */ (holderOf(k));
      if (h !== r.id && !badRec(k) && rightful(h)) good.add(h);
    }
    if (nL === 1 && kValidStreetless()) good.add(/** @type {string} */ (kh));
    return { streets, recsC, good, rightful };
  };
  /**
   * Every record of company C another row holds goes to s (compare-and-set); returns the rows that lost one. With one
   * company in the base, K (its alias) goes with them when a row that lost one held it. A row that lost one and is of C,
   * or is bad (deleted, in error, a record that fails), keeps no other street record (I1: a row holding a street record
   * holds its own street's, so a holder being worked is at one of the streets it holds): those are dropped and their rows
   * queued, K too when the row is at a street and the base has two or more companies (K is then the company with no
   * street's); its own street's record dropped, it keeps a mark under that key (I3), holder s.
   */
  const gather = (/** @type {ReturnType<typeof companyOf>} */ C, /** @type {string} */ s) => {
    /** @type {Set<string>} */
    const losers = new Set();
    for (const k of C.recsC) {
      const h = /** @type {string} */ (holderOf(k));
      if (h === s) continue;
      cas(k, h, s);
      moved.add(k);
      losers.add(h);
      out.queueKeys.push(k);
    }
    if (nL === 1 && kh !== undefined && kh !== s && losers.has(kh) && kh !== r.id) {
      cas(K, kh, s);
      moved.add(K);
      out.queueKeys.push(K);
    }
    for (const l of losers) {
      if (l === r.id) continue;
      const ls = streetOf(l);
      const li = info(l);
      const badL = li.gone || li.status === "error" || v.holds(l).some((k) => recs.get(k)?.passes === false);
      if (!badL && (ls === undefined || !(C.streets.includes(ls) || (ls === "" && nL === 1)))) continue;
      for (const k of v.holds(l)) {
        if (k === K) {
          if (ls !== "" && ls !== undefined && nL !== 1 && !moved.has(K)) drop(K, l);
          continue;
        }
        if (moved.has(k) || C.recsC.includes(k)) continue;
        drop(k, l);
        if (ls && k === SK(ls) && !li.gone) out.writes.push({ op: "markEarlier", row: l, key: k, holder: s, passes: rowPasses(l) });
      }
    }
    return losers;
  };
  const anyBad = (/** @type {Iterable<string>} */ ls) => [...ls].some((h) => whyBad(h) !== null);

  if (r.st) {
    // A row at a street: its home is H = K|a<street>.
    const H = SK(r.st);
    if (!T.has(r.st)) return free("street_not_live");
    const C = companyOf(r.st);
    const mine = C.recsC.filter((k) => holderOf(k) === r.id);
    if (mine.length) {
      if (!r.pass) return free("gave_up");
      if (C.good.size) {
        // Another row is (or is to be) the company's own row: this row hands its records over and is its duplicate (a
        // claiming row never takes a company from a good row: option B's yield, generalized).
        const s = pick(C.good);
        const losers = gather(C, s);
        if (!recs.has(H)) add(H, s);
        if (kh === r.id && nL === 1) {
          moveK(r.id, s);
          out.queueKeys.push(K);
        }
        for (const l of losers) markLost(l, s);
        return dup(H, s, s === kh && streetOf(s) === "" ? "yielded" : "yielded_to_company");
      }
      const losers = gather(C, r.id);
      for (const k of C.recsC) out.keep.add(k);
      if (!recs.has(H)) {
        claim(H);
        out.keep.add(H);
      }
      if (nL === 1) {
        if (post.get(K) === r.id) out.keep.add(K);
        else if (kh !== undefined && badRec(K)) {
          moveK(kh, r.id);
          out.keep.add(K);
          markLost(kh, r.id);
          out.queueKeys.push(K);
        }
      }
      for (const l of losers) markLost(l, r.id);
      return losers.size ? own(anyBad(losers) ? "took_over" : "took_from_wrong", fromOf(losers)) : own("held");
    }
    if (C.good.size) {
      const s = pick(C.good);
      const hadH = recs.has(H);
      const hH = holderOf(H);
      const losers = gather(C, s);
      if (!hadH) add(H, s);
      for (const l of losers) markLost(l, s);
      const how = hH === s ? (losers.size ? "merged" : "same")
        : !hadH ? (streetOf(s) === "" ? "adopted" : "adopted_by_company")
          : badRec(H) ? "handed" : "merged";
      return dup(H, s, how);
    }
    if (!C.recsC.length) {
      // No record of the company yet (this row passes: its street is live through itself).
      if (!r.pass) return free("street_not_live");
      claim(H);
      out.keep.add(H);
      if (nL === 1) {
        if (kh === r.id) out.keep.add(K);
        else if (kh !== undefined && badRec(K)) {
          moveK(kh, r.id);
          out.keep.add(K);
          markLost(kh, r.id);
          out.queueKeys.push(K);
        }
      }
      return own("first");
    }
    if (r.pass) {
      // The company's records are held by bad or wrong rows only: this row takes them over.
      const bad = C.recsC.some((k) => badRec(k));
      const losers = gather(C, r.id);
      for (const k of C.recsC) out.keep.add(k);
      if (!recs.has(H)) {
        claim(H);
        out.keep.add(H);
      }
      if (nL === 1 && post.get(K) === r.id) out.keep.add(K);
      for (const l of losers) markLost(l, r.id);
      return own(bad ? "took_over" : "took_from_wrong", fromOf(losers));
    }
    const h = holderOf(H);
    if (h === undefined) return free("street_not_live");
    if (gone(h)) return free("holder_gone");
    const hs = streetOf(h);
    if (hs !== undefined && C.rightful(h)) return dup(H, h, "same");
    if (hs !== undefined) return free("other_company");
    return dup(H, h, "same");
  }

  if (nL === 1) {
    // A row with no street, and the base has one company: this row belongs to it.
    const C = companyOf(/** @type {string} */ ([...T][0]));
    const mine = C.recsC.filter((k) => holderOf(k) === r.id);
    if (mine.length) {
      // This row is the company's own row and has no street (the adopter).
      if (!r.pass) return free("gave_up");
      if (C.good.size) {
        const s = pick(C.good);
        const losers = gather(C, s);
        const kNow = post.get(K);
        if (kNow === r.id) {
          moveK(r.id, s);
          out.queueKeys.push(K);
        } else if (kNow === undefined) add(K, s);
        else if (kNow !== s) {
          moveK(kNow, s);
          markLost(kNow, s);
          out.queueRows.push(kNow);
          out.queueKeys.push(K);
        }
        for (const l of losers) markLost(l, s);
        return dup(K, s, s === kh ? "yielded" : "yielded_to_company");
      }
      const losers = gather(C, r.id);
      for (const k of C.recsC) out.keep.add(k);
      out.keep.add(K);
      const kNow = post.get(K);
      if (kNow === undefined) claim(K);
      else if (kNow !== r.id) {
        moveK(kNow, r.id);
        markEarlier(kNow, K, r.id);
        out.queueKeys.push(K);
      }
      for (const l of losers) markLost(l, r.id);
      return own("held");
    }
    if (C.good.size) {
      const s = pick(C.good);
      const losers = gather(C, s);
      let how = losers.size ? "merged" : "same";
      const kNow = post.get(K);
      if (kNow === undefined) {
        add(K, s);
        how = "joined";
      } else if (kNow !== s) {
        moveK(kNow, s);
        if (kNow !== r.id) {
          markLost(kNow, s);
          out.queueRows.push(kNow);
        }
        out.queueKeys.push(K);
        how = "merged";
      }
      for (const l of losers) markLost(l, s);
      return dup(K, s, how);
    }
    if (r.pass) {
      // The company's records (if any yet) are held by bad or wrong rows only: this row takes them, and K, over.
      const losers = gather(C, r.id);
      for (const k of C.recsC) out.keep.add(k);
      out.keep.add(K);
      const kNow = post.get(K);
      if (kNow === undefined) claim(K);
      else if (kNow !== r.id) {
        moveK(kNow, r.id);
        if (!losers.has(kNow)) {
          markEarlier(kNow, K, r.id);
          out.queueRows.push(kNow);
        }
      }
      for (const l of losers) markLost(l, r.id);
      out.queueKeys.push(K);
      const from = fromOf(losers) ?? (kNow !== undefined && kNow !== r.id ? fromOf([kNow]) : null);
      return from ? own(from.why === "elsewhere" ? "took_from_wrong" : "took_over", from) : own("first");
    }
    const holdersC = [...new Set(C.recsC.map((k) => /** @type {string} */ (holderOf(k))))].filter((h) => h !== r.id && !gone(h) && C.rightful(h));
    if (!holdersC.length) return free("holder_gone");
    const s = pick(holdersC);
    if (kh === undefined) add(K, s);
    else if (kh !== s) {
      moveK(kh, s);
      if (kh !== r.id) {
        markLost(kh, s);
        out.queueRows.push(kh);
      }
      out.queueKeys.push(K);
    }
    return dup(K, s, "same");
  }
  // No company, or two or more: the company with no street, on K.
  if (kh === undefined) {
    if (!r.pass) return free("no_passing_row");
    claim(K);
    out.keep.add(K);
    return own("first");
  }
  if (kh === r.id) {
    if (!r.pass) return free("gave_up");
    out.keep.add(K);
    return own("held");
  }
  if (badRec(K) && r.pass) {
    const why = /** @type {"gone" | "error" | "fails"} */ (whyBad(kh) ?? "fails");
    moveK(kh, r.id);
    out.keep.add(K);
    markLost(kh, r.id);
    out.queueKeys.push(K);
    return own("took_over", { row: kh, why });
  }
  if (gone(kh)) return free("holder_gone");
  const khs = streetOf(kh);
  if (khs === "") return dup(K, kh, "same");
  if (khs !== undefined) {
    if (!r.pass) return free("no_passing_streetless");
    // K's holder is at a street while the base has none, or two or more, companies: the rows with no street are a
    // company of their own, and this row takes K.
    moveK(kh, r.id);
    out.keep.add(K);
    out.queueKeys.push(K);
    return own("took_from_wrong", { row: kh, why: "elsewhere" });
  }
  return dup(K, kh, "same");
}

/** A decision as the module hands it out: keep sorted, the queues once each, never this row in its own queue. */
function finish(/** @type {any} */ d, /** @type {string} */ base, /** @type {Me} */ r) {
  return /** @type {Decision} */ ({
    base, kind: d.kind, how: d.how, st: r.st, streets: d.streets, writes: d.writes, keep: [...d.keep].sort(), mark: d.mark, holderSt: d.holderSt,
    site: d.site ?? null, from: d.from, queueKeys: [...new Set(d.queueKeys)], queueRows: [...new Set(d.queueRows)].filter((x) => x !== r.id),
    recheckSelf: d.recheckSelf,
  });
}

/** A row as the decision takes it. */
function rowOf(/** @type {{ id: unknown, st?: unknown, passes?: unknown, site?: unknown }} */ me) {
  const id = String(me?.id ?? "");
  if (!/^[1-9][0-9]{0,18}$/.test(id)) throw new TypeError("the street rule's decision needs a saved row's id");
  return { id, st: typeof me.st === "string" ? me.st : "", pass: me.passes === true, site: typeof me.site === "string" ? me.site : "" };
}

/** Whether a holder's own pass would change anything: a write, a kept set other than what it holds, or not its own row. */
function changes(/** @type {any} */ d, /** @type {string[]} */ held) {
  const h = new Set(held);
  const keep = new Set(d.keep);
  return d.writes.length > 0 || d.kind !== "own" || [...h].some((k) => !keep.has(k)) || [...keep].some((k) => !h.has(k));
}

/**
 * Whether holder h's own pass, on the base as it is, would change anything (it is not being worked and its office
 * cell is done: its street is that cell's, its website its own; it passes while a record it holds passes).
 *
 * @param {View} v
 * @param {string} h
 */
function holderChanges(v, h) {
  const x = v.info(h);
  const keys = v.holds(h);
  const d = decideIn(v, { id: h, st: /** @type {string} */ (x.cellSt), pass: keys.some((k) => v.recs.get(k)?.passes !== false), site: x.site });
  return changes(d, keys);
}

/**
 * The claim's decision for one row of an unsplit n1 or s1 base (the decision
 * table of the street rule), from the base's records and marks as the claim
 * reads them under the base's lock.
 *
 * @param {BaseSnapshot} snapshot
 * @param {{ id: unknown, st: string, passes: boolean, site?: string }} me  st: this row's street key ("" for none);
 *   passes: passes_filters; site: its website (siteKeyOf of its input domain; "" for none)
 * @returns {Decision}
 */
export function decideBase(snapshot, me) {
  const r = rowOf(me);
  const v = viewOf(snapshot);
  return finish(decideIn(v, r), v.base, r);
}

/**
 * The base's companies seen from outside (no row's own pass, as the look after a claim reads them): a street counts
 * when a passing row of the base is marked under its key, or its record passes and its holder is there (the claiming
 * row: its street; a holder not being worked with its office cell done: that cell's; else one that holds that street's
 * record alone). Each street's websites: those of the rows marked under its key, and its holder's when it is there.
 *
 * @param {View} v
 * @param {Me} a  the claiming row
 */
function outside(v, a) {
  const K = v.base;
  const atStreet = (/** @type {string} */ h, /** @type {string} */ x) => {
    if (h === a.id) return a.st === x;
    const i = v.info(h);
    if (i.gone) return false;
    if (!i.running && i.cellSt !== null) return i.cellSt === x;
    const ks = v.holds(h);
    return !ks.includes(K) && ks.length === 1 && ks[0] === `${K}|a${x}`;
  };
  /** @type {Map<string, Set<string>>} */
  const W = new Map();
  const keys = new Set([...v.recs.keys()].filter((k) => k !== K));
  for (const k of v.markKeys()) keys.add(k);
  for (const k of keys) {
    const x = v.stOfKey(k);
    const rec = v.recs.get(k);
    const at = Boolean(rec) && rec?.passes !== false && atStreet(/** @type {string} */ (rec?.holder), x);
    if (!v.pm(k, null) && !at) continue;
    const s = new Set(v.pmSites(k, null));
    const hs = rec ? (rec.holder === a.id ? a.site : v.info(rec.holder).site) : "";
    if (at && hs) s.add(hs);
    W.set(x, s);
  }
  const S = [...W.keys()].sort(textOrder);
  /** @type {Map<string, string>} */
  const parent = new Map(S.map((x) => [x, x]));
  const find = (/** @type {string} */ x) => {
    let y = x;
    while (parent.get(y) !== y) y = /** @type {string} */ (parent.get(y));
    return y;
  };
  for (let i = 0; i < S.length; i++) {
    for (let j = i + 1; j < S.length; j++) {
      const wi = /** @type {Set<string>} */ (W.get(S[i]));
      const wj = /** @type {Set<string>} */ (W.get(S[j]));
      if (![...wi].some((s) => wj.has(s))) continue;
      const p = find(S[i]);
      const q = find(S[j]);
      if (p !== q) parent.set(p < q ? q : p, p < q ? p : q);
    }
  }
  return { streets: S, n: new Set(S.map(find)).size };
}

/**
 * The look at a base after a claim's writes, in the same transaction, on the
 * base as it now is (read again: the claiming row's own mark is in it):
 *   merge  K's holder is not the claiming row, is not deleted or in error, and holds K only (a row with no street), and
 *          seen from outside the base has one company, every record of which one good row other than K's holder holds:
 *          K moves to that row (`writes`: the move, and K's holder marked as the claim marks a row that lost its record:
 *          under K when its street reads as none, under its own street's record when that row holds it, else not at
 *          all), K's holder is queued (queueRows) and the rows under K (queueKeys, K's holder left out);
 *   queue  every other holder that is not the claiming row and is neither deleted nor in error: one not being worked
 *          with its office cell done whose own pass would change anything is queued (queueRows), with the rows marked
 *          under its records (queueKeys); one being worked (or with its office cell not done): the rows marked under its
 *          records (queueKeys);
 *   marks  only rows under records to queue;
 *   none   nothing to do.
 * The caller queues the rows of queueKeys only when its claim changed the base (a write, a record given up, its mark
 * written, changed or removed: a claim that changed nothing gives the holders nothing new to see), or on a merge.
 * Every queue is of done or waiting rows (recheck_at on a running one's mark).
 *
 * @param {BaseSnapshot} snapshot
 * @param {{ id: unknown, st: string, passes: boolean, site?: string, mark?: { key: string, holder: string } | null }} actor
 * @returns {{ kind: "none" | "merge" | "queue" | "marks", writes: Write[], queueRows: string[], queueKeys: string[], except: string | null }}
 */
export function baseCheck(snapshot, actor) {
  const a = rowOf(actor);
  const v = viewOf(snapshot);
  const K = v.base;
  const kh = v.recs.get(K)?.holder;
  if (kh !== undefined && kh !== a.id) {
    const x = v.info(kh);
    if (!x.gone && x.status !== "error" && v.holds(kh).length === 1) {
      const o = outside(v, a);
      if (o.n === 1) {
        const recsC = o.streets.map((s) => `${K}|a${s}`).filter((k) => v.recs.has(k));
        const hs = new Set(recsC.map((k) => /** @type {{ holder: string }} */ (v.recs.get(k)).holder));
        const s = [...hs][0];
        const si = s === undefined ? null : v.info(s);
        if (hs.size === 1 && s !== undefined && s !== kh && si && !si.gone && si.status !== "error" && recsC.every((k) => v.recs.get(k)?.passes !== false)) {
          // K's holder's street: its office cell when it is not being worked, else none (it holds K alone).
          const khSt = !x.running && x.cellSt !== null ? x.cellSt : "";
          const markKey = khSt === "" ? K : v.recs.get(`${K}|a${khSt}`)?.holder === s ? `${K}|a${khSt}` : null;
          /** @type {Write[]} */
          const writes = [{ op: "cas", key: K, from: kh, to: s }];
          if (markKey) writes.push({ op: "markEarlier", row: kh, key: markKey, holder: s, passes: v.recs.get(K)?.passes !== false });
          return { kind: "merge", writes, queueRows: [kh], queueKeys: [K], except: kh };
        }
      }
    }
  }
  /** @type {string[]} */
  const queueRows = [];
  /** @type {string[]} */
  const queueKeys = [];
  for (const h of [...new Set([...v.recs.values()].map((r) => r.holder))].sort(idOrder)) {
    if (h === a.id) continue;
    const x = v.info(h);
    if (x.gone || x.status === "error") continue;
    if (x.running || x.cellSt === null) {
      queueKeys.push(...v.holds(h));
      continue;
    }
    if (holderChanges(v, h)) {
      queueRows.push(h);
      queueKeys.push(...v.holds(h));
    }
  }
  return {
    kind: queueRows.length ? "queue" : queueKeys.length ? "marks" : "none", writes: [], queueRows, queueKeys: [...new Set(queueKeys)].sort(textOrder), except: null,
  };
}

/**
 * The sweep's look at a base (a base can change with no claim running: a deletion, a street's last passing row gone,
 * the row whose website joined two streets gone, a website becoming shared): every holder that is done or waiting with
 * its office cell done whose own pass would change anything, to be queued.
 *
 * @param {BaseSnapshot} snapshot
 * @returns {{ holders: string[] }}
 */
export function sweepBase(snapshot) {
  const v = viewOf(snapshot);
  /** @type {string[]} */
  const holders = [];
  for (const h of [...new Set([...v.recs.values()].map((r) => r.holder))].sort(idOrder)) {
    const x = v.info(h);
    if (x.gone || (x.status !== "done" && x.status !== "waiting") || x.cellSt === null) continue;
    if (holderChanges(v, h)) holders.push(h);
  }
  return { holders };
}

/**
 * Where a deleted holder's recorded general email answers (C7) go with a decision's writes: [deleted row, new holder]
 * pairs, once each. They go with a record a compare-and-set takes from that row, the record of the company it searched
 * for: the first of its street records taken when it held one, else K (the re-review's NF2: an adopter's K goes to the
 * company with no street once the base has two or more companies, which is not the company it searched for). A deleted
 * row whose street records are dropped rather than taken keeps its answers (its company's next own row searches again).
 *
 * @param {BaseSnapshot} snapshot  the base as the decision read it
 * @param {Write[]} writes  the decision's writes
 * @returns {Array<[string, string]>}
 */
export function goneAnswerMoves(snapshot, writes) {
  const gone = new Set(snapshot.records.filter((x) => x.holderGone).map((x) => String(x.holder)));
  const heldStreet = new Set(snapshot.records.filter((x) => x.holderGone && String(x.key) !== snapshot.base).map((x) => String(x.holder)));
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const w of writes) {
    if (w.op !== "cas" || !gone.has(w.from) || out.has(w.from)) continue;
    if (w.key === snapshot.base && heldStreet.has(w.from)) continue;
    out.set(w.from, w.to);
  }
  return [...out];
}

/**
 * The snapshot decideBase, baseCheck and sweepBase take, from the claim's reads
 * of a base: rows, BASES_READ_SQL's (the base's records with their holders' rows,
 * office cells and input domains: { key, row_id, passes, holder_gone,
 * run_status, office_status (the office cell's status; "status" is read too),
 * office_street (the cell's office.street), holder_domain }), and markRows,
 * BASES_MARKS_SQL's ({ key, domain, parked, rows }: the base's rows' passing marks
 * under its street keys, never a rule-4 row's). A holder's street key is read
 * from its office cell only when that cell is done; state: the base's state
 * code (the company key's); lists: keyLists' lists, for the websites
 * (siteKeyOf; without them no website joins anything).
 *
 * @param {string} base
 * @param {Array<Record<string, any>>} rows
 * @param {Array<Record<string, any>>} [markRows]
 * @param {{ state?: unknown, lists?: import("./company-key.mjs").KeyLists | null }} [opts]
 * @returns {BaseSnapshot}
 */
export function baseSnapshot(base, rows, markRows = [], { state = null, lists = null } = {}) {
  return {
    base,
    records: rows.map((x) => {
      const gone = x.holder_gone === true;
      const cell = x.office_status ?? x.status ?? null;
      return {
        key: String(x.key), holder: String(x.row_id), passes: x.passes !== false, holderGone: gone,
        holderStatus: gone ? null : x.run_status ?? null, holderRunning: !gone && x.run_status === "running",
        holderSt: !gone && cell === "done" ? streetKey(x.office_street, { state }) : null,
        holderSite: gone ? "" : siteKeyOf(x.holder_domain, lists),
      };
    }),
    marks: markRows.map((m) => ({
      key: String(m.key), site: siteKeyOf(m.domain, lists), parked: m.parked === true,
      rows: (Array.isArray(m.rows) ? m.rows : []).map(String),
    })),
  };
}

// ── The backfill's plan for one base ────────────────────────────────────────

/**
 * A row of the base as the backfill scanned it: key, the base (its companyKeyOf key, unsplit n1 or s1); st, its street
 * key from its done office cell; website, its website (siteKeyOf of its input domain); passes; status, its run_status;
 * listed.
 * @typedef {{ id: unknown, key: string, st: string, website?: string, passes: boolean, status: string, listed?: boolean }} PlanRow
 *
 * The plan: each company (key: its first record, the lowest street record or K for the company with no street;
 * street: that street, "" for the company with no street; streets: its streets; sites: the websites that join them; own:
 * its own row; members: its rows; keys: the records its own row holds), the planned records and marks (by row id),
 * and the rows of no company.
 * @typedef {{ base: string | null, companies: Array<{ key: string, street: string, streets: string[], sites: string[], own: string,
 *   members: string[], keys: string[] }>, records: Map<string, { holder: string, passes: true }>,
 *   marks: Map<string, { key: string, holder: string, passes: boolean }>, free: string[] }} BasePlan
 */

/**
 * The own row's order among a company's passing rows (the backfill's ownOrder): not in error, then done (a row
 * waiting, queued or running has paid steps still to run: as the own row they would run, as a duplicate they are
 * skipped, so a done row that has paid already is preferred), then listed, then the lowest id.
 */
const ownOrder = (/** @type {any} */ a, /** @type {any} */ b) =>
  (a.status === "error" ? 1 : 0) - (b.status === "error" ? 1 : 0) || (a.status === "done" ? 0 : 1) - (b.status === "done" ? 0 : 1) ||
  (a.listed ? 0 : 1) - (b.listed ? 0 : 1) || idOrder(a.id, b.id);

/**
 * The base's records out of a client's (a Map of key -> { row_id or holder, passes }, or a list of { key, holder or
 * row_id, passes }): K and its street records.
 *
 * @param {unknown} records
 * @param {string} base
 */
function recordsIn(records, base) {
  /** @type {Map<string, { holder: string, passes: boolean }>} */
  const out = new Map();
  if (!records) return out;
  const { from, to } = baseRange(base);
  /** @type {Array<[string, any]>} */
  const pairs = records instanceof Map ? [...records] : [.../** @type {Iterable<any>} */ (records)].map((r) => [String(r.key), r]);
  for (const [key, rec] of pairs) {
    if (key !== base && !(key > from && key < to)) continue;
    out.set(key, { holder: String(rec.holder ?? rec.row_id), passes: rec.passes !== false });
  }
  return out;
}

/**
 * The companies of the street rule over rows of one base (the rule from scratch): the live streets (a passing row
 * there), each street's websites (its passing rows'), the connected components of the streets two of which are joined
 * when their websites meet, named by their first street, each with its streets and their websites.
 *
 * @param {Array<{ st: string, pass: boolean, website: string }>} rows
 */
function components(rows) {
  const S = [...new Set(rows.filter((r) => r.st && r.pass).map((r) => r.st))].sort(textOrder);
  const W = new Map(S.map((x) => [x, new Set(rows.filter((r) => r.st === x && r.pass && r.website).map((r) => r.website))]));
  /** @type {Map<string, string>} */
  const parent = new Map(S.map((x) => [x, x]));
  const find = (/** @type {string} */ x) => {
    let y = x;
    while (parent.get(y) !== y) y = /** @type {string} */ (parent.get(y));
    return y;
  };
  for (let i = 0; i < S.length; i++) {
    for (let j = i + 1; j < S.length; j++) {
      const wi = /** @type {Set<string>} */ (W.get(S[i]));
      const wj = /** @type {Set<string>} */ (W.get(S[j]));
      if (![...wi].some((s) => wj.has(s))) continue;
      const a = find(S[i]);
      const b = find(S[j]);
      if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
    }
  }
  /** @type {Map<string, string[]>} the streets of each component, by its first street */
  const groups = new Map();
  for (const x of S) {
    const root = find(x);
    const g = groups.get(root);
    if (g) g.push(x);
    else groups.set(root, [x]);
  }
  return [...groups.values()].map((streets) => ({ streets, sites: [...new Set(streets.flatMap((x) => [.../** @type {Set<string>} */ (W.get(x))]))].sort(textOrder) }));
}

/**
 * The backfill's plan for one base: the companies of the street rule over its
 * rows (the unsplit n1 or s1 rows of one base; a row's office cell must be
 * done): each connected component of the live streets joined by website is a
 * company, every row at its streets in it; the rows with no street join the
 * base's one company, else with any passing are the company with no street. A
 * company's own row: of the existing holders of its records (its street
 * records, then K) still fit for it (a member that passes and is not in error,
 * the record passing), the first by ownOrder; else the passing members' first
 * by ownOrder (not in error, done, listed, lowest id). Its own row holds the
 * record of each of its streets and, when it has rows with no street, K; the
 * company with no street's own row holds K. Every other member is marked under
 * its own street's record (a row with no street under K).
 *
 * @param {PlanRow[]} rows
 * @param {unknown} [records]  the client's (or the base's) company records as they are
 * @returns {BasePlan}
 */
export function planBase(rows, records = null) {
  const list = [...rows];
  /** @type {BasePlan} */
  const plan = { base: null, companies: [], records: new Map(), marks: new Map(), free: [] };
  if (!list.length) return plan;
  const base = String(list[0].key);
  const p = parseCompanyKey(base);
  if (!p || (p.rule !== "n1" && p.rule !== "s1") || p.splitRow) throw new TypeError(`"${base.slice(0, 80)}" is not a base (an unsplit n1 or s1 key)`);
  if (list.some((r) => String(r.key) !== base)) throw new TypeError("planBase takes the rows of one base");
  plan.base = base;
  const R = list.map((r) => ({
    id: String(r.id), st: typeof r.st === "string" ? r.st : "", website: typeof r.website === "string" ? r.website : "", pass: r.passes === true,
    status: String(r.status ?? ""), listed: r.listed === true,
  }));
  const had = recordsIn(records, base);
  const streetless = R.filter((r) => !r.st);
  const comps = components(R);
  const companies = comps.map((c) => ({ streets: c.streets, sites: c.sites, members: R.filter((r) => r.st && c.streets.includes(r.st)) }));
  if (companies.length === 1) companies[0].members.push(...streetless);
  else if (streetless.some((r) => r.pass)) companies.push({ streets: [], sites: [], members: streetless });
  /** @type {Set<string>} */
  const placed = new Set();
  for (const c of companies) {
    const keys = [...c.streets.map((x) => homeKeyOf(base, x)), ...(c.members.some((m) => !m.st) ? [base] : [])];
    // The existing holders of its records still fit to be its own row (members that pass, not in error, the record passing).
    const fit = keys.map((k) => {
      const rec = had.get(k);
      const h = rec?.passes ? c.members.find((m) => m.id === rec.holder) : undefined;
      return h && h.pass && h.status !== "error" ? h : null;
    }).filter((h) => h !== null);
    const own = [...new Set(fit)].sort(ownOrder)[0] ?? c.members.filter((m) => m.pass).sort(ownOrder)[0] ?? null;
    if (!own) continue;
    for (const k of keys) plan.records.set(k, { holder: own.id, passes: true });
    for (const m of c.members) {
      placed.add(m.id);
      if (m !== own) plan.marks.set(m.id, { key: homeKeyOf(base, m.st), holder: own.id, passes: m.pass });
    }
    plan.companies.push({ key: keys[0], street: c.streets[0] ?? "", streets: c.streets, sites: c.sites, own: own.id, members: c.members.map((m) => m.id), keys });
  }
  plan.free = R.filter((r) => !placed.has(r.id)).map((r) => r.id);
  return plan;
}

/**
 * The plan's self-check: for every planned row that is not in error, decideBase
 * against the planned records and marks (each row's website its own) must make
 * no write, keep exactly the records the plan gives the row, and give the
 * planned mark. Returns the rows that don't (expected none; the backfill
 * leaves them to the live step).
 *
 * @param {PlanRow[]} rows
 * @param {BasePlan} plan
 * @returns {Array<{ id: string, decision: Decision, held: string[], mark: { key: string, holder: string } | null }>}
 */
export function checkPlan(rows, plan) {
  if (!plan.base) return [];
  const R = rows.map((r) => ({
    id: String(r.id), st: typeof r.st === "string" ? r.st : "", site: typeof r.website === "string" ? r.website : "", pass: r.passes === true,
    status: String(r.status ?? ""),
  }));
  const byId = new Map(R.map((r) => [r.id, r]));
  /** @type {BaseSnapshot} */
  const snapshot = {
    base: plan.base,
    records: [...plan.records].map(([key, rec]) => {
      const h = byId.get(rec.holder);
      return { key, holder: rec.holder, passes: rec.passes, holderGone: !h, holderStatus: h ? h.status : null, holderRunning: false, holderSt: h ? h.st : null,
        holderSite: h ? h.site : "" };
    }),
    marks: [...plan.marks].filter(([, m]) => m.passes && m.key !== plan.base).map(([id, m]) => ({
      key: m.key, site: byId.get(id)?.site ?? "", parked: byId.get(id)?.status === "error", rows: [id],
    })),
  };
  const v = viewOf(snapshot);
  /** @type {Array<{ id: string, decision: Decision, held: string[], mark: { key: string, holder: string } | null }>} */
  const bad = [];
  for (const r of R) {
    if (r.status === "error") continue; // a row parked in error runs only when a person retries it
    const d = decideIn(v, r);
    const held = [...v.holds(r.id)].sort();
    const m = plan.marks.get(r.id) ?? null;
    const ok = d.writes.length === 0 && JSON.stringify([...d.keep].sort()) === JSON.stringify(held) &&
      (d.mark ? Boolean(m) && d.mark.key === m?.key && d.mark.holder === m?.holder : !m);
    if (!ok) bad.push({ id: r.id, decision: finish(d, plan.base, r), held, mark: m ? { key: m.key, holder: m.holder } : null });
  }
  return bad;
}

// ── The words ───────────────────────────────────────────────────────────────

/** What makes two rows one company, by the form of the base's key (claimCell's words). */
export const STREET_SAME = Object.freeze({
  n1: "the same name, city and state",
  s1: "the same website, city and state (and no name)",
});
const NO_PAID_STEP = " This row makes no paid step; nothing on it is deleted.";
const clip = (/** @type {unknown} */ v, n = 120) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);

/**
 * The "Duplicate of" cell's note for a decision of decideBase (claimCell):
 * the company's own row, a duplicate, or free, saying the street it counts at
 * (and the website that joins it to its company's other streets).
 * inputs: the base's form (n1 or s1), the row's name, city and state inputs,
 * its office's street as written, and the key's website (s1).
 *
 * @param {Decision} d
 * @param {{ rule?: "n1" | "s1", company?: unknown, city?: unknown, state?: unknown, street?: unknown, site?: unknown }} [inputs]
 * @returns {string}
 */
export function streetNote(d, { rule = "n1", company = null, city = null, state = null, street = null, site = null } = {}) {
  const same = rule === "s1" ? STREET_SAME.s1 : STREET_SAME.n1;
  const what = rule === "s1" ? "website" : "name";
  const at = clip(street) || "its street";
  const place = [clip(city), clip(state)].filter(Boolean).join(", ");
  const detail = rule === "s1"
    ? `no name, and the same website, city and state (${[clip(site), place].filter(Boolean).join(", ")})`
    : `the same name, city and state (${[clip(company), place].filter(Boolean).join(", ")})`;
  const many = d.streets !== null && d.streets >= 2 ? `; the ${what} is ${d.streets} companies there (at streets with no website of their own in common)` : "";
  const holder = d.mark?.holder ?? "";
  if (d.kind === "free") {
    return `Not a duplicate: no row of this client that passes the client's rules has ${same}${d.st ? ` at this street (${at})` : " and no street"} yet` +
      `${d.st ? "" : many}. This row doesn't pass them, so it is not the company's own row either.`;
  }
  if (d.kind === "own") {
    const from = d.from?.row ?? "";
    if (d.how === "took_over") {
      const why = d.from?.why === "gone" ? "was deleted" : d.from?.why === "error" ? "stopped with an error" : "does not pass the client's rules";
      return `This row is now the company's own row: row ${from} ${why}.`;
    }
    if (d.how === "took_from_wrong") {
      return d.st
        ? `This row is now the company's own row: row ${from}, which held it, is not at a street of this company.`
        : `This row is now the company's own row: row ${from}, which held it, has a street${many}.`;
    }
    const streets = d.keep.filter((k) => k !== d.base).length;
    if (d.st) {
      if (streets >= 2) {
        return `This row is the company's own row: rows of this client with ${same} at its ${streets} streets (joined by the same website) are marked as its duplicates.`;
      }
      return d.how === "first"
        ? `This row is the company's own row: no earlier row of this client has ${same} at this street (${at}).`
        : `This row is the company's own row: later rows of this client with ${same} at this street are marked as its duplicates.`;
    }
    if (streets >= 2) return `This row is the company's own row; it has no street, and the ${what} is one company there, at ${streets} streets joined by the same website.`;
    if (streets === 1) return `This row is the company's own row; it has no street, and the ${what} has one street there.`;
    return d.how === "first"
      ? `This row is the company's own row: no earlier row of this client has ${same} and no street${many}.`
      : `This row is the company's own row: later rows of this client with ${same} and no street are marked as its duplicates${many}.`;
  }
  if (d.how === "unsure") {
    return `Duplicate of row ${holder} for now: row ${holder} is being worked and its street can't be read; this row is checked again when that is done.${NO_PAID_STEP}`;
  }
  if (d.st) {
    if (d.holderSt === "") {
      return `Same company as row ${holder}: ${detail}; row ${holder} has no street, and the ${what} is one company there, at this row's street (${at}).${NO_PAID_STEP}`;
    }
    if (d.holderSt && d.holderSt !== d.st) {
      // An s1 base is keyed by its website: its detail names it already.
      const joined = rule === "s1" ? "" : d.site ? ` and the same website (${clip(d.site)})` : " and a website in common";
      return `Same company as row ${holder}: ${detail}${joined}; row ${holder} is at another street of this company, this row at ${at}.${NO_PAID_STEP}`;
    }
    return `Same company as row ${holder}: ${detail} at the same street (${at}).${NO_PAID_STEP}`;
  }
  return d.streets === 1
    ? `Same company as row ${holder}: ${detail}; this row has no street, and the ${what} is one company there.${NO_PAID_STEP}`
    : `Same company as row ${holder}: ${detail}, and neither has a street.${NO_PAID_STEP}`;
}

/**
 * A mark's reason in a few words (the backfill's note, "same company as row N
 * (...)"): st, the marked row's street key; holderSt, its own row's; streets,
 * the base's companies; site: the website joining the two streets, when they differ.
 *
 * @param {"n1" | "s1"} rule
 * @param {{ st: string, holderSt: string, streets: number, site?: string | null }} p
 */
export function markShort(rule, { st, holderSt, streets, site = null }) {
  const same = rule === "s1" ? "no name, and the same website, city and state" : "same name, city and state";
  const what = rule === "s1" ? "website" : "name";
  if (st) {
    if (!holderSt) return `${same}; its own row has no street, and this is the ${what}'s only company there`;
    if (holderSt !== st) return `${same} and website${site ? ` (${site})` : ""}, at another street`;
    return `${same}, at the same street`;
  }
  return streets === 1 ? `${same}; this row has no street, and the ${what} is one company there` : `${same}; neither has a street`;
}
