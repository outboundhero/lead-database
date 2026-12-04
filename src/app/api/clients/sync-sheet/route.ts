import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getPool } from "@/lib/db/pool";
import { logAudit } from "@/lib/api/log-audit";
import { parseServiceAccount, getAccessToken, sheetsGet, readRange, tabTitleByGid } from "@/lib/google/sheets";
import {
  BISON_GROUPS, GROUPS_TAB_GID, GROUPS_TAB_RENDER, ONBOARDING_SHEET_DEFAULT, churnReport, groupsTabA1,
  lockClientTagsSync, parseGroupsTab, recordGroupsTab,
} from "../../../../../scripts/lib/bison-groups.mjs";
import {
  ONBOARDING_RANGE, buildClientList, maxRemovalsFrom, parseOnboardingRoster, removals, tooManyRemovalsMessage,
} from "../../../../../scripts/lib/onboarding-roster.mjs";

// POST /api/clients/sync-sheet — on-demand FULL client sync, same merge as the
// 6-hourly client-sync cron (scripts/sync-clients-from-sheet.mjs), so a client
// added or churned in the sheet shows up now instead of within 6 hours.
//
// The client list (2026-12-04) is the onboarding workbook's "Onboarding Form
// Responses" tab, the sheet every platform uses: its clients, statuses, types
// and names (scripts/lib/onboarding-roster.mjs, the cron's merge too). The
// other sources only fill in a client that tab lists:
//   1. CLIENTS_SHEET_ID "Sheet1" cols A/B      -> group/instance pair
//   2. optional owner tab (same book)           -> owner
//   3. tracker "Groups" tab (2026-11-18)        -> the group of every client it
//      lists, over Sheet1's (Sheet1 had drifted: CCGNWA/CCHS). Unreadable -> no
//      group is written at all, so saved groups are kept.
// The "Client Tracker" tab is no longer read.
// Then one transaction: upsert-with-COALESCE (a client with no group never
// clears an instance mapping) and delete the clients the onboarding tab no
// longer lists, refused (409) when that is more than CLIENT_SYNC_MAX_REMOVALS
// (default 25) — identical
// semantics to the cron, so running both concurrently converges to the same row.
//
// Churn dates (2026-11-20, migration 132): the Groups tab is read with raw
// values (a date cell comes as a day number), and a good read is recorded in
// the same transaction, after the upsert and the delete: which clients the
// tab lists and each listed client's Churn Date cell (recordGroupsTab). Not
// when the tab could not be read. The three readers of the tab take one lock,
// so their writes never cross. The answer's groupsTab says what the churn
// cells held, and warnings say what was not recorded.

export const maxDuration = 120;

const GROUPS = BISON_GROUPS as Record<number, { b2b: string; b2c: string }>;

interface ClientRow {
  tag: string;
  group_no: number | null;
  b2b: string | null;
  b2c: string | null;
  owner: string | null;
  status: string | null;
  name: string;
  client_type: string | null;
  source: string;
}

export async function POST() {
  const server = await createClient();
  const { data: { user } } = await server.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createAdminClient();
  const { data: profile } = await admin
    .from("user_profiles").select("email, role").eq("id", user.id).single();
  if (!profile || !["owner", "admin", "manager"].includes(profile.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const saB64 = process.env.GOOGLE_SERVICE_ACCOUNT_B64;
  const sheetId = process.env.CLIENTS_SHEET_ID;
  if (!saB64 || !sheetId) {
    return NextResponse.json(
      { error: "GOOGLE_SERVICE_ACCOUNT_B64 / CLIENTS_SHEET_ID are not configured on this service." },
      { status: 503 }
    );
  }

  const warnings: string[] = [];
  let groupsTab: ReturnType<typeof parseGroupsTab> | null = null; // set only when the Groups tab was read
  let list: ClientRow[];
  try {
    const token = await getAccessToken(parseServiceAccount(saB64));

    // The client list: the onboarding tab. Required: a run that cannot read it writes nothing.
    const onboardingSheetId =
      process.env.CLIENT_TRACKER_SHEET_ID || process.env.ONBOARDING_SHEET_ID || ONBOARDING_SHEET_DEFAULT;
    const roster = parseOnboardingRoster(await readRange(token, onboardingSheetId, ONBOARDING_RANGE));
    if (roster.error !== undefined) throw new Error(roster.error);
    if (roster.twice.length) {
      warnings.push(`On more than one row of the onboarding tab (the later row taken): ${roster.twice.join(", ")}.`);
    }
    if (!roster.nameColumn) warnings.push("The onboarding tab has no Company Name column, so every name is the tag.");

    // 1. Groups sheet: two columns of tags, for the Bison group of listed clients.
    const sheet1 = await readRange(token, sheetId, "Sheet1!A1:B400");

    // 2. Optional owner tab in the same workbook (owner only; the status is the onboarding tab's).
    let owners: string[][] | null = null;
    try {
      const meta = await sheetsGet<{ sheets?: Array<{ properties?: { title?: string } }> }>(
        token, `${sheetId}?fields=sheets.properties.title`
      );
      const extra = (meta.sheets ?? [])
        .map((s) => s.properties?.title ?? "")
        .find((t) => /project|added|owner/i.test(t));
      if (extra) owners = await readRange(token, sheetId, `'${extra.replace(/'/g, "''")}'!A1:K400`);
    } catch (e) {
      warnings.push(`owner tab skipped: ${e instanceof Error ? e.message : e}`);
    }

    // 3. Groups tab: the group the team keeps current wins over Sheet1. Raw
    //    values, so a churn date cell comes as a day number.
    try {
      const groupsSheetId = process.env.ONBOARDING_SHEET_ID || ONBOARDING_SHEET_DEFAULT;
      const title = await tabTitleByGid(token, groupsSheetId, GROUPS_TAB_GID);
      const parsed = parseGroupsTab(await readRange(token, groupsSheetId, groupsTabA1(title), GROUPS_TAB_RENDER));
      if (parsed.error || !parsed.groups) throw new Error(parsed.error ?? "no groups parsed");
      groupsTab = parsed;
    } catch (e) {
      warnings.push(
        `Groups tab unreadable (${e instanceof Error ? e.message : e}): no groups and no churn dates written this run.`
      );
    }

    const built = buildClientList({
      roster: roster.clients, sheet1, owners,
      groupsTab: groupsTab && groupsTab.groups ? { groups: groupsTab.groups as Map<string, number> } : null,
      groups: GROUPS,
    });
    list = built.list as ClientRow[];
    if (built.notOnRoster.sheet1.length) {
      warnings.push(`Sheet1 tags not on the onboarding tab, so not clients: ${built.notOnRoster.sheet1.join(", ")}.`);
    }
  } catch (e) {
    return NextResponse.json(
      { error: `Could not read the client sheets: ${e instanceof Error ? e.message : String(e)}` },
      { status: 502 }
    );
  }
  if (list.length === 0) {
    return NextResponse.json(
      { error: "Refusing to sync: 0 client tags parsed (sheet read likely failed)." },
      { status: 502 }
    );
  }

  const pool = getPool();
  const conn = await pool.connect();
  let removed = 0;
  let removedTags: string[] = [];
  // Diff base, so the response can say what actually changed. Read in the
  // transaction, after the lock, so another sync cannot slip in between.
  type Before = { tag: string; status: string | null; group_no: number | null; name: string | null };
  let beforeByTag = new Map<string, Before>();
  let record: Awaited<ReturnType<typeof recordGroupsTab>> | null = null;
  try {
    await conn.query("begin");
    await lockClientTagsSync(conn);
    const before = await conn.query<Before>(`select tag, status, group_no, name from client_tags`);
    beforeByTag = new Map(before.rows.map((r) => [r.tag, r]));
    // More removals than one run may make: refused before anything is written.
    const rem = removals(before.rows.map((r) => r.tag), list, maxRemovalsFrom(process.env));
    if (rem.tooMany) {
      await conn.query("rollback");
      return NextResponse.json({ error: tooManyRemovalsMessage(rem), removeWouldBe: rem.remove }, { status: 409 });
    }
    removedTags = rem.remove;
    await conn.query(
      `insert into client_tags (tag, group_no, b2b_instance, b2c_instance, owner, status, name, client_type, source, synced_at)
       select * from unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], array_fill(now(), array[$10::int]))
       on conflict (tag) do update set
         group_no = coalesce(excluded.group_no, client_tags.group_no),
         b2b_instance = coalesce(excluded.b2b_instance, client_tags.b2b_instance),
         b2c_instance = coalesce(excluded.b2c_instance, client_tags.b2c_instance),
         owner = coalesce(excluded.owner, client_tags.owner),
         status = coalesce(excluded.status, client_tags.status),
         name = coalesce(excluded.name, client_tags.name),
         client_type = coalesce(excluded.client_type, client_tags.client_type),
         source = case when excluded.group_no is not null then excluded.source else client_tags.source end,
         synced_at = now()`,
      [
        list.map((c) => c.tag), list.map((c) => c.group_no), list.map((c) => c.b2b),
        list.map((c) => c.b2c), list.map((c) => c.owner ?? null), list.map((c) => c.status ?? null),
        list.map((c) => c.name ?? null), list.map((c) => c.client_type ?? null),
        list.map((c) => c.source ?? null), list.length,
      ]
    );
    const del = await conn.query(
      `delete from client_tags where tag <> all($1::text[])`,
      [list.map((c) => c.tag)]
    );
    removed = del.rowCount ?? 0;
    // The Groups tab read (132), in this transaction; not when it could not be read.
    if (groupsTab) {
      record = await recordGroupsTab(conn, groupsTab);
      if (record.warning) warnings.push(record.warning);
    }
    await conn.query("commit");
  } catch (e) {
    await conn.query("rollback").catch(() => {});
    return NextResponse.json(
      { error: `Sync failed: ${e instanceof Error ? e.message : String(e)}` },
      { status: 500 }
    );
  } finally {
    conn.release();
  }

  const added: string[] = [];
  const statusChanged: Array<{ tag: string; from: string | null; to: string | null }> = [];
  let namesChanged = 0;
  for (const c of list) {
    const b = beforeByTag.get(c.tag);
    if (!b) { added.push(c.tag); continue; }
    const to = c.status ?? (b.status as string | null);
    if ((b.status ?? null) !== (to ?? null)) {
      statusChanged.push({ tag: c.tag, from: (b.status as string | null) ?? null, to: to ?? null });
    }
    if ((b.name ?? null) !== c.name) namesChanged++;
  }

  const churn = churnReport(groupsTab);
  const recorded = record?.recorded ?? null;
  await logAudit({
    action: "Clients Synced From Sheet",
    performedBy: profile.email ?? user.id,
    details:
      `${list.length} clients on the onboarding tab · ${added.length} added · ` +
      `${statusChanged.length} status changes · ${namesChanged} names changed · ${removed} removed` +
      `${removedTags.length ? ` (${removedTags.join(", ")})` : ""} · ` +
      (recorded
        ? `Groups tab: ${recorded.listed} listed, ${churn.dates.length} churn dates, ${churn.unreadable.length} unreadable`
        : "Groups tab: not recorded"),
  });

  return NextResponse.json({
    ok: true,
    total: list.length,
    added,
    statusChanged,
    namesChanged,
    removed,
    removedTags,
    warnings,
    groupsTab: groupsTab ? { ...churn, recorded } : null,
  });
}
