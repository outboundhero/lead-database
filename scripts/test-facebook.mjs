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
//   F1b. rules 2 (the C8 fix, 2026-12-22): one case per cause of the pilot's
//       page review, each one the rules before it decided wrongly: the search
//       pick's name (a one-word name, every word of its own, the place label,
//       "Musician", "with", ranking, posts, a name with no word of its own,
//       the snippet's phone, "AC", another business's website), Google's
//       "Missing:" note, an empty address and its phone's place, a phone match
//       against another state's address or a toll-free number, the holders, a
//       practice's street, an AI Ark branch row, a brand's location page, and
//       the row's own listing; and the review of the fix: a block away in
//       another town (H3), a holder that must name the company and the page's
//       name read only for a page the location's signals tie (M3), a street's
//       direction and name, a mall's page at its tenant's street and a
//       provider's listing (M4), a franchise's searched page of another area
//       code (M5), a row whose source is not known (L1), the nits; and its
//       re-review: a town spelled like a state ("New York, NY", New York read
//       as the location job reads it) or written after the street with no
//       comma, for a page and a holder (F1), a tenant named after its mall (F4)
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
//       instance; rules 2's inputs compiled and read (a row accepted at its
//       street, another state's page rejected, a local phone with no address),
//       and a table not yet recompiled judged stricter, never looser
//   F3b. free links first (facebook_emails.search, the owner's plan of
//       2026-12-22): the key read (missing, false or any value but true: off),
//       a row with no free link with page searches off (no request, no saved or
//       remembered search read, "No free Facebook link", not waiting, its own
//       outcome), a listing's and a site's link still read, and the search
//       held back in the action too
//   F4. the re-check (facebook-recheck.mjs planRow) on made-up rows: unchanged,
//       taken back (each kind), a new acceptance and --no-new, a wait with
//       AnyAPI's cap words, a page from memory, rows left, a row no longer
//       eligible, the holders and two rows of one address in a pass, a second
//       run, a row whose Facebook cells a switched-off or errored pass cleared
//       (read from its General rows, judged from its free link and the memory:
//       the review's H2), an acceptance applied with --no-new written later
//       (M2), a table not recompiled, the counts; no vendor call (the guard),
//       AnyAPI's key refused, and the waiting sweep keeping a row at a cap of 0

import { checker } from "./fixtures/test-support.mjs";
import { ANYAPI_TEST_KEY, createAnyApiStandin, madeUpWorld } from "./fixtures/anyapi-standin.mjs";
import {
  addressPlace, addressState, checkPage, cityIn, cleanSnippet, distinctive, emailSite, facebookLinksIn, hasWord, holderVerdict, holderWords, isBranchRow,
  locationPage, nameMatches, nameScore, namesCompany, namesEachOther, namesTrade, nameWords, normFb, ownSite, ownWords, pageKey, phoneRegion, providerListing,
  relatedNames, relaxedName, sharesOwnWord,
  resultKind, rowPhoneIsLocation, rulePick, samePhone, sharesName, stateCode, strictName, stripLabel, tokens,
} from "./lib/enrich/facebook.mjs";
import { streetCompare, streetTail } from "./lib/enrich/company-street.mjs";
import {
  ANYAPI_APIS, ANYAPI_PAUSE_MS, anyApiInfo, anyApiPauseNow, anyApiRateLimited, anyApiRun, idempotencyKey, isAnyApiPauseNote, resetAnyApi,
  setAnyApiDeps,
} from "./lib/enrich/anyapi.mjs";
import { FACEBOOK_ACTIONS, SEARCH_OFF_NOTE, searchableName, searchHeldBack, setFacebookDeps } from "./lib/enrich/facebook-actions.mjs";
import { countPlans, hasRules2Inputs, installFetchGuard, keyRefusal, planRow } from "./lib/enrich/facebook-recheck.mjs";
import { requeueWaitingTemplateRows, resetCompanyActions } from "./lib/enrich/company-actions.mjs";
import { RECHECK_NOTE, stepWords } from "./lib/enrich/recheck-note.mjs";
import { setRateLimitDeps } from "./lib/enrich/http.mjs";
import { runRow } from "./lib/enrich/engine.mjs";
import { FLAGS, flagOn, SETTINGS_DEFAULTS, settingsFrom } from "./lib/enrich/settings.mjs";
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

/** The made-up world, with rules 2's places in Springfield, IL (F3). */
function fbWorld() {
  const w = madeUpWorld();
  const link = (slug) => `https://www.facebook.com/${slug}/`;
  Object.assign(w.searches, {
    "zqxfb box co springfield il facebook": [{ title: "Zqxfb Box Co - Springfield, IL | Facebook", link: link("zqxfb.box.co"), snippet: "Zqxfb Box Co, Springfield, IL." }],
    "zqxfb local bakery springfield il facebook": [{ title: "Zqxfb Local Bakery | Springfield IL", link: link("zqxfb.local.bakery"), snippet: "Zqxfb Local Bakery. Springfield, IL" }],
  });
  Object.assign(w.pages, {
    "slug:zqxfb.ent.springfield": { title: "Zqxfb Ear Clinic", email: "hello@zqxfb-ent.example", phone: "(217) 555-0101", address: "120 Zqxfb Road, Springfield, IL 62701" },
    "slug:zqxfb.box.co": { title: "Zqxfb Box Co", email: "hi@zqxfb-box.example", phone: "(804) 555-0100", address: "512 Qwert St, Richmond, VA 23219" },
    "slug:zqxfb.local.bakery": { title: "Zqxfb Local Bakery", email: "hi@zqxfb-local-bakery.example", phone: "(217) 555-0123", address: "" },
  });
  return w;
}
let standin = createAnyApiStandin({ world: fbWorld() });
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
  standin = createAnyApiStandin({ world: fbWorld(), ...cfg });
  resetAnyApi();
  slept = [];
  NOW = Date.parse("2026-12-18T12:00:00Z");
}

/**
 * A database that answers the steps' statements: the shared memory, the day's AnyAPI calls (room as given) and
 * dollars, the lost-send count, the run records (the site links), the address's holders (rules 2's holdersOf: rows of
 * kind own, lead, contact or general, as given), and the write-to's own statements.
 */
function fakeDb({ room = 1000, lost = 0, holders = null } = {}) {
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
      if (/'own'::text AS kind/.test(sql)) return { rows: holders ? holders(params) : [] };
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

/**
 * Settings: company pulls and the Facebook switch on for these clients (unless off), its page searches on unless
 * given (search: the key's stored value; undefined leaves the key out, as a row stored before it), the AnyAPI cap as
 * given.
 */
function settings(opts = {}) {
  const { tags = ["FBTEST_A"], on = true, cap = 1000, listed = tags } = opts;
  const search = "search" in opts ? opts.search : true;
  return settingsFrom([
    { key: "company_pipeline", value: { enabled: true, tags } },
    { key: "facebook_emails", value: { enabled: on, tags: listed, ...(search === undefined ? {} : { search }) } },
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
// A Google Maps row (rules 2: a row whose source is not known never passes a page on its phone).
const ctxA = { company: "Zqxfb Shine Cleaning", city: "Northfield", state: "IL", source: "Google Maps" };
const resultsA = world.searches["zqxfb shine cleaning northfield il facebook"].map((r, i) => ({ position: i + 1, ...r }));
const pickA = rulePick({ ...ctxA, results: resultsA });
check("the rule over the results: the first page that names the company and 'Northfield, IL' (result 3), never the brand page nor another city's",
  pickA.url === fb("zqxfb.shine.northfield") && "position" in pickA && pickA.position === 3 && /^Search result 3 of 6: its title is the company's name, and it names 'Northfield, IL'$/.test(pickA.why) &&
    "exact" in pickA && pickA.exact === true && pickA.place === "title" && pickA.rules === 2,
  JSON.stringify(pickA));
const noPick = rulePick({ company: "Zqxfb Harbor Janitorial", city: "Eastport", state: "IL", results: world.searches["zqxfb harbor janitorial eastport il facebook"] });
check("... none passing: no page, the why counting what it saw",
  noPick.url === null && noPick.why === "2 Facebook links in the results: 2 name the company but not 'Eastport, IL'", noPick.why);
const repeated = rulePick({
  ...ctxA,
  results: [
    { position: 1, title: "Zqxfb Shine Cleaning | Facebook", link: fb("zqxfb.shine.northfield"), snippet: "Welcome." },
    { position: 2, title: "Zqxfb Shine Cleaning - Northfield, IL", link: `${fb("zqxfb.shine.northfield")}photos/`, snippet: "" },
    { position: 3, title: "Share", link: "https://www.facebook.com/sharer/sharer.php?u=x", snippet: "" },
  ],
});
check("... a page already seen in an earlier result is not looked at again (its photos are the page); a share link is not a page",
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
  otherBiz.verdict === "rejected" && otherBiz.why.startsWith("The page's name ('Unrelated Bakery') does not name the company ('Zqxfb Shine Cleaning')") &&
    otherBizListing.verdict === "email" && verdict(page("search"), { ...good, title: "Unrelated Bakery" }, "217-555-0142").verdict === "email",
  JSON.stringify({ otherBiz, otherBizListing }));
const elsewhere = verdict(page("search"), { ...good, address: "9 Elm St, Southfield, IL 60094" });
const listingElsewhere = verdict(page("listing"), { ...good, address: "9 Elm St, Southfield, IL 60094" });
const listingOtherState = verdict(page("redirect"), { ...good, address: "9 Elm St, Northfield, MN 55057" });
check("... another place's page: a search's page whose address and title don't name 'Northfield, IL'; a listing's only for another state; no address passes with the location's own area code",
  elsewhere.verdict === "rejected" && elsewhere.why === "The page's address is in Southfield, IL, not Northfield, IL: another location's page" &&
    listingElsewhere.verdict === "email" && listingOtherState.verdict === "rejected" && listingOtherState.why === "The page's address is in MN, not Northfield, IL" &&
    verdict(page("search"), { ...good, address: "" }, "(217) 555-0100").verdict === "email" && verdict(page("search"), { ...good, address: "9 Elm St, Southfield, IL" }, "2175550142").verdict === "email",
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
    !namesCompany("Zqxfb Commercial Cleaning", "Zqxfb Commercial Roofing - Springfield, IL"),
  "");
const servicesPick = rulePick({ company: "Zqxfb Services LLC", city: "Springfield", state: "IL", results: [
  { position: 1, title: "Zqxfb Cleaning Co. - Springfield, IL | Facebook", link: fb("zqxfb.cleaning.co"), snippet: "Springfield, IL." },
] });
check("... but rules 2's search pick no longer takes it (a one-word name may have no word added): a site-linked page still names it (namesCompany), a searched one does not",
  servicesPick.url === null && /1 does not name the company/.test(servicesPick.why) && namesCompany("Zqxfb Services LLC", "Zqxfb Cleaning Co. - Springfield, IL"),
  JSON.stringify(servicesPick));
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
check("... the rule takes Springfield's page (result 2), not West Springfield's (result 1); West Springfield's page, read, is rejected (rules 2: its name adds the other town to a one-word name)",
  springPick.url === fb("zqxfb.cleaning.springfield") && westRead.verdict === "rejected" && /West Springfield|another location's page/.test(westRead.why),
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

// ── F1b. Rules 2 (the C8 fix): one case per cause of the pilot's page review ──
section("F1b. Rules 2 (the C8 fix, 2026-12-22): one case per cause of the pilot's page review");
const SPR = { city: "Springfield", state: "IL" };
const pickOf = (company, results, extra = {}) => rulePick({ company, ...SPR, results: results.map((r, i) => ({ position: i + 1, snippet: "", ...r })), ...extra });
const r1 = (title, slug, snippet = "") => ({ title, link: fb(slug), snippet });

// Cause 1: the search pick's name match.
check("cause 1, name words: connectors and person titles out, abbreviations read out, plurals folded; a word is never found inside another",
  same(nameWords("Music with Zqxfb, MD"), ["music", "zqxfb"]) && same(nameWords("Zqxfb AC Svcs"), ["zqxfb", "air", "conditioning", "service"]) &&
    same(nameWords("Zqxfb Bros Blinds & Shades"), ["zqxfb", "brother", "blind", "shade"]) && same(nameWords("Zqxfb Bakeries"), ["zqxfb", "bakery"]) &&
    hasWord("qwertzqxfb", ["qwert", "zqxfb"], ["qwertzqxfb"]) && hasWord("shine", ["zqxfbshine"], ["zqxfb", "shine"]) &&
    !hasWord("music", ["qwert", "musician"], ["zqxfb", "music"]) && !hasWord("rose", ["primrose"], ["rose", "florist"]),
  JSON.stringify([nameWords("Music with Zqxfb, MD"), nameWords("Zqxfb AC Svcs")]));
check("cause 1, the place label cut: '| City ST', 'City ST - ', '/City', '(@handle)', '- Facebook'; a name with its place in one part is no label; never the only part",
  stripLabel("Qwerty Ice Cream | Springfield IL", "Springfield", "IL") === "Qwerty Ice Cream" &&
    stripLabel("Springfield IL - The Zqxfb Experience", "Springfield", "IL") === "The Zqxfb Experience" &&
    stripLabel("Zqxfb Movers/Springfield", "Springfield", "IL") === "Zqxfb Movers" &&
    stripLabel("Qwert Zqxfb - Musician (@qz)", "Springfield", "IL") === "Qwert Zqxfb Musician" &&
    stripLabel("Zqxfb Shine | Facebook", "Springfield", "IL") === "Zqxfb Shine" &&
    stripLabel("Zqxfb Park, Springfield, Il - Home", "Springfield", "IL") === "Zqxfb Park, Springfield, Il Home" &&
    stripLabel("Springfield, IL", "Springfield", "IL") === "Springfield, IL",
  JSON.stringify([stripLabel("Zqxfb Park, Springfield, Il - Home", "Springfield", "IL")]));
const oneWord = pickOf("Zqxfb Group", [r1("Zqxfb Language Institute | Springfield IL", "zqxfb.language")]);
const oneWordOk = pickOf("Zqxfb Group", [r1("Zqxfb | Springfield IL", "zqxfb.group")]);
check("cause 1, a one-word name: another business adding words to it is not taken ('Zqxfb Language Institute' for 'Zqxfb Group'; before: picked on its one word); the exact name is",
  oneWord.url === null && strictName("Zqxfb Group", "Zqxfb Language Institute | Springfield IL", "Springfield", "IL").why === "a one-word name, and the page adds language, institute" &&
    oneWordOk.url === fb("zqxfb.group") && "exact" in oneWordOk && oneWordOk.exact === true,
  JSON.stringify({ oneWord, oneWordOk }));
const twoOfThree = pickOf("Zqxfb Animal Hospital", [r1("South Qwert Animal Hospital | Springfield IL", "southqwert.animal")]);
const labelWord = pickOf("Springfield Ice Cream", [r1("Qwerty Corner Ice Cream | Springfield IL", "qwerty.corner")]);
check("cause 1, every word of its own: 2 of 3 is not the company ('South Qwert Animal Hospital' for 'Zqxfb Animal Hospital'); the title's city label never gives the name its city word ('Qwerty Corner Ice Cream | Springfield IL' for 'Springfield Ice Cream')",
  twoOfThree.url === null && labelWord.url === null && strictName("Springfield Ice Cream", "Qwerty Corner Ice Cream | Springfield IL", "Springfield", "IL").why === "2 of its 3 words",
  JSON.stringify({ twoOfThree, labelWord }));
const musician = pickOf("Zqxfb Music", [r1("Qwert Zqxfb - Musician (@qz)", "qwert.zqxfb", "Qwert Zqxfb. Musician in Springfield, IL.")]);
const withName = pickOf("Music with Zqxfb", [r1("Zqxfb Music Studio | Springfield IL", "zqxfb.music.studio")]);
check("cause 1, 'music' is not in 'Musician' (before: picked); 'with' is no word of the name, so 'Music with Zqxfb' takes 'Zqxfb Music Studio'",
  musician.url === null && withName.url === fb("zqxfb.music.studio") && "exact" in withName && withName.exact === false,
  JSON.stringify({ musician, withName }));
const ranked = pickOf("Zqxfb Blinds", [r1("Springfield Zqxfb Blinds | Springfield IL", "springfield.zqxfb.blinds"), r1("Zqxfb Blinds | Springfield IL", "zqxfb.blinds")]);
check("cause 1, ranking: the exact name (result 2) before an earlier result that adds a word (result 1; before: the first that passed)",
  ranked.url === fb("zqxfb.blinds") && "position" in ranked && ranked.position === 2, JSON.stringify(ranked));
const posts = pickOf("Zqxfb Shine", [
  { title: "Come see our new detailing packages this weekend", link: `${fb("zqxfbshine")}posts/123456789`, snippet: "Springfield, IL" },
  r1("Zqxfb Shine | Springfield IL", "zqxfbshine"),
]);
check("cause 1, a post or a video is skipped and never hides its page's own result (before: the post took the page's key, so no page)",
  posts.url === fb("zqxfbshine") && "position" in posts && posts.position === 2 && resultKind(`${fb("zqxfbshine")}videos/1`) === "post" &&
    resultKind(`${fb("zqxfbshine")}photos/`) === "page" && resultKind(`${fb("zqxfbshine")}about/`) === "page" &&
    resultKind("https://www.facebook.com/public/Zqxfb-Shine") === "notpage" && resultKind("https://www.facebook.com/p/Zqxfb-Shine-100012345678/reels/") === "post",
  JSON.stringify(posts));
const center = pickOf("The Repair Center", [r1("Qwert Repair Center | Springfield IL", "qwert.repair.center")]);
check("cause 1, a name with no word of its own ('The Repair Center', 'Plumbing Services Co') is never searched and no result can name it (before: its generic words did)",
  center.url === null && /has no word of its own/.test(center.why) && !searchableName("The Repair Center") && !searchableName("Plumbing Services Co") &&
    searchableName("Zqxfb Plumbing") && same(ownWords("The Repair Center"), []),
  JSON.stringify(center));
const bySnippet = pickOf("Zqxfb Color Printing", [r1("Zqxfb Color | Springfield IL", "zqxfb.color", "Zqxfb Color, Springfield, IL. Call (217) 555-0142.")], { phone: "+1 217-555-0142" });
const noSnippet = pickOf("Zqxfb Color Printing", [r1("Zqxfb Color | Springfield IL", "zqxfb.color", "Zqxfb Color, Springfield, IL.")], { phone: "+1 217-555-0142" });
const ac = pickOf("Zqxfb AC", [r1("Zqxfb Air Conditioning | Springfield IL", "zqxfb.air")]);
check("cause 1, the row's own phone in a snippet relaxes the name (most of its words); without it 2 of 3 is not enough; 'AC' reads 'air conditioning' (before: no page)",
  bySnippet.url === fb("zqxfb.color") && /its snippet holds the row's phone or site/.test(bySnippet.why) && noSnippet.url === null && ac.url === fb("zqxfb.air") &&
    relaxedName("Zqxfb Color Printing", "Zqxfb Color", "Springfield", "IL") && !relaxedName("Springfield Civic Center", "City of Springfield Government", "Springfield", "IL"),
  JSON.stringify({ bySnippet, noSnippet, ac }));
const cityPart = pickOf("Zqxfb Movers", [r1("Zqxfb Movers/Springfield", "zqxfb.movers.springfield")]);
check("cause 1, an exact name whose title names the row's city alone in a part ('Zqxfb Movers/Springfield') is placed by it, marked city-part",
  cityPart.url === fb("zqxfb.movers.springfield") && "place" in cityPart && cityPart.place === "city-part", JSON.stringify(cityPart));
const SITE = { company: "Zqxfb Shine", ...SPR, phone: "", website: "https://zqxfb-shine.example/", domain: "zqxfb-shine.example", source: "Google Maps" };
const conflictPage = { url: fb("zqxfb.shine.wash"), source: "search", title: "Zqxfb Shine Car Wash | Springfield IL" };
const conflict = checkPage({ ...SITE, page: conflictPage, contact: { found: true, title: "Zqxfb Shine Car Wash", email: "wash@qwert-wash.example", website: "https://qwert-wash.example/", address: "9 Qwert Ave, Springfield, IL 62701" } });
const sameSite = checkPage({ ...SITE, page: conflictPage, contact: { found: true, title: "Zqxfb Shine Car Wash", email: "hi@zqxfb-shine.example", website: "https://qwert-wash.example/", address: "9 Qwert Ave, Springfield, IL 62701" } });
check("cause 1, a searched page showing another business's website (its email not at the row's own site either) is rejected (before: accepted on its name and town); its email at the row's site keeps it",
  conflict.verdict === "rejected" && conflict.why === "The page's website (qwert-wash.example) is another business's: the company's own site is zqxfb-shine.example" &&
    sameSite.verdict === "email" && ownSite("https://www.yelp.com/biz/zqxfb") === null && ownSite("N/A") === null && ownSite("https://shop.zqxfb-shine.example/x") === "zqxfb-shine.example" &&
    emailSite("hi@mail.zqxfb-shine.example") === "zqxfb-shine.example",
  JSON.stringify({ conflict, sameSite }));

// Cause 2: Google's "Missing:" note.
check("cause 2, Google's 'Missing:' and 'Must include:' notes are cut from a snippet, invisible marks and all",
  cleanSnippet("78 followers. We do residential wiring. · Missing: Springfield \u200eIL") === "78 followers. We do residential wiring. ·" &&
    cleanSnippet("Zqxfb. Must include: Springfield") === "Zqxfb." && cleanSnippet("Missing: Springfield IL") === "" &&
    cleanSnippet("Zqxfb Shine, Springfield, IL.") === "Zqxfb Shine, Springfield, IL.",
  cleanSnippet("78 followers. · Missing: Springfield \u200eIL"));
const missing = pickOf("Zqxfb Electric", [r1("Zqxfb Electric LLC (@zqxfbelectric)", "zqxfbelectric", "78 followers. We do residential wiring. · Missing: Springfield \u200eIL")]);
check("cause 2, a result placed only by that note is not taken (before: read as Springfield, IL)", missing.url === null && /names the company but not 'Springfield, IL'/.test(missing.why), JSON.stringify(missing));

// Cause 3: an empty address.
const sitePage = { url: fb("zqxfb.shine"), source: "site" };
const noAddr = (phone) => checkPage({ ...SITE, page: sitePage, contact: { found: true, title: "Zqxfb Shine", email: "hi@zqxfb-shine.example", phone, address: "" } });
const local = noAddr("(217) 555-0142");
const other = noAddr("(209) 555-0100");
const tollFree = noAddr("(800) 555-0100");
const none = noAddr("");
const foreign = noAddr("+52 33 5555 0100");
check("cause 3, a page with no address needs a local phone of the row's state: an IL number accepted; a California, toll-free, foreign or missing phone rejected (before: all accepted)",
  local.verdict === "email" && local.why === "no address, and its phone is a local IL number" &&
    other.verdict === "rejected" && other.why === "No address, and its phone is a California number: nothing places the page in Springfield, IL" &&
    tollFree.verdict === "rejected" && /its phone is toll-free/.test(tollFree.why) && foreign.verdict === "rejected" && /outside the US/.test(foreign.why) &&
    none.verdict === "rejected" && /no phone either/.test(none.why),
  JSON.stringify({ local, other, tollFree, none, foreign }));
check("cause 3, a phone's place: a state's area code, toll-free, foreign, unknown, none; an extension left out",
  same(phoneRegion("(217) 555-0142"), { kind: "us", state: "IL" }) && phoneRegion("1-866-555-0100").kind === "tollfree" && phoneRegion("+52 33 5555 0100").kind === "foreign" &&
    phoneRegion("+44 20 5555 0100").kind === "foreign" && phoneRegion("(555) 555-0100").kind === "unknown" && phoneRegion("555-0100").kind === "none" &&
    same(phoneRegion("(614) 555-0100 ext. 12"), { kind: "us", state: "OH" }) && phoneRegion("(604) 555-0100").kind === "ca",
  JSON.stringify([phoneRegion("(217) 555-0142"), phoneRegion("(614) 555-0100 ext. 12")]));

// Cause 4: a phone match overrode the place.
const AIARK = { company: "Zqxfb Box", ...SPR, source: "AI Ark pull", hq: true, website: "", domain: "" };
const vaPage = checkPage({ ...AIARK, phone: "(804) 555-0100", page: { url: fb("zqxfb.box"), source: "site" },
  contact: { found: true, title: "Zqxfb Box", email: "hi@zqxfb-box.example", phone: "(804) 555-0100", address: "512 Qwert St, Richmond, VA 23219" } });
const tollMatch = checkPage({ ...AIARK, phone: "866-555-0100", page: { url: fb("zqxfb.box"), source: "site" },
  contact: { found: true, title: "Zqxfb Box", email: "hi@zqxfb-box.example", phone: "(866) 555-0100", address: "" } });
const nearTown = checkPage({ company: "Zqxfb Wellness", ...SPR, source: "Google Maps", hq: true, phone: "(217) 555-0142", page: { url: fb("qwert.wellness"), source: "site" },
  contact: { found: true, title: "Qwert Wellness", email: "hi@qwert-wellness.example", phone: "217.555.0142", address: "10 Qwert St, Chatham, IL 62629" } });
check("cause 4, another state's address rejects whatever the phone (before: the same phone passed it); a toll-free match never counts; the location's own local number still accepts a page in the next town",
  vaPage.verdict === "rejected" && vaPage.why === "The page's address is in VA, not Springfield, IL" &&
    tollMatch.verdict === "rejected" && /toll-free/.test(tollMatch.why) && nearTown.verdict === "email" && nearTown.why === "its phone is the location's own",
  JSON.stringify({ vaPage, tollMatch, nearTown }));

// Cause 5: who already holds the address.
const ROW = { company: "Zqxfb Collision", city: "Springfield", state: "IL", street: "100 Main St" };
const lead = (company, city, state, street = null) => ({ kind: "lead", id: "1", company, city, state, street });
const verdictOf = (row, title, holders, opts) => holderVerdict(row, title, holders, opts);
check("cause 5, the holders: an unrelated lead in the same town, the same name in another state, the same name in another city reject (before: leads were never read, and a same-city holder always passed); the same name in the town is the same location",
  verdictOf(ROW, "Zqxfb Collision", [lead("Qwert Body Shop", "Springfield", "IL")])?.company === "Qwert Body Shop" &&
    verdictOf(ROW, "Zqxfb Collision", [lead("Zqxfb Collision Center", "Springfield", "IL")]) === null &&
    verdictOf({ ...ROW, company: "Zqxfb Gelato" }, "Zqxfb Gelato", [lead("Zqxfb Gelato", "Plano", "TX")])?.state === "TX" &&
    verdictOf({ ...ROW, company: "Zqxfb Fitness" }, "Zqxfb Fitness", [{ kind: "contact", id: "2", company: "Zqxfb Fitness", city: "Peoria", state: "IL", street: null }])?.city === "Peoria" &&
    holderWords("hi@zqxfb.example", lead("Qwert Body Shop", "Springfield", "IL")) === "hi@zqxfb.example is already the general email of 'Qwert Body Shop' (Springfield, IL): another business's or another location's address",
  "");
check("cause 5, the holder must name this company (the review's M3): a holder sharing one word of its own is another business ('Qwert Collision' for 'Zqxfb Collision'; a one-word 'The Collision Co' and the lead 'Zqxfb Collision & Auto Care'), whatever the page's name, when the page was found by its name",
  verdictOf(ROW, "Zqxfb Collision", [lead("Qwert Collision", "Springfield", "IL")])?.company === "Qwert Collision" &&
    verdictOf({ ...ROW, company: "The Collision Co" }, "Zqxfb Collision And Auto Care", [lead("Zqxfb Collision & Auto Care", "Springfield", "IL")])?.company === "Zqxfb Collision & Auto Care" &&
    verdictOf({ ...ROW, company: "Zqxfb Lights Depot" }, "Zqxfb Lights Depot", [lead("ZqxfbLightsDepot", "Springfield", "IL")]) === null &&
    namesEachOther("Zqxfb Shine", "Zqxfb Shine Car Wash", "Springfield", "IL") && !namesEachOther("The Collision Co", "Zqxfb Collision & Auto Care", "Springfield", "IL"),
  "");
const PRACTICE_ROW = { company: "Jane Qwert, MD", city: "Springfield", state: "IL", street: "120 Zqxfb Rd # A" };
check("cause 5, ... a holder related to the page's name counts only for a page the location's own signals tie to the row (its street, the location's phone, its own link): a provider listing's practice lead with no city kept; a lead at the location's own street kept",
  verdictOf(PRACTICE_ROW, "Zqxfb Ear Clinic Physicians", [lead("Zqxfb Ear Clinic: John Asdf MD", null, null)], { pageIsLocation: true }) === null &&
    verdictOf(PRACTICE_ROW, "Zqxfb Ear Clinic Physicians", [lead("Zqxfb Ear Clinic: John Asdf MD", null, null)])?.company === "Zqxfb Ear Clinic: John Asdf MD" &&
    verdictOf(PRACTICE_ROW, "Qwert Clinic", [lead("Another Name", "Springfield", "IL", "120 Zqxfb Road, Springfield, IL")]) === null &&
    relatedNames("ZqxfbQwert", "Zqxfb Qwert", "Springfield", "IL") && !relatedNames("Springfield Zqxfb", "Springfield Qwert", "Springfield", "IL"),
  "");
check("cause 5, ... a holder at the row's street or a block from it is the same location only in the row's town (the review's H3): a lead at '150 Main St, Peoria, IL' or '100 Main St, Plano, TX' is another business's",
  verdictOf({ ...ROW, company: "Zqxfb Pizza" }, "Zqxfb Pizza", [lead("Asdfg Bank", "Peoria", "IL", "150 Main St, Peoria, IL")])?.company === "Asdfg Bank" &&
    verdictOf({ ...ROW, company: "Zqxfb Pizza" }, "Zqxfb Pizza", [lead("Asdfg Bank", "Plano", "TX", "100 Main St, Plano, TX")])?.company === "Asdfg Bank" &&
    verdictOf({ ...ROW, company: "Zqxfb Pizza" }, "Zqxfb Pizza", [lead("Asdfg Bank", "Springfield", "IL", "150 Main St, Springfield, IL")]) === null,
  "");

// Cause 6: the street of a provider's practice.
check("cause 6, streets compared: the same street (units, types' spellings and a direction left out read alike), a block away, another street, none",
  streetCompare("120 Zqxfb Rd # A", "120 Zqxfb Road, Springfield, IL 62701") === "same" && streetCompare("4500 W Qwert Rd", "4526 W Qwert Road, Springfield, IL") === "near" &&
    streetCompare("120 Zqxfb Rd", "3300 E Qwert St, Springfield, IL") === "conflict" && streetCompare("100 W 43rd St", "100 W 43 St, Springfield, IL") === "same" &&
    streetCompare("51000 Qwert Rd. Suite 7", "") === null && streetCompare("Springfield, IL", "120 Zqxfb Rd") === null && streetCompare("100 Main St", "200 Main St") === "conflict" &&
    streetCompare("100 Main St", "100 N Main St") === "same" && streetCompare("210 Qwert Line Rd W B", "210 Qwert Line Rd W, Ste B, Springfield, IL") === "same" &&
    streetCompare("120 Zqxfb Rd", "120 Zqxfb Springfield IL 62701") === "same" && streetCompare("48 West Rd", "48 West Road, Springfield, IL") === "same",
  "");
check("cause 6, ... the review's M4: a direction is part of the street ('100 N Main St' is not '100 S Main St'), so is every word of its name ('100 Oak St' is not '100 Oak Hill Rd', '1200 17th Ave' not '1200 14th Ave'); the type alone is not compared (one road is 'St' in one source, 'Rd' in another)",
  streetCompare("100 N Main St", "100 S Main St") === "conflict" && streetCompare("100 Oak St", "100 Oak Hill Rd") === "conflict" &&
    streetCompare("1200 17th Ave", "1200 14th Ave") === "conflict" && streetCompare("48 West Rd", "48 East Rd") === "conflict" && streetCompare("52 Qwert St", "52 Qwert Rd") === "same",
  "");
const PROVIDER = { company: "Jane Qwert, MD", ...SPR, street: "120 Zqxfb Rd # A", source: "Google Maps", hq: true, phone: "(217) 555-0199", website: "", domain: "" };
const practice = checkPage({ ...PROVIDER, page: { url: fb("zqxfb.ent"), source: "site" },
  contact: { found: true, title: "Zqxfb Ear Clinic", email: "hi@zqxfb-ent.example", phone: "(217) 555-0100", address: "120 Zqxfb Road, Springfield, IL 62701" } });
const otherOffice = checkPage({ company: "Zqxfb Ear Clinic", ...SPR, street: "120 Zqxfb Rd", source: "Google Maps", hq: true, phone: "(217) 555-0199",
  page: { url: fb("zqxfb.ent"), source: "search", title: "Zqxfb Ear Clinic | Springfield IL" },
  contact: { found: true, title: "Zqxfb Ear Clinic", email: "hi@zqxfb-ent.example", phone: "(217) 555-0100", address: "3300 E Qwert St, Springfield, IL 62701" } });
check("cause 6, a practice's page at the provider listing's own street is accepted though its name is the practice's (before: rejected on its name); a searched page at another street in the town is another office (before: accepted)",
  practice.verdict === "email" && practice.why === "at the location's own street" && otherOffice.verdict === "rejected" && /another office or business/.test(otherOffice.why),
  JSON.stringify({ practice, otherOffice }));

// Cause 7: rows whose city is not the company's.
const branch = checkPage({ company: "Zqxfb Pharmacy", ...SPR, source: "AI Ark pull", hq: false, phone: "(512) 555-0100", page: { url: fb("zqxfb.pharmacy"), source: "site" },
  contact: { found: true, title: "Zqxfb Pharmacy", email: "rx@zqxfb-pharmacy.example", phone: "(512) 555-0100", address: "" } });
const branchIl = checkPage({ company: "Zqxfb Pharmacy", ...SPR, source: "AI Ark pull", hq: false, phone: "(217) 555-0100", page: { url: fb("zqxfb.pharmacy"), source: "site" },
  contact: { found: true, title: "Zqxfb Pharmacy", email: "rx@zqxfb-pharmacy.example", phone: "(217) 555-0100", address: "" } });
check("cause 7, an AI Ark branch row's phone is the head office's: a phone match never counts and the page needs its own address in the town (before: accepted on the phone); a person-built row's phone never counts",
  branch.verdict === "rejected" && branch.why === "An AI Ark branch row: the page gives no address in Springfield, IL" && branchIl.verdict === "rejected" &&
    isBranchRow("AI Ark pull", false) && !isBranchRow("Google Maps", false) &&
    rowPhoneIsLocation({ phone: "(217) 555-0100", state: "IL", source: "Google Maps", hq: true }) &&
    !rowPhoneIsLocation({ phone: "(217) 555-0100", state: "IL", source: "AI Ark pull", hq: false }) &&
    rowPhoneIsLocation({ phone: "(217) 555-0100", state: "IL", source: "AI Ark pull", hq: true }) &&
    !rowPhoneIsLocation({ phone: "(217) 555-0100", state: "IL", source: "Find People from LinkedIn (Clay): their company", hq: false }) &&
    rowPhoneIsLocation({ phone: "(217) 555-0100", state: "IL", source: "Find Companies from LinkedIn (Clay)", hq: true }) &&
    !rowPhoneIsLocation({ phone: "(800) 555-0100", state: "IL", source: "Google Maps", hq: true }),
  JSON.stringify({ branch, branchIl }));

// Cause 8: a brand's page for a location's row.
const BRAND = { company: "Zqxfb Fitness", ...SPR, street: "2210 S Qwert Ln", source: "Google Maps", hq: true, phone: "(217) 555-0111",
  website: "https://www.zqxfb-fitness.example/clubs/club.aspx?clubid=9017", domain: "zqxfb-fitness.example" };
const brandPage = (address) => checkPage({ ...BRAND, page: { url: fb("zqxfbfitness"), source: "site" },
  contact: { found: true, title: "Zqxfb Fitness", email: "hq@zqxfb-fitness.example", phone: "(949) 555-0100", address } });
check("cause 8, a brand's page for a row whose website is one location's page: no address rejected (before: accepted); the row's own street accepted; another street in the town rejected",
  brandPage("").verdict === "rejected" && brandPage("").why === "A brand's location page: the page gives no address in Springfield, IL" &&
    brandPage("2210 S Qwert Ln, Springfield, IL 62701").verdict === "email" && brandPage("77 N Qwert Ave, Springfield, IL 62701").verdict === "rejected" &&
    locationPage(BRAND.website) && locationPage("https://zqxfb.example/locations/springfield") && locationPage("zqxfb.example/find-a-store/il") &&
    !locationPage("https://zqxfb.example/about-us") && !locationPage("https://zqxfb.example/"),
  JSON.stringify([brandPage(""), brandPage("77 N Qwert Ave, Springfield, IL 62701")]));

// The row's own links.
const listingNoWord = checkPage({ company: "Zqxfb Qwert Society - Gamma Chapter", ...SPR, page: { url: fb("qwertygamma"), source: "listing" },
  contact: { found: true, title: "UZQ Lodge", email: "hi@uzq-lodge.example", address: "" } });
const redirectOther = checkPage({ company: "Zqxfb Shine", ...SPR, page: { url: fb("qwert.brand"), source: "redirect" },
  contact: { found: true, title: "Qwert Brand", email: "hi@qwert-brand.example", address: "1 Qwert St, Springfield, IL 62701" } });
check("the row's own website on record is its page: a listing is taken whatever its name (before: rejected for sharing no word); a redirect to another business's page still needs a word, the street or the phone",
  listingNoWord.verdict === "email" && redirectOther.verdict === "rejected", JSON.stringify({ listingNoWord, redirectOther }));

// The C8 fix's review (2026-12-22): a block away in another town, a mall's page, a franchise's page, missing inputs, the nits.
const PIZZA = { company: "Zqxfb Pizza", ...SPR, phone: "(217) 555-0142", street: "100 Main St", website: "https://zqxfbpizza.example/", domain: "zqxfbpizza.example", source: "Google Maps", hq: null };
const pizzaPage = (source, address, extra = {}) => checkPage({ ...PIZZA, page: { url: fb("zqxfbpizza.elsewhere"), source, title: "Zqxfb Pizza | Springfield IL" },
  contact: { found: true, title: "Zqxfb Pizza", email: "hello@zqxfbpizza.example", phone: "(309) 555-0199", address, ...extra } });
check("the review's H3: a page a block from the row's street in another town is that town's (before: accepted 'within a block'); in the town, or naming no town, a block away still counts",
  pizzaPage("site", "150 Main St, Peoria, IL 61602").verdict === "rejected" && pizzaPage("search", "150 Main St, Peoria, IL 61602").why === "The page's address is in Peoria, IL, not Springfield, IL: another location's page" &&
    pizzaPage("site", "150 Main St, Springfield, IL 62701").verdict === "email" && pizzaPage("site", "150 Main St, IL 62701").why === "its address is within a block of the location's street",
  JSON.stringify([pizzaPage("site", "150 Main St, Peoria, IL 61602"), pizzaPage("site", "150 Main St, IL 62701")]));
const TENANT = { company: "Qwert Nails", ...SPR, phone: "(217) 555-0142", street: "100 Zqxfb Plaza Dr Suite 12", website: "https://qwertnails.example/", domain: "qwertnails.example", source: "Google Maps", hq: null };
const mall = checkPage({ ...TENANT, page: { url: fb("zqxfbplaza"), source: "site" },
  contact: { found: true, title: "Zqxfb Plaza", email: "leasing@zqxfbplaza.example", phone: "(217) 555-0100", address: "100 Zqxfb Plaza Dr, Springfield, IL 62701", website: "https://zqxfbplaza.example" } });
const tenantOwn = checkPage({ ...TENANT, page: { url: fb("qwertnails"), source: "site" },
  contact: { found: true, title: "Qwert Nail Studio", email: "hi@qwertnails.example", phone: "(217) 555-0100", address: "100 Zqxfb Plaza Dr, Springfield, IL 62701" } });
const providerNoTie = checkPage({ company: "Jane Qwert, MD", ...SPR, street: "120 Zqxfb Rd # A", source: "Google Maps", hq: true, phone: "(217) 555-0199", website: "", domain: "",
  page: { url: fb("zqxfb.ent"), source: "site" }, contact: { found: true, title: "Zqxfb Ear Clinic", email: "hi@zqxfb-ent.example", phone: "(217) 555-0100", address: "120 Zqxfb Road, Springfield, IL 62701" } });
check("the review's M4: a page at the row's street is accepted with no name check only when its name shares a word of the company's own, it shows the row's own site, or the row is a provider's listing: a mall's page at its tenant's street is not (before: accepted)",
  mall.verdict === "rejected" && /does not name the company/.test(mall.why) && tenantOwn.verdict === "email" && tenantOwn.why === "at the location's own street" &&
    providerNoTie.verdict === "email" && providerNoTie.why === "at the location's own street" &&
    providerListing("Jane Qwert, MD", "Google Maps") && providerListing("Dr. Jane Qwert", "Google Maps") && providerListing("Qwert Jane D.C.", "Google Maps") &&
    !providerListing("Zqxfb Law, P.A.", "Google Maps") && !providerListing("Zqxfb Movers D.C.", "Google Maps") && !providerListing("Jane Qwert, MD", "AI Ark pull") &&
    sharesOwnWord("Qwert Nails", "Qwert Nail Studio", "Springfield", "IL") && !sharesOwnWord("Qwert Nails", "Zqxfb Plaza", "Springfield", "IL") &&
    !sharesOwnWord("Springfield Nails", "Springfield Pizza", "Springfield", "IL"),
  JSON.stringify({ mall, tenantOwn, providerNoTie }));
const FRANCHISE = { company: "Zqxfb Movers", ...SPR, phone: "(217) 555-0142", website: "https://zqxfbmovers.example/movers/il/springfield", domain: "zqxfbmovers.example", source: "Google Maps", hq: null };
const franchise = (phone, source = "search") => checkPage({ ...FRANCHISE, page: { url: fb("zqxfbmoverspeoria"), source, title: "Zqxfb Movers Peoria" },
  contact: { found: true, title: "Zqxfb Movers Peoria", email: "peoria@zqxfbmovers.example", phone, address: "" } });
check("the review's M5: a searched page with no address needs the location's own area code, not any number of the state, and not the row's own site (a franchise's pages share it): another town's franchise page is rejected (before: accepted); a site-linked page keeps the state's rule",
  franchise("(309) 555-0177").verdict === "rejected" && /area code \(309\) is not the location's \(217\)/.test(franchise("(309) 555-0177").why) &&
    franchise("(217) 555-0177").verdict === "email" && franchise("(309) 555-0177", "site").verdict === "email" &&
    checkPage({ ...FRANCHISE, source: "Find People from LinkedIn (Clay): their company", page: { url: fb("zqxfbmovers"), source: "search", title: "Zqxfb Movers" },
      contact: { found: true, title: "Zqxfb Movers", email: "hi@zqxfbmovers.example", phone: "(217) 555-0177", address: "" } }).verdict === "rejected",
  JSON.stringify([franchise("(309) 555-0177"), franchise("(217) 555-0177")]));
const branchStale = (address) => checkPage({ company: "Zqxfb Pharmacy", ...SPR, phone: "(312) 555-0100", page: { url: fb("zqxfbpharmacy.chicago"), source: "site" },
  contact: { found: true, title: "Zqxfb Pharmacy", email: "rx@zqxfb-pharmacy.example", phone: "(312) 555-0100", address } });
check("the review's L1: a row whose source is not known (a table compiled before rules 2) never passes a page on its phone, and a page with no address is rejected: missing inputs only make the check stricter",
  !rowPhoneIsLocation({ phone: "(217) 555-0142", state: "IL", source: "", hq: null }) && branchStale("9 Qwert Ave, Chicago, IL 60601").verdict === "rejected" &&
    branchStale("").why === "The row's source is not known (its table is not recompiled yet): the page gives no address in Springfield, IL",
  JSON.stringify([branchStale("9 Qwert Ave, Chicago, IL 60601"), branchStale("")]));
check("the review's nits: Google's note is cut only as Google writes it ('Dog missing: ...' kept); a live video is a post; 'Saint' reads 'St'; 'A-1' reads 'A1'; a trade word may be added to a name with one ('Zqxfb Dental Care'), never another word ('Zqxfb Family Dental', 'Zqxfb Dental Group')",
  cleanSnippet("Dog missing: last seen near Springfield, IL") === "Dog missing: last seen near Springfield, IL" && resultKind(`${fb("zqxfbshine")}live_videos/`) === "post" &&
    strictName("St. Zqxfb Church", "Saint Zqxfb Church", "Springfield", "IL").exact && strictName("A1 Zqxfb", "A-1 Zqxfb", "Springfield", "IL").exact &&
    strictName("Zqxfb Dental", "Zqxfb Dental Care", "Springfield", "IL").ok && !strictName("Zqxfb Dental", "Zqxfb Family Dental", "Springfield", "IL").ok &&
    !strictName("Zqxfb Dental", "Zqxfb Dental Group", "Springfield", "IL").ok && !strictName("Zqxfb LLC", "Zqxfb Plumbing", "Springfield", "IL").ok,
  "");

// The re-review of the fix (2026-12-22): a town spelled like a state or written after the street (F1), a tenant named
// after its mall (F4).
check("the re-review's F1: the words after a street's type in its own part, as written (units and floors after it cut; none for a street with no type, whose name may run on into its town)",
  same(streetTail("150 Main St Peoria IL 61602"), ["Peoria", "IL", "61602"]) && same(streetTail("150 N Main St W Ste 4 Peoria"), ["Peoria"]) &&
    same(streetTail("150 Main St 3rd Floor"), []) && same(streetTail("150 Main St Fl 2 Peoria"), ["Peoria"]) && same(streetTail("100 Center St Peoria"), ["Peoria"]) &&
    same(streetTail("1000 Broadway New York NY 10001"), []) && same(streetTail("Main St Peoria"), []) && same(streetTail("100 Zqxfb Plaza Dr Suite 12"), []),
  "");
const BKLYN = { ...PIZZA, city: "Brooklyn", state: "NY", phone: "(718) 555-0142", street: "1000 Broadway" };
const bkPage = (address, row = BKLYN) => checkPage({ ...row, page: { url: fb("zqxfbpizza.elsewhere"), source: "site" },
  contact: { found: true, title: "Zqxfb Pizza", email: "hello@zqxfbpizza.example", phone: "(309) 555-0199", address } });
const nevada = checkPage({ ...PIZZA, state: "MO", phone: "(417) 555-0142", page: { url: fb("zqxfbpizza.elsewhere"), source: "site" },
  contact: { found: true, title: "Zqxfb Pizza", email: "hello@zqxfbpizza.example", phone: "(309) 555-0199", address: "150 Main St, Nevada, MO 64772" } });
check("the re-review's F1: an address naming a town spelled like a state ('New York, NY', 'Nevada, MO') or written after the street with no comma ('150 Main St Peoria, IL') names another town: a block away, or at the row's own number, it is that town's (before: accepted, 'within a block' or 'at the location's own street')",
  bkPage("1050 Broadway, New York, NY 10001").verdict === "rejected" && bkPage("1000 Broadway, New York, NY 10001").verdict === "rejected" &&
    bkPage("1000 Broadway, New York, NY, United States, New York").verdict === "rejected" && nevada.verdict === "rejected" &&
    pizzaPage("site", "150 Main St Peoria, IL 61602").verdict === "rejected" && pizzaPage("site", "100 Main St Peoria IL 61602").verdict === "rejected" &&
    pizzaPage("site", "150 Main Street Peoria Illinois").verdict === "rejected" && pizzaPage("site", "100 Main St, Peru, IL").verdict === "rejected",
  JSON.stringify([bkPage("1050 Broadway, New York, NY 10001"), bkPage("1000 Broadway, New York, NY 10001"), nevada, pizzaPage("site", "150 Main St Peoria, IL 61602")]));
check("... New York read as the location job reads it (city-aliases.mjs): with no ZIP or a Manhattan ZIP it is Manhattan, with another New York City, which covers its boroughs; a block away still needs an address naming no town; the row's town written after its street, a unit after the street, or no town at all, as before",
  bkPage("1000 Broadway, New York, NY 11201").why === "at the location's own street" && bkPage("1050 Broadway, New York, NY 11201").verdict === "rejected" &&
    bkPage("1000 Broadway, New York, NY", { ...BKLYN, city: "Manhattan" }).why === "at the location's own street" &&
    bkPage("1000 Broadway, Brooklyn, NY", { ...BKLYN, city: "New York City" }).why === "at the location's own street" &&
    bkPage("1000 Broadway, Brooklyn, NY", { ...BKLYN, city: "New York" }).verdict === "rejected" &&
    pizzaPage("site", "100 Main St W Springfield IL 62701").why === "at the location's own street" && pizzaPage("site", "100 Main St Ste 4, IL 62701").why === "at the location's own street" &&
    pizzaPage("site", "150 Main St Ste 4, IL 62701").why === "its address is within a block of the location's street" &&
    pizzaPage("site", "100 Main St, Springfield, IL, United States, Illinois").why === "at the location's own street",
  JSON.stringify([bkPage("1000 Broadway, New York, NY 11201"), bkPage("1000 Broadway, New York, NY", { ...BKLYN, city: "Manhattan" })]));
const BK_ROW = { company: "Zqxfb Pizza", city: "Brooklyn", state: "NY", street: "1000 Broadway" };
check("... and a holder's address alike: a lead with no city at '1000 Broadway, New York, NY 10001' is not a Brooklyn row's location (before: the same location), at '..., New York, NY 11201' it is; a lead at '100 Main St Peoria, IL 61602' is not a Springfield row's",
  verdictOf(BK_ROW, "Zqxfb Pizza", [lead("Asdfg Bank", null, "NY", "1000 Broadway, New York, NY 10001")])?.company === "Asdfg Bank" &&
    verdictOf(BK_ROW, "Zqxfb Pizza", [lead("Asdfg Bank", null, "NY", "1000 Broadway, New York, NY 11201")]) === null &&
    verdictOf(BK_ROW, "Zqxfb Pizza", [lead("Asdfg Bank", null, "NY", "1050 Broadway, New York, NY 11201")])?.company === "Asdfg Bank" &&
    verdictOf({ ...ROW, company: "Zqxfb Pizza" }, "Zqxfb Pizza", [lead("Asdfg Bank", null, "IL", "100 Main St Peoria, IL 61602")])?.company === "Asdfg Bank" &&
    verdictOf({ ...ROW, company: "Zqxfb Pizza" }, "Zqxfb Pizza", [lead("Asdfg Bank", null, "IL", "150 Main St, IL 62701")]) === null,
  "");
const PLAZA_TENANT = { ...TENANT, company: "Zqxfb Plaza Nails", website: "https://zqxfbplazanails.example/", domain: "zqxfbplazanails.example" };
const plazaPage = (source, title = "Zqxfb Plaza", email = "leasing@zqxfbplaza.example") => checkPage({ ...PLAZA_TENANT,
  page: { url: fb("zqxfbplaza"), source, title: source === "search" ? `${title} - Springfield, IL` : undefined },
  contact: { found: true, title, email, phone: "(217) 555-0100", address: "100 Zqxfb Plaza Dr, Springfield, IL 62701", website: "https://zqxfbplaza.example" } });
check("the re-review's F4: a tenant named after its mall: the mall's page at its street shares a word of the tenant's own name but not its trade, so it is not accepted at the street (before: accepted), linked from the site or searched; the tenant's own page with its trade, or with the tenant's own site, still is",
  plazaPage("site").verdict === "rejected" && plazaPage("search").verdict === "rejected" &&
    plazaPage("site", "Zqxfb Plaza Nail Spa", "hi@zqxfbplazanailspa.example").why === "at the location's own street" &&
    plazaPage("site", "Zqxfb Plaza", "hi@zqxfbplazanails.example").why === "at the location's own street",
  JSON.stringify([plazaPage("site"), plazaPage("search")]));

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
  inputs: { query: q.query, company: "Zqxfb Shine Cleaning" }, env: ENV, db: fakeDb({ lost: 2 }), settings: settings(), table: { client_tag: "FBTEST_A" },
  row: { id: 7 }, column: { key: "facebook_search" },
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
  inputs: { query: q.query, company: "Zqxfb Shine Cleaning" }, env: ENV, db: sentAgainDb, settings: settings(), table: { client_tag: "FBTEST_A" },
  row: { id: 7 }, column: { key: "facebook_search" },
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
    /^hello@zqxfb-shine\.example from https:\/\/www\.facebook\.com\/zqxfb\.shine\.northfield\/ \(search result 3\): named 'Zqxfb Shine Cleaning - Northfield', at '100 Main St, Northfield, IL 60093'; its address is in Northfield, IL$/.test(emailCell.why) &&
    emailCell.rules === 2 &&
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
    outcomeOf(otherBusiness) === FACEBOOK_OUTCOMES.rejected && /^The page's website \(zqxfb-bakery\.example\) is another business's: the company's own site is zqxfb-shine\.example$/.test(otherBusiness.cell("facebook_email")?.value?.why ?? "") &&
    [rejected, noEmail, noPage, otherBusiness].every((p) => p.db.writes.length === 0 && p.cell("facebook_email_write_to")?.status === "skipped"),
  JSON.stringify([rejected, noEmail, noPage, otherBusiness].map((p) => [outcomeOf(p), p.cell("facebook_email")?.value?.why])));
fresh();
/** The holders statement's rows: another city's location of the same company holds the address (a contact). */
const southfield = { kind: "contact", id: "5", company: "Zqxfb Shine Cleaning", city: "Southfield", state: "IL", street: null, company_row_id: "99", moved_from: null, found: "claygent_1", fb_rows: null };
const sharedAddress = await pass(base(), { db: fakeDb({ holders: () => [southfield] }) });
const ownAddress = await pass(base(), { db: fakeDb({ holders: () => [{ kind: "own" }, southfield] }) });
check("an address another city's location already has as its general email: rejected (another business's or another location's); a row's own kept",
  sharedAddress.cell("facebook_email")?.value?.why === "hello@zqxfb-shine.example is already the general email of 'Zqxfb Shine Cleaning' (Southfield, IL): another business's or another location's address" &&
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

// Rules 2 through runRow: the check's new inputs compiled and read.
const pageCol = FB_COLS.find((c) => c.key === "facebook_page");
const checkCol = FB_COLS.find((c) => c.key === "facebook_email");
check("(setup) rules 2's inputs compiled: the pick reads the row's phone, website and domain; the check the office's street, the website, the domain, the source and the head office",
  pageCol.inputs.phone === "{{phone}}" && pageCol.inputs.website === "{{website}}" && pageCol.inputs.domain === "{{use_domain}}" &&
    checkCol.inputs.street === "{{office}}?.office?.street" && checkCol.inputs.website === "{{website}}" && checkCol.inputs.domain === "{{use_domain}}" &&
    checkCol.inputs.source === "{{source}}" && checkCol.inputs.hq === "{{office}}?.hq" && COLUMNS.some((c) => c.key === "office" && c.kind === "input"),
  JSON.stringify({ page: pageCol.inputs, check: checkCol.inputs }));
const SPRINGFIELD = (over = {}) => base({ use_city: "Springfield", office: { hq: true, office: { street: "120 Zqxfb Rd # A", city: "Springfield", state: "IL" } }, source: "Google Maps", ...over });
fresh();
setFacebookDeps({ keyLists: async () => ({ freemail: new Set(), excluded: new Set(), shared: new Set(), splits: new Map() }) });
const entDb = () => {
  const d = fakeDb();
  d.runs.push({ row_id: 61, column_key: "email_extraction_claygent", request: { pages: { start: "https://zqxfb-ent.example/", facebook: [fb("zqxfb.ent.springfield")] } } });
  return d;
};
const provider = SPRINGFIELD({ company: "Jane Qwert MD", phone: "(217) 555-0199", website: "https://zqxfb-ent.example/", use_domain: "zqxfb-ent.example" });
const atStreet = await pass(provider, { db: entDb(), rowId: 61 });
check("a provider listing's practice page, linked from its own site, at the listing's own street: accepted though its name is the practice's (cause 6)",
  atStreet.cell("facebook_link")?.value?.source === "site" && atStreet.cell("facebook_email")?.value?.verdict === "email" &&
    /at the location's own street$/.test(atStreet.cell("facebook_email")?.value?.why ?? "") && outcomeOf(atStreet) === FACEBOOK_OUTCOMES.sent,
  JSON.stringify(atStreet.cell("facebook_email")?.value));
const oldCheckCol = { ...checkCol, inputs: Object.fromEntries(Object.entries(checkCol.inputs).filter(([k]) => !["street", "website", "domain", "source", "hq"].includes(k))) };
const staleCols = COLUMNS.map((c) => (c.key === "facebook_email" ? oldCheckCol : c));
fresh();
const staleStreet = await pass(provider, { db: entDb(), rowId: 61, columns: staleCols });
check("... on a table not recompiled yet (no street, website, source or head-office input) the same page is rejected: missing inputs make the check stricter, never looser",
  staleStreet.cell("facebook_email")?.value?.verdict === "rejected" && /does not name the company/.test(staleStreet.cell("facebook_email")?.value?.why ?? ""),
  JSON.stringify(staleStreet.cell("facebook_email")?.value));
setFacebookDeps({});
fresh();
const otherState = await pass(SPRINGFIELD({ company: "Zqxfb Box Co", phone: "(804) 555-0100", source: "AI Ark pull", website: undefined, use_domain: undefined }));
const localBakery = await pass(SPRINGFIELD({ company: "Zqxfb Local Bakery", phone: "(217) 555-0100", website: undefined, use_domain: undefined }));
fresh();
const otherArea = await pass(SPRINGFIELD({ company: "Zqxfb Local Bakery", phone: "(309) 555-0100", website: undefined, use_domain: undefined }));
check("through runRow: a page in another state at the row's own phone is rejected (cause 4); a searched page with no address and a phone of the location's own area code is accepted (cause 3), one of another area code of the state is not (the review's M5)",
  otherState.cell("facebook_email")?.value?.why === "The page's address is in VA, not Springfield, IL" && outcomeOf(otherState) === FACEBOOK_OUTCOMES.rejected &&
    localBakery.cell("facebook_email")?.value?.verdict === "email" && /no address, and its phone is a local IL number$/.test(localBakery.cell("facebook_email")?.value?.why ?? "") &&
    otherArea.cell("facebook_email")?.value?.verdict === "rejected" && /area code \(217\) is not the location's \(309\)/.test(otherArea.cell("facebook_email")?.value?.why ?? ""),
  JSON.stringify({ otherState: otherState.cell("facebook_email")?.value, localBakery: localBakery.cell("facebook_email")?.value, otherArea: otherArea.cell("facebook_email")?.value }));

// ── F3b. Free links first: the page search's own switch (facebook_emails.search) ──
section("F3b. Free links first (facebook_emails.search): no page search unless it is true");
const keyAs = (v) => settings({ search: v });
check("the key: missing, false, or any value but true (\"true\", 1, \"yes\", null, an object) reads as off; true as on; and only for a client facebook_emails is on for (a sub-switch of it, failing closed)",
  SETTINGS_DEFAULTS.facebook_emails.search === false && FLAGS.includes("facebook_search") &&
    [undefined, false, "true", 1, "yes", null, {}].every((v) => keyAs(v).facebook_emails.search === false && !flagOn(keyAs(v), "facebook_search", "FBTEST_A")) &&
    keyAs(true).facebook_emails.search === true && flagOn(keyAs(true), "facebook_search", " fbtest_a ") && flagOn(keyAs(undefined), "facebook_emails", "FBTEST_A") &&
    !flagOn(settings({ on: false }), "facebook_search", "FBTEST_A") && !flagOn(settings({ listed: [] }), "facebook_search", "FBTEST_A") &&
    !flagOn(settings({ tags: [] , listed: ["FBTEST_A"] }), "facebook_search", "FBTEST_A") && settingsFrom([]).facebook_emails.search === false,
  JSON.stringify([undefined, false, "true", 1, true].map((v) => keyAs(v).facebook_emails)));
check("... the step's own answer to the engine (searchHeldBack): its words while off (a missing key, false, no settings, no client), null while on",
  searchHeldBack({ settings: keyAs(undefined), table: { client_tag: "FBTEST_A" } }) === SEARCH_OFF_NOTE &&
    searchHeldBack({ settings: keyAs(false), table: { client_tag: "FBTEST_A" } }) === SEARCH_OFF_NOTE &&
    searchHeldBack({ settings: null, table: { client_tag: "FBTEST_A" } }) === SEARCH_OFF_NOTE && searchHeldBack({ settings: keyAs(true), table: null }) === SEARCH_OFF_NOTE &&
    searchHeldBack({ settings: keyAs(true), table: { client_tag: "FBTEST_A" } }) === null && /^No free Facebook link/.test(SEARCH_OFF_NOTE) &&
    ACTIONS.anyapi_google_search.heldBack === searchHeldBack && Object.entries(ACTIONS).filter(([, a]) => typeof a.heldBack === "function").length === 1);

/** The Facebook cells after the search, as a pass left them: every one skipped, "Run condition not met". */
const AFTER_SEARCH = ["facebook_page", "facebook_page_contact", "facebook_email", "facebook_email_write_to"];
const endsAtNoLink = (p) =>
  p.sent.length === 0 && p.cell("facebook_link")?.status === "empty" && /^No free Facebook link: /.test(p.cell("facebook_link")?.note ?? "") &&
  p.cell("facebook_search")?.status === "skipped" && p.cell("facebook_search")?.note === SEARCH_OFF_NOTE && p.cell("facebook_search")?.value === null &&
  AFTER_SEARCH.every((k) => p.cell(k)?.status === "skipped" && p.cell(k)?.note === "Run condition not met") &&
  p.res.needsKey === 0 && p.res.errors === 0 && p.res.calls === 0 && p.res.retryable === null && p.db.runs.length === 0 && p.db.memory.size === 0 &&
  p.db.writes.length === 0 && p.db.taken === 0 && outcomeOf(p) === "No general email found";
fresh();
const searchOff = await pass(base(), { s: keyAs(false) });
const keyMissing = await pass(base(), { s: keyAs(undefined) });
const notTrue = await pass(base(), { s: keyAs("true") });
check("page searches off, a row with no free link: no request at all; the search skipped with its words ('No free Facebook link, and page searches are off ...'), the page, its read, the check and the write-to not run; no run record, no call taken, nothing remembered or written; the row does not wait; its outcome what it was",
  [searchOff, keyMissing, notTrue].every(endsAtNoLink),
  JSON.stringify([searchOff, keyMissing, notTrue].map((p) => ({ sent: p.sent.length, link: p.cell("facebook_link")?.note, search: p.cell("facebook_search"), page: p.cell("facebook_page")?.note, res: p.res, outcome: outcomeOf(p) }))));
const capZeroOff = await pass(base(), { s: settings({ search: false, cap: 0 }) });
const keylessOff = await pass(base(), { s: keyAs(false), env: {} });
check("... at a cap of 0 too (the row ends, it never waits for a search it will not make), and with no key (held back before the key is looked at)",
  endsAtNoLink(capZeroOff) && endsAtNoLink(keylessOff),
  JSON.stringify({ cap0: [capZeroOff.cell("facebook_search"), capZeroOff.res], keyless: [keylessOff.cell("facebook_search"), keylessOff.res] }));
// A search answer saved in the row's own cell, and one the shared memory remembers for its query: neither is read.
fresh();
const onFirst = await pass(base(), { rowId: 81 });
const saved = onFirst.cell("facebook_search");
const memoryBefore = onFirst.db.memory.size;
const offSaved = await pass({ ...base(), facebook_search: saved?.value }, { s: keyAs(false), db: onFirst.db, rowId: 81 });
const offRemembered = await pass(base({ client_tag: "FBTEST_B" }), { tag: "FBTEST_B", s: settings({ tags: ["FBTEST_A", "FBTEST_B"], search: false }), db: onFirst.db, rowId: 82 });
check("... a search the row saved before and one the shared memory remembers for the same query: neither is read (held back before the cell cache and the memory), so no searched page is picked or read, even from memory",
  saved?.status === "done" && onFirst.sent.map((r) => r.api).join() === "google.search,facebook.page_contact" && memoryBefore === 2 &&
    [offSaved, offRemembered].every((p) => p.sent.length === 0 && p.cell("facebook_search")?.status === "skipped" && p.cell("facebook_search")?.note === SEARCH_OFF_NOTE &&
      AFTER_SEARCH.every((k) => p.cell(k)?.status === "skipped") && p.res.needsKey === 0 && outcomeOf(p) === "No general email found") &&
    onFirst.db.memory.size === memoryBefore && onFirst.db.writes.length === 1,
  JSON.stringify({ saved: saved?.status, offSaved: offSaved.cell("facebook_search"), offRemembered: offRemembered.cell("facebook_search"), page: offRemembered.cell("facebook_page_contact") }));

fresh();
const listingOff = await pass(listingRow, { s: keyAs(false) });
check("page searches off, a Maps listing that links its page: the free link, its page read (the one AnyAPI call), the address accepted and written, 'Facebook email sent to checks', as with them on",
  listingOff.cell("facebook_link")?.value?.source === "listing" && listingOff.cell("facebook_search")?.note === "Run condition not met" &&
    listingOff.sent.length === 1 && listingOff.sent[0].api === "facebook.page_contact" && listingOff.cell("facebook_email")?.value?.verdict === "email" &&
    listingOff.cell("facebook_email_write_to")?.value?.written === 1 && listingOff.db.writes[0]?.cells?.found_in === "facebook" && outcomeOf(listingOff) === FACEBOOK_OUTCOMES.sent,
  JSON.stringify({ link: listingOff.cell("facebook_link")?.value, sent: listingOff.sent.map((r) => r.api), email: listingOff.cell("facebook_email")?.value?.verdict }));
fresh();
setFacebookDeps({ keyLists: async () => ({ freemail: new Set(), excluded: new Set(), shared: new Set(), splits: new Map() }) });
const siteOff = await pass(base(), { s: keyAs(false), db: withSiteLinks(), rowId: 51 });
const redirectOff = await pass(base({ website: undefined, check_if_url_is_valid: { valid: true, url: fb("zqxfb.shine.northfield") } }), { s: keyAs(undefined), rowId: 54 });
setFacebookDeps({});
check("... and a link on the company's own site, or its website's redirect, with page searches off (or the key missing): that page read, no search",
  siteOff.cell("facebook_link")?.value?.source === "site" && siteOff.sent.map((r) => r.api).join() === "facebook.page_contact" &&
    siteOff.cell("facebook_email")?.value?.verdict === "email" && redirectOff.cell("facebook_link")?.value?.source === "redirect" &&
    redirectOff.sent.map((r) => r.api).join() === "facebook.page_contact" && redirectOff.cell("facebook_search")?.note === "Run condition not met",
  JSON.stringify({ site: [siteOff.cell("facebook_link")?.value?.source, siteOff.sent.map((r) => r.api)], redirect: [redirectOff.cell("facebook_link")?.value?.source, redirectOff.sent.map((r) => r.api)] }));
fresh();
const onAgain = await pass(base(), { s: keyAs(true), rowId: 83 });
check("page searches on (true): as before, the search sent and its page read and accepted",
  onAgain.sent.map((r) => r.api).join() === "google.search,facebook.page_contact" && onAgain.cell("facebook_email")?.value?.verdict === "email" && outcomeOf(onAgain) === FACEBOOK_OUTCOMES.sent,
  JSON.stringify(onAgain.sent.map((r) => r.api)));
fresh();
const direct = await FACEBOOK_ACTIONS.anyapi_google_search.run({
  inputs: { query: "Zqxfb Shine Cleaning Northfield IL facebook", company: "Zqxfb Shine Cleaning" }, env: ENV, db: fakeDb(), settings: keyAs(false), table: { client_tag: "FBTEST_A" },
  row: { id: 7 }, column: { key: "facebook_search" },
});
const directNoSettings = await FACEBOOK_ACTIONS.anyapi_google_search.run({
  inputs: { query: "Zqxfb Shine Cleaning Northfield IL facebook", company: "Zqxfb Shine Cleaning" }, env: ENV, db: fakeDb(), table: { client_tag: "FBTEST_A" },
  row: { id: 7 }, column: { key: "facebook_search" },
});
check("the action itself also holds the search back while it is off, or with no settings at all (failing closed): skipped with its words, nothing sent",
  direct.status === "skipped" && direct.note === SEARCH_OFF_NOTE && directNoSettings.status === "skipped" && directNoSettings.note === SEARCH_OFF_NOTE &&
    standin.state.requests.length === 0,
  JSON.stringify({ direct, directNoSettings }));

// ── F4. The re-check (facebook-recheck.mjs), no database and no network ──────
section("F4. The re-check of rows already worked (facebook-recheck.mjs): no database, no network, no paid call");
const guard = installFetchGuard();
const CMAP = new Map(COMPILED.map((c) => [c.key, c]));
const NOCAP = CAP_NOT_SET.anyapi_calls;
/** A stored cell. */
const done = (value, extra = {}) => ({ status: "done", value, display: null, note: null, input_hash: null, updated_at: "2026-12-18T22:10:00.000Z", ...extra });
/** A row the Facebook steps worked under rules 1: its inputs, its six cells as stored, its Facebook General rows. */
function workedRow(id, { values = {}, link = null, search = null, pick = null, contact = undefined, check: verdict, write = null, general = [], runStatus = "done", clientTag = "FBTEST_A" }) {
  const v = {
    passes_filters: true, safe_to_run: true, held_usable: false, in_area: true, rule_match: false, exclusion_large_company_check: true, never_contact: false,
    held_people: { count: 0 }, use_state: "IL", client_tag: clientTag, source: "Google Maps", ...values,
  };
  const cells = new Map(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, done(x)]));
  cells.set("facebook_link", link ? done(link) : { status: "empty", value: null, note: "No free Facebook link" });
  if (search) cells.set("facebook_search", done(search));
  else cells.set("facebook_search", { status: "skipped", value: null, note: "Run condition not met" });
  cells.set("facebook_page", done(pick));
  if (contact !== undefined) cells.set("facebook_page_contact", contact === null ? { status: "skipped", value: null, note: "Run condition not met" } : done(contact));
  cells.set("facebook_email", done(verdict));
  if (write) cells.set("facebook_email_write_to", done(write));
  return { id, tableId: "t-fb", clientTag, runStatus, cells, general };
}
/** A Facebook General row as the General side holds it: its key names the address it holds ("w:<company row>:<address>"). */
const gen = (id, email, contact = {}, found_in = "facebook", run_status = "done") => ({
  id: String(id), row_key: `w:x:${email}`, run_status, found_in,
  contact: { verdict: "approved", usable: true, held: false, outcome: "Approved", promote_state: null, lead_id: null, lead_exists: false, auto_push_state: null,
    auto_push_batch_id: null, company_row_id: null, moved_from: null, promoting: false, ...contact },
});
const ctxOf = ({ memory = new Map(), holders = new Map(), kept = new Map(), scope = new Set(), noNew = false, columns = CMAP, capWords = NOCAP, link = null } = {}) => ({
  columns, day: "2026-12-22", capWords, scope, kept, noNew, link,
  // The shared memory: page reads by their page key, searches as "search|<query>".
  memory: async (key, kind = "facebook_page_contact_v1") => memory.get(kind === "facebook_search_v1" ? `search|${key}` : key) ?? null,
  holders: async (email) => ({ own: false, holders: holders.get(email) ?? [] }),
});
const SP = { company: "x", use_city: "Springfield", use_state: "IL", office: { hq: true, office: { street: "1 Qwert St", city: "Springfield", state: "IL" } } };
const northfieldResults = fbWorld().searches["zqxfb shine cleaning northfield il facebook"].map((r, i) => ({ position: i + 1, ...r }));
const northfieldPage = { found: true, ...fbWorld().pages["slug:zqxfb.shine.northfield"] };
const pick1 = (slug, position) => ({ url: fb(slug), link: fb(slug), page_key: `slug:${slug}`, source: "search", position, why: `Search result ${position}` });
const sitePick = (slug) => ({ url: fb(slug), link: fb(slug), page_key: `slug:${slug}`, source: "site", why: "The company's own site links this page" });
const accepted = (email, url, source = "search") => ({ verdict: "email", email, page_url: url, source, why: "x", urlsAndEmails: [{ type: "email", value: email, found_in: "facebook" }] });

const rowA = workedRow(1, {
  values: { company: "Zqxfb Shine Cleaning", use_city: "Northfield", office: { hq: true, office: { street: "100 Main St", city: "Northfield", state: "IL" } }, phone: "(217) 555-0142" },
  search: { results: northfieldResults }, pick: pick1("zqxfb.shine.northfield", 3), contact: northfieldPage,
  check: accepted("hello@zqxfb-shine.example", fb("zqxfb.shine.northfield")), write: { written: 1, rows: [9001], capped: 0 }, general: [gen(9001, "hello@zqxfb-shine.example")],
});
const planA = await planRow(rowA, ctxOf());
check("a row the new rules judge as before (the same page, the same address): unchanged, nothing written",
  planA.action === "unchanged" && planA.from === "email" && planA.to === "email" && Object.keys(planA.cells).length === 0 && planA.retract.length === 0,
  JSON.stringify(planA));

const rowB = workedRow(2, {
  values: { ...SP, company: "Zqxfb Toll Shine", phone: "" }, link: sitePick("zqxfb.toll.shine"), pick: sitePick("zqxfb.toll.shine"),
  contact: { found: true, title: "Zqxfb Toll Shine", email: "hi@zqxfb-toll.example", phone: "(800) 555-0100", address: "" },
  check: accepted("hi@zqxfb-toll.example", fb("zqxfb.toll.shine"), "site"), write: { written: 1, rows: [9002], capped: 0 },
  general: [gen(9002, "hi@zqxfb-toll.example", { promote_state: "added", lead_id: "00000000-0000-4000-8000-00000000a001", lead_exists: true, auto_push_state: "pushed" })],
});
const planB = await planRow(rowB, ctxOf());
check("an accepted page the new rules reject (no address, a toll-free phone): its General row taken back, the write-to 'Taken back', the Outcome 'Facebook page not this location's', every cell keeping its old one",
  planB.action === "retract" && same(planB.retract, ["9002"]) && planB.to === "rejected" && planB.cells.facebook_email?.value?.verdict === "rejected" &&
    planB.cells.facebook_email.value.was?.value?.verdict === "email" && planB.cells.facebook_email_write_to?.display === "Taken back" &&
    same(planB.cells.facebook_email_write_to?.value?.retracted, [9002]) && planB.cells.company_outcome?.value === FACEBOOK_OUTCOMES.rejected &&
    planB.outcome === FACEBOOK_OUTCOMES.rejected && planB.cells.facebook_email.note.startsWith("Re-checked 2026-12-22 (the C8 fix): ") &&
    planB.cells.facebook_page?.value?.rules === 2,
  JSON.stringify(planB));

const rowC = workedRow(3, {
  values: { ...SP, company: "Zqxfb Group" },
  search: { results: [{ position: 1, title: "Zqxfb Language Institute | Springfield IL", link: fb("zqxfb.language"), snippet: "" }] }, pick: pick1("zqxfb.language", 1),
  contact: { found: true, title: "Zqxfb Language Institute", email: "hola@zqxfb-language.example", address: "5 Qwert Ave, Springfield, IL 62701" },
  check: accepted("hola@zqxfb-language.example", fb("zqxfb.language")), write: { written: 1, rows: [9003], capped: 0 }, general: [gen(9003, "hola@zqxfb-language.example")],
});
const planC = await planRow(rowC, ctxOf());
check("an accepted search pick the new name rule refuses: no page, its page read 'Run condition not met', 'No Facebook page found', the address taken back",
  planC.action === "retract" && planC.to === "no_page" && planC.cells.facebook_page?.value?.url === null && planC.cells.facebook_page_contact?.status === "skipped" &&
    planC.cells.company_outcome?.value === FACEBOOK_OUTCOMES.no_page && same(planC.retract, ["9003"]),
  JSON.stringify(planC));

const rowD = workedRow(4, {
  values: { ...SP, company: "Jane Qwert MD", office: { hq: true, office: { street: "120 Zqxfb Rd # A", city: "Springfield", state: "IL" } }, phone: "(217) 555-0199",
    use_domain: "zqxfb-ent.example", use_website: "https://zqxfb-ent.example/", use_address: "120 Zqxfb Rd # A, Springfield, IL" },
  link: sitePick("zqxfb.ent.springfield"), pick: sitePick("zqxfb.ent.springfield"), contact: { found: true, ...fbWorld().pages["slug:zqxfb.ent.springfield"] },
  check: { verdict: "rejected", page_url: fb("zqxfb.ent.springfield"), source: "site", why: "The page's name ('Zqxfb Ear Clinic') does not name the company ('Jane Qwert MD')" },
});
const planD = await planRow(rowD, ctxOf());
const planDnoNew = await planRow(rowD, ctxOf({ noNew: true }));
check("a page rejected before at the location's own street, accepted now: written to General at --apply (the write-to's own inputs kept), 'Facebook email sent to checks'; with --no-new, its cells only",
  planD.action === "new" && planD.write && planD.from === "rejected" && planD.to === "email" && planD.email === "hello@zqxfb-ent.example" &&
    same(planD.writeInputs?.items, [{ type: "email", value: "hello@zqxfb-ent.example", found_in: "facebook" }]) && planD.cells.company_outcome?.value === FACEBOOK_OUTCOMES.sent &&
    planDnoNew.action === "change" && !planDnoNew.write && !("facebook_email_write_to" in planDnoNew.cells) && planDnoNew.to === "email",
  JSON.stringify({ planD: { action: planD.action, outcome: planD.cells.company_outcome }, noNew: { action: planDnoNew.action, cells: Object.keys(planDnoNew.cells) } }));

const blindsResults = [
  { position: 1, title: "Springfield Zqxfb Blinds | Springfield IL", link: fb("springfield.zqxfb.blinds"), snippet: "" },
  { position: 2, title: "Zqxfb Blinds | Springfield IL", link: fb("zqxfb.blinds"), snippet: "" },
];
const rowE = (id) => workedRow(id, {
  values: { ...SP, company: "Zqxfb Blinds" }, search: { results: blindsResults }, pick: pick1("springfield.zqxfb.blinds", 1),
  contact: { found: true, title: "Springfield Zqxfb Blinds", email: "hi@springfield-blinds.example", address: "9 Qwert Rd, Springfield, IL 62701" },
  check: accepted("hi@springfield-blinds.example", fb("springfield.zqxfb.blinds")), write: { written: 1, rows: [9000 + id], capped: 0 }, general: [gen(9000 + id, "hi@springfield-blinds.example")],
});
const planE = await planRow(rowE(5), ctxOf());
check("a pick that moves to a page never read (the exact name, result 2) and no memory of it: the row waits with AnyAPI's cap words, the check waits for the page read, its old address taken back; nothing is sent",
  planE.action === "wait" && planE.wait && planE.to === "waits" && planE.cells.facebook_page_contact?.status === "needs_key" &&
    planE.cells.facebook_page_contact.note === `${RECHECK_NOTE("2026-12-22")}: ${NOCAP}` && stepWords(planE.cells.facebook_page_contact.note) === NOCAP &&
    planE.cells.facebook_email?.status === "needs_key" && stepWords(planE.cells.facebook_email.note) === "Waiting for Facebook page contact" &&
    planE.cells.company_outcome?.status === "needs_key" && same(planE.retract, ["9005"]) && planE.outcome === "Waiting for a key",
  JSON.stringify(planE.cells));
const mem = new Map([["slug:zqxfb.blinds", { status: "done", value: { found: true, title: "Zqxfb Blinds", email: "hello@zqxfb-blinds.example", address: "12 Qwert Ave, Springfield, IL 62701" }, client_tag: "FBTEST_B", created_at: new Date("2026-12-10T08:00:00Z") }]]);
const planF = await planRow(rowE(6), ctxOf({ memory: mem }));
check("... with that page remembered (shared memory, another client's read): reused, no wait, the new address accepted, the old one taken back and the new one written",
  planF.action === "retract" && planF.reused && !planF.wait && planF.write && planF.email === "hello@zqxfb-blinds.example" && same(planF.retract, ["9006"]) &&
    /Reused: found for FBTEST_B on 2026-12-10$/.test(planF.cells.facebook_page_contact?.note ?? "") && planF.cells.facebook_page_contact?.input_hash,
  JSON.stringify({ action: planF.action, note: planF.cells.facebook_page_contact?.note }));

const rowG = workedRow(7, {
  values: { ...SP, company: "Zqxfb Music" }, search: { results: [{ position: 1, title: "Qwert Zqxfb - Musician (@qz)", link: fb("qwert.zqxfb"), snippet: "Springfield, IL" }] },
  pick: pick1("qwert.zqxfb", 1), contact: { found: true, title: "Qwert Zqxfb", email: "", address: "" }, check: { verdict: "no_email", page_url: fb("qwert.zqxfb"), source: "search", why: "No email on the page" },
});
const planG = await planRow(rowG, ctxOf());
check("no email on a page the new rule would not pick: 'No Facebook page found' now, cells only (no General row was written)",
  planG.action === "change" && planG.from === "no_email" && planG.to === "no_page" && planG.cells.company_outcome?.value === FACEBOOK_OUTCOMES.no_page && planG.retract.length === 0,
  JSON.stringify(planG));

const busy = await planRow({ ...rowB, runStatus: "running" }, ctxOf());
const genBusy = await planRow({ ...rowB, general: [gen(9002, "hi@zqxfb-toll.example", {}, "facebook", "running")] }, ctxOf());
const promoting = await planRow({ ...rowB, general: [gen(9002, "hi@zqxfb-toll.example", { promote_state: "running", promoting: true })] }, ctxOf());
check("rows left: one being worked, one whose General row is being worked, one whose contact a promotion batch is importing",
  busy.action === "left" && /being worked/.test(busy.left ?? "") && genBusy.action === "left" && promoting.action === "left" && /promotion/.test(promoting.left ?? ""),
  JSON.stringify([busy.left, genBusy.left, promoting.left]));

const dup = (row) => ({ ...row, cells: new Map([...row.cells, ["duplicate_of", done({ row_id: "77" })]]) });
const dupB = await planRow(dup(rowB), ctxOf());
const dupA = await planRow(dup(rowA), ctxOf());
check("a row no longer eligible (a duplicate since): no cell written; its address taken back only when the new rules no longer accept it",
  dupB.action === "retract" && !dupB.eligible && Object.keys(dupB.cells).length === 0 && same(dupB.retract, ["9002"]) &&
    dupA.action === "unchanged" && !dupA.eligible && Object.keys(dupA.cells).length === 0,
  JSON.stringify({ dupB: { action: dupB.action, why: dupB.why }, dupA: { action: dupA.action, why: dupA.why } }));

const holderLead = new Map([["hello@zqxfb-shine.example", [{ kind: "lead", id: "x1", company: "Qwert Bakery", city: "Northfield", state: "IL", street: "9 Elm St", company_row_id: null, moved_from: null, found: null, fb_rows: [] }]]]);
const planH = await planRow(rowA, ctxOf({ holders: holderLead }));
const ownLead = new Map([["hello@zqxfb-shine.example", [{ kind: "lead", id: "x2", company: "Zqxfb Shine Cleaning", city: "Northfield", state: "IL", street: null, company_row_id: null, moved_from: null, found: null, fb_rows: [1] }]]]);
const planOwn = await planRow(rowA, ctxOf({ holders: ownLead, scope: new Set([1]) }));
check("an accepted address an unrelated business's lead holds: taken back (cause 5); the lead the row's own Facebook contact made is never a holder",
  planH.action === "retract" && planH.to === "rejected" && /already the general email of 'Qwert Bakery'/.test(planH.why) && planOwn.action === "unchanged",
  JSON.stringify({ planH: planH.why, planOwn: planOwn.action }));
const kept = new Map();
const scope2 = new Set([1, 8]);
const firstOfTwo = await planRow(rowA, ctxOf({ kept, scope: scope2 }));
const twin = workedRow(8, {
  values: { company: "Zqxfb Shine Cleaning", use_city: "Southfield", office: { hq: true, office: { street: "9 Elm St", city: "Southfield", state: "IL" } } },
  link: sitePick("zqxfb.shine.northfield"), pick: sitePick("zqxfb.shine.northfield"), contact: { ...northfieldPage, address: "" },
  check: accepted("hello@zqxfb-shine.example", fb("zqxfb.shine.northfield"), "site"), write: { written: 1, rows: [9008], capped: 0 }, general: [gen(9008, "hello@zqxfb-shine.example")],
});
const secondOfTwo = await planRow(twin, ctxOf({ kept, scope: scope2 }));
check("two rows of one brand with one address, judged in one pass: the first keeps it, the other city's row is rejected for it (the first location keeps a shared address)",
  firstOfTwo.to === "email" && kept.get("hello@zqxfb-shine.example")?.length === 1 && secondOfTwo.action === "retract" && /\(Northfield, IL\)/.test(secondOfTwo.why),
  JSON.stringify({ first: firstOfTwo.action, second: secondOfTwo.why }));

/** A ScanRow as --apply leaves it: the planned cells in place, the taken-back General rows marked. */
const applied = (row, plan) => {
  const cells = new Map(row.cells);
  for (const [k, c] of Object.entries(plan.cells)) cells.set(k, { ...c, updated_at: "2026-12-22T03:00:00.000Z" });
  return { ...row, cells, general: row.general.map((g) => (plan.retract.includes(g.id) ? { ...g, found_in: "facebook_retracted" } : g)) };
};
const againB = await planRow(applied(rowB, planB), ctxOf());
const againC = await planRow(applied(rowC, planC), ctxOf());
const againG = await planRow(applied(rowG, planG), ctxOf());
check("a second run over what --apply wrote changes nothing: every row unchanged",
  [againB, againC, againG].every((p) => p.action === "unchanged" && Object.keys(p.cells).length === 0), JSON.stringify([againB, againC, againG].map((p) => [p.action, p.from, p.to])));

// The review's H2: what a row accepted is read from its General rows, never from its write-to's cell alone.
const switchedOff = { status: "skipped", value: null, note: "Switched off: facebook_emails", input_hash: null, updated_at: "2026-12-21T10:00:00.000Z" };
/** A row the pilot accepted, whose six Facebook cells a pass with the switch off cleared since; its General row is live. */
const clearedRow = (id, email) => {
  const row = workedRow(id, { values: { ...SP, company: "Zqxfb Cleared Shine", phone: "(217) 555-0142", website: "https://zqxfb-cleared.example/", use_domain: "zqxfb-cleared.example" },
    pick: null, check: null, general: [gen(id + 9000, email)] });
  for (const k of ["facebook_link", "facebook_search", "facebook_page", "facebook_page_contact", "facebook_email", "facebook_email_write_to"]) row.cells.set(k, switchedOff);
  return row;
};
const clearedSearch = { query: "zqxfb cleared shine springfield il facebook", results: [{ position: 1, title: "Zqxfb Cleared Shine | Springfield IL", link: fb("zqxfb.cleared.shine"), snippet: "" }], facebook_pages: 1 };
const clearedMemory = (page) => new Map([
  ["search|zqxfb cleared shine springfield il facebook", { status: "done", value: clearedSearch, client_tag: "FBTEST_A", created_at: new Date("2026-12-18T22:10:00Z") }],
  ["slug:zqxfb.cleared.shine", { status: "done", value: { found: true, title: "Zqxfb Cleared Shine", ...page }, client_tag: "FBTEST_A", created_at: new Date("2026-12-18T22:11:00Z") }],
]);
const noLink = async () => ({ status: "empty", note: "No free Facebook link" });
const clearedNo = await planRow(clearedRow(21, "hi@zqxfb-cleared.example"), ctxOf({ link: noLink, memory: clearedMemory({ email: "hi@zqxfb-cleared.example", phone: "(800) 555-0100", address: "" }) }));
const clearedYes = await planRow(clearedRow(22, "hi@zqxfb-cleared.example"), ctxOf({ link: noLink, memory: clearedMemory({ email: "hi@zqxfb-cleared.example", phone: "(217) 555-0142", address: "12 Qwert Ave, Springfield, IL 62701" }) }));
const clearedWait = await planRow(clearedRow(23, "hi@zqxfb-cleared.example"), ctxOf({ link: noLink }));
const clearedHere = await planRow(clearedRow(24, "hi@zqxfb-cleared.example"), ctxOf());
check("a row the pilot accepted whose Facebook cells a switched-off pass cleared since (its write-to's list of General rows gone) is still read: judged again from its free link (worked out again) and the shared memory, and its live General row taken back when rules 2 reject it (before: never listed by the re-check)",
  clearedNo.action === "retract" && same(clearedNo.retract, ["9021"]) && clearedNo.from === "email" && clearedNo.to === "rejected" && clearedNo.rebuilt && clearedNo.reused &&
    /Reused: found for FBTEST_A on 2026-12-18$/.test(clearedNo.cells.facebook_search?.note ?? "") && clearedNo.cells.facebook_email_write_to?.display === "Taken back",
  JSON.stringify({ action: clearedNo.action, retract: clearedNo.retract, to: clearedNo.to, why: clearedNo.why }));
check("... accepted again at the same address: nothing to take back or write (its cells stay as the switched-off pass left them); its search not remembered: it waits at AnyAPI's cap, its address taken back meanwhile; with no way to work its free link out, it is left and said so",
  clearedYes.action === "unchanged" && clearedYes.to === "email" && Object.keys(clearedYes.cells).length === 0 &&
    clearedWait.action === "wait" && clearedWait.wait && same(clearedWait.retract, ["9023"]) && clearedWait.cells.facebook_search?.status === "needs_key" && clearedWait.cells.facebook_search.note === `${RECHECK_NOTE("2026-12-22")}: ${NOCAP}` &&
    clearedHere.action === "left" && /free link can't be worked out here/.test(clearedHere.left ?? ""),
  JSON.stringify({ yes: clearedYes.action, wait: clearedWait.action, here: clearedHere.left }));
const erredWrite = { ...rowB, id: 25, cells: new Map([...rowB.cells, ["facebook_email_write_to", { status: "error", value: null, note: "Not worked out: Facebook email check failed", input_hash: null, updated_at: "2026-12-21T10:00:00.000Z" }]]),
  general: [gen(9025, "hi@zqxfb-toll.example")] };
const planErred = await planRow(erredWrite, ctxOf());
check("... a row whose write-to cell an errored pass overwrote: its live General row, read from the General side, is taken back all the same",
  planErred.action === "retract" && same(planErred.retract, ["9025"]) && planErred.from === "email", JSON.stringify({ action: planErred.action, retract: planErred.retract }));

// The review's M2: an acceptance applied with --no-new is still one to write, and a later run without --no-new writes it.
const noNewLater = await planRow(applied(rowD, planDnoNew), ctxOf());
const noNewAgain = await planRow(applied(rowD, planDnoNew), ctxOf({ noNew: true }));
const noNewCounts = countPlans([planDnoNew]);
check("an address accepted with --no-new (cells only): counted as a new acceptance by the dry run (before: 0); a later run without --no-new plans it new and writes its General row (before: 'unchanged', never written); with --no-new again, still one to write",
  noNewCounts.All.new === 1 && noNewCounts.All.written_new === 0 && noNewLater.action === "new" && noNewLater.write && noNewLater.from === "email_unwritten" &&
    noNewLater.to === "email" && noNewAgain.accept && !noNewAgain.write,
  JSON.stringify({ later: [noNewLater.action, noNewLater.from, noNewLater.to], again: [noNewAgain.action, noNewAgain.accept], counts: noNewCounts.All.new }));

const staleMap = new Map(CMAP);
staleMap.set("facebook_email", { ...CMAP.get("facebook_email"), inputs: oldCheckCol.inputs });
const planStale = await planRow(rowD, ctxOf({ columns: staleMap }));
check("a table compiled before rules 2: planned with the template's own inputs, said so (fromTemplate), the same answer as a recompiled table's",
  planStale.fromTemplate && !planD.fromTemplate && planStale.to === planD.to && planStale.action === planD.action && !hasRules2Inputs(staleMap) && hasRules2Inputs(CMAP),
  JSON.stringify({ stale: planStale.action, fresh: planD.action }));

const counts = countPlans([planA, planB, planC, planD, planE, planG, busy], { classOf: (p) => (p.id === 2 ? "DOUBTFUL" : "GOOD") });
check("the dry run's counts: per client and in all, each transition, the retractions (usable, promoted and pushed contacts), the new acceptances, the waits, the rows left; by class too",
  counts.All.rows === 7 && counts.All.unchanged === 1 && counts.All.retract.rows === 3 && counts.All.retract.pushed === 1 && counts.All.retract.promoted_lead_exists === 1 &&
    counts.All.new === 1 && counts.All.waits === 1 && counts.All.left["busy: being worked"] === 1 && counts.All.transitions["email -> rejected"] === 1 &&
    counts.All.transitions["rejected -> email"] === 1 && counts["class:DOUBTFUL"].rows === 2 && counts.FBTEST_A.rows === 7,
  JSON.stringify(counts.All));

// The re-check's own guards: no vendor call, no AnyAPI key, and the waiting sweep keeps a waiting row while the cap is 0.
let strayThrew = false;
try {
  await fetch("https://api.anyapi.example/v1/run");
} catch {
  strayThrew = true;
}
const stray = guard.calls;
guard.restore();
check("no vendor call: the guard counted none through every plan above; a stray call throws and is counted; AnyAPI's key in the environment refuses the run",
  stray === 1 && strayThrew && keyRefusal({ ANYAPI_API_KEY: "x" })?.startsWith("Refused: ANYAPI_API_KEY") && keyRefusal({}) === null,
  `calls ${stray}`);
const sweepDb = (used, notes = [NOCAP, "Waiting for Facebook page contact"]) => ({
  updated: [],
  async query(sql, params) {
    if (/FROM enrich_rows r/.test(sql)) return { rows: params[0] === 0 ? [{ id: "5", notes }] : [] };
    if (/FROM enrich_spend_daily/.test(sql)) return { rows: used == null ? [] : [{ used }] };
    if (/UPDATE enrich_rows SET run_status = 'queued'/.test(sql)) {
      this.updated.push(...params[0]);
      return { rowCount: params[0].length };
    }
    return { rows: [] };
  },
});
const zeroCap = await requeueWaitingTemplateRows(sweepDb(null), {}, { settings: settings({ cap: 0 }) });
const someCap = await requeueWaitingTemplateRows(sweepDb(0), {}, { settings: settings({ cap: 5 }) });
check("the worker's waiting sweep keeps a row the re-check left waiting while AnyAPI's cap is 0 (its words), and queues it once the cap has room",
  zeroCap.queued === 0 && zeroCap.why === NOCAP && someCap.queued === 1, JSON.stringify({ zeroCap, someCap }));
const day = "2026-12-23";
check("a re-checked note's own words (recheck-note.mjs stepWords): the prefix and its ': ' taken off, once or repeated; a note that is only the prefix reads as none; any other note, or a value that is not text, as it is",
  stepWords(`${RECHECK_NOTE(day)}: ${NOCAP}`) === NOCAP && stepWords(`${RECHECK_NOTE(day)}: Waiting for Facebook page contact`) === "Waiting for Facebook page contact" &&
    stepWords(`${RECHECK_NOTE(day)}: ${RECHECK_NOTE("2026-12-22")}: ${NOCAP}`) === NOCAP && stepWords(RECHECK_NOTE(day)) === "" && stepWords(NOCAP) === NOCAP &&
    stepWords(`Reused: ${RECHECK_NOTE(day)}: x`) === `Reused: ${RECHECK_NOTE(day)}: x` && stepWords(`Re-checked ${day} (another fix): ${NOCAP}`) === `Re-checked ${day} (another fix): ${NOCAP}` &&
    stepWords(null) === null && stepWords(undefined) === undefined,
  JSON.stringify([stepWords(`${RECHECK_NOTE(day)}: ${NOCAP}`), stepWords(RECHECK_NOTE(day))]));
// The notes the re-check itself writes (planE's waiting cells, prefixed "Re-checked <day> (the C8 fix): "), with both
// paid keys set and Reoon's balance readable: a note the sweep did not know would fall to its last rule (both keys set
// and Reoon may be spent) and queue the row, which is what happened to the pilot's 3 waits on 2026-12-23.
const recheckNotes = [...new Set(Object.values(planE.cells).filter((c) => c.status === "needs_key").map((c) => c.note))];
const keysHeld = { OPENAI_API_KEY: "sk-test-not-a-key", ENRICH_REOON_API_KEY: "reoon-test-not-a-key" };
const suiteFetch = globalThis.fetch;
let reoonReads = 0;
/** @type {any} */
let prefixedZero = null;
/** @type {any} */
let prefixedSome = null;
/** @type {any} */
let unknownNote = null;
/** @type {any} */
let prefixedUsedUp = null;
/** @type {any} */
let prefixedUsedSome = null;
globalThis.fetch = async (input, init) => {
  if (!String(input).includes("/check-account-balance/")) return suiteFetch(input, init);
  reoonReads++;
  return new Response(JSON.stringify({ status: "success", remaining_daily_credits: 400, remaining_instant_credits: 0 }), { status: 200, headers: { "content-type": "application/json" } });
};
try {
  resetCompanyActions();
  prefixedZero = await requeueWaitingTemplateRows(sweepDb(null, recheckNotes), keysHeld, { settings: settings({ cap: 0 }) });
  resetCompanyActions();
  prefixedSome = await requeueWaitingTemplateRows(sweepDb(0, recheckNotes), keysHeld, { settings: settings({ cap: 5 }) });
  // The last rule itself is unchanged: a reason the sweep doesn't know, prefixed or not, clears once both keys are set and Reoon may be spent.
  resetCompanyActions();
  unknownNote = await requeueWaitingTemplateRows(sweepDb(null, [`${RECHECK_NOTE(day)}: Something this sweep has never seen`]), keysHeld, { settings: settings({ cap: 0 }) });
  // A re-check made while AnyAPI's cap was above 0 writes "Today's AnyAPI calls are used up" (capWordsOf): kept while
  // today's calls are at the cap, queued once they have room.
  const usedUpNotes = [`${RECHECK_NOTE(day)}: ${CAP_REACHED.anyapi_calls}`, `${RECHECK_NOTE(day)}: Waiting for Facebook page contact`];
  resetCompanyActions();
  prefixedUsedUp = await requeueWaitingTemplateRows(sweepDb(5, usedUpNotes), keysHeld, { settings: settings({ cap: 5 }) });
  resetCompanyActions();
  prefixedUsedSome = await requeueWaitingTemplateRows(sweepDb(4, usedUpNotes), keysHeld, { settings: settings({ cap: 5 }) });
} finally {
  globalThis.fetch = suiteFetch;
  resetCompanyActions();
}
check("... and so for the notes the re-check itself writes, prefixed 'Re-checked <day> (the C8 fix): ', both paid keys set and Reoon's balance readable: kept at a cap of 0 by AnyAPI's own words (Reoon never asked), queued once the cap has room; its 'used up' words kept at the cap and queued under it; a reason it doesn't know still clears on the keys and Reoon",
  recheckNotes.length >= 2 && recheckNotes.every((n) => /^Re-checked 2026-12-22 \(the C8 fix\): /.test(n)) &&
    prefixedZero?.queued === 0 && prefixedZero.why === NOCAP && prefixedSome?.queued === 1 && reoonReads === 1 && unknownNote?.queued === 1 &&
    prefixedUsedUp?.queued === 0 && prefixedUsedUp.why === CAP_REACHED.anyapi_calls && prefixedUsedSome?.queued === 1,
  JSON.stringify({ recheckNotes, prefixedZero, prefixedSome, unknownNote, prefixedUsedUp, prefixedUsedSome, reoonReads }));

check("nothing tried to reach any other address", refused === 0, `${refused} refused`);
console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(count.failed ? 1 : 0);
