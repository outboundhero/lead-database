// Will this push reach both of the client's installs? What the export popup
// warns about before a push, so an operator is not surprised after it.
//
// Why (2026-12-12): five clients' B2B campaigns were all archived in Bison
// (2026-12-07/08). The popup hides archived campaigns and pre-ticked only the
// B2C set, and "Sync campaigns" could not bring the B2B ones back, so the
// operator could not tell why the B2B install was missing. The push worker now keeps the
// B2B/B2C split for a client with both installs saved even when the push has
// campaigns on one install only (scripts/lib/push-side.mjs): the other side's
// leads are skipped. This names that side, and says when the reason is that
// the client has no live campaign there.
//
// Pure, no React: scripts/test-side-coverage.mts covers it. It reads the same
// rules as the pre-selection (campaign-autopick.ts) without changing them.

import { isNurtureCampaign } from "./campaigns";
import { isArchivedCampaign, type CampaignMetaLike } from "./campaign-meta";
import { isClientCampaign, type ClientInstalls } from "./campaign-autopick";

export interface CoverageCampaign extends CampaignMetaLike {
  name?: string;
  instance_url?: string;
}

export interface SideCount {
  side: "b2b" | "b2c";
  install: string;
  /** The client's live main campaigns on this install (named "TAG: …", not Nurture, not archived). */
  live: number;
  /** Its archived main campaigns there. */
  archived: number;
  /** Ticked campaigns on this install that can send (archived ones are dropped at confirm). */
  ticked: number;
}

const domain = (v: unknown) =>
  String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

const LABEL = { b2b: "B2B", b2c: "B2C" } as const;
const LEADS = { b2b: "business-email", b2c: "personal-email" } as const;

/**
 * Per side: the client's live and archived main campaigns on that install,
 * and how many ticked campaigns are there. Warnings only when the client has
 * BOTH installs saved and at least one live campaign is ticked; nothing ticked
 * is the popup's ordinary "pick a campaign" state.
 */
export function sideCoverage(
  campaigns: CoverageCampaign[],
  tag: string,
  installs: ClientInstalls | null | undefined,
  ticked: CoverageCampaign[],
): { sides: SideCount[]; warnings: string[] } {
  const b2b = domain(installs?.b2b_instance);
  const b2c = domain(installs?.b2c_instance);
  if (!tag.trim() || !b2b || !b2c || b2b === b2c) return { sides: [], warnings: [] };

  const mains = campaigns.filter((c) => isClientCampaign(c.name, tag) && !isNurtureCampaign(c.name));
  const live = (c: CoverageCampaign) => !isArchivedCampaign(c);
  const tickedLive = ticked.filter(live);

  const sides: SideCount[] = (["b2b", "b2c"] as const).map((side) => {
    const install = side === "b2b" ? b2b : b2c;
    const here = (c: CoverageCampaign) => domain(c.instance_url) === install;
    return {
      side,
      install,
      live: mains.filter((c) => here(c) && live(c)).length,
      archived: mains.filter((c) => here(c) && !live(c)).length,
      ticked: tickedLive.filter(here).length,
    };
  });

  const warnings: string[] = [];
  if (tickedLive.length > 0) {
    for (const s of sides) {
      if (s.ticked > 0) continue;
      if (s.live === 0) {
        const archived = s.archived > 0 ? ` (${s.archived} archived in Bison)` : "";
        warnings.push(
          `${tag} has no live campaign on its ${LABEL[s.side]} install, ${s.install}${archived}. ` +
          `Its ${LEADS[s.side]} leads will be skipped until one is restored or created there.`,
        );
      } else {
        warnings.push(
          `No campaign on ${tag}'s ${LABEL[s.side]} install (${s.install}) is ticked, so its ${LEADS[s.side]} leads will be skipped.`,
        );
      }
    }
  }
  return { sides, warnings };
}
