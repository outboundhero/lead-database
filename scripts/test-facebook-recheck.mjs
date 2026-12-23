#!/usr/bin/env node
// The Facebook re-check and retraction (the C8 fix, 2026-12-22) on the LOCAL
// database: made-up rows of a made-up client (tag FRTEST_A), worked as the C8
// pilot's rules left them, judged again by rules 2 and written by --apply's
// own code (facebook-recheck.mjs applyPlans), then the retraction's effects
// read back, a second run, a restore, the live guard of the Facebook write-to
// (pipeline-actions.mjs) and --undo. Everything it makes is removed at the end.
//
//   node --env-file=.env.local scripts/test-facebook-recheck.mjs
//
// Migration 167 must be applied (the local database keeps it): the suite
// refuses to run otherwise and never applies or backs out a migration. No
// enrichment worker may run meanwhile (the General rows it queues would be
// worked). fetch is replaced by the re-check's own guard for the whole run:
// no vendor or AI call can be made, and the suite checks none was tried.
//
//   R1. the plan (the dry run's planAll) of each made-up row: unchanged, taken
//       back (a pushed contact, a queued one whose lead was deleted, a held
//       one, one C6 moved to its company's own row), a new acceptance, a wait,
//       rows left (a General row being worked, a live promotion batch)
//   R2. --apply: the General row's mark and outcome, its run status, the
//       contact (no verdict, not usable, not held), the push dropped or
//       reported, a deleted lead's id cleared and noted, an existing lead kept,
//       the add_to_database note, the company's cells and listing, a freed
//       listing key going to the row waiting for it, the new General row, the
//       waiting row; leads never written; no vendor call
//   R3. a second --apply writes nothing; the projection of a taken-back row
//       writes its contact retracted again; the address accepted again is
//       restored by the write-to
//   R4. the live guard: the Facebook write-to takes back its General row when
//       the check of a row still eligible no longer accepts the address, the
//       row found from the General side when an errored pass overwrote the
//       cell (its contact, or this pass's address with no contact yet); a
//       client switched off is never touched; the live check of a row taken
//       back because of a holder judges its address again (never its own)
//   R5. --undo puts it all back, a row taken back and written new at once too
// The review of the fix (2026-12-22): the held lookup leaves out a lead made
// from an address taken back (H1); a row whose Facebook cells a switched-off
// pass cleared, its General row named only by the General side, is judged
// again from its free link and the shared memory (H2); an acceptance applied
// with --no-new is written by a later --apply (M2); a listing that failed
// after a commit is put right by the next --apply (L2).

import pg from "pg";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl, seedFixtureVariant } from "./fixtures/test-support.mjs";
import { status167 } from "./fixtures/migration-167.mjs";
import { ensurePipelineTables } from "./lib/enrich/templates.mjs";
import { ACTIONS } from "./lib/enrich/actions.mjs";
import { readOnly } from "./lib/enrich/bulk-write.mjs";
import { runRow } from "./lib/enrich/engine.mjs";
import { applyPlans, countPlans, facebookTables, installFetchGuard, planAll, undoRecheck } from "./lib/enrich/facebook-recheck.mjs";
import { contactSummary, relist, RETRACTED_FOUND_IN, RETRACTED_OUTCOME } from "./lib/enrich/project-contacts.mjs";
import { FACEBOOK_COLUMN_KEYS, FACEBOOK_OUTCOMES } from "./lib/enrich/company-template-v2.mjs";
import { FACEBOOK_ACTIONS } from "./lib/enrich/facebook-actions.mjs";
import { FACEBOOK_WRITE_SOURCE } from "./lib/enrich/facebook-retract.mjs";
import { memoryKey } from "./lib/enrich/engine.mjs";
import { CAP_NOT_SET } from "./lib/enrich/spend.mjs";
import { requeueWaitingTemplateRows, resetCompanyActions } from "./lib/enrich/company-actions.mjs";
import { RECHECK_NOTE, stepWords } from "./lib/enrich/recheck-note.mjs";
import { settingsFrom } from "./lib/enrich/settings.mjs";

dropPaidKeys();
const t0 = Date.now();
const count = checker();
const { check, section } = count;
const pool = new pg.Pool({ connectionString: localDatabaseUrl(), max: 4 });
const guard = installFetchGuard();
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const PREFIX = "FRTEST_";
const T = `${PREFIX}A`;
const RUN = randomUUID().slice(0, 6);
const HOST = "frtest.example";
const fb = (slug) => `https://www.facebook.com/${slug}${RUN}/`;
const key = (slug) => `slug:${slug}${RUN}`;
const mail = (local, slug) => `${local}@${slug}-${RUN}.${HOST}`;
const DAY = new Date().toISOString().slice(0, 10);

if (!(await status167(pool)).applied) {
  console.error("Refusing to run: migration 167 is not applied on the local database (this suite never applies or backs out a migration).");
  await pool.end();
  process.exit(1);
}

// ── Setup: the client, its tables, its made-up rows ─────────────────────────

async function cleanup() {
  const tbl = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tbl]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tbl]);
  await pool.query(`DELETE FROM enrich_originals WHERE starts_with(variant, 'frtest')`);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%.${HOST}`]);
  await pool.query(`DELETE FROM upload_batches WHERE filename LIKE 'frtest-%'`);
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, $1)`, [PREFIX]);
}
await cleanup();
await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, 'Re-check test A', NULL)`, [T]);
await pool.query(
  `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
   VALUES ($1, '{US}', $2, '[]', '{}', false, now())`,
  [T, JSON.stringify([{ city: "Springfield", state: "IL", country: "US" }])]
);
await seedFixtureVariant(pool, T);
const tables = await (async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const t = await ensurePipelineTables(c, T);
    await c.query("COMMIT");
    return t;
  } finally {
    c.release();
  }
})();
const TC = tables.companies;
const TG = tables.inboxes;

/** The made-up row's computed cells: it passes, is safe, eligible; its office in Springfield, IL at a street. */
const baseValues = (company, street, extra = {}) => ({
  company, client_tag: T, source: "Google Maps", phone: "", passes_filters: true, safe_to_run: true, held_usable: false, in_area: true, rule_match: false,
  exclusion_large_company_check: true, never_contact: false, held_people: { count: 0 }, use_city: "Springfield", use_state: "IL",
  use_address: `${street}, Springfield, IL 62701`, office: { hq: true, inside: true, office: { street, city: "Springfield", state: "IL", country: "US" } },
  ...extra,
});
const sitePick = (slug) => ({ url: fb(slug), link: fb(slug), page_key: key(slug), source: "site", why: "The company's own site links this page" });
const searchPick = (slug, position) => ({ url: fb(slug), link: fb(slug), page_key: key(slug), source: "search", position, why: `Search result ${position}` });
const accepted = (email, url, source) => ({ verdict: "email", email, page_url: url, source, why: "accepted by rules 1", urlsAndEmails: [{ type: "email", value: email, found_in: "facebook" }] });

/** Inserts a company row with its cells, its summary and (when given) its Facebook General row and contact. */
async function companyRow(label, { values, link = null, search = null, pick, contact, check: verdict, general = null, companyKey = null, listedOutcome = null }) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status, finished_at) VALUES ($1, $2, $3, 'done', now()) RETURNING id`,
    [TC, `frtest:${RUN}:${label}`, values.company.toLowerCase()]
  );
  const id = Number(r.id);
  const cells = { ...values };
  const put = async (k, status, value, note = null) =>
    pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display, note, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, now() - interval '3 days')`,
      [id, k, TC, status, value == null ? null : JSON.stringify(value), value == null ? null : String(typeof value === "object" ? JSON.stringify(value) : value).slice(0, 300), note]
    );
  for (const [k, v] of Object.entries(cells)) await put(k, "done", v);
  await put("facebook_link", link ? "done" : "empty", link, link ? null : "No free Facebook link");
  if (search) await put("facebook_search", "done", search);
  else await put("facebook_search", "skipped", null, "Run condition not met");
  await put("facebook_page", "done", pick);
  await put("facebook_page_contact", contact ? "done" : "skipped", contact ?? null);
  await put("facebook_email", "done", verdict);
  let g = null;
  if (general) {
    const email = general.email;
    // As the Facebook write-to writes it (its source), or bare (a General row only the write-to's cell names).
    const source = general.writer
      ? (await one(
        `INSERT INTO enrich_sources (table_id, kind, external_id, label) VALUES ($1, 'write_to', $2, 'Written by Facebook email to General')
         ON CONFLICT (table_id, kind, external_id) WHERE external_id IS NOT NULL DO UPDATE SET label = EXCLUDED.label RETURNING id`,
        [TG, FACEBOOK_WRITE_SOURCE]
      )).id
      : null;
    const { rows: [gr] } = await pool.query(
      `INSERT INTO enrich_rows (table_id, source_id, row_key, search_text, run_status, finished_at) VALUES ($1, $2, $3, $4, $5, now()) RETURNING id`,
      [TG, source, `w:${id}:${email}`, `${email} ${values.company.toLowerCase()}`, general.runStatus ?? "done"]
    );
    g = Number(gr.id);
    const gCells = { general_email: email, company_row: String(id), company: values.company, city: "Springfield", state: "IL", found_in: "facebook", inbox_outcome: general.outcome ?? "Approved" };
    for (const [k, v] of Object.entries(gCells)) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) VALUES ($1, $2, $3, 'done', to_jsonb($4::text), $4)`, [g, k, TG, v]);
    }
    if (general.addNote) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display, note) VALUES ($1, 'add_to_database', $2, 'done', $3::jsonb, 'Added', $4)`,
        [g, TG, JSON.stringify({ added: true, lead_id: general.leadId ?? null }), general.addNote]);
    }
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display, updated_at) VALUES ($1, 'facebook_email_write_to', $2, 'done', $3::jsonb, '1 inbox row', now() - interval '3 days')`,
      [id, TC, JSON.stringify({ written: 1, rows: [g], capped: 0 })]);
    const k = general.contact ?? {};
    if (!general.noContact) await pool.query(
      `INSERT INTO enrich_contacts (row_id, company_row_id, moved_from, table_id, client_tag, kind, email, verdict, usable, held, held_lead_id, found_by, city, state,
                                    outcome, promote_state, lead_id, batch_id, auto_push_state, auto_push_batch_id, auto_push_note, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'general', $6, $7, $8, $9, $10, 'facebook', 'Springfield', 'IL', $11, $12, $13, $14, $15, $16, $17, now())`,
      [g, k.under ?? id, k.under ? id : null, TG, T, email, k.verdict ?? "approved", k.usable ?? true, k.held ?? false, k.heldLeadId ?? null, general.outcome ?? "Approved",
        k.promoteState ?? null, k.leadId ?? null, k.batchId ?? null, k.pushState ?? null, k.pushBatch ?? null, k.pushNote ?? null]
    );
  }
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, city, state, outcome, listed, passes, company_key, template)
     VALUES ($1, $2, $3, 'Google Maps', $4, 'Springfield', 'IL', $5, false, true, $6, 'companies_v2')`,
    [id, TC, T, values.company, listedOutcome ?? (verdict?.verdict === "email" ? FACEBOOK_OUTCOMES.sent : FACEBOOK_OUTCOMES.rejected), companyKey ?? `frtest-${RUN}-${label}|IL|springfield`]
  );
  await put("company_outcome", "done", verdict?.verdict === "email" ? FACEBOOK_OUTCOMES.sent : verdict?.verdict === "no_page" ? FACEBOOK_OUTCOMES.no_page : FACEBOOK_OUTCOMES.rejected);
  await relist(pool, id);
  return { id, g };
}

const lead = async (email, company, extra = {}) => (await one(
  `INSERT INTO leads (email, company, city, state, email_type) VALUES ($1, $2, $3, $4, 'general') RETURNING id::text AS id`, [email, company, extra.city ?? "Springfield", extra.state ?? "IL"]
)).id;
const pushBatch = randomUUID();
const ghostLead = randomUUID();

// S1: a site page with no address and a toll-free phone (cause 3): accepted, promoted (its lead there) and pushed.
const s1mail = mail("hi", "tollshine");
const s1Lead = await lead(s1mail, "Zqxfb Toll Shine");
const s1 = await companyRow("s1", {
  values: baseValues("Zqxfb Toll Shine", "10 Qwert St"), link: sitePick("zqxfb.toll.shine"), pick: sitePick("zqxfb.toll.shine"),
  contact: { found: true, title: "Zqxfb Toll Shine", email: s1mail, phone: "(800) 555-0100", address: "" }, check: accepted(s1mail, fb("zqxfb.toll.shine"), "site"),
  general: { email: s1mail, addNote: "Added as a new lead.", leadId: s1Lead, contact: { promoteState: "added", leadId: s1Lead, pushState: "pushed", pushBatch } },
  companyKey: `frtest-${RUN}-shared|IL|springfield`,
});
// S9: the same company and office as S1, waiting "Listed under another row" with a usable address of its own.
const s9mail = mail("office", "tollshine9");
const s9 = await companyRow("s9", {
  values: baseValues("Zqxfb Toll Shine", "10 Qwert St"), link: sitePick("zqxfb.toll.shine9"), pick: sitePick("zqxfb.toll.shine9"),
  contact: { found: true, title: "Zqxfb Toll Shine", email: s9mail, phone: "(217) 555-0199", address: "10 Qwert St, Springfield, IL 62701" },
  check: accepted(s9mail, fb("zqxfb.toll.shine9"), "site"), general: { email: s9mail }, companyKey: `frtest-${RUN}-shared|IL|springfield`,
});
// S2: a site page in another state (cause 4), promoted, queued for the push, its lead since deleted.
const s2mail = mail("hi", "zqxfbbox");
const s2 = await companyRow("s2", {
  values: baseValues("Zqxfb Box Co", "20 Qwert St", { phone: "(804) 555-0100", source: "AI Ark pull" }), link: sitePick("zqxfb.box"), pick: sitePick("zqxfb.box"),
  contact: { found: true, title: "Zqxfb Box Co", email: s2mail, phone: "(804) 555-0100", address: "512 Qwert St, Richmond, VA 23219" }, check: accepted(s2mail, fb("zqxfb.box"), "site"),
  general: { email: s2mail, addNote: "Added as a new lead.", leadId: ghostLead, contact: { promoteState: "added", leadId: ghostLead, pushState: "queued", pushNote: "It goes into the client's campaigns by the automatic push, once the location backfill has placed it." } },
});
// S3: held (the address already a lead), not promoted: a search pick the new name rule refuses (cause 1).
const s3mail = mail("hola", "zqxfblang");
const s3Lead = await lead(s3mail, "Zqxfb Language Institute");
const s3 = await companyRow("s3", {
  values: baseValues("Zqxfb Group", "30 Qwert St"), search: { results: [{ position: 1, title: "Zqxfb Language Institute | Springfield IL", link: fb("zqxfb.language"), snippet: "" }] },
  pick: searchPick("zqxfb.language", 1), contact: { found: true, title: "Zqxfb Language Institute", email: s3mail, address: "5 Qwert Ave, Springfield, IL 62701" },
  check: accepted(s3mail, fb("zqxfb.language"), "search"),
  general: { email: s3mail, outcome: "Already in the database", contact: { verdict: "held", held: true, heldLeadId: s3Lead } },
});
// S4: its contact moved by C6 under its company's own row (S4own), which lists only through it.
const s4own = await companyRow("s4own", {
  values: baseValues("Zqxfb Moved Shine", "40 Qwert St"), search: { results: [] }, pick: { url: null, why: "The search found nothing" },
  check: { verdict: "no_page", why: "The search found nothing" }, companyKey: `frtest-${RUN}-moved|IL|springfield`,
});
const s4mail = mail("hi", "movedshine");
const s4 = await companyRow("s4", {
  values: baseValues("Zqxfb Moved Shine", "40 Qwert St"), link: sitePick("zqxfb.moved"), pick: sitePick("zqxfb.moved"),
  contact: { found: true, title: "Zqxfb Moved Shine", email: s4mail, phone: "", address: "" }, check: accepted(s4mail, fb("zqxfb.moved"), "site"),
  general: { email: s4mail, contact: { under: s4own.id } }, companyKey: `frtest-${RUN}-moved|IL|springfield`,
});
await relist(pool, s4own.id);
// S5: a practice page at the provider listing's own street, rejected before on its name (cause 6): accepted now.
const s5mail = mail("hello", "zqxfbent");
const s5 = await companyRow("s5", {
  values: baseValues("Jane Qwert MD", "120 Zqxfb Rd # A", { phone: "(217) 555-0199" }), link: sitePick("zqxfb.ent"), pick: sitePick("zqxfb.ent"),
  contact: { found: true, title: "Zqxfb Ear Clinic", email: s5mail, phone: "(217) 555-0101", address: "120 Zqxfb Road, Springfield, IL 62701" },
  check: { verdict: "rejected", page_url: fb("zqxfb.ent"), source: "site", why: "The page's name ('Zqxfb Ear Clinic') does not name the company ('Jane Qwert MD')" },
});
// S6: accepted by both rules (the location's own street): unchanged.
const s6mail = mail("hello", "zqxfbshine6");
const s6 = await companyRow("s6", {
  values: baseValues("Zqxfb Shine Six", "60 Qwert St"), link: sitePick("zqxfb.shine6"), pick: sitePick("zqxfb.shine6"),
  contact: { found: true, title: "Zqxfb Shine Six", email: s6mail, phone: "", address: "60 Qwert St, Springfield, IL 62701" }, check: accepted(s6mail, fb("zqxfb.shine6"), "site"),
  general: { email: s6mail },
});
// S7: would be taken back, but its General row is being worked: left.
const s7mail = mail("hi", "busy7");
const s7 = await companyRow("s7", {
  values: baseValues("Zqxfb Busy Shine", "70 Qwert St"), link: sitePick("zqxfb.busy7"), pick: sitePick("zqxfb.busy7"),
  contact: { found: true, title: "Zqxfb Busy Shine", email: s7mail, phone: "(800) 555-0107", address: "" }, check: accepted(s7mail, fb("zqxfb.busy7"), "site"),
  general: { email: s7mail, runStatus: "running" },
});
// S8: would be taken back, but a live promotion batch is importing its contact: left.
const batch = (await one(`INSERT INTO upload_batches (status, filename, created_at) VALUES ('processing', $1, now()) RETURNING id::text AS id`, [`frtest-${RUN}`])).id;
const s8mail = mail("hi", "promo8");
const s8 = await companyRow("s8", {
  values: baseValues("Zqxfb Promo Shine", "80 Qwert St"), link: sitePick("zqxfb.promo8"), pick: sitePick("zqxfb.promo8"),
  contact: { found: true, title: "Zqxfb Promo Shine", email: s8mail, phone: "(800) 555-0108", address: "" }, check: accepted(s8mail, fb("zqxfb.promo8"), "site"),
  general: { email: s8mail, contact: { promoteState: "running", batchId: batch } },
});
// S10: an accepted search pick that moves to the exact name (result 2), never read: the row waits.
const s10mail = mail("hi", "blinds10");
const s10 = await companyRow("s10", {
  values: baseValues("Zqxfb Blinds", "100 Qwert St"),
  search: { results: [
    { position: 1, title: "Springfield Zqxfb Blinds | Springfield IL", link: fb("springfield.zqxfb.blinds"), snippet: "" },
    { position: 2, title: "Zqxfb Blinds | Springfield IL", link: fb("zqxfb.blinds"), snippet: "" },
  ] },
  pick: searchPick("springfield.zqxfb.blinds", 1), contact: { found: true, title: "Springfield Zqxfb Blinds", email: s10mail, address: "9 Qwert Rd, Springfield, IL 62701" },
  check: accepted(s10mail, fb("springfield.zqxfb.blinds"), "search"), general: { email: s10mail },
});
// S11: a page at the row's own street, accepted by the pilot; its address a lead of an unrelated business holds (rules 2's holders).
const s11mail = mail("hi", "funhall");
await lead(s11mail, "Asdfg Founders Club");
const s11 = await companyRow("s11", {
  values: baseValues("Zqxfb Fun Hall", "110 Qwert St", { phone: "(217) 555-0111" }), link: sitePick("zqxfb.fun.hall"), pick: sitePick("zqxfb.fun.hall"),
  contact: { found: true, title: "Zqxfb Fun Hall", email: s11mail, phone: "(217) 555-0111", address: "110 Qwert St, Springfield, IL 62701" },
  check: accepted(s11mail, fb("zqxfb.fun.hall"), "site"), general: { email: s11mail },
});
// S12 (the review's H2): accepted by the pilot (its listing's page), its six Facebook cells cleared since by a pass with
// the switch off, so its write-to's cell names no row: its General row, written by the Facebook write-to, is named by
// the General side only. Its page read is remembered (shared memory): an address read since as another state's.
const s12mail = mail("hi", "cleared12");
const s12 = await companyRow("s12", {
  values: baseValues("Zqxfb Cleared Twelve", "120 Qwert St", { website: fb("zqxfb.cleared12") }), link: { ...sitePick("zqxfb.cleared12"), source: "listing" },
  pick: { ...sitePick("zqxfb.cleared12"), source: "listing" }, contact: { found: true, title: "Zqxfb Cleared Twelve", email: s12mail, address: "" },
  check: accepted(s12mail, fb("zqxfb.cleared12"), "listing"), general: { email: s12mail, writer: true },
});
await pool.query(
  `UPDATE enrich_cells SET status = 'skipped', value = NULL, display = NULL, note = 'Switched off: facebook_emails', input_hash = NULL, updated_at = now() - interval '2 days'
    WHERE row_id = $1 AND column_key = ANY($2::text[])`,
  [s12.id, FACEBOOK_COLUMN_KEYS]
);
await pool.query(
  `INSERT INTO enrich_memory (kind, key, status, value, display, client_tag, expires_at) VALUES ('facebook_page_contact_v1', $1, 'done', $2::jsonb, $3, $4, now() + interval '300 days')`,
  [memoryKey(key("zqxfb.cleared12")), JSON.stringify({ found: true, title: "Zqxfb Cleared Twelve", email: s12mail, phone: "(804) 555-0100", address: "512 Qwert St, Richmond, VA 23219" }), "Found", T]
);
// S13 (the review's M2): a practice's page at a provider listing's own street, rejected before, accepted now; applied
// first with --no-new (its cells only).
const s13mail = mail("hello", "zqxfbnose13");
const s13 = await companyRow("s13", {
  values: baseValues("John Asdf MD", "130 Zqxfb Rd # B", { phone: "(217) 555-0130" }), link: sitePick("zqxfb.nose13"), pick: sitePick("zqxfb.nose13"),
  contact: { found: true, title: "Zqxfb Nose Clinic", email: s13mail, phone: "(217) 555-0131", address: "130 Zqxfb Road, Springfield, IL 62701" },
  check: { verdict: "rejected", page_url: fb("zqxfb.nose13"), source: "site", why: "The page's name ('Zqxfb Nose Clinic') does not name the company ('John Asdf MD')" },
});
// S14: accepted by both rules; its General row not worked yet (no contact): the live guard finds it by its address.
const s14mail = mail("hi", "fresh14");
const s14 = await companyRow("s14", {
  values: baseValues("Zqxfb Fresh Shine", "140 Qwert St"), link: sitePick("zqxfb.fresh14"), pick: sitePick("zqxfb.fresh14"),
  contact: { found: true, title: "Zqxfb Fresh Shine", email: s14mail, phone: "", address: "140 Qwert St, Springfield, IL 62701" },
  check: accepted(s14mail, fb("zqxfb.fresh14"), "site"), general: { email: s14mail, noContact: true },
});
// S15 (the review's L3): an accepted search pick that moves to the exact name (result 2), its page remembered at the
// row's own street: the old address taken back and the new one written in one plan.
const s15mail = mail("hi", "shutters15");
const s15new = mail("hello", "shutters15");
const s15 = await companyRow("s15", {
  values: baseValues("Zqxfb Shutters", "150 Qwert St"),
  search: { results: [
    { position: 1, title: "Springfield Zqxfb Shutters | Springfield IL", link: fb("springfield.zqxfb.shutters"), snippet: "" },
    { position: 2, title: "Zqxfb Shutters | Springfield IL", link: fb("zqxfb.shutters"), snippet: "" },
  ] },
  pick: searchPick("springfield.zqxfb.shutters", 1), contact: { found: true, title: "Springfield Zqxfb Shutters", email: s15mail, address: "9 Qwert Rd, Springfield, IL 62701" },
  check: accepted(s15mail, fb("springfield.zqxfb.shutters"), "search"), general: { email: s15mail },
});
await pool.query(
  `INSERT INTO enrich_memory (kind, key, status, value, display, client_tag, expires_at) VALUES ('facebook_page_contact_v1', $1, 'done', $2::jsonb, 'Found', $3, now() + interval '300 days')`,
  [memoryKey(key("zqxfb.shutters")), JSON.stringify({ found: true, title: "Zqxfb Shutters", email: s15new, phone: "", address: "150 Qwert St, Springfield, IL 62701" }), T]
);
const leadsBefore = await all(`SELECT id, email, company, city, state, updated_at FROM leads WHERE email LIKE $1 ORDER BY id`, [`%.${HOST}`]);
const listedBefore = Object.fromEntries((await all(`SELECT row_id, listed, outcome FROM enrich_companies WHERE table_id = $1`, [TC])).map((r) => [Number(r.row_id), r]));
section("R0. Setup");
check("(setup) the made-up rows as the pilot left them: S1 listed through its Facebook address and S9 waiting on the same key, S4's contact under S4own, S6 listed",
  listedBefore[s1.id]?.listed === true && listedBefore[s9.id]?.listed === false && listedBefore[s9.id]?.outcome === "Listed under another row" &&
    listedBefore[s4own.id]?.listed === true && listedBefore[s6.id]?.listed === true,
  JSON.stringify(listedBefore));

const settings = settingsFrom([{ key: "company_pipeline", value: { enabled: true, tags: [T] } }, { key: "facebook_emails", value: { enabled: false, tags: [] } }]);
const scope = await facebookTables(pool, { clients: [T] });
const writeTo = (/** @type {any} */ ctx) => ACTIONS.write_to_table.run(ctx);
// The held lookup (C#30's place) finds S1's promoted lead under S1's company while its address is S1's.
const heldS1 = () => ACTIONS.held_general_email.run({ inputs: { company: "Zqxfb Toll Shine", city: "Springfield", state: "IL", country: "US", domain: "" }, db: pool });
const heldBefore = await heldS1();
// S13 applied first with --no-new: its cells say it is accepted, no General row is written.
const noNewPlans = await planAll(pool, { tables: scope, settings, day: DAY, readOnly, noNew: true, rowIds: [s13.id] });
const noNewApplied = await applyPlans(pool, noNewPlans, { tables: scope, settings, day: DAY, writeTo, retryMs: 10 });
const s13Rows = async () => (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1 AND row_key = $2`, [TG, `w:${s13.id}:${s13mail}`])).n;
section("R0b. An acceptance applied with --no-new (the review's M2)");
check("--no-new: S13 accepted now, counted as a new acceptance (before: 0), its cells written and no General row",
  noNewPlans[0]?.accept === true && !noNewPlans[0]?.write && countPlans(noNewPlans).All.new === 1 && noNewApplied.changed === 1 && (await s13Rows()) === 0,
  JSON.stringify({ plan: noNewPlans.map((p) => [p.action, p.from, p.to, p.accept, p.write]), applied: noNewApplied.changed }));

// ── R1. The plan ─────────────────────────────────────────────────────────────
section("R1. The dry run's plan (planAll), read-only");
const plans = await planAll(pool, { tables: scope, settings, day: DAY, readOnly });
const by = Object.fromEntries(plans.map((p) => [p.id, p]));
check("each row's plan: S1, S2, S3, S4, S11 (a holder), S12 (cleared cells, its General row named by the General side) taken back; S15 taken back and written new; S5 a new acceptance, and S13 (applied with --no-new before); S6, S9, S14 unchanged; S7 and S8 left; S10 waits (its old address taken back)",
  ["retract", "retract", "retract", "retract", "retract", "retract"].every((a, i) => by[[s1, s2, s3, s4, s11, s12][i].id]?.action === a) && by[s5.id]?.action === "new" &&
    by[s13.id]?.action === "new" && by[s13.id]?.from === "email_unwritten" && by[s6.id]?.action === "unchanged" && by[s7.id]?.action === "left" &&
    by[s8.id]?.action === "left" && by[s10.id]?.action === "wait" && by[s9.id]?.action === "unchanged" && by[s4own.id]?.action === "unchanged" &&
    by[s14.id]?.action === "unchanged" && by[s15.id]?.action === "retract" && by[s15.id]?.write === true && same(by[s15.id]?.retract, [String(s15.g)]),
  JSON.stringify(plans.map((p) => [p.id, p.action, p.from, p.to, p.left])));
check("S12, whose six Facebook cells a switched-off pass cleared: read through its General row, judged again from its listing link (worked out again) and its remembered page read, taken back (another state's address)",
  by[s12.id]?.rebuilt === true && by[s12.id]?.reused === true && same(by[s12.id]?.retract, [String(s12.g)]) && by[s12.id]?.to === "rejected" && /in VA/.test(by[s12.id]?.why ?? "") &&
    by[s12.id]?.from === "email",
  JSON.stringify(by[s12.id] && { action: by[s12.id].action, from: by[s12.id].from, to: by[s12.id].to, why: by[s12.id].why, retract: by[s12.id].retract }));
check("S11: a page at the row's own street whose address an unrelated business's lead holds: taken back (rules 2's holders)",
  by[s11.id]?.to === "rejected" && /already the general email of 'Asdfg Founders Club'/.test(by[s11.id]?.why ?? ""), by[s11.id]?.why);
check("... their whys: S1 toll-free with no address, S2 another state, S3 no page now, S5 the location's own street; S7 a General row being worked, S8 a live promotion",
  /toll-free/.test(by[s1.id]?.why) && /in VA/.test(by[s2.id]?.why) && by[s3.id]?.to === "no_page" && /at the location's own street$/.test(by[s5.id]?.why) &&
    /General row is being worked/.test(by[s7.id]?.left ?? "") && /promotion/.test(by[s8.id]?.left ?? ""),
  JSON.stringify([by[s1.id]?.why, by[s2.id]?.why, by[s7.id]?.left, by[s8.id]?.left]));
const counted = countPlans(plans);
check("the dry run's counts: 16 rows, 7 taken back (+1 with the wait) with 1 pushed and 1 queued contact and 1 promoted lead deleted, the companies listed only through the address, 3 new, 1 wait, 2 left",
  counted.All.rows === 16 && counted.All.retract.rows === 8 && counted.All.retract.pushed === 1 && counted.All.retract.queued_or_held === 1 &&
    counted.All.retract.promoted_lead_gone === 1 && counted.All.retract.promoted_lead_exists === 1 && counted.All.retract.listed_by_it >= 1 && counted.All.new === 3 &&
    counted.All.waits === 1 && Object.values(counted.All.left).reduce((a, b) => a + b, 0) === 2,
  JSON.stringify(counted.All));
// The command itself: its dry run, and --apply's refusals (no worker lists facebook_rules_v2 here; AnyAPI's key; a file in the repo).
const cli = (args, extraEnv = {}) => {
  const env = { ...process.env, ...extraEnv };
  if (!("ANYAPI_API_KEY" in extraEnv)) delete env.ANYAPI_API_KEY;
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./recheck-facebook-emails.mjs", import.meta.url)), ...args], { env, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
const dryAt = (await one(`SELECT now() AS t`)).t;
const dryCli = cli([`--client=${T}`]);
check("the command's dry run: per client and in all, the transitions, the retractions with their pushed and queued contacts and the companies listed only through them, the waits, the rows left, 'vendor calls: 0'; never an address",
  dryCli.code === 0 && new RegExp(`^${T}: 16 rows read, 4 unchanged; accepted 13 before -> 8 after$`, "m").test(dryCli.out) &&
    /taken back: 8 rows \(usable contacts \d+; companies listed now only through that address \d+; promoted leads still there 1, deleted 1; pushed into campaigns 1; queued or held for the push 1\)/.test(dryCli.out) &&
    /new acceptances: 3; waits: 1/.test(dryCli.out) && /left: 1 busy: its General row is being worked; 1 a promotion is importing its contact/.test(dryCli.out) &&
    /^vendor calls: 0$/m.test(dryCli.out) && !dryCli.out.includes("@"),
  dryCli.out.slice(0, 1800));
const applyCli = cli([`--client=${T}`, "--apply"]);
const keyCli = cli([`--client=${T}`], { ANYAPI_API_KEY: "made-up-key" });
const inRepo = cli([`--client=${T}`, `--rows-out=${fileURLToPath(new URL("./frtest-rows.jsonl", import.meta.url))}`]);
check("--apply refuses (exit 2) while no running worker lists facebook_rules_v2, writing nothing; AnyAPI's key in the environment refuses the run; a rows file inside the repo is refused",
  applyCli.code === 2 && /facebook_rules_v2/.test(applyCli.out) && /^vendor calls: 0$/m.test(applyCli.out) && keyCli.code === 2 && /Refused: ANYAPI_API_KEY/.test(keyCli.out) &&
    inRepo.code === 2 && /inside the repo/.test(inRepo.out),
  `${applyCli.out.slice(-600)}\n${keyCli.out}\n${inRepo.out}`);
const untouched = await one(`SELECT count(*)::int AS n FROM enrich_cells WHERE table_id = $1 AND updated_at > $2`, [TC, dryAt]);
check("... and the dry runs wrote nothing", untouched.n === 0, `${untouched.n} cells written`);

// ── R2. --apply ──────────────────────────────────────────────────────────────
section("R2. --apply (applyPlans): the retraction and the new acceptances");
// The listing of S11 fails after its page's commit (made up: the relist statement refused once for that row).
let failedOnce = false;
const flaky = {
  connect: () => pool.connect(),
  query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
    if (!failedOnce && /general_emails = w\.general_emails/.test(sql) && String(params?.[0]) === String(s11.id)) {
      failedOnce = true;
      return Promise.reject(new Error("made-up failure of the relist"));
    }
    return pool.query(sql, params);
  },
};
const applied = await applyPlans(flaky, plans, { tables: scope, settings, day: DAY, writeTo, retryMs: 10 });
check("applied: 10 rows changed (S1 to S4, S5, S10 to S13, S15), 8 with their address taken back (S10's with its wait), 3 new General rows (S5, S15, and S13 applied with --no-new before), 1 waiting; nothing left beyond the plan's own",
  applied.changed === 10 && applied.retracted === 8 && applied.newRows === 3 && applied.waits === 1 && applied.left.length === 0,
  JSON.stringify({ ...applied, contacts: applied.contacts.length }));
check("the review's L2: a listing that failed after its page's commit is reported, the run going on (S11 still listed for now)",
  applied.relistFailed.length === 1 && applied.relistFailed[0].id === s11.id && /made-up failure/.test(applied.relistFailed[0].why) &&
    (await one(`SELECT listed FROM enrich_companies WHERE row_id = $1`, [s11.id])).listed === true,
  JSON.stringify(applied.relistFailed));
const gState = async (g) => one(
  `SELECT r.run_status, (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'found_in') AS found_in,
          (SELECT note FROM enrich_cells WHERE row_id = r.id AND column_key = 'found_in') AS found_note,
          (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'inbox_outcome') AS outcome,
          (SELECT note FROM enrich_cells WHERE row_id = r.id AND column_key = 'add_to_database') AS add_note,
          k.verdict, k.usable, k.held, k.held_lead_id, k.outcome AS contact_outcome, k.lead_id::text AS lead_id, k.promote_state, k.auto_push_state, k.auto_push_note
     FROM enrich_rows r LEFT JOIN enrich_contacts k ON k.row_id = r.id WHERE r.id = $1`,
  [g]
);
const g1 = await gState(s1.g);
check("S1's General row: marked facebook_retracted (with why and day), its outcome shown retracted; its contact no verdict, not usable, not held, outcome retracted",
  g1.found_in === RETRACTED_FOUND_IN && g1.found_note.startsWith(`Retracted ${DAY}: `) && g1.outcome === RETRACTED_OUTCOME && g1.verdict === null && g1.usable === false &&
    g1.held === false && g1.contact_outcome === RETRACTED_OUTCOME && g1.run_status === "done",
  JSON.stringify(g1));
check("... promoted and pushed: its push left as it is (reported), its lead kept (it exists: leads is never written), the add_to_database note says why",
  g1.auto_push_state === "pushed" && g1.lead_id === s1Lead && g1.promote_state === "added" && g1.add_note === `Added as a new lead. Retracted ${DAY}: the Facebook page was not this location's.` &&
    applied.contacts.some((k) => k.row_id === String(s1.g) && k.pushed && k.lead_exists),
  JSON.stringify(g1));
const g2 = await gState(s2.g);
check("S2: queued for the push, so dropped (its note says why); its lead deleted since, so its lead_id cleared and the deleted id noted on the contact and the add_to_database cell",
  g2.auto_push_state === "dropped" && g2.lead_id === null && g2.auto_push_note === `Retracted ${DAY}: the Facebook page was not this location's; its lead ${ghostLead} was deleted from the database` &&
    g2.add_note.endsWith(`Retracted ${DAY}: the Facebook page was not this location's; its lead ${ghostLead} was deleted from the database.`) && g2.usable === false,
  JSON.stringify(g2));
const g3 = await gState(s3.g);
check("S3: held before (the address already a lead): not held now, held_lead_id cleared; the lead itself untouched",
  g3.held === false && g3.held_lead_id === null && g3.verdict === null && g3.contact_outcome === RETRACTED_OUTCOME, JSON.stringify(g3));
const g4 = await gState(s4.g);
const sum = async (id) => one(`SELECT listed, outcome, general_emails, found_by FROM enrich_companies WHERE row_id = $1`, [id]);
const [c1, c9, c4own, c5, c6, c10] = await Promise.all([sum(s1.id), sum(s9.id), sum(s4own.id), sum(s5.id), sum(s6.id), sum(s10.id)]);
check("S4's contact, moved by C6 under its company's own row: taken back, and that own row relisted (no longer listed)",
  g4.usable === false && g4.contact_outcome === RETRACTED_OUTCOME && c4own.listed === false && c4own.general_emails === 0, JSON.stringify({ g4, c4own }));
check("the company rows: S1 unlisted, its own Outcome 'Facebook page not this location's'; the key it gave up taken by S9, waiting 'Listed under another row' before",
  c1.listed === false && c1.outcome === FACEBOOK_OUTCOMES.rejected && c9.listed === true && c9.outcome === "Has a general email",
  JSON.stringify({ c1, c9 }));
const cells1 = Object.fromEntries((await all(`SELECT column_key, status, value, note, display FROM enrich_cells WHERE row_id = $1`, [s1.id])).map((c) => [c.column_key, c]));
check("S1's cells: the check rejected (rules 2), the write-to 'Taken back' naming the General row, the Outcome; each re-checked cell noted and keeping its old one",
  cells1.facebook_email.value.verdict === "rejected" && cells1.facebook_email.value.rules === 2 && cells1.facebook_email.value.was?.value?.verdict === "email" &&
    cells1.facebook_email_write_to.display === "Taken back" && same(cells1.facebook_email_write_to.value.retracted, [s1.g]) && cells1.facebook_email_write_to.value.written === 0 &&
    cells1.company_outcome.value === FACEBOOK_OUTCOMES.rejected && cells1.facebook_email.note.startsWith(`Re-checked ${DAY} (the C8 fix): `),
  JSON.stringify({ check: cells1.facebook_email.value.verdict, write: cells1.facebook_email_write_to.value }));
const newRow = await one(`SELECT r.id, r.run_status, (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'found_in') AS found_in FROM enrich_rows r WHERE r.table_id = $1 AND r.row_key = $2`, [TG, `w:${s5.id}:${s5mail}`]);
const cells5 = Object.fromEntries((await all(`SELECT column_key, status, value, input_hash FROM enrich_cells WHERE row_id = $1`, [s5.id])).map((c) => [c.column_key, c]));
check("S5's new acceptance: its General row written by the write-to's own code (found in facebook, queued for the General checks), the write-to cell with its hash, 'Facebook email sent to checks'",
  newRow?.found_in === "facebook" && newRow.run_status === "queued" && cells5.facebook_email_write_to?.value?.written === 1 && same(cells5.facebook_email_write_to.value.rows, [Number(newRow.id)]) &&
    Boolean(cells5.facebook_email_write_to.input_hash) && cells5.company_outcome?.value === FACEBOOK_OUTCOMES.sent && c5.outcome === FACEBOOK_OUTCOMES.sent,
  JSON.stringify({ newRow, write: cells5.facebook_email_write_to }));
const r10 = await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [s10.id]);
const cells10 = Object.fromEntries((await all(`SELECT column_key, status, note FROM enrich_cells WHERE row_id = $1`, [s10.id])).map((c) => [c.column_key, c]));
check("S10 waits: its page read needs_key with AnyAPI's cap words, the row 'waiting', its old address taken back, the company not listed meanwhile",
  r10.run_status === "waiting" && cells10.facebook_page_contact.status === "needs_key" &&
    cells10.facebook_page_contact.note === `${RECHECK_NOTE(DAY)}: ${CAP_NOT_SET.anyapi_calls}` && stepWords(cells10.facebook_page_contact.note) === CAP_NOT_SET.anyapi_calls &&
    (await gState(s10.g)).found_in === RETRACTED_FOUND_IN && c10.listed === false,
  JSON.stringify({ r10, contact: cells10.facebook_page_contact }));
// The worker's waiting sweep over S10's waiting cells as --apply stored them (prefixed "Re-checked <day> (the C8 fix):
// "), both paid keys set and Reoon's balance readable (a stand-in answers that one read; any other call still meets
// the re-check's guard). The sweep is given S10 alone, so no other row of this database is queued. Before
// recheck-note.mjs it queued such a row at once (the pilot's 3 waits, 2026-12-23).
const s10Notes = (await all(`SELECT DISTINCT note FROM enrich_cells WHERE row_id = $1 AND status = 'needs_key' AND note IS NOT NULL ORDER BY note`, [s10.id])).map((r) => r.note);
const s10SweepDb = (used) => ({
  queued: /** @type {string[]} */ ([]),
  async query(/** @type {string} */ sql, /** @type {any[]} */ params) {
    if (/FROM enrich_rows r/.test(sql)) return { rows: params[0] === 0 ? [{ id: String(s10.id), notes: s10Notes }] : [] };
    if (/FROM enrich_spend_daily/.test(sql)) return { rows: used == null ? [] : [{ used }] };
    if (/UPDATE enrich_rows SET run_status = 'queued'/.test(sql)) {
      this.queued.push(...params[0].map(String));
      return { rowCount: params[0].length };
    }
    return { rows: [] };
  },
});
const capOf = (n) => settingsFrom([{ key: "spend_caps", value: { vendor_calls_per_day: { anyapi: n } } }]);
const guardedFetch = globalThis.fetch;
let reoonReads = 0;
/** @type {any} */
let sweepZero = null;
/** @type {any} */
let sweepSome = null;
const zeroDb = s10SweepDb(null);
const someDb = s10SweepDb(0);
globalThis.fetch = async (input, init) => {
  if (!String(input).includes("/check-account-balance/")) return guardedFetch(input, init);
  reoonReads++;
  return new Response(JSON.stringify({ status: "success", remaining_daily_credits: 400, remaining_instant_credits: 0 }), { status: 200, headers: { "content-type": "application/json" } });
};
try {
  const keysHeld = { OPENAI_API_KEY: "sk-test-not-a-key", ENRICH_REOON_API_KEY: "reoon-test-not-a-key" };
  resetCompanyActions();
  sweepZero = await requeueWaitingTemplateRows(zeroDb, keysHeld, { settings: capOf(0) });
  resetCompanyActions();
  sweepSome = await requeueWaitingTemplateRows(someDb, keysHeld, { settings: capOf(5) });
} finally {
  globalThis.fetch = guardedFetch;
  resetCompanyActions();
}
check("the worker's waiting sweep over S10's stored notes (prefixed by the re-check), both paid keys set and Reoon readable: S10 kept while AnyAPI's cap is 0 (its own words; Reoon never asked), queued once the cap has room",
  s10Notes.length >= 2 && s10Notes.every((n) => n.startsWith(`${RECHECK_NOTE(DAY)}: `)) && s10Notes.some((n) => stepWords(n) === CAP_NOT_SET.anyapi_calls) &&
    sweepZero?.queued === 0 && sweepZero.why === CAP_NOT_SET.anyapi_calls && zeroDb.queued.length === 0 &&
    sweepSome?.queued === 1 && same(someDb.queued, [String(s10.id)]) && reoonReads === 0 &&
    (await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [s10.id])).run_status === "waiting",
  JSON.stringify({ s10Notes, sweepZero, sweepSome, reoonReads }));
const g7 = await gState(s7.g);
const g8 = await gState(s8.g);
check("S7 and S8 left: nothing of theirs written (the General row being worked, the contact a live promotion imports); S6 untouched, still listed",
  g7.found_in === "facebook" && g7.usable === true && g8.found_in === "facebook" && g8.usable === true && c6.listed === true &&
    (await one(`SELECT count(*)::int AS n FROM enrich_cells WHERE row_id = ANY($1::bigint[]) AND note LIKE 'Re-checked%'`, [[s6.id, s7.id, s8.id]])).n === 0,
  JSON.stringify({ g7: g7.found_in, g8: g8.found_in, c6 }));
const g12 = await gState(s12.g);
const g13 = await one(`SELECT r.id, r.run_status, (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'found_in') AS found_in FROM enrich_rows r WHERE r.table_id = $1 AND r.row_key = $2`,
  [TG, `w:${s13.id}:${s13mail}`]);
check("S12's General row, named by the General side only, taken back (its contact retracted); S13's General row written now (the review's M2)",
  g12.found_in === RETRACTED_FOUND_IN && g12.usable === false && g12.contact_outcome === RETRACTED_OUTCOME && g13?.found_in === "facebook" && g13.run_status === "queued",
  JSON.stringify({ g12: g12.found_in, g13 }));
const heldAfter = await heldS1();
check("the review's H1: the held lookup found S1's promoted lead under S1's company while its address was S1's; with the address taken back it leaves that lead out (never listed again through it), leads untouched",
  heldBefore.status === "done" && heldBefore.value?.email === s1mail && heldAfter.status === "empty" && /taken back left out/.test(heldAfter.note ?? ""),
  JSON.stringify({ before: heldBefore.status, after: heldAfter.status, note: heldAfter.note }));
const s11Inputs = {
  company: "Zqxfb Fun Hall", city: "Springfield", state: "IL", phone: "(217) 555-0111", street: "110 Qwert St", website: undefined, domain: undefined, source: "Google Maps", hq: true,
  page: sitePick("zqxfb.fun.hall"), contact: { found: true, title: "Zqxfb Fun Hall", email: s11mail, phone: "(217) 555-0111", address: "110 Qwert St, Springfield, IL 62701" },
};
const liveS11 = await FACEBOOK_ACTIONS.facebook_email_check.run({ inputs: s11Inputs, row: { id: s11.id }, db: pool });
check("the review's M1: the live check of S11, taken back because of a holder: its retracted contact and General row are not its own, so the holder still rejects the address (before: kept as its own and restored)",
  liveS11.status === "done" && liveS11.value?.verdict === "rejected" && /already the general email of 'Asdfg Founders Club'/.test(liveS11.value?.why ?? ""),
  JSON.stringify(liveS11.value));
const leadsAfter = await all(`SELECT id, email, company, city, state, updated_at FROM leads WHERE email LIKE $1 ORDER BY id`, [`%.${HOST}`]);
check("leads never written: the same rows, byte for byte", same(leadsBefore, leadsAfter), JSON.stringify({ before: leadsBefore.length, after: leadsAfter.length }));

// ── R3. A second run, the projection, a restore ──────────────────────────────
section("R3. A second run, the projection of a taken-back row, and a restore");
const plans2 = await planAll(pool, { tables: scope, settings, day: DAY, readOnly });
const applied2 = await applyPlans(pool, plans2, { tables: scope, settings, day: DAY, writeTo, retryMs: 10 });
check("a second run: every row unchanged but the two left (the waiting row's cells are what it planned), nothing written",
  plans2.filter((p) => p.action !== "unchanged" && p.action !== "left").length === 0 && applied2.changed === 0 && applied2.written === 0,
  JSON.stringify(plans2.filter((p) => p.action !== "unchanged").map((p) => [p.id, p.action, p.from, p.to, p.left])));
check("... and it puts right the listing that failed (the review's L2): S11 no longer listed through its address taken back; every re-checked row relisted, none failing",
  (await one(`SELECT listed FROM enrich_companies WHERE row_id = $1`, [s11.id])).listed === false && applied2.relistFailed.length === 0 && applied2.relisted >= 7,
  JSON.stringify({ relisted: applied2.relisted, failed: applied2.relistFailed }));
const projected = contactSummary("general", { general_email: s1mail, inbox_outcome: "Approved", found_in: RETRACTED_FOUND_IN, company_row: String(s1.id) });
check("the projection of a taken-back General row (a forced re-run) writes its contact retracted again: no verdict, not usable, found by facebook",
  projected.verdict === null && projected.usable === false && projected.held === false && projected.outcome === RETRACTED_OUTCOME && projected.found_by === "facebook",
  JSON.stringify(projected));
const writeCol = scope[0].columns.get("facebook_email_write_to");
const restoredWrite = await ACTIONS.write_to_table.run({
  inputs: { items: [{ type: "email", value: s1mail, found_in: "facebook" }], "map:company": "Zqxfb Toll Shine" }, config: writeCol.config, row: { id: s1.id },
  table: { id: TC, client_tag: T }, column: writeCol, db: pool, settings,
});
const g1r = await gState(s1.g);
check("the address accepted again: the write-to writes the same row key and restores it (its mark back to facebook, the row queued for its projection); a dropped push stays dropped",
  restoredWrite.status === "done" && same(restoredWrite.value.rows, [s1.g]) && /restored/.test(restoredWrite.note) && g1r.found_in === "facebook" && g1r.run_status === "queued" &&
    (await gState(s2.g)).auto_push_state === "dropped",
  JSON.stringify({ restoredWrite, g1r }));

// ── R4. The live guard ───────────────────────────────────────────────────────
section("R4. The live guard: the Facebook write-to takes back its General row when the check no longer accepts it");
const unmet = ACTIONS.write_to_table.unmet;
const guardOff = await unmet({ column: writeCol, prev: { status: "done", value: { written: 1, rows: [s6.g], capped: 0 } }, values: {}, db: pool, row: { id: s6.id } });
const otherCol = await unmet({ column: { key: "general_email_write_to" }, prev: { status: "done", value: { written: 1, rows: [s6.g] } }, values: { facebook_email: { verdict: "rejected" } }, db: pool, row: { id: s6.id } });
const still = await unmet({ column: writeCol, prev: { status: "done", value: { written: 1, rows: [s6.g] } }, values: { facebook_email: { verdict: "email" } }, db: pool, row: { id: s6.id } });
check("not for a row not judged this pass (no eligible check: a duplicate, a switched-off column), another write-to, or a check that still accepts: the engine's skip, nothing touched",
  guardOff === null && otherCol === null && still === null && (await gState(s6.g)).found_in === "facebook", JSON.stringify({ guardOff, otherCol, still }));
const flipped = await unmet({ column: writeCol, prev: { status: "done", value: { written: 1, rows: [s6.g], capped: 0 } },
  values: { facebook_email: { verdict: "rejected", why: "made up: the page is another location's" } }, db: pool, row: { id: s6.id } });
const g6 = await gState(s6.g);
const c6b = await sum(s6.id);
check("a row still eligible whose check now rejects: its General row taken back, the cell 'Taken back', the company relisted (no longer listed)",
  flipped?.status === "done" && flipped.display === "Taken back" && same(flipped.value.retracted, [s6.g]) && g6.found_in === RETRACTED_FOUND_IN && g6.usable === false && c6b.listed === false,
  JSON.stringify({ flipped, g6: g6.found_in, c6b }));
const keptCell = await unmet({ column: writeCol, prev: { status: "done", value: flipped.value, display: "Taken back", note: flipped.note }, values: { facebook_email: { verdict: "rejected" } }, db: pool, row: { id: s6.id } });
check("... the next pass keeps the cell 'Taken back' as it is", keptCell?.display === "Taken back" && same(keptCell.value.retracted, [s6.g]), JSON.stringify(keptCell));
// Through the engine, the client switched off: the write-to is skipped "Switched off", nothing touched.
const s7cells = new Map((await all(`SELECT column_key, status, value FROM enrich_cells WHERE row_id = $1`, [s7.id])).map((c) => [c.column_key, c]));
const offRun = await runRow({
  row: { id: s7.id, created_at: new Date(), run_force: [] }, table: { id: TC, client_tag: T, template: "companies_v2" },
  columns: [{ key: "facebook_email", kind: "input", position: 1, phase: 1 }, { ...writeCol, phase: 1, position: 2 }], cells: s7cells, env: {}, db: pool, settings,
  hooks: {},
});
check("through the engine with the client switched off: the write-to is 'Switched off', never run, and its General row untouched",
  offRun.errors === 0 && (await gState(s7.g)).found_in === "facebook", JSON.stringify(offRun.values?.facebook_email_write_to ?? null));
// The review's H2: an errored pass overwrote the cell (no rows named); the General side still finds the row.
const erased = { status: "error", value: null, note: "Not worked out: Facebook email check failed" };
const viaContact = await unmet({ column: writeCol, prev: erased, values: { facebook_email: { verdict: "rejected", why: "made up: another location's page" } }, db: pool,
  row: { id: s9.id }, table: { id: TC, client_tag: T } });
const viaKey = await unmet({ column: writeCol, prev: erased, values: { facebook_email: { verdict: "rejected", why: "made up: another location's page", email: s14mail },
  facebook_page_contact: { found: true, email: s14mail } }, db: pool, row: { id: s14.id }, table: { id: TC, client_tag: T } });
check("the review's H2, live: a cell an errored pass overwrote names no row, yet the guard takes back the row's General row, found by its contact (S9) or, with no contact yet, by this pass's address (S14)",
  viaContact?.display === "Taken back" && same(viaContact.value.retracted, [s9.g]) && (await gState(s9.g)).found_in === RETRACTED_FOUND_IN &&
    viaKey?.display === "Taken back" && same(viaKey.value.retracted, [s14.g]) && (await gState(s14.g)).found_in === RETRACTED_FOUND_IN,
  JSON.stringify({ viaContact, viaKey }));

// ── R5. --undo ───────────────────────────────────────────────────────────────
section("R5. --undo (emergencies only)");
const dry = await undoRecheck(pool, { tables: scope, day: DAY, dryRun: true });
const undone = await undoRecheck(pool, { tables: scope, day: DAY, retryMs: 10 });
const cells1u = Object.fromEntries((await all(`SELECT column_key, value FROM enrich_cells WHERE row_id = $1`, [s1.id])).map((c) => [c.column_key, c]));
const newRowU = await gState(Number(newRow.id));
const g2u = await gState(s2.g);
check("--undo: the re-checked cells put back as they were (S1's check accepted again), the General rows it took back restored, the one it wrote new taken back",
  dry.rows === 10 && undone.rows === 10 && cells1u.facebook_email.value.verdict === "email" && !("was" in cells1u.facebook_email.value) &&
    g2u.found_in === "facebook" && newRowU.found_in === RETRACTED_FOUND_IN && (await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [s10.id])).run_status === "done",
  JSON.stringify({ dry, undone, g2u: g2u.found_in, newRowU: newRowU.found_in }));
const new15 = await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = $2`, [TG, `w:${s15.id}:${s15new}`]);
const cells12u = Object.fromEntries((await all(`SELECT column_key, status, note FROM enrich_cells WHERE row_id = $1`, [s12.id])).map((c) => [c.column_key, c]));
check("--undo of a row taken back and written new in one plan (the review's L3): its old General row restored and the new one taken back; S12's cells back to 'Switched off', its row restored",
  (await gState(s15.g)).found_in === "facebook" && Boolean(new15) && (await gState(Number(new15.id))).found_in === RETRACTED_FOUND_IN &&
    cells12u.facebook_email?.status === "skipped" && cells12u.facebook_email?.note === "Switched off: facebook_emails" && (await gState(s12.g)).found_in === "facebook",
  JSON.stringify({ g15: (await gState(s15.g)).found_in, new15, s12: cells12u.facebook_email }));

check("no vendor or AI call was tried through the whole run (the re-check's guard)", guard.calls === 0, `${guard.calls} calls`);
await cleanup();
await pool.end();
console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
