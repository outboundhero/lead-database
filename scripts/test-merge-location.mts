// Unit checks for the city/state merge rule and the "is this an extra
// location?" judgement (src/lib/uploads/import-rows.ts: decidePlace, samePlace,
// isImportableEmail), the ESP labels of an import (normalizeEspLabel and the
// MX classifier, classifyMx), and the pure rules of the Cisco backfill
// (scripts/backfill-cisco-esp.mts). No database, no DNS. Run:
// npx tsx scripts/test-merge-location.mts
//
// The cases come from the 2026-09-18 review of the import engine, which found
// that filling city and state independently invents places that do not exist
// (Denver + a state that belonged to Lincoln, CA) and that the extra-location
// rule compared against the PRE-merge row (Orangevale stored twice).
import { decidePlace, samePlace, isImportableEmail, mergeTags, type ExistingPlace, type PlaceInput } from "../src/lib/uploads/import-rows";
import { normalizeRow, cleanCompanyName } from "../src/lib/uploads/normalize-row";
import { normalizeEspLabel } from "../src/lib/uploads/constants";
import { classifyMx } from "../src/lib/uploads/esp-lookup";
// scripts/backfill-cisco-esp.mts: an ES module's ".mjs" names its ".mts" source (TypeScript and tsx both read it so).
import * as BF from "./backfill-cisco-esp.mjs";

let failed = 0, passed = 0;
function eq(name: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
}
const ex = (city: string | null, state: string | null, code: string | null = null): ExistingPlace => ({ city, state, state_code: code });
const row = (city: string | null, stateText: string | null, stateCode: string | null = null): PlaceInput => ({ city, stateText, stateCode });
const pick = (d: ReturnType<typeof decidePlace>) => ({ city: d.city, state: d.state, extra: d.extra });

console.log("merge — the three rows from the review");
// farid: DB Denver|null, file Lincoln, California → Denver stays stateless, Lincoln is an extra
eq("city-only lead + other city/state: no fill, extra", pick(decidePlace(ex("Denver", null), row("Lincoln", "California", "CA"), "merge", [])), { city: null, state: null, extra: true });
// b.cassidy: DB null|California, file Orangevale, CA → Orangevale becomes primary, NOT also an extra
eq("state-only lead + city in that state: fill city, no extra", pick(decidePlace(ex(null, "California", "CA"), row("Orangevale", "California", "CA"), "merge", [])), { city: "Orangevale", state: null, extra: false });
// pamaro-style: same person twice in file, second at "Greater Sacramento Area" — judged in processChunk via samePlace against the post-merge primary
eq("samePlace: primary Sacramento/CA vs metro text", samePlace(row("Sacramento", "CA", "CA"), row(null, "Greater Sacramento Area")), false);

console.log("merge — fill rules");
eq("both blank: fill both", pick(decidePlace(ex(null, null), row("Dallas", "Texas", "TX"), "merge", [])), { city: "Dallas", state: "TX", extra: false });
eq("blank state, same city: fill state", pick(decidePlace(ex("Dallas", null), row("Dallas", "TX", "TX"), "merge", [])), { city: null, state: "TX", extra: false });
eq("blank state, city only in file: nothing", pick(decidePlace(ex("Dallas", null), row("Dallas", null), "merge", [])), { city: null, state: null, extra: false });
eq("blank state, state only in file: not filled (could be another city) → extra", pick(decidePlace(ex("Denver", null), row(null, "TX", "TX"), "merge", [])), { city: null, state: null, extra: true });
eq("state-only lead, other state: no fill, extra", pick(decidePlace(ex(null, "TX", "TX"), row("Lincoln", "CA", "CA"), "merge", [])), { city: null, state: null, extra: true });
eq("state-only lead, city with no state in file: fill city", pick(decidePlace(ex(null, "TX", "TX"), row("Dallas", null), "merge", [])), { city: "Dallas", state: null, extra: false });
eq("junk state 'local' + same city with real state: fill state", pick(decidePlace(ex("Denver", "local"), row("Denver", "Colorado", "CO"), "merge", [])), { city: null, state: "CO", extra: false });
eq("junk state 'local' + other city: keep, extra", pick(decidePlace(ex("Denver", "local"), row("Lincoln", "CA", "CA"), "merge", [])), { city: null, state: null, extra: true });
eq("placeholder city '--' counts as blank", pick(decidePlace(ex("--", "CA", "CA"), row("Orangevale", "CA", "CA"), "merge", [])), { city: "Orangevale", state: null, extra: false });
eq("full name vs code are the same state", pick(decidePlace(ex("Denver", "Colorado"), row("Denver", "CO", "CO"), "merge", [])), { city: null, state: null, extra: false });
eq("same city, conflicting codes (Portland OR vs ME): extra", pick(decidePlace(ex("Portland", "OR", "OR"), row("Portland", "Maine", "ME"), "merge", [])), { city: null, state: null, extra: true });
eq("same city, metro text in file: same place", pick(decidePlace(ex("Denver", "CO", "CO"), row("Denver", "Greater Denver Area"), "merge", [])), { city: null, state: null, extra: false });
eq("case/space-insensitive city", pick(decidePlace(ex("denver ", "CO", "CO"), row("Denver", "CO", "CO"), "merge", [])), { city: null, state: null, extra: false });
eq("row without a place: nothing", pick(decidePlace(ex("Denver", "CO", "CO"), row(null, null), "merge", [])), { city: null, state: null, extra: false });
eq("metro-only existing, same metro text: same", pick(decidePlace(ex(null, "Greater Chicago Area"), row(null, "greater chicago area"), "merge", [])), { city: null, state: null, extra: false });
eq("metro-only existing, other metro text: extra", pick(decidePlace(ex(null, "Greater Chicago Area"), row(null, "Greater Denver Area"), "merge", [])), { city: null, state: null, extra: true });

console.log("replace / skip");
eq("skip: nothing, never an extra", pick(decidePlace(ex("Denver", null), row("Lincoln", "CA", "CA"), "skip", [])), { city: null, state: null, extra: false });
eq("replace city+state chosen: primary becomes the row, no extra", pick(decidePlace(ex("Denver", "CO", "CO"), row("Lincoln", "California", "CA"), "replace", ["city", "state"])), { city: "Lincoln", state: "CA", extra: false });
eq("replace only city chosen: state stays CO → Lincoln/CO ≠ Lincoln/CA → extra", pick(decidePlace(ex("Denver", "CO", "CO"), row("Lincoln", "California", "CA"), "replace", ["city"])), { city: "Lincoln", state: null, extra: true });
eq("replace nothing location-related chosen: extra", pick(decidePlace(ex("Denver", "CO", "CO"), row("Lincoln", "California", "CA"), "replace", ["title"])), { city: null, state: null, extra: true });

console.log("metro spellings in the CITY column (the client's files)");
eq("'Greater Sacramento' is Sacramento", samePlace(row("Greater Sacramento", null), row("Sacramento", "CA", "CA")), true);
eq("'Sacramento Area' is Sacramento", samePlace(row("Sacramento Area", "California", "CA"), row("Sacramento", "CA", "CA")), true);
eq("'Greater Sacramento' next to primary Sacramento/CA: not an extra", pick(decidePlace(ex("Sacramento", "California", "CA"), row("Greater Sacramento", null), "merge", [])), { city: null, state: null, extra: false });
eq("'Dallas-Fort Worth Metroplex' is not Dallas (kept as extra)", samePlace(row("Dallas-Fort Worth Metroplex", "TX", "TX"), row("Dallas", "TX", "TX")), false);
eq("metro city with a conflicting code still splits", samePlace(row("Greater Portland", "OR", "OR"), row("Portland", "ME", "ME")), false);
eq("replace city+state chosen, row has city only: half a place is an extra, primary untouched", pick(decidePlace(ex("Denver", "CO", "CO"), row("Lincoln", null), "replace", ["city", "state"])), { city: null, state: null, extra: true });

console.log("normalizeRow: placeholders, company, esp, typed columns");
const H = ["city", "state", "email", "company", "esp", "bounced", "created", "sent", "conf"];
const M = { 0: "city", 1: "state", 2: "email", 3: "company", 4: "esp", 5: "is_bounced", 6: "created_at", 7: "emails_sent", 8: "category_confidence" };
const n1 = normalizeRow(["--", "N/A", "a@b.co", "| Acme | tagline", "Gsuite", "Yes", "2024-02-30T00:00:00Z", "99999999999", "85%"], H, M);
eq("'--' city dropped", n1.city, undefined);
eq("'N/A' state dropped", n1.state, undefined);
eq("company '| Acme | tagline' → Acme", n1.company, "Acme");
eq("esp 'Gsuite' → Google", n1.esp, "Google");
eq("is_bounced 'Yes' → true", n1.is_bounced, true);
eq("emails_sent beyond int4 dropped", n1.emails_sent, undefined);
eq("category_confidence '85%' → 0.85", n1.category_confidence, 0.85);
const n2 = normalizeRow(["Dallas", "Texas", "b@c.io", "Radoslovich | Shapiro, PC", "Fastmail", "maybe", "not a date", "12", "0.4"], H, M);
eq("state Texas → TX", n2.state, "TX");
eq("company keeps first part", n2.company, "Radoslovich");
eq("unknown esp dropped (MX fills it)", n2.esp, undefined);
eq("is_bounced 'maybe' dropped", n2.is_bounced, undefined);
eq("bad date dropped", n2.created_at, undefined);
eq("emails_sent 12", n2.emails_sent, 12);
eq("category_confidence 0.4", n2.category_confidence, 0.4);
eq("cleanCompanyName('|') → undefined", cleanCompanyName("|"), undefined);
for (const [e, want] of [["Office 365", "Microsoft"], ["gmail", "Google"], ["Proofpoint Essentials", "Proofpoint"], ["mimecast", "Mimecast"], ["other", "Custom"], ["Fastmail", null],
  // Cisco (TASK-5B Step 2): Cisco Secure Email, formerly IronPort, whose hosted MX hosts end in iphmx.com.
  ["Cisco", "Cisco"], ["cisco", "Cisco"], ["Cisco IronPort", "Cisco"], ["IronPort", "Cisco"], ["iphmx", "Cisco"], ["mx1.example-com.iphmx.com", "Cisco"],
  // "cisco" counts only as a whole word; the gateways still come before Microsoft and Google.
  ["San Francisco Mail", null], ["Cisco (Office 365)", "Cisco"], ["Mimecast + Cisco", "Mimecast"]] as const) {
  eq(`normalizeEspLabel(${JSON.stringify(e)})`, normalizeEspLabel(e), want);
}

console.log("classifyMx: an upload's MX lookup, by the domain's mail exchangers (esp-lookup.ts)");
for (const [hosts, want, why] of [
  [[], null, "no MX host: unknown, never a guess"],
  [["mx1.example-com.iphmx.com"], "Cisco", "an iphmx host is Cisco's hosted gateway"],
  [["mx2.example-com.iphmx.com", "mx1.example-com.iphmx.com"], "Cisco", "two iphmx hosts"],
  [["esa1.ironport.example.com"], "Cisco", "an IronPort host"],
  [["mx.cisco.example.com"], "Cisco", "\"cisco\" as a whole word"],
  [["example-com.mail.protection.outlook.com", "mx1.example-com.iphmx.com"], "Cisco", "a gateway is tested before Microsoft"],
  [["aspmx.l.google.com", "mx1.example-com.iphmx.com"], "Cisco", "a gateway is tested before Google"],
  [["us-smtp-inbound-1.mimecast.com", "mx1.example-com.iphmx.com"], "Mimecast", "the gateways keep their order: Mimecast before Cisco"],
  [["mx0a-0000.pphosted.com", "mx1.example-com.iphmx.com"], "Proofpoint", "Proofpoint before Cisco"],
  [["d0.ess.barracudanetworks.com", "mx1.example-com.iphmx.com"], "Barracuda", "Barracuda before Cisco"],
  [["mail.sanfrancisco-example.com"], "Custom", "\"cisco\" inside \"sanfrancisco\" is not Cisco"],
  [["example-com.mail.protection.outlook.com"], "Microsoft", "Microsoft unchanged"],
  [["aspmx.l.google.com"], "Google", "Google unchanged"],
  [["mx.zoho.com"], "Zoho", "Zoho unchanged"],
  [["mail.example.com"], "Custom", "a host that names nobody: Custom"],
] as const) {
  eq(`classifyMx(${JSON.stringify(hosts)}): ${why}`, classifyMx([...hosts]), want);
}

console.log("the Cisco backfill's pure rules (scripts/backfill-cisco-esp.mts; its lookups and its database are never reached here)");
eq("no options: a dry run", BF.parseArgs([]), { apply: false, fillNull: false, help: false });
eq("--apply, and --apply --fill-null", [BF.parseArgs(["--apply"]), BF.parseArgs(["--fill-null", "--apply"])],
  [{ apply: true, fillNull: false, help: false }, { apply: true, fillNull: true, help: false }]);
eq("-h and --help", [BF.parseArgs(["-h"]), BF.parseArgs(["--help"])].map((o) => "help" in o && o.help), [true, true]);
eq("refused: --fill-null without --apply, a value on a flag, unknown options and stray words",
  [BF.parseArgs(["--fill-null"]), BF.parseArgs(["--apply=yes"]), BF.parseArgs(["--tag=ABC"]), BF.parseArgs(["now"])].map((o) => ("error" in o ? o.error : null)),
  ["--fill-null writes only with --apply (a dry run always shows what it would write)", "--apply takes no value", "unknown option --tag=ABC", "unknown argument now"]);
eq("the write is the design's: 'Cisco' only, over NULL or 'Custom' only, by id",
  BF.WRITE_CISCO_SQL, "UPDATE leads SET esp = 'Cisco' WHERE id = ANY($1::uuid[]) AND (esp IS NULL OR esp = 'Custom')");
eq("--fill-null's write fills NULLs only", BF.WRITE_NULL_SQL, "UPDATE leads SET esp = $2 WHERE id = ANY($1::uuid[]) AND esp IS NULL");
eq("writes go in chunks of 5,000", BF.CHUNK, 5000);
const reads = [BF.scopePageSql(false), BF.scopePageSql(true), BF.AFFECTED_CLIENTS_SQL, BF.OPEN_ROUTED_SQL, BF.CLIENT_COUNTS_SQL, BF.LEAD_TOTALS_SQL];
eq("every other statement only reads", reads.filter((s) => /\b(UPDATE|INSERT|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/i.test(s)).length, 0);
eq("the scope: esp NULL or 'Custom', an email, a domain that is not freemail (the emailSide split), by id",
  ["(l.esp IS NULL OR l.esp = 'Custom')", "l.email IS NOT NULL AND l.email <> ''",
    "split_part(lower(l.email), '@', 2) NOT IN (SELECT domain FROM freemail_domains)", "ORDER BY l.id"].filter((p) => !BF.scopePageSql(true).includes(p)), []);
eq("the scope's first page has no id to start after; the later ones start after the last id read",
  [/\$2/.test(BF.scopePageSql(false)), BF.scopePageSql(true).includes("l.id > $1::uuid"), BF.scopePageSql(true).includes("LIMIT $2")], [false, true, true]);
eq("the precondition reads the open batches that carry a bucket or a routing stamp, of any source",
  ["b.status IN ('pending', 'scoring', 'gathering', 'processing')", "c ? 'bucket' OR c ? 'routing'", "p.status IN ('pending', 'pushing')",
    "coalesce(b.selected_ids, '{}'::uuid[]) && $1::uuid[]"].filter((p) => !BF.OPEN_ROUTED_SQL.includes(p)), []);
eq("lookupDomain: trimmed and lower case; null for no domain",
  [" Example.COM ", "example.com", "localhost", "", null, "exa mple.com", ".com", "example."].map(BF.lookupDomain),
  ["example.com", "example.com", null, null, null, null, null, null]);
eq("ciscoMxWord: iphmx before ironport before cisco; null for none",
  [["mx1.x.iphmx.com", "esa.ironport.example"], ["esa.ironport.example"], ["mx.cisco.example"], ["mail.sanfrancisco.example"], []].map((h) => BF.ciscoMxWord(h)),
  ["iphmx", "ironport", "cisco", null, null]);
eq("chunks: pieces of at most the size, in order", [BF.chunks([1, 2, 3, 4, 5], 2), BF.chunks([], 2), BF.chunks(Array.from({ length: 10_001 }, (_, i) => i)).map((c) => c.length)],
  [[[1, 2], [3, 4], [5]], [], [5000, 5000, 1]]);

// A tally over two pages: each domain counted once under its label, Cisco leads kept for the
// write, NULLs with other labels kept only with --fill-null, unresolved and no-domain leads apart.
const labels = new Map<string, string | null>([["cisco-one.example.com", "Cisco"], ["google-one.example.com", "Google"], ["gone.example.com", null], ["custom-one.example.com", "Custom"]]);
const page1 = [
  { id: "L1", domain: "cisco-one.example.com", is_null: true }, { id: "L2", domain: " Cisco-One.example.com ", is_null: false },
  { id: "L3", domain: "google-one.example.com", is_null: true }, { id: "L4", domain: "google-one.example.com", is_null: false },
];
const page2 = [
  { id: "L5", domain: "cisco-one.example.com", is_null: true }, { id: "L6", domain: "gone.example.com", is_null: true },
  { id: "L7", domain: "nodot", is_null: true }, { id: "L8", domain: "custom-one.example.com", is_null: true },
];
for (const fillNull of [false, true]) {
  const tally = BF.emptyTally();
  const seen = new Set<string>();
  BF.tallyPage(tally, page1, labels, seen, { fillNull });
  BF.tallyPage(tally, page2, labels, seen, { fillNull });
  eq(`a tally${fillNull ? " with --fill-null" : ""}: leads, NULL / Custom, domains once each, no-domain leads`,
    [tally.leads, tally.nulls, tally.customs, tally.domains, tally.noDomain], [8, 6, 2, 4, 1]);
  eq(`a tally${fillNull ? " with --fill-null" : ""}: per label, domains and leads (NULL / Custom)`,
    Object.fromEntries([...tally.byLabel].map(([l, c]) => [l, [c.domains, c.leads, c.nulls, c.customs]])),
    { Cisco: [1, 3, 2, 1], Google: [1, 2, 1, 1], unresolved: [1, 2, 2, 0], Custom: [1, 1, 1, 0] });
  eq(`a tally${fillNull ? " with --fill-null" : ""}: the Cisco leads (NULL and Custom) and domains`, [tally.cisco, tally.ciscoDomains], [["L1", "L2", "L5"], ["cisco-one.example.com"]]);
  eq(`a tally${fillNull ? " with --fill-null" : ""}: NULLs with another label ${fillNull ? "are kept for --fill-null (never a Custom one, never an unresolved one)" : "are not kept"}`,
    Object.fromEntries(tally.fill), fillNull ? { Google: ["L3"], Custom: ["L8"] } : {});
  eq(`a tally${fillNull ? " with --fill-null" : ""}: the order labels are shown in (Cisco first, unresolved last)`, BF.labelOrder(tally.byLabel), ["Cisco", "Google", "Custom", "unresolved"]);
}

// The precondition: which open routed batches stop an --apply.
const batch = (over: Partial<BF.OpenBatch>): BF.OpenBatch => ({
  id: "b", status: "processing", client_tag: null, source: "", ungathered: false, open_items: false, holds_lead: false, lists_lead: false, ...over,
});
const affected = new Set(["ABC"]);
const blocking = BF.blockingBatches([
  batch({ id: "holds", client_tag: "QQQ", source: "refill", open_items: true, holds_lead: true }),
  batch({ id: "lists", status: "pending", ungathered: true, lists_lead: true }),
  batch({ id: "abc-items", client_tag: "abc", source: "promote", open_items: true }),
  batch({ id: "abc-ungathered", client_tag: "ABC", status: "scoring", ungathered: true }),
  batch({ id: "abc-idle", client_tag: "ABC", status: "processing" }),
  batch({ id: "other-client", client_tag: "QQQ", source: "share", open_items: true }),
  batch({ id: "no-client-items", open_items: true }),
], affected);
eq("blocking: a batch holding or listing a changing lead (any client), and an affected client's batch with open items or ids not gathered",
  blocking.map((b) => [b.id, b.why]), [
    ["holds", "a lead that changes is in one of its pending or pushing items"],
    ["lists", "a lead that changes is among the ids it has not gathered yet"],
    ["abc-items", "its client's leads change and it has pending or pushing items"],
    ["abc-ungathered", "its client's leads change and it has not finished gathering"],
  ]);
eq("the blocking batches print as counts, by client, source, status and why (no batch ids), in text order", BF.blockingLines(blocking), [
  "1 batch (ABC, export, scoring: its client's leads change and it has not finished gathering)",
  "1 batch (ABC, promote, processing: its client's leads change and it has pending or pushing items)",
  "1 batch (QQQ, refill, processing: a lead that changes is in one of its pending or pushing items)",
  "1 batch (no client, export, pending: a lead that changes is among the ids it has not gathered yet)",
]);

// The report: counts only, never an address, a domain or a lead id.
const tally = BF.emptyTally();
BF.tallyPage(tally, [...page1, ...page2], labels, new Set());
const summary = BF.renderSummary({
  apply: false, fillNull: false, tally, words: new Map([["iphmx", 1]]), clients: [{ tag: "ABC", sent: 2, not_sent: 1 }],
  totals: { leads: 3, never_sent: 1, no_client_tag: 0 }, blocking, checkedBatches: 7,
});
eq("the report never prints a domain, an address or a lead id", ["example.com", "@", "L1", "L5", "nodot"].filter((s) => summary.includes(s)), []);
const squash = (s: string) => s.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
eq("the report's lines", [
  "Cisco ESP backfill (TASK-5B Step 2): a dry run, nothing written",
  "leads 8 (NULL 6, Custom 2)",
  "Cisco 1 domain, 3 leads: 2 / 1 <- written by --apply",
  "unresolved 1 domain, 2 leads: 2 / 0 (left as they are)",
  "CISCO: 3 leads to write, on 1 domain",
  "domains by the word of their MX iphmx 1, ironport 0, cisco 0, none on a second lookup 0",
  "ABC 2 / 1",
  "refused: 4 batches would be changed under; wait for them to finish",
].filter((l) => !squash(summary).includes(l)), []);
eq("with nothing blocking, the dry run says an --apply could go ahead", squash(BF.renderSummary({
  apply: false, fillNull: false, tally: BF.emptyTally(), words: new Map(), clients: [], totals: { leads: 0, never_sent: 0, no_client_tag: 0 }, blocking: [], checkedBatches: 0,
})).includes("holds: an --apply could go ahead now"), true);

console.log("tags union (JS twin of fn_merge_tags)");
eq("Outlook,JPC + JPDET", mergeTags("Outlook,JPC", "JPDET"), "Outlook,JPC,JPDET");
eq("already present (case-insensitive, first spelling kept)", mergeTags("Outlook,JPDET", "jpdet"), "Outlook,JPDET");
eq("null + ' JPDET '", mergeTags(null, " JPDET "), "JPDET");
eq("Google + null", mergeTags("Google", null), "Google");
eq("blanks dropped", mergeTags(" , ,", ""), null);

console.log("importable emails");
for (const [e, want] of [["a@b.co", true], ["N/A", false], ["--", false], ["", false], ["none", false], ["bob", false], ["bob@bob", false], ["a b@c.com", false], ["first.last@sub.example.co.uk", true]] as const) {
  eq(`isImportableEmail(${JSON.stringify(e)})`, isImportableEmail(e), want);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
