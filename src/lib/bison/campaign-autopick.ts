// Which of a client's campaigns the export popup ticks for the operator. The
// automatic push of promoted leads, client runs and share pushes pick their
// campaigns the same way.
//
// Client request (2026-11-18): with a client selected, the popup should open
// with that client's campaigns already ticked, so a push is one click. The
// worker sends each lead only to the ticked campaigns of its own side that its
// ESP bucket routes it to (the routing stamp, src/lib/bison/push-stamp.ts), so
// a wrong tick still sends leads somewhere wrong. The rule (TASK-5B Step 2,
// the per-provider buckets):
//
//   - the campaign is the client's: its name is "TAG: …" (exactly that tag,
//     then a colon — all 332 campaign names ever pushed to follow it, measured
//     2026-11-18). A bare prefix is not enough: "JPC" would take JPCA's,
//     JPC&A's and five other clients' campaigns.
//   - not a Nurture campaign, not archived (neither can receive a push).
//     Paused, completed and stopped campaigns count.
//   - on the client's own installs when it has them saved; otherwise every
//     install must be in ONE Bison group, as the push route requires.
//   - per install, on its side (the saved installs, else INSTALL_SIDE), each
//     campaign gets its role from its name, and the receivers rule says which
//     lead buckets it takes (routingPlan, src/lib/bison/esp-bucket.ts): the
//     campaign of a bucket takes it, else an old catch-all that covers it (an
//     old B2B "SEGs" the gateway buckets, the old B2C catch-all gmail and
//     other). Most specific wins, so an old catch-all and the new campaigns
//     can stand side by side while the new set is being made. A campaign
//     whose name names no bucket counts as "Google + Custom" on B2B and as
//     the old catch-all on B2C, which is how the push worker routes it.
//   - a CLASH is a lead bucket with two or more receivers on one install: two
//     "Outlook" campaigns (a client's March set and its June set), two
//     Mimecast ones, an old and a new "Google + Custom", or two old
//     catch-alls sharing a bucket nothing more specific takes. Each would get
//     the same leads, and Bison refuses a lead already in another sequence on
//     that install. Which one is meant is the operator's call, so nothing is
//     ticked. Clashes are counted once per install and set of receivers: two
//     old SEGs make one clash, not one per gateway.
//   - with no clash, every campaign that takes at least one lead bucket is
//     ticked. The others are LEFT unticked and named, with why: a SEGs or
//     gateway name on a B2C install takes no lead there, and an old catch-all
//     whose every bucket has a campaign of its own takes nothing.
//   - nothing to tick and no clash (the client's only campaigns are SEGs on a
//     B2C install): nothing is ticked, and the reason names them.
//
// So a pick is at most the 7 B2B and 3 B2C campaigns of the per-provider set
// (MAX_CAMPAIGNS, src/lib/bison/push-batch-core.ts). The pick's campaigns and
// the ones left out together are the set the push stamp works the routing out
// over (stampCampaigns' shadow).
//
// Pure, no React — scripts/test-campaign-autopick.mts covers it.

import { isNurtureCampaign } from "./campaigns";
import { isArchivedCampaign, type CampaignMetaLike } from "./campaign-meta";
import { bucketLabel, routingPlan } from "./esp-bucket";
import type { PushSide } from "./push-stamp";

export interface PickableCampaign extends CampaignMetaLike {
  name?: string;
  instance_url?: string;
}

export interface ClientInstalls {
  b2b_instance?: string | null;
  b2c_instance?: string | null;
}

/** A campaign of the client's that the pick leaves unticked, and why (LEFT_WHY). */
export interface AutoPickLeft<C> {
  campaign: C;
  why: string;
}

export interface AutoPick<C> {
  /** The campaigns to tick: each takes at least one lead bucket. Empty on a clash, or when none can take a lead. */
  picked: C[];
  /** Why nothing was ticked (null when `picked` is non-empty). */
  blocked: string | null;
  /**
   * The client's other campaigns the rule looked at, unticked, with why. Filled
   * whenever there is no clash (also when that leaves nothing to tick), in the
   * order the campaigns came; empty when the pick stopped earlier.
   */
  left: AutoPickLeft<C>[];
}

/** Why a campaign is left unticked. */
export const LEFT_WHY = Object.freeze({
  /** A SEGs or gateway name on a B2C install: no B2C lead has a gateway bucket. */
  noLeadOnB2c: "takes no lead on a B2C install",
  /** An old catch-all whose every bucket has a campaign of its own on the install. */
  shadowed: "every lead it would take has a campaign of its own",
});

// Each install's Bison group, and its fixed side. Copies of BISON_GROUPS in
// scripts/lib/bison-groups.mjs (browser code does not import from scripts/);
// test-campaign-autopick.mts fails when they differ.
export const INSTALL_GROUP: Readonly<Record<string, number>> = {
  "app.outboundhero.co": 1,
  "personal.cleaningoutbound.com": 1,
  "app.facilityreach.com": 2,
  "personal.outboundclean.com": 2,
};
export const INSTALL_SIDE: Readonly<Record<string, PushSide>> = {
  "app.outboundhero.co": "b2b",
  "personal.cleaningoutbound.com": "b2c",
  "app.facilityreach.com": "b2b",
  "personal.outboundclean.com": "b2c",
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const domain = (v: unknown) =>
  String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

/** The campaign is named for this client: "TAG: …" (case and spaces before the colon ignored). */
export function isClientCampaign(name: unknown, tag: string): boolean {
  const t = tag.trim();
  if (!t) return false;
  return new RegExp("^\\s*" + escapeRegex(t) + "\\s*:", "i").test(String(name ?? ""));
}

/**
 * The client's main campaigns that are not archived: named "TAG: …", not
 * Nurture, not archived (paused, completed and stopped ones count), on any
 * install. What the pick starts from, and the set a share push stamps its
 * routing over (stampCampaigns' shadow) while it picks from the Active and
 * Draft ones only.
 */
export function clientMainCampaigns<C extends PickableCampaign>(campaigns: readonly C[], tag: string): C[] {
  return campaigns.filter((c) => isClientCampaign(c.name, tag) && !isNurtureCampaign(c.name) && !isArchivedCampaign(c));
}

/**
 * The left-out campaigns as the popup note and the automated pushes' answers
 * name them: "TAG: SEGs (Cleaning Client) on personal.cleaningoutbound.com
 * (takes no lead on a B2C install)", joined with "; ". "" when there are none.
 */
export function leftOutText<C extends PickableCampaign>(left: readonly AutoPickLeft<C>[]): string {
  return left.map((l) => `${l.campaign.name ?? l.campaign.id} on ${domain(l.campaign.instance_url)} (${l.why})`).join("; ");
}

export function autoPickCampaigns<C extends PickableCampaign>(
  campaigns: C[],
  tag: string,
  installs?: ClientInstalls | null,
): AutoPick<C> {
  const none = (blocked: string, left: AutoPickLeft<C>[] = []): AutoPick<C> => ({ picked: [], blocked, left });

  let own = clientMainCampaigns(campaigns, tag);
  if (own.length === 0) return none(`no campaign is named "${tag}: …"`);

  const savedB2b = domain(installs?.b2b_instance);
  const savedB2c = domain(installs?.b2c_instance);
  const saved = [savedB2b, savedB2c].filter(Boolean);
  if (saved.length > 0) {
    own = own.filter((c) => saved.includes(domain(c.instance_url)));
    if (own.length === 0) return none(`none of ${tag}'s campaigns are on its installs (${saved.join(", ")})`);
  } else {
    // 0 = an install in no group.
    const groups = new Set(own.map((c) => INSTALL_GROUP[domain(c.instance_url)] ?? 0));
    if (groups.size !== 1 || groups.has(0)) return none(`${tag}'s campaigns are not all on one Bison group's installs`);
  }

  // An install's side: the saved installs, else its fixed side. The checks above
  // leave only saved installs, or installs of one group, so the b2b fallback is
  // never reached.
  const sideOf = (d: string): PushSide =>
    savedB2b && d === savedB2b ? "b2b" : savedB2c && d === savedB2c ? "b2c" : (INSTALL_SIDE[d] ?? "b2b");

  // Positions in `own`, per install, in the order the installs first appear.
  const byInstall = new Map<string, number[]>();
  own.forEach((c, i) => {
    const d = domain(c.instance_url);
    byInstall.set(d, [...(byInstall.get(d) ?? []), i]);
  });

  const clashes: string[] = [];
  const takes = own.map(() => false);
  const why: string[] = own.map(() => "");
  for (const [d, at] of byInstall) {
    const side = sideOf(d);
    // Roles from the names only: a field a Bison row happens to carry never decides.
    const plan = routingPlan(at.map((i) => ({ name: own[i].name })), side);
    for (const k of plan.clashes) clashes.push(`${k.campaigns.length} ${bucketLabel(k.role, side)} campaigns on ${d}`);
    plan.entries.forEach((e, j) => {
      const i = at[j];
      takes[i] = e.covers.length > 0;
      if (!takes[i]) why[i] = side === "b2c" && e.role === "seg" ? LEFT_WHY.noLeadOnB2c : LEFT_WHY.shadowed;
    });
  }
  if (clashes.length > 0) {
    const more = clashes.length > 1 ? ` (and ${clashes.length - 1} more like it)` : "";
    return none(`${clashes[0]}${more}, so tick the ones to use`);
  }

  const picked = own.filter((_, i) => takes[i]);
  const left = own.flatMap((c, i) => (takes[i] ? [] : [{ campaign: c, why: why[i] }]));
  if (picked.length === 0) return none(`none of ${tag}'s campaigns can take a lead: ${leftOutText(left)}`, left);
  return { picked, blocked: null, left };
}
