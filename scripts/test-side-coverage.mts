// Export popup: the warning that a push will not reach one of the client's
// two installs (src/lib/bison/side-coverage.ts).
//
//   npx tsx scripts/test-side-coverage.mts
//
// Pure; no database, no Bison.
import { sideCoverage } from "../src/lib/bison/side-coverage";

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
};

const OH = "app.outboundhero.co", CO = "personal.cleaningoutbound.com", FR = "app.facilityreach.com";
const group1 = { b2b_instance: OH, b2c_instance: CO };
let n = 0;
const camp = (name: string, instance_url: string, status = "active") => ({ id: ++n, name, instance_url, status });

// The 2026-12-12 case: every B2B main archived, the B2C set live and ticked.
const abcB2b = [
  camp("ABC: Google + Custom (Cleaning Client)", OH, "archived"),
  camp("ABC: Outlook (Cleaning Client)", OH, "archived"),
  camp("ABC: SEGs (Cleaning Client)", OH, "archived"),
];
const abcNurture = camp("ABC: Outlook [Nurture] (Cleaning Client)", OH, "active");
const abcB2c = [
  camp("ABC: Google + Custom (Cleaning Client)", CO, "active"),
  camp("ABC: Outlook (Cleaning Client)", CO, "completed"),
  camp("ABC: SEGs (Cleaning Client)", CO, "draft"),
];
const other = camp("ABCD: Google + Custom (Cleaning Client)", OH, "active"); // another client's
const all = [...abcB2b, abcNurture, ...abcB2c, other];

console.log("every B2B main archived, the B2C set ticked");
{
  const r = sideCoverage(all, "ABC", group1, abcB2c);
  eq("counts per side (nurture and other clients left out)", r.sides.map((s) => [s.side, s.live, s.archived, s.ticked]),
    [["b2b", 0, 3, 0], ["b2c", 3, 0, 3]]);
  eq("one warning, naming the install and the archived count", r.warnings,
    [`ABC has no live campaign on its B2B install, ${OH} (3 archived in Bison). Its business-email leads will be skipped until one is restored or created there.`]);
}

console.log("\nboth sides live");
{
  const b2bLive = [camp("ABC: Google + Custom (Cleaning Client)", OH, "active"), camp("ABC: Outlook (Cleaning Client)", OH, "queued")];
  eq("both ticked: no warning", sideCoverage([...b2bLive, ...abcB2c], "ABC", group1, [...b2bLive, ...abcB2c]).warnings, []);
  eq("B2B live but none ticked: says so, without blaming Bison", sideCoverage([...b2bLive, ...abcB2c], "ABC", group1, abcB2c).warnings,
    [`No campaign on ABC's B2B install (${OH}) is ticked, so its business-email leads will be skipped.`]);
  eq("only B2B ticked: the B2C side is named", sideCoverage([...b2bLive, ...abcB2c], "ABC", group1, b2bLive).warnings,
    [`No campaign on ABC's B2C install (${CO}) is ticked, so its personal-email leads will be skipped.`]);
}

console.log("\nno warning where there is nothing to say");
eq("nothing ticked (the ordinary pick-a-campaign state)", sideCoverage(all, "ABC", group1, []).warnings, []);
eq("only archived ticked (dropped at confirm, which says so itself)", sideCoverage(all, "ABC", group1, abcB2b).warnings, []);
eq("client with one install saved", sideCoverage(all, "ABC", { b2b_instance: null, b2c_instance: CO }, abcB2c).warnings, []);
eq("client with no installs known", sideCoverage(all, "ABC", undefined, abcB2c).warnings, []);
eq("no client tag", sideCoverage(all, " ", group1, abcB2c).warnings, []);

console.log("\ninstall spelling");
eq("saved installs with https:// and a path still match",
  sideCoverage(all, "ABC", { b2b_instance: `https://${OH}/`, b2c_instance: CO.toUpperCase() }, abcB2c).sides.map((s) => s.install),
  [OH, CO]);
eq("a ticked campaign on a third install counts for neither side",
  sideCoverage(all, "ABC", group1, [camp("ABC: Google + Custom (Cleaning Client)", FR)]).sides.map((s) => s.ticked), [0, 0]);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
