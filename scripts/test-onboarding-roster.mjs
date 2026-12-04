#!/usr/bin/env node
// The client list from the onboarding tab (2026-12-04): scripts/lib/onboarding-roster.mjs and the
// 6-hourly sync's main() (scripts/sync-clients-from-sheet.mjs). "Sync with sheet" runs the same merge
// and is covered by scripts/test-churn-dates.mjs (section R).
// LOCAL DATABASE ONLY. Made-up clients named OBTEST_ and made-up sheets.
// NOTHING IS EVER COMMITTED: each run happens inside one transaction that is rolled back at its end,
// and the sync's own begin, commit and rollback become savepoints inside it. The sync removes every
// client the made-up onboarding tab does not list (the local database's own included, until the
// rollback), so it holds row locks on client_tags while it runs: run it under the shared
// local-database lock.
//
//   lockf -k -t 900 <the lock file> node --env-file=.env.local scripts/test-onboarding-roster.mjs
//
// Nothing here reaches a network: fetch answers a made-up token address and the Sheets API from stubs
// and refuses every other address; the service account's key is made here.
//
//   P. the merge, pure: the scraper app's split, the tab's columns by header, later rows, names,
//      Sheet1 and the Groups tab never adding a client, the owner tab, the removal cap
//   S. main(): a dry run writes nothing and says what would change; a run writes the onboarding
//      tab's clients exactly (statuses, types, names, groups) and removes the others; too many
//      removals, an unreadable tab or a tab without its Status column change nothing; the Client
//      Tracker tab is never read
//   N. nothing reached a network, nothing was left

import pg from "pg";
import crypto from "node:crypto";
import { BISON_GROUPS, GROUPS_TAB_GID } from "./lib/bison-groups.mjs";
import {
  MAX_REMOVALS, ONBOARDING_RANGE, buildClientList, maxRemovalsFrom, parseOnboardingRoster, removals,
  splitClientTag, tooManyRemovalsMessage,
} from "./lib/onboarding-roster.mjs";
import { main as syncScript } from "./sync-clients-from-sheet.mjs";

const url = process.env.DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  console.error("Refusing to run: DATABASE_URL must point at the local database (127.0.0.1 / localhost).");
  process.exit(1);
}

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${String(detail).slice(0, 900)}` : ""}`);
}
const section = (s) => console.log(`\n${s}`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const eq = (name, got, want) => check(name, same(got, want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const P = "OBTEST_";
const G = BISON_GROUPS;

// ── P. The merge, pure ──────────────────────────────────────────────────────

section("P. the merge");
eq("split: spaced & with both halves 3+ is two clients", splitClientTag("ABC & DEF"), ["ABC", "DEF"]);
eq("split: a half under 3 characters stays one client", splitClientTag("AB & CDE"), ["AB & CDE"]);
eq("split: the right half under 3 stays one client", splitClientTag("ABCD & EF"), ["ABCD & EF"]);
eq("split: & without spaces stays one client", splitClientTag("ABC&DEF"), ["ABC&DEF"]);
eq("split: spaced / splits, unspaced does not", [splitClientTag("ABC / DEF"), splitClientTag("ABC/DEF")], [["ABC", "DEF"], ["ABC/DEF"]]);
eq("split: AND in capitals splits, and in lower case does not", [splitClientTag("ABC AND DEF"), splitClientTag("ABC and DEF")], [["ABC", "DEF"], ["ABC and DEF"]]);
eq("split: the first separator only, as the scraper app", splitClientTag("ABC & DEF & GHI"), ["ABC", "DEF & GHI"]);

const HEADER = ["Client Abbreviation", "Email Address", "Timestamp", "Onboarding Call", "Status", "Client Type", "Direct Phone", "Company Address", "Zip", "Company Name Please provide the full name"];
const row = (tag, status, type, name) => [tag, "", "", "", status, type, "", "", "", name];
{
  const r = parseOnboardingRoster([HEADER,
    row(`${P}A`, "Active", "Cleaning", "A Co"),
    row(`  ${P.toLowerCase()}b  `, "Churned", "", ""),
    row(`${P}S1 & ${P}S2`, "Active", "Non-Cleaning", "S Co"),
    row(`${P}J1&${P}J2`, "Not Found", "Cleaning", ""),
    row("", "Active", "Cleaning", "blank tag"),
    row(`${P}A`, "Paused", "Cleaning", "A Co 2"),
    row(`${P}E`, "", "", "E Co"),
  ]);
  check("roster: read", !r.error, r.error);
  eq("roster: the clients, split as the scraper app, blank rows skipped",
    [...r.clients.keys()].sort(), [`${P}A`, `${P}B`, `${P}E`, `${P}J1&${P}J2`, `${P}S1`, `${P}S2`].sort());
  eq("roster: a later row wins and is listed as twice", [r.clients.get(`${P}A`), r.twice],
    [{ tag: `${P}A`, name: "A Co 2", status: "Paused", client_type: "Cleaning", row: 7 }, [`${P}A`]]);
  eq("roster: a tag is trimmed and upper-cased; a blank name is the tag; a blank type is null",
    r.clients.get(`${P}B`), { tag: `${P}B`, name: `${P}B`, status: "Churned", client_type: null, row: 3 });
  eq("roster: both halves of a split row take its cells", [r.clients.get(`${P}S1`)?.name, r.clients.get(`${P}S2`)?.status], ["S Co", "Active"]);
  eq("roster: a joined tag without spaces is one client with its own status", r.clients.get(`${P}J1&${P}J2`)?.status, "Not Found");
  eq("roster: a blank status is null", r.clients.get(`${P}E`)?.status, null);
  check("roster: the name column was found", r.nameColumn === true);
}
{
  const moved = parseOnboardingRoster([["Status", "Timestamp", "Client Abbreviation", "Client Type"], ["Active", "", `${P}M`, "Cleaning"]]);
  eq("roster: columns are found by header wherever they are; no name column means the tag",
    [moved.clients?.get(`${P}M`), moved.nameColumn], [{ tag: `${P}M`, name: `${P}M`, status: "Active", client_type: "Cleaning", row: 2 }, false]);
  check("roster: no Status column is an error", /Status/.test(parseOnboardingRoster([["Client Abbreviation", "Client Type"], [`${P}A`, "x"]]).error ?? ""));
  check("roster: no abbreviation column is an error", /Abbreviation/.test(parseOnboardingRoster([["Status"], ["Active"]]).error ?? ""));
  check("roster: a header alone is an error", /no data rows/.test(parseOnboardingRoster([HEADER]).error ?? ""));
  check("roster: no tags at all is an error", /0 clients/.test(parseOnboardingRoster([HEADER, row("", "Active", "", ""), row(" ", "", "", "")]).error ?? ""));
  check("roster: no rows is an error", !!parseOnboardingRoster([]).error && !!parseOnboardingRoster(null).error);
}
{
  const roster = parseOnboardingRoster([HEADER, row(`${P}A`, "Active", "Cleaning", "A Co"), row(`${P}B`, "Churned", "Cleaning", "B Co"),
    row(`${P}C`, "Active", "Cleaning", ""), row(`${P}D`, "Active", "Cleaning", "")]).clients;
  const sheet1 = [["B2B #1", "B2B #2"], [`${P}A`, `${P}B`], [`${P}X`, `${P}A`], ["TRUE", "Status"], [`${P}C`, ""]];
  const owners = [["Tag", "Owner", "Status"], [`${P}A`, "Ann", "Churned"], [`${P}X`, "Xavier", ""], ["", "", "", "", "", `${P}B`, "Bob"]];
  const groupsTab = { groups: new Map([[`${P}C`, 2], [`${P}D`, 1], [`${P}Y`, 2]]) };
  const b = buildClientList({ roster, sheet1, owners, groupsTab, groups: G });
  const by = new Map(b.list.map((c) => [c.tag, c]));
  eq("build: exactly the onboarding tab's clients, sorted", b.list.map((c) => c.tag), [`${P}A`, `${P}B`, `${P}C`, `${P}D`]);
  eq("build: Sheet1 and the Groups tab never add a client", b.notOnRoster, { sheet1: [`${P}X`], groupsTab: [`${P}Y`] });
  eq("build: Sheet1's first listing gives the group", [by.get(`${P}A`).group_no, by.get(`${P}A`).b2b, by.get(`${P}A`).source], [1, G[1].b2b, "groups_sheet"]);
  eq("build: the Groups tab wins over Sheet1 and is listed as an override", [by.get(`${P}C`).group_no, by.get(`${P}C`).source, b.groupsTabOverrides],
    [2, "groups_tab", [`${P}C 1→2`]]);
  eq("build: the Groups tab maps a client Sheet1 does not list", [by.get(`${P}D`).group_no, by.get(`${P}D`).b2c], [1, G[1].b2c]);
  eq("build: the owner tab gives owners to listed clients only, never a status",
    [by.get(`${P}A`).owner, by.get(`${P}A`).status, by.get(`${P}B`).owner], ["Ann", "Active", "Bob"]);
  eq("build: names and types come from the onboarding tab", [by.get(`${P}A`).name, by.get(`${P}C`).name, by.get(`${P}B`).client_type], ["A Co", `${P}C`, "Cleaning"]);
  const blind = buildClientList({ roster, sheet1, owners, groupsTab: null, groups: G });
  check("build: an unreadable Groups tab writes no group at all, Sheet1's included",
    blind.list.every((c) => c.group_no === null && c.b2b === null && c.b2c === null), JSON.stringify(blind.list));
  eq("build: Sheet1's column B is group 2", [by.get(`${P}B`).group_no, by.get(`${P}B`).b2b], [2, G[2].b2b]);
  check("build: with no group sheet listing them, clients have no group and source onboarding",
    buildClientList({ roster, groups: G, groupsTab: { groups: new Map() } }).list.every((c) => c.group_no === null && c.source === "onboarding"));
}
{
  const list = [{ tag: "A" }, { tag: "B" }];
  eq("removals: the saved tags the list lacks", removals(["A", "C", "B", "D"], list, 5), { remove: ["C", "D"], tooMany: false, max: 5 });
  check("removals: exactly the cap is allowed, one more is refused", !removals(["C", "D"], list, 2).tooMany && removals(["C", "D", "E"], list, 2).tooMany);
  check("removals: the default cap is 25", MAX_REMOVALS === 25 && removals(Array.from({ length: 26 }, (_, i) => `T${i}`), list).tooMany);
  eq("maxRemovalsFrom: the flag, then the setting, then the default",
    [maxRemovalsFrom({ CLIENT_SYNC_MAX_REMOVALS: "40" }, "7"), maxRemovalsFrom({ CLIENT_SYNC_MAX_REMOVALS: "40" }), maxRemovalsFrom({})], [7, 40, 25]);
  eq("maxRemovalsFrom: a value that is not a whole number of 0 or more is ignored",
    ["abc", "-1", "1.5", "", " ", "Infinity"].map((v) => maxRemovalsFrom({ CLIENT_SYNC_MAX_REMOVALS: v })), [25, 25, 25, 25, 25, 25]);
  eq("maxRemovalsFrom: 0 means no removal at all", maxRemovalsFrom({ CLIENT_SYNC_MAX_REMOVALS: "0" }), 0);
  check("the refusal names the clients and the way through", /Refusing to remove 3 clients in one run \(more than 2\): C, D, E\..*--max-removals=3/.test(
    tooManyRemovalsMessage(removals(["C", "D", "E"], list, 2))));
}

// ── The made-up Google side ─────────────────────────────────────────────────

const TOKEN_URI = "https://oauth2.obtest.example/token";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets/";
const IDS = { clients: "obtest-clients", tracker: "obtest-onboarding", groups: "obtest-groups" };
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = { client_email: "obtest-sync@obtest.example", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: TOKEN_URI };
const ENV = {
  GOOGLE_SERVICE_ACCOUNT_B64: Buffer.from(JSON.stringify(SA)).toString("base64"),
  CLIENTS_SHEET_ID: IDS.clients,
  CLIENT_TRACKER_SHEET_ID: IDS.tracker,
  ONBOARDING_SHEET_ID: IDS.groups,
  DATABASE_URL: url,
};
const net = { refused: [], requests: [] };
let sheets = null; // { values: Map<"id|range", rows> }
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init = {}) => {
  const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = String(init.method ?? "GET").toUpperCase();
  if (u === TOKEN_URI && method === "POST") return json(200, { access_token: "obtest-token", expires_in: 3600 });
  if (u.startsWith(SHEETS) && method === "GET") {
    const parsed = new URL(u);
    const path = parsed.pathname.replace("/v4/spreadsheets/", "");
    const [id, rest] = [path.split("/")[0], path.split("/").slice(1).join("/")];
    if (!rest) {
      if (id === IDS.groups) return json(200, { sheets: [{ properties: { sheetId: GROUPS_TAB_GID, title: "Groups" } }] });
      return json(200, { sheets: [{ properties: { sheetId: 0, title: "Sheet1" } }] });
    }
    const range = decodeURIComponent(rest.replace(/^values\//, ""));
    net.requests.push({ id, range });
    const values = sheets.values.get(`${id}|${range}`);
    if (!values) return json(404, { error: `made-up sheets have no ${id} ${range}` });
    return json(200, { range, values });
  }
  net.refused.push(u);
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const ONBOARDING = [HEADER,
  row(`${P}A`, "Active", "Cleaning", "A Co"),
  row(`${P}J1&${P}J2`, "Churned", "Cleaning", ""),
  row(`${P}S1 & ${P}S2`, "Active", "Non-Cleaning", "S Co"),
  row(`${P}N`, "Not Found", "Cleaning", ""),
  row(`${P}G`, "Active", "Cleaning", "G Co"),
  row(`${P}A`, "Paused", "Canada Cleaning", "A Co 2"),
];
const SHEET1 = [["B2B #1 & B2C #1", "B2B #2 & B2C #2"], [`${P}G`, `${P}X`]];
const GROUPS_TAB = [["B2B #1 & B2C #1", "Status", "Churn Date", "Plan", "B2B #2 & B2C #2", "Status", "Churn Date", "Plan"],
  [`${P}S1`, "Active", "", "", `${P}G`, "Active", "", ""],
  ["", "", "", "", `${P}Y`, "Active", "", ""]];
function setSheets({ onboarding = ONBOARDING } = {}) {
  sheets = {
    values: new Map([
      [`${IDS.clients}|Sheet1!A1:B400`, SHEET1],
      [`${IDS.groups}|'Groups'!A1:L400`, GROUPS_TAB],
      ...(onboarding ? [[`${IDS.tracker}|${ONBOARDING_RANGE}`, onboarding]] : []),
    ]),
  };
}

// ── The database ────────────────────────────────────────────────────────────

const pool = new pg.Pool({ connectionString: url, max: 2 });
const LIKE = "OBTEST\\_%";

/** A client for the sync: its begin, commit and rollback become savepoints in the test's transaction on c. */
function nested(c) {
  const stack = [];
  let n = 0;
  const done = { rows: [], rowCount: null };
  return {
    async query(sql, params) {
      const s = typeof sql === "string" ? sql.trim().toLowerCase() : "";
      if (s === "begin" || s === "begin read only") {
        const sp = `obtest_sync_${++n}`;
        stack.push(sp);
        await c.query(`SAVEPOINT ${sp}`);
        if (s === "begin read only") await c.query("SET LOCAL transaction_read_only = on");
        return done;
      }
      if (s === "commit") { await c.query(`RELEASE SAVEPOINT ${stack.pop()}`); return done; }
      if (s === "rollback") {
        const sp = stack.pop();
        if (sp) { await c.query(`ROLLBACK TO SAVEPOINT ${sp}`); await c.query(`RELEASE SAVEPOINT ${sp}`); }
        return done;
      }
      return c.query(sql, params);
    },
    async end() {},
    release() {},
  };
}
async function rolledBack(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}
async function quiet(fn) {
  const lines = [];
  const keep = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.map(String).join(" "));
  try {
    return { result: await fn(), lines, error: null };
  } catch (e) {
    return { result: null, lines, error: e };
  } finally {
    Object.assign(console, keep);
  }
}
const fingerprint = async (c) => (await c.query(
  `SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t.tag), '')) AS h FROM client_tags t`)).rows[0];
const ours = async (c) => new Map((await c.query(
  `SELECT tag, status, name, client_type, group_no, b2b_instance AS b2b, owner, source FROM client_tags WHERE tag LIKE $1 ORDER BY tag`, [LIKE])).rows
  .map((r) => [r.tag, r]));

/** What the local database holds before a run: an old copy of the list, made the Client Tracker's way. */
async function seed(c) {
  const rows = [
    [`${P}A`, "Healthy", "Old A Co", "Cleaning", 1],
    [`${P}J1`, "Churned", "J Co", "Cleaning", null],
    [`${P}J2`, "Churned", "J Co", "Cleaning", null],
    [`${P}T`, "Good Terms", "Tracker Only Co", null, null],
    [`${P}G`, "Active", "Old G Co", "Cleaning", 1],
  ];
  for (const [tag, status, name, type, group] of rows) {
    await c.query(
      `INSERT INTO client_tags (tag, status, name, client_type, group_no, b2b_instance, b2c_instance, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'obtest')`,
      [tag, status, name, type, group, group ? G[group].b2b : null, group ? G[group].b2c : null]);
  }
}

// ── S. main() ───────────────────────────────────────────────────────────────

section("S. scripts/sync-clients-from-sheet.mjs main()");
const leftBefore = (await pool.query(`SELECT count(*)::int AS n FROM client_tags WHERE tag LIKE $1`, [LIKE])).rows[0].n;
check("no OBTEST_ client before the test", leftBefore === 0, String(leftBefore));
const BIG = 100000;
await rolledBack(async (c) => {
  await seed(c);
  const others = (await c.query(`SELECT count(*)::int AS n FROM client_tags WHERE tag NOT LIKE $1`, [LIKE])).rows[0].n;

  setSheets();
  const before = await fingerprint(c);
  const from = net.requests.length;
  const dry = await quiet(() => syncScript({ env: ENV, dry: true, connect: async () => nested(c), maxRemovals: BIG }));
  check("dry run: no error", !dry.error, dry.error?.message);
  eq("dry run: nothing written", await fingerprint(c), before);
  const said = (re) => dry.lines.find((l) => re.test(l)) ?? "";
  check("dry run: says which clients it would add",
    [`${P}J1&${P}J2 (Churned)`, `${P}N (Not Found)`, `${P}S1 (Active)`, `${P}S2 (Active)`].every((t) => said(/--dry-run: add 4 client/).includes(t)),
    said(/--dry-run: add/));
  check("dry run: says it would remove the halves, the tracker-only client and the rest",
    [`${P}J1`, `${P}J2`, `${P}T`].every((t) => said(/--dry-run: remove/).includes(t)) && said(new RegExp(`--dry-run: remove ${others + 3} client`)) !== "",
    said(/--dry-run: remove/).slice(0, 300));
  check("dry run: says the statuses, types and names it would change",
    said(/--dry-run: change \d+ status/).includes(`${P}A "Healthy"→"Paused"`)
      && said(/--dry-run: change \d+ type/).includes(`${P}A "Cleaning"→"Canada Cleaning"`)
      && said(/--dry-run: change \d+ name/).includes(`${P}A "Old A Co"→"A Co 2"`) && said(/--dry-run: change \d+ name/).includes(`${P}G "Old G Co"→"G Co"`),
    dry.lines.filter((l) => /--dry-run: change/.test(l)).join(" | "));
  check("dry run: says the Groups tab moves a group", said(/would change \d+ group/).includes(`${P}G 1→2`), said(/would change \d+ group/));
  check("the Client Tracker tab is never read, the onboarding tab is", !net.requests.slice(from).some((r) => /Client Tracker/.test(r.range))
    && net.requests.slice(from).some((r) => r.id === IDS.tracker && r.range === ONBOARDING_RANGE), JSON.stringify(net.requests.slice(from)));

  const refused = await quiet(() => syncScript({ env: ENV, connect: async () => nested(c), maxRemovals: 2 }));
  check("too many removals: refused with the clients named", /Refusing to remove \d+ clients in one run \(more than 2\)/.test(refused.error?.message ?? ""),
    refused.error?.message);
  eq("too many removals: nothing written", await fingerprint(c), before);

  setSheets({ onboarding: null });
  const unread = await quiet(() => syncScript({ env: ENV, connect: async () => nested(c), maxRemovals: BIG }));
  check("an unreadable onboarding tab fails the run", /Sheets API HTTP 404/.test(unread.error?.message ?? ""), unread.error?.message);
  eq("an unreadable onboarding tab: nothing written", await fingerprint(c), before);

  setSheets({ onboarding: [["Client Abbreviation", "Client Type"], [`${P}A`, "Cleaning"]] });
  const noStatus = await quiet(() => syncScript({ env: ENV, connect: async () => nested(c), maxRemovals: BIG }));
  check("a tab without its Status column fails the run", /Could not find the "Client Abbreviation" and "Status" columns.*Nothing was written/.test(noStatus.error?.message ?? ""),
    noStatus.error?.message);
  eq("a tab without its Status column: nothing written", await fingerprint(c), before);

  setSheets();
  const run = await quiet(() => syncScript({ env: ENV, connect: async () => nested(c), maxRemovals: BIG }));
  check("run: no error", !run.error, run.error?.message);
  const got = await ours(c);
  eq("run: exactly the onboarding tab's clients", [...got.keys()], [`${P}A`, `${P}G`, `${P}J1&${P}J2`, `${P}N`, `${P}S1`, `${P}S2`]);
  eq("run: the later row's status, type and name; the saved group kept (no group sheet lists it)",
    got.get(`${P}A`), { tag: `${P}A`, status: "Paused", name: "A Co 2", client_type: "Canada Cleaning", group_no: 1, b2b: G[1].b2b, owner: null, source: "obtest" });
  eq("run: the Groups tab's group wins over Sheet1's", [got.get(`${P}G`)?.group_no, got.get(`${P}G`)?.b2b, got.get(`${P}G`)?.name, got.get(`${P}G`)?.source],
    [2, G[2].b2b, "G Co", "groups_tab"]);
  eq("run: a joined tag is one client, its name the tag", got.get(`${P}J1&${P}J2`), {
    tag: `${P}J1&${P}J2`, status: "Churned", name: `${P}J1&${P}J2`, client_type: "Cleaning", group_no: null, b2b: null, owner: null, source: "onboarding" });
  eq("run: a spaced pair is two clients; the Groups tab maps one", [got.get(`${P}S1`)?.group_no, got.get(`${P}S1`)?.name, got.get(`${P}S2`)?.group_no, got.get(`${P}S2`)?.status],
    [1, "S Co", null, "Active"]);
  eq("run: a client only on the onboarding tab is added, its name the tag", [got.get(`${P}N`)?.status, got.get(`${P}N`)?.name], ["Not Found", `${P}N`]);
  check("run: the halves and the tracker-only client are gone; Sheet1 and Groups tab extras never added",
    [`${P}J1`, `${P}J2`, `${P}T`, `${P}X`, `${P}Y`].every((t) => !got.has(t)));
  const othersLeft = (await c.query(`SELECT count(*)::int AS n FROM client_tags WHERE tag NOT LIKE $1`, [LIKE])).rows[0].n;
  check("run: every client the onboarding tab does not list is removed", othersLeft === 0, `${othersLeft} of ${others} left`);
  check("run: says how many it wrote and removed", run.lines.some((l) => l === `synced 6 client tags (removed ${others + 3} stale).`),
    run.lines.filter((l) => /synced/.test(l)).join(" | "));

  const again = await quiet(() => syncScript({ env: ENV, connect: async () => nested(c), maxRemovals: 0 }));
  check("a second run removes nothing, so even a cap of 0 lets it through", !again.error && again.lines.some((l) => l === "synced 6 client tags (removed 0 stale)."),
    again.error?.message ?? again.lines.filter((l) => /synced/.test(l)).join(" | "));
});

// ── N. Nothing reached a network, nothing was left ──────────────────────────

section("N. nothing reached a network, nothing was left");
eq("no address outside the stubs was called", net.refused, []);
const left = (await pool.query(`SELECT count(*)::int AS n FROM client_tags WHERE tag LIKE $1`, [LIKE])).rows[0].n;
check("no OBTEST_ client left", left === 0, String(left));
await pool.end();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
