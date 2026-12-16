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
    companies.includes("Pulls are on the AI Ark tab.") && !companies.includes("/leads/clay?client="));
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
    'import type { ClayAtCompaniesView, ClayMode, ClayQuotaView, ClayRunView, ClaySearchSetup, ClayWho } from "./types";']));

// The sheet itself draws the choice and uses these words.
check("the sheet: the choice only for Find People (radios, today's pull the default each time it opens), the Pull card keyed by it",
  claySheet.includes("{setup.kind === \"people\" && <WhoPicker tag={tag} who={who} onPick={setWho} />}") &&
    claySheet.includes("const [who, setWho] = useState<ClayWho>(WHO_DEFAULT);") && claySheet.includes('role="radiogroup" aria-label="Who to look for"') &&
    claySheet.includes('role="radio"') && claySheet.includes("aria-checked={who === c.who}") && claySheet.includes("{WHO_CHOICES.map((c) => (") &&
    /<PullCard\s+key=\{who\}\s+setup=\{setup\}\s+who=\{who\}/.test(claySheet));
check("... a Start sends startBody's body to its route, asks startConfirm's question, and is held by startRefusal's first reason",
  claySheet.includes("body: JSON.stringify(startBody({ setup, who, mode, size })),") && claySheet.includes("if (!window.confirm(startConfirm({ setup, who, mode, size }))) return;") &&
    claySheet.includes("const why = startRefusal({ setup, who, mode, size, quota: q, runs });") &&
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

console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
