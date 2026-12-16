import { installRole } from "../../../scripts/lib/bison-groups.mjs";
import { isNurtureCampaign } from "./campaigns";
import { isArchivedCampaign, type CampaignMetaLike } from "./campaign-meta";
import { LEAD_BUCKETS, LEGACY_BUCKETS, routingPlan, suggestBucketFromName, type RoleBucket, type Routing } from "./esp-bucket";
import { normalizeDomain } from "./keys";

// The routing a push batch carries, decided once when it is queued: each
// campaign's side, its ESP bucket and its routing stamp, and the split of a
// lead id list by side. One place for every web writer: the export push route
// (src/app/api/bison/push-batch/route.ts), the share push
// (src/lib/sharing/pick.ts), the automatic push of promoted leads
// (src/lib/companies/promote-push.ts) and client runs
// (src/lib/client-runs/push.ts), so all of them route a lead the same way.
// CLAUDE.md "Campaign routing: side + bucket" explains the two axes.
//
//   side:    b2b or b2c, from the campaign's install against the client's
//            saved installs (client_tags.b2b_instance, b2c_instance). A
//            campaign on neither keeps no side here; the caller sides it by
//            its install's fixed role when every install is in one group
//            (sideCampaignsByInstall, scripts/lib/bison-groups.mjs).
//   bucket:  the campaign's role under the per-provider rules (TASK-5B Step 2,
//            src/lib/bison/esp-bucket.ts), on the side of its install: a
//            bucket the caller gave when it is valid on that side, else the
//            one the label of its NAME gives there ("TAG: Mimecast (Cleaning
//            Client)" is mimecast on a B2B install). A caller's bucket that
//            is not valid on the side is dropped (and logged), and the name
//            decides. A name that names no bucket gets none.
//   routing: { v: 2, side, covers }: the lead buckets the campaign takes, by
//            the receivers rule over the set S of the client's campaigns on
//            its install (routingPlan: an exact campaign of a bucket takes
//            it, else an old catch-all that covers it). S is the batch's own
//            campaigns, or, when the caller gives a shadow, those and the
//            shadow's (the client's non-archived main campaigns, paused ones
//            included). The worker attaches a lead only to the campaigns
//            whose covers hold its bucket (scripts/lib/push-side.mjs,
//            routeLead), so a catch-all never takes a bucket whose own
//            campaign exists but is paused or left out of the batch: the
//            lead waits (the hold). routing.side is the campaign's side, else
//            its install's fixed side (installRole), else b2b. It is a field
//            of its own because the side above also drives the worker's
//            one-install split, which must not change.
//            A batch none of whose campaigns names a bucket (nor any of the
//            shadow's on its installs) stays unrouted, as before: no bucket,
//            no routing, every lead to every campaign of its side.
//   split:   a lead is B2C when its address is on a freemail domain
//            (freemail_domains), else B2B, as the push worker and
//            fn_lead_filter_conditions decide it.

export type PushSide = "b2b" | "b2c";

export interface StampableCampaign {
  /** Bison's id: matches a campaign of the batch to its row in the shadow. */
  id?: number | string;
  name?: string;
  instance_url: string;
  bucket?: RoleBucket;
  side?: PushSide;
  routing?: Routing;
}

/**
 * A campaign of the set the covers are worked out over besides the batch's
 * own (stampCampaigns' shadow): a row as Bison lists it. Only its name, install,
 * id and status are read: its role always comes from its name.
 */
export interface ShadowCampaign {
  id?: unknown;
  name?: unknown;
  instance_url?: unknown;
  status?: unknown;
}

export interface SavedInstalls {
  b2b_instance?: string | null;
  b2c_instance?: string | null;
}

/** Something that runs a query: a pg Pool or a client inside a transaction. */
export interface Queryable {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** "b2b" or "b2c", else null. */
const sideOrNull = (v: unknown): PushSide | null => (v === "b2b" || v === "b2c" ? v : null);

/** The roles a campaign can have on a side: its lead buckets and the two old catch-alls. */
const rolesOn = (side: PushSide): readonly string[] => [...LEAD_BUCKETS[side], ...LEGACY_BUCKETS];

/** What routingPlan reads of a campaign: its name, and a bucket only when a caller gave a valid one. */
interface PlanCopy {
  name: unknown;
  bucket?: RoleBucket;
}

/**
 * Stamps each campaign's side (from the client's saved installs), bucket and
 * routing (see the note above). Mutates the campaigns; returns the saved
 * installs as bare domains ("" when not saved).
 *
 * @param campaigns  the batch's campaigns
 * @param installs   the client's saved installs; {} for a push without a client
 * @param shadow     the set S the covers are worked out over, besides the
 *                   batch's own campaigns: the client's main campaigns that
 *                   are not archived, paused ones included (autopick's picked
 *                   and left, or clientMainCampaigns in campaign-autopick.ts).
 *                   Only its rows on the batch's installs count; Nurture and
 *                   archived rows are left out, and a row of a campaign the
 *                   batch names is read from the batch. Without it, S is the
 *                   batch's own campaigns (the export popup's ticks).
 */
export function stampCampaigns<C extends StampableCampaign>(
  campaigns: C[],
  installs: SavedInstalls,
  shadow?: readonly ShadowCampaign[] | null,
): { b2b: string; b2c: string } {
  const b2b = normalizeDomain(String(installs.b2b_instance ?? ""));
  const b2c = normalizeDomain(String(installs.b2c_instance ?? ""));
  for (const c of campaigns) {
    if (b2b && c.instance_url === b2b) c.side = "b2b";
    else if (b2c && c.instance_url === b2c) c.side = "b2c";
    // No side when the campaign is on neither of the client's installs: see the note above.
  }

  // An install's side for the routing: the saved installs, else its fixed side, else b2b.
  const fixedSide = (install: string): PushSide => {
    if (b2b && install === b2b) return "b2b";
    if (b2c && install === b2c) return "b2c";
    return sideOrNull((installRole(install) as { side?: unknown } | null)?.side) ?? "b2b";
  };

  // S per install and side: the batch's campaigns first (a campaign named twice
  // counts once), then the shadow's other rows on the same install.
  const groups = new Map<string, { side: PushSide; copies: PlanCopy[]; at: Map<string, number> }>();
  const slots = campaigns.map((c) => {
    const install = normalizeDomain(String(c.instance_url ?? ""));
    const side = sideOrNull(c.side) ?? fixedSide(install);
    const raw: unknown = c.bucket;
    const given = typeof raw === "string" && rolesOn(side).includes(raw) ? (raw as RoleBucket) : null;
    if (given === null && raw !== undefined && raw !== null && raw !== "") {
      console.warn(
        `[push-stamp] campaign ${String(c.id ?? c.name ?? "?")} on ${install || "no install"}: bucket "${String(raw)}" ` +
          `is not a ${side.toUpperCase()} bucket, so its name decides`,
      );
    }
    const gk = `${install}|${side}`;
    if (!groups.has(gk)) groups.set(gk, { side, copies: [], at: new Map() });
    const g = groups.get(gk)!;
    const id = c.id === undefined || c.id === null || c.id === "" ? null : String(c.id);
    let index = id === null ? undefined : g.at.get(id);
    if (index === undefined) {
      index = g.copies.push(given ? { name: c.name, bucket: given } : { name: c.name }) - 1;
      if (id !== null) g.at.set(id, index);
    }
    return { c, side, gk, index, names: given !== null || suggestBucketFromName(c.name, side) !== null };
  });
  for (const row of Array.isArray(shadow) ? shadow : []) {
    if (row === null || typeof row !== "object" || isNurtureCampaign(row.name) || isArchivedCampaign(row as CampaignMetaLike)) continue;
    const install = normalizeDomain(String(row.instance_url ?? ""));
    const g = groups.get(`${install}|${fixedSide(install)}`);
    if (!g) continue; // an install the batch does not name
    const id = row.id === undefined || row.id === null || row.id === "" ? null : String(row.id);
    if (id !== null && g.at.has(id)) continue; // the batch names it: read from the batch
    const index = g.copies.push({ name: row.name }) - 1;
    if (id !== null) g.at.set(id, index);
  }

  // Routed when any campaign of S names a bucket; else unrouted, as before.
  const routed = [...groups.values()].some((g) => g.copies.some((x) => x.bucket !== undefined || suggestBucketFromName(x.name, g.side) !== null));
  const plans = new Map([...groups].map(([gk, g]) => [gk, routed ? routingPlan(g.copies, g.side) : null]));
  for (const { c, side, gk, index, names } of slots) {
    const entry = plans.get(gk)?.entries[index];
    if (!entry) {
      delete c.bucket;
      delete c.routing; // the stamp is the only writer of a routing stamp
      continue;
    }
    if (names) c.bucket = entry.role;
    else delete c.bucket;
    c.routing = { v: 2, side, covers: [...entry.covers] };
  }
  return { b2b, b2c };
}

const FREEMAIL = `split_part(lower(l.email), '@', 2) in (select domain from freemail_domains)`;

/**
 * Of these lead ids, the ones whose address is on this side (the export push
 * route's emailSide split). A lead that is gone, or has no email, is on
 * neither side.
 */
export async function idsOfSide(db: Queryable, ids: string[], side: PushSide): Promise<string[]> {
  const inOrNot = side === "b2c" ? "in" : "not in";
  const { rows } = await db.query(
    `select l.id from leads l
      where l.id = any($1::uuid[])
        and split_part(lower(l.email), '@', 2) ${inOrNot} (select domain from freemail_domains)`,
    [ids]
  );
  return rows.map((r) => r.id as string);
}

/**
 * The side of each of these leads, by the same split. A lead that is gone, or
 * has no email, is left out of the map.
 */
export async function sidesOfLeads(db: Queryable, ids: string[]): Promise<Map<string, PushSide>> {
  const out = new Map<string, PushSide>();
  if (!ids.length) return out;
  const { rows } = await db.query(
    `select l.id, ${FREEMAIL} as b2c
       from leads l
      where l.id = any($1::uuid[]) and l.email is not null and l.email <> ''`,
    [ids]
  );
  for (const r of rows) {
    if (r.b2c === true) out.set(r.id as string, "b2c");
    else if (r.b2c === false) out.set(r.id as string, "b2b");
  }
  return out;
}
