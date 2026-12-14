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
//
// Placeholder tags only: the repo is public.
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

console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
