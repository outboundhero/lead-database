// The ESP bucket library for TASK-5B Step 2: its two twins, the new
// side-aware rules, and (from commit B) every writer on the new rules.
//
//   npx tsx scripts/test-esp-bucket.mts
//
// Pure: no database, no Bison, no network. Five parts:
//   A. The twins. src/lib/bison/esp-bucket.ts and scripts/lib/esp-bucket.mjs
//      export the same names, frozen lists and labels, and every function
//      gives the same answer on every fixture, on both sides.
//   B. The legacy rules are today's, statement for statement and answer for
//      answer: every batch queued before commit B is routed by them.
//   C. The new rules give the routing design's answers (§2-§4): a lead's
//      bucket, a name's bucket, where a lead goes, what clashes. The B2B rule
//      refines the legacy one exactly, and every lead bucket is reachable from
//      a new campaign name.
//   D. Null and junk input never throw (the worker routes every lead through
//      these functions).
//   E. The source. In commit B no writer calls the legacy names any more:
//      outside the tests only the worker's reader of old stamps, the name
//      audit and the unmounted send-to-Bison wizard do. The web paths stamp
//      through stampCampaigns only (the push route also without a client
//      tag), and no call of the new espBucket or suggestBucketFromName in src/
//      or scripts/ leaves out the side.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as T from "../src/lib/bison/esp-bucket";
import { ESP_VALUES } from "../src/lib/filters/constants";
import { normalizeEspLabel } from "../src/lib/uploads/constants";
import { classifyMx } from "../src/lib/uploads/esp-lookup";
import * as mjs from "./lib/esp-bucket.mjs";

type Twin = typeof T;
type Side = "b2b" | "b2c";
/** The mjs twin, typed as the TypeScript one: part A checks that it behaves as one. */
const M = mjs as unknown as Twin;
const TWINS: ReadonlyArray<readonly [string, Twin]> = [["ts", T], ["mjs", M]];

let passed = 0, failed = 0;
/** JSON, with undefined, bigint and symbol values spelled out instead of dropped (or thrown on). */
const show = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x === undefined ? "<undefined>" : typeof x === "bigint" ? `${x}n` : typeof x === "symbol" ? String(x) : x)) ??
  "<undefined>";
const eq = (name: string, got: unknown, want: unknown) => {
  const g = show(got), w = show(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
};
/** Calls a twin's function with any arguments: the sweeps over odd sides and junk go around the types. */
const call = (m: Twin, fn: keyof Twin, args: unknown[]): unknown => (m[fn] as unknown as (...a: unknown[]) => unknown)(...args);
/** Every combination of one value from each list. */
const cross = (...lists: unknown[][]): unknown[][] => lists.reduce<unknown[][]>((acc, l) => acc.flatMap((a) => l.map((x) => [...a, x])), [[]]);

// ── Fixtures ─────────────────────────────────────────────────────────────────

const SIDES = ["b2b", "b2c"] as const;
/** Side values a caller could pass by mistake: both twins must read each one alike. */
const ODD_SIDES: unknown[] = [undefined, null, "", "B2C", "b2c ", "x", 1, {}];
const ALL_SIDES: unknown[] = [...SIDES, ...ODD_SIDES];

// ESP values. First the 17 of the refill's leadBucketSql check (scripts/test-campaign-refill.mjs).
const REFILL_ESPS = ["Google", "Custom", "Zoho", null, "", "Microsoft / Outlook", "Office 365", "Exchange Online", "Mimecast", "Proofpoint",
  "Barracuda", "Trend Micro Email", "Cisco IronPort", "mx layer", "Area 1 Security", "Something else", "O365"];
// Bison's ESP tags as the three importers fold them (src/lib/uploads/parse-bison.ts,
// scripts/import-bison-csv.mjs, scripts/import-bison-drive.mjs).
const BISON_TAG_LABELS = ["Microsoft", "Google", "Yahoo", "Custom", "Zoho", "Proofpoint", "Mimecast", "Barracuda"];
// What an upload's MX lookup writes (classifyMx), and what a file's own ESP column is folded to (normalizeEspLabel).
const MX_LABELS = ["us-smtp-inbound-1.mimecast.com", "mx0a-0000.pphosted.com", "d0.ess.barracudanetworks.com", "aspmx.l.google.com",
  "acmecleaning-example.mail.protection.outlook.com", "mx.zoho.com", "mail.acmecleaning.example"].map((host) => classifyMx([host]));
const FILE_LABELS = ["Mimecast", "pphosted", "Barracuda", "G Suite", "Google Workspace", "Office 365", "Exchange", "Zoho", "custom", "self-hosted"]
  .map((v) => normalizeEspLabel(v));
// Cisco (the design's new label), IronPort, values that name Microsoft and a gateway or
// two gateways, padding, and MX host words, which are not labels.
const MORE_ESPS: unknown[] = ["Cisco", "IronPort", "Sophos", "Mimecast (Microsoft 365)", "Sophos + Mimecast", "Mimecast / Proofpoint",
  "Proofpoint + Barracuda", "Barracuda + Cisco", "Cisco + Sophos", " MIMECAST ", "pphosted.com", "iphmx.com", undefined];
const ESPS: unknown[] = [...new Set<unknown>([...REFILL_ESPS, ...BISON_TAG_LABELS, ...MX_LABELS, ...FILE_LABELS, ...ESP_VALUES, ...MORE_ESPS,
  ...T.SEG_PATTERNS, ...T.SEG_PATTERNS.map((s) => s.toUpperCase())])];

const EMAILS: unknown[] = [
  "x@gmail.com", "x@googlemail.com", " X@GMAIL.com ", " GMAIL.com ", "x@outlook.com", "x@hotmail.co.uk", "x@live.com", "x@msn.com", "x@live.ca",
  "x@windowslive.com", "x@outlookindia.com", "x@yahoo.com", "x@aol.com", "x@icloud.com", "x@acmecleaning.example", "no-at-sign", "", null, undefined,
  "\tx@gmail.com", "x@gmail.com\n", " x@gmail.com ", "x@hotmail.com\t", "X@GMAİL.COM", "x@b@gmail.com",
];

// Campaign names. The 10 new campaigns: seven B2B, three B2C (Outlook is on both).
const NEW_B2B_LABELS = ["Google + Custom", "Outlook", "Proofpoint", "Mimecast", "Barracuda", "Cisco", "Other SEGs"];
const NEW_B2C_LABELS = ["Gmail", "Outlook", "Other (Legacy)"];
const NEW_NAMES = [...NEW_B2B_LABELS, ...NEW_B2C_LABELS].map((l) => `TAG: ${l} (Cleaning Client)`);
const NURTURE_COPIES = NEW_NAMES.flatMap((n) => [n.replace(" (Cleaning Client)", " [Nurture 1] (Cleaning Client)"), `${n} [Nurture]`]);
const SUFFIXED = ["TAG: Gmail (Custom Homes Client) (2)", "TAG: Other (Legacy) (Custom Homes Client) v2", "TAG: Outlook (Cleaning Client) v2",
  "TAG: Proofpoint (June)", "TAG: Mimecast [Nurture 1] (Cleaning Client)", "TAG: Other SEGs (2)"];
const OLD = ["TAG: SEGs (Cleaning Client)", "TAG: SEGs", "TAG: SEGs 2", "TAG: Gateways", "TAG: Gateway", "TAG: Other Gateways", "TAG: Outlook",
  "TAG: Google + Custom", "TAG: Gmail + Others", "TAG: Others", "TAG: Gmail + Others (Nurture)", "TAG: Microsoft", "TAG: O365 Leads", "TAG: GSuite",
  "TAG: Workspace Ask", "TAG: Custom", "TAG: Google", "TAG: Seg s"];
const BESPOKE = ["TAG: Spring Event Ask", "TAG: Spring Other Ask", "TAG: Another Ask", "TAG: Brothers Cleaning", "TAG: San Francisco Ask",
  "TAG: Others Ask", "TAG: Mimecast Test", "TAG: Spring Ask (Legacy)", "TAG: Proofpoint + Barracuda", "TAG: Cisco Mimecast"];
// Classifications that hold bucket words.
const CLASSIFIED = ["TAG: Outlook (Custom Homes Client)", "TAG: SEGs (Gmail Growth Client)", "TAG: Google + Custom (Mimecast Partners Client)",
  "TAG: Outlook (San Francisco Client)", "TAG: Other (Legacy) (Proofpoint Client)", "TAG: Gmail (Other Cleaning Client)",
  "TAG: Outlook (Big (Custom Client) Client)", "TAG: Mimecast (Custom Homes Client)"];
const ODD_NAMES: unknown[] = ["", null, undefined, ":", "TAG:", "TAG: (Cleaning Client)", "TAG: [Nurture]", "Mimecast Test", "SEGs",
  "  QQQ :  Other   SEGs  (Cleaning   Client) ", "ABC:Outlook", "ZZT1: Gmail:Outlook", 42];
const NAMES: unknown[] = [...NEW_NAMES, ...NURTURE_COPIES, ...SUFFIXED, ...OLD, ...BESPOKE, ...CLASSIFIED, ...ODD_NAMES];

// Campaigns of one B2B install and one B2C install (ids as in the tables below).
type Camp = { id: number; name: string; status?: string; bucket?: string };
const B = {
  gc: { id: 10, name: "TAG: Google + Custom (Cleaning Client)" },
  ol: { id: 11, name: "TAG: Outlook (Cleaning Client)" },
  pp: { id: 12, name: "TAG: Proofpoint (Cleaning Client)" },
  mc: { id: 13, name: "TAG: Mimecast (Cleaning Client)" },
  bc: { id: 14, name: "TAG: Barracuda (Cleaning Client)" },
  ci: { id: 15, name: "TAG: Cisco (Cleaning Client)" },
  os: { id: 16, name: "TAG: Other SEGs (Cleaning Client)" },
  ol2: { id: 17, name: "TAG: Outlook (Cleaning Client) v2" },
  mc2: { id: 18, name: "TAG: Mimecast (Cleaning Client) (2)" },
  seg: { id: 1, name: "TAG: SEGs (Cleaning Client)" },
  seg2: { id: 5, name: "TAG: SEGs (Cleaning Client) v2" },
  oldGc: { id: 3, name: "TAG: Google + Custom" },
  bespoke: { id: 7, name: "TAG: Spring Event Ask" },
} satisfies Record<string, Camp>;
const C = {
  gmo: { id: 20, name: "TAG: Gmail + Others" },
  ol: { id: 21, name: "TAG: Outlook (Cleaning Client)" },
  gm: { id: 22, name: "TAG: Gmail (Cleaning Client)" },
  ot: { id: 23, name: "TAG: Other (Legacy) (Cleaning Client)" },
  oldGc: { id: 24, name: "TAG: Google + Custom (Cleaning Client)" },
  others: { id: 25, name: "TAG: Others" },
  seg: { id: 26, name: "TAG: SEGs (Cleaning Client)" },
  mc: { id: 27, name: "TAG: Mimecast (Cleaning Client)" },
  bespoke: { id: 28, name: "TAG: Spring Other Ask" },
} satisfies Record<string, Camp>;
const FULL_B2B: Camp[] = [B.gc, B.ol, B.pp, B.mc, B.bc, B.ci, B.os];
const FULL_B2C: Camp[] = [C.gm, C.ol, C.ot];
const ids = (cs: Camp[]) => cs.map((c) => c.id);

// ── Helpers that read the source ─────────────────────────────────────────────

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const kindOf = (file: string) =>
  file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".jsx") ? ts.ScriptKind.JSX : /\.(ts|mts|cts)$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
const parse = (file: string, text = read(file)) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindOf(file));

/** Every code file under a folder of the repo (its path from the repo root). */
function walk(rel: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
    const p = `${rel}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== "node_modules") out.push(...walk(p)); }
    else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * Every call in a file: the name called (an imported alias is read as the name it
 * imports; for a.b(…) the name is b), its argument count and its line. Comments and
 * strings are not calls: the file is parsed, not searched.
 */
function callsIn(file: string, text = read(file)): Array<{ name: string; args: number; line: number }> {
  const sf = parse(file, text);
  const alias = new Map<string, string>();
  for (const st of sf.statements) {
    const nb = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
    if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) alias.set(el.name.text, (el.propertyName ?? el.name).text);
  }
  const out: Array<{ name: string; args: number; line: number }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      const name = ts.isIdentifier(e) ? (alias.get(e.text) ?? e.text) : ts.isPropertyAccessExpression(e) ? e.name.text : null;
      if (name) out.push({ name, args: n.arguments.length, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** A top-level function's parameters, return type and statements, comments left out. */
function functionText(file: string, fn: string): { params: string; returns: string; body: string[] } | null {
  const sf = parse(file);
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === fn && st.body) {
      return {
        params: st.parameters.map((p) => p.getText(sf)).join(", "),
        returns: st.type?.getText(sf) ?? "",
        body: st.body.statements.map((s) => s.getText(sf)),
      };
    }
  }
  return null;
}

// ── A. The twins ─────────────────────────────────────────────────────────────

console.log("A. the twins");
// tsx loads the .ts file as CommonJS, which adds a "default" export of its own.
eq("both twins export the same names", Object.keys(T).filter((k) => k !== "default").sort(), Object.keys(mjs).sort());
eq("BUCKET_LABELS is gone from both (bucketLabel replaces it; nothing imported it)", "BUCKET_LABELS" in T || "BUCKET_LABELS" in mjs, false);
const LISTS = ["LEAD_BUCKETS", "LEGACY_BUCKETS", "ALL_BUCKETS", "GATEWAY_BUCKETS", "NEW_ONLY_BUCKETS", "OTHER_SEG_PATTERNS", "GMAIL_DOMAINS",
  "SEG_PATTERNS"] as const;
eq("every list is equal in both twins", LISTS.filter((k) => show(T[k]) !== show(M[k])), []);
const frozen = (m: Twin) => LISTS.every((k) => Object.isFrozen(m[k])) && Object.isFrozen(m.LEAD_BUCKETS.b2b) && Object.isFrozen(m.LEAD_BUCKETS.b2c);
eq("every list is frozen in both twins", [frozen(T), frozen(M)], [true, true]);
const patterns = (m: Twin) => [m.OUTLOOK_RE, m.OUTLOOK_DOMAIN_RE].map((r) => `/${r.source}/${r.flags}`);
eq("OUTLOOK_RE and OUTLOOK_DOMAIN_RE are equal in both twins", patterns(M), patterns(T));
const labelsOf = (m: Twin) => SIDES.flatMap((s) => m.ALL_BUCKETS.map((b) => m.bucketLabel(b, s)));
eq("every label is equal in both twins", labelsOf(M), labelsOf(T));

const BUCKET_VALUES: unknown[] = [undefined, ...T.ALL_BUCKETS, "Outlook", "x"];
const CAMPAIGNS: unknown[] = [...NAMES.flatMap((name) => BUCKET_VALUES.map((bucket) => ({ name, bucket }))), null, undefined, {}, Object.create(null)];
// Entries that are not campaigns, for the list functions.
const JUNK_LIST: unknown[] = [null, undefined, 1, "x", {}, [], { name: null }, { bucket: "seg" }, Object.create(null), { name: Symbol("n") },
  { name: "TAG: SEGs", bucket: 5 }];
const SETS: unknown[] = [
  FULL_B2B, FULL_B2C, [...FULL_B2B, ...FULL_B2C], [], null, undefined, "x", JUNK_LIST,
  [B.seg, B.ol, B.oldGc], [B.seg, B.mc], [B.os, B.ol, B.gc], [B.ol, B.ol2, B.gc], [B.mc, B.mc2], [B.oldGc, B.gc], [B.gc, B.bespoke],
  [B.seg, B.seg2, B.ol, B.gc], [B.seg, B.seg2, B.mc], [B.seg, B.seg2, B.mc, B.mc2], [B.seg, ...FULL_B2B], [B.os, B.pp, B.ol, B.gc],
  [C.gmo, C.ol], [C.gmo, C.gm], [C.ol, C.ot], [C.others, ...FULL_B2C], [C.oldGc, C.gmo, C.ol], [C.oldGc, C.gmo, C.ol, C.gm],
  [C.oldGc, C.bespoke, C.ol], [C.gmo, ...FULL_B2C], [C.seg, C.mc, ...FULL_B2C], [C.gmo], [B.seg], [B.seg, B.ol], [B.oldGc],
  // Campaigns that carry buckets: stamps of today's rules, and ones a caller gave.
  [{ ...B.seg, bucket: "seg" }, { ...B.gc, bucket: "default" }, { ...B.mc, bucket: "default" }],
  [{ ...C.gm, bucket: "default" }, { ...C.ol, bucket: "outlook" }, { ...C.ot, bucket: "other" }, { ...C.seg, bucket: "google_custom" }],
];
function differ(fn: keyof Twin, argLists: unknown[][]): unknown[] {
  const out: unknown[] = [];
  for (const args of argLists) {
    const a = show(call(T, fn, args)), b = show(call(M, fn, args));
    if (a !== b && out.length < 5) out.push({ args, ts: a, mjs: b });
  }
  return out;
}
const SWEEPS: Array<[keyof Twin, unknown[][]]> = [
  ["espBucket", cross(ESPS, ALL_SIDES, EMAILS)],
  ["campaignLabel", cross(NAMES)],
  ["suggestBucketFromName", cross(NAMES, ALL_SIDES)],
  ["isNewOnlyName", cross(NAMES, ALL_SIDES)],
  ["defaultBucket", cross(ALL_SIDES)],
  ["bucketLabel", cross([...T.ALL_BUCKETS, "x", null, undefined, "constructor", "__proto__"], ALL_SIDES)],
  ["campaignRole", cross(CAMPAIGNS, ALL_SIDES)],
  ["receivers", cross(SETS, [...T.ALL_BUCKETS, "x", null], ALL_SIDES)],
  ["routingPlan", cross(SETS, ALL_SIDES)],
  ["legacyEspBucket", cross(ESPS)],
  ["legacyBucketFromName", cross(NAMES)],
];
for (const [fn, argLists] of SWEEPS) eq(`${fn}: the same answer from both twins on ${argLists.length} fixtures`, differ(fn, argLists), []);
eq("the sweeps covered every function of the twins", Object.keys(mjs).filter((k) => typeof (mjs as Record<string, unknown>)[k] === "function" &&
  !SWEEPS.some(([fn]) => fn === k)), []);

// ── B. The legacy rules ──────────────────────────────────────────────────────

console.log("\nB. the legacy rules are today's");
const R = String.raw;
const ESP_BODY = [R`const v = String(esp ?? "").toLowerCase();`, R`if (OUTLOOK_RE.test(v)) return "outlook";`,
  R`if (SEG_PATTERNS.some((s) => v.includes(s))) return "seg";`, R`return "default";`];
const NAME_BODY = [R`const n = String(name ?? "").toLowerCase();`, R`if (/\bseg s?\b|\bsegs?\b|gateway/.test(n)) return "seg";`,
  R`if (/outlook|microsoft|o365/.test(n)) return "outlook";`, R`if (/google|gmail|custom|gsuite|workspace/.test(n)) return "default";`, R`return null;`];
const LEGACY_TEXT: Array<[string, string, { params: string; returns: string; body: string[] }]> = [
  ["scripts/lib/esp-bucket.mjs", "legacyEspBucket", { params: "esp", returns: "", body: ESP_BODY }],
  ["scripts/lib/esp-bucket.mjs", "legacyBucketFromName", { params: "name", returns: "", body: NAME_BODY }],
  ["src/lib/bison/esp-bucket.ts", "legacyEspBucket", { params: "esp: string | null | undefined", returns: "EspBucket",
    body: [ESP_BODY[0], R`if (/microsoft|outlook|office\s*365|o365|exchange/.test(v)) return "outlook";`, ...ESP_BODY.slice(2)] }],
  // The TypeScript twin's seg test never spelled out "seg s"; that changes no answer (part A).
  ["src/lib/bison/esp-bucket.ts", "legacyBucketFromName", { params: "name: string | null | undefined", returns: "EspBucket | null",
    body: [NAME_BODY[0], R`if (/\bsegs?\b|gateway/.test(n)) return "seg";`, ...NAME_BODY.slice(2)] }],
];
for (const [file, fn, want] of LEGACY_TEXT) eq(`${file} ${fn}: today's code, statement for statement`, functionText(file, fn), want);

const LEGACY_ESP: Array<[string | null, string]> = [
  ["Google", "default"], ["Custom", "default"], ["Zoho", "default"], ["Yahoo", "default"], [null, "default"], ["", "default"], ["Open-Xchange", "default"],
  ["Microsoft / Outlook", "outlook"], ["Office 365", "outlook"], ["Exchange Online", "outlook"], ["O365", "outlook"], ["Mimecast (Microsoft 365)", "outlook"],
  ["Mimecast", "seg"], ["Proofpoint", "seg"], ["Barracuda", "seg"], ["Cisco", "seg"], ["Cisco IronPort", "seg"], ["Trend Micro Email", "seg"], ["Sophos", "seg"],
];
const LEGACY_NAMES: Array<[string, string | null]> = [
  ["TAG: SEGs (Cleaning Client)", "seg"], ["TAG: Outlook (Cleaning Client)", "outlook"], ["TAG: Google + Custom (Cleaning Client)", "default"],
  ["TAG: Gmail + Others", "default"], ["TAG: Spring Event Ask", null], ["TAG: Gateway", "seg"], ["TAG: Seg s", "seg"],
  // §3: today's parser misreads the new names; the writers keep it only until commit B.
  ["TAG: Mimecast (Cleaning Client)", null], ["TAG: Proofpoint (Cleaning Client)", null], ["TAG: Barracuda (Cleaning Client)", null],
  ["TAG: Cisco (Cleaning Client)", null], ["TAG: Other (Legacy) (Cleaning Client)", null], ["TAG: Other SEGs (Cleaning Client)", "seg"],
  ["TAG: Gmail (Cleaning Client)", "default"],
  // It reads the whole name: the "Custom" of the classification makes this default.
  ["TAG: Mimecast (Custom Homes Client)", "default"],
];
for (const [label, m] of TWINS) {
  eq(`${label}: legacyEspBucket gives today's answers`, LEGACY_ESP.map(([e]) => m.legacyEspBucket(e)), LEGACY_ESP.map(([, w]) => w));
  eq(`${label}: legacyBucketFromName gives today's answers`, LEGACY_NAMES.map(([n]) => m.legacyBucketFromName(n)), LEGACY_NAMES.map(([, w]) => w));
}
eq("SEG_PATTERNS and OUTLOOK_RE are today's (the legacy rule reads both; the refill's leadBucketSql reads OUTLOOK_RE)", [T.SEG_PATTERNS, T.OUTLOOK_RE.source], [[
  "mimecast", "proofpoint", "barracuda", "ironscales", "abnormal", "avanan", "sophos", "trend micro", "trendmicro", "cisco", "ironport", "messagelabs",
  "symantec", "broadcom", "fortinet", "fortimail", "trustwave", "mxlogic", "mx layer", "spamtitan", "mailguard", "perception point", "agari", "area 1",
  "greathorn", "zerospam", "libraesva", "hornetsecurity", "retarus", "vipre",
], R`microsoft|outlook|office\s*365|o365|exchange`]);

// ── C. The new rules ─────────────────────────────────────────────────────────

console.log("\nC. the new rules: the lists");
eq("LEAD_BUCKETS: seven B2B, three B2C", T.LEAD_BUCKETS, {
  b2b: ["google_custom", "outlook", "proofpoint", "mimecast", "barracuda", "cisco", "other_segs"], b2c: ["gmail", "outlook", "other"],
});
eq("LEGACY_BUCKETS", T.LEGACY_BUCKETS, ["seg", "default"]);
eq("ALL_BUCKETS: every id once", T.ALL_BUCKETS,
  ["google_custom", "outlook", "proofpoint", "mimecast", "barracuda", "cisco", "other_segs", "gmail", "other", "seg", "default"]);
eq("GATEWAY_BUCKETS", T.GATEWAY_BUCKETS, ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]);
eq("NEW_ONLY_BUCKETS", T.NEW_ONLY_BUCKETS, ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs", "gmail", "other"]);
eq("GMAIL_DOMAINS and OUTLOOK_DOMAIN_RE", [T.GMAIL_DOMAINS, T.OUTLOOK_DOMAIN_RE.source], [["gmail.com", "googlemail.com"], R`^(outlook|hotmail|live|msn)\.`]);
const FIVE = ["mimecast", "proofpoint", "barracuda", "cisco", "ironport"];
eq("OTHER_SEG_PATTERNS: the 25 gateway words of SEG_PATTERNS other than the five with a campaign of their own",
  [T.OTHER_SEG_PATTERNS.length, [...T.OTHER_SEG_PATTERNS, ...FIVE].sort()], [25, [...T.SEG_PATTERNS].sort()]);

console.log("\na lead's bucket (§2)");
const B2B_LEADS: Array<[unknown, string]> = [
  ["Google", "google_custom"], ["Zoho", "google_custom"], ["Custom", "google_custom"], ["Yahoo", "google_custom"], [null, "google_custom"],
  [undefined, "google_custom"], ["", "google_custom"], ["Something else", "google_custom"], ["Not Found", "google_custom"],
  ["Microsoft / Outlook", "outlook"], ["Microsoft", "outlook"], ["Office 365", "outlook"], ["Exchange Online", "outlook"], ["O365", "outlook"],
  ["Mimecast", "mimecast"], [" MIMECAST ", "mimecast"], ["Proofpoint", "proofpoint"], ["Barracuda", "barracuda"], ["Cisco", "cisco"],
  ["Cisco IronPort", "cisco"], ["IronPort", "cisco"], ["Trend Micro Email", "other_segs"], ["mx layer", "other_segs"], ["Area 1 Security", "other_segs"],
  ["Sophos", "other_segs"],
  // Microsoft before the gateways, as the legacy rule: a value naming both is outlook.
  ["Mimecast (Microsoft 365)", "outlook"],
  // Two gateways: mimecast, proofpoint, barracuda, cisco, then the other words, in that order.
  ["Sophos + Mimecast", "mimecast"], ["Mimecast / Proofpoint", "mimecast"], ["Proofpoint + Barracuda", "proofpoint"],
  ["Barracuda + Cisco", "barracuda"], ["Cisco + Sophos", "cisco"],
  // MX host words are not ESP labels: an MX host is turned into a label at import.
  ["pphosted.com", "google_custom"], ["iphmx.com", "google_custom"],
];
for (const [label, m] of TWINS) {
  eq(`${label}: B2B, by the ESP value`, B2B_LEADS.map(([e]) => m.espBucket(e, "b2b")), B2B_LEADS.map(([, w]) => w));
  eq(`${label}: B2B, every gateway word: its own bucket for the five, other_segs for the 25 others`,
    m.SEG_PATTERNS.map((s) => m.espBucket(s.toUpperCase(), "b2b")),
    m.SEG_PATTERNS.map((s) => (s === "ironport" ? "cisco" : FIVE.includes(s) ? s : "other_segs")));
  eq(`${label}: B2B reads no address`, ESPS.filter((e) => EMAILS.some((a) => m.espBucket(e, "b2b", a) !== m.espBucket(e, "b2b", null))), []);
}
const B2C_LEADS: Array<[unknown, string]> = [
  ["x@gmail.com", "gmail"], ["x@googlemail.com", "gmail"], [" X@GMAIL.com ", "gmail"], ["\tx@gmail.com", "gmail"], ["x@gmail.com\n", "gmail"],
  [" x@gmail.com ", "gmail"],
  ["x@outlook.com", "outlook"], ["x@hotmail.co.uk", "outlook"], ["x@live.com", "outlook"], ["x@msn.com", "outlook"], ["x@live.ca", "outlook"],
  ["x@hotmail.com\t", "outlook"],
  ["x@windowslive.com", "other"], ["x@outlookindia.com", "other"], ["x@yahoo.com", "other"], ["x@aol.com", "other"], ["x@icloud.com", "other"],
  ["x@acmecleaning.example", "other"], ["no-at-sign", "other"], [" GMAIL.com ", "other"], ["", "other"], [null, "other"], [undefined, "other"],
  ["X@GMAİL.COM", "other"], ["x@b@gmail.com", "other"],
];
for (const [label, m] of TWINS) {
  eq(`${label}: B2C, by the address domain`, B2C_LEADS.map(([a]) => m.espBucket(null, "b2c", a)), B2C_LEADS.map(([, w]) => w));
  eq(`${label}: B2C reads no ESP`, EMAILS.filter((a) => ESPS.some((e) => m.espBucket(e, "b2c", a) !== m.espBucket(null, "b2c", a))), []);
  eq(`${label}: a lead's bucket is always one of its side's lead buckets, never seg or default`,
    cross(ESPS, [...SIDES], EMAILS).filter(([e, s, a]) => !m.LEAD_BUCKETS[s as Side].includes(m.espBucket(e, s as Side, a) as never)), []);
}

console.log("\nthe B2B rule refines the legacy one exactly");
const LEGACY_OF: Record<string, string> = {
  google_custom: "default", outlook: "outlook", proofpoint: "seg", mimecast: "seg", barracuda: "seg", cisco: "seg", other_segs: "seg",
};
for (const [label, m] of TWINS) {
  eq(`${label}: on every ESP value, outlook stays outlook, seg splits into the gateway buckets, default is google_custom`,
    ESPS.filter((e) => LEGACY_OF[m.espBucket(e, "b2b")] !== m.legacyEspBucket(e as string | null)), []);
}

console.log("\na campaign's label (§3)");
const LABELS: Array<[unknown, string]> = [
  ["TAG: Gmail (Custom Homes Client) (2)", "gmail (2)"],
  ["TAG: Mimecast [Nurture 1] (Cleaning Client)", "mimecast"],
  ["TAG: Gmail [Nurture2] (Cleaning Client)", "gmail"],
  ["TAG: Other (Legacy) (Custom Homes Client) v2", "other (legacy) v2"],
  ["TAG: Outlook (San Francisco Client)", "outlook"],
  ["TAG: Proofpoint (June)", "proofpoint (june)"],
  ["  QQQ :  Other   SEGs  (Cleaning   Client) ", "other segs"],
  // Repeated until nothing changes: an inner "(… Client)" first, then the outer one.
  ["TAG: Outlook (Big (Custom Client) Client)", "outlook"],
  ["ZZT1: Gmail:Outlook", "gmail:outlook"],
  ["Mimecast Test", "mimecast test"],
  ["TAG: (Cleaning Client)", ""], ["", ""], [null, ""], [undefined, ""],
];
for (const [label, m] of TWINS) eq(`${label}: campaignLabel`, LABELS.map(([n]) => m.campaignLabel(n)), LABELS.map(([, w]) => w));

console.log("\na campaign's bucket from its name (§3; D1-D6)");
const NAME_TABLE: Array<[string, string | null, string | null, string]> = [
  ["TAG: Google + Custom (Cleaning Client)", "google_custom", "default", "D1: the old B2C catch-all, not gmail"],
  ["TAG: Outlook (Cleaning Client)", "outlook", "outlook", ""],
  ["TAG: Mimecast (Cleaning Client)", "mimecast", "seg", "D5: a gateway on B2C takes nothing"],
  ["TAG: Proofpoint (Cleaning Client)", "proofpoint", "seg", ""],
  ["TAG: Barracuda (Cleaning Client)", "barracuda", "seg", ""],
  ["TAG: Cisco (Cleaning Client)", "cisco", "seg", ""],
  ["TAG: IronPort", "cisco", "seg", ""],
  ["TAG: Other SEGs (Cleaning Client)", "other_segs", "seg", ""],
  ["TAG: Gmail (Cleaning Client)", "google_custom", "gmail", ""],
  ["TAG: Gmail (Custom Homes Client) (2)", "google_custom", "gmail", "the classification is removed wherever it stands"],
  ["TAG: Other (Legacy) (Cleaning Client)", null, "other", "D4: other on B2C only"],
  ["TAG: Other (Legacy) (Custom Homes Client) v2", null, "other", ""],
  ["TAG: SEGs (Cleaning Client)", "seg", "seg", "the old catch-all"],
  ["TAG: SEGs 2", "seg", "seg", ""],
  ["TAG: Gateways", "seg", "seg", "D2: a bare Gateway(s) is the old catch-all"],
  ["TAG: Gateway", "seg", "seg", ""],
  ["TAG: Other Gateways", "other_segs", "seg", "D2"],
  ["TAG: Gmail + Others", "google_custom", "default", "D1"],
  ["TAG: Others", null, "other", "an exact Other receiver on B2C"],
  ["TAG: Spring Event Ask", null, null, "D3: bespoke, the B2C catch-all by default"],
  ["TAG: Spring Other Ask", null, null, "D6: other must start the label"],
  ["TAG: Another Ask", null, null, "D6"],
  ["TAG: Others Ask", null, "other", "D6: it starts with others"],
  ["TAG: Spring Ask (Legacy)", null, "other", "D6: or it has (legacy)"],
  ["TAG: Proofpoint + Barracuda", "proofpoint", "seg", "two gateways: espBucket's order"],
  ["TAG: Cisco Mimecast", "mimecast", "seg", ""],
  ["TAG: Brothers Cleaning", null, null, ""],
  ["TAG: San Francisco Ask", null, null, "cisco is a whole word"],
  ["TAG: Outlook (San Francisco Client)", "outlook", "outlook", ""],
  ["TAG: Mimecast Test", "mimecast", "seg", "the step-0 audit lists such a name"],
  ["TAG: Google + Custom (Mimecast Partners Client)", "google_custom", "default", "a bucket word in the classification is not read"],
  ["TAG: SEGs (Gmail Growth Client)", "seg", "seg", ""],
  ["TAG: Microsoft", "outlook", "outlook", ""],
  ["TAG: GSuite", "google_custom", "default", ""],
];
for (const [name, b2b, b2c, why] of NAME_TABLE) {
  const got = TWINS.map(([, m]) => [m.suggestBucketFromName(name, "b2b"), m.suggestBucketFromName(name, "b2c")]);
  eq(`${name}: ${b2b ?? "none"} on B2B, ${b2c ?? "none"} on B2C${why ? ` (${why})` : ""}`, got, [[b2b, b2c], [b2b, b2c]]);
}
for (const [label, m] of TWINS) {
  eq(`${label}: a name with no bucket is google_custom on B2B and the old catch-all on B2C (defaultBucket)`,
    [m.campaignRole({ name: "TAG: Spring Event Ask" }, "b2b"), m.campaignRole({ name: "TAG: Spring Event Ask" }, "b2c"),
      m.defaultBucket("b2b"), m.defaultBucket("b2c")], ["google_custom", "default", "google_custom", "default"]);
  eq(`${label}: a Nurture copy reads as its campaign`, NEW_NAMES.filter((n) => SIDES.some((s) => {
    const nurture = [n.replace(" (Cleaning Client)", " [Nurture 1] (Cleaning Client)"), `${n} [Nurture]`];
    return nurture.some((x) => m.campaignLabel(x) !== m.campaignLabel(n) || m.suggestBucketFromName(x, s) !== m.suggestBucketFromName(n, s));
  })), []);
}

console.log("\na campaign's role");
const ROLE_TABLE: Array<[T.RoutableCampaign | null | undefined, Side, string, string]> = [
  [{ name: "TAG: Outlook (Cleaning Client)", bucket: "seg" }, "b2b", "seg", "a valid bucket the campaign carries wins"],
  [{ name: "TAG: Outlook (Cleaning Client)", bucket: "gmail" }, "b2b", "outlook", "gmail is not a B2B bucket: the name decides"],
  [{ name: "TAG: Gmail (Cleaning Client)", bucket: "google_custom" }, "b2c", "gmail", "google_custom is not a B2C bucket"],
  [{ name: "TAG: Gmail (Cleaning Client)", bucket: "Outlook" }, "b2c", "gmail", "ids are exact"],
  [{ name: "TAG: Spring Event Ask", bucket: "default" }, "b2b", "google_custom", "a stored default counts as google_custom on B2B"],
  [{ name: "TAG: Gmail (Cleaning Client)", bucket: "default" }, "b2c", "default", "a stamp of today's rules is a valid B2C role"],
  [{ bucket: "other_segs" }, "b2b", "other_segs", ""],
  [{ name: "TAG: Mimecast (Cleaning Client)" }, "b2c", "seg", ""],
  [null, "b2b", "google_custom", ""],
  [undefined, "b2c", "default", ""],
];
for (const [c, side, want, why] of ROLE_TABLE) {
  eq(`${show(c)} on ${side.toUpperCase()}: ${want}${why ? ` (${why})` : ""}`, TWINS.map(([, m]) => m.campaignRole(c, side)), [want, want]);
}

console.log("\nnames of the new set (isNewOnlyName)");
const NEW_ONLY_TABLE: Array<[string | null, Side | null | undefined, boolean]> = [
  ["TAG: Mimecast (Cleaning Client)", "b2b", true], ["TAG: Proofpoint (Cleaning Client)", "b2b", true], ["TAG: Barracuda (Cleaning Client)", "b2b", true],
  ["TAG: Cisco (Cleaning Client)", "b2b", true], ["TAG: Other SEGs (Cleaning Client)", "b2b", true], ["TAG: Mimecast Test", "b2b", true],
  ["TAG: Google + Custom (Cleaning Client)", "b2b", false], ["TAG: Outlook (Cleaning Client)", "b2b", false], ["TAG: SEGs (Cleaning Client)", "b2b", false],
  ["TAG: Gmail (Cleaning Client)", "b2b", false], ["TAG: Other (Legacy) (Cleaning Client)", "b2b", false], ["TAG: Spring Event Ask", "b2b", false],
  ["TAG: Gmail (Cleaning Client)", "b2c", true], ["TAG: Other (Legacy) (Cleaning Client)", "b2c", true], ["TAG: Others", "b2c", true],
  ["TAG: Gmail + Others", "b2c", false], ["TAG: Google + Custom (Cleaning Client)", "b2c", false], ["TAG: Outlook (Cleaning Client)", "b2c", false],
  ["TAG: Mimecast (Cleaning Client)", "b2c", false], ["TAG: Spring Event Ask", "b2c", false],
  // No side: true when either side reads it so.
  ["TAG: Mimecast (Cleaning Client)", undefined, true], ["TAG: Gmail (Cleaning Client)", null, true], ["TAG: Outlook (Cleaning Client)", undefined, false],
  ["TAG: SEGs (Cleaning Client)", undefined, false], ["TAG: Gmail + Others", undefined, false], ["TAG: Spring Other Ask", undefined, false],
  [null, undefined, false],
];
for (const [label, m] of TWINS) {
  eq(`${label}: isNewOnlyName`, NEW_ONLY_TABLE.map(([n, s]) => m.isNewOnlyName(n, s)), NEW_ONLY_TABLE.map(([, , w]) => w));
}

console.log("\nlabels");
const LABEL_TABLE: Array<[string | null, Side | undefined, string]> = [
  ["google_custom", "b2b", "Google + Custom"], ["outlook", "b2b", "Outlook"], ["proofpoint", "b2b", "Proofpoint"], ["mimecast", "b2b", "Mimecast"],
  ["barracuda", "b2b", "Barracuda"], ["cisco", "b2b", "Cisco"], ["other_segs", "b2b", "Other SEGs"], ["seg", "b2b", "SEG"],
  ["default", "b2b", "Google + Custom"], ["default", undefined, "Google + Custom"], ["default", "b2c", "old catch-all"],
  ["gmail", "b2c", "Gmail"], ["outlook", "b2c", "Outlook"], ["other", "b2c", "Other (Legacy)"], ["seg", "b2c", "SEG"],
  ["something", "b2b", "something"], [null, "b2b", ""], ["constructor", "b2b", "constructor"], ["__proto__", "b2c", "__proto__"],
];
for (const [label, m] of TWINS) eq(`${label}: bucketLabel`, LABEL_TABLE.map(([b, s]) => m.bucketLabel(b, s)), LABEL_TABLE.map(([, , w]) => w));

console.log("\nevery lead bucket is reachable from a new name");
for (const side of SIDES) {
  const full = side === "b2b" ? FULL_B2B : FULL_B2C;
  for (const b of T.LEAD_BUCKETS[side]) {
    const fromLead = cross(ESPS, EMAILS).some(([e, a]) => T.espBucket(e, side, a) === b);
    const named = full.filter((c) => T.campaignRole(c, side) === b);
    eq(`${side.toUpperCase()} ${b}: a lead can have it, and exactly one of the new campaigns (${named[0]?.name}) receives it`,
      { fromLead, named: named.length, receivers: ids(T.receivers(full, b, side)) }, { fromLead: true, named: 1, receivers: ids(named) });
  }
}

console.log("\nwhere a lead goes (§3: the receivers rule per install)");
type Where = { row: string; side: Side; S: Camp[]; esp?: string | null; email?: string; want: number[] };
const WHERE: Where[] = [
  { row: "B2B old SEGs, Outlook, Google + Custom: a Mimecast lead goes to the old SEGs", side: "b2b", S: [B.seg, B.ol, B.oldGc], esp: "Mimecast", want: [1] },
  { row: "B2B old SEGs + a paused new Mimecast: a Mimecast lead goes to Mimecast (and waits unsent)", side: "b2b",
    S: [B.seg, { ...B.mc, status: "paused" }], esp: "Mimecast", want: [13] },
  { row: "... and a Proofpoint lead to the old SEGs", side: "b2b", S: [B.seg, { ...B.mc, status: "paused" }], esp: "Proofpoint", want: [1] },
  { row: "B2B all 7 new: a Sophos lead goes to Other SEGs", side: "b2b", S: FULL_B2B, esp: "Sophos", want: [16] },
  { row: "B2B Other SEGs only (the old SEGs renamed before the gateway campaigns existed): a Proofpoint lead has no campaign",
    side: "b2b", S: [B.os, B.ol, B.gc], esp: "Proofpoint", want: [] },
  { row: "B2B share, Active old SEGs + paused Proofpoint: a Proofpoint lead's campaign is the Proofpoint one, never the old SEGs",
    side: "b2b", S: [{ ...B.seg, status: "active" }, { ...B.pp, status: "paused" }], esp: "Proofpoint", want: [12] },
  { row: "B2C old Gmail + Others, Outlook: a gmail lead goes to Gmail + Others", side: "b2c", S: [C.gmo, C.ol], email: "x@gmail.com", want: [20] },
  { row: "... and a yahoo lead too", side: "b2c", S: [C.gmo, C.ol], email: "x@yahoo.com", want: [20] },
  { row: "B2C old Gmail + Others + new Gmail: a gmail lead goes to Gmail", side: "b2c", S: [C.gmo, C.gm], email: "x@gmail.com", want: [22] },
  { row: "... and a yahoo lead to Gmail + Others", side: "b2c", S: [C.gmo, C.gm], email: "x@yahoo.com", want: [20] },
  { row: "B2C Gmail, Outlook, Other (Legacy): an aol lead goes to Other (Legacy)", side: "b2c", S: FULL_B2C, email: "x@aol.com", want: [23] },
  { row: "... and a hotmail.co.uk lead to Outlook", side: "b2c", S: FULL_B2C, email: "x@hotmail.co.uk", want: [21] },
  { row: "B2C Outlook + Other (Legacy) (the old catch-all renamed before Gmail existed): a gmail lead has no campaign",
    side: "b2c", S: [C.ol, C.ot], email: "x@gmail.com", want: [] },
  { row: "one install, only the B2B one saved: x@gmail.com with esp Google goes to Google + Custom (the B2B vocabulary)",
    side: "b2b", S: [B.seg, B.ol, B.oldGc], esp: "Google", email: "x@gmail.com", want: [3] },
  { row: "put-back, held for the old SEGs now renamed Other SEGs, a Proofpoint campaign exists: the Proofpoint campaign",
    side: "b2b", S: [B.os, B.pp, B.ol, B.gc], esp: "Proofpoint", want: [12] },
  { row: "put-back, a gmail contact trimmed from the old B2C catch-all now renamed Other (Legacy), Gmail exists: Gmail",
    side: "b2c", S: [C.ot, C.gm, C.ol], email: "x@gmail.com", want: [22] },
  { row: "put-back, contacts of an archived old SEGs: a Proofpoint one goes to the Proofpoint campaign", side: "b2b",
    S: [B.ol, B.gc, B.pp], esp: "Proofpoint", want: [12] },
  { row: "... and a Mimecast one waits (no campaign of its own, no catch-all)", side: "b2b", S: [B.ol, B.gc, B.pp], esp: "Mimecast", want: [] },
  { row: "a batch that names a new campaign: a Google lead goes to Google + Custom, never into the gateway campaign",
    side: "b2b", S: [B.mc, B.gc], esp: "Google", want: [10] },
  { row: "the old B2C catch-all takes gmail and other only: with no Outlook campaign, a hotmail lead has none", side: "b2c",
    S: [C.gmo], email: "x@hotmail.com", want: [] },
  { row: "the old B2B SEGs takes the gateway buckets only: with no Google + Custom, a Google lead has none", side: "b2b",
    S: [B.seg, B.ol], esp: "Google", want: [] },
];
for (const r of WHERE) {
  eq(r.row, TWINS.map(([, m]) => ids(m.receivers(r.S, m.espBucket(r.esp, r.side, r.email), r.side))), [r.want, r.want]);
}
for (const [label, m] of TWINS) {
  const share = m.routingPlan([{ ...B.seg, status: "active" }, { ...B.pp, status: "paused" }], "b2b");
  eq(`${label}: the hold: covers are computed over the paused Proofpoint too, so the Active old SEGs alone never takes a Proofpoint lead`,
    share.entries.map((e) => [e.campaign.id, e.covers]), [[1, ["mimecast", "barracuda", "cisco", "other_segs"]], [12, ["proofpoint"]]]);
  eq(`${label}: a put-back keeps a bespoke campaign: its name names no bucket on either side`,
    SIDES.map((s) => m.suggestBucketFromName(B.bespoke.name, s)), [null, null]);
  eq(`${label}: the receivers are the caller's own objects`, m.receivers(FULL_B2B, "cisco", "b2b")[0] === B.ci, true);
  eq(`${label}: no receivers for a bucket of the other side, an old catch-all or junk`,
    [m.receivers(FULL_B2B, "gmail", "b2b"), m.receivers(FULL_B2C, "google_custom", "b2c"), m.receivers([B.seg], "seg", "b2b"),
      m.receivers(FULL_B2B, "x", "b2b")], [[], [], [], []]);
}

console.log("\nclashes, grouped by their receivers (§4)");
type Clash = { row: string; side: Side; S: Camp[]; clashes: Array<{ role: string; buckets: string[]; ids: number[] }>; left: number[] };
const CLASHES: Clash[] = [
  { row: "the 7 new B2B campaigns: no clash", side: "b2b", S: FULL_B2B, clashes: [], left: [] },
  { row: "the 3 new B2C campaigns: no clash", side: "b2c", S: FULL_B2C, clashes: [], left: [] },
  { row: "two Outlook campaigns on one install clash", side: "b2b", S: [B.ol, B.ol2, B.gc],
    clashes: [{ role: "outlook", buckets: ["outlook"], ids: [11, 17] }], left: [] },
  { row: "two Mimecast campaigns clash", side: "b2b", S: [B.mc, B.mc2], clashes: [{ role: "mimecast", buckets: ["mimecast"], ids: [13, 18] }], left: [] },
  { row: "an old and a new Google + Custom clash", side: "b2b", S: [B.oldGc, B.gc],
    clashes: [{ role: "google_custom", buckets: ["google_custom"], ids: [3, 10] }], left: [] },
  { row: "a bespoke campaign next to Google + Custom on B2B clashes", side: "b2b", S: [B.gc, B.bespoke],
    clashes: [{ role: "google_custom", buckets: ["google_custom"], ids: [10, 7] }], left: [] },
  { row: "an old B2C Others next to a new Other (Legacy) clashes", side: "b2c", S: [C.others, ...FULL_B2C],
    clashes: [{ role: "other", buckets: ["other"], ids: [25, 23] }], left: [] },
  { row: "two old SEGs and no gateway campaign: ONE clash over the five gateway buckets", side: "b2b", S: [B.seg, B.seg2, B.ol, B.gc],
    clashes: [{ role: "seg", buckets: ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"], ids: [1, 5] }], left: [] },
  { row: "two old SEGs next to a Mimecast campaign: one clash over the other four", side: "b2b", S: [B.seg, B.seg2, B.mc],
    clashes: [{ role: "seg", buckets: ["proofpoint", "barracuda", "cisco", "other_segs"], ids: [1, 5] }], left: [] },
  { row: "two old SEGs and two Mimecast campaigns: two clashes", side: "b2b", S: [B.seg, B.seg2, B.mc, B.mc2],
    clashes: [{ role: "seg", buckets: ["proofpoint", "barracuda", "cisco", "other_segs"], ids: [1, 5] },
      { role: "mimecast", buckets: ["mimecast"], ids: [13, 18] }], left: [] },
  { row: "B2C old Google + Custom and Gmail + Others, no Gmail or Other: one clash", side: "b2c", S: [C.oldGc, C.gmo, C.ol],
    clashes: [{ role: "default", buckets: ["gmail", "other"], ids: [24, 20] }], left: [] },
  { row: "... with a new Gmail: one clash over other", side: "b2c", S: [C.oldGc, C.gmo, C.ol, C.gm],
    clashes: [{ role: "default", buckets: ["other"], ids: [24, 20] }], left: [] },
  { row: "B2C old Google + Custom and a bespoke campaign: a clash of catch-alls", side: "b2c", S: [C.oldGc, C.bespoke, C.ol],
    clashes: [{ role: "default", buckets: ["gmail", "other"], ids: [24, 28] }], left: [] },
  { row: "an old SEGs next to all five gateway campaigns: no clash, it takes nothing (left out)", side: "b2b", S: [B.seg, ...FULL_B2B],
    clashes: [], left: [1] },
  { row: "the old B2C catch-all next to Gmail and Other (Legacy): no clash, it takes nothing (left out)", side: "b2c", S: [C.gmo, ...FULL_B2C],
    clashes: [], left: [20] },
  { row: "the old B2C catch-all next to Gmail: no clash, it keeps other", side: "b2c", S: [C.gmo, C.gm, C.ol], clashes: [], left: [] },
  { row: "SEGs and gateway names on a B2C install take nothing and never clash (D5)", side: "b2c", S: [C.seg, C.mc, ...FULL_B2C],
    clashes: [], left: [26, 27] },
];
for (const r of CLASHES) {
  const got = TWINS.map(([, m]) => {
    const p = m.routingPlan(r.S, r.side);
    return { clashes: p.clashes.map((c) => ({ role: c.role, buckets: c.buckets, ids: ids(c.campaigns) })), left: ids(p.entries.filter((e) => e.covers.length === 0).map((e) => e.campaign)) };
  });
  eq(r.row, got, [{ clashes: r.clashes, left: r.left }, { clashes: r.clashes, left: r.left }]);
}
for (const [label, m] of TWINS) {
  const plans = [m.routingPlan(FULL_B2B, "b2b"), m.routingPlan(FULL_B2C, "b2c")];
  eq(`${label}: the full 7 + 3 set: each campaign receives exactly its own bucket, nothing unreceived, 10 picked`,
    [plans.map((p) => p.entries.map((e) => [e.role, e.covers])), plans.map((p) => p.unreceived), plans.flatMap((p) => p.entries).filter((e) => e.covers.length > 0).length],
    [[T.LEAD_BUCKETS.b2b.map((b) => [b, [b]]), T.LEAD_BUCKETS.b2c.map((b) => [b, [b]])], [[], []], 10]);
  eq(`${label}: unreceived buckets are listed (the gaps of a renamed catch-all)`,
    [m.routingPlan([B.os, B.ol, B.gc], "b2b").unreceived, m.routingPlan([C.ol, C.ot], "b2c").unreceived, m.routingPlan([C.seg], "b2c").unreceived],
    [["proofpoint", "mimecast", "barracuda", "cisco"], ["gmail"], ["gmail", "outlook", "other"]]);
  eq(`${label}: an old catch-all alone covers its own buckets only (seg: the five gateways; B2C default: gmail and other)`,
    [m.routingPlan([B.seg], "b2b"), m.routingPlan([C.gmo], "b2c"), m.routingPlan([B.oldGc], "b2b")].map((p) => [p.entries[0].covers, p.unreceived]),
    [[["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"], ["google_custom", "outlook"]], [["gmail", "other"], ["outlook"]],
      [["google_custom"], ["outlook", "proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]]]);
  eq(`${label}: the plan keeps the side`, [m.routingPlan([], "b2b").side, m.routingPlan([], "b2c").side], ["b2b", "b2c"]);
  const message = (S: Camp[], side: Side, install: string) =>
    m.routingPlan(S, side).clashes.map((c) => `${c.campaigns.length} ${m.bucketLabel(c.role, side)} campaigns on ${install}`);
  eq(`${label}: a clash is named by its receivers' label, as autopick's message names it`,
    [message([B.seg, B.seg2], "b2b", "app.outboundhero.co"), message([B.ol, B.ol2], "b2b", "app.outboundhero.co"),
      message([B.gc, B.bespoke], "b2b", "app.outboundhero.co"), message([C.oldGc, C.gmo], "b2c", "personal.cleaningoutbound.com")],
    [["2 SEG campaigns on app.outboundhero.co"], ["2 Outlook campaigns on app.outboundhero.co"], ["2 Google + Custom campaigns on app.outboundhero.co"],
      ["2 old catch-all campaigns on personal.cleaningoutbound.com"]]);
}

// ── D. Junk ──────────────────────────────────────────────────────────────────

console.log("\nD. null and junk never throw");
const JUNK: unknown[] = [undefined, null, 0, 1, -1, NaN, Infinity, true, false, "", " ", ":", "@", "x@", "@gmail.com", "b2c", "TAG: Mimecast",
  {}, [], [null], [{}], JUNK_LIST, { name: 42, bucket: {} }, { name: null, bucket: "seg" }, Object.create(null), Symbol("junk"), () => 1,
  new Date(0), BigInt(10), "a".repeat(10_000), "(".repeat(5_000) + " client", "[".repeat(5_000) + " nurture", "\u0000", "İ"];
const NEW_FNS = ["espBucket", "suggestBucketFromName", "campaignLabel", "defaultBucket", "campaignRole", "receivers", "routingPlan",
  "isNewOnlyName", "bucketLabel"] as const;
const thrown: string[] = [];
let tries = 0;
for (const [label, m] of TWINS) {
  for (const fn of NEW_FNS) {
    for (const args of [...cross(JUNK), ...cross(JUNK, JUNK), ...cross(JUNK, ["b2b", "b2c", undefined], JUNK)]) {
      tries++;
      try { call(m, fn, args); } catch (e) { if (thrown.length < 5) thrown.push(`${label} ${fn}(${show(args).slice(0, 80)}): ${e}`); }
    }
  }
  // The legacy functions keep today's bodies: realistic junk only (a value String() refuses still throws there, as it did).
  for (const fn of ["legacyEspBucket", "legacyBucketFromName"] as const) {
    for (const v of [undefined, null, 0, NaN, true, "", {}, [], [null], { name: 1 }, new Date(0), "a".repeat(10_000)]) {
      tries++;
      try { call(m, fn, [v]); } catch (e) { if (thrown.length < 5) thrown.push(`${label} ${fn}(${show(v).slice(0, 80)}): ${e}`); }
    }
  }
}
eq(`no throw in ${tries} calls`, thrown, []);
for (const [label, m] of TWINS) {
  eq(`${label}: entries that are not campaigns are left out of a plan`, m.routingPlan(JUNK_LIST as Camp[], "b2b").entries.length,
    JUNK_LIST.filter((c) => c !== null && typeof c === "object").length);
}

// ── E. The source ────────────────────────────────────────────────────────────

console.log("\nE. the source: commit B");
// Commit B moves every writer to the new rules: the web stamp and autopick, the refill,
// the swap, the bounce re-push and the report. Outside the tests the legacy names are
// called only by the worker's reader of batches stamped before B, by the name audit
// (it prints today's role beside the new one) and by the send-to-Bison wizard, which
// nothing mounts and which is left as it is.
const LEGACY_FNS = ["legacyBucketFromName", "legacyEspBucket"];
const LEGACY_CALLERS = ["scripts/lib/push-side.mjs", "scripts/report-esp-routing.mjs", "src/components/exports/send-to-bison-wizard.tsx"];
const legacyCalls: string[] = [];
for (const file of [...walk("src"), ...walk("scripts")]) {
  if (/^scripts\/test-/.test(file) || LEGACY_CALLERS.includes(file)) continue;
  const text = read(file);
  if (!LEGACY_FNS.some((n) => text.includes(n))) continue;
  for (const c of callsIn(file, text)) if (LEGACY_FNS.includes(c.name)) legacyCalls.push(`${file}:${c.line} ${c.name}`);
}
eq("no writer calls the legacy names (only the worker's reader, the name audit and the unmounted wizard do)", legacyCalls, []);
const NEW_ROUTING = ["espBucket", "suggestBucketFromName", "campaignRole", "receivers", "routingPlan"];
const callsOf = (file: string) => callsIn(file).map((c) => c.name);
eq("the wizard is left on legacyBucketFromName, with none of the new routing functions",
  { legacy: callsOf("src/components/exports/send-to-bison-wizard.tsx").includes("legacyBucketFromName"),
    routing: NEW_ROUTING.filter((n) => callsOf("src/components/exports/send-to-bison-wizard.tsx").includes(n)) }, { legacy: true, routing: [] });
// The web writers' own rules: the stamp and autopick plan the routing with routingPlan.
const B_WEB: Array<[string, string[]]> = [
  ["src/lib/bison/push-stamp.ts", ["routingPlan", "suggestBucketFromName"]],
  ["src/lib/bison/campaign-autopick.ts", ["routingPlan", "bucketLabel"]],
];
for (const [file, uses] of B_WEB) eq(`${file}: calls ${uses.join(" and ")}`, uses.filter((n) => !callsOf(file).includes(n)), []);
// The web paths that stamp through stampCampaigns (push-stamp.ts) and nothing else.
const STAMPERS = ["src/app/api/bison/push-batch/route.ts", "src/lib/sharing/pick.ts", "src/lib/companies/promote-push.ts", "src/lib/client-runs/push.ts"];
for (const file of STAMPERS) {
  const names = callsOf(file);
  eq(`${file}: stamps through stampCampaigns only`, { stamps: names.includes("stampCampaigns"), routing: NEW_ROUTING.filter((n) => names.includes(n)) },
    { stamps: true, routing: [] });
}
const ROUTE = "src/app/api/bison/push-batch/route.ts";
eq("the push route stamps with the client's saved installs, and a push without a client tag with none",
  { tagged: read(ROUTE).includes("stampCampaigns(campaigns, tagRow)"), tagless: read(ROUTE).includes("stampCampaigns(campaigns, {})"),
    calls: callsOf(ROUTE).filter((n) => n === "stampCampaigns").length }, { tagged: true, tagless: true, calls: 2 });
const SIDED = ["espBucket", "suggestBucketFromName"];
const missingSide: string[] = [];
let sidedCalls = 0;
for (const file of [...walk("src"), ...walk("scripts")]) {
  const text = read(file);
  if (!SIDED.some((n) => text.includes(n))) continue;
  for (const c of callsIn(file, text)) {
    if (!SIDED.includes(c.name)) continue;
    sidedCalls++;
    if (c.args < 2) missingSide.push(`${file}:${c.line} ${c.name} with ${c.args} argument${c.args === 1 ? "" : "s"}`);
  }
}
eq("no call of the new espBucket or suggestBucketFromName in src/ or scripts/ leaves out the side", missingSide, []);
eq("... and the check read some", sidedCalls > 0, true);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
