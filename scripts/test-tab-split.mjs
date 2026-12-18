#!/usr/bin/env node
// Checks for the AI Ark and Clay split (2026-12-12), no database and no network:
// the source of the pages and panels, plus the two small modules they share.
//   A. the Clay tab starts no AI Ark pull: no sheet, no Pull companies / Find
//      people buttons; an old ?pull= link goes to the same section of the AI Ark
//      tab; its empty states point there; its "AI Ark runs" view stays. The two
//      pulls it starts are Clay's own search (migration 158): Find Companies and
//      Find People from LinkedIn (Clay), through their own sheet and routes
//   B. src/components/clay/pull-sheets.tsx is gone, and nothing imports it
//   C. the AI Ark tab: Pull people, Pull companies and Find people (?section=),
//      the panels from the client alone, the anchors and the edit links, the
//      reload counter, the unsaved-filters note on `edited`
//   D. the moved panels (src/components/aiark/pull-panels.tsx) keep the sheet's
//      loads, polls, Cancel and "a pull started or ended"
//   E. the Companies tab links to the AI Ark tab; no link opens a pull on the Clay tab
//   F. sectionOf and aiArkHref (src/lib/aiark/sections.ts), run for real
//   G. "LinkedIn (AI Ark data)" where it is still drawn (the history badges), its hint, and
//      every stored label as it was; the lead runs' two LinkedIn steps named on screen as
//      the Clay tab's two Clay searches, "Find People from LinkedIn (Clay)" and "Find
//      Companies from LinkedIn (Clay)" (on screen only: the worker keeps step keys)
//   H. LinkedIn (AI Ark data) off the screens since the Clay switch (2026-12-14):
//      LINKEDIN_ON_SCREENS false, every picker, box, card and settings block of it drawn
//      only under that flag (its code kept, so it can come back), the screens that named
//      it no longer do, its places and keywords edited on the Clay tab's search panel,
//      and migration 159 switching it off with its client list kept
//   I. the Find People from LinkedIn (Clay) sheet's choice (src/lib/clay/sheet.ts, run
//      for real, and the sheet's use of it): "People in the client's places" (run 1,
//      the default, its words, body and refusals as before) or "People at its companies
//      with no good lead yet" (run 2): the body a Start sends (who, its own version),
//      every refusal in plain words and in order (run 1's never run 2's, and the other
//      way round), the companies that qualify and why the others are left out, what a
//      size asks and would likely use, what Clay will be asked, and each pull listed with
//      its own label and counts
//   J. how far a run-1 or Find Companies pull read (src/lib/clay/sheet.ts, run for real,
//      and the sheet's use of it; 2026-12-16): "Reads every match, at most N"; while it
//      runs "N read so far" and "Clay has more" (a search still to end, progress.ended);
//      finished with every search ended, "All N matches read" and a full bar, even when
//      the last page also reached the size; every search ended but answers lost on the
//      way, "At least N match, up to L may be missing" and the bar short of full (a
//      lost page can't be asked for again); at its size with Clay having more, "N read,
//      the most one pull reads"; a row with no progress.ended as before (its stored stop
//      reason below); a Find People pull's job types; the Start's Last pull line ("Clay
//      may have more." only when a search was not read to its end); the largest pull now
//      (the smaller of the size limit and the room); the Pull card's words
//   K. the one pull's section on the Clay tab (C2 stages 9a and 9b, beside the two
//      Find sheets, which stay): ?client=TAG&clay=pull (pullHref) and the Pull
//      buttons open it; its card reads GET /api/pull for the size and mode on screen,
//      clicks with one confirm (and a second naming a receive block), shows an open
//      pull's progress with Cancel the pull; the Maps pull beside the button through
//      this app's own routes only (never the scraper app's address or key in the
//      browser's code); the history through its own routes and buttons; and
//      src/lib/pull/page.ts run for real: the split as the click cuts it (pullSizes),
//      the stages and what each asks, run 2's left-out words (refusals.mjs's), the
//      cost box, the confirms, the click's body and answers, the Maps button in every
//      state with its pace and its confirm, the history's pace, buttons and confirms
//   L. the settings sheet's part for the pull and run 2 (C2 stage 9a): Pulls (the
//      switch, the default size, the sizes offered, the split, run 2's wait) and run
//      2's own numbers under the Clay searches (the days before a company is asked
//      again, the companies in one query, its longest query, the state guard; its
//      lead-run size stays out with 7b), each wired to what the save sends; and Run
//      now's words while a pull holds the client's one open run (a pull, not a lead
//      run: src/lib/client-runs/words.ts alreadyOpenWords, run for real)
//   M. the count card, "How many match?" (C10 step 4, src/lib/clay/sheet.ts run for
//      real, and the sheet's use of it): the lead and the button's words, the
//      allowance and the check-in under it, every refusal in plain words and in
//      order, the confirms; while it goes (found so far, new, held, Clay has more, how
//      long; by search and job type); once it stops (exact or at least N, each record by
//      where it landed; what came back twice; a search Clay dropped; the results used
//      and left); the check-in's question with Keep counting / Stop here, Continue
//      counting (anyway, after a dropped search) and when there is none; the waits; the
//      examples; the Add estimate, marked as one; run 2's free count; a pull's Start
//      refused while a count holds the slot; the sheet wired to the routes and the
//      poll; the routes manager and up; and the settings sheet's count fields (the
//      switch, its clients, the check-in, the ceiling, the page size; nothing else)
//   N. Add from the count (C10 step 5, src/lib/clay/sheet.ts run for real, and the
//      sheet's use of it): the buttons, every refusal in order (what is left in the
//      list only as read for the count shown), the confirm, the progress, waits and
//      ends, Stop adding, the estimate pricing what is left, the sheet's wiring (Add
//      drawn while an add goes whatever the count's state, the setup read again
//      when an add ends, the spinner on the button pressed) and the route
//
// Placeholder tags and made-up numbers only: the repo is public.
//
//   node scripts/test-tab-split.mjs

import { existsSync, readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { checker } from "./fixtures/test-support.mjs";
import { isLinkedinSource, LINKEDIN_LABELS } from "./lib/aiark/linkedin-labels.mjs";
import { CLAY_LABELS } from "./lib/clay/labels.mjs";

const t0 = Date.now();
const count = checker();
const { check, section } = count;

const source = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const exists = (p) => existsSync(new URL(`../${p}`, import.meta.url));
/** A TypeScript module with no imports left once types are dropped, loaded as it is. */
async function loadTs(p) {
  const js = ts.transpileModule(source(p), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  return import(`data:text/javascript,${encodeURIComponent(js)}`);
}
/** A TypeScript module whose only imports left once types are dropped are the repo's own .mjs modules, those imports made absolute. */
async function loadTsWithMjs(p) {
  const at = new URL(`../${p}`, import.meta.url);
  const js = ts.transpileModule(source(p), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText.replace(
    /from "(\.\.?\/[^"]+\.mjs)"/g,
    (_, rel) => `from ${JSON.stringify(new URL(rel, at).href)}`
  );
  return import(`data:text/javascript,${encodeURIComponent(js)}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Every .ts and .tsx file under a folder of the repo, as [path, text]. */
function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(new URL(`../${d}`, import.meta.url), { withFileTypes: true })) {
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs)$/.test(e.name)) out.push([p, source(p)]);
    }
  };
  walk(dir);
  return out;
}
const countOf = (text, needle) => text.split(needle).length - 1;

const CLAY = "src/app/(app)/leads/clay/page.tsx";
const AIARK = "src/app/(app)/leads/ai-ark/page.tsx";
const COMPANIES = "src/app/(app)/leads/companies/page.tsx";
const PANELS = "src/components/aiark/pull-panels.tsx";
const PULL = "src/components/companies/pull-panel.tsx";
const PEOPLE = "src/components/companies/people-panel.tsx";
const CARD = "src/components/aiark/linkedin-settings-card.tsx";
const SHEET = "src/components/companies/settings-sheet.tsx";
const CANDIDATES = "src/components/companies/candidates-list.tsx";
// The people-found table's words, hints included, live in the glossary since 2026-12-12 (D3).
const PLAIN = "src/lib/companies/plain-words.ts";
const LINKEDIN_LISTS = "src/components/aiark/linkedin-lists.tsx";
const LISTS = "src/app/(app)/lists/page.tsx";
// The lead runs' step names (client runs, P4): the worker writes step keys, and these words name the steps on screen.
const RUN_WORDS = "src/lib/client-runs/words.ts";

// ── A. The Clay tab ─────────────────────────────────────────────────────────

section("A. The Clay tab starts no AI Ark pull (only Clay's own search)");
const clay = source(CLAY);
check("no pull sheet: no import, no PullSheet, no pull state",
  !clay.includes("pull-sheets") && !clay.includes("PullSheet") && !clay.includes("setPull") && !clay.includes("pullTag"));
check("no Pull companies or Find people button", !clay.includes("<Search /> Pull companies") && !clay.includes("<UserSearch /> Find people"));
check("an old ?pull= link: companies goes to Pull companies, people to Find people, for the ?client= it named",
  clay.includes('const oldPull = params.get("pull");') &&
    clay.includes('oldPull === "companies" ? "pull-companies" : oldPull === "people" ? "find-people" : null') &&
    clay.includes("if (pullSection) router.replace(aiArkHref(linkClient, pullSection));"));
check("... no table opens and the tables aren't read while it goes, and nothing is drawn",
  clay.includes("if (pullSection || !tables?.length || (tableId && tables.some((t) => t.id === tableId))) return;") &&
    clay.includes("if (canView && !pullSection) loadTables();") && clay.includes("if (pullSection) return null;") &&
    clay.includes("}, [pullSection, tables, tableId, router, linkTag, linkClient, linkKind]);"));
check("its empty states point to the AI Ark tab: the client with no tables, no tables at all, an empty pipeline table",
  countOf(clay, "Open the AI Ark tab") === 3 && clay.includes('router.push(aiArkHref(bareTag, "pull-companies"))') &&
    clay.includes("router.push(aiArkHref(null))") && clay.includes('aiArkHref(table.client_tag, table.kind === "people" ? "find-people" : "pull-companies")'));
check("no note says rows come from pulls or people runs on the Companies tab",
  !/(pulls?|people runs?|pull or people run) on the Companies tab/.test(clay) && clay.includes("Companies arrive from pulls on the AI Ark tab (Pull companies)") &&
    clay.includes("People arrive from people runs on the AI Ark tab (Find people)"));
check("the Companies tab buttons stay", countOf(clay, "<Store /> Companies tab") === 2);
const claySheet = source("src/components/clay/clay-search-sheet.tsx");
check("the pulls it starts are Clay's own search: Find Companies and Find People from LinkedIn (Clay), from the Companies and People tables' bars and the no-tables view, through their sheet and routes",
  clay.includes('import { ClaySearchSheet } from "@/components/clay/clay-search-sheet";') && countOf(clay, "<Search /> Find companies (Clay)") === 2 &&
    countOf(clay, "<Search /> Find people (Clay)") === 2 && clay.includes('table.template === "people_v1" && (') && clay.includes('kind === "people" ? "people" : "companies"') &&
    clay.includes('table.template === "companies_v2" && (') && !/\/api\/(companies|aiark)\/[a-z/]*runs/.test(clay) &&
    claySheet.includes('"/api/clay/search/runs"') && claySheet.includes('"/api/clay/search/runs/cancel"') && !/\/api\/(companies|aiark)\//.test(claySheet));
check("its AI Ark runs view stays as it was: the tab, the run picker and the AI Ark tab button",
  clay.includes('{ kind: "ai_ark", label: "AI Ark runs" },') && clay.includes('aria-label="AI Ark run"') && clay.includes("<UserSearch /> AI Ark tab"));
check("the grid view and the add bar stay in the page (other tests pin them)",
  (clay.match(/run=\{isRun\}/g) ?? []).length === 2 && (clay.match(/notRunHere\(c, \{ run: isRun \}\)/g) ?? []).length === 2 &&
    clay.includes("function AddToDatabase(") && clay.includes("function TableView("));

// ── B. The sheet is gone ────────────────────────────────────────────────────

section("B. The Clay tab's pull sheet is gone");
check("src/components/clay/pull-sheets.tsx no longer exists", !exists("src/components/clay/pull-sheets.tsx"));
const importers = filesUnder("src").filter(([, text]) => /pull-sheets|PullSheet\b/.test(text)).map(([p]) => p);
check("nothing under src imports it", importers.length === 0, importers.join(", "));

// ── C. The AI Ark tab ───────────────────────────────────────────────────────

section("C. The AI Ark tab: three sections");
const aiark = source(AIARK);
check("reads ?section= with sectionOf, and the panels from their own file",
  aiark.includes('const section = sectionOf(params.get("section"));') && aiark.includes('import { PullPanels } from "@/components/aiark/pull-panels";'));
check("the sections: Pull people, Pull companies, Find people, each with a hint",
  /section: "pull-people",\s*label: "Pull people",\s*hint:/.test(aiark) && /section: "pull-companies",\s*label: "Pull companies",\s*hint:/.test(aiark) &&
    /section: "find-people",\s*label: "Find people",\s*hint:/.test(aiark));
check("the strip and the panels need only the client: they show when the tab's own setup failed",
  aiark.includes("{tag && <SectionStrip section={section} onPick={(s) => router.replace(aiArkHref(tag, s), { scroll: false })} />}") &&
    aiark.includes('{tag && (ready || section !== "pull-people") && (') && !aiark.includes("{setup && tag && form && plan && ("));
check("Pull companies and Find people render the panels, keyed per section and client",
  aiark.includes("<PullPanels") && aiark.includes("key={`${section}|${tag}`}") && aiark.includes('kind={section === "pull-companies" ? "companies" : "people"}') &&
    aiark.includes("reloadKey={panelsTick}") && aiark.includes("onChanged={refreshQuietly}") && aiark.includes("onEdit={edit}"));
check("Pull people keeps its three cards",
  aiark.includes('title="What AI Ark will be asked"') && aiark.includes('title="Pull people"') && aiark.includes("<Card title=\"Pulls\" sub={`${tag}'s AI Ark runs, newest first`}>") &&
    aiark.indexOf('section !== "pull-people" ? (') < aiark.indexOf('title="What AI Ark will be asked"'));
check("a client switch keeps the section", aiark.includes("onChange={(t) => router.replace(aiArkHref(t, section))}"));
check("the anchors: the People filters card and the LinkedIn (AI Ark data) card",
  aiark.includes('id="people-filters"') && aiark.includes('<div id="linkedin-searches" className="scroll-mt-4">') && aiark.includes("<section id={id}"));
check("an edit link scrolls there, and opens the LinkedIn card on the search it names",
  aiark.includes('if (to !== "filters") setLinkedinKind(to);') &&
    aiark.includes('document.getElementById(to === "filters" ? "people-filters" : "linkedin-searches")?.scrollIntoView(') &&
    aiark.includes("kind={linkedinKind}") && aiark.includes("onKindChange={setLinkedinKind}"));
check("the panels read their setup again after a People filters save, a LinkedIn save and Reload (not remounted)",
  countOf(aiark, "setPanelsTick((n) => n + 1);") === 2 && aiark.includes("onSaved={() => setPanelsTick((n) => n + 1)}") &&
    /if \(!keepEdits\(\)\) return;\s*load\(\);\s*setPanelsTick\(\(n\) => n \+ 1\);/.test(aiark));
check("the unsaved-filters note shows on edited (not dirty), in both new sections",
  /\{edited && \(\s*<div className="flex gap-2 rounded-2xl bg-\[var\(--warning\)\]\/12/.test(aiark) &&
    aiark.includes("The People filters have changes that aren&apos;t saved.") && !/\{dirty && \(\s*<div className="flex gap-2 rounded-2xl/.test(aiark));
check("company pulls are no longer said to be on the Companies tab", !aiark.includes("/leads/companies?client=") && aiark.includes('href={aiArkHref(tag, "pull-companies")}'));
const at = aiark.indexOf('label="Leave out industries"');
check("test-competitors' pin still holds: the competitors line within 600 characters of 'Leave out industries'",
  at > 0 && aiark.indexOf("<CompetitorsLine list={setup.competitors} />", at) - at < 600);

// ── D. The moved panels ─────────────────────────────────────────────────────

section("D. Pull companies and Find people, moved as they were");
const panels = source(PANELS);
check("exports PullPanels and PullKind", panels.includes("export function PullPanels(") && panels.includes('export type PullKind = "companies" | "people";'));
check("the same loads, polls and give-up: 5 s busy, 20 s idle, 30 s",
  panels.includes("/api/companies/setup?${q}") && panels.includes("/api/companies/people/setup?${q}") && panels.includes("/api/companies/runs?${q}") &&
    panels.includes("/api/companies/people/runs?${q}") && panels.includes("busy ? 5_000 : 20_000") && panels.includes("ctl.abort(), 30_000"));
check("read again whenever reloadKey changes", panels.includes("}, [kind, load, loadPeople, reloadKey]);"));
check("Cancel stops a whole pull in parts, and a pull starting or ending calls onChanged",
  panels.includes('fetch("/api/companies/runs/cancel"') && panels.includes("Array.isArray(j.ids) ? j.ids : [run.id]") &&
    panels.includes("if ((was.current.pulling && !pulling) || (was.current.working && !working)) {") && countOf(panels, "onChanged();") === 3);
check("the cards, each with the edit links",
  panels.includes("<PullCard") && panels.includes("<PullsCard tag={tag} runs={runs} onCancel={cancel} />") && panels.includes("<PlanCard tag={tag} setup={setup} />") &&
    panels.includes("<FiltersCard setup={setup} onEdit={onEdit} />") && panels.includes("<PeoplePanel") && countOf(panels, "onEdit={onEdit}") === 3);
const pull = source(PULL);
const people = source(PEOPLE);
check("the edit links open the People filters or the LinkedIn search on the AI Ark tab, not a new page",
  pull.includes("onClick={() => onEdit(plan.kind)}") && pull.includes('onClick={() => onEdit("filters")}') && people.includes('onClick={() => onEdit("filters")}') &&
    !pull.includes("Edit on the AI Ark tab") && !people.includes("Edit on the AI Ark tab") && !pull.includes("/leads/ai-ark?client=") && !people.includes("/leads/ai-ark?client="));

// ── E. Links ────────────────────────────────────────────────────────────────

section("E. The Companies tab and every link");
const companies = source(COMPANIES);
check("the Companies tab's Pull companies and Find people open the AI Ark tab's sections",
  companies.includes('<Link href={aiArkHref(tag, "pull-companies")}>') && companies.includes('<Link href={aiArkHref(tag, "find-people")}>') &&
    companies.includes("AI Ark&apos;s own pulls stay on the AI Ark tab") && !companies.includes("/leads/clay?client="));
check("... and the one pull, on the Clay tab, is linked first (pullHref: the section's own address)",
  companies.includes('import { pullHref } from "@/lib/pull/href";') && companies.includes("<Link href={pullHref(tag)}>") &&
    companies.includes("The one pull is on the Clay tab:") && companies.indexOf("<Link href={pullHref(tag)}>") < companies.indexOf('<Link href={aiArkHref(tag, "pull-companies")}>'));
const clayPullLinks = filesUnder("src").filter(([, text]) => /\/leads\/clay\?[^"'`\s]*pull=/.test(text)).map(([p]) => p);
check("no link anywhere opens a pull on the Clay tab", clayPullLinks.length === 0, clayPullLinks.join(", "));
check("the rows route's refusal names the AI Ark tab",
  source("src/app/api/enrich/rows/route.ts").includes("This Companies table takes only the companies its pulls bring in on the AI Ark tab, not CSV rows"));

// ── F. The sections module ──────────────────────────────────────────────────

section("F. sectionOf and aiArkHref");
const sections = await loadTs("src/lib/aiark/sections.ts");
check("the sections, Pull people first", JSON.stringify(sections.AI_ARK_SECTIONS) === JSON.stringify(["pull-people", "pull-companies", "find-people"]));
check("sectionOf: the two named sections as they are, anything else Pull people",
  sections.sectionOf("pull-companies") === "pull-companies" && sections.sectionOf("find-people") === "find-people" &&
    [null, undefined, "", "companies", "people", "PULL-COMPANIES", "pull-people"].every((v) => sections.sectionOf(v) === "pull-people"));
check("aiArkHref: the client, then the section; Pull people needs none",
  sections.aiArkHref("TESTA", "pull-companies") === "/leads/ai-ark?client=TESTA&section=pull-companies" &&
    sections.aiArkHref("TESTA", "find-people") === "/leads/ai-ark?client=TESTA&section=find-people" &&
    sections.aiArkHref("TESTA") === "/leads/ai-ark?client=TESTA" && sections.aiArkHref("TESTA", "pull-people") === "/leads/ai-ark?client=TESTA",
  sections.aiArkHref("TESTA", "pull-companies"));
check("... with no client, the section alone or the bare tab; a tag is encoded",
  sections.aiArkHref(null, "find-people") === "/leads/ai-ark?section=find-people" && sections.aiArkHref(null) === "/leads/ai-ark" &&
    sections.aiArkHref("", "pull-companies") === "/leads/ai-ark?section=pull-companies" &&
    sections.aiArkHref("TESTA&B", "find-people") === "/leads/ai-ark?client=TESTA%26B&section=find-people");

// ── G. The name on screen, and what is stored ───────────────────────────────

section("G. LinkedIn (AI Ark data) on screen; stored labels as they were");
const linkedinTypes = await loadTs("src/lib/linkedin/types.ts");
check("LINKEDIN_SHOWN is LinkedIn (AI Ark data)", linkedinTypes.LINKEDIN_SHOWN === "LinkedIn (AI Ark data)");
const about = linkedinTypes.LINKEDIN_ABOUT;
check("its hint: an AI Ark search with the client's places and keywords from its Clay LinkedIn search, AI Ark credits, no Clay",
  about === "An AI Ark search that uses the client's places and keywords from its Clay LinkedIn search. It runs on AI Ark and uses AI Ark credits. Clay is not used.");
const ui = [PULL, PEOPLE, CARD, SHEET, CANDIDATES, PLAIN, LINKEDIN_LISTS, LISTS, AIARK, COMPANIES, CLAY, PANELS, RUN_WORDS].map((p) => [p, source(p)]);
const claims = ui.filter(([, text]) => /copy of LinkedIn|LinkedIn's data|LinkedIn data\b/i.test(text)).map(([p]) => p);
check("no screen says where AI Ark's own data comes from (no 'copy of LinkedIn', no 'LinkedIn data')", claims.length === 0, claims.join(", "));
// "LinkedIn profile reads" is another switch (AI steps reading LinkedIn pages), not this source.
const bare = ui
  .map(([p, text]) => [p, text.replaceAll('label="LinkedIn profile reads"', "")])
  .filter(([, text]) => />LinkedIn</.test(text) || /"LinkedIn"/.test(text) || /\(LinkedIn\)/.test(text) || /"LinkedIn /.test(text) || /`LinkedIn [a-z]/.test(text) ||
    /label="LinkedIn searches"/.test(text) || /LinkedIn: \{/.test(text))
  .map(([p]) => p);
check("no bare 'LinkedIn' label left: no >LinkedIn<, \"LinkedIn\", (LinkedIn), \"LinkedIn …\", `LinkedIn …`", bare.length === 0, bare.join(", "));
const importsShown = [PULL, PEOPLE, CARD, SHEET, PLAIN, AIARK].filter((p) => !/import \{[^}]*\bLINKEDIN_SHOWN\b[^}]*\} from "@\/lib\/linkedin\/types";/.test(source(p)));
check("each screen that still names the source (its badges, its code kept behind LINKEDIN_ON_SCREENS, the candidates' hints) reads LINKEDIN_SHOWN",
  importsShown.length === 0, importsShown.join(", "));
/** A file's code without its comments (a line comment, a block or JSX comment), so a note about the change doesn't count as naming it on screen. */
const codeOf = (p) => source(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const stillNamed = [LISTS, COMPANIES, CLAY, RUN_WORDS].filter((p) => /LINKEDIN_SHOWN|AI Ark data/.test(codeOf(p)));
check("the screens it was taken off no longer name it: the Lists page, the Companies tab, the Clay tab and the lead runs' words", stillNamed.length === 0, stillNamed.join(", "));
check("the source picker: AI Ark search or the panel's own name, and LinkedIn (AI Ark data), its hint or why it can't be used, wide enough",
  pull.includes('label: "AI Ark search",') && pull.includes('option("ai_ark", aiArk.label, false, aiArk.title)') &&
    pull.includes('option("linkedin", LINKEDIN_SHOWN, Boolean(linkedinWhy) && value !== "linkedin", linkedinWhy ?? LINKEDIN_ABOUT)') && pull.includes("w-[360px]"));
check("Find people names its AI Ark source: At its companies (AI Ark)",
  people.includes('label: "At its companies (AI Ark)",') && people.includes("aiArk={AT_ITS_COMPANIES}") && people.includes('<Card title="Find people"'));
check("the plan box, the badges, the confirms and the Start button say LinkedIn (AI Ark data)",
  pull.includes('{LINKEDIN_SHOWN} {plan.kind === "people" ? "people" : "company"} search') && pull.includes("{LINKEDIN_SHOWN}</span>") &&
    countOf(people, "{LINKEDIN_SHOWN}</span>") === 2 && pull.includes("const which = linkedin ? `${LINKEDIN_SHOWN} ` : \"\";") &&
    people.includes("const which = linkedin ? `${LINKEDIN_SHOWN} ` : \"\";") && people.includes("{linkedin ? `: ${LINKEDIN_SHOWN}` : \"\"}"));
check("each reason LinkedIn can't be used names it",
  (pull.match(/^ {2}if \(.*\) return `[^`]*\$\{LINKEDIN_SHOWN\}[^`]*`;$/gm) ?? []).length === 6);
const card = source(CARD);
check("the LinkedIn card: title, hint, pill, preview heading and toasts",
  card.includes("{LINKEDIN_SHOWN} searches</h2>") && card.includes("{LINKEDIN_ABOUT} Edit this client&apos;s own places") &&
    card.includes("`${LINKEDIN_SHOWN} searches off`") && card.includes("What a {LINKEDIN_SHOWN} {kindWord} search sends") &&
    card.includes("`${LINKEDIN_SHOWN} ${k === \"people\" ? \"people\" : \"company\"} search saved for ${tag}`"));
check("... it keeps its own search unless the page holds it", card.includes("const kind = shownKind ?? ownKind;") && card.includes("const setKind = onKindChange ?? setOwnKind;"));
const sheet = source(SHEET);
check("the settings sheet: the switch, its client list and the hints say LinkedIn (AI Ark data) and what it is",
  countOf(sheet, "label={`${LINKEDIN_SHOWN} searches`}") === 2 && countOf(sheet, "${LINKEDIN_ABOUT}") === 2);
check("'LinkedIn profile reads' is another switch, and stays as it was",
  sheet.includes('label="LinkedIn profile reads"') && sheet.includes("Keep this off until LinkedIn's terms are signed off in writing."));
check("the candidates' hints (in the glossary the Result column reads)", countOf(source(PLAIN), "${LINKEDIN_SHOWN}") === 3 && source(CANDIDATES).includes("personResult(c, status)"));
check("LINKEDIN_LABELS as it was, every value",
  JSON.stringify(LINKEDIN_LABELS) ===
    JSON.stringify({
      source: "LinkedIn",
      companyPull: "LinkedIn company pull (AI Ark)",
      peopleRun: "LinkedIn people run (AI Ark)",
      companyRows: "LinkedIn companies (AI Ark)",
      companyRowsCopied: "LinkedIn companies (AI Ark): copied from an earlier pull (no charge)",
      personCompanies: "LinkedIn people (AI Ark)",
      projection: "LinkedIn (AI Ark)",
    }) && Object.isFrozen(LINKEDIN_LABELS));
check("isLinkedinSource still matches the stored labels, and only them",
  Object.values(LINKEDIN_LABELS).every((l) => isLinkedinSource(l)) && !isLinkedinSource("Companies (AI Ark)") && !isLinkedinSource(null));
const runWords = source(RUN_WORDS);
check("the lead runs' two LinkedIn steps are named on screen as the Clay tab's two Clay searches (CLAY_LABELS), and the worker names its steps by key (stepRef), never by label",
  runWords.includes("people_linkedin: CLAY_LABELS.people,") && runWords.includes("companies_linkedin: CLAY_LABELS.companies,") &&
    runWords.includes('import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";') &&
    CLAY_LABELS.people === "Find People from LinkedIn (Clay)" && CLAY_LABELS.companies === "Find Companies from LinkedIn (Clay)" &&
    /export const stepRef = \(step\) => `\{\$\{step\}\}`;/.test(source("scripts/lib/client-runs/advance.mjs")) &&
    !/\bSTEP_LABELS\s*=/.test(source("scripts/lib/client-runs/advance.mjs")));
check("... and those labels are the ones the Clay tab shows: its panel's titles and its table bar's buttons",
  claySheet.includes('const title = kind === "companies" ? "Find Companies from LinkedIn (Clay)" : "Find People from LinkedIn (Clay)";') &&
    clay.includes('title="Find Companies from LinkedIn (Clay): companies from Clay\'s search into this table"') &&
    clay.includes('title="Find People from LinkedIn (Clay): people from Clay\'s search into this table"'));
const libNew = filesUnder("scripts/lib").filter(([, text]) => text.includes("AI Ark data")).map(([p]) => p);
check("no stored label or worker message changed: nothing in scripts/lib says AI Ark data", libNew.length === 0, libNew.join(", "));

// ── H. Off the screens since the Clay switch ────────────────────────────────

section("H. LinkedIn (AI Ark data) off the screens (2026-12-14), its code kept so it can come back");
check("LINKEDIN_ON_SCREENS is false", linkedinTypes.LINKEDIN_ON_SCREENS === false);
check("Pull companies: its source picker drawn only under the flag, and the LinkedIn search read only under it (twice: the pull and the filters card)",
  pull.includes("{LINKEDIN_ON_SCREENS && (\n          <div className=\"flex flex-wrap items-center gap-3\">\n            <span className=\"w-20 text-[12.5px] text-muted-foreground\">Search</span>\n            <SourcePicker") &&
    countOf(pull, "const li = LINKEDIN_ON_SCREENS ? setup.linkedin : null;") === 2 && !pull.includes("const li = setup.linkedin;"));
check("Find people: the same, its first source AI Ark whatever the setup says",
  people.includes("{LINKEDIN_ON_SCREENS && (\n          <div className=\"flex flex-wrap items-center gap-3\">\n            <span className=\"w-20 text-[12.5px] text-muted-foreground\">Search</span>\n            <SourcePicker") &&
    people.includes("const li = LINKEDIN_ON_SCREENS ? (people?.linkedin ?? null) : null;") &&
    people.includes('LINKEDIN_ON_SCREENS && people && !linkedinWhyNot(people.linkedin ?? null, tag, worker) ? "linkedin" : "ai_ark"'));
check("the history badges stay: a pull or people run made with it still shows LINKEDIN_SHOWN",
  pull.includes('{run.source === "linkedin" && <span className="ml-1 rounded-full bg-primary/12 px-1.5 text-[12px] text-primary">{LINKEDIN_SHOWN}</span>}') &&
    countOf(people, '.source === "linkedin" && <span className="rounded-full bg-primary/12 px-2 py-0.5 text-[12px] font-medium text-primary">{LINKEDIN_SHOWN}</span>}') === 2);
check("the AI Ark tab: its card drawn only under the flag; its section hints and header name AI Ark only",
  aiark.includes("{LINKEDIN_ON_SCREENS && (\n                  <div id=\"linkedin-searches\" className=\"scroll-mt-4\">") &&
    aiark.includes('hint: "Companies for the client\'s Companies table on the Clay tab, from an AI Ark search.",') &&
    aiark.includes('hint: "People for the client\'s People table on the Clay tab, at the companies in its Companies table, from AI Ark.",') &&
    aiark.includes("Pull companies and people from AI Ark. They land in the client&apos;s tables on the Clay tab") && !aiark.includes("including {LINKEDIN_SHOWN}"));
check("... its People filters say a save replaces the Clay lists in the AI Ark searches only: Clay's own searches keep the Clay lists",
  aiark.includes("A save replaces the Clay lists in its AI Ark searches; its Clay searches on the Clay tab keep using its Clay lists.") &&
    aiark.includes("its Find People from LinkedIn (Clay) pulls on the Clay tab keep it.") && aiark.includes("if (!LINKEDIN_ON_SCREENS) return null;"));
check("the settings sheet: the LinkedIn (AI Ark data) block drawn only under the flag (its values go back unchanged with a save); the Clay lists hint names Clay's searches",
  sheet.includes("{LINKEDIN_ON_SCREENS && ls && (") && sheet.includes("linkedin_sources: { ...v.linkedin_sources, tags: [...v.linkedin_sources.tags] },") &&
    sheet.includes("The Clay searches on the Clay tab use each client's Clay lists either way."));
check("its places and keywords, which Clay's searches use, are edited on the Clay tab's search panel: the same card, as the Clay variant, read again after a save",
  claySheet.includes('import { LinkedinSettingsCard } from "@/components/aiark/linkedin-settings-card";') &&
    claySheet.includes('<LinkedinSettingsCard tag={tag} kind={kind} variant="clay" onSaved={() => load()} />'));
check("... the Clay variant leaves out what only an AI Ark request needs (the kind picker, the switch pill, the request's preview) and keeps the places not searched",
  card.includes('export function LinkedinSettingsCard({ tag, onSaved, kind: shownKind, onKindChange, reloadKey = 0, variant = "ai_ark" }: LinkedinSettingsCardProps) {') &&
    card.includes("{!clay && (") && card.includes('<h2 className="text-[15px] font-semibold tracking-tight">Places and keywords</h2>') &&
    card.includes('<p className="text-[13px] font-medium">Places Clay is asked about</p>') && card.includes("clay={clay}"));
const m159 = source("supabase/migrations/159_linkedin_sources_off.sql");
check("migration 159: data only, the switch off and nothing else (its clients kept), checked before it commits, safe to run twice",
  m159.includes("SET value = jsonb_set(value, '{enabled}', 'false'::jsonb, true), updated_by = NULL") && m159.includes("WHERE key = 'linkedin_sources';") &&
    m159.includes("IF before -> 'enabled' IS DISTINCT FROM 'false'::jsonb THEN") && m159.includes("(after - 'enabled') IS DISTINCT FROM (before - 'enabled')") &&
    !/\b(DELETE|DROP|TRUNCATE|ALTER|CREATE)\b/.test(m159.replace(/--[^\n]*/g, "")) && /^BEGIN;$/m.test(m159) && /^COMMIT;$/m.test(m159));

// ── I. The Find People sheet's choice: run 2 ────────────────────────────────

section("I. The Find People sheet's choice: People in the client's places (run 1, as before) or People at its companies with no good lead yet (run 2)");
const S = await loadTsWithMjs("src/lib/clay/sheet.ts");
const SHEET_WORDS = "src/lib/clay/sheet.ts";
const sheetWords = source(SHEET_WORDS);
const TG = "TESTA";
const quotaOk = {
  workspace: "ws-test", name: null, known: true, limit: 1000, used: 0, remaining: 1000, resetsAt: null, readAt: null, message: null, reservePct: 15, largest: 850,
  requestMax: null, pause: null,
};
const atView = {
  label: CLAY_LABELS.peopleAtCompanies, version: "v1|at:abc",
  counts: { passing: 10, firstPass: 1, noDomain: 2, goodLead: 3, inWork: 0, overlap: 0, recent: 0, blocked: 1, shared: 1, ready: 2, resuming: 1 },
  leftOut: [
    { reason: "firstPass", count: 1, words: "1 is still in its first pass" },
    { reason: "noDomain", count: 2, words: "2 have no website domain" },
    { reason: "goodLead", count: 3, words: "3 already have a good person lead" },
    { reason: "blocked", count: 1, words: "1 has a web address Clay can't be asked about, or one of the client's excluded keywords" },
    { reason: "shared", count: 1, words: "1 shares its domain with another of the client's companies" },
  ],
  sizes: { default: 200, max: 50000 }, asked: 2, waiting: 0, firstQueries: 1, queriesNeeded: 2, askedMost: 2,
  roles: [{ role: "facility_office", label: "Facilities and office", titles: ["Facilities Manager", "Office Manager"] }, { role: "ceo", label: "Owner or CEO", titles: ["Owner"] }],
  titleMode: "SMART", excludeTitles: ["Intern"], seniority: [], typesOut: ["Government Agency"], sizeTop: 500, places: ["Illinois (United States)"], stateGuard: true,
  countriesFrom: "targeting", recheckDays: 90, batchIds: 100, queryChars: 12000, sample: null, notSent: [], blockers: [], notes: [], worker: { ready: true, why: null },
};
/** A Find People sheet's setup as the route answers it (the parts the sheet's words read), all clear unless told. */
const setupOf = (over = {}) => ({
  tag: TG, kind: "people", built: true, label: CLAY_LABELS.people, blocked: null,
  worker: { online: true, pipeline: true, capable: true, atCompanies: true, key: true, demo: false, workspace: null },
  modes: { live: { ready: true, why: null }, demo: { ready: false, why: "Demo Clay pulls are off on the worker (CLAY_DEMO=1 turns them on)." } },
  quota: { live: quotaOk, demo: null }, sizes: { default: 500, presets: [25, 100, 500, 1000], max: 50000 },
  plan: { version: "v1", blockers: [] }, planError: null, atCompanies: atView, atCompaniesError: null, runs: [], table: null, canClearPause: false, ...over,
});
/** A pull as the poll lists it. */
const runOf = (over = {}) => ({
  id: "run-1", client_tag: TG, kind: "people", mode: "live", status: "done", size_requested: 40, table_id: null, workspace_id: null, fetched: 0, written: 0,
  already_held: 0, seen_before: 0, over_room: 0, skipped: 0, lost_results: 0, attempts: 0, next_try_at: "2026-12-16T10:00:00.000Z", stop_reason: null,
  last_error: null, created_at: "2026-12-16T10:00:00.000Z", started_at: null, finished_at: "2026-12-16T11:00:00.000Z", queries: 1, query_at: 0, waiting: null,
  phase: null, at: null, created_by_name: null, ...over,
});
const refuse = (who, over = {}, { quota = quotaOk, runs = [], size = 25, mode = "live" } = {}) =>
  S.startRefusal({ setup: setupOf(over), who, mode, size, quota, runs });
const OLD_GOING = "A pull for this client is going. Cancel it or let it finish first.";

check("the choice: People in the client's places first (the default: today's pull), then People at its companies with no good lead yet; only Find People has it",
  same(S.WHO_CHOICES, [{ who: "places", label: "People in the client's places" }, { who: "companies", label: "People at its companies with no good lead yet" }]) &&
    S.WHO_DEFAULT === "places" && S.isRun2({ kind: "people" }, "companies") && !S.isRun2({ kind: "people" }, "places") && !S.isRun2({ kind: "companies" }, "companies") &&
    S.whoHint("companies", TG).includes(`${TG}'s own companies`) && S.whoHint("places", TG).startsWith(`Today's pull: people who live in ${TG}'s places`));
check("the body a Start sends: run 2 who companies with run 2's own version; run 1 who places with the plan's; Find Companies as before (no who, even if asked)",
  same(S.startBody({ setup: setupOf(), who: "companies", mode: "live", size: 25 }), { tag: TG, kind: "people", mode: "live", size: 25, version: "v1|at:abc", who: "companies" }) &&
    same(S.startBody({ setup: setupOf(), who: "places", mode: "demo", size: 30 }), { tag: TG, kind: "people", mode: "demo", size: 30, version: "v1", who: "places" }) &&
    same(S.startBody({ setup: setupOf({ kind: "companies", atCompanies: null }), who: "companies", mode: "live", size: 25 }), { tag: TG, kind: "companies", mode: "live", size: 25, version: "v1" }) &&
    S.startBody({ setup: setupOf({ atCompanies: null }), who: "companies", mode: "live", size: 25 }).version === undefined);
check("the question before a Start: run 1's and Find Companies' word for word as before; run 2's names the companies, the size as results at most and the pilot's rate",
  S.startConfirm({ setup: setupOf(), who: "places", mode: "live", size: 25 }) ===
    `Pull up to 25 people for ${TG} from Clay? It uses up to 25 of Clay's search results, counted whether or not the client already has them.` &&
    S.startConfirm({ setup: setupOf({ kind: "companies" }), who: "places", mode: "demo", size: 1000 }) ===
      `Pull up to 1,000 companies for ${TG} from Clay (made up)? It uses up to 1,000 of Clay's search results, counted whether or not the client already has them.` &&
    S.startConfirm({ setup: setupOf(), who: "companies", mode: "live", size: 200 }) ===
      `Ask Clay for people at ${TG}'s companies with no good lead yet: up to 2 companies, one person a company? It may use up to 200 of Clay's search results, one for each person Clay returns, counted whether or not the client already has them (about 1 at the pilot client's one for every four companies asked).`);

// Every refusal, first reason first: the shared ones, then each choice's own, then a pull going, the size, the reserve.
const pause = { until: "2027-01-01T00:00:00.000Z", needsPerson: false, kind: "period", message: "Out of results.", since: null };
const PAUSED = `Clay pulls are paused until it resets on 1 January 2027: Clay said a limit was reached (402). Clay's words: "Out of results."`;
check("nothing in the way: neither choice is refused", refuse("places") === null && refuse("companies") === null);
check("the switches, the mode, Clay's pause and the plan not read refuse both choices, in that order and in run 1's words",
  ["places", "companies"].every((w) =>
    refuse(w, { blocked: { code: "clay_off", error: "Clay searches are off, so nothing was started. An admin can switch them on in the settings." } }, { quota: { ...quotaOk, pause } }) ===
      "Clay searches are off, so nothing was started. An admin can switch them on in the settings." &&
      refuse(w, {}, { mode: "demo" }) === "Demo Clay pulls are off on the worker (CLAY_DEMO=1 turns them on)." &&
      refuse(w, { planError: "boom" }, { quota: { ...quotaOk, pause } }) === PAUSED && refuse(w, { planError: "boom" }) === "The plan could not be read: boom"));
check("run 1's plan blockers refuse run 1 only; run 2's own (its plan not read, the worker, its blockers) refuse run 2 only",
  refuse("places", { plan: { version: "v1", blockers: ["No places.", "Add some."] } }) === "No places. Add some." && refuse("companies", { plan: { version: "v1", blockers: ["No places."] } }) === null &&
    refuse("companies", { atCompanies: null, atCompaniesError: "timeout" }) === "People at its companies could not be read: timeout" &&
    refuse("companies", { atCompanies: null }) === "People at its companies could not be read." &&
    refuse("companies", { atCompanies: { ...atView, worker: { ready: false, why: "The worker that is running can't look for people at a client's own companies yet (Find People from LinkedIn (Clay): at its companies). Deploy the latest worker first." } } }) ===
      "The worker that is running can't look for people at a client's own companies yet (Find People from LinkedIn (Clay): at its companies). Deploy the latest worker first." &&
    refuse("companies", { atCompanies: { ...atView, blockers: ["There is no company to ask Clay about: of TESTA's 3 companies that pass its rules, 3 have no website domain."] } }) ===
      "There is no company to ask Clay about: of TESTA's 3 companies that pass its rules, 3 have no website domain." &&
    ["places"].every((w) => refuse(w, { atCompanies: null, atCompaniesError: "timeout" }) === null && refuse(w, { atCompanies: { ...atView, worker: { ready: false, why: "x" }, blockers: ["y"] } }) === null));
const going1 = [runOf({ status: "running" })];
const going2 = [runOf({ status: "queued", phase: "at_companies" })];
check("a Find People pull going: the chosen kind's in run 1's words, the other kind named (one runs at a time); a choice's own reason comes first",
  refuse("places", {}, { runs: going1 }) === OLD_GOING && refuse("companies", {}, { runs: going2 }) === OLD_GOING &&
    refuse("companies", {}, { runs: going1 }) === "A Find People pull in its places is going for this client, and only one runs at a time. Cancel it or let it finish first." &&
    refuse("places", {}, { runs: going2 }) === "A Find People pull at its companies is going for this client, and only one runs at a time. Cancel it or let it finish first." &&
    refuse("places", { plan: { version: "v1", blockers: ["No places."] } }, { runs: going1 }) === "No places." &&
    refuse("companies", { atCompanies: { ...atView, blockers: ["None."] } }, { runs: going1 }) === "None." &&
    refuse("places", { kind: "companies" }, { runs: [runOf({ kind: "companies", status: "running" })] }) === OLD_GOING);
check("the size (1 to 50,000) and the reserve, for both, as run 1's",
  ["places", "companies"].every((w) =>
    refuse(w, {}, { size: 0 }) === "The size is a whole number from 1 to 50,000." && refuse(w, {}, { size: 50001 }) === "The size is a whole number from 1 to 50,000." &&
      refuse(w, {}, { size: 2.5 }) === "The size is a whole number from 1 to 50,000." &&
      refuse(w, {}, { quota: { ...quotaOk, largest: 10 } }) === "A pull of 25 would leave under 15% of Clay's search results for this period. The largest pull now is 10." &&
      refuse(w, {}, { quota: { ...quotaOk, known: false, largest: 10 } }) === null));

check("run 2's size: at most its size in companies and as many as one pull holds, the rest later, about one result for every four companies asked, never over the size",
  same(S.atCompaniesAt({ counts: { ready: 1105 }, askedMost: 1105 }, 200), { companies: 200, later: 905, likely: 50 }) &&
    same(S.atCompaniesAt({ counts: { ready: 1105 }, askedMost: 1105 }, 5000), { companies: 1105, later: 0, likely: 277 }) &&
    same(S.atCompaniesAt({ counts: { ready: 1105 }, askedMost: 100 }, 5000), { companies: 100, later: 1005, likely: 25 }) &&
    same(S.atCompaniesAt({ counts: { ready: 3 }, askedMost: 3 }, 1), { companies: 1, later: 2, likely: 1 }) && S.COMPANIES_PER_RESULT === 4 &&
    S.atSizeWords({ counts: { ready: 1105 }, askedMost: 1105 }, 200) ===
      "A pull of 200 asks Clay about up to 200 companies of the 1,105 that qualify now (the other 905 wait for a later pull). At the pilot client's one result for every four companies asked, it would use about 50 results, never more than 200." &&
    S.atSizeWords({ counts: { ready: 3 }, askedMost: 3 }, 25) ===
      "A pull of 25 asks Clay about up to 3 companies of the 3 that qualify now. At the pilot client's one result for every four companies asked, it would use about 1 result, never more than 25." &&
    S.atSizeWords({ counts: null, askedMost: 0 }, 200) === null && S.atSizeWords({ counts: { ready: 0 }, askedMost: 0 }, 200) === null &&
    S.atSizeWords({ counts: { ready: 3 }, askedMost: 3 }, 0) === null);
const qw = S.qualifyWords(atView, TG);
check("the companies that qualify now, and the main reasons the others are left out: the largest first, four at most, the rest summed",
  qw?.head === `2 of ${TG}'s 10 companies that pass its rules qualify now, 1 of them carrying on a round at their next role.` &&
    same(qw.leftOut, ["3 already have a good person lead", "2 have no website domain", "1 is still in its first pass",
      "1 has a web address Clay can't be asked about, or one of the client's excluded keywords", "1 for one other reason"]) &&
    S.qualifyWords({ ...atView, counts: null }, TG) === null &&
    S.qualifyWords({ counts: { ...atView.counts, passing: 0, ready: 0 }, leftOut: [] }, TG)?.head === `None of ${TG}'s companies passes its rules with its office inside its area yet.` &&
    S.qualifyWords({ counts: { ...atView.counts, passing: 1, ready: 1, resuming: 0 }, leftOut: [] }, TG)?.head === `1 of ${TG}'s 1 company that passes its rules qualifies now.`,
  JSON.stringify(qw));
const ask = S.atAskLines(atView);
const askOf = (label, lines = ask) => lines.find((l) => l.label === label)?.text;
check("what Clay will be asked: the roles in order with their titles, 100 companies a query inside the job's block, where the people live with the state guard, the rest of the block",
  same(ask.map((l) => l.label), ["Roles, in order", "Titles: Facilities and office", "Titles: Owner or CEO", "Each query", "Living in", "Titles left out", "Company types left out", "Employer's size", "Asked again"]) &&
    askOf("Roles, in order") === "1. Facilities and office; 2. Owner or CEO" &&
    askOf("Titles: Facilities and office") === "Facilities Manager, Office Manager (matched by meaning (Clay's smart match))" &&
    askOf("Each query").startsWith("At most 100 companies, by their web address, inside the job Clay looks for, beside the role's titles; one person a company.") &&
    askOf("Living in") === "Illinois (United States). The state guard is on: each country is kept to the client's own states, unless its places hold the whole country." &&
    askOf("Living in", S.atAskLines({ ...atView, stateGuard: false })).endsWith("The state guard is off (the Clay searches settings): every state of these countries counts.") &&
    askOf("Company types left out") === "Government Agency" && askOf("Employer's size") === "At most 500 employees, or size not known" &&
    askOf("Employer's size", S.atAskLines({ ...atView, sizeTop: null })) === "any" && askOf("Asked again") === "90 days after a company's round ends" &&
    askOf("Titles: Anyone senior", S.atAskLines({ ...atView, roles: [{ role: "all", label: "Anyone senior", titles: [] }] })) === "any title, by seniority",
  JSON.stringify(ask));

// The pulls: each with its own label and counts.
const r1 = runOf({ fetched: 30, written: 10, already_held: 5, seen_before: 4, over_room: 3, skipped: 2, lost_results: 1, queries: 3, query_at: 1, status: "running" });
const r2done = runOf({
  phase: "at_companies", fetched: 11, written: 6, over_room: 1, skipped: 6, stop_reason: "Every role asked.",
  at: { companies: 8, found: 5, settled: 2, refused: 2, other_company: 4, roles: 2, role: { key: "ceo", label: "Owner or CEO", at: 2 } },
});
const r2going = runOf({
  phase: "at_companies", status: "running", fetched: 1, queries: 4, query_at: 1,
  at: { companies: 1, found: 0, settled: 0, refused: 0, other_company: 0, roles: 2, role: { key: "ceo", label: "Owner or CEO", at: 2 } },
});
check("each pull's label: run 2 its own (at its companies), run 1 in its places, Find Companies none beside its kind's",
  S.runChip(r2done) === "At its companies" && S.runLabel(r2done) === CLAY_LABELS.peopleAtCompanies && S.runChip(r1) === "In its places" && S.runLabel(r1) === CLAY_LABELS.people &&
    S.runChip(runOf({ kind: "companies" })) === null && S.runLabel(runOf({ kind: "companies" })) === CLAY_LABELS.companies);
check("run 1's counts (Find Companies' too): while it runs, read so far and Clay has more (part J); finished short of its size with no progress.ended, word for word as before",
  same(S.runParts(r1), ["30 read so far", "10 new", "5 already in the table", "4 from an earlier Clay pull", "3 past the people a company", "2 skipped",
    "1 possibly used by answers that were lost", "query 2 of 3", "Clay has more"]) && same(S.runParts(runOf()), ["0 of 40 read", "0 new"]) &&
    same(S.runParts(runOf({ kind: "companies", fetched: 3, written: 2, skipped: 1 })), ["3 of 40 read", "2 new", "1 skipped"]),
  JSON.stringify(S.runParts(r1)));
check("run 2's own counts: the companies asked, the people found, those written, those at another company (not written), then the rest (its skipped less those), the web addresses Clay refused",
  same(S.runParts(r2done), ["Asked about 8 companies", "11 people found", "6 written", "4 at another company (not written)", "1 past the people a company", "2 skipped",
    "2 web addresses Clay refused"]) &&
    same(S.runParts(r2going), ["Asking about 1 company", "role 2 of 2 (Owner or CEO)", "1 person found", "0 written", "query 2 of 4"]) &&
    same(S.runParts(runOf({ phase: "at_companies" })), ["0 people found", "0 written"]),
  JSON.stringify([S.runParts(r2done), S.runParts(r2going)]));
check("the bar: run 1 by the results used of its size; run 2 by its queries read, full once done",
  S.runPct(r1) === 78 && S.runPct(r2going) === 25 && S.runPct(r2done) === 100 && S.runPct(runOf({ phase: "at_companies", status: "error", queries: 0 })) === 0 &&
    S.runPct(runOf({ phase: "at_companies", status: "cancelled", queries: 2, query_at: 1 })) === 50);
check("the last pull at its companies in a line beside the Start, with its finish words",
  S.lastAtWords(r2done) ===
    "Last pull at its companies (16 December 2026): asked about 8 companies, 11 people found, 6 written, 4 at another company (not written), 1 past the people a company, 2 skipped, 2 web addresses Clay refused. Every role asked.");
check("src/lib/clay/sheet.ts imports nothing but types and the Clay labels (constants), so the sheet and the tests read it",
  same(sheetWords.match(/^import .*$/gm), ['import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";',
    'import type { ClayAddView, ClayAtCompaniesView, ClayCountView, ClayMode, ClayQuotaView, ClayRunView, ClaySearchSetup, ClayWho } from "./types";']));

// The sheet itself draws the choice and uses these words.
check("the sheet: the choice only for Find People (radios, today's pull the default each time it opens), the Pull card keyed by it",
  claySheet.includes("{setup.kind === \"people\" && <WhoPicker tag={tag} who={who} onPick={setWho} />}") &&
    claySheet.includes("const [who, setWho] = useState<ClayWho>(initialWho ?? WHO_DEFAULT);") && claySheet.includes('role="radiogroup" aria-label="Who to look for"') &&
    claySheet.includes('role="radio"') && claySheet.includes("aria-checked={who === c.who}") && claySheet.includes("{WHO_CHOICES.map((c) => (") &&
    /<PullCard\s+key=\{who\}\s+setup=\{setup\}\s+who=\{who\}/.test(claySheet));
check("... a Start sends startBody's body to its route, asks startConfirm's question, and is held by startRefusal's first reason",
  claySheet.includes("body: JSON.stringify(startBody({ setup, who, mode, size })),") && claySheet.includes("if (!window.confirm(startConfirm({ setup, who, mode, size }))) return;") &&
    claySheet.includes("const why = startRefusal({ setup, who, mode, size, quota: q, runs, count });") &&
    claySheet.includes('<Button size="sm" disabled={Boolean(why) || starting} onClick={start} title={why ?? undefined}>') &&
    claySheet.includes('if (j.changed || j.code === "companies_changed" || j.code === "no_companies") onReload();') &&
    !/body: JSON\.stringify\(\{ tag: setup\.tag/.test(claySheet));
check("... run 2: its size as Clay results at most, the size's words, its companies and what Clay will be asked; run 1's cards and words as before",
  claySheet.includes("const sizes = at ? at.sizes : setup.sizes;") && claySheet.includes("const sizeWords = at ? atSizeWords(at, size) : null;") &&
    claySheet.includes("Clay results at most (the settings&apos; size for run 2 is {fmt(at.sizes.default)})") &&
    /\{run2 \? \(?\s*<AtCompaniesCards setup=\{setup\} \/>\s*\)? : \(?\s*<PlanCard setup=\{setup\} \/>\s*\)?\}/.test(claySheet) &&
    claySheet.includes("const q = qualifyWords(at, tag);") && claySheet.includes("{atAskLines(at).map((l, i) => (") &&
    claySheet.includes("Clay can&apos;t count before reading. A pull reads every match until Clay has no more, at most {fmt(setup.sizes.max)}") &&
    claySheet.includes("results (the settings&apos; size for lead runs is {fmt(setup.sizes.default)})") &&
    claySheet.includes("Measured on a pilot client, that came to about one result for every four companies asked."));
check("... each pull listed with its own label (a chip, its full label on hover) and its counts, the bar and the last pull of the choice shown",
  claySheet.includes("const parts = runParts(run, most);") && claySheet.includes("const pct = runPct(run);") && claySheet.includes("const chip = runChip(run);") &&
    claySheet.includes("title={runLabel(run)}") && claySheet.includes("const last = runs.find((r) => !isOpen(r) && isAtCompanies(r) === run2) ?? null;") &&
    claySheet.includes("{last && isAtCompanies(last) && <p className=\"text-[12.5px] text-muted-foreground\">{lastAtWords(last)}</p>}") &&
    !claySheet.includes("const isOpen =") && !claySheet.includes("function pauseWords("));

// ── J. How far a pull read ──────────────────────────────────────────────────

section("J. How far a run-1 or Find Companies pull read: Reads every match, at most its size; so far and Clay has more; every match read; at its size; job types; the largest pull now");
const MOST = 50000;
const NO_MORE = "no_more_results";
/** A Find Companies pull as the poll lists it now (read, ended and query_roles from CLAY_RUN_FIELDS). */
const coOf = (over = {}) => runOf({ kind: "companies", size_requested: MOST, queries: 1, query_at: 0, read: null, ended: null, query_roles: null, ...over });
const parts = (r) => S.runParts(r, MOST);
const runningCo = coOf({ status: "running", finished_at: null, fetched: 375, written: 352, already_held: 23, read: { 0: 375 } });
check("a row's size: Reads every match, at most its size (run 1 and Find Companies, any size); run 2's as before (Up to N)",
  S.runSizeWords(runningCo) === "Reads every match, at most 50,000" && S.runSizeWords(runOf({ size_requested: 500 })) === "Reads every match, at most 500" &&
    S.runSizeWords(runOf({ phase: "at_companies", size_requested: 200 })) === "Up to 200");
check("running, with Clay having more: N read so far, new, already in the table, Clay has more; the bar by its size",
  same(parts(runningCo), ["375 read so far", "352 new", "23 already in the table", "Clay has more"]) && S.runPct(runningCo) === 1, JSON.stringify(parts(runningCo)));
check("... several searches: Clay has more while one is still to end, the tail as before",
  same(parts(coOf({ status: "running", queries: 3, query_at: 1, fetched: 610, written: 600, skipped: 10, read: { 0: 500, 1: 110 }, ended: { 0: NO_MORE } })),
    ["610 read so far", "600 new", "10 skipped", "query 2 of 3", "Clay has more"]));
check("... no Clay has more before a result is read, once every search ended, or while only queued",
  same(parts(coOf({ status: "running" })), ["0 read so far", "0 new"]) &&
    same(parts(coOf({ status: "running", fetched: 30, written: 30, read: { 0: 30 }, ended: { 0: NO_MORE } })), ["30 read so far", "30 new"]) &&
    same(parts(coOf({ status: "queued", started_at: null, finished_at: null })), ["0 read so far", "0 new"]));

const doneAll = coOf({ status: "done", fetched: 4180, written: 3960, already_held: 220, read: { 0: 4180 }, ended: { 0: NO_MORE },
  stop_reason: "All matches pulled: Clay had no more companies for this search." });
check("finished with every search ended (Clay had no more): All N matches read, and a full bar",
  same(parts(doneAll), ["All 4,180 matches read", "3,960 new", "220 already in the table"]) && S.allRead(doneAll) && S.runPct(doneAll) === 100, JSON.stringify(parts(doneAll)));
const doneAllAtSize = coOf({ status: "done", size_requested: 500, fetched: 500, written: 480, already_held: 20, read: { 0: 500 }, ended: { 0: NO_MORE } });
check("... even when the last page also reached the size (no stop reason then): every match read, the bar full, no Clay has more",
  same(parts(doneAllAtSize), ["All 500 matches read", "480 new", "20 already in the table"]) && S.runPct(doneAllAtSize) === 100, JSON.stringify(parts(doneAllAtSize)));
check("... one match, none, and a cancelled pull whose every search had ended say so too",
  parts(coOf({ status: "done", fetched: 1, written: 1, read: { 0: 1 }, ended: { 0: NO_MORE } }))[0] === "The one match read" &&
    parts(coOf({ status: "done", ended: { 0: NO_MORE } }))[0] === "No matches" &&
    same(parts(coOf({ status: "cancelled", fetched: 70, written: 70, read: { 0: 70 }, ended: { 0: NO_MORE } })), ["All 70 matches read", "70 new"]));
check("... a search cut short is not every match: its own allowance used up, or a limit Clay stopped at",
  !S.allRead(coOf({ queries: 2, ended: { 0: NO_MORE, 1: "search_spent" } })) && !S.allRead(coOf({ ended: { 0: "query_limit" } })) &&
    !S.allRead(coOf({ queries: 2, ended: { 0: NO_MORE } })) && !S.allRead(coOf({ queries: 0, ended: {} })) && !S.allRead(coOf()) &&
    same(parts(coOf({ status: "done", queries: 2, query_at: 2, fetched: 900, written: 900, read: { 0: 400, 1: 500 }, ended: { 0: NO_MORE, 1: "search_spent" },
      stop_reason: "Clay's allowance for one search was used up, so the pull ended there. A new pull makes a new search." })),
      ["900 of 50,000 read", "900 new", "query 2 of 2"]));

// Every search read to its end, but answers lost on the way (lost_results): a lost page can't be asked for again, so
// up to that many matches may be missing. Never "All N matches read", never a full bar, never Clay has more.
const doneLost = coOf({ status: "done", fetched: 6142, written: 5982, already_held: 160, lost_results: 100, read: { 0: 6142 }, ended: { 0: NO_MORE },
  stop_reason: "All matches pulled: Clay had no more companies for this search." });
check("every search read to its end but answers lost on the way: At least N match, up to the lost may be missing; the bar the share read of at most read and lost, never full; no Clay has more",
  same(parts(doneLost), ["At least 6,142 match, up to 100 may be missing", "5,982 new", "160 already in the table", "100 possibly used by answers that were lost"]) &&
    S.runPct(doneLost) === 98 && !S.allRead(doneLost) && S.readToEnd(doneLost) && S.allRead({ ...doneLost, lost_results: 0 }) && S.runPct({ ...doneLost, lost_results: 0 }) === 100,
  JSON.stringify([parts(doneLost), S.runPct(doneLost)]));
const lostStreak = coOf({ status: "stopped", fetched: 50, written: 50, lost_results: 175, read: { 0: 50 }, ended: { 0: NO_MORE },
  stop_reason: "Stopped: Clay's answer was lost 3 times in a row. Each of those pages may have counted against the allowance, so nothing more was asked." });
const lostAtSize = coOf({ status: "done", size_requested: 500, fetched: 450, written: 450, lost_results: 50, read: { 0: 450 }, ended: { 0: NO_MORE } });
check("... the lost-answers stop on the last page, the size reached with answers lost, and nothing read but answers lost: the same, never all",
  same(parts(lostStreak), ["At least 50 match, up to 175 may be missing", "50 new", "175 possibly used by answers that were lost"]) && S.runPct(lostStreak) === 22 &&
    same(parts(lostAtSize), ["At least 450 match, up to 50 may be missing", "450 new", "50 possibly used by answers that were lost"]) && S.runPct(lostAtSize) === 90 &&
    same(parts(coOf({ status: "done", lost_results: 25, ended: { 0: NO_MORE } })), ["No matches read, up to 25 may be missing", "0 new", "25 possibly used by answers that were lost"]) &&
    S.runPct(coOf({ status: "done", lost_results: 25, ended: { 0: NO_MORE } })) === 0 &&
    parts(coOf({ status: "done", fetched: 1, written: 1, lost_results: 25, read: { 0: 1 }, ended: { 0: NO_MORE } }))[0] === "At least 1 match, up to 25 may be missing",
  JSON.stringify([parts(lostStreak), parts(lostAtSize)]));

const atMost = coOf({ status: "done", fetched: 50000, written: 47200, already_held: 2800, read: { 0: 50000 } });
check("finished at its size with Clay still having more: N read, the most one pull reads, and Clay has more",
  same(parts(atMost), ["50,000 read, the most one pull reads", "47,200 new", "2,800 already in the table", "Clay has more"]) && S.runPct(atMost) === 100, JSON.stringify(parts(atMost)));
const at500 = coOf({ status: "done", size_requested: 500, queries: 2, query_at: 1, fetched: 500, written: 490, already_held: 10, read: { 0: 320, 1: 180 }, ended: { 0: NO_MORE } });
check("... under the size limit, the size in general: N read, the most this pull reads (a search not read to its end)",
  same(parts(at500), ["500 read, the most this pull reads", "490 new", "10 already in the table", "query 2 of 2", "Clay has more"]) &&
    same(S.runParts(atMost), ["50,000 read, the most this pull reads", "47,200 new", "2,800 already in the table", "Clay has more"]), JSON.stringify(parts(at500)));
check("stopped, cancelled or failed short of the size: as before (N of its size read), no Clay has more",
  same(parts(coOf({ status: "cancelled", fetched: 900, written: 880, already_held: 20, read: { 0: 900 } })), ["900 of 50,000 read", "880 new", "20 already in the table"]) &&
    same(parts(coOf({ status: "stopped", fetched: 1200, written: 1200, lost_results: 75, read: { 0: 1200 },
      stop_reason: "Stopped: pulling more would leave under 15% of Clay's search results for this period." })),
      ["1,200 of 50,000 read", "1,200 new", "75 possibly used by answers that were lost"]) &&
    same(parts(coOf({ status: "error", fetched: 25, written: 25, read: { 0: 25 } })), ["25 of 50,000 read", "25 new"]));
check("the Start's Last pull line: its stored stop reason, else Clay may have more at its size only with a search not read to its end (not when the last page reached the size as Clay ran out, lost answers or not)",
  claySheet.includes('last.status === "done" && last.fetched + last.lost_results >= last.size_requested && !readToEnd(last)') &&
    claySheet.includes('? " Clay may have more."') && claySheet.includes("? ` ${last.stop_reason}`") &&
    S.readToEnd(doneAllAtSize) && S.readToEnd(lostAtSize) && !S.readToEnd(atMost) && !S.readToEnd(at500) &&
    !S.readToEnd(runOf({ kind: "companies", fetched: 40, size_requested: 40 }))); // a row stored before progress.ended was listed: as before

// A row listed before this change: no read, ended or query_roles at all; and one whose progress has no ended.
const oldRow = runOf({ kind: "companies", size_requested: MOST, fetched: 4180, written: 3960, already_held: 220, stop_reason: "All matches pulled: Clay had no more companies for this search." });
check("an old row without progress.ended: today's words (N of its size read, the bar by its size), its stored stop reason for the line below, no job types",
  same(parts(oldRow), ["4,180 of 50,000 read", "3,960 new", "220 already in the table"]) && S.runPct(oldRow) === 8 && !S.allRead(oldRow) &&
    same(parts({ ...oldRow, read: null, ended: null, query_roles: null }), ["4,180 of 50,000 read", "3,960 new", "220 already in the table"]) &&
    S.jobTypeWords(runOf({ fetched: 40, size_requested: 40, queries: 4 })) === null &&
    claySheet.includes('{[run.stop_reason, run.last_error].filter(Boolean).join(" · ")}'), JSON.stringify(parts(oldRow)));

const ROLES = [
  { role: "facility_office", label: "facility and office" }, { role: "operations", label: "operations" }, { role: "ceo", label: "owner or CEO" }, { role: "other", label: "other titles" },
];
/** A Find People pull in its places, its four job types one query each. */
const peopleOf = (over = {}) => runOf({ kind: "people", size_requested: MOST, queries: 4, query_roles: ROLES, ...over });
const pRunning = peopleOf({ status: "running", finished_at: null, query_at: 2, fetched: 4332, written: 4100, already_held: 132, over_room: 100,
  read: { 0: 1840, 1: 377, 2: 2115 }, ended: { 0: NO_MORE, 1: NO_MORE } });
check("people per job type, running: each one's results read; (all) once its search ended with Clay having no more, so far while read, not read yet",
  S.jobTypeWords(pRunning) === "By job type: Facility and office 1,840 (all) · Operations 377 (all) · Owner or CEO 2,115 so far · Other titles: not read yet" &&
    same(parts(pRunning), ["4,332 read so far", "4,100 new", "132 already in the table", "100 past the people a company", "query 3 of 4", "Clay has more"]),
  S.jobTypeWords(pRunning));
const pDone = peopleOf({ status: "done", query_at: 4, fetched: 13633, written: 12900, already_held: 733, read: { 0: 1840, 1: 377, 2: 2115, 3: 9301 },
  ended: { 0: NO_MORE, 1: NO_MORE, 2: NO_MORE, 3: NO_MORE }, stop_reason: "All matches pulled: Clay had no more people for these searches." });
check("... finished with every search ended: every job type (all), All N matches read, the bar full",
  S.jobTypeWords(pDone) === "By job type: Facility and office 1,840 (all) · Operations 377 (all) · Owner or CEO 2,115 (all) · Other titles 9,301 (all)" &&
    parts(pDone)[0] === "All 13,633 matches read" && S.runPct(pDone) === 100, S.jobTypeWords(pDone));
const pLost = { ...pDone, lost_results: 100 };
const pRunningLost = { ...pRunning, lost_results: 25 };
check("... answers lost on the way (not kept by query, so any job type may miss some): Clay had no more instead of (all), At least N match, the bar short of full",
  S.jobTypeWords(pLost) ===
    "By job type: Facility and office 1,840, Clay had no more · Operations 377, Clay had no more · Owner or CEO 2,115, Clay had no more · Other titles 9,301, Clay had no more" &&
    parts(pLost)[0] === "At least 13,633 match, up to 100 may be missing" && S.runPct(pLost) === 99 &&
    S.jobTypeWords(pRunningLost) === "By job type: Facility and office 1,840, Clay had no more · Operations 377, Clay had no more · Owner or CEO 2,115 so far · Other titles: not read yet",
  JSON.stringify([S.jobTypeWords(pLost), S.jobTypeWords(pRunningLost)]));
const pAtSize = peopleOf({ status: "done", size_requested: 5000, query_at: 2, fetched: 5000, written: 4800, read: { 0: 1840, 1: 377, 2: 2783 }, ended: { 0: NO_MORE, 1: NO_MORE } });
check("... finished at its size inside a job type: that one Clay has more, the ones after not read",
  S.jobTypeWords(pAtSize) === "By job type: Facility and office 1,840 (all) · Operations 377 (all) · Owner or CEO 2,783, Clay has more · Other titles: not read" &&
    parts(pAtSize)[0] === "5,000 read, the most this pull reads" && parts(pAtSize).at(-1) === "Clay has more", S.jobTypeWords(pAtSize));
check("... a job type of several queries counted together; its key when it has no words",
  S.jobTypeWords(peopleOf({ status: "running", queries: 3, query_at: 2, read: { 0: 40, 1: 25, 2: 7 }, ended: { 0: NO_MORE, 1: NO_MORE },
    query_roles: [{ role: "ceo", label: "owner or CEO" }, { role: "ceo", label: "owner or CEO" }, { role: "facility_office", label: null }] })) ===
    "By job type: Owner or CEO 65 (all) · Facility office 7 so far");
check("... no job types for a single one, Find Companies, run 2, a row without them (or a query without one), or before the first page",
  S.jobTypeWords(peopleOf({ queries: 2, read: { 0: 5, 1: 3 }, ended: { 0: NO_MORE, 1: NO_MORE }, query_roles: [{ role: "all", label: "every title" }, { role: "all", label: "every title" }] })) === null &&
    S.jobTypeWords(runningCo) === null && S.jobTypeWords({ ...r2done, query_roles: ROLES, read: { 0: 3 }, ended: null }) === null &&
    S.jobTypeWords(peopleOf({ query_roles: null, read: { 0: 3 } })) === null &&
    S.jobTypeWords(peopleOf({ query_roles: [...ROLES.slice(0, 3), { role: null, label: null }], read: { 0: 3 } })) === null &&
    S.jobTypeWords(peopleOf({ status: "running", read: null, ended: null })) === null);

check("the largest pull now: the smaller of the size limit and the room above the reserve; none while the allowance is not read",
  S.largestPull({ largest: 712400 }, MOST) === 50000 && S.largestPull({ largest: 31250 }, MOST) === 31250 && S.largestPull({ largest: 0 }, MOST) === 0 &&
    S.largestPull({ largest: null }, MOST) === null && S.largestPull(null, MOST) === null);
check("... the allowance line says it so, with the Pull card's size limit",
  claySheet.includes("const largest = largestPull(quota, max);") && claySheet.includes("{largest != null && ` The largest pull now is ${fmt(largest)}.`}") &&
    claySheet.includes("<QuotaLine quota={q} size={size} max={sizes.max} />") && !claySheet.includes("quota.largest != null"));
check("the sheet: each row's size from runSizeWords, its counts with the size limit, its job types under them",
  claySheet.includes("{runSizeWords(run)}") && !claySheet.includes("Up to {fmt(run.size_requested)}") && claySheet.includes("const byJob = jobTypeWords(run);") &&
    claySheet.includes("{byJob && <p") && claySheet.includes("<RunsCard tag={tag} runs={runs} most={setup.sizes.max} onCancel={cancel} />") &&
    claySheet.includes("<RunRow key={r.id} run={r} most={most} onCancel={() => onCancel(r)} />"));
check("the Pull card: Clay can't count before reading; a pull reads every match until Clay has no more, at most the size limit, every result counted",
  claySheet.includes("Clay can&apos;t count before reading. A pull reads every match until Clay has no more, at most {fmt(setup.sizes.max)}, and every result counts") &&
    claySheet.includes("against the workspace&apos;s search results, even one the client already has (those are left out of the table).") &&
    !claySheet.includes("doesn&apos;t count matches"));
const startMjs = source("scripts/lib/clay/start.mjs");
check("the poll's fields (CLAY_RUN_FIELDS) carry progress.read, progress.ended and run 1's job types with their words",
  startMjs.includes('${runByQuery("read")} AS read, ${runByQuery("ended")} AS ended, ${QUERY_ROLES_FIELD} AS query_roles,') &&
    startMjs.includes("r.filters #> '{sent,roles}'") && startMjs.includes("r.filters ->> 'phase' IS DISTINCT FROM 'at_companies'"));

// ── K. The one pull's section on the Clay tab (C2 stages 9a and 9b) ─────────

section("K. The one pull's section on the Clay tab, beside the Find sheets: its wiring, its words run for real, the Maps pull in every state, the history");
const P = await loadTs("src/lib/pull/page.ts");
const { pullHref } = await loadTs("src/lib/pull/href.ts");
const { pullSizes } = await import("./lib/client-runs/settings.mjs");
const { atCompaniesLeftOut } = await import("./lib/clay/refusals.mjs");
const SECTION = "src/components/pull/pull-section.tsx";
const PCARD = "src/components/pull/pull-card.tsx";
const PPARTS = "src/components/pull/pull-parts.tsx";
const MAPS_BUTTON = "src/components/pull/maps-pull-button.tsx";
const PHISTORY = "src/components/pull/pull-history.tsx";
const PPOLL = "src/components/pull/use-poll.ts";
const sec = source(SECTION);
const pcard = source(PCARD);
const pparts = source(PPARTS);
const mapsButton = source(MAPS_BUTTON);
const phistory = source(PHISTORY);
const ppoll = source(PPOLL);

// The Clay tab.
const sectionLink = new URL(pullHref(TG), "http://clay.test");
check("the address the run page and the history link to (pullHref) is the section's own: ?client=TAG&clay=pull on the Clay tab, read at once; ?clay=companies|people still open the Find sheets",
  sectionLink.pathname === "/leads/clay" && sectionLink.searchParams.get("client") === TG && sectionLink.searchParams.get("clay") === "pull" &&
    clay.includes('const [onePull, setOnePull] = useState<{ open: boolean; tag: string | null }>(() => ({ open: params.get("clay") === "pull", tag: linkClient }));') &&
    clay.includes('return { open: Boolean(linkClient) && (kind === "companies" || kind === "people"), tag: linkClient, kind: kind === "people" ? "people" : "companies" };'));
check("the Pull button at the top (the table's client, else the bare one) and in both no-tables views (the bare client, or none: the section asks for one)",
  clay.includes("onClick={() => setOnePull({ open: true, tag: table?.client_tag ?? bareTag ?? onePull.tag })}") &&
    clay.includes("onClick={() => setOnePull({ open: true, tag: bareTag })}") && clay.includes("onClick={() => setOnePull({ open: true, tag: null })}") &&
    (clay.match(/<Download \/> Pull\s*<\/Button>/g) ?? []).length === 2 && clay.includes("<Download /> Pull for a client"));
check("the section mounted beside the two Find sheets, which stay: closing takes ?clay= out of the address; another client picked opens it for that one; a Clay stage's What it asks opens the client's Find sheet in its place; the finders with no key on the worker named",
  clay.includes('import { PullSectionSheet } from "@/components/pull/pull-section";') && clay.includes("<PullSectionSheet") && clay.includes("open={onePull.open}") &&
    clay.includes("tag={onePull.tag}") && clay.includes("onTag={(tag) => setOnePull({ open: true, tag })}") &&
    clay.includes("if (onePull.tag) setClaySheet({ open: true, tag: onePull.tag, kind, who });") && clay.includes("missingFinders={worker?.online ? skippedKeys.map((k) => k.label) : []}") &&
    countOf(clay, 'sp.delete("clay");') === 2 && clay.includes("<ClaySearchSheet") && countOf(clay, "<Search /> Find companies (Clay)") === 2 &&
    countOf(clay, "<Search /> Find people (Clay)") === 2);

check("a link in the section that stays on the Clay tab (a table) closes it, so the table shows; every link of the progress and the history does the same",
  clay.includes("onFollow={() => setOnePull((s) => ({ ...s, open: false }))}") && countOf(source("src/components/pull/pull-parts.tsx"), "onClick={onFollow}") === 5 &&
    source("src/components/pull/pull-card.tsx").includes("onFollow={onFollow}") && source("src/components/pull/pull-history.tsx").includes("onFollow={onFollow}"));

// The section's own files.
check("the section: one client's Pull card and its pulls, keyed by the client, in a sheet with the client picker; no client, it asks for one; each side reads again when the other changed something",
  sec.includes("export function PullSectionSheet(") && sec.includes("<PullSection key={tag} tag={tag}") && sec.includes("<OnePullCard") && sec.includes("<PullHistory") &&
    sec.includes("<ClientSelector clientTag={tag} onChange={onTag} />") && sec.includes("Pick a client to start.") && sec.includes("setHistoryKey((n) => n + 1);") &&
    sec.includes("setPlanKey((n) => n + 1);"));
check("the Pull card reads GET /api/pull for the size and mode on screen (at once, then 400 ms after a change; a newer read wins; a size out of range is not read), and every 20 s while a run is open",
  pcard.includes("const r = await getJson<PullPlanAnswer & { error?: string }>(`/api/pull?${sp}`);") && pcard.includes("const sp = new URLSearchParams({ tag, mode });") &&
    pcard.includes('if (size !== null) sp.set("size", String(size));') && pcard.includes("const TYPE_WAIT_MS = 400;") && pcard.includes("if (id !== reqId.current) return;") &&
    pcard.includes("if (size !== null && sizeRefusal(size, range.current)) return;") && pcard.includes("const OPEN_POLL_MS = 20_000;") &&
    pcard.includes("usePoll(answer?.ready && answer.open ? OPEN_POLL_MS : null"));
check("the click: the one confirm, then the second naming a receive block, then POST /api/pull with clickBody (the plan's size, mode and versions, and the block shown), its answer in words",
  /if \(!window\.confirm\(confirmText\(answer\)\)\) return;\s*const second = receiveConfirm\(answer\);\s*if \(second && !window\.confirm\(second\)\) return;\s*const body = clickBody\(answer\);/.test(pcard) &&
    pcard.includes('const r = await postJson<PullStartAnswer>("/api/pull", body);') && pcard.includes("const out = clickOutcome(r.status, r.body, body);") &&
    pcard.includes("disabled={Boolean(why) || starting}") && pcard.includes("const why = pullRefusal(answer, { size: shownSize, mode, loading });"));
check("while a run is open: its progress in place of the stages and the button, Cancel the pull through /api/client-runs/cancel after its confirm; a lead run with its run page",
  pcard.includes("<ProgressView progress={answer.progress} cancelling={cancelling} onCancel={cancelOpen} onFollow={onFollow} />") &&
    pcard.includes('postJson<{ cancelled?: boolean; notes?: string[] }>("/api/client-runs/cancel", { id: run.id })') &&
    pcard.includes("window.confirm(cancelRunConfirm(tag, run.trigger))") && pcard.includes("href={`/leads/runs/${open.id}`}"));
check("before a click: the stages (What it asks opens the Find sheets; AI Ark's filters and Count matches on the AI Ark tab), From only when both engines' demo is ready, the sizes offered and a number, the split, the cost box, Clay's pause with Clear for admins",
  pcard.includes('<StageList answer={answer} aiArkLink={aiArkHref(tag, "pull-companies")} onOpenClay={onOpenClay} />') && pcard.includes("{answer.modes.demo.ready && (") &&
    pcard.includes("answer.settings.presets.map((n) =>") && pcard.includes("setSize(parseSize(e.target.value) ?? -1);") && pcard.includes("splitLine(shares, answer.settings.split)") &&
    pcard.includes("<CostBoxView box={box} />") && pcard.includes('const canClear = useHasPermission("admin");') &&
    pcard.includes('postJson<{ cleared?: boolean }>("/api/clay/search/pause/clear", { mode })') && pparts.includes("onClick={() => onOpenClay(clay.kind, clay.who)}") &&
    pparts.includes("const clay = clayLinkOf(stage.stage);") && pparts.includes("Its company filters, and Count matches, on the AI Ark tab"));
check("each Clay stage's What it asks opens the client's Find sheet at the stage's own view: Find Companies; Find People in its places for run 1, at its companies for run 2 (never run 1's view); none for AI Ark's",
  same(P.clayLinkOf("clay_companies"), { kind: "companies", who: "places", words: "What Clay is asked in full, and the places and keywords: Find Companies (Clay)" }) &&
    same(P.clayLinkOf("run1"), { kind: "people", who: "places", words: "What Clay is asked in full, and the places and keywords: Find People (Clay)" }) &&
    same(P.clayLinkOf("run2"), { kind: "people", who: "companies", words: "What Clay is asked in full, at its companies: Find People (Clay)" }) && P.clayLinkOf("aiark_companies") === null &&
    clay.includes("const [claySheet, setClaySheet] = useState<{ open: boolean; tag: string | null; kind: ClayKind; who?: ClayWho }>(() => {") &&
    clay.includes("initialWho={claySheet.who}") && claySheet.includes("initialWho?: ClayWho;") &&
    claySheet.includes("{open && <Body key={`${kind}|${tag}|${initialWho ?? WHO_DEFAULT}`} kind={kind} tag={tag} onChanged={onChanged} initialWho={initialWho} />}") &&
    countOf(clay, "setClaySheet({ open: true, tag: bareTag, kind: \"companies\" })") === 1 &&
    source(SECTION).includes("onOpenClay: (kind: ClayKind, who: ClayWho) => void;") && pcard.includes("onOpenClay?: (kind: ClayKind, who: ClayWho) => void;"));
check("the Maps pull beside the button: its state from GET /api/pull and GET /api/pull/maps (read at mapsPollMs), a click reads the dry run and asks with its words before the start; cancel through /api/pull/maps/cancel, offered only while connected",
  pcard.includes("setMaps(a.maps);") && pcard.includes("const mapsPull = useMapsPull(tag, maps, setMaps);") &&
    pcard.includes("<MapsPullButton state={maps} busy={mapsPull.busy} onClick={mapsPull.click} />") && pcard.includes("<MapsDetails state={maps}") &&
    mapsButton.includes("`/api/pull/maps?tag=${encodeURIComponent(tag)}`") && mapsButton.includes("usePoll(mapsPollMs(state), read);") &&
    mapsButton.includes('postJson<MapsPreviewAnswer>("/api/pull/maps", { tag, dry_run: true }, 100_000)') && mapsButton.includes("ask = mapsConfirmText(tag, pv.body);") &&
    mapsButton.includes("if (ask && window.confirm(ask)) await start();") && mapsButton.includes('postJson<MapsStartAnswer>("/api/pull/maps", { tag }, 160_000)') &&
    mapsButton.includes('postJson<{ cancelled?: boolean }>("/api/pull/maps/cancel", { request_id: open.requestId }, 95_000)') &&
    mapsButton.includes("window.confirm(mapsCancelConfirm(tag))") && pparts.includes("onCancel={state.connected ? onCancel : undefined}"));
check("the history: GET /api/pull/history with the chip's group and the page's cursor, read at historyPollMs; its buttons call only the history's own routes, each after its confirm",
  phistory.includes("const r = await getJson<PullHistoryAnswer>(`/api/pull/history?${sp}`);") && phistory.includes("const sp = new URLSearchParams({ tag, kind });") &&
    phistory.includes('if (before) sp.set("before", before);') && phistory.includes("usePoll(answer ? historyPollMs(answer) : null, load);") &&
    phistory.includes("if (!actionAllowed(a) || !window.confirm(actionConfirm(e, what))) return;") && phistory.includes("const r = await postJson<{ notes?: string[] }>(a.route, a.body, 95_000);") &&
    phistory.includes('const chips: Array<"all" | PullHistoryGroup> = ["all", ...PULL_HISTORY_GROUPS];') && pparts.includes("{onAct && actionAllowed(entry.cancel) && (") &&
    pparts.includes("{onAct && actionAllowed(entry.buy) && ("));
check("each request gives up after 30 s (a Maps start or preview later: the scraper app has a minute to answer); a poll runs only while the page is shown, never two at once",
  ppoll.includes("setTimeout(() => ctl.abort(), 30_000)") && ppoll.includes('document.visibilityState !== "visible"') && ppoll.includes("if (going ||"));
const historyRoutes = [...new Set([...source("src/lib/pull/server.ts").matchAll(/route: "(\/api\/[^"]+)"/g)].map((m) => m[1]).filter((r) => r !== "/api/companies/count"))];
check("the routes the history's buttons may call are exactly those its entries name (each tab's own cancel, and Buy)",
  same([...historyRoutes].sort(), [...P.ACTION_ROUTES].sort()), JSON.stringify(historyRoutes));
const pageCode = [SECTION, PCARD, PPARTS, MAPS_BUTTON, PHISTORY, PPOLL, "src/lib/pull/page.ts", CLAY].filter((p) => /process\.env|\/api\/database\/runs|https?:\/\//.test(codeOf(p)));
check("the browser's code never reads the scraper app's address or key, nor calls it: every Maps call goes through this app's own routes", pageCode.length === 0, pageCode.join(", "));
check("the AI Ark tab keeps its filters, its own pulls and Count matches (POST /api/companies/count); the Find sheets keep their start; the Clay counts' seam waits for C10's S7",
  aiark.includes('import { PullPanels } from "@/components/aiark/pull-panels";') &&
    ["companies/count", "companies/runs", "companies/people/runs", "clay/search/runs"].every((r) => source(`src/app/api/${r}/route.ts`).includes("export async function POST(")) &&
    exists("src/components/clay/clay-search-sheet.tsx") && /clay: null;/.test(source("src/lib/pull/types.ts")));

// src/lib/pull/page.ts, run for real.
const SPLIT = { aiark_companies: 20, clay_companies: 20, run1: 30, run2: 30 };
const splits = [
  SPLIT, { aiark_companies: 0, clay_companies: 50, run1: 50, run2: 0 }, { aiark_companies: 33, clay_companies: 33, run1: 34, run2: 0 },
  { aiark_companies: 25, clay_companies: 25, run1: 25, run2: 25 }, { aiark_companies: 100, clay_companies: 0, run1: 0, run2: 0 }, { aiark_companies: 10, clay_companies: 30, run1: 30, run2: 30 },
];
const splitDiff = [];
for (const sp of splits) {
  for (const n of [0, 1, 2, 3, 7, 99, 100, 101, 333, 500, 999, 1001, 2500, 49999, 50000, 50001, 2.5, -1]) {
    if (!same(P.splitOf(n, sp), pullSizes(n, sp))) splitDiff.push([sp, n, P.splitOf(n, sp), pullSizes(n, sp)]);
  }
}
check("the split under the size is the click's own (pullSizes): each share rounded down, the rest on the largest Clay share and never on a 0 share; nothing for a size out of range",
  splitDiff.length === 0 && same(P.splitOf(500, SPLIT), { aiark_companies: 100, clay_companies: 100, run1: 150, run2: 150 }), JSON.stringify(splitDiff.slice(0, 3)));
check("a size as typed: digits, with commas or spaces; anything else is no size, refused in words with the range",
  P.parseSize("500") === 500 && P.parseSize("1,000") === 1000 && P.parseSize(" 2 500 ") === 2500 && ["", "abc", "1.5", "-3", "1e3", "5,0,0x"].every((x) => P.parseSize(x) === null) &&
    P.sizeRefusal(1, { min: 1, max: 50000 }) === null && P.sizeRefusal(50000, { min: 1, max: 50000 }) === null &&
    [0, 50001, -1, 2.5, null].every((x) => P.sizeRefusal(x, { min: 1, max: 50000 }) === "The size must be a whole number from 1 to 50,000."));
check("the split's line under the size",
  P.splitLine({ aiark_companies: 100, clay_companies: 100, run1: 150, run2: 150 }, SPLIT) ===
    "AI Ark 100 companies · Clay companies 100 · run 1 150 · run 2 150 Clay results (split 20/20/30/30; what rounding leaves goes to the largest Clay share)");

const PLABEL = {
  aiark_companies: "AI Ark's company search", clay_companies: "Clay's Find Companies", run1: "Run 1 (people in the client's places)",
  run2: "Run 2 (people at its companies with no good lead yet)",
};
const PSTEP = { aiark_companies: "companies_aiark", clay_companies: "companies_linkedin", run1: "people_linkedin", run2: "people_linkedin" };
const RUN2_COUNTS = { passing: 40, firstPass: 3, noDomain: 10, goodLead: 8, inWork: 2, overlap: 0, recent: 4, blocked: 1, shared: 0, ready: 12, resuming: 2 };
const stageOf = (stage, over = {}) => ({ stage, label: PLABEL[stage], step: PSTEP[stage], share: 100, size: 100, will: "run", code: null, reason: null, version: `v-${stage}`, plan: {}, ...over });
const stagesOf = (over = {}) => ({
  aiark_companies: stageOf("aiark_companies", { plan: { searches: 2, part_size: 1000, filters_from: "saved", notes: [] } }),
  clay_companies: stageOf("clay_companies", { plan: { queries: 1, lists_from: "clay", notes: [] } }),
  run1: stageOf("run1", { share: 150, size: 150, plan: { queries: 4, lists_from: "standard", people_per_company: 3, notes: [] } }),
  run2: stageOf("run2", {
    share: 150, size: 150,
    plan: { ready: 12, counts: RUN2_COUNTS, asked_now: 12, roles: [{ role: "facility_office", label: "Facilities and office" }, { role: "ceo", label: "Owner or CEO" }], recheck_days: 90, notes: [] },
  }),
  ...over,
});
const allowanceOf = (over = {}) => ({
  workspace: "ws-test", name: null, known: true, limit: 1000000, used: 188000, remaining: 812000, resetsAt: "2027-01-01T00:00:00.000Z", readAt: null, message: null, reservePct: 15,
  largest: 662000, requestMax: null, pause: null, ...over,
});
/** GET /api/pull's answer for a made-up client, everything clear unless told (`stages` over the plan's). */
const planOf = ({ stages = {}, ...over } = {}) => {
  const st = stagesOf(stages);
  return {
    ready: true, tag: TG, client: { tag: TG, name: null, status: "Active", client_type: "Cleaning" }, size: 500, mode: "live",
    settings: { size: 500, presets: [100, 250, 500, 1000, 2500], split: SPLIT, firstPassHours: 6, min: 1, max: 50000, on: true },
    modes: {
      live: { ready: true, aiark: { ready: true, why: null }, clay: { ready: true, why: null } },
      demo: { ready: false, aiark: { ready: false, why: "demo AI Ark pulls are off on the worker (AIARK_DEMO=1)." }, clay: { ready: false, why: "demo Clay pulls are off on the worker (CLAY_DEMO=1)." } },
    },
    plan: {
      shares: { aiark_companies: 100, clay_companies: 100, run1: 150, run2: 150 }, stages: st, order: Object.keys(PLABEL),
      versions: Object.fromEntries(Object.keys(PLABEL).map((k) => [k, st[k].version])), nothing: false, nothingText: null,
    },
    planError: null, allowance: allowanceOf(),
    aiark: { perCompany: 0.1, brake: 17, creditsLeft: 25000, creditsError: null, minBalance: 10000, lowBalance: null },
    receive: { block: null, refusal: null }, worker: null, blockers: [], open: null, progress: null, maps: null,
    count: { aiark: { route: "/api/companies/count", note: "" }, clay: null, run2Ready: 12 }, ...over,
  };
};
const plan0 = planOf();
check("a stage's chip and what it would use: Will run with its size, a Clay stage cut to the room above the reserve says so, Waits, Skipped with its share not used",
  same(P.stageChip({ will: "run" }), { label: "Will run", tone: "success" }) && same(P.stageChip({ will: "wait" }), { label: "Waits", tone: "warning" }) &&
    same(P.stageChip({ will: "skip" }), { label: "Skipped", tone: "muted" }) && P.stageSizeWords(plan0.plan.stages.aiark_companies) === "up to 100 companies" &&
    P.stageSizeWords(plan0.plan.stages.run1) === "up to 150 Clay results" &&
    P.stageSizeWords(stageOf("run1", { share: 150, size: 80, plan: { cut_to_room: true } })) === "up to 80 Clay results (its share 150, cut to the room above Clay's reserve)" &&
    P.stageSizeWords(stageOf("run2", { will: "skip", share: 150, size: 0 })) === "its 150 Clay results not used" &&
    P.stageSizeWords(stageOf("run2", { will: "skip", share: 0, size: 0 })) === "no share");
check("the three rows: the company searches side by side, run 1, run 2 with the first-pass wait from the settings",
  same(P.stageRows(plan0).map((r) => [r.key, r.title, r.stages.map((s) => s.stage)]), [
    ["companies", "Companies", ["aiark_companies", "clay_companies"]], ["run1", `People in ${TG}'s places (run 1)`, ["run1"]],
    ["run2", `People at ${TG}'s companies with no good lead yet (run 2)`, ["run2"]],
  ]) && P.stageRows(plan0)[2].sub.startsWith("Once run 1 has ended and the new companies have had their first pass (at most 6 hours after run 1 ends).") &&
    same(P.stageRows({ ...plan0, plan: null }), []));
check("what each stage asks: AI Ark's searches and where its filters come from; each Clay stage's queries and lists; run 2's companies ready now, why the others are out, its roles in order and its recheck",
  same(P.askLines(plan0.plan.stages.aiark_companies, TG), ["2 searches of AI Ark's company search.", "Its company filters: the ones saved on the AI Ark tab."]) &&
    P.askLines(stageOf("aiark_companies", { share: 2500, plan: { searches: 1, part_size: 1000, filters_from: "clay", notes: ["A made-up note"] } }), TG).join(" | ") ===
      `1 search of AI Ark's company search, in parts of 1,000 companies. | Its company filters: ${TG}'s company Clay lists (the "Clay lists in AI Ark searches" switch). | A made-up note.` &&
    P.askLines(stageOf("aiark_companies", { plan: { searches: 1, part_size: 1000, filters_from: null, notes: [] } }), TG)[1] === "No company filters saved on the AI Ark tab: any size and industry." &&
    same(P.askLines(plan0.plan.stages.clay_companies, TG), [`1 query to Clay for companies with their head office in ${TG}'s places.`, `By ${TG}'s own Clay search lists for companies (not the AI Ark tab's saved filters).`]) &&
    same(P.askLines(plan0.plan.stages.run1, TG), [
      `4 queries to Clay for people who live in ${TG}'s places, by the titles in its lists.`, `By the standard lists: ${TG} has no Clay search lists of its own for people.`,
      `At most 3 people a company, less those ${TG}'s People table already holds there.`,
    ]) &&
    same(P.askLines(plan0.plan.stages.run2, TG), [
      `12 companies of ${TG}'s are ready now (of the 40 that pass its rules), 2 carrying on at their next role: inside its area, with no good person lead yet. The pull's own new companies join once their first pass is done.`,
      "Left out now: 10 have no website domain; 8 already have a good person lead; 4 were asked in the last 90 days, or have had every role asked; 3 are still in their first pass; 2 have someone still being worked; 1 has a web address Clay can't be asked about, or one of the client's excluded keywords.",
      "Its roles, in order: Facilities and office, Owner or CEO.", "A company asked about is asked again after 90 days.",
    ]) && same(P.askLines(stageOf("run2", { will: "skip", plan: {} }), TG), []),
  JSON.stringify(P.askLines(plan0.plan.stages.run2, TG)));
const leftCounts = [RUN2_COUNTS, { passing: 5, firstPass: 1, noDomain: 1, goodLead: 1, inWork: 1, overlap: 1, recent: 1, blocked: 1, shared: 1, ready: 0, resuming: 0 }, { passing: 0 }];
check("run 2's left-out words are refusals.mjs's (atCompaniesLeftOut), the largest first",
  leftCounts.every((c) => same(P.leftOutWords(c, 30), [...atCompaniesLeftOut(c, { recheckDays: 30 })].sort((a, b) => b.count - a.count).map((x) => x.words))) && same(P.leftOutWords(null), []));

const box0 = P.costBox(plan0);
check("the cost box, live: AI Ark in credits (about 0.1 a company, its brake, the balance and the floor, no dollars); Clay's results this pull may use of those left, the reset, the share kept back, the largest pull now (at most the size limit); run 2's companies; after the pull",
  same(box0.aiark, [
    "Up to 100 companies: about 10 AI Ark credits (about 0.1 a company), at most 17 AI Ark credits (its brake over every part).",
    "25,000 credits left on AI Ark's account; company pulls stop before it goes under 10,000.", "AI Ark's price per credit is not set, so this is in credits, not dollars.",
  ]) &&
    same(box0.clay, [
      "Up to 400 of the 812,000 Clay search results left this period (of 1,000,000); it resets on 1 January 2027.",
      "A pull never takes the workspace under 15% (150,000 kept back). The largest pull now is 50,000.",
      "Every result counts against the workspace's search results, even one the client already has (those are left out of its tables); making a search is free.",
    ]) &&
    same(box0.run2, [`About 12 companies of ${TG}'s are ready for run 2 now, and the pull's own new companies join once their first pass is done. Clay counts a result only for each person it returns: a company where it finds nobody costs nothing.`]) &&
    same(box0.after, [
      "Every new person gets the database check first, which is free.", `People inside ${TG}'s area then go to the email finders: about 2.9 paid calls a person.`,
      "New companies run the company steps (website, general emails with their checks, the AI searches when they are on), under the daily caps.",
    ]) && same(box0.warnings, []),
  JSON.stringify(box0));
const pauseQ = { until: "2027-01-01T00:00:00.000Z", needsPerson: false, kind: "period", message: "Out of results.", since: null };
const boxes = {
  unknown: P.costBox(planOf({ allowance: allowanceOf({ known: false, limit: null, remaining: null, largest: null }) })),
  none: P.costBox(planOf({ allowance: null })),
  demo: P.costBox(planOf({ mode: "demo" })),
  paused: P.costBox(planOf({ allowance: allowanceOf({ pause: pauseQ }) })),
  low: P.costBox(planOf({ aiark: { perCompany: 0.1, brake: 17, creditsLeft: 10005, creditsError: null, minBalance: 10000, lowBalance: "AI Ark's account is low (made up)." } })),
  unread: P.costBox(planOf({ aiark: { perCompany: 0.1, brake: 17, creditsLeft: null, creditsError: "the account could not be read", minBalance: 10000, lowBalance: null } })),
  noAi: P.costBox(planOf({ stages: { aiark_companies: stageOf("aiark_companies", { will: "skip", size: 0, reason: "Skipped: its share of the pull is 0." }) } })),
  noClay: P.costBox(planOf({ stages: Object.fromEntries(["clay_companies", "run1", "run2"].map((k) => [k, stageOf(k, { will: "skip", size: 0, reason: "Skipped: off." })])) })),
  finders: P.costBox(plan0, { missingFinders: ["Findymail", "Prospeo"] }),
};
check("... the allowance not read yet (or no workspace): the reserve still said; demo: the stand-ins, nothing bought or asked; Clay paused: a warning in Clay's words; AI Ark low or unread; a stage skipped; the finders the worker holds no key for named",
  boxes.unknown.clay[0] === "Up to 400 Clay search results. The results left this period are not read yet: the first page of a pull reads them, and a pull never takes the workspace under 15%." &&
    boxes.none.clay[0].endsWith("never takes the workspace under 15%.") && boxes.demo.aiark[1] === "25,000 credits left on AI Ark's demo account; company pulls stop before it goes under 10,000." &&
    boxes.demo.aiark[2] === "Demo: AI Ark's stand-in, nothing is bought." && boxes.demo.clay.at(-1) === "Demo: Clay's stand-in, nothing is asked of Clay." &&
    same(boxes.paused.warnings, [`Clay pulls are paused until it resets on 1 January 2027: Clay said a limit was reached (402). Clay's words: "Out of results." The Clay stages wait until it is over.`]) &&
    same(boxes.low.warnings, ["AI Ark's account is low (made up)."]) && boxes.unread.aiark[1] === "AI Ark's credits left could not be read: the account could not be read." &&
    same(boxes.noAi.aiark, ["AI Ark's company search is skipped: no AI Ark credits."]) && same(boxes.noClay.clay, ["Every Clay stage is skipped: no Clay search results."]) &&
    same(boxes.noClay.run2, []) &&
    boxes.finders.after[1] === `People inside ${TG}'s area then go to the email finders: about 2.9 paid calls a person. The worker holds no key for Findymail, Prospeo: their steps are skipped.`,
  JSON.stringify(boxes));

check("the one confirm adds up every stage's spend: AI Ark's companies and credits, each Clay stage's results, run 2 after the first pass, the total of Clay's results of those left and AI Ark's credits, what follows",
  P.confirmText(plan0) === [
    `Pull up to 500 for ${TG}?`, "",
    "AI Ark's company search: up to 100 companies, about 10 AI Ark credits (at most 17, its brake).",
    "Clay's Find Companies: up to 100 Clay search results.",
    "Run 1 (people in the client's places): up to 150 Clay search results.",
    "Run 2 (people at its companies with no good lead yet): up to 150 Clay search results, after run 1 and the new companies' first pass (at most 6 hours).", "",
    "In all: up to 400 of Clay's search results (812,000 left this period) and about 10 AI Ark credits, at most 17. Clay results a stage leaves unused pass on to the next.",
    "Then each new person gets the database check (free), and the email finders look for the rest: about 2.9 paid calls a person. New companies run the company steps.",
  ].join("\n"), P.confirmText(plan0));
const mixed = planOf({
  mode: "demo",
  stages: {
    aiark_companies: stageOf("aiark_companies", { will: "skip", size: 0, reason: "Skipped: AI Ark company pulls are off for this client." }),
    clay_companies: stageOf("clay_companies", { will: "wait", reason: `Waits: ${TG} already has a Clay Find Companies pull going; this stage starts when it ends.`, plan: { queries: 1 } }),
  },
});
const mixedText = P.confirmText(mixed);
check("... demo said first; a skipped stage with its reason and nothing added; a waiting stage with what it waits for; no AI Ark in the total when its stage is skipped",
  mixedText.startsWith(`Pull up to 500 for ${TG} on the stand-ins (demo)? Everything is made up: nothing is asked of AI Ark or Clay, and nothing real is spent.`) &&
    mixedText.includes("AI Ark's company search: skipped (AI Ark company pulls are off for this client.)") &&
    mixedText.includes(`Clay's Find Companies: up to 100 Clay search results; it waits: ${TG} already has a Clay Find Companies pull going; this stage starts when it ends.`) &&
    mixedText.includes("In all (made up): up to 400 of Clay's search results (812,000 left this period). Clay results") && !mixedText.includes("AI Ark credits, at most"), mixedText);
const blockPlan = planOf({ receive: { block: "status Paused", refusal: null } });
check("the second confirm names the receive block; none without one, nor for a churned client (refused outright); the click sends the block shown with the plan's size, mode and versions",
  P.receiveConfirm(blockPlan) === `${TG} can't receive leads now (status Paused). A pull only fills the database: nothing goes into campaigns. Pull anyway?` &&
    P.receiveConfirm(plan0) === null && P.receiveConfirm(planOf({ receive: { block: "status Churned", refusal: { code: "churned", error: "x" } } })) === null &&
    same(P.clickBody(blockPlan), { tag: TG, size: 500, mode: "live", versions: plan0.plan.versions, receive_block: "status Paused" }) &&
    same(P.clickBody(plan0), { tag: TG, size: 500, mode: "live", versions: plan0.plan.versions, receive_block: null }));
check("why the button can't start, the first reason first: the plan not read, not set up, the size, the plan not for the size or mode on screen, the route's blockers, the plan not readable",
  P.pullRefusal(null, { size: 500, mode: "live" }) === "Reading the plan…" && P.pullRefusal({ ...plan0, ready: false }, { size: 500, mode: "live" }).startsWith("Pulls are not set up") &&
    P.pullRefusal(planOf({ blockers: ["A made-up blocker."] }), { size: 0, mode: "live" }) === "The size must be a whole number from 1 to 50,000." &&
    P.pullRefusal(planOf({ blockers: ["A made-up blocker."] }), { size: 250, mode: "live" }) === "Reading the plan for this size…" &&
    P.pullRefusal(plan0, { size: 500, mode: "demo" }) === "Reading the plan for this size…" && P.pullRefusal(plan0, { size: 500, mode: "live", loading: true }) === "Reading the plan for this size…" &&
    P.pullRefusal(planOf({ blockers: ["First.", "Second."] }), { size: 500, mode: "live" }) === "First." &&
    P.pullRefusal(planOf({ plan: null, planError: "timeout" }), { size: 500, mode: "live" }).startsWith("The plan could not be read just now") &&
    P.pullRefusal(plan0, { size: 500, mode: "live" }) === null);
const sent = { size: 500, mode: "demo" };
check("the click's answer: queued (demo said), the run already going, the plan moved or the block changed (read again, check, click again), any other refusal in its words",
  same(P.clickOutcome(201, { run: { id: "r" }, created: true }, sent), { kind: "started", message: "Pull of up to 500 queued on the stand-ins (demo): the worker starts it at its next look, about once a minute." }) &&
    same(P.clickOutcome(409, { code: "already_open", error: "A pull is already going." }, sent), { kind: "open", message: "A pull is already going." }) &&
    same(P.clickOutcome(409, { code: "changed", changed: true, error: "The plan moved" }, sent), { kind: "changed", message: "The plan moved. It was read again: check it and click again." }) &&
    P.clickOutcome(409, { code: "receive_block", block: "status Paused", error: "Blocked." }, sent).kind === "block" &&
    same(P.clickOutcome(409, { code: "worker_old", error: "Old worker." }, sent), { kind: "refused", message: "Old worker." }) && P.clickOutcome(0, null, sent).kind === "refused");
check("Cancel the pull's confirm, and a lead run's", P.cancelRunConfirm(TG, "pull").startsWith(`Cancel ${TG}'s pull? The stage going stops with its own cancel, and the stages after it never start.`) &&
  P.cancelRunConfirm(TG, "run_now").startsWith(`Cancel ${TG}'s lead run?`));
const NOW_STATES = ["not_started", "going", "first_pass", "waiting", "done", "skipped", "stopped", "failed", "cancelled"];
check("an open pull's stages: a chip for every state, run 2's wait for the first pass its own",
  same(Object.keys(P.STATE_CHIP).sort(), [...NOW_STATES].sort()) && P.STATE_CHIP.first_pass.label === "Waits for the first pass" && P.STATE_CHIP.going.tone === "primary" &&
    same(P.progressRows({ stages: [{ stage: "run2", label: PLABEL.run2, state: "first_pass", text: "Run 2 waits.", pullId: null }] }),
      [{ stage: "run2", label: PLABEL.run2, chip: { label: "Waits for the first pass", tone: "warning" }, text: "Run 2 waits." }]));

// The Maps pull's button in every state of the C5 contract v1.
const M_LABEL = { starting: "Starting", refused: "Refused", preparing: "Preparing", scraping: "Scraping", delivering: "Delivering", done: "Done", failed: "Failed", cancelled: "Cancelled" };
const M_OPEN = ["starting", "preparing", "scraping", "delivering"];
const M_COUNTS = { categories: 4, keywords: 114, keywords_excluded: 6, locations: 838, locations_skipped: 12, locations_merged: 1, searches: 95532 };
const mapsRunOf = (status, over = {}) => ({
  requestId: "0b7c3c1e-2f4e-4a51-9d8e-6f0d2c1b9a77", runId: ["starting", "refused"].includes(status) ? null : "5d0f9a2e-7c1b-4e8f-a3d2-0b9c8e7f6a51", tag: TG, status,
  statusLabel: M_LABEL[status], open: M_OPEN.includes(status), words: `Made-up words for ${status}.`, counts: M_COUNTS, searches: null, delivery: null, townsFromOnboarding: true,
  error: null, places: { deliveries: 0, places: 0, newRows: 0 }, requestedBy: "Made-Up Manager", cancelledBy: null, createdAt: "2026-12-16T10:00:00.000Z", answeredAt: null,
  checkedAt: null, finishedAt: null, canCancel: status === "scraping" || status === "delivering", cancelNote: null, ...over,
});
const mapsOf = (over = {}) => ({ connected: true, state: "ready", label: "Maps pull", why: null, blockers: [], notes: [], open: null, last: null, runs: [], pollSeconds: 60, ...over });
const NOT_CONNECTED = "Not connected yet: GMAPS_UI_URL and MAPS_RUN_KEY are not set on this web service, so nothing is asked of the scraper app.";
const notConnected = mapsOf({ connected: false, state: "not_connected", label: "Not connected yet", why: NOT_CONNECTED, blockers: [{ code: "held", words: "Held (made up)." }] });
const blocked = mapsOf({ state: "blocked", why: "Churned (made up).", blockers: [{ code: "churned", words: "Churned (made up)." }, { code: "held", words: "Held (made up)." }] });
check("not connected (GMAPS_UI_URL or MAPS_RUN_KEY missing on the web service): disabled, Not connected yet, its words; blocked: disabled with the first check's words; ready: a click reads the dry run first; none of them polled",
  same(P.mapsButtonView(notConnected), { disabled: true, label: "Not connected yet", action: null, why: NOT_CONNECTED }) &&
    same(P.mapsButtonView(blocked), { disabled: true, label: "Maps pull", action: null, why: "Churned (made up)." }) &&
    same(P.mapsButtonView(mapsOf()), { disabled: false, label: "Maps pull", action: "preview", why: null }) &&
    [notConnected, blocked, mapsOf()].every((m) => P.mapsPollMs(m) === null) && P.mapsPollMs(null) === null);
const openOf = (status) => mapsOf({ state: "open", label: `Maps pull: ${status}`, why: `Made-up words for ${status}.`, open: mapsRunOf(status) });
check("open: a start still waiting for its answer is off (the poll sends it again, the same request, for 15 minutes, then settles it; a click never sends it: a new click is a new request) and is read every 30 s; preparing, scraping and delivering are off (one run a client), labelled with the status and read every 60 s, never more often than every 30 s",
  same(P.mapsButtonView(openOf("starting")), { disabled: true, label: "Maps pull: starting", action: null, why: "Made-up words for starting." }) && P.mapsPollMs(openOf("starting")) === 30000 &&
    !mapsButton.includes('"again"') && /if \(view\.disabled \|\| !view\.action\) return;\s*setBusy\("preview"\);/.test(mapsButton) &&
    ["preparing", "scraping", "delivering"].every((st) => same(P.mapsButtonView(openOf(st)), { disabled: true, label: `Maps pull: ${st}`, action: null, why: `Made-up words for ${st}.` }) &&
      P.mapsPollMs(openOf(st)) === 60000) && P.mapsPollMs({ ...openOf("scraping"), pollSeconds: 5 }) === 30000 &&
    P.mapsPollMs({ ...openOf("scraping"), connected: false, state: "not_connected" }) === 60000);
check("ended (done, failed, cancelled, refused): the button free again, the newest that ended in its words; every status has its chip",
  ["done", "failed", "cancelled", "refused"].every((st) => { const m = mapsOf({ last: mapsRunOf(st) }); return !P.mapsButtonView(m).disabled && P.mapsPollMs(m) === null; }) &&
    same(Object.keys(P.MAPS_TONE).sort(), Object.keys(M_LABEL).sort()) && P.MAPS_TONE.failed === "destructive" && P.MAPS_TONE.done === "success" && P.MAPS_TONE.refused === "warning" &&
    P.mapsRunLine(mapsRunOf("done", { finishedAt: null, requestedBy: null })).startsWith("Done · ") && P.mapsRunLine(mapsRunOf("done")).endsWith(": Made-up words for done."));
const preview = { preview: { counts: M_COUNTS, townsFromOnboarding: true, activeUrls: 1, sendingPaused: false, termsVersion: "a1" }, newest: null, canStart: true, why: null };
const askText = P.mapsConfirmText(TG, preview);
check("the Maps confirm, from the scraper app's dry run: its searches, the keywords the exclusion list leaves out, the towns with no Google location, towns from onboarding, the inbound URL, the newest run there; none when no start may follow",
  askText === [
    `Start a Maps pull for ${TG}?`, "",
    `The scraper app scrapes everything it holds for ${TG}, nothing picked here: 95,532 searches: 114 keywords in 838 towns.`,
    `4 categories; 114 keywords (6 more left out by ${TG}'s exclusion list); 838 towns (12 with no Google location, skipped) and 1 folded into a town with the same Google location.`,
    `Its towns come from ${TG}'s onboarding places.`, `Its places come here through ${TG}'s inbound URL (the only active URL on its scraper card).`,
    "It has no run in the scraper app yet.", "Every search is paid for again, even one that ran before. One run per client at a time.",
  ].join("\n") &&
    P.mapsConfirmText(TG, { ...preview, preview: { ...preview.preview, townsFromOnboarding: false } }).includes(`Its towns are the scraper app's own list for ${TG}, not yet its onboarding places.`) &&
    P.mapsConfirmText(TG, { ...preview, newest: mapsRunOf("done") }).includes("Its newest run in the scraper app: done, made ") &&
    P.mapsConfirmText(TG, { ...preview, canStart: false, why: "No active URL." }) === null, askText);
check("a start's answer: made (201), the same request answered again (200), no answer yet (202: sent again), a run open (followed), any refusal or none in its words",
  same(P.mapsStartOutcome(201, { run: mapsRunOf("preparing"), created: true }), { tone: "success", message: "Maps pull started: the scraper app is preparing its searches (95,532 searches: 114 keywords in 838 towns)." }) &&
    same(P.mapsStartOutcome(200, { run: mapsRunOf("preparing"), created: false }), { tone: "info", message: "The scraper app had this start already: its run is followed here." }) &&
    same(P.mapsStartOutcome(202, { run: mapsRunOf("starting"), retrying: true, error: "Not answering.", code: "not_live" }), { tone: "warning", message: "Not answering." }) &&
    same(P.mapsStartOutcome(409, { code: "run_open", error: "Followed.", run: mapsRunOf("scraping") }), { tone: "info", message: "Followed." }) &&
    same(P.mapsStartOutcome(409, { code: "sending_paused", error: "Paused." }), { tone: "error", message: "Paused." }) &&
    same(P.mapsStartOutcome(503, { code: "not_live", error: "Down." }), { tone: "error", message: "Down." }) &&
    same(P.mapsStartOutcome(0, null), { tone: "error", message: "Could not ask for the Maps pull." }) &&
    P.mapsCancelConfirm(TG).startsWith(`Cancel ${TG}'s Maps pull? The scraper app sends no further search of it`));

// The history.
const entryOf = (over = {}) => ({
  key: "client_run:1", kind: "client_run", group: "pulls", id: "1", tag: TG, title: "Pull of up to 500", status: "running", statusLabel: "Running", open: true, mode: "live",
  at: "2026-12-16T10:00:00.000Z", finished_at: null, by: null, size: null, used: { credits: null, clayResults: null },
  brought: { companies: null, people: null, goodEmails: null, places: null }, lines: [], note: null, links: { table: null, run: null, section: null }, cancel: null, buy: null, ...over,
});
check("the history is read every 5 s while something listed is going, else every 20 s; a Maps pull alone counts as not going (it runs for hours; its panel reads it)",
  P.historyPollMs({ entries: [entryOf()] }) === 5000 && P.historyPollMs({ entries: [entryOf({ open: false })] }) === 20000 &&
    P.historyPollMs({ entries: [entryOf({ kind: "maps_run", group: "maps" })] }) === 20000 && P.historyPollMs({ entries: [entryOf({ kind: "maps_run", group: "maps" }), entryOf({ kind: "clay_pull", group: "people" })] }) === 5000 &&
    P.historyPollMs(null) === 20000 && P.historyPollMs({ entries: [] }) === 20000);
check("a button's route must be one of the history's own; anything else is never called",
  P.ACTION_ROUTES.every((route) => P.actionAllowed({ route, body: { id: "x" }, label: "Cancel" })) && !P.actionAllowed({ route: "/api/pull", body: {}, label: "x" }) &&
    !P.actionAllowed({ route: "https://elsewhere.example/api/client-runs/cancel", body: {}, label: "x" }) && !P.actionAllowed(null) &&
    !P.actionAllowed({ route: "/api/client-runs/cancel", body: null, label: "x" }));
check("each Cancel's confirm in the words of the tab it belongs to; Buy's names what it costs",
  P.actionConfirm(entryOf(), "cancel") === P.cancelRunConfirm(TG, "pull") && P.actionConfirm(entryOf({ title: "Lead run (Run now)" }), "cancel") === P.cancelRunConfirm(TG, "run_now") &&
    P.actionConfirm(entryOf({ kind: "clay_pull" }), "cancel").startsWith("Cancel this Clay pull? Nothing more is asked of Clay.") &&
    P.actionConfirm(entryOf({ kind: "company_pull" }), "cancel").includes("the parts still to come won't start") &&
    P.actionConfirm(entryOf({ kind: "aiark_run" }), "cancel").startsWith("Cancel this AI Ark pull?") && P.actionConfirm(entryOf({ kind: "people_run" }), "cancel").startsWith("Cancel this people run?") &&
    P.actionConfirm(entryOf({ kind: "maps_run" }), "cancel") === P.mapsCancelConfirm(TG) &&
    P.actionConfirm(entryOf({ kind: "people_run" }), "buy").startsWith("Buy the people this run chose? At most 1 AI Ark credit for each email found."));
check("what an entry used, in one line; its chip's tone",
  P.entryUsed(entryOf({ used: { credits: 12.34, clayResults: 230 } })) === "Used 12.3 AI Ark credits and 230 Clay search results." && P.entryUsed(entryOf()) === null &&
    P.entryUsed(entryOf({ used: { credits: 0, clayResults: 1 } })) === "Used 1 Clay search result." && P.entryTone(entryOf()) === "primary" &&
    P.entryTone(entryOf({ open: false, status: "done" })) === "success" && P.entryTone(entryOf({ open: false, status: "error" })) === "destructive" &&
    P.entryTone(entryOf({ open: false, status: "refused" })) === "warning" && P.entryTone(entryOf({ open: false, status: "cancelled" })) === "muted");

// ── L. The settings sheet's part for the pull and run 2; Run now's words while a pull is open ──

section("L. The settings sheet's Pulls and run 2's own numbers (C2 stage 9a); Run now's words while a pull holds the client's one open run");
const companiesServer = source("src/lib/companies/server.ts");
check("Pulls on the sheet: the switch, the default size (1 to 50,000), the sizes offered, the four shares with their sum, run 2's most hours (1 to 48), each set into what the save sends",
  sheet.includes('label="Pulls (the one pull on the Clay tab)"') && sheet.includes("checked={pu.enabled}") && sheet.includes('onChange={(v) => setPulls("enabled", v)}') &&
    sheet.includes('label="Default size"') && sheet.includes('onChange={(n) => setPulls("size", n)}') && sheet.includes("max={50000}") &&
    sheet.includes('onChange={(v) => setPulls("presets", sizesIn(v))}') && sheet.includes("splitOn={/[\\s;]+/}") && sheet.includes('label="Hours run 2 waits for the first pass"') &&
    sheet.includes('onChange={(n) => setPulls("first_pass_hours", n)}') && sheet.includes("max={48}") &&
    sheet.includes("{PULL_SPLIT_FIELDS.map((f) => (") && sheet.includes("onChange={(n) => setPullShare(f.key, n)}") &&
    ["aiark_companies", "clay_companies", "run1", "run2"].every((k) => sheet.includes(`{ key: "${k}", label: `)) && sheet.includes("(now {puSum})") &&
    sheet.includes("...(v.pulls ? { pulls: { ...v.pulls, presets: [...v.pulls.presets], split: { ...v.pulls.split } } } : {}),"));
check("run 2's own numbers under the Clay searches: the days before a company is asked again (0 to 365), the companies in one query (1 to 500), its longest query (1,000 to 30,000), the state guard; its lead-run size not on the sheet (7b)",
  sheet.includes('onChange={(n) => setAtCompanies("recheck_days", n)}') && sheet.includes('onChange={(n) => setAtCompanies("batch_ids", n)}') &&
    sheet.includes('onChange={(n) => setAtCompanies("query_chars", n)}') && sheet.includes('onChange={(v) => setAtCompanies("state_guard", v)}') &&
    sheet.includes("value={cs.at_companies.recheck_days}") && sheet.includes("max={365}") && sheet.includes("max={500}") && sheet.includes("max={30000}") &&
    !sheet.includes('setAtCompanies("run_size"') && sheet.includes("at_companies: { ...v.clay_search.at_companies }"));
check("the save reads and writes a manager's pull through client_runs, checked by cleanClientRuns, only triggers.pull and the pull block written",
  companiesServer.includes('"aiark_clay_lists", "clay_search", "client_runs",') && companiesServer.includes("pulls: pullsOf(rows),") &&
    companiesServer.includes("const v = cleanClientRuns(") && companiesServer.includes("triggers: { ...obj(obj(stored.client_runs).triggers), pull: pulls.enabled },") &&
    companiesServer.includes("pulls: { ...v.pulls, presets: [...v.pulls.presets], split: { ...v.pulls.split } },"));
const RW = await loadTsWithMjs(RUN_WORDS);
const RN = "src/components/client-runs/run-now.tsx";
const runNow = source(RN);
const runsRoute = source("src/app/api/client-runs/route.ts");
check("Run now while a pull holds the client's one open run: named a pull (from the Clay tab), never a lead run; a lead run and its preview as before; the route, the toast and the dialog say the same",
  same(RW.alreadyOpenWords({ tag: TG, trigger: "pull", mode: "live" }), {
    error: `${TG} has a pull going (from the Clay tab), so nothing new was started: one run per client at a time.`,
    going: `${TG} has a pull going (from the Clay tab).`,
  }) &&
    same(RW.alreadyOpenWords({ tag: TG, trigger: "run_now", mode: "live" }), {
      error: `${TG} already has a lead run going, so nothing new was started: one run per client at a time.`, going: `${TG} already has a lead run going.`,
    }) &&
    RW.alreadyOpenWords({ tag: TG, trigger: "scheduled", mode: "preview" }).error === `A preview of ${TG}'s lead run is being planned, so nothing new was started. It is ready within about a minute.` &&
    runsRoute.includes("return alreadyOpenWords(run).error;") && runNow.includes("toast.info(body.error ?? alreadyOpenWords(body.run).going);") &&
    runNow.includes("<span className=\"font-medium\">{alreadyOpenWords(phase.run).going}</span>") && !runNow.includes("already has a lead run going"));


// ── M. The count card (C10 step 4) ──────────────────────────────────────────

{
section("M. The count card (How many match?): its words run for real, every refusal in order, the result and what it offers next, the Add estimate, the sheet's wiring, the settings fields");
const NUMS = { check_in: 25000, ceiling: 200000, page_size: 500, search_max: 50000 };
const quotaYear = { ...quotaOk, limit: 1000000, used: 26217, remaining: 973783, resetsAt: "2027-01-01T00:00:00.000Z", largest: 823783 };
const countSetupOf = (over = {}) => ({
  migrated: true, numbers: NUMS, blocked: null, modes: { live: { ready: true, why: null }, demo: { ready: false, why: "Demo Clay counts are off on the worker (CLAY_DEMO=1 turns them on)." } },
  disk: { gib: 80.2, line: 118, why: null }, latest: null, add: { why: null, disk: null, left: 5982, latest: null, some: 1000 }, ...over,
});
const cardOf = (over = {}) => ({
  matches: 0, counted: 0, in_tables: 0, same_record: 0, web: 0, person: 0, seen_before: 0, over_room: 0, no_company: 0, no_id: 0, twice: 0, fetched: 0, lost: 0, used: 0,
  exact: false, stop_code: null, missing: 0, dropped: [], continued: 0, check_in: 25000, ceiling: 200000, search_max: 50000, ahead: true, most: 200000, per_company: null,
  tries: { failed: 0, most: 12 }, ...over,
});
/** A count as the poll lists it. */
const cntOf = (over = {}, card = {}) => ({
  id: "count-1", client_tag: TG, kind: "companies", mode: "live", status: "done", size_requested: 25000, attempts: 0, next_try_at: "2026-12-16T10:00:00.000Z",
  stop_reason: null, last_error: null, created_at: "2026-12-16T22:42:04.000Z", started_at: "2026-12-16T22:42:04.000Z", finished_at: "2026-12-16T22:45:17.000Z",
  queries: 1, query_at: 1, waiting: null, read: null, ended: null, query_roles: null, created_by_name: null, examples: null, companies: null, ...over, card: cardOf(card),
});
check("the card's title and lead: Clay can't count without reading; a count spends search results as a pull does, adds nothing and pays for nothing else until Add, which uses no more",
  S.COUNT_TITLE === "How many match?" &&
    S.countIntro(TG) === `Clay can't count without reading. Counting reads every match into our own list, and Clay counts each one as one of this period's search results, the same as a pull, even ones ${TG} already has. Nothing goes into ${TG}'s tables and nothing else is paid for until you press Add. Adding uses no more Clay search results.`);
check("the button says when a count asks (its check-in), or the most it reads when the check-in is the ceiling",
  S.countButtonWords(NUMS) === "Count matches (asks you after 25,000 Clay search results)" &&
    S.countButtonWords({ check_in: 5000, ceiling: 5000 }) === "Count matches (reads at most 5,000 Clay search results)");
check("under it: the results left and when they reset, what is kept back, where a count stops to ask (at most 50,000 in one search) and its ceiling; not read yet said so",
  S.countAllowanceWords(quotaYear, NUMS) ===
    "973,783 of 1,000,000 Clay search results are left this period (it resets on 1 January 2027). 150,000 are always kept back. Once a count has read 25,000, it stops at the end of the search it is on (at most 50,000 in one search) and asks before going on, and one count never reads more than 200,000." &&
    S.countAllowanceWords({ ...quotaOk, known: false }, NUMS).startsWith("Clay's search results left this period: not read yet (a count's first page asks for 25 to learn them). Once a count has read 25,000") &&
    S.countAllowanceWords(quotaYear, { check_in: 5000, ceiling: 5000, search_max: 50000 }).endsWith("150,000 are always kept back. One count never reads more than 5,000."));
const coSetup = (over = {}, count = {}) => setupOf({ kind: "companies", label: CLAY_LABELS.companies, atCompanies: null, count: countSetupOf(count), countError: null, ...over });
const cRefuse = (over = {}, count = {}, { quota = quotaYear, runs = [], latest = null, mode = "live" } = {}) =>
  S.countRefusal({ setup: coSetup(over, count), mode, quota, runs, count: latest });
const PAUSE = { until: "2027-01-01T00:00:00.000Z", needsPerson: false, kind: "period", message: null, since: null };
const pending = [
  ["not read", S.countRefusal({ setup: coSetup({ count: null, countError: "boom" }), mode: "live", quota: quotaYear, runs: [], count: null }), "The count could not be read: boom"],
  ["switches", cRefuse({}, { blocked: { code: "count_off", error: "Clay counts are off. An admin can switch them on in the settings." }, migrated: false }), "Clay counts are off. An admin can switch them on in the settings."],
  ["166", cRefuse({}, { migrated: false, modes: { live: { ready: false, why: "x" }, demo: { ready: false, why: "y" } } }), "Clay counts need migration 166, which is not applied yet."],
  ["worker", cRefuse({}, { modes: { live: { ready: false, why: "The worker that is running can't count Clay matches yet. Deploy the latest worker first." }, demo: { ready: false, why: "" } } }, { quota: { ...quotaYear, pause: PAUSE } }),
    "The worker that is running can't count Clay matches yet. Deploy the latest worker first."],
  ["pause", cRefuse({ plan: { version: "v1", blockers: ["A blocker."] } }, {}, { quota: { ...quotaYear, pause: PAUSE } }), S.pauseWords(PAUSE)],
  ["plan", cRefuse({ planError: "bad plan" }), "The plan could not be read: bad plan"],
  ["blockers", cRefuse({ plan: { version: "v1", blockers: ["No place to search."] } }, {}, { latest: { status: "running" } }), "No place to search."],
  ["count going", cRefuse({}, {}, { latest: { status: "queued" }, runs: [runOf({ status: "running" })] }), "A count for this client is going. Cancel it or let it finish first."],
  ["pull going", cRefuse({}, { disk: { gib: 119, line: 118, why: "The database is nearly full." } }, { runs: [runOf({ status: "queued" })] }),
    "A pull for this client is going, and a count shares its one slot. Cancel the pull or let it finish first."],
  ["disk", cRefuse({}, { disk: { gib: 119, line: 118, why: "The database is nearly full (119.0 GiB with its WAL, at or over the 118 GiB line)." } }, { quota: { ...quotaYear, largest: 10 } }),
    "The database is nearly full (119.0 GiB with its WAL, at or over the 118 GiB line)."],
  ["reserve", cRefuse({}, {}, { quota: { ...quotaYear, largest: 20000 } }),
    "A count that reads 25,000 before it stops to ask would leave under 15% of Clay's search results for this period. The most a count can read now is 20,000."],
  ["ready", cRefuse({}, {}, { latest: { status: "done" }, runs: [runOf({ status: "done" })] }), null],
];
check("why Count matches can't go now, in plain words and in order: not read; the switches and the counts' own; 166; the worker and clay_count; the pause; the plan; its blockers; a count going; a pull going; the disk line; the reserve; else none",
  pending.every(([, got, want]) => got === want), JSON.stringify(pending.filter(([, got, want]) => got !== want)));
check("Count matches asks first: every match, the search results it may use, nothing added",
  S.countConfirm({ tag: TG, kind: "companies", mode: "live", numbers: NUMS }) ===
    `Count every match of ${TG}'s companies on Clay? Each match Clay returns is one of this period's search results (up to 25,000 before it asks you, and at most 200,000 in all), whether or not ${TG} already has it. Nothing is added to ${TG}'s tables.` &&
    S.countConfirm({ tag: TG, kind: "people", mode: "demo", numbers: { check_in: 100, ceiling: 100 } }) ===
      `Count every match of ${TG}'s people in its places on Clay (made up)? Each match Clay returns is one of this period's search results (at most 100), whether or not ${TG} already has it. Nothing is added to ${TG}'s tables.`);
const NOW = Date.parse("2026-12-16T22:44:10.000Z");
check("how long a count has been at it",
  S.countSoFarWords("2026-12-16T22:43:50.000Z", NOW) === "less than a minute so far" && S.countSoFarWords("2026-12-16T22:42:04.000Z", NOW) === "2 minutes so far" &&
    S.countSoFarWords("2026-12-16T21:39:00.000Z", NOW) === "1 hour 5 minutes so far" && S.countSoFarWords("2026-12-16T20:44:10.000Z", NOW) === "2 hours so far" &&
    S.countSoFarWords(null, NOW) === null);
const live = cntOf({ status: "running", finished_at: null, query_at: 0, read: { 0: 4100 }, ended: null },
  { matches: 4100, counted: 3950, in_tables: 150, fetched: 4100, used: 4100 });
check("while it goes: found so far, new to the client, already in its tables, Clay has more, how long",
  S.countLiveWords(live, TG, NOW) === `Counting: 4,100 found so far · 3,950 new to ${TG} · 150 already in ${TG}'s tables · Clay has more · 2 minutes so far` &&
    S.countLiveWords(cntOf({ status: "queued", started_at: null, finished_at: null, query_at: 0 }), TG, NOW) === "Queued: the worker starts it within a minute or so." &&
    S.countLiveWords({ ...live, ended: { 0: "no_more_results" } }, TG, NOW) === `Counting: 4,100 found so far · 3,950 new to ${TG} · 150 already in ${TG}'s tables · 2 minutes so far`,
  S.countLiveWords(live, TG, NOW));
const JOBS = [
  { role: "facility_office", label: "facility or office" }, { role: "operations", label: "operations" }, { role: "ceo", label: "owner or CEO" }, { role: "other", label: "other" },
];
const pLive = cntOf({ kind: "people", status: "running", finished_at: null, queries: 4, query_at: 2, query_roles: JOBS, read: { 0: 2720, 1: 491, 2: 1200 },
  ended: { 0: "no_more_results", 1: "no_more_results" } }, { matches: 4300, counted: 4000, fetched: 4411, used: 4411 });
check("by job type while it goes: (all) once a search ended with Clay having no more, so far with Clay having more, next, then not read yet",
  S.countBySearchWords(pLive) === "By job type: Facility or office 2,720 (all) · Operations 491 (all) · Owner or CEO 1,200 so far, Clay has more · Other: next" &&
    S.countBySearchWords({ ...pLive, query_at: 1, read: { 0: 2720, 1: 0 }, ended: { 0: "no_more_results" } }) ===
      "By job type: Facility or office 2,720 (all) · Operations: reading now · Owner or CEO: next · Other: not read yet",
  S.countBySearchWords(pLive));
const pDone = cntOf({ kind: "people", queries: 4, query_at: 4, query_roles: JOBS, read: { 0: 2720, 1: 491, 2: 3087, 3: 13627 }, ended: { 0: "no_more_results", 1: "no_more_results", 2: "no_more_results", 3: "no_more_results" } },
  { matches: 18252, counted: 16972, in_tables: 352, over_room: 926, no_company: 2, same_record: 1673, fetched: 19925, used: 19925, exact: true, stop_code: "done", per_company: 13 });
check("... once stopped: every job type (all); a missing page makes it Clay had no more; cut short, Clay has more, the rest not read; by search for Find Companies; none for one search",
  S.countBySearchWords(pDone) === "By job type: Facility or office 2,720 (all) · Operations 491 (all) · Owner or CEO 3,087 (all) · Other 13,627 (all)" &&
    S.countBySearchWords({ ...pDone, card: { ...pDone.card, missing: 25 } }).startsWith("By job type: Facility or office 2,720, Clay had no more ·") &&
    S.countBySearchWords({ ...pDone, query_at: 2, read: { 0: 2720, 1: 491, 2: 25000 }, ended: { 0: "no_more_results", 1: "no_more_results" } }) ===
      "By job type: Facility or office 2,720 (all) · Operations 491 (all) · Owner or CEO 25,000, Clay has more · Other: not read" &&
    S.countBySearchWords(cntOf({ queries: 3, query_at: 1, status: "running", finished_at: null, read: { 0: 4100, 1: 20 }, ended: { 0: "no_more_results" } })) ===
      "By search: Search 1 4,100 (all) · Search 2 20 so far, Clay has more · Search 3: next" &&
    S.countBySearchWords(cntOf({ read: { 0: 6242 }, ended: { 0: "no_more_results" } })) === null && S.countBySearchWords(cntOf()) === null,
  S.countBySearchWords(pDone));
const coDone = cntOf({ read: { 0: 6242 }, ended: { 0: "no_more_results" } }, { matches: 6242, counted: 5982, web: 260, fetched: 6242, used: 6242, exact: true, stop_code: "done" });
check("once stopped: N match, each record by where it landed (new, sharing a web address, the client's tables, the same person, an earlier pull, past the room, no company, no Clay id); at least N when not exact",
  S.countResultWords(coDone, TG) === `6,242 companies match · 5,982 new to ${TG} · 260 sharing a web address with another match` &&
    S.countResultWords(pDone, TG) === `18,252 people match · 16,972 new to ${TG} · 352 already in ${TG}'s tables · 926 past 13 at one company · 2 with no company` &&
    S.countResultWords(cntOf({}, { matches: 25300, counted: 25000, seen_before: 200, person: 50, no_id: 50, exact: false }), TG) ===
      `At least 25,300 companies match · 25,000 new to ${TG} · 50 the same person as another match · 200 from an earlier Clay pull · 50 with no Clay id` &&
    S.countResultWords(cntOf({}, { matches: 1, counted: 1, exact: true }), TG) === `1 company matches · 1 new to ${TG}`,
  S.countResultWords(pDone, TG));
check("what came back twice: counted once here, but Clay counted each one (a person under a second job type; a search read again after Clay dropped it)",
  S.countAgainWords(pDone) === "Clay returned 19,925 results for these 4 searches. 1,673 people came back under a second job type. They're counted once here, but Clay counted each one." &&
    S.countAgainWords(coDone) === null &&
    S.countAgainWords(cntOf({}, { same_record: 40, fetched: 340, dropped: [{ query: 0, read: 40 }] })) ===
      "Clay returned 340 results for this search. 40 companies came back a second time (read again after Clay dropped a search, or in a second search). They're counted once here, but Clay counted each one.");
check("a search Clay dropped and read again from the top, by its job type's name; one the count stopped at instead is in its stop words",
  same(S.countDroppedWords({ ...pDone, card: { ...pDone.card, dropped: [{ query: 2, read: 1200 }] } }),
    ["Clay dropped the owner or CEO search after 1,200 people. It was started again from the top, so Clay counted what it returned again. Each is still counted once here."]) &&
    same(S.countDroppedWords({ ...pDone, query_at: 2, card: { ...pDone.card, stop_code: "remake", dropped: [{ query: 2, read: 24000 }] } }), []) &&
    same(S.countDroppedWords(cntOf({ queries: 2 }, { dropped: [{ query: 1, read: 30 }] })),
      ["Clay dropped search 2 after 30 companies. It was started again from the top, so Clay counted what it returned again. Each is still counted once here."]));
check("the results used and left: when it was counted, what it used (and possibly more in lost answers), what is left; while it goes, so far",
  S.countUsedWords(coDone, quotaYear) === "Counted on 16 December 2026. This count used 6,242 Clay search results; 973,783 are left this period." &&
    S.countUsedWords({ ...live, card: { ...live.card, lost: 25 } }, { ...quotaYear, known: false }) ===
      "So far this count has used 4,100 Clay search results (and possibly 25 more, in answers that were lost).");
check("at its check-in: at least N so far, Clay has more, what going on costs up to the ceiling as set now, a dropped search read again, what was counted kept either way",
  S.countCheckInWords(cntOf({ status: "stopped" }, { matches: 25300 }), 200000) ===
    "At least 25,300 match so far, and Clay has more. Going on uses one more Clay search result for each match, up to 200,000 in all. Clay doesn't say how long it keeps a search: if it has dropped this one, counting starts it again from the top and those results count again. What was counted stays in the list either way.");
const tryAt = new Date("2026-12-16T15:15:00.000Z").toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
check("the waits: Clay paused (its pause's words), or a failed slice tried again later (try N of 12)",
  S.countWaitWords({ ...live, waiting: { why: "Clay pulls are paused until it resets on 1 January 2027." } }) === "Waiting: Clay pulls are paused until it resets on 1 January 2027." &&
    S.countWaitWords({ ...live, attempts: 2, last_error: "Clay asked us to slow down (429).", next_try_at: "2026-12-16T15:15:00.000Z", card: { ...live.card, tries: { failed: 2, most: 12 } } }) ===
      `Waiting: Clay asked us to slow down (429). Trying again at ${tryAt} (try 3 of 12).` &&
    S.countWaitWords(live) === null && S.countWaitWords({ ...coDone, waiting: { why: "x" } }) === null);
const stoppedAt = (code, over = {}, card = {}) => cntOf({ status: "stopped", query_at: 0, ...over }, { stop_code: code, used: 25300, most: 25300, ...card });
check("what it offers next: Keep counting and Stop here at its check-in; Continue counting after Stop here or at the ceiling only once the ceiling (now) is past what it used; Continue counting (anyway, after a search Clay dropped) while it has room; nothing once read to the end or while it goes",
  same(S.countNext(stoppedAt("check_in"), 200000), { keep: true, stop: true, cont: null }) &&
    same(S.countNext(stoppedAt("by_you"), 200000), { keep: false, stop: false, cont: "Continue counting" }) &&
    same(S.countNext(stoppedAt("by_you"), 25000), { keep: false, stop: false, cont: null }) &&
    same(S.countNext(stoppedAt("ceiling", { status: "done" }, { used: 200000, most: 200000 }), 200000), { keep: false, stop: false, cont: null }) &&
    same(S.countNext(stoppedAt("ceiling", { status: "done" }, { used: 200000, most: 200000 }), 300000), { keep: false, stop: false, cont: "Continue counting" }) &&
    same(S.countNext(stoppedAt("remake", {}, { most: 200000 }), 200000), { keep: false, stop: false, cont: "Continue counting anyway" }) &&
    same(S.countNext(cntOf({ status: "cancelled", query_at: 0 }, { used: 400, most: 25000 }), 200000), { keep: false, stop: false, cont: "Continue counting" }) &&
    same(S.countNext(cntOf({ status: "stopped", query_at: 0 }, { stop_code: "reserve", used: 25000, most: 25000 }), 200000), { keep: false, stop: false, cont: null }) &&
    same(S.countNext(coDone, 200000), { keep: false, stop: false, cont: null }) && same(S.countNext(live, 200000), { keep: false, stop: false, cont: null }));
check("Keep counting and Continue counting ask first: what going on costs (up to the ceiling as set now, or the count's own most), and a dropped search read again",
  S.countContinueConfirm(stoppedAt("check_in"), { keep: true, ceiling: 200000 }) === "Keep counting? It reads on from where it stopped, one more Clay search result for each match, up to 200,000 in all." &&
    S.countContinueConfirm(cntOf({ status: "cancelled", query_at: 0 }, { used: 400, most: 25000 }), { keep: false, ceiling: 200000 }) ===
      "Continue counting? It reads on from where it stopped, one more Clay search result for each match, up to 25,000 in all." &&
    S.countContinueConfirm(stoppedAt("remake", {}, { dropped: [{ query: 0, read: 24000 }] }), { keep: false, ceiling: 200000 }) ===
      "Continue counting anyway? Clay dropped this search, so it is read again from the top: about 24,000 of Clay's search results are used again, and every match after them costs one more." &&
    S.COUNT_CANCEL_CONFIRM.startsWith("Cancel this count? Nothing more is asked of Clay."));
const coEx = { ...coDone, examples: [{ name: "Made-up Co 1", website: "https://co1.example", office: "Springfield, Illinois", employees: "11-50 employees", industry: "Facilities Services" }] };
check("the examples, read free from the list, and their columns (a company as its row holds it; a person by the job they were matched on)",
  S.countExamplesHead(coEx) === "Examples from the count, 1 of the 5,982 new. They are kept in our own list, so reading them used no Clay search result." &&
    S.countExamplesHead(coDone) === null &&
    same(S.COUNT_EXAMPLE_COLUMNS.companies.map((c) => c.label), ["Company", "Website", "Head office", "Employees", "Industry"]) &&
    same(S.COUNT_EXAMPLE_COLUMNS.people.map((c) => c.label), ["Name", "Job title", "Company", "Lives in"]));
check("an estimate's numbers: whole under 100, else to two figures",
  S.aboutNumber(6939) === 6900 && S.aboutNumber(42939) === 43000 && S.aboutNumber(239.9) === 240 && S.aboutNumber(468.4) === 470 && S.aboutNumber(57.4) === 57 && S.aboutNumber(-3) === 0);
check("the Add estimate, marked as an estimate: what each new company goes through and about what it costs (OpenAI, paid calls, space, the worker), how many never became leads; adding uses no Clay search result",
  S.countAddEstimateWords(coDone, TG) ===
    "If the 5,982 new companies were added, each would go through the usual steps: website, general emails and decision makers. From one client's December rows that is about $240 of OpenAI, about 6,900 paid email-finder and checker calls, about 0.4 GB of database space and about 2 hours of the worker. On those rows about 1 in 6 new companies was left out by the client's rules or had no working website. These are estimates. Adding them uses no more Clay search results." &&
    S.countAddEstimateWords({ ...pDone, companies: { companies: 7400, new: 6700 } }, TG) ===
      `If the 16,972 new people were added: They work at about 6,700 companies ${TG} doesn't have yet, which would be added too. Each new person gets the free database check first, then the email finders: from one client's December rows that is about $470 of OpenAI, about 43,000 paid email-finder and checker calls, about 1.1 GB of database space and about 5 hours of the worker. On those rows about 1 in 3 new people was left out by the client's rules or was already in the database. These are estimates. Adding them uses no more Clay search results.` &&
    S.countAddEstimateWords(cntOf({}, { counted: 0 }), TG) === null &&
    /under \$1 of OpenAI, about 1 paid .* about 1 MB of database space and about 1 minute of the worker/.test(S.countAddEstimateWords(cntOf({}, { counted: 1 }), TG) ?? ""),
  S.countAddEstimateWords(coDone, TG));
check("since step 5 the estimate prices what is left in the count's list (an add takes records out of it), saying so when fewer are left; none once nothing is left; every record the count found new while that is not read",
  S.countAddEstimateWords(coDone, TG, 4982) ===
    "If the 4,982 new companies left in the count's list were added, each would go through the usual steps: website, general emails and decision makers. From one client's December rows that is about $200 of OpenAI, about 5,800 paid email-finder and checker calls, about 0.4 GB of database space and about 2 hours of the worker. On those rows about 1 in 6 new companies was left out by the client's rules or had no working website. These are estimates. Adding them uses no more Clay search results." &&
    S.countAddEstimateWords(coDone, TG, 0) === null && S.countAddEstimateWords(coDone, TG, null) === S.countAddEstimateWords(coDone, TG) &&
    S.countAddEstimateWords(coDone, TG, 5982) === S.countAddEstimateWords(coDone, TG) &&
    (S.countAddEstimateWords(pDone, TG, 12000) ?? "").startsWith("If the 12,000 new people left in the count's list were added: Each new person gets the free database check first"),
  S.countAddEstimateWords(coDone, TG, 4982));
check("run 2's free count (at its companies): the companies that qualify, what asking costs, the most one pull asks, read free from the client's own tables",
  S.atFreeCountWords(atView, TG) ===
    `2 of ${TG}'s companies have no good lead yet and qualify now. Asking Clay about them uses about one result for every four companies (the pilot client's). One pull asks about at most 2 of them. This number is free: it is read from ${TG}'s own tables, with no Clay search result used.` &&
    S.atFreeCountWords({ ...atView, counts: null }, TG) === null);
check("a pull's Start while a count of the kind is going: refused in words (they share one slot), run 1 and run 2 alike; a count that has stopped holds nothing",
  S.startRefusal({ setup: setupOf(), who: "places", mode: "live", size: 25, quota: quotaOk, runs: [], count: { status: "running" } }) === S.COUNT_GOING_FOR_PULL &&
    S.startRefusal({ setup: setupOf(), who: "companies", mode: "live", size: 25, quota: quotaOk, runs: [], count: { status: "queued" } }) === S.COUNT_GOING_FOR_PULL &&
    S.startRefusal({ setup: setupOf(), who: "places", mode: "live", size: 25, quota: quotaOk, runs: [], count: { status: "done" } }) === null &&
    S.COUNT_GOING_FOR_PULL === "A count for this client is going, and a pull shares its one slot. Cancel the count or let it finish first.");
check("the sheet: the count card above the Pull card (run 2's free count at its companies), Count matches refused by countRefusal, the routes, the poll every 5 s while a count goes, its examples kept between polls",
  /<CountCard\s+setup=\{setup\}\s+quota=\{quota \?\? setup\.quota\}\s+runs=\{runs\}\s+count=\{count\}\s+add=\{add\}\s+onCount=\{setCount\}/.test(claySheet) &&
    claySheet.includes("<AtFreeCountCard setup={setup} />") && claySheet.indexOf("<CountCard") < claySheet.indexOf("<PullCard") &&
    claySheet.includes("const why = countRefusal({ setup, mode, quota: q, runs, count });") && claySheet.includes("disabled={Boolean(why) || busy !== null} onClick={start}") &&
    claySheet.includes('"/api/clay/search/count", { tag: setup.tag, kind: setup.kind, mode, version: setup.plan?.version }') &&
    claySheet.includes('"/api/clay/search/count/stop", { id: count.id }') && claySheet.includes('"/api/clay/search/runs/continue", { id: count.id, keep: true }') &&
    claySheet.includes('"/api/clay/search/runs/continue", { id: count.id }') && claySheet.includes('"/api/clay/search/runs/cancel", { id: count.id }') &&
    claySheet.includes("const going = runs.some(isOpen) || isCountOpen(count) || isAddOpen(add);") && claySheet.includes("? { ...polled, examples: prev.examples, companies: prev.companies }") &&
    claySheet.includes("setCount(r.body.count?.latest ?? null);") && claySheet.includes("const why = startRefusal({ setup, who, mode, size, quota: q, runs, count });") &&
    claySheet.includes("{countButtonWords(c.numbers)}") && claySheet.includes("{countAllowanceWords(q, c.numbers)}") &&
    claySheet.includes("const estimate = open ? null : countAddEstimateWords(v, tag, left);") && claySheet.includes("window.confirm(countConfirm({ tag: setup.tag, kind: setup.kind, mode, numbers: c.numbers }))"));
const countRouteSrc = source("src/app/api/clay/search/count/route.ts");
const stopRouteSrc = source("src/app/api/clay/search/count/stop/route.ts");
const contRouteSrc = source("src/app/api/clay/search/runs/continue/route.ts");
check("the routes: each manager and up, the Start through startClayCount with the page's version, Stop here through stopCountHere, Continue and Keep counting through continueClayRun, each audited",
  [countRouteSrc, stopRouteSrc, contRouteSrc].every((x) => x.includes('requireRole("manager")') && x.includes('export const dynamic = "force-dynamic";')) &&
    countRouteSrc.includes("startClayCount(c, { tag, kind, mode, version, who, createdBy: auth.user.id, worker: () => clayWorker(c) })") &&
    countRouteSrc.includes('action: "clay_search_count"') && stopRouteSrc.includes("stopCountHere(c, { id })") && stopRouteSrc.includes('action: "clay_search_count_stop"') &&
    contRouteSrc.includes("continueClayRun(c, { id, keep, worker: () => clayWorker(c) })") && contRouteSrc.includes('action: "clay_search_continue"'));
check("the sheet's words import nothing but types and the Clay labels (the browser never loads the engine, the settings or node's crypto)",
  [...sheetWords.matchAll(/^import .* from "([^"]+)";$/gm)].every((m) => m[1] === "../../../scripts/lib/clay/labels.mjs" || m[0].startsWith("import type ")));
check("the settings sheet: the counts' switch and clients, the check-in (1 to 50,000), the ceiling (1 to 1,000,000) and the page size (1 to 500), each set into what the save sends; no field for the days kept, remake_max or the disk line",
  sheet.includes('onChange={(v) => setClayCount("enabled", v)}') && sheet.includes("checked={cs.count.enabled}") &&
    sheet.includes('<Clients label="Clay counts" tags={cs.count.tags} onChange={(t) => setClayCount("tags", t)} />') &&
    sheet.includes('onChange={(n) => setClayCount("check_in", n)}') && sheet.includes("value={cs.count.check_in}") && sheet.includes("max={1000000}") &&
    sheet.includes('onChange={(n) => setClayCount("ceiling", n)}') && sheet.includes('onChange={(n) => setClayCount("page_size", n)}') &&
    !sheet.includes('setClayCount("disk_line_gib"') && !sheet.includes('setClayCount("keep_days"') && !sheet.includes('setClayCount("remake_max"') &&
    sheet.includes("count: { ...v.clay_search.count, tags: [...v.clay_search.count.tags] },") &&
    companiesServer.includes("count: { ...v.clay_search.count, tags: [...v.clay_search.count.tags] },"));
}


{
section("N. Add from the count (C10 step 5): its buttons, every refusal in order, its confirm, its progress, waits and ends, Stop adding, the sheet's wiring and the route");
const NUMS5 = { check_in: 25000, ceiling: 200000, page_size: 500, search_max: 50000 };
/** The setup as the sheet read it: its newest count count-1, with 5,982 left in its list. */
const addSetupOf = (over = {}, add = {}) => setupOf({
  count: {
    migrated: true, numbers: NUMS5, blocked: null, modes: { live: { ready: true, why: null }, demo: { ready: false, why: null } }, disk: { gib: 80.2, line: 118, why: null },
    latest: { id: "count-1", status: "done" }, add: { why: null, disk: null, left: 5982, latest: null, some: 1000, ...add }, ...over,
  },
});
const addCard = (over = {}) => ({ size: 5982, taken: 0, written: 0, held: 0, over_room: 0, skipped: 0, companies_made: 0, stop_code: null, count_id: "count-1", ...over });
/** An add as the poll lists it (Add all: its size what was left at its Start). */
const addOf = (over = {}, card = {}) => ({
  id: "add-1", client_tag: TG, kind: "companies", mode: "live", status: "running", size_requested: 5982, attempts: 0, next_try_at: "2026-12-18T10:00:00.000Z",
  stop_reason: null, last_error: null, created_at: "2026-12-18T09:00:00.000Z", started_at: "2026-12-18T09:00:05.000Z", finished_at: null, all: true, left: 5982,
  waiting: null, worked: 1210, created_by_name: null, ...over, card: addCard(card),
});
/** The count shown: the setup's newest, stopped. */
const stopped = { id: "count-1", status: "done" };
check("the buttons: Add all what is left, and on Find Companies Add 1,000 now when more is left; nothing when nothing is left or it was not read",
  same(S.addButtons("companies", 5982, 1000), [{ size: null, label: "Add all 5,982" }, { size: 1000, label: "Add 1,000 now" }]) &&
    same(S.addButtons("companies", 800, 1000), [{ size: null, label: "Add all 800" }]) && same(S.addButtons("people", 16972, 1000), [{ size: null, label: "Add all 16,972" }]) &&
    same(S.addButtons("companies", 0, 1000), []) && same(S.addButtons("companies", null, 1000), []));
check("what is left in the list is the setup's only for the count it was read for: a newer count from the poll (or none read) reads as not read, so no button, refusal or confirm names another count's number",
  S.addLeftOf(addSetupOf(), stopped) === 5982 && S.addLeftOf(addSetupOf(), { id: "count-2" }) === null && S.addLeftOf(addSetupOf(), null) === null &&
    S.addLeftOf(addSetupOf({ latest: null }), stopped) === null && S.addLeftOf(addSetupOf({}, { left: 0 }), stopped) === 0 &&
    S.addLeftOf(setupOf({ count: null, countError: "boom" }), stopped) === null &&
    S.addRefusal({ setup: addSetupOf(), count: { id: "count-2", status: "done" }, add: null }) ===
      "What is left in the count's list could not be read in time. Read the sheet again in a minute.");
check("why Add can't go, in order: the switches, 166, the worker and clay_add, nothing counted, the count going, an add going, the disk line, what is left (not read in time, none); else nothing",
  S.addRefusal({ setup: addSetupOf({ blocked: { code: "count_off", error: "Clay counts are off. An admin can switch them on in the settings." } }), count: stopped, add: null }) ===
      "Clay counts are off. An admin can switch them on in the settings." &&
    S.addRefusal({ setup: addSetupOf({ migrated: false }), count: stopped, add: null }) === "Adding needs migration 166, which is not applied yet." &&
    S.addRefusal({ setup: addSetupOf({}, { why: "The worker that is running can't add counted Clay records yet. Deploy the latest worker first." }), count: stopped, add: null }) ===
      "The worker that is running can't add counted Clay records yet. Deploy the latest worker first." &&
    S.addRefusal({ setup: addSetupOf(), count: null, add: null }) === "Nothing is counted yet: count first, then add." &&
    S.addRefusal({ setup: addSetupOf(), count: { status: "running" }, add: null }) === "This count is still going. Add what it counted once it stops." &&
    S.addRefusal({ setup: addSetupOf(), count: stopped, add: { status: "queued" } }) === "An add for this client is going. Stop it or let it finish first." &&
    S.addRefusal({ setup: addSetupOf({}, { disk: "The database is nearly full (118.2 GiB with its WAL, at or over the 118 GiB line)." }), count: stopped, add: null }) ===
      "The database is nearly full (118.2 GiB with its WAL, at or over the 118 GiB line)." &&
    S.addRefusal({ setup: addSetupOf({}, { left: null }), count: stopped, add: null }) === "What is left in the count's list could not be read in time. Read the sheet again in a minute." &&
    S.addRefusal({ setup: addSetupOf({}, { left: 0 }), count: stopped, add: null }) === "Nothing is left in this count's list: every record it counted has a row now." &&
    S.addRefusal({ setup: addSetupOf(), count: stopped, add: { status: "done" } }) === null &&
    S.addRefusal({ setup: setupOf({ count: null, countError: "boom" }), count: stopped, add: null }) === "The count could not be read: boom");
check("Add's question: how many, into which table, no Clay search result, what each row then goes through and costs, 500 at a time while the tables have room, paused when the database is nearly full",
  S.addConfirm({ tag: TG, kind: "companies", size: null, left: 5982 }) ===
    `Add all 5,982 new companies to ${TG}'s Companies table? This uses no Clay search results. Each one then goes through the usual steps (website, general emails and decision makers), which cost OpenAI and paid finder and checker calls (see the estimate). Companies are added 500 at a time while the table has fewer than 2,000 rows still to work, and adding pauses if the database is nearly full.` &&
    S.addConfirm({ tag: TG, kind: "companies", size: 1000, left: 5982 }).startsWith(`Add 1,000 new companies to ${TG}'s Companies table?`) &&
    S.addConfirm({ tag: TG, kind: "companies", size: 1000, left: 1 }).startsWith(`Add 1 new company to ${TG}'s Companies table?`) &&
    S.addConfirm({ tag: TG, kind: "people", size: null, left: 16972 }) ===
      `Add all 16,972 new people to ${TG}'s People table? This uses no Clay search results. A person's company is added too when ${TG} doesn't have it yet. Each new person gets the free database check first, then the email finders, which cost OpenAI and paid finder and checker calls (see the estimate). People are added 500 at a time while the People and Companies tables have fewer than 2,000 rows still to work, and adding pauses if the database is nearly full.`,
  S.addConfirm({ tag: TG, kind: "companies", size: null, left: 5982 }));
check("its progress: added of what it takes (Add all: what was left when it started; Add N: N), those through their first steps, those that reached the tables after the count, past the room, with no record kept, a people add's company rows",
  S.addLiveWords(addOf({}, { taken: 2012, written: 2000, held: 12 }), TG) === `Adding: 2,000 of 5,982 added · 1,210 through their first steps · 12 skipped (they reached ${TG}'s tables after the count)` &&
    S.addLiveWords(addOf({ all: false, size_requested: 1000, worked: null }, { taken: 0 }), TG) === "Adding: 0 of 1,000 added" &&
    S.addLiveWords(addOf({ kind: "people", worked: 0 }, { taken: 520, written: 500, over_room: 15, skipped: 5, companies_made: 1 }), TG) ===
      "Adding: 500 of 5,982 added · 0 through their first steps · 15 past the people a company holds now · 5 with no record kept · 1 company row built for them" &&
    S.addTarget(addOf()) === 5982 && S.addTarget(addOf({ all: false, size_requested: 1000 })) === 1000);
check("why it waits (its tables have no room, the disk line: the worker's words), or its last failed try; nothing once it has ended",
  S.addWaitWords(addOf({ waiting: { why: `Adding waits while ${TG}'s Companies table has 2,000 or more rows still to work (49,782 now). Nothing is lost.`, code: "rows" } })) ===
      `Adding waits while ${TG}'s Companies table has 2,000 or more rows still to work (49,782 now). Nothing is lost.` &&
    S.addWaitWords(addOf({ attempts: 2, last_error: "deadlock detected" })) === "The last try failed (deadlock detected). It tries again by itself (try 2 of 6)." &&
    S.addWaitWords(addOf()) === null && S.addWaitWords(addOf({ status: "done", waiting: { why: "x" } })) === null && S.ADD_TRIES === 6);
check("how it ended: its stop words when done, stopped by you (the rest stays counted), failed (the rest stays counted), a switch's words; Stop adding's question",
  S.addResultWords(addOf({ status: "done", stop_reason: "Every record left in the count's list was taken (5,982): 5,970 added." })) === "Every record left in the count's list was taken (5,982): 5,970 added." &&
    S.addResultWords(addOf({ status: "cancelled" }, { taken: 1500, written: 1490 })) ===
      "You stopped adding: 1,490 added of 1,500 taken from the count's list. The rest stays counted, and Add takes it later." &&
    S.addResultWords(addOf({ status: "error", last_error: "Gave up after 6 tries: boom" }, { written: 500 })) ===
      "Adding failed (Gave up after 6 tries: boom): 500 added. The rest stays counted, and Add takes it later." &&
    S.addResultWords(addOf({ status: "stopped", stop_reason: "Stopped: Company pulls are off, so nothing was added after that." })) === "Stopped: Company pulls are off, so nothing was added after that." &&
    S.ADD_STOP_CONFIRM === "Stop adding? Nothing more is added. What was added stays in the table and is worked, and the rest stays counted: Add takes it later." &&
    S.isAddOpen({ status: "queued" }) && S.isAddOpen({ status: "running" }) && !S.isAddOpen({ status: "done" }) && !S.isAddOpen(null));
const addRouteSrc = source("src/app/api/clay/search/add/route.ts");
const cancelRouteSrc = source("src/app/api/clay/search/runs/cancel/route.ts");
check("the sheet: Add under a count that has stopped and while an add goes whatever the count's state (its progress and Stop adding stay in view when a count goes again), refused by addRefusal, Add all or Add N through the add route after its question, Stop adding through cancel, the add kept from the setup and the poll, polled while it goes",
  claySheet.includes("{count && (!isCountOpen(count) || isAddOpen(add)) && (") && !claySheet.includes("{count && !isCountOpen(count) && (") &&
    claySheet.includes("const why = addRefusal({ setup, count, add });") &&
    claySheet.includes("const buttons = open ? [] : addButtons(count.kind, left, c.add.some);") &&
    claySheet.includes("if (!window.confirm(addConfirm({ tag: setup.tag, kind: setup.kind, size, left: left ?? 0 }))) return;") &&
    claySheet.includes('post("add", "/api/clay/search/add", { id: count.id, size: size ?? "all" },') &&
    claySheet.includes('if (window.confirm(ADD_STOP_CONFIRM)) post("stop adding", "/api/clay/search/runs/cancel", { id: a.id },') &&
    claySheet.includes("setAdd(r.body.count?.add.latest ?? null);") && claySheet.includes("setAdd(r.body.add ?? null);") &&
    /disabled=\{Boolean\(why\) \|\| busy !== null\}\s*title=\{why \?\? undefined\}\s*onClick=\{\(\) => \{\s*setPressed\(b\.label\);\s*onAdd\(b\.size\);/.test(claySheet));
check("... what is left only as read for the count shown (the buttons, the confirm and the estimate), read again when an add ends whatever else goes (once: the effect for everything ending reads it when nothing else goes)",
  claySheet.includes("const left = addLeftOf(setup, count);") && !claySheet.includes("c.add.left") &&
    claySheet.includes("const addOpen = isAddOpen(add);") && claySheet.includes("if (wasAdding.current && !addOpen && going) {") &&
    claySheet.includes("wasAdding.current = addOpen;") && claySheet.includes("}, [addOpen, going, onChanged, load]);") &&
    claySheet.includes("if (was.current && !going) {"));
check("... the spinner on the button pressed (both post as add), not always on Add all",
  /onClick=\{\(\) => \{\s*setPressed\(b\.label\);\s*onAdd\(b\.size\);\s*\}\}/.test(claySheet) &&
    claySheet.includes('{busy === "add" && pressed === b.label ? <Loader2 className="animate-spin" /> : <Play />} {b.label}') && !claySheet.includes('busy === "add" && i === 0'));
check("the route: manager and up, all or a whole number, through startClayAdd with the worker's heartbeat, the add read back, audited; Stop adding is the cancel route's, worded for an add",
  addRouteSrc.includes('requireRole("manager")') && addRouteSrc.includes('export const dynamic = "force-dynamic";') &&
    addRouteSrc.includes("startClayAdd(c, { id, size, createdBy: auth.user.id, worker: () => clayWorker(c) })") && addRouteSrc.includes("clayAddById(c, started.run.id)") &&
    addRouteSrc.includes('action: "clay_search_add"') && addRouteSrc.includes('body.size === "all"') &&
    cancelRouteSrc.includes('r.purpose === "add"') && cancelRouteSrc.includes("That Clay pull, count or add is not queued or running"));
}

console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
