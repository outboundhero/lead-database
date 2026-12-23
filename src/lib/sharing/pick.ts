import {
  autoPickCampaigns,
  clientMainCampaigns,
  isClientCampaign,
  leftOutText,
  type AutoPickOverflow,
  type ClientInstalls,
  type PickableCampaign,
} from "@/lib/bison/campaign-autopick";
import { campaignStatus } from "@/lib/bison/campaign-meta";
import type { RoleBucket, Routing } from "@/lib/bison/esp-bucket";
import { normalizeDomain } from "@/lib/bison/keys";
import { stampCampaigns, type PushSide } from "@/lib/bison/push-stamp";
import { sideCampaignsByInstall } from "../../../scripts/lib/bison-groups.mjs";

// Which of a receiving client's campaigns a share push goes into (plan 1.8).
// Pure, no database and no Bison: scripts/test-share-push.mjs covers it.
//
//   1. Only Active or Draft campaigns (the client decided 2026-09-29 that a
//      lead only ever goes into one of those; scripts/queue-repush.mts keeps
//      the same two), and that BEFORE the pick, so the clash rule only sees
//      campaigns that can take a lead: a paused twin never blocks a share.
//   2. autoPickCampaigns (src/lib/bison/campaign-autopick.ts), the export
//      popup's pre-selection (TASK-5B Step 2, the per-provider buckets): every
//      campaign that takes a lead bucket, or none when two would take the same
//      leads, with the reason. The campaigns it leaves unticked (a SEGs
//      campaign on a B2C install, an old catch-all whose every bucket has a
//      campaign of its own) are named in leftOut.
//   3. Each picked campaign stamped with its side, bucket and routing
//      (src/lib/bison/push-stamp.ts). The routing (the lead buckets each
//      campaign takes) is worked out over the client's main campaigns that
//      are not archived, PAUSED ONES INCLUDED (stampCampaigns' shadow), not
//      over the picked ones only. So while a bucket's own campaign exists but
//      is not Active or Draft (a Proofpoint campaign paused by the SEG hold),
//      no picked campaign takes that bucket, an Active old "SEGs" included:
//      the worker skips those leads (no campaign for the "proofpoint" bucket),
//      and the share holds them and tries them again later
//      (scripts/lib/share/settle.mjs). That is the hold. A campaign off the
//      client's saved installs takes its install's fixed side (the picked
//      installs are then always in one group, autoPickCampaigns sees to that).
//   4. The picked campaigns by side. A lead goes only to campaigns on its own
//      side's install: the push holds a lead whose side has none ("no B2C
//      campaign"), so a freemail address never lands in a B2B campaign.
//   5. With the overflow rule on for the client (`overflow`, overflowFor of
//      scripts/lib/campaign-overflow.mjs), two Active or Draft campaigns of
//      one role are no clash: the one under the cap is picked (2 above). The
//      others are named in leftOut and listed in overflowLosers, so the push
//      also drops a lead the Bison mirror shows in one of them: the full
//      campaign keeps its contacts, and none is sent the same copy twice.

/** Bison statuses a share may go into. */
export const SHARE_CAMPAIGN_STATUSES: readonly string[] = ["active", "draft"];

/** A campaign as a share push batch stores it (push_batches.campaigns). */
export interface ShareCampaign {
  id: number | string;
  name?: string;
  instance_url: string;
  workspace_name?: string;
  /** Its role on its install's side, when its name names one (stampCampaigns). */
  bucket?: RoleBucket;
  side?: PushSide;
  /** The lead buckets it takes, { v: 2, side, covers } (stampCampaigns); absent on an unrouted batch. */
  routing?: Routing;
}

export interface SharePick {
  /** The picked campaigns of each side, stamped; an empty list when that side has none. */
  bySide: Record<PushSide, ShareCampaign[]>;
  /** Why nothing was picked; null when something was. */
  blocked: string | null;
  /** The client's own campaigns left out before the pick for their status (paused, completed and the like). */
  notLive: number;
  /**
   * The client's Active or Draft campaigns the pick left unticked, with why,
   * as the popup names them (leftOutText): "TAG: SEGs (Cleaning Client) on
   * personal.cleaningoutbound.com (takes no lead on a B2C install)". null when
   * none was left out, or when nothing was picked (blocked names them then).
   */
  leftOut: string | null;
  /**
   * Only when the overflow rule left a duplicate out (5 above): the campaigns
   * it left out, whose contacts the push leaves alone. Absent otherwise.
   */
  overflowLosers?: Array<{ id: number | string; instance_url: string }>;
}

export function pickShareCampaigns(
  rows: Array<Record<string, unknown>>,
  receiver: string,
  installs: ClientInstalls | null | undefined,
  overflow: AutoPickOverflow | null = null,
): SharePick {
  const empty = (blocked: string, notLive = 0): SharePick => ({ bySide: { b2b: [], b2c: [] }, blocked, notLive, leftOut: null });
  const usable = rows.filter(
    (r) => r && typeof r === "object" && /^\d+$/.test(String(r.id ?? "")) && typeof r.instance_url === "string" && r.instance_url
  ) as unknown as Array<PickableCampaign & { workspace_name?: unknown }>;
  const live = usable.filter((c) => SHARE_CAMPAIGN_STATUSES.includes(campaignStatus(c)));
  // The client's own campaigns (named "TAG: ...") left out for their status.
  const notLive = usable.filter((c) => !live.includes(c) && isClientCampaign(c.name, receiver)).length;
  const { picked, blocked, left } = autoPickCampaigns(live, receiver, installs, overflow);
  if (picked.length === 0) {
    const why = blocked ?? "no campaign was picked";
    const ownLive = live.some((c) => isClientCampaign(c.name, receiver));
    // Say so when the client's only campaigns are not Active or Draft.
    return empty(notLive > 0 && !ownLive ? `${why} (${notLive} of its campaigns are not Active or Draft)` : why, notLive);
  }
  const campaigns: ShareCampaign[] = picked.map((c) => ({
    id: c.id,
    ...(typeof c.name === "string" ? { name: c.name } : {}),
    instance_url: normalizeDomain(String(c.instance_url)),
    ...(typeof c.workspace_name === "string" ? { workspace_name: c.workspace_name } : {}),
  }));
  // The routing over the client's main campaigns that are not archived, paused ones included: the hold (3 above).
  stampCampaigns(campaigns, installs ?? {}, clientMainCampaigns(usable, receiver));
  if (campaigns.some((c) => !c.side)) {
    const { group } = sideCampaignsByInstall(campaigns) as { group: number | null };
    if (group === null) return empty(`${receiver}'s picked campaigns are not on the two installs of one Bison group`, notLive);
  }
  const losers = left.filter((l) => l.lostTo).map((l) => ({ id: l.campaign.id, instance_url: normalizeDomain(String(l.campaign.instance_url)) }));
  return {
    bySide: { b2b: campaigns.filter((c) => c.side === "b2b"), b2c: campaigns.filter((c) => c.side === "b2c") },
    blocked: null,
    notLive,
    leftOut: left.length > 0 ? leftOutText(left) : null,
    ...(losers.length > 0 ? { overflowLosers: losers } : {}),
  };
}
