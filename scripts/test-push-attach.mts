// What the push worker records must match what Bison holds (2026-11-20).
//
//   npx tsx scripts/test-push-attach.mts
//
// Pure: scripts/lib/push-attach.mjs, plus a simulated install that applies
// Bison's own rule (a lead "in_sequence" in another campaign is left out unless
// the attach sets allow_parallel_sending; bounced or unsubscribed leads never go
// in; the call still answers 2xx when some of the chunk went in). The invariant:
// a lead recorded "sent" IS in its campaign, and one recorded "skipped" is not.
import {
  campaignTag, inCampaign, inSequenceElsewhere, planTarget, attachBody, verifyForced, itemOutcome,
  otherCampaignIds, ranWhy, sameClientGuard, RAN_ENTRY_STATUSES, ENROLLED_ENTRY_STATUSES,
} from "./lib/push-attach.mjs";

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
};
type Lcd = { campaign_id: number | string; status: string; status_reason?: string | null };
type Lead = { id: number | string; status?: string; lead_campaign_data?: Lcd[] } | null;
type Info = { name: string | null; status: string | null } | null;
const infoOf = (m: Record<string, Info>) => (id: string) => (id in m ? m[id] : null);

console.log("campaign tags");
eq("tag before the colon", campaignTag("AAA: SEGs (Cleaning Client)"), "AAA");
eq("trimmed and upper-cased", campaignTag("  bbb : Outlook"), "BBB");
eq("symbols in a tag survive", campaignTag("AB&C: Outlook (Cleaning Client)"), "AB&C");
eq("nurture campaign", campaignTag("DDD: Google + Custom [Nurture] (Cleaning Client)"), "DDD");
eq("no colon -> null", campaignTag("Some campaign"), null);
eq("null name -> null", campaignTag(null), null);

console.log("\nreading lead_campaign_data (the live shape, 2026-11-20)");
// A lead the 18 Nov push recorded "sent" to campaign 2354 that Bison never added:
// finished in one campaign, stopped in an archived one, in sequence in two others.
const live: Lead = {
  id: 5000001, status: "unverified",
  lead_campaign_data: [
    { campaign_id: 681, status: "sequence_finished", status_reason: null },
    { campaign_id: 801, status: "stopped", status_reason: "stopped_campaign_archived" },
    { campaign_id: 2159, status: "in_sequence", status_reason: null },
    { campaign_id: 2117, status: "in_sequence", status_reason: null },
  ],
};
eq("not in the target", inCampaign(live, 2354), false);
eq("in a stopped campaign counts as in it", inCampaign(live, 801), true);
eq("in sequence elsewhere = only in_sequence entries", inSequenceElsewhere(live, 2354), ["2159", "2117"]);
eq("the target itself is never 'elsewhere'", inSequenceElsewhere(live, 2159), ["2117"]);
eq("no data -> nothing", inSequenceElsewhere({ id: 1 }, 5), []);
eq("garbage entries ignored", inSequenceElsewhere({ id: 1, lead_campaign_data: [null as unknown as Lcd, { campaign_id: 9, status: "in_sequence" }] }, 5), ["9"]);

console.log("\nplanTarget");
// Since the same-client guard (2026-12-24) the worker reads every other campaign's name, so the finished and stopped
// ones are named too (another client's: a campaign Bison no longer has would fail closed, below).
const others = infoOf({ "2159": { name: "BBB: Google + Custom (Cleaning Client)", status: "active" },
                        "2117": { name: "CCC: Google + Custom (Cleaning Client)", status: "active" },
                        "681": { name: "DDD: SEGs (Cleaning Client)", status: "completed" },
                        "801": { name: "EEE: Outlook (Cleaning Client)", status: "archived" } });
eq("the live case, parallel on: attach, forced, holders named",
  planTarget({ bisonLead: live, campaignId: 2354, clientTag: "AAA", campaignInfo: others, force: true }),
  { action: "attach", force: true, holders: "BBB, CCC" });
eq("the live case, parallel off: blocked, and says who holds it",
  planTarget({ bisonLead: live, campaignId: 2354, clientTag: "AAA", campaignInfo: others, force: false }),
  { action: "blocked", reason: "Bison: in sequence in another campaign (BBB, CCC) and parallel sending is off" });
eq("created by this push: plain attach",
  planTarget({ bisonLead: null, campaignId: 1, clientTag: "AAA", campaignInfo: () => null, force: true }),
  { action: "attach", force: false });
eq("already in the target: present",
  planTarget({ bisonLead: { id: 1, lead_campaign_data: [{ campaign_id: 7, status: "in_sequence" }] }, campaignId: "7", clientTag: "AAA", campaignInfo: () => null, force: true }),
  { action: "present" });
eq("present wins over bounced (it IS in the campaign)",
  planTarget({ bisonLead: { id: 1, status: "bounced", lead_campaign_data: [{ campaign_id: 7, status: "bounced" }] }, campaignId: 7, clientTag: "AAA", campaignInfo: () => null, force: true }),
  { action: "present" });
eq("bounced: blocked even with parallel on",
  planTarget({ bisonLead: { id: 1, status: "bounced", lead_campaign_data: [] }, campaignId: 7, clientTag: "AAA", campaignInfo: () => null, force: true }),
  { action: "blocked", reason: "Bison: the lead is bounced in this workspace" });
eq("unsubscribed (any case): blocked",
  planTarget({ bisonLead: { id: 1, status: "Unsubscribed" }, campaignId: 7, clientTag: "AAA", campaignInfo: () => null, force: true }),
  { action: "blocked", reason: "Bison: the lead is unsubscribed in this workspace" });
// Since the same-client guard (2026-12-24) the campaigns' names decide: finished in ANOTHER client's campaigns is
// still a plain attach (below, "the same-client guard", for the client's own and for campaigns Bison no longer has).
eq("only finished/stopped elsewhere (another client's campaigns): plain attach, nothing to force",
  planTarget({ bisonLead: { id: 1, status: "unverified", lead_campaign_data: [{ campaign_id: 3, status: "sequence_finished" }, { campaign_id: 4, status: "stopped" }] }, campaignId: 7, clientTag: "AAA",
    campaignInfo: infoOf({ "3": { name: "BBB: SEGs", status: "completed" }, "4": { name: "CCC: Outlook", status: "archived" } }), force: true }),
  { action: "attach", force: false });
const inSeq = (id: number): Lead => ({ id: 1, status: "unverified", lead_campaign_data: [{ campaign_id: id, status: "in_sequence" }] });
eq("in this client's own DRAFT campaign: never forced",
  planTarget({ bisonLead: inSeq(50), campaignId: 7, clientTag: "AAA", campaignInfo: infoOf({ "50": { name: "AAA: Outlook (Cleaning Client)", status: "draft" } }), force: true }),
  { action: "blocked", reason: "already in sequence in this client's campaign \"AAA: Outlook (Cleaning Client)\" (#50)" });
eq("in this client's own ACTIVE nurture: never forced",
  planTarget({ bisonLead: inSeq(51), campaignId: 7, clientTag: "AAA", campaignInfo: infoOf({ "51": { name: "AAA: Outlook [Nurture] (Cleaning Client)", status: "active" } }), force: true }).action,
  "blocked");
eq("tag compare ignores case",
  planTarget({ bisonLead: inSeq(50), campaignId: 7, clientTag: "aaa", campaignInfo: infoOf({ "50": { name: "AAA: Outlook", status: "paused" } }), force: true }).action,
  "blocked");
eq("own campaign with an unknown state counts as live",
  planTarget({ bisonLead: inSeq(50), campaignId: 7, clientTag: "AAA", campaignInfo: infoOf({ "50": { name: "AAA: Outlook", status: null } }), force: true }).action,
  "blocked");
eq("own ARCHIVED campaign sends nothing more: forced",
  planTarget({ bisonLead: inSeq(52), campaignId: 7, clientTag: "AAA", campaignInfo: infoOf({ "52": { name: "AAA: Outlook (Cleaning Client)", status: "archived" } }), force: true }),
  { action: "attach", force: true, holders: "AAA" });
eq("own COMPLETED campaign: forced",
  planTarget({ bisonLead: inSeq(53), campaignId: 7, clientTag: "AAA", campaignInfo: infoOf({ "53": { name: "AAA: SEGs", status: "completed" } }), force: true }).action,
  "attach");
eq("a campaign Bison no longer has: forced, named by id",
  planTarget({ bisonLead: inSeq(54), campaignId: 7, clientTag: "AAA", campaignInfo: () => null, force: true }),
  { action: "attach", force: true, holders: "#54" });
eq("own live AND another client's: own wins, blocked",
  planTarget({ bisonLead: { id: 1, lead_campaign_data: [{ campaign_id: 60, status: "in_sequence" }, { campaign_id: 61, status: "in_sequence" }] }, campaignId: 7, clientTag: "AAA",
    campaignInfo: infoOf({ "60": { name: "BBB: Outlook", status: "active" }, "61": { name: "AAA: SEGs", status: "draft" } }), force: true }).action,
  "blocked");
eq("no client tag on the batch: cannot be 'own', forced",
  planTarget({ bisonLead: inSeq(50), campaignId: 7, clientTag: null, campaignInfo: infoOf({ "50": { name: "AAA: Outlook", status: "draft" } }), force: true }).action,
  "attach");

console.log("\nthe same-client guard (2026-12-24): a lead the target's client already ran or holds elsewhere");
{
  // A made-up client ZQ1: its full "Google + Custom" (#800), the "2" (#900, the target), Outlook (#801), and more;
  // other made-up clients' campaigns (#700, #810, #820) and an untagged one (#600).
  const FULL = "ZQ1: Google + Custom (Made-up)";
  const TWO = "ZQ1: Google + Custom 2 (Made-up)";
  const camps: Record<string, Info> = {
    "800": { name: FULL, status: "active" },
    "801": { name: "ZQ1: Outlook (Made-up)", status: "paused" },
    "802": { name: "ZQ1: SEGs (Made-up)", status: "completed" },
    "803": { name: "ZQ1 Main (Made-up)", status: "active" },
    "804": { name: "ZQ1: Unknown state (Made-up)", status: null },
    "805": { name: null, status: "active" },
    "806": { name: null, status: "archived" },
    "810": { name: "ZQ12: Lookalike (Made-up)", status: "active" },
    "820": { name: "ZQ2: Google + Custom (Made-up)", status: "active" },
    "700": { name: "ZQ7: Google + Custom (Made-up)", status: "completed" },
    "600": { name: "Old import list", status: "completed" },
    "900": { name: TWO, status: "draft" },
  };
  const info = infoOf(camps);
  type Entry = Record<string, unknown>;
  const lead = (...entries: Entry[]): Lead => ({ id: 1, status: "active", lead_campaign_data: entries as unknown as Lcd[] });
  type Opts = { clientTag: string | null; targetName: string | null; force: boolean };
  const plan = (l: Lead, o: Partial<Opts> = {}) =>
    planTarget({ bisonLead: l, campaignId: 900, clientTag: o.clientTag === undefined ? "ZQ1" : o.clientTag,
      campaignInfo: info, force: o.force ?? true, targetName: o.targetName === undefined ? TWO : o.targetName });
  const ran = (id: string, name: string, why: string) => ({ action: "blocked", reason: `already ran in this client's campaign "${name}" (#${id}): ${why}` });

  console.log("  rule 1, already ran");
  eq("finished the full campaign: blocked for the 2, with the reason",
    plan(lead({ campaign_id: 800, status: "sequence_finished", emails_sent: 3 })), ran("800", FULL, "sequence_finished, 3 emails sent"));
  for (const st of ["stopped", "completed", "sequence_finished", "finished", "replied", "unsubscribed"]) {
    eq(`entry status ${st} (no counts): blocked`, plan(lead({ campaign_id: 800, status: st })), ran("800", FULL, st));
  }
  eq("status in any case and padded: blocked", plan(lead({ campaign_id: 800, status: " Sequence_Finished " })), ran("800", FULL, "sequence_finished"));
  eq("emails sent while sending_paused: already ran (named before still enrolled)",
    plan(lead({ campaign_id: 800, status: "sending_paused", emails_sent: 2 })), ran("800", FULL, "2 emails sent"));
  eq("one email sent, in sequence in the client's COMPLETED campaign (today's block passes it): already ran",
    plan(lead({ campaign_id: 802, status: "in_sequence", emails_sent: 1 })), ran("802", "ZQ1: SEGs (Made-up)", "1 email sent"));
  eq("a count given as text counts", plan(lead({ campaign_id: 800, status: "pending", emails_sent: "4" })), ran("800", FULL, "4 emails sent"));
  eq("a reply on a bounced entry: already ran", plan(lead({ campaign_id: 800, status: "bounced", emails_sent: 1, replies: 1 })), ran("800", FULL, "1 reply"));
  eq("interested on a bounced entry: already ran", plan(lead({ campaign_id: 800, status: "bounced", interested: true })), ran("800", FULL, "interested"));
  eq("everything at once is named", plan(lead({ campaign_id: 800, status: "replied", emails_sent: 2, replies: 2, interested: true })),
    ran("800", FULL, "replied, 2 emails sent, 2 replies, interested"));
  eq("a finished campaign still counts (it ran)", plan(lead({ campaign_id: 802, status: "completed", emails_sent: 5 })),
    ran("802", "ZQ1: SEGs (Made-up)", "completed, 5 emails sent"));
  eq("a 'TAG Main' name (no colon) is the client's too, as the export popup and the keep-out list read it",
    plan(lead({ campaign_id: 803, status: "sequence_finished" })), ran("803", "ZQ1 Main (Made-up)", "sequence_finished"));
  eq("never forced past it, parallel sending or not",
    plan(lead({ campaign_id: 800, status: "sequence_finished" }), { force: false }), ran("800", FULL, "sequence_finished"));

  console.log("  rule 2, still enrolled");
  eq("sending_paused in the client's paused campaign: blocked",
    plan(lead({ campaign_id: 801, status: "sending_paused", emails_sent: 0 })),
    { action: "blocked", reason: "already in this client's campaign \"ZQ1: Outlook (Made-up)\" (#801) (sending_paused)" });
  eq("pending in the client's active campaign: blocked",
    plan(lead({ campaign_id: 800, status: "pending" })), { action: "blocked", reason: `already in this client's campaign "${FULL}" (#800) (pending)` });
  eq("paused in a campaign of unknown state (counts as live): blocked",
    plan(lead({ campaign_id: 804, status: "paused" })),
    { action: "blocked", reason: "already in this client's campaign \"ZQ1: Unknown state (Made-up)\" (#804) (paused)" });
  eq("pending, never emailed, in the client's COMPLETED campaign: attach",
    plan(lead({ campaign_id: 802, status: "pending", emails_sent: 0 })), { action: "attach", force: false });
  eq("in_sequence in the client's own live campaign: today's block and reason, unchanged",
    plan(lead({ campaign_id: 800, status: "in_sequence", emails_sent: 0 })),
    { action: "blocked", reason: `already in sequence in this client's campaign "${FULL}" (#800)` });
  eq("... and with no batch tag, the target's name finds the client: blocked by the guard",
    plan(lead({ campaign_id: 800, status: "in_sequence", emails_sent: 0 }), { clientTag: null }),
    { action: "blocked", reason: `already in this client's campaign "${FULL}" (#800) (in_sequence)` });

  console.log("  never blocked");
  eq("bounced in the client's campaign, no reply, no interest: attach (bounce recovery's)",
    plan(lead({ campaign_id: 800, status: "bounced", emails_sent: 3, replies: 0, interested: false })), { action: "attach", force: false });
  eq("bounced in a campaign Bison no longer has: attach", plan(lead({ campaign_id: 999, status: "bounced", emails_sent: 1 })), { action: "attach", force: false });
  eq("bounced in a nameless campaign: attach", plan(lead({ campaign_id: 805, status: "bounced", emails_sent: 1 })), { action: "attach", force: false });
  eq("finished in ANOTHER client's campaign: attach (shared contacts are allowed)",
    plan(lead({ campaign_id: 700, status: "sequence_finished", emails_sent: 4, replies: 1 })), { action: "attach", force: false });
  eq("finished in an untagged campaign (no client by its name): attach",
    plan(lead({ campaign_id: 600, status: "sequence_finished", emails_sent: 4 })), { action: "attach", force: false });
  eq("a longer tag that starts with the client's (ZQ12 vs ZQ1) is another client",
    plan(lead({ campaign_id: 810, status: "sequence_finished" })), { action: "attach", force: false });
  eq("an entry in the target itself, finished: present, as today",
    plan(lead({ campaign_id: 900, status: "sequence_finished", emails_sent: 3 })), { action: "present" });
  eq("unknown entry status in ANOTHER client's campaign: no block (in sequence in a third: forced as today)",
    plan(lead({ campaign_id: 700, status: "weird" }, { campaign_id: 820, status: "in_sequence" })), { action: "attach", force: true, holders: "ZQ2" });
  eq("no lookup (created by this push): attach", plan(null), { action: "attach", force: false });

  console.log("  whose client");
  eq("the target's name decides over the batch's tag",
    plan(lead({ campaign_id: 820, status: "sequence_finished" }), { targetName: "ZQ2: Google + Custom 2 (Made-up)", clientTag: "ZQ1" }),
    ran("820", "ZQ2: Google + Custom (Made-up)", "sequence_finished"));
  eq("... so the batch's client alone does not count when the target names another",
    plan(lead({ campaign_id: 800, status: "sequence_finished" }), { targetName: "ZQ2: Google + Custom 2 (Made-up)", clientTag: "ZQ1" }),
    { action: "attach", force: false });
  eq("a target name with no tag: the batch's tag", plan(lead({ campaign_id: 800, status: "sequence_finished" }), { targetName: "Untagged target" }),
    ran("800", FULL, "sequence_finished"));
  eq("no target name: the batch's tag", plan(lead({ campaign_id: 800, status: "sequence_finished" }), { targetName: null }), ran("800", FULL, "sequence_finished"));
  eq("the batch's tag in lower case", plan(lead({ campaign_id: 800, status: "sequence_finished" }), { targetName: null, clientTag: "zq1" }),
    ran("800", FULL, "sequence_finished"));
  eq("no target tag and no batch tag: no client, no guard (as today's own-campaign block)",
    plan(lead({ campaign_id: 800, status: "sequence_finished" }), { targetName: null, clientTag: null }), { action: "attach", force: false });

  console.log("  fails closed");
  eq("unknown entry status in the client's campaign: cannot confirm",
    plan(lead({ campaign_id: 800, status: "weird" })), { action: "blocked", reason: "cannot confirm this client's campaign #800 (entry status \"weird\")" });
  eq("no entry status in the client's campaign: cannot confirm",
    plan(lead({ campaign_id: 802 })), { action: "blocked", reason: "cannot confirm this client's campaign #802 (entry status \"none\")" });
  eq("a campaign Bison no longer has, where the lead finished: cannot confirm",
    plan(lead({ campaign_id: 999, status: "sequence_finished", emails_sent: 2 })),
    { action: "blocked", reason: "cannot confirm this client's campaign #999 (Bison no longer has it; the entry shows sequence_finished, 2 emails sent)" });
  eq("... the same with only emails sent", plan(lead({ campaign_id: 999, status: "in_sequence", emails_sent: 1 })).action, "blocked");
  eq("... but in sequence there, never emailed: it sends nothing more, forced as today",
    plan(lead({ campaign_id: 999, status: "in_sequence", emails_sent: 0 })), { action: "attach", force: true, holders: "#999" });
  eq("... and pending there, never emailed: attach", plan(lead({ campaign_id: 999, status: "pending" })), { action: "attach", force: false });
  eq("a campaign with no name, the lead pending in it (live): cannot confirm",
    plan(lead({ campaign_id: 805, status: "pending" })),
    { action: "blocked", reason: "cannot confirm this client's campaign #805 (Bison gives no name for it; the entry shows pending)" });
  eq("a campaign with no name, finished there: cannot confirm",
    plan(lead({ campaign_id: 806, status: "sequence_finished" })).action, "blocked");
  eq("a nameless ARCHIVED campaign, pending and never emailed there: attach", plan(lead({ campaign_id: 806, status: "pending" })), { action: "attach", force: false });
  eq("a nameless campaign, unknown entry status: cannot confirm", plan(lead({ campaign_id: 805, status: "weird" })).action, "blocked");
  eq("an entry with no campaign id, finished: cannot confirm",
    plan(lead({ status: "sequence_finished" })),
    { action: "blocked", reason: "cannot confirm this client's campaign #? (the entry has no campaign id; the entry shows sequence_finished)" });
  eq("an entry with no campaign id, bounced only: attach", plan(lead({ status: "bounced", emails_sent: 1 })), { action: "attach", force: false });

  console.log("  several entries");
  eq("already ran is named before still enrolled and cannot confirm",
    plan(lead({ campaign_id: 805, status: "pending" }, { campaign_id: 801, status: "sending_paused" }, { campaign_id: 800, status: "sequence_finished" })),
    ran("800", FULL, "sequence_finished"));
  eq("still enrolled is named before cannot confirm",
    plan(lead({ campaign_id: 805, status: "pending" }, { campaign_id: 801, status: "sending_paused" })),
    { action: "blocked", reason: "already in this client's campaign \"ZQ1: Outlook (Made-up)\" (#801) (sending_paused)" });
  eq("another client's finished entry beside the client's bounced one: attach",
    plan(lead({ campaign_id: 700, status: "sequence_finished", emails_sent: 4 }, { campaign_id: 800, status: "bounced", emails_sent: 1 })), { action: "attach", force: false });
  eq("bounced in the workspace is still Bison's own block, first",
    planTarget({ bisonLead: { id: 1, status: "bounced", lead_campaign_data: [{ campaign_id: 800, status: "sequence_finished" }] }, campaignId: 900, clientTag: "ZQ1", campaignInfo: info, force: true, targetName: TWO }),
    { action: "blocked", reason: "Bison: the lead is bounced in this workspace" });

  console.log("  what is read");
  const asked: string[] = [];
  planTarget({ bisonLead: lead({ campaign_id: 900, status: "in_sequence" }, { campaign_id: 700, status: "sequence_finished" }, { campaign_id: 801, status: "bounced" }, { campaign_id: 700, status: "x" }),
    campaignId: 900, clientTag: "ZQ1", campaignInfo: (id: string) => { asked.push(id); return info(id); }, force: true, targetName: TWO });
  eq("campaignInfo is asked only for other campaigns, never the target", asked.includes("900"), false);
  eq("otherCampaignIds: every other campaign once, any status, the target and missing ids left out",
    otherCampaignIds(lead({ campaign_id: 900, status: "in_sequence" }, { campaign_id: 700, status: "sequence_finished" }, { campaign_id: "801", status: "bounced" },
      { campaign_id: 700, status: "x" }, { status: "stopped" }), 900), ["700", "801"]);
  eq("otherCampaignIds: no data", otherCampaignIds(null, 1), []);
  eq("ranWhy: bounced with emails sent is not 'ran'", ranWhy({ status: "bounced", emails_sent: 9 }), null);
  eq("ranWhy: nothing", ranWhy({ status: "in_sequence", emails_sent: 0, replies: 0, interested: false }), null);
  eq("ranWhy: interested must be true (not a string)", ranWhy({ status: "in_sequence", interested: "true" }), null);
  eq("sameClientGuard with no client: null",
    sameClientGuard({ bisonLead: lead({ campaign_id: 800, status: "sequence_finished" }), campaignId: 900, client: null, campaignInfo: info }), null);
  eq("sameClientGuard alone never counts the target's own entry",
    sameClientGuard({ bisonLead: lead({ campaign_id: 900, status: "sequence_finished", emails_sent: 3 }), campaignId: 900, client: "ZQ1", campaignInfo: info }), null);
  eq("the status sets are disjoint", [...RAN_ENTRY_STATUSES].some((x) => ENROLLED_ENTRY_STATUSES.has(x)), false);
}

console.log("\nattach body");
eq("parallel on", attachBody(["11", "12"], true), { lead_ids: ["11", "12"], allow_parallel_sending: true });
eq("parallel off: exactly the old body", attachBody(["11"], false), { lead_ids: ["11"] });

console.log("\nspot check after a 2xx");
{
  const holds = new Set(["1", "2", "3", "4", "5"]);
  let reads = 0;
  const getLead = async (id: string) => { reads++; return { id, lead_campaign_data: holds.has(id) ? [{ campaign_id: 9, status: "in_sequence" }] : [] }; };
  const v = await verifyForced({ leadIds: ["1", "2", "3", "4", "5"], campaignId: 9, getLead, sample: 2 });
  eq("all landed: only the sample is read", [reads, v.landed.size, v.missing.size], [2, 5, 0]);
}
{
  const holds = new Set(["1", "3", "5"]);
  let reads = 0;
  const getLead = async (id: string) => { reads++; return { id, lead_campaign_data: holds.has(id) ? [{ campaign_id: 9, status: "in_sequence" }] : [] }; };
  const v = await verifyForced({ leadIds: ["1", "2", "3", "4", "5"], campaignId: 9, getLead, sample: 2 });
  eq("a miss in the sample: every forced lead is read, misses named", [reads, [...v.missing].sort(), v.landed.size], [5, ["2", "4"], 3]);
}
{
  const getLead = async (id: string) => (id === "1" ? undefined : id === "2" ? null : { id, lead_campaign_data: [{ campaign_id: 9, status: "in_sequence" }] });
  const v = await verifyForced({ leadIds: ["1", "2", "3"], campaignId: 9, getLead, sample: 5 });
  eq("unreadable counts as landed; a lead Bison lacks is missing", [[...v.landed].sort(), [...v.missing], v.unreadable], [["1", "3"], ["2"], 1]);
}

console.log("\nitem outcome");
const T = (...ids: string[]) => ids.map((id) => ({ id }));
eq("in its campaign: sent, no note", itemOutcome({ targets: T("7"), attached: new Set(["7"]), blocked: new Map() }), { status: "sent", error: null });
eq("not added: skipped with the reason", itemOutcome({ targets: T("7"), attached: new Set(), blocked: new Map([["7", "Bison: the lead is bounced in this workspace"]]) }),
  { status: "skipped", error: "Bison: the lead is bounced in this workspace" });
eq("one of two: sent, the other named", itemOutcome({ targets: T("7", "8"), attached: new Set(["7"]), blocked: new Map([["8", "why"]]) }),
  { status: "sent", error: "partial: not added to #8: why" });
eq("none of two: skipped, both named", itemOutcome({ targets: T("7", "8"), attached: new Set(), blocked: new Map([["7", "a"], ["8", "b"]]) }),
  { status: "skipped", error: "#7: a; #8: b" });
eq("a target still open: null (the item is retried)", itemOutcome({ targets: T("7", "8"), attached: new Set(["7"]), blocked: new Map() }), null);
eq("ids outside the targets are ignored", itemOutcome({ targets: T("7"), attached: new Set(["99"]), blocked: new Map() }), null);
eq("no targets: null", itemOutcome({ targets: [], attached: new Set(), blocked: new Map() }), null);

// ── A simulated install, run the way the worker runs a cycle ────────────────
// Bison's rule as measured live: bounced/unsubscribed never go in; a lead in
// sequence in another campaign goes in only with allow_parallel_sending; the
// call answers 2xx whenever ANY lead of the chunk went in, 422 when none did.
type Camp = { name: string; status: string; leads: Set<string> };
function install() {
  const camps = new Map<string, Camp>([
    ["100", { name: "AAA: Google + Custom (Cleaning Client)", status: "draft", leads: new Set() }],   // the target
    ["101", { name: "AAA: Outlook (Cleaning Client)", status: "draft", leads: new Set(["l6"]) }],     // own other bucket
    ["200", { name: "BBB: Google + Custom (Cleaning Client)", status: "active", leads: new Set(["l2", "l3", "l7"]) }],
    ["300", { name: "AAA: Google + Custom (Cleaning Client)", status: "archived", leads: new Set(["l8"]) }],
  ]);
  const status = new Map([["l4", "bounced"], ["l5", "unsubscribed"]]);
  const lead = (id: string): Lead => ({
    id, status: status.get(id) ?? "unverified",
    lead_campaign_data: [...camps].filter(([, c]) => c.leads.has(id)).map(([cid]) => ({ campaign_id: Number(cid), status: "in_sequence" })),
  });
  const attach = (cid: string, body: { lead_ids: string[]; allow_parallel_sending?: boolean }) => {
    const c = camps.get(cid)!;
    let added = 0;
    for (const id of body.lead_ids) {
      const l = lead(id)!;
      if (l.status === "bounced" || l.status === "unsubscribed") continue;
      if (c.leads.has(id)) continue;
      const busy = (l.lead_campaign_data ?? []).some((e) => String(e.campaign_id) !== cid && e.status === "in_sequence");
      if (busy && !body.allow_parallel_sending) continue;
      c.leads.add(id); added++;
    }
    if (added === 0) throw Object.assign(new Error("No leads were added because they are either in other sequences, have previously bounced, or unsubscribed"), { status: 422 });
  };
  return { camps, lead, attach };
}
async function cycle(force: boolean) {
  const bison = install();
  const target = "100";
  const items = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9"];
  bison.camps.get(target)!.leads.add("l9"); // pushed before, already in
  const ok = new Map<string, Set<string>>(), blocked = new Map<string, Map<string, string>>();
  const setOk = (i: string) => ok.set(i, new Set([target]));
  const setBlocked = (i: string, why: string) => blocked.set(i, new Map([[target, why]]));
  const entries: { item: string; forced: boolean }[] = [];
  for (const i of items) {
    const bl = bison.lead(i);
    const info = (id: string) => { const c = bison.camps.get(id); return c ? { name: c.name, status: c.status } : null; };
    const plan = planTarget({ bisonLead: bl, campaignId: target, clientTag: "AAA", campaignInfo: info, force });
    if (plan.action === "present") setOk(i);
    else if (plan.action === "blocked") setBlocked(i, plan.reason ?? "");
    else entries.push({ item: i, forced: plan.force === true });
  }
  try {
    bison.attach(target, attachBody(entries.map((e) => e.item), force));
    const forcedIds = entries.filter((e) => e.forced).map((e) => e.item);
    const v = await verifyForced({ leadIds: forcedIds, campaignId: target, getLead: async (id: string) => bison.lead(id), sample: 2 });
    for (const e of entries) {
      if (v.missing.has(e.item)) setBlocked(e.item, "not added");
      else setOk(e.item);
    }
  } catch {
    for (const e of entries) {
      try { bison.attach(target, attachBody([e.item], force)); setOk(e.item); } catch { setBlocked(e.item, "refused"); }
    }
  }
  const out = new Map(items.map((i) => [i, itemOutcome({ targets: T(target), attached: ok.get(i) ?? new Set(), blocked: blocked.get(i) ?? new Map() })]));
  const held = bison.camps.get(target)!.leads;
  const lies = items.filter((i) => (out.get(i)?.status === "sent") !== held.has(i));
  return { out, held, lies };
}

console.log("\nsimulated install, parallel ON (the client's choice)");
{
  const { out, held, lies } = await cycle(true);
  eq("recorded 'sent' <=> in the campaign, for every lead", lies, []);
  eq("another client's leads went in (l2, l3, l7), as did the archived-own one (l8)", ["l2", "l3", "l7", "l8"].every((i) => held.has(i)), true);
  eq("bounced and unsubscribed stayed out, with the reason", [out.get("l4")?.error, out.get("l5")?.error],
    ["Bison: the lead is bounced in this workspace", "Bison: the lead is unsubscribed in this workspace"]);
  eq("the lead in this client's other live campaign was not forced in", [held.has("l6"), out.get("l6")?.status], [false, "skipped"]);
  eq("the lead already in the campaign is simply sent", out.get("l9"), { status: "sent", error: null });
}
console.log("\nsimulated install, parallel OFF (the old behaviour, now told truthfully)");
{
  const { out, held, lies } = await cycle(false);
  eq("recorded 'sent' <=> in the campaign, for every lead", lies, []);
  eq("another client's leads stayed out", ["l2", "l3", "l7"].some((i) => held.has(i)), false);
  eq("…recorded as skipped, holder named", out.get("l2"), { status: "skipped", error: "Bison: in sequence in another campaign (BBB) and parallel sending is off" });
  eq("fresh leads still go in", [held.has("l1"), out.get("l1")?.status], [true, "sent"]);
}
console.log("\nthe old worker, for contrast: 2xx = everyone attached");
{
  const bison = install();
  const ids = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8"];
  bison.attach("100", { lead_ids: ids }); // 2xx: l1 went in
  const recordedSent = ids.length, reallyIn = ids.filter((i) => bison.camps.get("100")!.leads.has(i)).length;
  eq("old: 8 recorded sent, 1 really in (the 18 Nov gap in miniature)", [recordedSent, reallyIn], [8, 1]);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
