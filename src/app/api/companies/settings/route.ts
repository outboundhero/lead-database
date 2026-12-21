import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { cleanSettingsInput, facebookFoundByReady, facebookSwitchGrows, readPipelineSettings, storedSettings } from "@/lib/companies/server";
import type { SettingsState } from "@/lib/companies/types";
import { pushColumnsReady } from "../../../../../scripts/lib/enrich/promote-push.mjs";

// GET /api/companies/settings: the pipeline's settings as the worker reads them
//     (enrich_settings: company pulls, people runs, personalisation, the spend
//     caps, the model of each original AI step, the LinkedIn searches and
//     promotion into leads), with their version.
// PUT /api/companies/settings {version, company_pipeline, people_pipeline,
//     personalisation, spend_caps, models, linkedin_sources?, promotion?}: saves
//     the settings sheet's edits. linkedin_sources (the switch, its client list
//     and the people a LinkedIn run buys at one company, 1 to 100) is optional:
//     left out, what is stored is kept. So is promotion (the switch
//     promote_to_leads and its client list, which say whose approved pipeline
//     emails go into leads; no fit score is needed): the rest of its row is
//     kept as stored, and the row is written only when they change. So is
//     spend_caps.vendor_calls_per_day (migration 129: { findymail, prospeo,
//     anymail_finder, enrichley, anyapi }, the paid calls a day of each, 0 to
//     100,000; 0 is not set, and those steps wait): left out, the stored caps
//     are kept; sent, each is checked, but anyapi (C8, the Facebook steps' AnyAPI
//     calls) may be left out by a sheet opened before it, and is then kept.
//     Every switch keeps its client list (tags, upper case; an empty list
//     covers no client). Numbers must be whole and in range, model ids match
//     ^[a-z0-9][a-z0-9.\-]{1,60}$, a reasoning effort is none, minimal, low,
//     medium, high, xhigh or max (or not sent; a Luna model refuses minimal),
//     and a web step's most searches is 1 to 5: anything else is refused
//     (400), never quietly replaced. Keys the sheet doesn't edit are kept
//     (memory_days, openai_prices, fit_score, 164's duplicates,
//     general_search_days and bulk_write_limit_gib, anything a later phase
//     adds). A
//     version other than the stored one answers 409 with `changed`. The worker
//     reads the settings every 30 s, so a change reaches it within that, with
//     no deploy. Admin and up.
//     Also optional, each left out = kept as stored (migrations 134 to 136):
//     overlap_sharing (the switch, its clients, preview or apply, the pools,
//     the isolated tag endings, the push list, caps and pace, the tag writes,
//     the go-live time: switched on with none, it is set to now), weekly_topup
//     (the flag pass, its client types, the default minimum, the pulls and
//     their budget) and never_contact_inboxes (the switch and the pace only:
//     it cannot be switched on while the Clay filter is not loaded, and the
//     filter keys are always kept as the seed wrote them). Checked by
//     scripts/lib/enrich/settings.mjs (cleanOverlapSharing, cleanWeeklyTopup,
//     cleanNeverContactInboxes); each row is written only when it changes. The
//     answer never carries the filter, only whether it is loaded.
//     promotion.auto_push (migration 140: the leads promotion adds are pushed
//     into the listed clients' campaigns) is refused (400) while 140 is not
//     applied here; left out, it keeps what is stored.
//     Also optional, left out = kept as stored: new_lead_batches (migration
//     153, checked by scripts/lib/new-leads/settings.mjs): the switch (it can't
//     be turned on without AI Ark's dollars per credit), preview or live, the
//     clients (every client that can receive leads, or a list, minus the ones
//     left out), the dollars per client and per batch, the lowest AI Ark
//     balance, the batch days (1 to 28, at most 4) and start hour (UTC).
//     first_batch is the save's own: turning the switch on sets it to the next
//     batch day, turning it off clears it.
//     Also optional, left out = kept as stored: aiark_clay_lists (P3, no
//     migration: a missing row reads as off; the first save that changes it
//     makes the row), the switch "Clay lists in AI Ark searches" and its client
//     list: a listed client's AI Ark searches use its own Clay lists while
//     nothing is saved on the AI Ark tab. Written only when it changes.
//     Also optional, left out = kept as stored: facebook_emails (C8, no
//     migration: a missing row reads as off; the first save that changes it
//     makes the row), the switch "Facebook emails", its client list and its
//     page search (search, "Facebook page searches": on or off, off unless
//     stored as true; left out by a sheet opened before it, the stored one is
//     kept): a listed client whose company pulls are on has a company the
//     email chain found no address for looked up on its own location's
//     Facebook page, through AnyAPI; with page searches off, only a link on the
//     place's listing or the company's own site is read and nothing is
//     searched (free links first). Written only when it changes. Never on the new-client
//     sweep's lists. The AnyAPI key is never read or sent here. A save that
//     switches it on or adds a client to it is refused (400) while migration
//     167 is not applied here (enrich_companies_found_by_check without
//     'facebook': the first approved Facebook address would fail its
//     company's relist); switching it off or taking clients off never is.
//     Also optional, left out = kept as stored: clay_search (migration 158,
//     seeded off; checked by scripts/lib/enrich/settings.mjs cleanClaySearch):
//     the Clay searches' switch ("Find Companies / Find People from LinkedIn
//     (Clay)"), its client list, results a page (1 to 500), people a company
//     (1 to 100), the share of Clay's period results kept back (0 to 90 per
//     cent), the lead runs' Clay sizes (people, companies: 1 to 50,000), the
//     longest query (1,000 to 100,000 characters), the held records left out
//     in a query (0 to 1,000), whether each person's company is fetched from
//     Clay, and run 2's numbers (at_companies, 161, read as their defaults
//     while the row lacks them): its size in a lead run (0 to 50,000; 0: no
//     run 2), the days before a company is asked about again (0 to 365), the
//     companies in one query (1 to 500), its own longest query (1,000 to
//     30,000 characters) and the state guard; and the Clay count's settings
//     (count, C10 step 2, migration 166, read as their defaults while the row
//     lacks them): its own switch and client list (C10 step 4; off with no
//     client, so no count starts until an admin switches counts on for a
//     client), the results a count reads
//     before it asks to go on (1 to 50,000), the most one count reads (1 to
//     1,000,000, at least the check-in), results a page (1 to 500), the days a
//     counted record is kept (0 to 365), the most a dropped search may have
//     read to be read again (0 to 1,000,000) and the disk line (1 to 100,000
//     GiB). A field left out keeps its
//     stored value; written only when it changes. No Clay key is read or sent
//     here.
//     Also optional, left out = kept as stored: pulls (161, a manager's one
//     pull on the Clay tab; client_runs, checked by
//     scripts/lib/client-runs/settings.mjs cleanClientRuns): the switch
//     (client_runs.triggers.pull, on unless stored false), the default size
//     and the sizes offered (1 to 50,000; 1 to 8, each larger than the one
//     before), the split over its four stages (whole per cents adding to 100)
//     and the most hours run 2 waits for the first pass (1 to 48). Only those
//     keys are written, and only when they change: the lead runs' own switch,
//     triggers, steps and the rest of client_runs stay as stored.

export const dynamic = "force-dynamic";

export async function GET() {
  const auth = await requireRole("admin");
  if ("error" in auth) return auth.error;
  try {
    const out = await withTx<SettingsState>((c) => readPipelineSettings(c), { readOnly: true, timeoutMs: 8_000 });
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("companies/settings GET:", err);
    return NextResponse.json({ error: "Could not load the settings" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const auth = await requireRole("admin");
  if ("error" in auth) return auth.error;
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body.version !== "string") return NextResponse.json({ error: "version is required" }, { status: 400 });
  try {
    const out = await withTx(
      async (c) => {
        const current = await readPipelineSettings(c, { lock: true });
        if (current.version !== body.version) {
          return { status: 409, error: "The settings changed since this sheet loaded them, so nothing was saved. It now shows them as they are.", changed: true };
        }
        const { value, errors, changes } = cleanSettingsInput(body, current.value, await storedSettings(c));
        if (!value) return { status: 400, error: errors.join(" "), errors };
        // The push into campaigns keeps its state in enrich_contacts' push columns (140): never on without them.
        if (value.promotion?.auto_push === true && !current.value.promotion.auto_push && !(await pushColumnsReady(c))) {
          const error = "Pushing promoted leads into campaigns needs migration 140 (enrich_contacts' push columns): apply it first, then switch it on.";
          return { status: 400, error, errors: [error] };
        }
        // Facebook emails list a company found by facebook (C8): never switched on, nor a client added, without 167.
        if (facebookSwitchGrows(current.value.facebook_emails, value.facebook_emails) && !(await facebookFoundByReady(c))) {
          const error =
            "Facebook emails need migration 167 (enrich_companies' found-by check must allow facebook): apply it first, then switch them on or add the client.";
          return { status: 400, error, errors: [error] };
        }
        if (!changes.length) return { saved: current, changes };
        for (const [key, v] of Object.entries(value)) {
          await c.query(
            `INSERT INTO enrich_settings (key, value, updated_by) VALUES ($1, $2, $3)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
            [key, JSON.stringify(v), auth.user.id]
          );
        }
        return { saved: await readPipelineSettings(c), changes };
      },
      { timeoutMs: 10_000 }
    );
    if ("error" in out) {
      return NextResponse.json({ error: out.error, changed: "changed" in out, errors: "errors" in out ? out.errors : undefined }, { status: out.status });
    }
    if (out.changes.length) {
      await logAudit({ action: "enrich_settings", performedBy: auth.user.id, details: `Pipeline settings: ${out.changes.join("; ")}` });
    }
    return NextResponse.json({ ...out.saved, changes: out.changes });
  } catch (err) {
    console.error("companies/settings PUT:", err);
    return NextResponse.json({ error: "Could not save the settings" }, { status: 500 });
  }
}
