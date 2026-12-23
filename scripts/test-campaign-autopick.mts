// Export popup: which of a client's campaigns are ticked for the operator, and
// the routing stamp a push of them carries (TASK-5B Step 2, the per-provider
// buckets: the autopick rule of the design's §4 and the stamp of its §2).
//
//   npx tsx scripts/test-campaign-autopick.mts
//
// Pure; no database, no Bison. The last part runs the stamped batches through
// the push worker's own routing reader (scripts/lib/push-side.mjs), as it
// would read them.
import {
  autoPickCampaigns, clientMainCampaigns, INSTALL_GROUP, INSTALL_SIDE, isClientCampaign, LEFT_WHY, leftOutText,
  type AutoPick, type AutoPickLeft, type PickableCampaign,
} from "../src/lib/bison/campaign-autopick";
import { checkPushCampaigns, MAX_CAMPAIGNS } from "../src/lib/bison/push-batch-core";
import { stampCampaigns, type SavedInstalls, type ShadowCampaign, type StampableCampaign } from "../src/lib/bison/push-stamp";
import { BISON_GROUPS, installRole } from "./lib/bison-groups.mjs";
import { campaignsForLead, routeLead } from "./lib/push-side.mjs";

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
};

const OH = "app.outboundhero.co", CO = "personal.cleaningoutbound.com";
const FR = "app.facilityreach.com", OC = "personal.outboundclean.com";
let n = 0;
type Camp = { id: number; name: string; instance_url: string; status: string };
const camp = (name: string, instance_url: string, status = "draft"): Camp => ({ id: ++n, name, instance_url, status });
// The screenshot that asked for this: one client's six drafts, three per install.
const sixDrafts = [
  camp("ZZT9: SEGs (Cleaning Client)", CO), camp("ZZT9: Outlook (Cleaning Client)", CO),
  camp("ZZT9: Google + Custom (Cleaning Client)", CO),
  camp("ZZT9: SEGs (Cleaning Client)", OH), camp("ZZT9: Outlook (Cleaning Client)", OH),
  camp("ZZT9: Google + Custom (Cleaning Client)", OH),
];
// Its B2C "SEGs" takes no lead (no B2C lead has a gateway bucket), so the pick is the other five.
const sixDraftsFive = sixDrafts.slice(1).map((c) => c.id);
// The same old set for a made-up client, for the newer checks.
const tagOld = [
  camp("TAG: SEGs (Cleaning Client)", CO), camp("TAG: Outlook (Cleaning Client)", CO), camp("TAG: Google + Custom (Cleaning Client)", CO),
  camp("TAG: SEGs (Cleaning Client)", OH), camp("TAG: Outlook (Cleaning Client)", OH), camp("TAG: Google + Custom (Cleaning Client)", OH),
];
const ids = (r: { picked: { id: number | string }[] }) => r.picked.map((c) => c.id);
const lefts = (r: AutoPick<Camp>) => r.left.map((l) => [l.campaign.id, l.why]);
const group1 = { b2b_instance: OH, b2c_instance: CO };
/** The list with one campaign renamed in Bison: the same id, a new name. */
const renamed = (list: Camp[], id: number, name: string) => list.map((c) => (c.id === id ? { ...c, name } : c));

console.log("install groups and sides");
eq("the browser group copy matches scripts/lib/bison-groups.mjs", INSTALL_GROUP,
  Object.fromEntries(Object.entries(BISON_GROUPS).flatMap(([g, p]) => [[p.b2b, Number(g)], [p.b2c, Number(g)]])));
eq("the browser side copy matches scripts/lib/bison-groups.mjs (installRole)", INSTALL_SIDE,
  Object.fromEntries(Object.values(BISON_GROUPS).flatMap((p) => [p.b2b, p.b2c]).map((d) => [d, installRole(d)?.side])));

console.log("whose campaign it is");
eq("TAG: is the client's", isClientCampaign("ZZT9: SEGs (Cleaning Client)", "ZZT9"), true);
eq("case and spaces before the colon ignored", isClientCampaign("  zzt9 : Outlook", "ZZT9"), true);
eq("JPC does not take JPCA's", isClientCampaign("JPCA: SEGs (Cleaning Client)", "JPC"), false);
eq("JPC does not take JPC&A's", isClientCampaign("JPC&A: SEGs (Cleaning Client)", "JPC"), false);
eq("SI does not take SINY-OS's", isClientCampaign("SINY-OS: Outlook", "SI"), false);
eq("tag with & and - matches itself", isClientCampaign("JPC&A: Outlook", "JPC&A") && isClientCampaign("SINY-OS: SEGs", "SINY-OS"), true);
eq("a tag's regex characters are literal", isClientCampaign("JPCXA: Outlook", "JPC.A"), false);
eq("no colon is not the convention", isClientCampaign("ZZT9 SEGs", "ZZT9"), false);
eq("empty tag matches nothing", isClientCampaign(": SEGs", ""), false);
const mainsOf = [camp("ABC: Outlook", OH, "active"), camp("ABC: Mimecast", OH, "paused"), camp("ABC: Gmail", CO, "completed"),
  camp("ABC: Other (Legacy)", CO, "stopped"), camp("ABC: Proofpoint", FR, "draft"), camp("ABC: SEGs", OH, "archived"),
  camp("ABC: Outlook [Nurture 1]", OH, "active"), camp("ABCD: Outlook", OH, "active")];
eq("clientMainCampaigns: the client's, not Nurture, not archived; paused, completed and stopped count, on any install",
  clientMainCampaigns(mainsOf, "ABC").map((c) => c.id), mainsOf.slice(0, 5).map((c) => c.id));

console.log("ticks every campaign that takes a lead");
eq("ZZT9, installs saved: the five that take a lead", ids(autoPickCampaigns(sixDrafts, "ZZT9", group1)), sixDraftsFive);
eq("... its B2C SEGs is left out, and says why", lefts(autoPickCampaigns(sixDrafts, "ZZT9", group1)), [[sixDrafts[0].id, LEFT_WHY.noLeadOnB2c]]);
eq("ZZT9, no installs saved (one group): the same five", ids(autoPickCampaigns(sixDrafts, "ZZT9", null)), sixDraftsFive);
eq("blocked is null when picked", autoPickCampaigns(sixDrafts, "ZZT9", group1).blocked, null);
eq("other clients' campaigns in the list are left alone",
  ids(autoPickCampaigns([...sixDrafts, camp("ZZT9X: SEGs", OH), camp("BCS: Outlook", OH)], "ZZT9", group1)),
  sixDraftsFive);
const jpc = [camp("JPC: Outlook", OH), camp("JPCA: Outlook", OH), camp("JPCNJ: Outlook", OH), camp("JPC&A: Outlook", OH)];
eq("JPC gets only JPC's", ids(autoPickCampaigns(jpc, "JPC", group1)), [jpc[0].id]);

console.log("never Nurture, never archived");
const withNurture = [...sixDrafts, camp("ZZT9: Nurture", OH, "active"), camp("ZZT9: Outlook (old)", OH, "archived")];
eq("nurture and archived skipped, the five ticked", ids(autoPickCampaigns(withNurture, "ZZT9", group1)), sixDraftsFive);
eq("... and neither is named as left out", lefts(autoPickCampaigns(withNurture, "ZZT9", group1)), [[sixDrafts[0].id, LEFT_WHY.noLeadOnB2c]]);
eq("only nurture/archived: nothing", autoPickCampaigns([camp("X: Nurture", OH), camp("X: SEGs", OH, "archived")], "X", group1).blocked,
  'no campaign is named "X: …"');
eq("no campaigns at all: nothing", autoPickCampaigns([], "X", group1).picked.length, 0);

console.log("installs");
const moved = [...sixDrafts, camp("ZZT9: SEGs (Cleaning Client)", FR, "paused")];
eq("saved installs: a campaign on another group's install is not ticked",
  ids(autoPickCampaigns(moved, "ZZT9", group1)), sixDraftsFive);
eq("no saved installs and two groups: nothing", autoPickCampaigns(moved, "ZZT9", null).blocked,
  "ZZT9's campaigns are not all on one Bison group's installs");
const qBoth = [camp("Q: SEGs", FR), camp("Q: SEGs", OC)];
eq("no saved installs, group 2 only: the B2B SEGs (the B2C one takes no lead)", ids(autoPickCampaigns(qBoth, "Q", {})), [qBoth[0].id]);
eq("... the B2C SEGs is left out", lefts(autoPickCampaigns(qBoth, "Q", {})), [[qBoth[1].id, LEFT_WHY.noLeadOnB2c]]);
eq("an install in no group, nothing saved: nothing", autoPickCampaigns([camp("Q: SEGs", "other.example")], "Q", null).picked.length, 0);
eq("saved installs but none of its campaigns there: nothing",
  autoPickCampaigns([camp("Q: SEGs", FR)], "Q", group1).blocked,
  `none of Q's campaigns are on its installs (${OH}, ${CO})`);
eq("installs compared as domains (scheme, case, slash)",
  autoPickCampaigns([camp("Q: SEGs", OH)], "Q", { b2b_instance: "https://APP.outboundhero.co/", b2c_instance: null }).picked.length, 1);
eq("the saved installs give the sides: the same SEGs on a B2C install saved as the client's B2B install is ticked",
  autoPickCampaigns([camp("Q: SEGs", CO)], "Q", { b2b_instance: CO, b2c_instance: null }).picked.length, 1);

console.log("one receiver per install and lead bucket");
const twoSets = [...sixDrafts, camp("ZZT9: Outlook (Cleaning Client) v2", OH, "active")];
eq("two Outlook campaigns on one install: nothing", autoPickCampaigns(twoSets, "ZZT9", group1).blocked,
  `2 Outlook campaigns on ${OH}, so tick the ones to use`);
eq("... and nothing is named as left out on a clash", autoPickCampaigns(twoSets, "ZZT9", group1).left, []);
eq("same name on two installs is not a clash", autoPickCampaigns(sixDrafts, "ZZT9", group1).picked.length, 5);
const bespoke = [camp("JMCC: Google + Custom", OH), camp("JMCC: Golf Tournament Ask", OH)];
eq("a bucket-less campaign counts as Google + Custom on B2B", autoPickCampaigns(bespoke, "JMCC", group1).blocked,
  `2 Google + Custom campaigns on ${OH}, so tick the ones to use`);
eq("one bespoke campaign per install is fine", autoPickCampaigns([camp("SSP: Deans", OH), camp("SSP: Deans", CO)], "SSP", group1).picked.length, 2);
eq("two SEGs on a B2C install take no lead, so they never clash: the one clash is the Outlook pair",
  autoPickCampaigns([...twoSets, camp("ZZT9: SEGs 2", CO)], "ZZT9", group1).blocked,
  `2 Outlook campaigns on ${OH}, so tick the ones to use`);
const twoPairs = [camp("QQQ: Outlook", OH), camp("QQQ: Outlook v2", OH), camp("QQQ: Mimecast", OH), camp("QQQ: Mimecast (2)", OH, "paused")];
eq("several clashes are counted", autoPickCampaigns(twoPairs, "QQQ", group1).blocked,
  `2 Outlook campaigns on ${OH} (and 1 more like it), so tick the ones to use`);

console.log("true duplicates still clash: paused, completed and stopped campaigns count, archived ones do not");
const dup = (a: Camp, b: Camp) => autoPickCampaigns([camp("ZZT1: Google + Custom", OH), a, b], "ZZT1", group1).blocked;
eq("two Outlook, one of them paused", dup(camp("ZZT1: Outlook", OH, "active"), camp("ZZT1: Outlook (March)", OH, "paused")),
  `2 Outlook campaigns on ${OH}, so tick the ones to use`);
eq("two Mimecast, one of them completed", dup(camp("ZZT1: Mimecast", OH), camp("ZZT1: Mimecast (2)", OH, "completed")),
  `2 Mimecast campaigns on ${OH}, so tick the ones to use`);
eq("an old and a new Google + Custom, the old one stopped",
  autoPickCampaigns([camp("ZZT1: Google + Custom", OH, "stopped"), camp("ZZT1: Google + Custom (Cleaning Client) v2", OH)], "ZZT1", group1).blocked,
  `2 Google + Custom campaigns on ${OH}, so tick the ones to use`);
eq("an old B2C Others (paused) and a new Other (Legacy)",
  autoPickCampaigns([camp("ZZT1: Others", CO, "paused"), camp("ZZT1: Other (Legacy) (Cleaning Client)", CO)], "ZZT1", group1).blocked,
  `2 Other (Legacy) campaigns on ${CO}, so tick the ones to use`);
eq("an archived duplicate does not clash", ids(autoPickCampaigns([camp("ZZT1: Outlook", OH, "archived"), camp("ZZT1: Outlook (2)", OH)], "ZZT1", group1)).length, 1);
const twoSegs = [camp("ZZT1: SEGs (Cleaning Client)", OH), camp("ZZT1: SEGs (Cleaning Client) v2", OH), camp("ZZT1: Outlook", OH), camp("ZZT1: Google + Custom", OH)];
eq("two old SEGs with no gateway campaign: ONE clash, not one per gateway bucket", autoPickCampaigns(twoSegs, "ZZT1", group1).blocked,
  `2 SEG campaigns on ${OH}, so tick the ones to use`);
eq("... still one next to a Mimecast campaign (they share the other four)",
  autoPickCampaigns([...twoSegs, camp("ZZT1: Mimecast", OH)], "ZZT1", group1).blocked, `2 SEG campaigns on ${OH}, so tick the ones to use`);
eq("two old B2C catch-alls with no Gmail or Other (Legacy) campaign clash",
  autoPickCampaigns([camp("ZZT1: Google + Custom", CO), camp("ZZT1: Gmail + Others", CO), camp("ZZT1: Outlook", CO)], "ZZT1", group1).blocked,
  `2 old catch-all campaigns on ${CO}, so tick the ones to use`);
eq("... and so do an old B2C catch-all and a bespoke campaign",
  autoPickCampaigns([camp("ZZT1: Google + Custom", CO), camp("ZZT1: Spring Event Ask", CO)], "ZZT1", group1).blocked,
  `2 old catch-all campaigns on ${CO}, so tick the ones to use`);

console.log("the per-provider set: 7 B2B and 3 B2C campaigns");
const fullSet = (tag: string) => [
  camp(`${tag}: Google + Custom (Cleaning Client)`, OH), camp(`${tag}: Outlook (Cleaning Client)`, OH),
  camp(`${tag}: Proofpoint (Cleaning Client)`, OH), camp(`${tag}: Mimecast (Cleaning Client)`, OH),
  camp(`${tag}: Barracuda (Cleaning Client)`, OH), camp(`${tag}: Cisco (Cleaning Client)`, OH),
  camp(`${tag}: Other SEGs (Cleaning Client)`, OH),
  camp(`${tag}: Gmail (Cleaning Client)`, CO), camp(`${tag}: Outlook (Cleaning Client)`, CO),
  camp(`${tag}: Other (Legacy) (Cleaning Client)`, CO),
];
const full = fullSet("TAG");
const fullPick = autoPickCampaigns(full, "TAG", group1);
eq("the full set picks all 10, no clash, nothing left", [ids(fullPick), fullPick.blocked, fullPick.left], [full.map((c) => c.id), null, []]);
eq("... which is MAX_CAMPAIGNS", fullPick.picked.length, MAX_CAMPAIGNS);
const deadSeg = camp("TAG: SEGs (Cleaning Client)", CO);
const shadowedSeg = camp("TAG: SEGs (Cleaning Client)", OH, "active");
const shadowedGc = camp("TAG: Google + Custom (Cleaning Client)", CO, "active");
const fullPlus = autoPickCampaigns([...full, deadSeg, shadowedSeg, shadowedGc], "TAG", group1);
eq("dead and shadowed campaigns are left out with why: still 10 picked", ids(fullPlus), full.map((c) => c.id));
eq("... the B2C SEGs takes no lead; the old SEGs and the old B2C catch-all have campaigns of their own for every lead",
  fullPlus.left.map((l) => [l.campaign.id, l.why]),
  [[deadSeg.id, LEFT_WHY.noLeadOnB2c], [shadowedSeg.id, LEFT_WHY.shadowed], [shadowedGc.id, LEFT_WHY.shadowed]]);
eq("a gateway name on a B2C install takes no lead either (D5), and never clashes",
  lefts(autoPickCampaigns([...full, camp("TAG: Mimecast (Cleaning Client)", CO), camp("TAG: Mimecast (Cleaning Client) v2", CO)], "TAG", group1))
    .map(([, why]) => why), [LEFT_WHY.noLeadOnB2c, LEFT_WHY.noLeadOnB2c]);
eq("the old B2C catch-all next to a new Gmail: no clash, it keeps the other leads (the other direction of the B2C change)",
  ids(autoPickCampaigns([camp("TAG: Google + Custom", CO), camp("TAG: Gmail (Cleaning Client)", CO), camp("TAG: Outlook", CO)], "TAG", group1)).length, 3);
eq("an old SEGs next to new gateway campaigns: no clash, it keeps the gateways that have none",
  ids(autoPickCampaigns([camp("TAG: SEGs", OH), camp("TAG: Mimecast (Cleaning Client)", OH), camp("TAG: Outlook", OH)], "TAG", group1)).length, 3);

console.log("the changeover, B2B, in Reply Router's order: the four gateway drafts first, then SEGs renamed Other SEGs");
const b2bOld = [camp("ABC: Google + Custom (Cleaning Client)", OH, "active"), camp("ABC: Outlook (Cleaning Client)", OH, "active"),
  camp("ABC: SEGs (Cleaning Client)", OH, "active")];
const oldSegId = b2bOld[2].id;
const gateways = ["Proofpoint", "Mimecast", "Barracuda", "Cisco"].map((g) => camp(`ABC: ${g} (Cleaning Client)`, OH, "draft"));
const b2bSteps: Array<[string, Camp[], number]> = [
  ["before: Google + Custom, Outlook, SEGs", b2bOld, 3],
  ["two of the four drafts made (Proofpoint, Mimecast): the old SEGs keeps the other gateways", [...b2bOld, ...gateways.slice(0, 2)], 5],
  ["the four drafts made: old SEGs + Proofpoint + Mimecast + Barracuda + Cisco, the old SEGs keeps Other SEGs", [...b2bOld, ...gateways], 7],
  ["SEGs renamed Other SEGs: the seven", renamed([...b2bOld, ...gateways], oldSegId, "ABC: Other SEGs (Cleaning Client)"), 7],
];
for (const [step, list, want] of b2bSteps) {
  const r = autoPickCampaigns(list, "ABC", group1);
  eq(`${step}: picks ${want}, no clash, nothing left`, [r.picked.length, r.blocked, r.left.length], [want, null, 0]);
}
eq("the wrong order (SEGs renamed Other SEGs before any gateway draft): still no clash, 3 picked; the gap shows in the stamp below",
  ids(autoPickCampaigns(renamed(b2bOld, oldSegId, "ABC: Other SEGs (Cleaning Client)"), "ABC", group1)).length, 3);

console.log("the changeover, B2C, in Reply Router's order: SEGs renamed Other (Legacy) first, then Google + Custom renamed Gmail");
const b2cOld = [camp("ABC: SEGs (Cleaning Client)", CO, "active"), camp("ABC: Outlook (Cleaning Client)", CO, "active"),
  camp("ABC: Google + Custom (Cleaning Client)", CO, "active")];
const [b2cSegId, , b2cGcId] = b2cOld.map((c) => c.id);
const b2cStep1 = renamed(b2cOld, b2cSegId, "ABC: Other (Legacy) (Cleaning Client)");
const b2cStep2 = renamed(b2cStep1, b2cGcId, "ABC: Gmail (Cleaning Client)");
const b2cBefore = autoPickCampaigns(b2cOld, "ABC", group1);
eq("before: Outlook and Google + Custom (the old catch-all) picked, the B2C SEGs left out",
  [ids(b2cBefore), lefts(b2cBefore)], [[b2cOld[1].id, b2cOld[2].id], [[b2cSegId, LEFT_WHY.noLeadOnB2c]]]);
eq("SEGs renamed Other (Legacy): Google + Custom + Outlook + Other (Legacy) picks 3, no clash, nothing left",
  [autoPickCampaigns(b2cStep1, "ABC", group1).picked.length, autoPickCampaigns(b2cStep1, "ABC", group1).blocked,
    autoPickCampaigns(b2cStep1, "ABC", group1).left.length], [3, null, 0]);
eq("Google + Custom renamed Gmail: Gmail + Outlook + Other (Legacy) picks 3", ids(autoPickCampaigns(b2cStep2, "ABC", group1)).length, 3);

console.log("the changeover on both installs, step by step: never a clash");
const both: Array<[string, Camp[], number]> = [
  ["before", [...b2bOld, ...b2cOld], 5],
  ["B2C SEGs renamed Other (Legacy)", [...b2bOld, ...b2cStep1], 6],
  ["the four B2B gateway drafts made", [...b2bOld, ...gateways, ...b2cStep1], 10],
  ["B2C Google + Custom renamed Gmail", [...b2bOld, ...gateways, ...b2cStep2], 10],
  ["B2B SEGs renamed Other SEGs: the full set", renamed([...b2bOld, ...gateways, ...b2cStep2], oldSegId, "ABC: Other SEGs (Cleaning Client)"), 10],
];
for (const [step, list, want] of both) {
  const r = autoPickCampaigns(list, "ABC", group1);
  eq(`${step}: ${want} picked`, [r.picked.length, r.blocked], [want, null]);
}

console.log("a client whose only B2C campaign is SEGs");
const onlySeg = [camp("ZZT1: Google + Custom", OH), camp("ZZT1: Outlook", OH), camp("ZZT1: SEGs", OH), camp("ZZT1: SEGs (Cleaning Client)", CO)];
const onlySegPick = autoPickCampaigns(onlySeg, "ZZT1", group1);
eq("its three B2B campaigns are picked, the B2C SEGs is left out (the popup warns that B2C has no campaign)",
  [ids(onlySegPick), lefts(onlySegPick)], [onlySeg.slice(0, 3).map((c) => c.id), [[onlySeg[3].id, LEFT_WHY.noLeadOnB2c]]]);
const lone = [camp("ZZT1: SEGs (Cleaning Client)", CO)];
const lonePick = autoPickCampaigns(lone, "ZZT1", group1);
eq("its only campaign at all a B2C SEGs: nothing picked, and the reason names it",
  [lonePick.picked, lonePick.blocked, lefts(lonePick)],
  [[], `none of ZZT1's campaigns can take a lead: ZZT1: SEGs (Cleaning Client) on ${CO} (takes no lead on a B2C install)`,
    [[lone[0].id, LEFT_WHY.noLeadOnB2c]]]);

console.log("the popup note's left-out text");
eq("one left out", leftOutText(autoPickCampaigns(tagOld, "TAG", group1).left),
  `TAG: SEGs (Cleaning Client) on ${CO} (takes no lead on a B2C install)`);
const someLeft: AutoPickLeft<PickableCampaign>[] = [
  { campaign: { id: 1, name: "TAG: SEGs", instance_url: `https://${CO}/` }, why: "a" },
  { campaign: { id: 2, instance_url: OH }, why: "b" },
];
eq("several, in the order they came, the install as a bare domain (the id when there is no name)", leftOutText(someLeft),
  `TAG: SEGs on ${CO} (a); 2 on ${OH} (b)`);
eq("none: empty", leftOutText([]), "");

// ── The stamp (src/lib/bison/push-stamp.ts) ─────────────────────────────────

type Batch = StampableCampaign & { id: number };
/** The campaigns as a push batch carries them (what checkPushCampaigns or the share pick builds). */
const asBatch = (cs: Array<{ id: number; name?: string; instance_url: string }>): Batch[] =>
  cs.map((c) => ({ id: c.id, name: c.name, instance_url: c.instance_url }));
const stamped = (cs: Array<{ id: number; name?: string; instance_url: string }>, installs: SavedInstalls, shadow?: readonly ShadowCampaign[]) => {
  const b = asBatch(cs);
  stampCampaigns(b, installs, shadow);
  return b;
};
/** [id, side, bucket, routing side, covers]; null for what is not there. */
const view = (b: Batch[]) => b.map((c) => [c.id, c.side ?? null, c.bucket ?? null, c.routing?.side ?? null, c.routing?.covers ?? null]);
const covers = (b: Batch[]) => b.map((c) => [c.id, c.routing?.covers ?? null]);
const FIVE = ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"];
// stampCampaigns logs a caller's bucket it drops; keep those lines to check them.
const warned: string[] = [];
const realWarn = console.warn;
console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };

console.log("\nthe stamp: side, bucket and routing { v: 2, side, covers }");
eq("the full set pushed from the popup: each campaign takes exactly its own bucket, on its install's side", view(stamped(full, group1)), [
  [full[0].id, "b2b", "google_custom", "b2b", ["google_custom"]], [full[1].id, "b2b", "outlook", "b2b", ["outlook"]],
  [full[2].id, "b2b", "proofpoint", "b2b", ["proofpoint"]], [full[3].id, "b2b", "mimecast", "b2b", ["mimecast"]],
  [full[4].id, "b2b", "barracuda", "b2b", ["barracuda"]], [full[5].id, "b2b", "cisco", "b2b", ["cisco"]],
  [full[6].id, "b2b", "other_segs", "b2b", ["other_segs"]],
  [full[7].id, "b2c", "gmail", "b2c", ["gmail"]], [full[8].id, "b2c", "outlook", "b2c", ["outlook"]], [full[9].id, "b2c", "other", "b2c", ["other"]],
]);
eq("every routing stamp is version 2", stamped(full, group1).every((c) => c.routing?.v === 2), true);
eq("the old set: B2B Google + Custom is google_custom now, the old SEGs takes the five gateways; B2C Google + Custom stays the old catch-all, its SEGs takes nothing",
  view(stamped(tagOld, group1)), [
    [tagOld[0].id, "b2c", "seg", "b2c", []], [tagOld[1].id, "b2c", "outlook", "b2c", ["outlook"]],
    [tagOld[2].id, "b2c", "default", "b2c", ["gmail", "other"]],
    [tagOld[3].id, "b2b", "seg", "b2b", FIVE], [tagOld[4].id, "b2b", "outlook", "b2b", ["outlook"]],
    [tagOld[5].id, "b2b", "google_custom", "b2b", ["google_custom"]],
  ]);
eq("the B2B changeover, two drafts made: the old SEGs keeps Barracuda, Cisco and Other SEGs",
  covers(stamped([...b2bOld, ...gateways.slice(0, 2)], group1)),
  [[b2bOld[0].id, ["google_custom"]], [b2bOld[1].id, ["outlook"]], [oldSegId, ["barracuda", "cisco", "other_segs"]],
    [gateways[0].id, ["proofpoint"]], [gateways[1].id, ["mimecast"]]]);
eq("the wrong order (SEGs renamed before the gateways exist): Other SEGs takes only its own, the four gateways have no campaign",
  covers(stamped(renamed(b2bOld, oldSegId, "ABC: Other SEGs (Cleaning Client)"), group1)),
  [[b2bOld[0].id, ["google_custom"]], [b2bOld[1].id, ["outlook"]], [oldSegId, ["other_segs"]]]);
eq("the B2C changeover, SEGs renamed Other (Legacy): Google + Custom keeps gmail, Other (Legacy) takes the rest",
  view(stamped(b2cStep1, group1)), [
    [b2cSegId, "b2c", "other", "b2c", ["other"]], [b2cOld[1].id, "b2c", "outlook", "b2c", ["outlook"]], [b2cGcId, "b2c", "default", "b2c", ["gmail"]],
  ]);

console.log("\nthe set S the covers are worked out over (the hold)");
const shareLive = [camp("TAG: SEGs (Cleaning Client)", OH, "active"), camp("TAG: Outlook (Cleaning Client)", OH, "active"),
  camp("TAG: Google + Custom (Cleaning Client)", OH, "active")];
const pausedPp = camp("TAG: Proofpoint (Cleaning Client)", OH, "paused");
const shareRows = [...shareLive, pausedPp, camp("TAG: Mimecast (Cleaning Client)", OH, "archived"), camp("TAG: Barracuda [Nurture 1]", OH, "active"),
  camp("TAG: Cisco (Cleaning Client)", FR, "draft"), camp("OTHERTAG: Barracuda (Cleaning Client)", OH, "active")];
const shareShadow = clientMainCampaigns(shareRows, "TAG");
eq("a share (Active or Draft picked) with the client's mains as the shadow: the Active old SEGs leaves Proofpoint to its paused campaign",
  covers(stamped(shareLive, group1, shareShadow)),
  [[shareLive[0].id, ["mimecast", "barracuda", "cisco", "other_segs"]], [shareLive[1].id, ["outlook"]], [shareLive[2].id, ["google_custom"]]]);
eq("... clientMainCampaigns kept the other client's Barracuda out of that shadow (the old SEGs still takes barracuda)",
  shareShadow.map((c) => c.id), [...shareLive.map((c) => c.id), pausedPp.id, shareRows[6].id]);
const ignored = [
  { id: 990, name: "TAG: Proofpoint (Cleaning Client)", instance_url: OH, status: "archived" },
  { id: 991, name: "TAG: Barracuda [Nurture 1]", instance_url: OH, status: "active" },
  { id: 992, name: "TAG: Cisco (Cleaning Client)", instance_url: FR, status: "draft" },
  null, "x", 7,
] as unknown as ShadowCampaign[];
eq("the stamp itself leaves out a shadow's archived and Nurture rows, its rows on an install the batch does not name, and junk",
  covers(stamped(shareLive, group1, ignored)), [[shareLive[0].id, FIVE], [shareLive[1].id, ["outlook"]], [shareLive[2].id, ["google_custom"]]]);
eq("without a shadow the ticks are the set: the popup's operator unticked Proofpoint, so the old SEGs takes it",
  covers(stamped(shareLive, group1))[0], [shareLive[0].id, FIVE]);
eq("the batch's own campaign is read from the batch, not from its shadow row",
  covers(stamped(shareLive, group1, [{ ...shareLive[1], name: "TAG: Proofpoint (Cleaning Client)" }]))[0], [shareLive[0].id, FIVE]);
for (const [what, pick] of [
  ["the old set and a second B2C SEGs", autoPickCampaigns([...tagOld, camp("TAG: SEGs (Cleaning Client) v2", CO)], "TAG", group1)],
  ["the full set with a dead B2C SEGs and two shadowed catch-alls", fullPlus],
] as const) {
  eq(`promote and client runs (${what}): the pick plus its left-out campaigns as the shadow stamp exactly as the pick alone`,
    [pick.picked.length > 0, pick.left.length > 0, view(stamped(pick.picked, group1, [...pick.picked, ...pick.left.map((l) => l.campaign)]))],
    [true, true, view(stamped(pick.picked, group1))]);
}

console.log("\na bucket the caller gave");
const given = (cs: Array<Record<string, unknown>>, installs: SavedInstalls = group1) => {
  const b = cs as unknown as Batch[];
  stampCampaigns(b, installs);
  return view(b);
};
warned.length = 0;
eq("valid on its side: it wins over the name", given([{ id: 1, name: "TAG: Main", instance_url: CO, bucket: "outlook" }]),
  [[1, "b2c", "outlook", "b2c", ["outlook"]]]);
eq("a stored default on B2B is google_custom", given([{ id: 1, name: "TAG: Spring Event Ask", instance_url: OH, bucket: "default" }]),
  [[1, "b2b", "google_custom", "b2b", ["google_custom"]]]);
eq("no bucket was dropped so far", warned, []);
eq("not valid on its side: dropped, and the name decides",
  given([{ id: 1, name: "TAG: Outlook (Cleaning Client)", instance_url: OH, bucket: "gmail" }, { id: 2, name: "TAG: Gmail", instance_url: CO, bucket: "mimecast" }]),
  [[1, "b2b", "outlook", "b2b", ["outlook"]], [2, "b2c", "gmail", "b2c", ["gmail"]]]);
eq("... and each drop is logged", warned.map((w) => /^\[push-stamp\] campaign \d on \S+: bucket "\w+" is not a B2[BC] bucket, so its name decides$/.test(w)),
  [true, true]);
warned.length = 0;
eq("not valid on its side, and the name names none: no bucket, and the batch stays unrouted",
  given([{ id: 1, name: "TAG: Spring Event Ask", instance_url: OH, bucket: "other" }]), [[1, "b2b", null, null, null]]);
eq("... logged too", warned.length, 1);

console.log("\nunrouted batches stay unrouted");
eq("a push to bespoke campaigns only: no bucket, no routing, as before",
  view(stamped([camp("TAG: Spring Event Ask", OH), camp("TAG: Golf Day Ask", CO)], group1)),
  [[n - 1, "b2b", null, null, null], [n, "b2c", null, null, null]]);
eq("a routing stamp a caller sent never survives",
  given([{ id: 1, name: "TAG: Spring Event Ask", instance_url: OH, routing: { v: 2, side: "b2c", covers: ["gmail"] } }]), [[1, "b2b", null, null, null]]);
eq("... and is rewritten in a routed batch",
  given([{ id: 1, name: "TAG: Outlook", instance_url: OH, routing: { v: 2, side: "b2c", covers: ["gmail"] } }]), [[1, "b2b", "outlook", "b2b", ["outlook"]]]);
const bespokeB2c = camp("TAG: Spring Event Ask", CO, "active");
eq("a bespoke-only batch is routed when its shadow names a bucket on the same install (the share's paused Gmail keeps its leads)",
  view(stamped([bespokeB2c], group1, [bespokeB2c, camp("TAG: Gmail (Cleaning Client)", CO, "paused")])),
  [[bespokeB2c.id, "b2c", null, "b2c", ["other"]]]);
eq("... but not by a shadow row on another install",
  view(stamped([bespokeB2c], group1, [bespokeB2c, camp("TAG: Gmail (Cleaning Client)", OC, "paused")])), [[bespokeB2c.id, "b2c", null, null, null]]);
eq("a bespoke campaign in a routed batch: no bucket, but the routing of its install's default (google_custom on B2B)",
  view(stamped([camp("TAG: Spring Event Ask", OH), camp("TAG: Outlook", OH)], group1)),
  [[n - 1, "b2b", null, "b2b", ["google_custom"]], [n, "b2b", "outlook", "b2b", ["outlook"]]]);

console.log("\nsides");
eq("a push without a client tag: no side, each campaign's routing on its install's own side",
  view(stamped([camp("TAG: Mimecast", OH), camp("TAG: Gmail", CO)], {})),
  [[n - 1, null, "mimecast", "b2b", ["mimecast"]], [n, null, "gmail", "b2c", ["gmail"]]]);
eq("an install in no group and not saved: routed on B2B",
  view(stamped([camp("TAG: Gmail", "other.example"), camp("TAG: Outlook", "other.example")], {})),
  [[n - 1, null, "google_custom", "b2b", ["google_custom"]], [n, null, "outlook", "b2b", ["outlook"]]]);
// test-share-push.mjs's case of the shared stamping.
const shareCase: StampableCampaign[] = [{ name: "B: SEGs", instance_url: FR }, { name: "B: Main", instance_url: OC, bucket: "outlook" }, { name: "x", instance_url: OH }];
const shareSaved = stampCampaigns(shareCase, { b2b_instance: `https://${FR}/`, b2c_instance: OC });
eq("the saved installs come back as bare domains; a campaign off them keeps no side and no bucket, and is routed on its install's side",
  [shareSaved, shareCase.map((c) => [c.side ?? null, c.bucket ?? null, c.routing?.side ?? null, c.routing?.covers ?? null])],
  [{ b2b: FR, b2c: OC }, [["b2b", "seg", "b2b", FIVE], ["b2c", "outlook", "b2c", ["outlook"]], [null, null, "b2b", ["google_custom"]]]]);
eq("a campaign named twice in a batch counts once (no clash with itself)",
  covers(stamped([full[1], full[1]], group1)), [[full[1].id, ["outlook"]], [full[1].id, ["outlook"]]]);
console.warn = realWarn;

console.log("\nthe push route's allow-list (src/lib/bison/push-batch-core.ts)");
const INSTANCES = [{ domain: OH, key: "k1" }, { domain: CO, key: "k2" }];
const checked = checkPushCampaigns([
  { id: 1, name: "TAG: Mimecast", instance_url: OH, bucket: "mimecast", side: "b2c", routing: { v: 2, side: "b2c", covers: ["gmail"] } },
  { id: 2, name: "TAG: Gmail", instance_url: `https://${CO}/`, bucket: "gmail" },
  { id: 3, name: "TAG: Outlook", instance_url: OH, bucket: "SEGs" },
  { id: 4, name: "TAG: Outlook", instance_url: OH, bucket: "Outlook" },
  { id: 5, name: "TAG: Outlook", instance_url: OH, bucket: 7 },
  { id: 6, name: "TAG: Outlook", instance_url: OH, bucket: "default" },
], INSTANCES);
eq("every bucket id is kept, anything else is dropped silently (no error), and a caller's side and routing are dropped",
  "campaigns" in checked ? checked.campaigns.map((c) => [c.id, c.instance_url, c.bucket ?? null, "side" in c, "routing" in c]) : checked,
  [[1, OH, "mimecast", false, false], [2, CO, "gmail", false, false], [3, OH, null, false, false], [4, OH, null, false, false],
    [5, OH, null, false, false], [6, OH, "default", false, false]]);
const everyId = ["google_custom", "outlook", "proofpoint", "mimecast", "barracuda", "cisco", "other_segs", "gmail", "other", "seg", "default"];
eq("... all eleven ids", everyId.map((b) => {
  const r = checkPushCampaigns([{ id: 1, name: "TAG: x", instance_url: OH, bucket: b }], INSTANCES);
  return "campaigns" in r ? r.campaigns[0].bucket : r.error;
}), everyId);
eq("MAX_CAMPAIGNS is still 10: the full per-provider set fits, an eleventh is refused",
  [MAX_CAMPAIGNS, "campaigns" in checkPushCampaigns(full.map((c) => ({ ...c })), INSTANCES),
    (checkPushCampaigns([...full, camp("TAG: Spare", OH)], INSTANCES) as { error?: string }).error ?? null],
  [10, true, "Too many campaigns (11). Max 10 per batch."]);

// ── The worker reads the stamps (scripts/lib/push-side.mjs, commit A) ───────

console.log("\nthe push worker routes the stamped batches (campaignsForLead, then routeLead)");
const FREEMAIL = new Set(["gmail.com", "googlemail.com", "yahoo.com", "aol.com", "icloud.com", "outlook.com", "hotmail.com", "hotmail.co.uk"]);
/** Where the worker sends one lead of a stamped batch: the campaign ids, the bucket of its skip reason, and the mode. */
function worker(batch: Batch[], tag: string | null, esp: string | null, email: string) {
  const instanceSide = new Map<string, string>(tag ? [[`${tag}|${OH}`, "b2b"], [`${tag}|${CO}`, "b2c"]] : []);
  const pick = campaignsForLead({ campaigns: batch, email, clientTag: tag, freemailDomains: FREEMAIL, instanceSide });
  if (pick.refuse !== undefined) return { refuse: pick.refuse };
  const r = routeLead({
    campaigns: batch, sideTargets: pick.targets, esp, email, clientTag: tag, instanceSide, addressSide: pick.side,
    installSideOf: (d: string) => installRole(d)?.side ?? null,
  });
  return { to: r.targets.map((c: Batch) => c.id), bucket: r.bucket, mode: r.mode };
}
const shareBatch = stamped(shareLive, group1, shareShadow);
eq("the share: a Proofpoint lead is held (its paused campaign is not in the batch), never sent to the Active old SEGs",
  worker(shareBatch, "TAG", "Proofpoint", "a@acmecleaning.example"), { to: [], bucket: "proofpoint", mode: "v2" });
eq("... a Mimecast lead goes to the old SEGs, a Microsoft lead to Outlook, a Google lead to Google + Custom",
  [worker(shareBatch, "TAG", "Mimecast", "a@acmecleaning.example").to, worker(shareBatch, "TAG", "Microsoft / Outlook", "a@acmecleaning.example").to,
    worker(shareBatch, "TAG", "Google", "a@acmecleaning.example").to], [[shareLive[0].id], [shareLive[1].id], [shareLive[2].id]]);
const fullBatch = stamped(full, group1);
eq("the full set: B2B leads by their ESP (Cisco IronPort to Cisco, Sophos to Other SEGs, Yahoo to Google + Custom)",
  [worker(fullBatch, "TAG", "Cisco IronPort", "a@acmecleaning.example").to, worker(fullBatch, "TAG", "Sophos", "a@acmecleaning.example").to,
    worker(fullBatch, "TAG", "Yahoo", "a@acmecleaning.example").to], [[full[5].id], [full[6].id], [full[0].id]]);
eq("... B2C leads by their address (gmail to Gmail, hotmail.co.uk to Outlook, aol to Other (Legacy)), whatever their ESP",
  [worker(fullBatch, "TAG", "Mimecast", "a@gmail.com").to, worker(fullBatch, "TAG", "Google", "a@hotmail.co.uk").to,
    worker(fullBatch, "TAG", "Microsoft", "a@aol.com").to], [[full[7].id], [full[8].id], [full[9].id]]);
const b2cMid = stamped(b2cStep1, group1);
eq("the B2C changeover's middle state: gmail to the old Google + Custom, yahoo to Other (Legacy)",
  [worker(b2cMid, "ABC", null, "a@gmail.com").to, worker(b2cMid, "ABC", null, "a@yahoo.com").to], [[b2cGcId], [b2cSegId]]);
const tagless = stamped([camp("TAG: Google + Custom", OH), camp("TAG: Proofpoint", OH), camp("TAG: Mimecast", OH), camp("TAG: Outlook", OH)], {});
eq("a push without a client tag: a Proofpoint lead goes to the Proofpoint campaign only, not to all four",
  worker(tagless, null, "Proofpoint", "a@acmecleaning.example"), { to: [tagless[1].id], bucket: "proofpoint", mode: "v2" });
eq("... and a Barracuda lead has no campaign there (skipped, not sent to Google + Custom)",
  worker(tagless, null, "Barracuda", "a@acmecleaning.example"), { to: [], bucket: "barracuda", mode: "v2" });

// ── The overflow rule given (scripts/lib/campaign-overflow.mjs) ─────────────

console.log("\nwith the overflow rule given ({ limit }): a pick with no clash is exactly the same");
const OV = { limit: 50_000 };
// The group-2 fixture above, under a made-up tag.
const qBothZ = qBoth.map((c) => ({ ...c, name: c.name.replace(/^[^:]*:/, "ZZT8:") }));
const same = (list: Camp[], tag: string, installs: Parameters<typeof autoPickCampaigns>[2]) =>
  JSON.stringify(autoPickCampaigns(list, tag, installs, OV)) === JSON.stringify(autoPickCampaigns(list, tag, installs));
const noClash: Array<[string, Camp[], string, Parameters<typeof autoPickCampaigns>[2]]> = [
  ["the six drafts", sixDrafts, "ZZT9", group1], ["the six drafts, no installs saved", sixDrafts, "ZZT9", null], ["the old set", tagOld, "TAG", group1],
  ["the full set", full, "TAG", group1], ["the full set with dead and shadowed campaigns", [...full, deadSeg, shadowedSeg, shadowedGc], "TAG", group1],
  ["Nurture and archived", withNurture, "ZZT9", group1], ["another group's install", moved, "ZZT9", group1],
  ["two groups, nothing saved", moved, "ZZT9", null], ["group 2 only", qBothZ, "ZZT8", {}], ["only a B2C SEGs", lone, "ZZT1", group1], ["SEGs on B2C", onlySeg, "ZZT1", group1],
  ...b2bSteps.map(([step, list]): [string, Camp[], string, Parameters<typeof autoPickCampaigns>[2]] => [`B2B changeover: ${step}`, list, "ABC", group1]),
  ...both.map(([step, list]): [string, Camp[], string, Parameters<typeof autoPickCampaigns>[2]] => [`both installs: ${step}`, list, "ABC", group1]),
  ["B2C before", b2cOld, "ABC", group1], ["B2C step 1", b2cStep1, "ABC", group1], ["B2C step 2", b2cStep2, "ABC", group1],
];
eq(`${noClash.length} fixtures with no clash: identical with and without the rule`, noClash.filter(([, list, tag, inst]) => !same(list, tag, inst)).map(([w]) => w), []);

console.log("\nwith the overflow rule given: each clash fixture's new answer");
// These fixtures carry a status but no lead count (total_leads): a clash between tiers (open, paused, finished) is decided on
// the status alone; two campaigns of one tier need their counts, so they stay a clash, the reason added.
const ovPick = (list: Camp[], tag: string, installs = group1) => autoPickCampaigns(list, tag, installs, OV);
const tsPick = ovPick(twoSets, "ZZT9");
eq("two Outlook (draft and active, no counts): still a clash, the reason added (the newest one's count, which could win)", [tsPick.picked, tsPick.blocked, tsPick.undecided],
  [[], `2 Outlook campaigns on ${OH} (the overflow rule could not decide: #${twoSets[6].id}'s lead count is not known), so tick the ones to use`,
    [{ install: OH, role: "outlook", why: `#${twoSets[6].id}'s lead count is not known` }]]);
const withCounts = twoSets.map((c, i) => ({ ...c, total_leads: i === 4 ? 52_000 : 10 }));
const wcPick = ovPick(withCounts, "ZZT9");
eq("... with their counts: the one under the cap (the v2) is ticked, the full one left out with why",
  [ids(wcPick).includes(twoSets[6].id), ids(wcPick).includes(twoSets[4].id), lefts(wcPick as AutoPick<Camp>)],
  [true, false, [[twoSets[0].id, LEFT_WHY.noLeadOnB2c], [twoSets[4].id, `Outlook leads go to #${twoSets[6].id}: under the 50,000 cap`]]]);
const pausedPair = [camp("ZZT1: Google + Custom", OH), camp("ZZT1: Outlook", OH, "active"), camp("ZZT1: Outlook (March)", OH, "paused")];
eq("two Outlook, one paused: the active one, on its status alone", [ids(ovPick(pausedPair, "ZZT1")), lefts(ovPick(pausedPair, "ZZT1") as AutoPick<Camp>)],
  [[pausedPair[0].id, pausedPair[1].id], [[pausedPair[2].id, `Outlook leads go to #${pausedPair[1].id}: the only one open (Active, Launching or Draft)`]]]);
const donePair = [camp("ZZT1: Google + Custom", OH), camp("ZZT1: Mimecast", OH), camp("ZZT1: Mimecast (2)", OH, "completed")];
eq("two Mimecast, one completed: the draft", lefts(ovPick(donePair, "ZZT1") as AutoPick<Camp>),
  [[donePair[2].id, `Mimecast leads go to #${donePair[1].id}: the only one open (Active, Launching or Draft)`]]);
const stoppedPair = [camp("ZZT1: Google + Custom", OH, "stopped"), camp("ZZT1: Google + Custom (Cleaning Client) v2", OH)];
eq("an old stopped Google + Custom and a new draft: the new one", [ids(ovPick(stoppedPair, "ZZT1")), ovPick(stoppedPair, "ZZT1").left[0].why],
  [[stoppedPair[1].id], `Google + Custom leads go to #${stoppedPair[1].id}: the only one open (Active, Launching or Draft)`]);
const othersPair = [camp("ZZT1: Others", CO, "paused"), camp("ZZT1: Other (Legacy) (Cleaning Client)", CO)];
eq("an old B2C Others (paused) and a new Other (Legacy): the new one", ids(ovPick(othersPair, "ZZT1")), [othersPair[1].id]);
const tpPick = ovPick(twoPairs, "QQQ");
eq("two pairs: the Mimecast pair (draft and paused) is decided, so only the Outlook pair is counted",
  tpPick.blocked, `2 Outlook campaigns on ${OH} (the overflow rule could not decide: #${twoPairs[1].id}'s lead count is not known), so tick the ones to use`);
eq("a bespoke campaign beside a Google + Custom one: still a clash, never decided by size", ovPick(bespoke, "JMCC").blocked,
  `2 Google + Custom campaigns on ${OH} (the overflow rule could not decide: one of them names no bucket (a bespoke campaign)), so tick the ones to use`);
eq("two old SEGs of one tier with no counts: still one clash, the reason added", ovPick(twoSegs, "ZZT1").blocked,
  `2 SEG campaigns on ${OH} (the overflow rule could not decide: #${twoSegs[1].id}'s lead count is not known), so tick the ones to use`);
const b2cCatchAlls = [camp("ZZT1: Google + Custom", CO), camp("ZZT1: Gmail + Others", CO), camp("ZZT1: Outlook", CO)];
eq("two old B2C catch-alls with no counts: still a clash; with counts, the newest under the cap",
  [ovPick(b2cCatchAlls, "ZZT1").blocked, ids(ovPick(b2cCatchAlls.map((c) => ({ ...c, total_leads: 5 })), "ZZT1"))],
  [`2 old catch-all campaigns on ${CO} (the overflow rule could not decide: #${b2cCatchAlls[1].id}'s lead count is not known), so tick the ones to use`,
    [b2cCatchAlls[1].id, b2cCatchAlls[2].id]]);
eq("the archived duplicate is still no clash (never a candidate)",
  ids(ovPick([camp("ZZT1: Outlook", OH, "archived"), camp("ZZT1: Outlook (2)", OH)], "ZZT1")).length, 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
