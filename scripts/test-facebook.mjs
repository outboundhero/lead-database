#!/usr/bin/env node
// Checks for the Facebook steps (C8): a company's general email from its own
// location's Facebook page, through AnyAPI. No database and no network: fetch
// answers from the AnyAPI stand-in (scripts/fixtures/anyapi-standin.mjs) and
// refuses every other address, the waits are recorded instead of slept, the
// clock of AnyAPI's pauses is a stand-in, and the steps run on a fake
// database that answers the memory, spend, run record, contacts and write-to
// statements. Every company, page and address is made up (the marker Zqxfb,
// .example), and so is the key.
//
//   node scripts/test-facebook.mjs
//
//   F1. the helpers (facebook.mjs): link rules, name words, the city followed
//       by its state, the rule over a search's results, the Facebook links in
//       a page's HTML, the location check for each source and each why; and
//       the review's tightening (2026-12-18): links that are no page (other
//       hosts, scripts, API versions, names too short), a name's word inside
//       another word, another business sharing a word but not the trade,
//       another town built on the city's name, a state outside the US, West
//       Virginia read as Virginia
//   F2. the adapter (anyapi.mjs) against the stand-in: the request, the price
//       caps, the Idempotency-Key, a 429 waited out with one call taken, a 409
//       then a replay, a refused link, the key refused and the balance (a 402
//       or a 429 that is a spend limit: paused, never sent again in place), no
//       source within the cap, a charge above the cap, a charged 5xx, a lost
//       send AnyAPI billed (counted when its retry is replayed), the day's
//       calls, the lost-send guard, and the key never kept anywhere
//   F3. the six columns through runRow: switched off, cap 0, no key, rows not
//       eligible, rows with no usable name, a listing link, a site link on a
//       shared site and on the company's own, the page read that found the
//       site's link preferred to a later one that found none, the search path
//       to a written address, each rejection's outcome, the shared memory
//       across clients and queries, an unknown switch read as off, and C#36's
//       instance

import { checker } from "./fixtures/test-support.mjs";
import { ANYAPI_TEST_KEY, createAnyApiStandin, madeUpWorld } from "./fixtures/anyapi-standin.mjs";
import {
  addressPlace, addressState, checkPage, cityIn, distinctive, facebookLinksIn, nameMatches, nameScore, namesCompany, namesTrade, normFb, pageKey,
  rulePick, samePhone, sharesName, stateCode, tokens,
} from "./lib/enrich/facebook.mjs";
import {
  ANYAPI_APIS, ANYAPI_PAUSE_MS, anyApiInfo, anyApiPauseNow, anyApiRateLimited, anyApiRun, idempotencyKey, isAnyApiPauseNote, resetAnyApi,
  setAnyApiDeps,
} from "./lib/enrich/anyapi.mjs";
import { FACEBOOK_ACTIONS, setFacebookDeps } from "./lib/enrich/facebook-actions.mjs";
import { setRateLimitDeps } from "./lib/enrich/http.mjs";
import { runRow } from "./lib/enrich/engine.mjs";
import { flagOn, settingsFrom } from "./lib/enrich/settings.mjs";
import { CAP_NOT_SET, CAP_REACHED } from "./lib/enrich/spend.mjs";
import { compileTemplates } from "./lib/enrich/templates.mjs";
import { originalRows, originalsMap } from "./lib/enrich/seed-originals.mjs";
import { fixtureSeedExports } from "./fixtures/clay-originals/fixtures.mjs";
import { refs } from "./lib/enrich/formula.mjs";
import { ACTIONS } from "./lib/enrich/actions.mjs";
import { FACEBOOK_COLUMN_KEYS, FACEBOOK_OUTCOMES } from "./lib/enrich/company-template-v2.mjs";

const t0 = Date.now();
const count = checker();
const { check, section } = count;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const KEY = ANYAPI_TEST_KEY;

// ── Stand-ins: the network, the clock, the waits ────────────────────────────

let standin = createAnyApiStandin({ world: madeUpWorld() });
let refused = 0;
globalThis.fetch = async (input, init = {}) => {
  const r = await standin.fetch(input, init);
  if (r) return r;
  refused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};
let NOW = Date.parse("2026-12-18T12:00:00Z");
setAnyApiDeps({ now: () => NOW });
let slept = [];
setRateLimitDeps({ sleep: async (ms) => { slept.push(ms); }, random: () => 0 });
/** A fresh stand-in (its world unless given), no pause, no waits. */
function fresh(cfg = {}) {
  standin = createAnyApiStandin({ world: madeUpWorld(), ...cfg });
  resetAnyApi();
  slept = [];
  NOW = Date.parse("2026-12-18T12:00:00Z");
}

/**
 * A database that answers the steps' statements: the shared memory, the day's AnyAPI calls (room as given) and
 * dollars, the lost-send count, the run records (the site links), a general contact with the same address, and the
 * write-to's own statements.
 */
function fakeDb({ room = 1000, lost = 0, contact = null } = {}) {
  const db = {
    memory: new Map(),
    runs: [],
    taken: 0,
    usd: [],
    writes: [],
    async query(sql, params = []) {
      if (/FROM enrich_memory/.test(sql)) {
        const hit = db.memory.get(`${params[0]}|${params[1]}`);
        return { rows: hit ? [{ ...hit, created_at: new Date("2026-12-17T09:00:00Z") }] : [] };
      }
      if (/INSERT INTO enrich_memory/.test(sql)) {
        db.memory.set(`${params[0]}|${params[1]}`, { status: params[2], value: params[3] ? JSON.parse(params[3]) : null, display: params[4], client_tag: params[7], days: params[10] });
        return { rows: [] };
      }
      if (/INSERT INTO enrich_spend_daily/.test(sql)) {
        if (params[0] === "anyapi_usd") {
          db.usd.push(Number(params[1]));
          return { rows: [{ used: db.usd.reduce((a, b) => a + b, 0) }] };
        }
        if (params[1] === "anyapi_calls" && db.taken < Math.min(Number(params[0]), room)) {
          db.taken++;
          return { rows: [{ used: db.taken }] };
        }
        return { rows: [] };
      }
      if (/count\(\*\)::int AS n FROM enrich_cell_runs/.test(sql)) return { rows: [{ n: lost }] };
      if (/request -> 'pages' -> 'facebook'/.test(sql)) {
        // As the statement orders them: a read that found links first, then the newest (the last pushed).
        const mine = db.runs.filter((x) => x.row_id === params[0] && params[1].includes(x.column_key) && Array.isArray(x.request?.pages?.facebook));
        const r = [...mine].reverse().sort((a, b) => Number(b.request.pages.facebook.length > 0) - Number(a.request.pages.facebook.length > 0))[0];
        return { rows: r ? [{ column_key: r.column_key, links: r.request.pages.facebook }] : [] };
      }
      if (/FROM enrich_contacts/.test(sql)) return { rows: [contact ? contact(params) : { own: false, other: null }] };
      if (/SELECT id FROM enrich_tables/.test(sql)) return { rows: [{ id: "00000000-0000-4000-8000-00000000c8c8" }] };
      if (/INSERT INTO enrich_sources/.test(sql)) return { rows: [{ id: "00000000-0000-4000-8000-0000000005c8" }] };
      if (/jsonb_to_recordset\(\$3::jsonb\) AS x\(row_key text, search text, cells jsonb\)/.test(sql)) {
        const payload = JSON.parse(params[2]);
        db.writes.push(...payload);
        const ids = payload.map((_, i) => String(900 + db.writes.length - payload.length + i));
        return { rows: [{ inserted: ids, existing: ids, cells: 0, sourced: 1 }] };
      }
      return { rows: [] };
    },
  };
  return db;
}

/** Settings: company pulls and the Facebook switch on for these clients (unless off), the AnyAPI cap as given. */
function settings({ tags = ["FBTEST_A"], on = true, cap = 1000, listed = tags } = {}) {
  return settingsFrom([
    { key: "company_pipeline", value: { enabled: true, tags } },
    { key: "facebook_emails", value: { enabled: on, tags: listed } },
    { key: "spend_caps", value: { vendor_calls_per_day: { anyapi: cap } } },
  ]);
}

// ── F1. The helpers ─────────────────────────────────────────────────────────
section("F1. The helpers (facebook.mjs)");
const fb = (slug) => `https://www.facebook.com/${slug}/`;
const n1 = normFb("https://m.facebook.com/zqxfb.shine.northfield/posts/123456789");
const n2 = normFb("web.facebook.com/pg/zqxfb.shine.northfield/about/");
const n3 = normFb("https://www.facebook.com/pages/Zqxfb-Shine/123456789012");
const n4 = normFb("https://www.facebook.com/profile.php?id=100012345678&sk=about");
const n5 = normFb("https://www.facebook.com/Zqxfb-Shine-Cleaning-123456789012/");
check("pages: a name (www., m. and web. hosts, a post or section under it), /pg/, /pages/<name>/<id>, profile.php?id and a name ending in its number",
  same(n1.keys, ["slug:zqxfb.shine.northfield"]) && n1.canonical === fb("zqxfb.shine.northfield") && same(n2.keys, n1.keys) &&
    same(n3.keys, ["id:123456789012"]) && n3.canonical === "https://www.facebook.com/pages/Zqxfb-Shine/123456789012/" &&
    same(n4.keys, ["id:100012345678"]) && n4.canonical === "https://www.facebook.com/profile.php?id=100012345678" &&
    same(n5.keys, ["slug:zqxfb-shine-cleaning-123456789012", "id:123456789012"]) && pageKey(n5) === "id:123456789012" && pageKey(n1) === "slug:zqxfb.shine.northfield",
  JSON.stringify([n1, n2, n3, n4, n5]));
const skips = [
  "https://www.facebook.com/sharer/sharer.php?u=x", "https://www.facebook.com/share/abc123/", "https://www.facebook.com/groups/zqxfbgroup/",
  "https://www.facebook.com/events/123456789/", "https://www.facebook.com/photo.php?fbid=1", "https://www.facebook.com/watch/?v=1",
  "https://www.facebook.com/login/", "https://www.facebook.com/search/top?q=x", "https://www.facebook.com/marketplace/item/1",
  "https://www.facebook.com/hashtag/clean", "https://fb.me/zqxfb", "https://l.facebook.com/l.php?u=https%3A%2F%2Fx.example", "https://www.facebook.com/",
  "https://listings.example/biz/zqxfb", "N/A", "", "https://www.facebook.com/%%FACEBOOK%%",
].map((u) => normFb(u));
check("never pages: share links, groups, events, photos, watch, login, search, marketplace, hashtags, fb.me, l.facebook.com redirects, the home page, other sites, N/A, a template's placeholder",
  skips.every((x) => "skip" in x), JSON.stringify(skips.filter((x) => !("skip" in x))));
check("name words: legal and generic words left out, initials joined, & read as and",
  same(tokens("D.R. Zqxfb & Sons, LLC"), ["dr", "zqxfb", "sons"]) && same(tokens("G & B Cleaning Inc"), ["gb", "cleaning"]) &&
    same(distinctive("Zqxfb Shine Cleaning Services"), ["zqxfb", "shine"]) && same(distinctive("Cleaning Services"), ["cleaning", "services"]));
check("the name check: 60% of the distinctive words, words written together counted; a brand's page against a name that carries its place",
  nameMatches("Zqxfb Shine Cleaning", "Zqxfb Shine Cleaning - Northfield, IL | Facebook") && nameMatches("Zqxfb Shine Cleaning", "ZqxfbShine") &&
    nameScore("Zqxfb of Northfield", "Zqxfb | Facebook") === 0.5 && !nameMatches("Zqxfb of Northfield", "Zqxfb | Facebook") &&
    nameMatches("Zqxfb Shine of Northfield", "Zqxfb Shine | Facebook") && sharesName("Zqxfb Shine Cleaning", "Zqxfb Bakery") && !sharesName("Zqxfb Shine Cleaning", "Unrelated Bakery"));
check("the city followed by its state: 'Springfield, IL' counts; 'Springfield Ave' and 'Springfield, MO' do not; Saint/St, Fort/Ft; a two-word city written as one",
  cityIn("Springfield", "Shine - Springfield, IL | Facebook", "IL") && cityIn("Springfield", "Springfield, Illinois", "IL") &&
    !cityIn("Springfield", "100 Springfield Ave, Peoria, IL", "IL") && !cityIn("Springfield", "Shine - Springfield, MO", "IL") &&
    cityIn("Saint Paul", "Shine in St. Paul, MN", "MN") && cityIn("Fort Wayne", "Ft Wayne, Indiana", "IN") && cityIn("De Soto", "DeSoto, TX 75115", "TX") &&
    stateCode("texas") === "TX" && stateCode("tx.") === "TX" && stateCode("Nowhere") === null);
check("an address's state and place: the code before a ZIP or at the end, else a full state name; 'in' and 'or' in lower case never",
  addressState("100 Oak St, Shelbyville, IL 62565") === "IL" && addressState("9 Elm Rd, Dover, DE") === "DE" && addressState("12 Main St, Springfield, Missouri 65801") === "MO" &&
    addressState("Suite 4 in the mall or nearby") === null && addressPlace("100 Oak St, Shelbyville, IL 62565") === "Shelbyville, IL" && addressPlace("no place here") === null);
check("phones match on their last 10 digits", samePhone("+1 (217) 555-0142", "217.555.0142") && !samePhone("555-0142", "555-0142") && !samePhone("", ""));

const world = madeUpWorld();
const ctxA = { company: "Zqxfb Shine Cleaning", city: "Northfield", state: "IL" };
const resultsA = world.searches["zqxfb shine cleaning northfield il facebook"].map((r, i) => ({ position: i + 1, ...r }));
const pickA = rulePick({ ...ctxA, results: resultsA });
check("the rule over the results: the first page that names the company and 'Northfield, IL' (result 3), never the brand page nor another city's",
  pickA.url === fb("zqxfb.shine.northfield") && "position" in pickA && pickA.position === 3 && /^Search result 3 of 6: its title names the company and 'Northfield, IL'$/.test(pickA.why),
  JSON.stringify(pickA));
const noPick = rulePick({ company: "Zqxfb Harbor Janitorial", city: "Eastport", state: "IL", results: world.searches["zqxfb harbor janitorial eastport il facebook"] });
check("... none passing: no page, the why counting what it saw",
  noPick.url === null && noPick.why === "2 Facebook links in the results: 2 name the company but not 'Eastport, IL'", noPick.why);
const repeated = rulePick({
  ...ctxA,
  results: [
    { position: 1, title: "Zqxfb Shine Cleaning | Facebook", link: fb("zqxfb.shine.northfield"), snippet: "Welcome." },
    { position: 2, title: "Zqxfb Shine Cleaning - Northfield, IL", link: `${fb("zqxfb.shine.northfield")}posts/1`, snippet: "" },
    { position: 3, title: "Share", link: "https://www.facebook.com/sharer/sharer.php?u=x", snippet: "" },
  ],
});
check("... a page already seen in an earlier result is not looked at again; a share link is not a page",
  repeated.url === null && repeated.why === "2 Facebook links in the results: 1 names the company but not 'Northfield, IL', 1 is not a page", repeated.why);
check("... no results, and results with no Facebook link",
  rulePick({ ...ctxA, results: [] }).why === "The search found nothing" &&
    rulePick({ ...ctxA, results: [{ position: 1, title: "x", link: "https://listings.example/a", snippet: "" }] }).why === "No Facebook page in the 1 search result");

const links = facebookLinksIn(`<a href="https://www.facebook.com/sharer/sharer.php?u=x">Share</a>
  <a href="https://www.facebook.com/groups/zqxfbgroup/">Group</a><a href="//www.facebook.com/zqxfb.shine.northfield/posts/9">Post</a>
  <a href="https://m.facebook.com/zqxfb.shine.northfield">Again</a><script>{"fb":"https:\\/\\/www.facebook.com\\/zqxfb.other.page"}</script>
  ${Array.from({ length: 8 }, (_, i) => `<a href="https://www.facebook.com/zqxfb.extra${i}">x</a>`).join("")}`);
check("the Facebook links in a page's HTML: share and group links dropped, a post read as its page, each page once, at most 5",
  links.length === 5 && links[0] === fb("zqxfb.shine.northfield") && links.every((l) => /^https:\/\/www\.facebook\.com\//.test(l)) && new Set(links).size === 5,
  JSON.stringify(links));

const page = (source, extra = {}) => ({ url: fb("zqxfb.shine.northfield"), source, ...extra });
const good = { found: true, title: "Zqxfb Shine Cleaning - Northfield", email: "HELLO@zqxfb-shine.example", phone: "(217) 555-0142", address: "100 Main St, Northfield, IL 60093" };
const verdict = (pg, contact, phone = "") => checkPage({ ...ctxA, phone, page: pg, contact });
check("the location check: no page, not found, refused, no email",
  verdict({ url: null, why: "No result" }, null).verdict === "no_page" && verdict(page("search"), { found: false }).why === "Facebook has no such page (no charge)" &&
    verdict(page("search"), { found: false, refused: true }).why === "AnyAPI refused the link: not a business page (no charge)" &&
    verdict(page("search"), { ...good, email: "" }).verdict === "no_email" && verdict(page("search"), { ...good, email: "j***@x.example" }).verdict === "no_email");
const ok = verdict(page("search"), good);
check("... a search's page that names the company and its place: the address, lower case", ok.verdict === "email" && "email" in ok && ok.email === "hello@zqxfb-shine.example", JSON.stringify(ok));
const otherBiz = verdict(page("search"), { ...good, title: "Unrelated Bakery" });
const otherBizListing = verdict(page("listing"), { ...good, title: "Zqxfb Bakery" });
check("... not this business: a search's page must name the company (60%); a listing's need only share a word; a matching phone passes",
  otherBiz.verdict === "rejected" && otherBiz.why === "The page's name ('Unrelated Bakery') does not name the company ('Zqxfb Shine Cleaning')" &&
    otherBizListing.verdict === "email" && verdict(page("search"), { ...good, title: "Unrelated Bakery" }, "217-555-0142").verdict === "email",
  JSON.stringify({ otherBiz, otherBizListing }));
const elsewhere = verdict(page("search"), { ...good, address: "9 Elm St, Southfield, IL 60094" });
const listingElsewhere = verdict(page("listing"), { ...good, address: "9 Elm St, Southfield, IL 60094" });
const listingOtherState = verdict(page("redirect"), { ...good, address: "9 Elm St, Northfield, MN 55057" });
check("... another place's page: a search's page whose address and title don't name 'Northfield, IL'; a listing's only for another state; no address passes",
  elsewhere.verdict === "rejected" && elsewhere.why === "The page's address is in Southfield, IL, not Northfield, IL: another location's page" &&
    listingElsewhere.verdict === "email" && listingOtherState.verdict === "rejected" && listingOtherState.why === "The page's address is in MN, not Northfield, IL" &&
    verdict(page("search"), { ...good, address: "" }).verdict === "email" && verdict(page("search"), { ...good, address: "9 Elm St, Southfield, IL" }, "2175550142").verdict === "email",
  JSON.stringify({ elsewhere, listingElsewhere, listingOtherState }));

// The review's tightening (2026-12-18). Links that are no page: other hosts, scripts, API versions, names too short.
const notPages = [
  "http://www.facebook.com/share.php?u=https%3A%2F%2Fzqxfb.example%2F", "http://www.facebook.com/2008/fbml",
  "https://www.facebook.com/v2.12/plugins/page.php?href=https%3A%2F%2Fwww.facebook.com%2Fzqxfb.shine", "https://www.facebook.com/about/privacy",
  "https://www.facebook.com/policy.php", "https://developers.facebook.com/docs/plugins/like-button", "https://graph.facebook.com/v2.8/zqxfb.shine",
  "https://business.facebook.com/zqxfb.shine.northfield", "https://www.facebook.com/settings", "https://www.facebook.com/messages/t/1",
  "https://www.facebook.com/home", "https://www.facebook.com/12345", "https://www.facebook.com/zqx",
].map((u) => [u, normFb(u)]);
check("never pages: share.php, the xmlns:fb namespace (2008/fbml), an API version, about, policy.php, developers. and graph. and business. hosts, settings, messages, a name under 5 characters, a number under 6 digits",
  notPages.every(([, x]) => "skip" in x), JSON.stringify(notPages.filter(([, x]) => !("skip" in x))));
const mbasic = normFb("https://mbasic.facebook.com/zqxfb.shine.northfield");
const fiveChars = normFb("https://www.facebook.com/zqxfb");
check("... still pages: the mbasic. host, a name of 5 characters, a page's number of 6 digits or more",
  "keys" in mbasic && mbasic.canonical === fb("zqxfb.shine.northfield") && "keys" in fiveChars && same(fiveChars.keys, ["slug:zqxfb"]) &&
    same(/** @type {any} */ (normFb("https://www.facebook.com/123456789")).keys, ["slug:123456789", "id:123456789"]),
  JSON.stringify({ mbasic, fiveChars }));
const namespaceOnly = facebookLinksIn(`<html xmlns:fb="http://www.facebook.com/2008/fbml"><head></head><body>
  <a href="http://www.facebook.com/share.php?u=https://zqxfb-shine.example/">Share</a>
  <script src="https://connect.facebook.net/en_US/sdk.js"></script><div class="fb-page" data-href="https://www.facebook.com/v2.12/plugins/page.php"></div></body></html>`);
check("... so a page whose only Facebook text is the namespace, a share button and the page plugin holds no page link (the search is not skipped for it)",
  same(namespaceOnly, []), JSON.stringify(namespaceOnly));

// A name's words: never inside another word of a longer text; a business sharing a word, not the trade, is another one.
check("a name's word inside another word of a longer text does not count ('rose' in 'Primrose Zqxfb Florist'); where a word written together starts or goes on with the name's words it does ('ZqxfbShine Cleaning'), and anywhere in a link's name written as one word",
  nameScore("Rose Cleaning", "Primrose Zqxfb Florist of Springfield") === 0 && nameScore("Zqxfb Rose", "Zqxfb Primrose Bakery") === 0.5 &&
    nameMatches("Zqxfb Shine Cleaning", "ZqxfbShine Cleaning - Northfield, IL | Facebook") && nameMatches("Zqxfb Shine", "ShineZqxfb | Facebook") &&
    nameMatches("Zqxfbshine Cleaning", "Zqxfb Shine Cleaning") && !sharesName("Rose Cleaning", "Primrose Zqxfb Florist") && sharesName("Zqxfb Shine", "springfieldzqxfb"),
  JSON.stringify([nameScore("Rose Cleaning", "Primrose Zqxfb Florist of Springfield"), nameScore("Zqxfb Shine Cleaning", "ZqxfbShine Cleaning - Northfield, IL | Facebook")]));
const otherBusinesses = [
  ["Johnson Plumbing", "Johnson Roofing"], ["Springfield Plumbing", "Springfield Roofing & Gutters - Springfield, IL | Facebook"],
  ["Rose Cleaning", "Primrose Zqxfb Florist of Springfield"], ["Star Cleaning Services", "Starzqxfb Coffee - Springfield, IL"], ["Elite Cleaning", "Elite Fitness Springfield"],
];
check("another business sharing a word: Johnson Roofing, Springfield Roofing & Gutters, Primrose Zqxfb Florist, Starzqxfb Coffee and Elite Fitness never name Johnson Plumbing, Springfield Plumbing, Rose Cleaning, Star Cleaning Services or Elite Cleaning",
  otherBusinesses.every(([c, t]) => !namesCompany(c, t, "")), JSON.stringify(otherBusinesses.filter(([c, t]) => namesCompany(c, t, ""))));
check("... the trade word (or one of its family) in the page's name or its link's name: the right business still names it",
  namesCompany("Johnson Plumbing", "Johnson Plumbing & Heating - Springfield, IL | Facebook") && namesCompany("Johnson Plumbing", "Johnson | Facebook", "johnsonplumbing") &&
    namesCompany("Zqxfb Cleaners", "Zqxfb Cleaning Services") && namesCompany("Zqxfb Movers", "Zqxfb Moving Co") && namesCompany("Zqxfb Dental", "Zqxfb Dentistry") &&
    namesCompany("Zqxfb Maple Maids", "Zqxfb Maple Maids - Lakeview") && namesTrade("Zqxfb Official Page", "Zqxfb") && !namesTrade("Zqxfb Plumbing", "Zqxfb Shine", "zqxfb.shine"),
  "");
check("... words that only say how a business is set up are no trade: Zqxfb Services LLC, Zqxfb Group, Zqxfb Enterprises Inc, Zqxfb Solutions and Zqxfb & Associates still name their own pages",
  namesCompany("Zqxfb Services LLC", "Zqxfb Cleaning Co. - Springfield, IL") && namesCompany("Zqxfb Group", "Zqxfb Realty - Springfield, IL") &&
    namesCompany("Zqxfb Enterprises Inc", "Zqxfb Cleaning - Springfield, IL") && namesCompany("Zqxfb Solutions", "Zqxfb Janitorial | Springfield, IL") &&
    namesCompany("Zqxfb & Associates", "Zqxfb Law Office - Springfield, IL") && namesCompany("Zqxfb Commercial Cleaning", "Zqxfb Cleaning - Springfield, IL") &&
    !namesCompany("Zqxfb Commercial Cleaning", "Zqxfb Commercial Roofing - Springfield, IL") &&
    rulePick({ company: "Zqxfb Services LLC", city: "Springfield", state: "IL", results: [
      { position: 1, title: "Zqxfb Cleaning Co. - Springfield, IL | Facebook", link: fb("zqxfb.cleaning.co"), snippet: "Springfield, IL." },
    ] }).url === fb("zqxfb.cleaning.co"),
  "");
const roofer = { position: 1, title: "Springfield Roofing & Gutters - Springfield, IL | Facebook", link: fb("springfieldroofing.zqxfb"), snippet: "Roofs and gutters in Springfield, IL." };
const plumber = { position: 2, title: "Springfield Plumbing Co. | Facebook", link: fb("springfieldplumbing.zqxfb"), snippet: "Springfield Plumbing Co., Springfield, IL. Plumbing since 1990." };
const plumberPick = rulePick({ company: "Springfield Plumbing", city: "Springfield", state: "IL", results: [roofer, plumber] });
const rooferPage = checkPage({
  company: "Springfield Plumbing", city: "Springfield", state: "IL", phone: "", page: { url: roofer.link, source: "search" },
  contact: { found: true, title: "Springfield Roofing & Gutters", email: "office@springfieldroofing.example", address: "800 Elm St, Springfield, IL 62701" },
});
check("... the rule passes over the roofer (result 1) for the plumber (result 2); the roofer's page, read, is rejected as not naming the company",
  plumberPick.url === fb("springfieldplumbing.zqxfb") && rooferPage.verdict === "rejected" && /does not name the company \('Springfield Plumbing'\)/.test(rooferPage.why),
  JSON.stringify({ plumberPick, rooferPage }));

// Another town built on the city's name; a state outside the US; West Virginia.
check("another town built on the city's name never counts: West Springfield, MA; South Portland, ME; North Las Vegas, NV; New Brunswick, NJ",
  !cityIn("Springfield", "Zqxfb Cleaning - West Springfield, MA", "MA") && !cityIn("Portland", "9 Elm St, South Portland, ME 04106", "ME") &&
    !cityIn("Las Vegas", "North Las Vegas, NV 89030", "NV") && !cityIn("Brunswick", "New Brunswick, NJ", "NJ") && !cityIn("Vernon", "Mt. Vernon, WA", "WA"));
check("... a row whose city starts with that word, and a street's direction before the city's own part of the text, do",
  cityIn("West Springfield", "Zqxfb Cleaning - West Springfield, MA", "MA") && cityIn("New Brunswick", "Zqxfb Cleaning, New Brunswick, NJ", "NJ") &&
    cityIn("South Portland", "9 Elm St, South Portland, ME 04106", "ME") && cityIn("Springfield", "100 Main St S, Springfield, IL 62701", "IL") &&
    cityIn("Springfield", "Zqxfb Cleaning West - Springfield, IL", "IL") && cityIn("Springfield", "Springfield, MA", "MA"));
const westPage = { position: 1, title: "Zqxfb Cleaning - West Springfield, MA | Facebook", link: fb("zqxfb.cleaning.westspringfield"), snippet: "Zqxfb Cleaning, West Springfield, MA." };
const ownPage = { position: 2, title: "Zqxfb Cleaning - Springfield, MA | Facebook", link: fb("zqxfb.cleaning.springfield"), snippet: "Zqxfb Cleaning, Springfield, MA." };
const springPick = rulePick({ company: "Zqxfb Cleaning", city: "Springfield", state: "MA", results: [westPage, ownPage] });
const westRead = checkPage({
  company: "Zqxfb Cleaning", city: "Springfield", state: "MA", phone: "", page: { url: westPage.link, source: "search" },
  contact: { found: true, title: "Zqxfb Cleaning - West Springfield", email: "westspringfield@zqxfb-cleaning.example", address: "100 Elm St, West Springfield, MA 01089" },
});
check("... the rule takes Springfield's page (result 2), not West Springfield's (result 1); West Springfield's page, read, is another location's",
  springPick.url === fb("zqxfb.cleaning.springfield") && westRead.verdict === "rejected" && /another location's page/.test(westRead.why),
  JSON.stringify({ springPick, westRead }));
check("a state outside the US is matched as written: Vancouver, BC is not Vancouver, WA; London, ON is not a London Rd in Sarnia, ON",
  !cityIn("Vancouver", "Zqxfb Plumbing - Vancouver, WA | Facebook", "BC") && cityIn("Vancouver", "Zqxfb Plumbing - Vancouver, BC | Facebook", "BC") &&
    !cityIn("London", "123 London Rd, Sarnia, ON", "ON") && cityIn("London", "45 King St, London, ON N6A 1A1", "ON") &&
    rulePick({ company: "Zqxfb Plumbing", city: "Vancouver", state: "BC", results: [
      { position: 1, title: "Zqxfb Plumbing - Vancouver, WA | Facebook", link: fb("zqxfb.plumbing.wa"), snippet: "Vancouver, WA." },
      { position: 2, title: "Zqxfb Plumbing - Vancouver, BC | Facebook", link: fb("zqxfb.plumbing.bc"), snippet: "Vancouver, BC." },
    ] }).url === fb("zqxfb.plumbing.bc"));
check("... a Canadian province or territory or an Australian state is also matched as its name, both ways: a BC row takes 'Vancouver, British Columbia' and still never 'Vancouver, WA'",
  cityIn("Vancouver", "Zqxfb Plumbing | Vancouver, British Columbia", "BC") && cityIn("Vancouver", "Zqxfb Plumbing | Vancouver, BC", "British Columbia") &&
    !cityIn("Vancouver", "Zqxfb Plumbing | Vancouver, Washington", "BC") && cityIn("Montreal", "Zqxfb Nettoyage, Montréal, Québec", "QC") &&
    cityIn("Sydney", "Zqxfb Cleaning - Sydney, New South Wales", "NSW") && !cityIn("Sydney", "Zqxfb Cleaning - Sydney, Nova Scotia", "NSW") &&
    rulePick({ company: "Zqxfb Plumbing", city: "Vancouver", state: "BC", results: [
      { position: 1, title: "Zqxfb Plumbing - Vancouver, WA | Facebook", link: fb("zqxfb.plumbing.wa"), snippet: "Vancouver, WA." },
      { position: 2, title: "Zqxfb Plumbing | Facebook", link: fb("zqxfb.plumbing.bc"), snippet: "Zqxfb Plumbing, Vancouver, British Columbia. 120 likes." },
    ] }).url === fb("zqxfb.plumbing.bc"),
  "");
const wvOwn = checkPage({
  company: "Zqxfb Shine Cleaning", city: "Charleston", state: "WV", phone: "", page: { url: fb("zqxfb.shine.charleston"), source: "listing" },
  contact: { found: true, title: "Zqxfb Shine Cleaning", email: "hi@zqxfb-shine.example", address: "123 Main St, Charleston, West Virginia 25301" },
});
const vaRow = checkPage({
  company: "Zqxfb Shine Cleaning", city: "Richmond", state: "VA", phone: "", page: { url: fb("zqxfb.shine.charleston"), source: "listing" },
  contact: { found: true, title: "Zqxfb Shine Cleaning", email: "hi@zqxfb-shine.example", address: "123 Main St, Charleston, West Virginia 25301" },
});
check("West Virginia is WV, never VA, either way: a WV row's own page spelling it out passes; a VA row's page in West Virginia is another state's",
  addressState("123 Main St, Charleston, West Virginia 25301") === "WV" && addressState("900 E Main St, Richmond, Virginia 23219") === "VA" &&
    wvOwn.verdict === "email" && vaRow.verdict === "rejected" && vaRow.why === "The page's address is in WV, not Richmond, VA",
  JSON.stringify({ wvOwn, vaRow }));

// ── F2. The adapter against the stand-in ────────────────────────────────────
section("F2. The adapter (anyapi.mjs) against the stand-in");
const ENV = { ANYAPI_API_KEY: KEY };
const run = (which, body, { db = fakeDb(), s = settings(), env = ENV } = {}) => anyApiRun({ env, db, settings: s }, which, body);
fresh();
const q = { query: "Zqxfb Shine Cleaning Northfield IL facebook" };
const db1 = fakeDb();
const a1 = await run("search", q, { db: db1 });
const sent1 = standin.state.requests[0];
check("a search: POST to /v1/run/google.search with max_cost_usd 0.0009, the body as given, the key as a Bearer header, JSON both ways and an Idempotency-Key",
  "ok" in a1 && sent1.api === "google.search" && sent1.maxCost === "0.0009" && same(sent1.body, q) && sent1.headers["content-type"] === "application/json" &&
    sent1.headers.accept === "application/json" && sent1.idem === idempotencyKey("google.search", 0.0009, q) && /^ohfb1-[0-9a-f]{40}$/.test(sent1.idem) &&
    ANYAPI_APIS.search.maxCostUsd === 0.0009 && ANYAPI_APIS.page.maxCostUsd === 0.0012,
  JSON.stringify(sent1));
check("... one of the day's calls taken, what AnyAPI charged added to anyapi_usd, the run record with the request and the answer's cost and lane",
  db1.taken === 1 && same(db1.usd, [0.00044]) && "ok" in a1 && a1.run.request.max_cost_usd === 0.0009 && a1.run.request.idempotency_key === sent1.idem &&
    a1.run.response.cost_usd === 0.00044 && a1.run.response.lane === "Search Lane A" && a1.run.http_status === 200,
  JSON.stringify({ taken: db1.taken, usd: db1.usd, run: "ok" in a1 ? a1.run.request : a1 }));
const a1b = await run("search", q);
check("the same request again: the same Idempotency-Key, answered as a replay and not billed again",
  standin.state.requests[1].idem === sent1.idem && "ok" in a1b && a1b.replayed === true && standin.state.billed === 0.00044 && a1b.run.response.cost_usd === 0,
  JSON.stringify({ billed: standin.state.billed }));
const p1 = await run("page", { page: fb("zqxfb.shine.northfield") });
const p2 = await run("page", { page: fb("zqxfb.maple.lakeview") });
check("a page read: /v1/run/facebook.page_contact with max_cost_usd 0.0012; another page, another Idempotency-Key",
  "ok" in p1 && "ok" in p2 && standin.sent("facebook.page_contact")[0].maxCost === "0.0012" &&
    standin.sent("facebook.page_contact")[0].idem !== standin.sent("facebook.page_contact")[1].idem);

fresh({ faults: [{ api: "search", nth: 1, status: 429, retryAfter: 2 }] });
const db429 = fakeDb();
const r429 = await run("search", q, { db: db429 });
check("a 429 lane_capacity_full is waited out in place (its Retry-After) and sent again, with one of the day's calls taken",
  "ok" in r429 && standin.state.calls.search === 2 && db429.taken === 1 && same(slept, [2000]) && r429.run.response.rate_limited?.retries === 1 &&
    anyApiRateLimited({ status: 429, json: { code: "rate_limited" } }) && !anyApiRateLimited({ status: 429, json: { error: "insufficient balance" } }),
  JSON.stringify({ calls: standin.state.calls, taken: db429.taken, slept }));

fresh({ faults: [{ api: "page", nth: 1, status: 409 }] });
const r409 = await run("page", { page: fb("zqxfb.shine.northfield") });
const r409b = await run("page", { page: fb("zqxfb.shine.northfield") });
check("a 409 (the same request still running) is an error the row tries again; the retry, with the same key, is replayed and billed once",
  "cell" in r409 && r409.cell.status === "error" && r409.cell.retryable === true && "ok" in r409b && r409b.replayed === true && standin.state.billed === 0.0008 &&
    standin.state.requests[0].idem === standin.state.requests[1].idem,
  JSON.stringify({ r409, billed: standin.state.billed }));

fresh();
const rRef = await run("page", { page: fb("zqxfb.place.page") });
check("a 400 provider_rejected_request on a page: refused, kept (no charge)", "refused" in rRef && rRef.code === "provider_rejected_request" && standin.state.billed === 0);
const rSearch400 = await (async () => {
  standin.fault({ api: "search", nth: 1, status: 400, code: "bad_request" });
  return run("search", q);
})();
check("... a 400 on a search: an error, not tried again", "cell" in rSearch400 && rSearch400.cell.status === "error" && rSearch400.cell.retryable === false, JSON.stringify(rSearch400));

fresh({ faults: [{ api: "search", nth: 1, status: 401, echoKey: true }] });
const r401 = await run("search", q);
const r401b = await run("page", { page: fb("zqxfb.shine.northfield") });
check("a 401: the cell waits, every AnyAPI call paused 60 minutes; the next call (either API) waits with no request",
  "cell" in r401 && r401.cell.status === "needs_key" && /^AnyAPI calls are paused until 13:00 UTC: AnyAPI refused ANYAPI_API_KEY \(HTTP 401 unauthorized\)$/.test(r401.cell.note ?? "") &&
    "cell" in r401b && isAnyApiPauseNote(r401b.cell.note) && standin.state.requests.length === 1 && anyApiInfo().paused?.apis === "all",
  JSON.stringify({ r401, r401b, info: anyApiInfo() }));
check("... the key appears nowhere: not in the note, the error or the run record", !JSON.stringify(r401).includes(KEY) && JSON.stringify(r401).includes("[key]"), JSON.stringify(r401).slice(0, 300));
NOW += ANYAPI_PAUSE_MS.key + 1000;
const probeDb = fakeDb();
const [probe, held] = await Promise.all([run("search", q, { db: probeDb }), run("search", { query: "zqxfb other" }, { db: probeDb })]);
check("the pause over: one call tries again while the others wait; its answer lifts the pause",
  "ok" in probe && "cell" in held && isAnyApiPauseNote(held.cell.note) && standin.state.requests.length === 2 && anyApiPauseNow() === null,
  JSON.stringify({ probe: "ok" in probe, held, sent: standin.state.requests.length }));

fresh({ faults: [{ api: "page", nth: 1, status: 402, code: "insufficient_balance" }] });
const r402 = await run("page", { page: fb("zqxfb.shine.northfield") });
check("a 402 (the balance or the key's limit): paused until the next UTC day, no second request",
  "cell" in r402 && /^AnyAPI calls are paused until 00:00 UTC: the balance or the key's spend limit is used up \(HTTP 402 insufficient_balance\)$/.test(r402.cell.note ?? "") &&
    "cell" in (await run("search", q)) && standin.state.requests.length === 1,
  JSON.stringify(r402));

fresh({
  faults: [
    { api: "page", nth: 1, status: 429, code: "spend_limit_reached", message: "This API key has reached its daily spend limit" },
    { api: "search", nth: 1, status: 429, code: "quota_exceeded", message: "Monthly quota exceeded for this key" },
  ],
});
const bill429 = await run("page", { page: fb("zqxfb.shine.northfield") });
const after429 = await run("search", q);
check("a 429 that is a spend limit, not a rate limit: never waited out in place; every AnyAPI call paused until the next UTC day as for a 402 (HTTP 429 in its why); the next call sends nothing",
  "cell" in bill429 && bill429.cell.status === "needs_key" &&
    /^AnyAPI calls are paused until 00:00 UTC: the balance or the key's spend limit is used up \(HTTP 429 spend_limit_reached\)$/.test(bill429.cell.note ?? "") &&
    same(slept, []) && "cell" in after429 && isAnyApiPauseNote(after429.cell.note) && standin.state.requests.length === 1 && anyApiPauseNow()?.kind === "balance",
  JSON.stringify({ bill429, after429, pause: anyApiPauseNow() }));
NOW = Date.parse("2026-12-19T00:00:30Z");
const probe429 = await run("search", q);
check("... the next day's first call meets a quota 429: paused again until the day after, never lifted",
  "cell" in probe429 && /^AnyAPI calls are paused until 00:00 UTC: .*\(HTTP 429 quota_exceeded\)$/.test(probe429.cell.note ?? "") &&
    standin.state.requests.length === 2 && anyApiPauseNow()?.until === Date.parse("2026-12-20T00:00:00Z") && same(slept, []),
  JSON.stringify({ probe429, pause: anyApiPauseNow() }));

fresh({ prices: { page: 0.00248 } });
const rDear = await run("page", { page: fb("zqxfb.shine.northfield") });
const rSearchMeanwhile = await run("search", q);
check("no source within the cap (a page lane at $2.48 per 1,000): refused for free, the page reads paused 15 minutes, the searches not",
  "cell" in rDear && /^AnyAPI calls are paused until 12:15 UTC \(facebook\.page_contact\): no AnyAPI source within \$0\.0012 right now \(no charge\)$/.test(rDear.cell.note ?? "") &&
    "ok" in rSearchMeanwhile && standin.state.billed === 0.00044,
  JSON.stringify({ rDear, billed: standin.state.billed }));

fresh({ faults: [{ api: "page", nth: 1, costUsd: 0.012 }] });
const dbOver = fakeDb();
const rOver = await run("page", { page: fb("zqxfb.shine.northfield") }, { db: dbOver });
check("a charge above the cap (the cap not applied): the answer is used, the dollars counted, and every AnyAPI call paused until the next UTC day",
  "ok" in rOver && same(dbOver.usd, [0.012]) && anyApiPauseNow()?.kind === "over_cap" && /max_cost_usd was not applied/.test(anyApiInfo().paused?.why ?? "") &&
    "cell" in (await run("search", q)) && standin.state.requests.length === 1,
  JSON.stringify(anyApiInfo()));

fresh({ faults: [{ api: "page", nth: 1, status: 502, payment: { settlementState: "charged_undelivered", amountUsd: 0.0008 } }, { api: "search", nth: 1, status: 502 }] });
const db502 = fakeDb();
const r502 = await run("page", { page: fb("zqxfb.shine.northfield") }, { db: db502 });
const r502b = await run("page", { page: fb("zqxfb.shine.northfield") }, { db: db502 });
const r502s = await run("search", q, { db: db502 });
check("a 502 charged_undelivered: an error the row tries again, its amount counted; the retry (same key) is replayed, not billed again; a 502 with no payment word counts nothing",
  "cell" in r502 && r502.cell.retryable === true && /charged \$0\.0008/.test(r502.cell.note ?? "") && "ok" in r502b && r502b.replayed === true &&
    same(db502.usd, [0.0008]) && "cell" in r502s && r502s.cell.retryable === true && standin.state.billed === 0.0008,
  JSON.stringify({ r502, usd: db502.usd }));

fresh({ faults: [{ api: "search", nth: 1, drop: true }, { api: "search", nth: 2, timeout: true }] });
const rDrop = await run("search", q);
const rTimeout = await run("search", q);
check("no answer (a reset, a timeout): an error the row tries again, with no HTTP status (the lost-send guard counts it)",
  "cell" in rDrop && rDrop.cell.status === "error" && rDrop.cell.retryable === true && rDrop.cell.run.http_status === null && "cell" in rTimeout && rTimeout.cell.run.http_status === null,
  JSON.stringify({ rDrop, rTimeout }));
const guarded = await FACEBOOK_ACTIONS.anyapi_google_search.run({
  inputs: { query: q.query, company: "Zqxfb Shine Cleaning" }, env: ENV, db: fakeDb({ lost: 2 }), settings: settings(), row: { id: 7 }, column: { key: "facebook_search" },
});
check("... and after 2 such sends the cell is not sent again until a person re-runs it", guarded.status === "error" && /Sent 2 times with no answer/.test(guarded.note ?? "") && standin.state.requests.length === 2);

fresh({ faults: [{ api: "page", nth: 1, timeout: true, ran: true }] });
const pageIn = { page: fb("zqxfb.shine.northfield") };
const lostDb = fakeDb();
const lostRun = await run("page", pageIn, { db: lostDb });
const retryDb = fakeDb({ lost: 1 });
const replayCell = await FACEBOOK_ACTIONS.anyapi_page_contact.run({ inputs: pageIn, env: ENV, db: retryDb, settings: settings(), row: { id: 7 }, column: { key: "facebook_page_contact" } });
check("a send AnyAPI ran and billed whose answer was lost (a timeout): nothing counted then; the row's retry, replayed, counts that send's charge, once",
  "cell" in lostRun && lostRun.cell.run.http_status === null && same(lostDb.usd, []) && standin.state.billed === 0.0008 &&
    replayCell.status === "done" && replayCell.value?.replayed === true && replayCell.value?.cost_usd === 0.0008 && same(retryDb.usd, [0.0008]) &&
    /replayed: the lost send's \$0\.0008 counted now/.test(replayCell.note ?? "") && replayCell.run?.response?.lost_send_counted === true,
  JSON.stringify({ lostRun: "cell" in lostRun ? lostRun.cell.note : lostRun, note: replayCell.note, value: replayCell.value, usd: retryDb.usd }));
const otherRowDb = fakeDb();
const otherRow = await FACEBOOK_ACTIONS.anyapi_page_contact.run({ inputs: pageIn, env: ENV, db: otherRowDb, settings: settings(), row: { id: 8 }, column: { key: "facebook_page_contact" } });
check("... a replay with no lost send before it (another row's read of the same page) counts nothing",
  otherRow.value?.replayed === true && otherRow.value?.cost_usd === 0 && same(otherRowDb.usd, []) && standin.state.billed === 0.0008 && otherRow.run?.response?.lost_send_counted === undefined,
  JSON.stringify({ value: otherRow.value, usd: otherRowDb.usd }));
fresh({ faults: [{ api: "search", nth: 1, timeout: true }] });
const neverRan = await run("search", q);
const sentAgainDb = fakeDb({ lost: 1 });
const sentAgain = await FACEBOOK_ACTIONS.anyapi_google_search.run({
  inputs: { query: q.query, company: "Zqxfb Shine Cleaning" }, env: ENV, db: sentAgainDb, settings: settings(), row: { id: 7 }, column: { key: "facebook_search" },
});
check("... a lost send AnyAPI never ran: the retry is a new call, counted once as any answer is",
  "cell" in neverRan && sentAgain.status === "done" && sentAgain.value?.cost_usd === 0.00044 && same(sentAgainDb.usd, [0.00044]) && standin.state.billed === 0.00044,
  JSON.stringify({ sentAgain: sentAgain.value, usd: sentAgainDb.usd }));

fresh();
const dbZero = fakeDb();
const zero = await run("search", q, { db: dbZero, s: settings({ cap: 0 }) });
const usedUp = await run("search", q, { db: fakeDb({ room: 0 }), s: settings({ cap: 5 }) });
check("the day's calls: none at a cap of 0 (no call at all) and none past the cap; the cell waits, nothing sent",
  "cell" in zero && zero.cell.status === "needs_key" && zero.cell.note === CAP_NOT_SET.anyapi_calls && CAP_NOT_SET.anyapi_calls === "No daily cap is set for AnyAPI yet (Companies settings)" &&
    "cell" in usedUp && usedUp.cell.note === CAP_REACHED.anyapi_calls && standin.state.requests.length === 0,
  JSON.stringify({ zero, usedUp }));
const noKey = await FACEBOOK_ACTIONS.anyapi_page_contact.run({ inputs: { page: fb("zqxfb.shine.northfield") }, env: {}, db: fakeDb(), settings: settings(), row: { id: 1 }, column: { key: "x" } });
check("no key: skipped, 'Needs ANYAPI_API_KEY (not held)', nothing sent", noKey.status === "skipped" && noKey.note === "Needs ANYAPI_API_KEY (not held)" && standin.state.requests.length === 0);
fresh({ echoKey: true, key: "a-different-key" });
const wrong = await run("search", q);
check("a key the stand-in refuses, echoed in its answer: cut out of everything kept", "cell" in wrong && !JSON.stringify(wrong).includes(KEY) && anyApiPauseNow()?.kind === "key");

// ── F3. The six columns through runRow ──────────────────────────────────────
section("F3. The six columns through runRow (a fake database)");
const COMPILED = compileTemplates(originalsMap(originalRows(fixtureSeedExports()))).companies;
const FB_COLS = COMPILED.filter((c) => FACEBOOK_COLUMN_KEYS.includes(c.key));
const OUTCOME = COMPILED.find((c) => c.key === "company_outcome");
const own = new Set([...FB_COLS, OUTCOME].map((c) => c.key));
const reads = [...new Set([...FB_COLS, OUTCOME].flatMap((c) => [c.run_if, c.formula, ...Object.values(c.inputs ?? {})].flatMap((t) => [...refs(t)])))].filter((k) => !own.has(k));
const COLUMNS = [...reads.map((key, i) => ({ key, name: key, kind: "input", position: i })), ...FB_COLS, OUTCOME].map((c, i) => ({ ...c, phase: c.phase ?? 1, position: i }));
check("(setup) the six columns in order after C#36, each behind facebook_emails; the paid two keyed with their memory; C#36's instance reads facebook_email",
  same(FB_COLS.map((c) => c.key), FACEBOOK_COLUMN_KEYS) && FB_COLS.every((c) => same(c.config.flag, ["facebook_emails"])) &&
    FB_COLS.filter((c) => c.config.key_env).map((c) => `${c.key}:${c.config.memory}:${c.config.memory_days}`).join() ===
      "facebook_search:facebook_search_v1:email,facebook_page_contact:facebook_page_contact_v1:website" &&
    FB_COLS.find((c) => c.key === "facebook_email_write_to").inputs.items === "{{facebook_email}}?.urlsAndEmails" && FB_COLS.every((c) => ACTIONS[c.action]),
  JSON.stringify(FB_COLS.map((c) => c.config)));

/** A row's upstream values: an eligible company by default. */
const base = (over = {}) => ({
  passes_filters: true, safe_to_run: true, held_usable: false, use_city: "Northfield", use_state: "IL", company: "Zqxfb Shine Cleaning",
  website: "https://zqxfb-shine.example/", use_website: "https://zqxfb-shine.example/", use_domain: "zqxfb-shine.example", phone: "(217) 555-0142",
  in_area: true, rule_match: false, exclusion_large_company_check: true, never_contact: false, held_people: { count: 0 }, client_tag: "FBTEST_A",
  source: "AI Ark pull", check_if_url_is_valid: { valid: true, url: "https://zqxfb-shine.example/" }, ...over,
});
/** One pass of the row: its cells (changed), its values, the requests made. */
async function pass(values, { tag = "FBTEST_A", s = settings(), env = ENV, db = fakeDb(), rowId = 41, columns = COLUMNS } = {}) {
  const cells = new Map(Object.entries(values).filter(([, v]) => v !== undefined).map(([k, v]) => [k, { status: "done", value: v }]));
  const changed = new Map();
  const before = standin.state.requests.length;
  const res = await runRow({
    row: { id: rowId, created_at: new Date(), run_force: [] }, table: { id: "t-fb", client_tag: tag, template: "companies_v2" }, columns, cells, env, db, settings: s,
    hooks: { changed: (k, c) => changed.set(k, c), ran: (r) => db.runs.push({ row_id: rowId, ...r }) },
  });
  return { res, cell: (k) => changed.get(k), sent: standin.state.requests.slice(before), db };
}
const outcomeOf = (p) => p.cell("company_outcome")?.value;

fresh();
const off = await pass(base(), { s: settings({ on: false }) });
check("switched off: all six 'Switched off: facebook_emails', no request, the outcome what it was (No general email found)",
  FACEBOOK_COLUMN_KEYS.every((k) => off.cell(k)?.status === "skipped" && off.cell(k)?.note === "Switched off: facebook_emails") && off.sent.length === 0 &&
    outcomeOf(off) === "No general email found",
  JSON.stringify(Object.fromEntries(FACEBOOK_COLUMN_KEYS.map((k) => [k, off.cell(k)?.note]))));
const notListed = await pass(base(), { s: settings({ listed: ["FBTEST_OTHER"] }) });
const noPulls = await pass(base(), { s: settingsFrom([{ key: "facebook_emails", value: { enabled: true, tags: ["FBTEST_A"] } }, { key: "spend_caps", value: { vendor_calls_per_day: { anyapi: 9 } } }]) });
check("... and for a client not on its list, or whose company pulls are off (flagOn)",
  notListed.cell("facebook_search")?.note === "Switched off: facebook_emails" && noPulls.cell("facebook_search")?.note === "Switched off: facebook_emails" &&
    !flagOn(settings({ listed: [] }), "facebook_emails", "FBTEST_A") && flagOn(settings(), "facebook_emails", " fbtest_a "),
  JSON.stringify({ a: notListed.cell("facebook_search"), b: noPulls.cell("facebook_search") }));

const cap0 = await pass(base(), { s: settings({ cap: 0 }) });
check("switched on, cap 0: the search waits ('No daily cap is set for AnyAPI yet'), the steps after it wait for it, the row waits, no request",
  cap0.cell("facebook_search")?.status === "needs_key" && cap0.cell("facebook_search")?.note === CAP_NOT_SET.anyapi_calls &&
    cap0.cell("facebook_page")?.status === "needs_key" && cap0.res.needsKey > 0 && cap0.sent.length === 0 && cap0.cell("company_outcome")?.status === "needs_key",
  JSON.stringify({ search: cap0.cell("facebook_search"), page: cap0.cell("facebook_page"), outcome: cap0.cell("company_outcome") }));
const keyless = await pass(base(), { env: {} });
check("no key: 'Needs ANYAPI_API_KEY (not held)', read as empty, the row does not wait, no request, the outcome what it was",
  keyless.cell("facebook_search")?.status === "skipped" && keyless.cell("facebook_search")?.note === "Needs ANYAPI_API_KEY (not held)" && keyless.res.needsKey === 0 &&
    keyless.sent.length === 0 && outcomeOf(keyless) === "No general email found",
  JSON.stringify({ search: keyless.cell("facebook_search"), needsKey: keyless.res.needsKey }));
const notEligible = [
  base({ passes_filters: false }), base({ safe_to_run: false }), base({ held_usable: true }), base({ first_general_email: { emails: [{ email: "a@x.example" }] } }),
  base({ duplicate_of: { row_id: "9" } }), base({ use_city: undefined }), base({ general_email_write_to: { written: 1, rows: [1], capped: 0 } }),
];
const ne = [];
for (const v of notEligible) ne.push(await pass(v));
check("rows not eligible (rules, never contact or people held, a held inbox, a first general email, a duplicate, no city, C#36 wrote an address): every step skipped, no request",
  ne.every((p) => FACEBOOK_COLUMN_KEYS.every((k) => p.cell(k)?.status === "skipped" && p.cell(k)?.note === "Run condition not met") && p.sent.length === 0),
  JSON.stringify(ne.map((p) => p.cell("facebook_link")?.note)));
const nameless = [];
for (const v of [base({ company: undefined }), base({ company: "   " })]) nameless.push(await pass(v));
const legalOnly = await pass(base({ company: "The Company LLC" }));
const placeholder = await pass(base({ company: "N/A" }));
check("rows with no usable name never send a search: no name (the search's run condition), only legal words or a placeholder (the step sends nothing); the outcome what it was",
  nameless.every((p) => p.cell("facebook_search")?.status === "skipped" && p.cell("facebook_search")?.note === "Run condition not met") &&
    [legalOnly, placeholder].every((p) => p.cell("facebook_search")?.status === "empty" && /^No usable company name \('.+'\) to search with, so nothing was sent/.test(p.cell("facebook_search")?.note ?? "")) &&
    [...nameless, legalOnly, placeholder].every((p) => p.sent.length === 0 && p.cell("facebook_page")?.status === "skipped" && outcomeOf(p) === "No general email found"),
  JSON.stringify([...nameless, legalOnly, placeholder].map((p) => [p.cell("facebook_search")?.status, p.cell("facebook_search")?.note, outcomeOf(p), p.sent.length])));

fresh();
const listingRow = base({ company: "Zqxfb Listing Cleaners", website: fb("zqxfb.listing.page"), use_website: undefined, use_domain: undefined, check_if_url_is_valid: undefined, source: "Google Maps", phone: "+1 217-555-0100" });
const listing = await pass(listingRow);
check("a Maps listing that links its page: the free link, no search, one page read; the address accepted and written; 'Facebook email sent to checks'",
  listing.cell("facebook_link")?.value?.source === "listing" && listing.cell("facebook_link")?.value?.why === "The place's Google Maps listing links this page" &&
    listing.cell("facebook_search")?.note === "Run condition not met" && listing.sent.length === 1 && listing.sent[0].api === "facebook.page_contact" &&
    listing.cell("facebook_email")?.value?.verdict === "email" && listing.cell("facebook_email_write_to")?.value?.written === 1 &&
    listing.db.writes[0]?.cells?.general_email === "zqxfb.listing@freemail.example" && listing.db.writes[0]?.cells?.found_in === "facebook" &&
    listing.db.writes[0]?.row_key === "w:41:zqxfb.listing@freemail.example" && outcomeOf(listing) === FACEBOOK_OUTCOMES.sent,
  JSON.stringify({ link: listing.cell("facebook_link"), email: listing.cell("facebook_email")?.value, writes: listing.db.writes, outcome: outcomeOf(listing) }));

fresh();
const searchPath = await pass(base());
const emailCell = searchPath.cell("facebook_email")?.value;
check("no free link: one search, the rule's page (result 3), one read, the address accepted and written (found in facebook)",
  searchPath.cell("facebook_link")?.status === "empty" && /^No free Facebook link: /.test(searchPath.cell("facebook_link")?.note ?? "") &&
    searchPath.sent.map((r) => r.api).join() === "google.search,facebook.page_contact" && searchPath.cell("facebook_page")?.value?.position === 3 &&
    emailCell?.verdict === "email" && emailCell.email === "hello@zqxfb-shine.example" && emailCell.source === "search" &&
    same(emailCell.urlsAndEmails, [{ type: "email", value: "hello@zqxfb-shine.example", found_in: "facebook" }]) &&
    /^hello@zqxfb-shine\.example from https:\/\/www\.facebook\.com\/zqxfb\.shine\.northfield\/ \(search result 3\): named 'Zqxfb Shine Cleaning - Northfield', at '100 Main St, Northfield, IL 60093'$/.test(emailCell.why) &&
    searchPath.db.writes.length === 1 && outcomeOf(searchPath) === FACEBOOK_OUTCOMES.sent,
  JSON.stringify({ link: searchPath.cell("facebook_link"), page: searchPath.cell("facebook_page")?.value, email: emailCell, outcome: outcomeOf(searchPath) }));
check("... the search's cell: the query, the results (10 at most, cut), the Facebook pages counted, the cost and the lane",
  searchPath.cell("facebook_search")?.value?.query === "Zqxfb Shine Cleaning Northfield IL facebook" && searchPath.cell("facebook_search")?.value?.results?.length === 6 &&
    searchPath.cell("facebook_search")?.value?.facebook_pages === 3 && searchPath.cell("facebook_search")?.value?.cost_usd === 0.00044 &&
    searchPath.cell("facebook_search")?.value?.lane === "Search Lane A" && searchPath.cell("facebook_page_contact")?.value?.found === true,
  JSON.stringify(searchPath.cell("facebook_search")?.value));
const memDb = searchPath.db;
const kinds = [...memDb.memory.entries()].map(([k, v]) => `${k.split("|")[0]}:${v.days}`).sort();
check("... remembered for every row and client: the search 90 days under its query in lower case, the page a year under its key",
  same(kinds, ["facebook_page_contact_v1:365", "facebook_search_v1:90"]) && memDb.memory.has("facebook_search_v1|zqxfb shine cleaning northfield il facebook") &&
    memDb.memory.has("facebook_page_contact_v1|slug:zqxfb.shine.northfield"),
  JSON.stringify([...memDb.memory.keys()]));
const second = await pass(base({ client_tag: "FBTEST_B" }), { tag: "FBTEST_B", s: settings({ tags: ["FBTEST_A", "FBTEST_B"] }), db: memDb, rowId: 77 });
check("a second client with the same name, city and state: no request, its cells 'Reused', its own address written",
  second.sent.length === 0 && /^Reused: found for FBTEST_A/.test(second.cell("facebook_search")?.note ?? "") && /^Reused/.test(second.cell("facebook_page_contact")?.note ?? "") &&
    second.cell("facebook_email_write_to")?.value?.written === 1 && memDb.writes.at(-1)?.row_key === "w:77:hello@zqxfb-shine.example",
  JSON.stringify({ sent: second.sent.length, note: second.cell("facebook_search")?.note, page: second.cell("facebook_page_contact")?.note, write: second.cell("facebook_email_write_to") }));
const viaSite = await pass(base({ website: undefined, check_if_url_is_valid: { valid: true, url: fb("zqxfb.shine.northfield") } }), { db: memDb, rowId: 78 });
check("the same page reached another way (the website redirects to it): no search, and the page read reused, no request",
  viaSite.cell("facebook_link")?.value?.source === "redirect" && viaSite.sent.length === 0 && /^Reused/.test(viaSite.cell("facebook_page_contact")?.note ?? ""),
  JSON.stringify({ link: viaSite.cell("facebook_link"), sent: viaSite.sent.length }));
const cached = await pass(base(), { db: memDb, rowId: 41 });
check("... and the row's own next pass makes no request", cached.sent.length === 0);

fresh();
/** A database whose run records hold the email search's page read of row 51, with two Facebook links found on its site. */
const withSiteLinks = () => {
  const d = fakeDb();
  d.runs.push({ row_id: 51, column_key: "email_extraction_claygent", request: { pages: { start: "https://zqxfb-shine.example/", facebook: [fb("zqxfb.shine.northfield"), fb("zqxfb.other.brand")] } } });
  return d;
};
const siteDb = withSiteLinks();
const shared = { freemail: new Set(), excluded: new Set(), shared: new Set(["zqxfb-shine.example"]), splits: new Map() };
setFacebookDeps({ keyLists: async () => shared });
const onShared = await pass(base(), { db: siteDb, rowId: 51 });
check("a site link on a shared site: not used (its why in the note), and the search runs",
  onShared.cell("facebook_link")?.status === "empty" && /2 Facebook links on its site, not used: zqxfb-shine\.example is a shared site/.test(onShared.cell("facebook_link")?.note ?? "") &&
    onShared.sent[0]?.api === "google.search",
  onShared.cell("facebook_link")?.note);
fresh();
setFacebookDeps({ keyLists: async () => ({ ...shared, shared: new Set() }) });
const onOwn = await pass(base(), { db: withSiteLinks(), rowId: 51 });
check("... on the business's own site: the link naming the company is used, no search",
  onOwn.cell("facebook_link")?.value?.source === "site" && onOwn.cell("facebook_link")?.value?.url === fb("zqxfb.shine.northfield") &&
    onOwn.sent.map((r) => r.api).join() === "facebook.page_contact",
  JSON.stringify({ link: onOwn.cell("facebook_link"), sent: onOwn.sent.map((r) => r.api) }));
fresh();
/** Row 52's two page reads of its site: C#31's found the location's link; C#32's, seconds later, found none (its read failed: a timeout, a 403). */
const twoReads = () => {
  const d = fakeDb();
  d.runs.push({ row_id: 52, column_key: "email_extraction_claygent", request: { pages: { start: "https://zqxfb-shine.example/", facebook: [fb("zqxfb.shine.northfield")] } } });
  d.runs.push({ row_id: 52, column_key: "email_extraction_claygent_2", request: { pages: { start: "https://zqxfb-shine.example/", facebook: [] } } });
  return d;
};
const failedSecond = await pass(base(), { db: twoReads(), rowId: 52 });
check("two page reads, the newer finding no Facebook link: the older read's link is used, and no search is paid for",
  failedSecond.cell("facebook_link")?.value?.source === "site" && failedSecond.cell("facebook_link")?.value?.url === fb("zqxfb.shine.northfield") &&
    failedSecond.sent.map((r) => r.api).join() === "facebook.page_contact",
  JSON.stringify({ link: failedSecond.cell("facebook_link"), sent: failedSecond.sent.map((r) => r.api) }));
fresh();
const foundNoneDb = fakeDb();
foundNoneDb.runs.push({ row_id: 53, column_key: "email_extraction_claygent_2", request: { pages: { start: "https://zqxfb-shine.example/", facebook: [] } } });
const foundNone = await pass(base(), { db: foundNoneDb, rowId: 53 });
check("... a read that found none and no other: its site's pages hold no Facebook page link, and the search runs",
  foundNone.cell("facebook_link")?.status === "empty" && /its site's pages hold no Facebook page link/.test(foundNone.cell("facebook_link")?.note ?? "") &&
    foundNone.sent[0]?.api === "google.search",
  foundNone.cell("facebook_link")?.note);
setFacebookDeps({});

fresh();
const rejected = await pass(base({ company: "Zqxfb Cedar Care", use_city: "Hillsdale", phone: "" }));
const noEmail = await pass(base({ company: "Zqxfb Maple Maids", use_city: "Lakeview" }));
const noPage = await pass(base({ company: "Zqxfb Harbor Janitorial", use_city: "Eastport" }));
const otherBusiness = await pass(base({ company: "Zqxfb Birch Office", use_city: "Birchton", phone: "" }));
check("each verdict's outcome: another place's page, no email on it, no page found, another business's page",
  outcomeOf(rejected) === FACEBOOK_OUTCOMES.rejected && /not Hillsdale, IL: another location's page/.test(rejected.cell("facebook_email")?.value?.why ?? "") &&
    outcomeOf(noEmail) === FACEBOOK_OUTCOMES.no_email && outcomeOf(noPage) === FACEBOOK_OUTCOMES.no_page && noPage.sent.length === 1 &&
    outcomeOf(otherBusiness) === FACEBOOK_OUTCOMES.rejected && /does not name the company/.test(otherBusiness.cell("facebook_email")?.value?.why ?? "") &&
    [rejected, noEmail, noPage, otherBusiness].every((p) => p.db.writes.length === 0 && p.cell("facebook_email_write_to")?.status === "skipped"),
  JSON.stringify([rejected, noEmail, noPage, otherBusiness].map((p) => [outcomeOf(p), p.cell("facebook_email")?.value?.why])));
fresh();
const sharedAddress = await pass(base(), { db: fakeDb({ contact: () => ({ own: false, other: { city: "Southfield", state: "IL" } }) }) });
const ownAddress = await pass(base(), { db: fakeDb({ contact: () => ({ own: true, other: { city: "Southfield", state: "IL" } }) }) });
check("an address another city's company already has as its general email: rejected (a brand or head-office address); a row's own kept",
  sharedAddress.cell("facebook_email")?.value?.why === "hello@zqxfb-shine.example is already the general email of a company in Southfield, IL: a brand or head-office address" &&
    outcomeOf(sharedAddress) === FACEBOOK_OUTCOMES.rejected && ownAddress.cell("facebook_email")?.value?.verdict === "email",
  JSON.stringify(sharedAddress.cell("facebook_email")?.value));
const billedBefore = standin.state.billed;
const gone = await pass(base({ company: "Zqxfb Gone", website: fb("zqxfb.gone.page") }));
const place = await pass(base({ company: "Zqxfb Place", website: fb("zqxfb.place.page") }));
check("a page Facebook has not, and a link AnyAPI refuses: kept like a found page (no charge), 'No email on its Facebook page'",
  gone.cell("facebook_page_contact")?.value?.found === false && place.cell("facebook_page_contact")?.value?.refused === true &&
    gone.sent.length === 1 && place.sent.length === 1 && [...gone.db.memory.keys()].includes("facebook_page_contact_v1|slug:zqxfb.gone.page") &&
    gone.db.memory.get("facebook_page_contact_v1|slug:zqxfb.gone.page")?.days === 365 && [...place.db.memory.keys()].includes("facebook_page_contact_v1|slug:zqxfb.place.page") &&
    outcomeOf(gone) === FACEBOOK_OUTCOMES.no_email && outcomeOf(place) === FACEBOOK_OUTCOMES.no_email && standin.state.billed === billedBefore,
  JSON.stringify({ gone: gone.cell("facebook_page_contact")?.value, place: place.cell("facebook_page_contact")?.value, billed: standin.state.billed }));

const unknownCol = { ...FB_COLS[0], key: "facebook_link_old", config: { ...FB_COLS[0].config, flag: ["facebook_emails_not_known"] } };
const unknown = await pass(base(), { columns: [...COLUMNS.filter((c) => c.kind === "input"), unknownCol] });
check("an unknown switch reads as off (an older worker meeting the new columns)", unknown.cell("facebook_link_old")?.note === "Switched off: facebook_emails_not_known");

check("nothing tried to reach any other address", refused === 0, `${refused} refused`);
console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
