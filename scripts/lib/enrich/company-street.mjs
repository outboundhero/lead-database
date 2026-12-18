// C6's street rule (option B, the owner's decision of 2026-12-18): inside a
// client's Companies table, rows at two or more different streets are
// different companies. This module is pure: the street key, the record keys,
// the claim's decision for one base, the look at a base after a claim, the
// sweep's look, and the backfill's plan and its self-check. Only
// company-records.mjs (the live claim), duplicate-backfill.mjs (the backfill)
// and the tests import it. C7 (search-ledger.mjs, ledger-seed.mjs,
// src/lib/enrich/search-ledger.ts) and the key modules (company-key.mjs,
// company-key-lists.mjs) never do: companyKeyOf is unchanged, so the seeded C7
// records keep their keys.
//
// The rule, one client at a time. A row's base K is its companyKeyOf key
// (n1|name|ST|city, or s1|site|ST|city) when it is not split.
//   - A street is live when a row of K at that street passes the client's
//     rules. A row parked in error counts while it holds, or is marked under,
//     its street's record.
//   - Each live street is one company: every row of K at that street, passing
//     or not.
//   - A row with no street belongs to the company of K's only live street.
//     With none, or two or more, the rows of K with no street are one company
//     of their own ("the company with no street"), worked only when one of
//     them passes.
//   - A row that fails at a street that is not live is free: never marked,
//     never paid for.
// Split rows (K|r<id>), rows with no key and rows with no city or state (rule
// 4, ns1) are as before (company-records.mjs).
//
// Record keys, in enrich_company_records and enrich_company_duplicates (no
// migration): K|a<street key> is one street's company. K alone is the company
// with no street; while K has exactly one live street, K is instead held by
// that street company's own row too, as its alias. A street row is marked
// under its street's record, a row with no street under K. "a" sorts before
// "r" in COLLATE "C", so [K|a, K|b) holds exactly a base's street records and
// never a split key. Every mark sits under the record of its row's own
// street, so whether a street is live can be read from the records and the
// marks, with no guessing about other rows.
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
// (in the same transaction); sweepBase is the sweep's look at K's holder;
// planBase is the backfill's plan for one base, and checkPlan its self-check
// (the plan must be a fixed point of decideBase). They were checked against a
// model of random interleaved passes (scripts/test-company-records.mjs ports
// it): no row of a company pays while another row holds its record, every
// base settles into the rule after the queue and the sweep, and a mark always
// names the holder of its record; since the 2026-12-19 review, also with
// office steps failing (a holder parked with its office cell not done), with
// rule-4 rows marked under the base's records, and counting a street paid
// twice (only the yield still can: a street's own row that handed its street
// to the company with no street, which splits again later).

import { capKeyPart, parseCompanyKey } from "./company-key.mjs";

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
  let s = (street == null ? "" : String(street)).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
  if (!s) return "";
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
  if (!line) return "";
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
  let key = "";
  for (const x of out) key += key && /\d$/.test(key) && /^\d/.test(x) ? `-${x}` : x;
  return capKeyPart(key, STREET_KEY_MAX);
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

// ── The decision for one base ───────────────────────────────────────────────

/**
 * One record of the base, as the claim reads it under the base's lock (BASE_READ in company-records.mjs; baseSnapshot
 * turns its rows into these):
 *   key            K, or K|a<street key>
 *   holder         the holding row's id (text)
 *   passes         the record's passes (a record that fails is a takeover reason, as today's claim reads it)
 *   holderGone     the holding row is deleted
 *   holderStatus   its run_status (null when gone)
 *   holderRunning  its run_status is 'running' (read from holderStatus when left out)
 *   holderSt       its office cell's street key when that cell is done, else null
 *   passingMarks   the ids of up to two rows of the base marked under this key with passes = true whose rows exist,
 *                  the reading row included (two are enough to tell whether a row other than any one row is marked).
 *                  Rows of the base only: a rule-4 row (no city or state, joined by name and website) is marked under
 *                  the record it matched, a street's record too, but is no row of K at that street, so the read leaves
 *                  its mark out (counted, it would keep a street live that no row of the base keeps)
 *   passingMark    without passingMarks: whether a row of the base other than the one reading is so marked
 * passingMarks gives every look its exact answer. With passingMark alone, decideBase and sweepBase are exact (they ask
 * only about the row the read left out); baseCheck adds the claiming row's own mark but can't take out K's holder's,
 * so in one corner (K's holder itself marked under a street record of its base, after a holder in error is retried)
 * it may queue a row that has nothing to change, or not queue one whose own next pass would change something.
 * @typedef {{ key: string, holder: string, passes: boolean, holderGone: boolean, holderStatus: string | null,
 *             holderRunning?: boolean, holderSt: string | null, passingMarks?: string[], passingMark?: boolean }} BaseRecord
 * @typedef {{ base: string, records: BaseRecord[] }} BaseSnapshot
 *
 * A write, applied in order under the base's lock; one that touches no row means the base changed (read again):
 *   claim, add    INSERT ... ON CONFLICT DO NOTHING RETURNING 1, for the deciding row (claim) or another row (add)
 *   cas           UPDATE ... SET row_id = to, passes = true, claimed_at = now() WHERE key AND row_id = from RETURNING 1
 *   drop          DELETE ... WHERE key AND row_id = holder
 *   markEarlier   MARK_EARLIER: `row` marked under `key` with holder_row_id `holder` and `passes` (when its row exists)
 * @typedef {{ op: "claim" | "add", key: string, holder: string } | { op: "cas", key: string, from: string, to: string }
 *   | { op: "drop", key: string, holder: string } | { op: "markEarlier", row: string, key: string, holder: string, passes: boolean }} Write
 *
 * The decision. how:
 *   own        first (a new record), held (kept), took_over (from a deleted or errored holder, or a record that
 *              fails), took_from_wrong (from a holder that is not of this company: at another street, or a row with
 *              no street holding a street or K while two or more streets are live)
 *   duplicate  same (of the record's holder), adopted (a street added for K's holder, a row with no street),
 *              joined (K added for the one street's own row), yielded (this row handed its record to K's holder),
 *              handed (a failed holder's record handed to K's holder), merged (K moved to the one street's own row),
 *              unsure (K's holder is being worked, or queued again with its office cell not done, and its street
 *              can't be read; the row keeps its own street's record when it holds it, and gives up any other)
 *   free       street_not_live, gave_up (it held a record and fails), holder_gone, other_company (the record is
 *              another company's row and this row fails), no_passing_row, no_passing_streetless
 * keep: the records this row keeps (SETTLE gives up the rest); mark: its mark (none when null); queueKeys: the rows
 * marked under these keys are queued, this row left out (done or waiting; recheck_at while running); queueRows: these
 * rows are queued the same way; recheckSelf: recheck_at on this row's own mark (the sweep queues it once it is not
 * running). streets: the live streets; holderSt: the mark holder's street as decided (null: not known); from: the row
 * a record was taken from.
 * @typedef {{ base: string, kind: "own" | "duplicate" | "free", how: string, st: string, streets: number | null,
 *   writes: Write[], keep: string[], mark: { key: string, holder: string } | null, holderSt: string | null,
 *   from: { row: string, why: "gone" | "error" | "fails" | "elsewhere" } | null, queueKeys: string[], queueRows: string[],
 *   recheckSelf: boolean }} Decision
 *
 * @typedef {{ gone: boolean, status: string | null, running: boolean, cellSt: string | null }} HolderInfo
 * @typedef {{ base: string, recs: Map<string, { holder: string, passes: boolean }>, info: (h: string) => HolderInfo,
 *   holds: (h: string) => string[], stOfKey: (k: string) => string, pm: (key: string, except: string | null) => boolean }} View
 */

const GONE = Object.freeze({ gone: true, status: "gone", running: false, cellSt: null });

/**
 * Whether a row other than `except` has a passing mark under a record's key: exact from passingMarks; else the
 * caller's answer from passingMark (it knows which row its read left out).
 *
 * @param {BaseRecord} rec
 * @param {string | null} except
 * @param {() => boolean} fromBoolean
 */
function markedOther(rec, except, fromBoolean) {
  return Array.isArray(rec.passingMarks) ? rec.passingMarks.some((id) => String(id) !== except) : fromBoolean();
}

/**
 * The base as the decision reads it. pm(rec, key, except): whether another row (not `except`) has a passing mark under
 * the key; each caller says how its snapshot was read.
 *
 * @param {BaseSnapshot} snapshot
 * @param {(rec: BaseRecord, key: string, except: string | null) => boolean} pm
 * @returns {View}
 */
function viewOf(snapshot, pm) {
  const base = typeof snapshot?.base === "string" ? snapshot.base : "";
  const p = parseCompanyKey(base);
  if (!p || (p.rule !== "n1" && p.rule !== "s1") || p.splitRow) throw new TypeError(`"${base.slice(0, 80)}" is not a base (an unsplit n1 or s1 key)`);
  const prefix = `${base}|a`;
  /** @type {Map<string, { holder: string, passes: boolean }>} */
  const recs = new Map();
  /** @type {Map<string, BaseRecord>} */
  const raw = new Map();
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
    raw.set(key, r);
    if (!infos.has(holder)) {
      infos.set(holder, r.holderGone === true
        ? GONE
        : { gone: false, status: r.holderStatus ?? null, running: r.holderRunning ?? r.holderStatus === "running", cellSt: r.holderSt ?? null });
    }
    const list = held.get(holder);
    if (list) list.push(key);
    else held.set(holder, [key]);
  }
  return {
    base, recs,
    info: (h) => infos.get(h) ?? GONE,
    holds: (h) => held.get(h) ?? [],
    stOfKey: (k) => k.slice(prefix.length),
    pm: (key, except) => {
      const r = raw.get(key);
      return r ? pm(r, key, except) : false;
    },
  };
}

/** Two decisions the same in what they do (the writes, what is kept, the mark). */
function sameDecision(/** @type {any} */ a, /** @type {any} */ b) {
  const s = (/** @type {any} */ d) => JSON.stringify({ k: d.kind, w: d.writes, keep: [...d.keep].sort(), m: d.mark });
  return s(a) === s(b);
}

/**
 * The decision of row r on base v (the table of the street rule). K's holder's street is the one thing that can be
 * unknown (it holds K and a street record and is being worked): every street it may be at is tried, and when the
 * decision differs, this row is K's holder's duplicate for now and looks again once that row's pass is over.
 *
 * @param {View} v
 * @param {{ id: string, st: string, pass: boolean }} r
 */
function decideIn(v, r) {
  const K = v.base;
  const { recs } = v;
  const SK = (/** @type {string} */ x) => `${K}|a${x}`;
  const holderOf = (/** @type {string} */ k) => recs.get(k)?.holder;
  /** @type {(h: string) => HolderInfo} */
  const info = (h) => (h === r.id ? { gone: false, status: "running", running: true, cellSt: r.st } : v.info(h));
  const gone = (/** @type {string} */ h) => info(h).gone;
  const bad = (/** @type {string} */ k) => {
    const rec = /** @type {{ holder: string, passes: boolean }} */ (recs.get(k));
    const i = info(rec.holder);
    return i.gone || i.status === "error" || rec.passes === false;
  };
  const kh0 = holderOf(K);
  // A holder's street: its office cell when it is not being worked (the cell its last claim read); while it is being
  // worked, what it holds tells (K alone: no street; one street record and not K: that street). A holder parked in
  // error whose office cell is not done (its office step failed, so its claim never ran) and that holds K and a street
  // record counts as a row with no street: it is taken over either way, and it never makes a street live by holding
  // it (a passing row marked under that street's record still does). Its being unknown would make every other row of
  // the base unsure until a person retries it.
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
  const khKnown = kh0 !== undefined ? rawStreetOf(kh0) : null;
  /** @type {Array<string | null>} */
  const hyps = kh0 !== undefined && khKnown === undefined && !gone(kh0) ? ["", ...v.holds(kh0).filter((k) => k !== K).map(v.stOfKey)] : [null];
  const results = hyps.map((hyp) => {
    /** @type {(h: string) => string | undefined} */
    const streetOf = (h) => (hyp !== null && h === kh0 ? hyp : rawStreetOf(h));
    // A street record counts (its street is live) when a passing row is marked under it, or its holder is there.
    const solid = (/** @type {string} */ k) => {
      const x = v.stOfKey(k);
      const h = /** @type {string} */ (holderOf(k));
      if (v.pm(k, r.id)) return true;
      if (h === r.id) return r.st === x && r.pass;
      if (gone(h)) return false;
      if (recs.get(k)?.passes === false) return false;
      const st = streetOf(h);
      if (st === undefined) return false; // only K's holder's street is ever unknown
      return st === x;
    };
    /** @type {Set<string>} */
    const T = new Set();
    for (const k of recs.keys()) {
      if (k === K) continue;
      const x = v.stOfKey(k);
      if (x === r.st) continue;
      if (solid(k)) T.add(x);
    }
    if (r.st) {
      const H = SK(r.st);
      if (r.pass || (recs.has(H) && solid(H))) T.add(r.st);
    }
    return decideKnown(T, { K, SK, v, holderOf, info, gone, bad, streetOf, r });
  });
  if (results.every((x) => sameDecision(x, results[0]))) return results[0];
  // Not sure: this row pays for nothing now. It is K's holder's duplicate (under its own street's record when K's
  // holder holds it) and is looked at again once that row's pass is over. It keeps the record of its own street when
  // it holds it (it stays that street's company's own row: nothing is given up, so none of that company's rows is
  // queued to claim it and pay again); any other record it holds is given up.
  const kh = /** @type {string} */ (kh0);
  const home = r.st ? SK(r.st) : null;
  const keep = new Set(home !== null && holderOf(home) === r.id ? [home] : []);
  const mark = home !== null && holderOf(home) === kh ? { key: home, holder: kh } : { key: K, holder: kh };
  return {
    kind: "duplicate", how: "unsure", streets: null, writes: [], keep, mark, holderSt: null, from: null,
    queueKeys: [], queueRows: [], recheckSelf: true,
  };
}

/**
 * The table once K's holder's street is known (or assumed). T: the live streets (this row's included when it passes).
 *
 * @param {Set<string>} T
 * @param {{ K: string, SK: (x: string) => string, v: View, holderOf: (k: string) => string | undefined,
 *   info: (h: string) => HolderInfo, gone: (h: string) => boolean, bad: (k: string) => boolean,
 *   streetOf: (h: string) => string | undefined, r: { id: string, st: string, pass: boolean } }} c
 */
function decideKnown(T, c) {
  const { K, SK, v, holderOf, info, gone, bad, streetOf, r } = c;
  const { recs } = v;
  const out = {
    kind: /** @type {"own" | "duplicate" | "free"} */ ("free"), how: "", streets: /** @type {number | null} */ (T.size),
    writes: /** @type {Write[]} */ ([]), keep: /** @type {Set<string>} */ (new Set()),
    mark: /** @type {{ key: string, holder: string } | null} */ (null), holderSt: /** @type {string | null} */ (null),
    from: /** @type {{ row: string, why: "gone" | "error" | "fails" | "elsewhere" } | null} */ (null),
    queueKeys: /** @type {string[]} */ ([]), queueRows: /** @type {string[]} */ ([]), recheckSelf: false,
  };
  const nT = T.size;
  const own = (/** @type {string} */ how, /** @type {string | null} */ fromRow = null, /** @type {any} */ why = null) =>
    Object.assign(out, { kind: "own", how, from: fromRow === null ? null : { row: fromRow, why } });
  const dup = (/** @type {string} */ key, /** @type {string} */ holder, /** @type {string} */ how, /** @type {string | null | undefined} */ holderSt) =>
    Object.assign(out, { kind: "duplicate", mark: { key, holder }, how, holderSt: holderSt ?? null, keep: new Set() });
  const free = (/** @type {string} */ how) => Object.assign(out, { kind: "free", how, keep: new Set(), mark: null });
  const cas = (/** @type {string} */ key, /** @type {string} */ from, /** @type {string} */ to) => out.writes.push({ op: "cas", key, from, to });
  const claim = (/** @type {string} */ key) => out.writes.push({ op: "claim", key, holder: r.id });
  const add = (/** @type {string} */ key, /** @type {string} */ holder) => out.writes.push({ op: "add", key, holder });
  // The row that lost `lost` is marked the new holder's duplicate (passes: as that record did).
  const markEarlier = (/** @type {string} */ row, /** @type {string} */ key, /** @type {string} */ holder, /** @type {string} */ lost) => {
    if (!gone(row) && row !== holder) out.writes.push({ op: "markEarlier", row, key, holder, passes: recs.get(lost)?.passes !== false });
  };
  // The row that lost a street's record `lost` to `holder` is marked under the record of its own street: `lost` when it
  // is at that street, K when it has no street and K is `holder`'s after this decision (kTo). Otherwise it is not
  // marked: a row with no street that keeps K is its own company's row, and a row now at another street is another
  // company's. A mark under a street's record keeps that street live while it passes, so only a row at that street
  // may have one.
  const markLost = (/** @type {string} */ row, /** @type {string} */ lost, /** @type {string} */ holder, /** @type {string | undefined} */ kTo) => {
    const s = streetOf(row);
    if (s === v.stOfKey(lost)) markEarlier(row, lost, holder, lost);
    else if (s === "" && kTo === holder) markEarlier(row, K, holder, lost);
  };
  const whyBad = (/** @type {string} */ k) => {
    const i = info(/** @type {string} */ (holderOf(k)));
    return i.gone ? "gone" : i.status === "error" ? "error" : "fails";
  };
  const kh = holderOf(K);
  // K moves to another row. When it leaves a row with no street, or a deleted or errored one, that row's street records
  // go too (a row with no street never holds a street record without K): they are dropped and their rows queued.
  /** @type {Set<string>} */
  const moved = new Set();
  const moveK = (/** @type {string} */ from, /** @type {string} */ to) => {
    cas(K, from, to);
    moved.add(K);
    if (bad(K) || streetOf(from) === "") {
      for (const k of v.holds(from)) {
        if (k === K || moved.has(k)) continue;
        out.writes.push({ op: "drop", key: k, holder: from });
        out.queueKeys.push(k);
      }
    }
  };
  const casStreet = (/** @type {string} */ key, /** @type {string} */ from, /** @type {string} */ to) => {
    cas(key, from, to);
    moved.add(key);
  };
  /** K's holder, when it is a row with no street that is worked as it should be (not this row, not bad). */
  const streetlessKh = (/** @type {string | undefined} */ other) =>
    kh !== undefined && kh !== other && kh !== r.id && !bad(K) && streetOf(kh) === "";

  if (r.st) {
    // A row at a street: its home is H = K|a<street>.
    const H = SK(r.st);
    if (!T.has(r.st)) return free("street_not_live");
    const rec = recs.get(H);
    if (rec) {
      const h = rec.holder;
      if (h === r.id) {
        if (!r.pass) return free("gave_up");
        if (nT === 1 && streetlessKh(undefined)) {
          // The company with no street joins this street (one street left) and its own row is still worked: this row
          // hands its street over and is that row's duplicate (a claiming row never takes a company from a worked row).
          cas(H, r.id, /** @type {string} */ (kh));
          out.queueKeys.push(H);
          return dup(H, /** @type {string} */ (kh), "yielded", "");
        }
        out.keep.add(H);
        if (nT === 1) {
          if (kh === r.id) out.keep.add(K);
          else if (kh !== undefined && bad(K)) {
            moveK(kh, r.id);
            out.keep.add(K);
            markEarlier(kh, K, r.id, K);
            out.queueKeys.push(K);
          }
        }
        return own("held");
      }
      const hs = streetOf(h);
      if (bad(H) && nT === 1 && streetlessKh(h)) {
        // The company's own row is K's holder (a row with no street, still worked): it takes this street's record over.
        cas(H, h, /** @type {string} */ (kh));
        markLost(h, H, /** @type {string} */ (kh), kh);
        out.queueKeys.push(H);
        return dup(H, /** @type {string} */ (kh), "handed", "");
      }
      if (bad(H) && r.pass) {
        const why = whyBad(H);
        casStreet(H, h, r.id);
        out.keep.add(H);
        let tookK = false;
        if (kh === h && nT === 1) {
          moveK(h, r.id);
          out.keep.add(K);
          out.queueKeys.push(K);
          tookK = true;
        }
        markLost(h, H, r.id, tookK ? r.id : kh);
        out.queueKeys.push(H);
        return own("took_over", h, why);
      }
      if (gone(h)) return free("holder_gone");
      if (hs === r.st || (hs === "" && nT === 1)) return dup(H, h, "same", hs);
      if (hs !== undefined && r.pass) {
        // The holder must not hold this street's record (a row with no street while two or more streets are live, or a
        // row at another street): this row takes it.
        cas(H, h, r.id);
        out.keep.add(H);
        out.queueKeys.push(H);
        return own("took_from_wrong", h, "elsewhere");
      }
      if (hs !== undefined) return free("other_company");
      return dup(H, h, "same", null);
    }
    // No record at this row's street: it passes (T holds its street only through itself).
    if ([...T].every((x) => x === r.st)) {
      if (streetlessKh(undefined)) {
        add(H, /** @type {string} */ (kh));
        return dup(H, /** @type {string} */ (kh), "adopted", "");
      }
      claim(H);
      out.keep.add(H);
      if (kh === r.id) out.keep.add(K);
      else if (kh !== undefined && bad(K)) {
        moveK(kh, r.id);
        out.keep.add(K);
        markEarlier(kh, K, r.id, K);
        out.queueKeys.push(K);
      }
      return own("first");
    }
    claim(H);
    out.keep.add(H);
    return own("first");
  }

  // A row with no street.
  if (nT === 1) {
    // One live street: this row belongs to its company.
    const t = /** @type {string} */ ([...T][0]);
    const Ht = SK(t);
    const h1 = /** @type {string} */ (holderOf(Ht));
    if (h1 === r.id) {
      // This row is the company's own row and has no street (the adopter).
      if (!r.pass) return free("gave_up");
      if (streetlessKh(undefined)) {
        cas(Ht, r.id, /** @type {string} */ (kh));
        out.queueKeys.push(Ht);
        return dup(K, /** @type {string} */ (kh), "yielded", "");
      }
      out.keep.add(Ht);
      out.keep.add(K);
      if (kh === undefined) claim(K);
      else if (kh !== r.id) {
        moveK(kh, r.id);
        markEarlier(kh, K, r.id, K);
        out.queueKeys.push(K);
      }
      return own("held");
    }
    if (bad(Ht) && streetlessKh(h1)) {
      cas(Ht, h1, /** @type {string} */ (kh));
      markLost(h1, Ht, /** @type {string} */ (kh), kh);
      out.queueKeys.push(Ht);
      return dup(K, /** @type {string} */ (kh), "handed", "");
    }
    if (bad(Ht) && r.pass) {
      const why = whyBad(Ht);
      casStreet(Ht, h1, r.id);
      out.keep.add(Ht);
      out.keep.add(K);
      if (kh === undefined) claim(K);
      else if (kh !== r.id) {
        moveK(kh, r.id);
        if (kh !== h1) {
          markEarlier(kh, K, r.id, K);
          out.queueRows.push(kh);
        }
      }
      markLost(h1, Ht, r.id, r.id);
      out.queueKeys.push(Ht, K);
      return own("took_over", h1, why);
    }
    if (gone(h1)) return free("holder_gone");
    if (kh === undefined) {
      add(K, h1);
      return dup(K, h1, "joined", streetOf(h1));
    }
    if (kh === h1) return dup(K, h1, "same", streetOf(h1));
    // K is held by another row: it belongs to the one street's company now (a merge). Its holder's street records (none
    // live: the one live street is h1's) go with it: they are dropped and their rows queued.
    moveK(kh, h1);
    if (kh !== r.id) {
      markEarlier(kh, K, h1, K);
      out.queueRows.push(kh);
    }
    out.queueKeys.push(K);
    return dup(K, h1, "merged", streetOf(h1));
  }
  // No street live, or two or more: the company with no street, on K.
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
  if (bad(K) && r.pass) {
    const why = whyBad(K);
    moveK(kh, r.id);
    out.keep.add(K);
    markEarlier(kh, K, r.id, K);
    out.queueKeys.push(K);
    return own("took_over", kh, why);
  }
  if (gone(kh)) return free("holder_gone");
  const khs = streetOf(kh);
  if (khs === "") return dup(K, kh, "same", "");
  if (khs !== undefined) {
    if (!r.pass) return free("no_passing_streetless");
    // K's holder is at a street while none, or two or more, are live: the rows with no street are a company of
    // their own, and this row takes K.
    moveK(kh, r.id);
    out.keep.add(K);
    out.queueKeys.push(K);
    return own("took_from_wrong", kh, "elsewhere");
  }
  return dup(K, kh, "same", null);
}

/** A decision as the module hands it out: keep sorted, the queues once each, never this row in its own queue. */
function finish(/** @type {any} */ d, /** @type {string} */ base, /** @type {{ id: string, st: string }} */ r) {
  return /** @type {Decision} */ ({
    base, kind: d.kind, how: d.how, st: r.st, streets: d.streets, writes: d.writes, keep: [...d.keep].sort(), mark: d.mark, holderSt: d.holderSt,
    from: d.from, queueKeys: [...new Set(d.queueKeys)], queueRows: [...new Set(d.queueRows)].filter((x) => x !== r.id), recheckSelf: d.recheckSelf,
  });
}

/** A row as the decision takes it. */
function rowOf(/** @type {{ id: unknown, st?: unknown, passes?: unknown }} */ me) {
  const id = String(me?.id ?? "");
  if (!/^[1-9][0-9]{0,18}$/.test(id)) throw new TypeError("the street rule's decision needs a saved row's id");
  return { id, st: typeof me.st === "string" ? me.st : "", pass: me.passes === true };
}

/** Whether a holder's own pass would change anything: a write, a kept set other than what it holds, or not its own row. */
function changes(/** @type {any} */ d, /** @type {string[]} */ held) {
  const h = new Set(held);
  return d.writes.length > 0 || d.kind !== "own" || [...h].some((k) => !d.keep.has(k)) || [...d.keep].some((k) => !h.has(k));
}

/**
 * The claim's decision for one row of an unsplit n1 or s1 base (the decision
 * table of the street rule), from the base's records as the claim reads them
 * under the base's lock (passingMark, when given instead of passingMarks, read
 * with this row left out).
 *
 * @param {BaseSnapshot} snapshot
 * @param {{ id: unknown, st: string, passes: boolean }} me  st: this row's street key ("" for none); passes: passes_filters
 * @returns {Decision}
 */
export function decideBase(snapshot, me) {
  const r = rowOf(me);
  const v = viewOf(snapshot, (rec, _key, except) => markedOther(rec, except, () => rec.passingMark === true));
  return finish(decideIn(v, r), v.base, r);
}

/**
 * The look at a base after a claim's writes, in the same transaction, on the
 * base as it now is (read as the claim reads it; actor.mark is the claiming
 * row's mark as its decision left it, counted when the read gave passingMark
 * with that row left out rather than passingMarks):
 *   merge  K's holder is not the claiming row, is not deleted or in error, holds K only, exactly one street is live
 *          and its own row is not deleted or in error: K moves to that row (`writes`: the move, and K's holder marked
 *          its duplicate), K's holder is queued (queueRows) and the rows under K (queueKeys, K's holder left out);
 *   queue  K's holder is not being worked, and its own pass would change anything: it is queued (queueRows), and the
 *          rows marked under its records (queueKeys);
 *   marks  K's holder is being worked (or its office cell is not done): the rows marked under its records are queued;
 *   none   nothing to do.
 * Every queue is of done or waiting rows (recheck_at on a running one's mark).
 *
 * @param {BaseSnapshot} snapshot
 * @param {{ id: unknown, st: string, passes: boolean, mark: { key: string, holder: string } | null }} actor
 * @returns {{ kind: "none" | "merge" | "queue" | "marks", writes: Write[], queueRows: string[], queueKeys: string[], except: string | null }}
 */
export function baseCheck(snapshot, actor) {
  const a = rowOf(actor);
  const markKey = a.pass && actor.mark ? actor.mark.key : null;
  // The claiming row's own mark counts like any other row's (a passingMark read left it out).
  const v = viewOf(snapshot, (rec, key, except) => markedOther(rec, except, () => rec.passingMark === true || (markKey === key && except !== a.id)));
  const K = v.base;
  const none = { kind: /** @type {const} */ ("none"), writes: [], queueRows: [], queueKeys: [], except: null };
  const kh = v.recs.get(K)?.holder;
  if (kh === undefined || kh === a.id) return none;
  const x = v.info(kh);
  if (x.gone || x.status === "error") return none;
  const keys = v.holds(kh);
  // The live streets, seen from outside (no row's own pass).
  /** @type {string[]} */
  const T = [];
  for (const [k, rec] of v.recs) {
    if (k === K) continue;
    const st = v.stOfKey(k);
    const hi = v.info(rec.holder);
    const hk = v.holds(rec.holder);
    const at = !hi.gone && (rec.holder === a.id ? a.st === st : !hk.includes(K) ? hk.length === 1 : !hi.running && hi.cellSt !== null && hi.cellSt === st);
    if (v.pm(k, null) || at) T.push(k);
  }
  if (keys.length === 1 && T.length === 1) {
    const h1 = /** @type {{ holder: string }} */ (v.recs.get(T[0])).holder;
    const i1 = v.info(h1);
    if (h1 !== kh && !i1.gone && i1.status !== "error") {
      return {
        kind: "merge",
        writes: [{ op: "cas", key: K, from: kh, to: h1 }, { op: "markEarlier", row: kh, key: K, holder: h1, passes: v.recs.get(K)?.passes !== false }],
        queueRows: [kh], queueKeys: [K], except: kh,
      };
    }
  }
  if (x.running || x.cellSt === null) return { kind: "marks", writes: [], queueRows: [], queueKeys: keys, except: null };
  const d = decideIn(v, { id: kh, st: x.cellSt, pass: v.recs.get(K)?.passes !== false });
  return changes(d, keys) ? { kind: "queue", writes: [], queueRows: [kh], queueKeys: keys, except: null } : none;
}

/**
 * The sweep's look at a base (the bare K record of a client on the switch): K's holder, when it is done or waiting
 * and its office cell is done, is queued when its own pass would change anything (a base can change with no claim
 * running: a deletion, a street's last passing row gone). A passingMark read leaves K's holder out.
 *
 * @param {BaseSnapshot} snapshot
 * @returns {{ holder: string | null, queue: boolean }}
 */
export function sweepBase(snapshot) {
  const v = viewOf(snapshot, (rec, _key, except) => markedOther(rec, except, () => rec.passingMark === true));
  const kh = v.recs.get(v.base)?.holder;
  if (kh === undefined) return { holder: null, queue: false };
  const x = v.info(kh);
  if (x.gone || (x.status !== "done" && x.status !== "waiting") || x.cellSt === null) return { holder: kh, queue: false };
  const d = decideIn(v, { id: kh, st: x.cellSt, pass: v.recs.get(v.base)?.passes !== false });
  return { holder: kh, queue: changes(d, v.holds(kh)) };
}

/**
 * The snapshot decideBase, baseCheck and sweepBase take, from the rows of the
 * claim's read of a base (BASE_READ: the base's records with their holders'
 * rows and office cells): { key, row_id, passes, holder_gone, run_status,
 * office_status (the office cell's status; "status" is read too), office_street
 * (the cell's office.street), passing_marks (text[]: up to two ids of rows of
 * the base marked under the key with passes, whose rows exist; never a rule-4
 * row's, see BaseRecord) or passing_mark (bool: one other than the reading
 * row) }. A holder's street key is read from its office cell only when that
 * cell is done; state: the base's state code (the company key's).
 *
 * @param {string} base
 * @param {Array<Record<string, any>>} rows
 * @param {{ state?: unknown }} [opts]
 * @returns {BaseSnapshot}
 */
export function baseSnapshot(base, rows, { state = null } = {}) {
  return {
    base,
    records: rows.map((x) => {
      const gone = x.holder_gone === true;
      const cell = x.office_status ?? x.status ?? null;
      /** @type {BaseRecord} */
      const rec = {
        key: String(x.key), holder: String(x.row_id), passes: x.passes !== false, holderGone: gone,
        holderStatus: gone ? null : x.run_status ?? null, holderRunning: !gone && x.run_status === "running",
        holderSt: !gone && cell === "done" ? streetKey(x.office_street, { state }) : null,
      };
      if (Array.isArray(x.passing_marks)) rec.passingMarks = x.passing_marks.map(String);
      else rec.passingMark = x.passing_mark === true;
      return rec;
    }),
  };
}

// ── The backfill's plan for one base ────────────────────────────────────────

/**
 * A row of the base as the backfill scanned it: key, the base (its companyKeyOf key, unsplit n1 or s1); st, its street
 * key from its done office cell; passes; status, its run_status; listed.
 * @typedef {{ id: unknown, key: string, st: string, passes: boolean, status: string, listed?: boolean }} PlanRow
 *
 * The plan: each company (key: its record; street: "" for the company with no street; own: its own row; members: its
 * rows; keys: the records its own row holds), the planned records and marks (by row id), and the rows of no company.
 * @typedef {{ base: string | null, companies: Array<{ key: string, street: string, own: string, members: string[], keys: string[] }>,
 *   records: Map<string, { holder: string, passes: true }>, marks: Map<string, { key: string, holder: string, passes: boolean }>,
 *   free: string[] }} BasePlan
 */

/** Row ids in number order (saved ids are whole numbers with no leading zero). */
const idOrder = (/** @type {string} */ a, /** @type {string} */ b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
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
 * The backfill's plan for one base: the companies of the street rule over its
 * rows (the unsplit n1 or s1 rows of one base; a row's office cell must be
 * done). A company's own row is its record's holder when that row is still a
 * member, passes, is not in error and the record passes (for a street company
 * with rows with no street, the street record's holder first, then K's); else
 * the passing members' first by ownOrder (not in error, done, listed, lowest id). A
 * street company's own row holds K|a<street> and, when the company has rows
 * with no street, K too; the company with no street's own row holds K. Every
 * other member is marked under its own street's record (a row with no street
 * under K).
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
  const R = list.map((r) => ({ id: String(r.id), st: typeof r.st === "string" ? r.st : "", pass: r.passes === true, status: String(r.status ?? ""), listed: r.listed === true }));
  const had = recordsIn(records, base);
  const S = [...new Set(R.filter((r) => r.st && r.pass).map((r) => r.st))].sort();
  const streetless = R.filter((r) => !r.st);
  const companies = S.map((x) => ({ key: homeKeyOf(base, x), street: x, members: R.filter((r) => r.st === x) }));
  if (S.length === 1) companies[0].members.push(...streetless);
  else if (streetless.some((r) => r.pass)) companies.push({ key: base, street: "", members: streetless });
  /** The holder of a record as it is, when it still is a fit own row of the company. */
  const kept = (/** @type {string} */ key, /** @type {typeof R} */ members) => {
    const rec = had.get(key);
    const h = rec ? members.find((m) => m.id === rec.holder) : undefined;
    return rec && h && h.pass && h.status !== "error" && rec.passes ? h : null;
  };
  /** @type {Set<string>} */
  const placed = new Set();
  for (const c of companies) {
    const merged = c.key !== base && c.members.some((m) => !m.st);
    const own = (c.key !== base ? kept(c.key, c.members) : null) ?? (c.key === base || merged ? kept(base, c.members) : null) ??
      c.members.filter((m) => m.pass).sort(ownOrder)[0] ?? null;
    if (!own) continue;
    const keys = merged ? [c.key, base] : [c.key];
    for (const k of keys) plan.records.set(k, { holder: own.id, passes: true });
    for (const m of c.members) {
      placed.add(m.id);
      if (m !== own) plan.marks.set(m.id, { key: homeKeyOf(base, m.st), holder: own.id, passes: m.pass });
    }
    plan.companies.push({ key: c.key, street: c.street, own: own.id, members: c.members.map((m) => m.id), keys });
  }
  plan.free = R.filter((r) => !placed.has(r.id)).map((r) => r.id);
  return plan;
}

/**
 * The plan's self-check: for every planned row that is not in error, decideBase
 * against the planned records and marks must make no write, keep exactly the
 * records the plan gives the row, and give the planned mark. Returns the rows
 * that don't (expected none; the backfill leaves them to the live step).
 *
 * @param {PlanRow[]} rows
 * @param {BasePlan} plan
 * @returns {Array<{ id: string, decision: Decision, held: string[], mark: { key: string, holder: string } | null }>}
 */
export function checkPlan(rows, plan) {
  if (!plan.base) return [];
  const R = rows.map((r) => ({ id: String(r.id), st: typeof r.st === "string" ? r.st : "", pass: r.passes === true, status: String(r.status ?? "") }));
  const byId = new Map(R.map((r) => [r.id, r]));
  /** @type {Map<string, string[]>} */
  const passingUnder = new Map();
  for (const [id, m] of plan.marks) {
    if (!m.passes) continue;
    const l = passingUnder.get(m.key);
    if (l) l.push(id);
    else passingUnder.set(m.key, [id]);
  }
  /** @type {BaseSnapshot} */
  const snapshot = {
    base: plan.base,
    records: [...plan.records].map(([key, rec]) => {
      const h = byId.get(rec.holder);
      return { key, holder: rec.holder, passes: rec.passes, holderGone: !h, holderStatus: h ? h.status : null, holderRunning: false, holderSt: h ? h.st : null, passingMark: false };
    }),
  };
  const v = viewOf(snapshot, (_rec, key, except) => (passingUnder.get(key) ?? []).some((id) => id !== except));
  /** @type {Array<{ id: string, decision: Decision, held: string[], mark: { key: string, holder: string } | null }>} */
  const bad = [];
  for (const r of R) {
    if (r.status === "error") continue; // a row parked in error runs only when a person retries it
    const d = decideIn(v, { id: r.id, st: r.st, pass: r.pass });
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
 * the company's own row, a duplicate, or free, saying the street it counts at.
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
  const many = d.streets !== null && d.streets >= 2 ? `; the ${what} is at ${d.streets} streets there, each a company of its own` : "";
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
        ? `This row is now the company's own row: row ${from}, which held it, is not at this street.`
        : `This row is now the company's own row: row ${from}, which held it, has a street${many}.`;
    }
    if (d.st) {
      return d.how === "first"
        ? `This row is the company's own row: no earlier row of this client has ${same} at this street (${at}).`
        : `This row is the company's own row: later rows of this client with ${same} at this street are marked as its duplicates.`;
    }
    if (d.keep.some((k) => k !== d.base)) return `This row is the company's own row; it has no street, and the ${what} has one street there.`;
    return d.how === "first"
      ? `This row is the company's own row: no earlier row of this client has ${same} and no street${many}.`
      : `This row is the company's own row: later rows of this client with ${same} and no street are marked as its duplicates${many}.`;
  }
  if (d.how === "unsure") {
    return `Duplicate of row ${holder} for now: row ${holder} is being worked and its street can't be read; this row is checked again when that is done.${NO_PAID_STEP}`;
  }
  if (d.st) {
    return d.holderSt === ""
      ? `Same company as row ${holder}: ${detail}; row ${holder} has no street, and this row's street (${at}) is the ${what}'s only street there.${NO_PAID_STEP}`
      : `Same company as row ${holder}: ${detail} at the same street (${at}).${NO_PAID_STEP}`;
  }
  return d.streets === 1
    ? `Same company as row ${holder}: ${detail}; this row has no street, and the ${what} has one street there.${NO_PAID_STEP}`
    : `Same company as row ${holder}: ${detail}, and neither has a street.${NO_PAID_STEP}`;
}

/**
 * A mark's reason in a few words (the backfill's note, "same company as row N
 * (...)"): st, the marked row's street key; holderSt, its own row's; streets,
 * the base's live streets.
 *
 * @param {"n1" | "s1"} rule
 * @param {{ st: string, holderSt: string, streets: number }} p
 */
export function markShort(rule, { st, holderSt, streets }) {
  const same = rule === "s1" ? "no name, and the same website, city and state" : "same name, city and state";
  const what = rule === "s1" ? "website" : "name";
  if (st) return holderSt ? `${same}, at the same street` : `${same}; its own row has no street, and this is the ${what}'s only street there`;
  return streets === 1 ? `${same}; this row has no street, and the ${what} has one street there` : `${same}; neither has a street`;
}
