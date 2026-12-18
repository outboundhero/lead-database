// The Clay pulls' engine (migration 158's clay_runs): one slice at a time, by
// the enrichment worker's Clay loop (scripts/enrich-worker.mjs clayLoop), never
// sharing AI Ark's throttle. Both pulls: "Find Companies from LinkedIn (Clay)"
// and "Find People from LinkedIn (Clay)".
//
// A slice claims one due pull under a 10-minute lease (claim_token; every
// cursor write is fenced on it), then, in this order:
//   1. a page whose answer was asked for while the last slice died (the
//      worker stopped between Clay's answer and our write: progress.inflight)
//      is counted as possibly used (lost_results), never asked again (a search
//      reads forward only);
//   2. the switches (company pulls, the Clay searches, the client on both
//      lists): off, the pull stops;
//   3. the workspace's pause after a 402 (clay_quota): the pull waits, until
//      the reset or a person clears it (looked at again every 15 minutes);
//   4. the size left (results read and possibly used count against it), the
//      query it is on, and the page's size against the reserve (quota.mjs
//      pageAsk: never under 15% of the period's results; 25 while the
//      allowance is unknown or over an hour old);
//   5. the search, made when the query has none (free; a 400 ends the pull
//      with Clay's words);
//   6. one page (Clay's run, clamped to the search's own allowance), written in
//      one statement: the new rows and their input cells in the client's
//      Companies (pipeline) table (key clay:<clay_company_id>, queued for the
//      row loop), the registry (clay_records), which client got which record
//      (clay_client_records), the pull's counters and its cursor. A page id
//      (progress.last_page) makes a page count once when a write is retried.
//      A people page writes, in the same one statement, its People (pipeline)
//      rows (key clay:<clay_profile_id>, held: the people release queues them
//      while the client is on people runs, at most 2,000 open a table), the
//      company row each person needs and the client lacks (built from their
//      job, free: key clay-co:<domain, else name:<name>>, queued), and each
//      person's company_row.
//
// The dedupe after each page (whatever the query left out): a record this
// client got from an earlier Clay pull (seen_before), a domain already in its
// Companies table from any source (already_held), or the same record twice
// (skipped) is not written; each still counted, as Clay counted it. A person
// (sortPeople): an earlier Clay pull's (seen_before; one that was not written
// then, past the room, at another company than the one asked about or with no
// company, is weighed again: fix 6), one already in the client's People table
// from any source by LinkedIn address or by name at the same company (domain,
// else company name) (already_held), one past the room at their company
// (over_room: people a company, less the people the client's People table
// holds there with a usable email or still to be worked, this pull's own among
// them, so the room holds across its role queries), or with no Clay id, twice
// on a page, or with no company (skipped) is not written.
//
// Run 2, "Find People from LinkedIn (Clay): at its companies" (a people pull
// whose filters say phase at_companies; query.mjs atCompaniesQueries): each
// query asks about a batch of the client's own company rows (its rows and
// domains). After each page the batch's rows are read once (their names and
// office cells), and each person is matched back to one of them (map.mjs
// matchedJobAt: the job's domain, its registrable domain, then the company's
// name, as normalize-company-name reads it, which is all Clay gives (the pilot
// probe); a current job only, a job Clay doesn't mark current counting as
// current since the query asked for is_current = true; exactly one company of
// the batch). One it places nowhere is other_company (skipped, counted by why:
// past_job, tie, none) and not written. One it places goes under that row (no
// company row is built), with the room for one person a company, its office
// inside the client's area as the written place (D13), the label "Find People
// from LinkedIn (Clay): at its companies", and the row's domain and company
// key on its record. progress.matched counts the tiers people were matched
// back by and the misses (together skipped_why.other_company).
//
// Run 2 asks role by role (the client's order, its parts kept on the pull:
// filters.parts), each company once a role, one person a company (limit 1 by
// clay_company_id), and keeps each company's asks row (clay_company_asks, 161)
// in the page's own statement, fenced as the rest is, on this pull's rows only
// (still asking, this pull the last to ask): a company's role is marked asked
// once its batch's search has ended with nobody more (not cut short at the
// search's own allowance or a limit Clay stopped at), or once it returned
// someone there (a pull that ends on its size mid-batch leaves the others to
// carry the role on in the next pull); the person written there is its
// found_row_id; and once
// its last role is marked with nobody written in the round, it is settled
// "all_roles" (the days before it is asked again count from then). When every
// query has been read (after the last page, or before a page with nothing
// left: check issue 1), the companies of this pass still open (their role
// marked, still asking, nobody matched back there in this pass, and no one
// under the row now with a usable email or still being worked) are asked
// their next role: new queries appended as a new pass, within the 100 a pull
// holds (room kept for the roles after) and the results it has left; the
// rest wait for the next pull, which carries each on where this one left
// off. The pull finishes only when nothing is appended, its words naming the
// role reached (progress.at: the roles, companies asked, found, settled and
// refused, splits, the companies left waiting). A company whose round wrote
// someone is never settled here: once its pull has ended and its people have
// been worked, the worker's sweep (asks.mjs settleClayAsks) settles it "found"
// (someone usable there) or, every role asked, "all_roles". No AI Ark company
// row is queued again when a company settles (the one-button build's).
//
// What Clay answers (client.mjs) and what the pull does:
//   429 (still limited after the waits) or no answer / 5xx: the pull backs
//     off; a page asked again only because no data came back, and every
//     failed call counted as possibly used; 3 such pages in a row stop it;
//   402: the workspace is paused (quota.mjs pauseAfter402) and the pull waits;
//   404 (the search expired): made again, with this pull's own domains left
//     out first, at most twice a query; then the pull stops. Run 2's is made
//     again from its own base, its companies kept (T3) and the people at them
//     left out first (start.mjs heldPeopleAt), within run 2's own longest
//     query and 1,000 inline identifiers;
//   400: the pull ends in error with Clay's words; 401/403: the key. Run 2
//     (fix 2, check issue 1): a 400, 409 or 422 when an entry's search is
//     made, or on its search's first page (nothing came back, nothing was
//     charged), splits the companies asked in two inside the entry (a queue
//     of pieces, so the 100 queries are never outgrown; making a search is
//     free), down to one company; one refused alone, once Clay has taken a
//     query of the same role, is its web address: settled "refused" with
//     Clay's words, and the entry moves on (past 10 in one pull, the pull
//     ends in error instead). Before Clay has taken any query
//     of the role, the first such company is only held as suspect and the
//     next one is tried; a second refusal means the query itself is what
//     Clay refuses (another reason), and the pull ends in error with Clay's
//     words. A 400 on a later page ends the pull in error, as run 1's does.
//
// A cancel is seen before each page is asked for; a page Clay already
// answered is still written. A stopping worker asks nothing new: every wait
// ends (shouldStop), and a page in flight is written before the slice ends.
//
// Client runs (P4, step 4 of the Clay work): a pull a lead run starts keeps
// the run in filters.client_run, and every row it writes carries the run's id
// in enrich_rows.client_run_id; a pull with none writes its rows as before.
//
// Counts (C10 step 3; 166's clay_runs purpose 'count', made by start.mjs
// startClayCount; count.mjs holds a count's numbers and words). A count works
// as a pull does (the claim, the switches, the pause, the reserve, the search,
// one page at a time, every answer Clay gives) but writes no row, cell or
// delivery: each page keeps, in one statement fenced as a pull's, the
// registry (clay_records), which client got which record (clay_client_records:
// outcome 'counted', or already_held, duplicate, seen_before, over_room or
// skipped, no row_id), the counters (progress.counted: the new ones) and the
// cursor. Its pages ask clay_search.count.page_size (500), and each page's Clay
// answer time is kept (progress.answer, pulls' too). Its dedupe is a pull's
// plus its own records, since it writes no row: another record with a web
// address, a LinkedIn address or a name at the company it counted already is
// a duplicate (the same company or person: counted once, and never held by
// the client), the same record again (under a second job type, or read again
// after Clay dropped a search) is already held (counted once), and, for the
// room at a company, the people it counted there count (progress.dupes: each
// of its own). A record a count only listed (counted or a duplicate, no row)
// is weighed again by every later pull and count, of both kinds: it takes what
// that run did with it. A count stops at its check-in: once it has
// used its size (its check-in) it reads on to the end of the search it is on
// (at most search_max, what one pull reads, inside one search), then stops
// (code check_in) to ask; Keep counting (start.mjs continueClayRun) raises its
// size to its ceiling. It ends exact ("All N matches counted") only when every
// search ended with Clay having no more and no page Clay may have served was
// lost on the way (progress.missing), else "at least N". It tries a failing
// slice 12 times (a pull 6), and a search Clay dropped after it had read more
// than clay_search.count.remake_max is not read again from the top (code
// remake) unless a person continues. Continue (start.mjs continueClayRun) puts
// a stopped count or pull back in the queue: this engine reads on from its
// cursor.
//
// Adds (C10 step 5; 166's purpose 'add', made by start.mjs startClayAdd: Add
// from the count; add.mjs holds an add's numbers and words). The claim takes
// an add as it takes a pull or a count, and its slice (advanceAdd) asks Clay
// nothing: no client, no allowance, no pause. In this order: the switches
// (the pipelines its kind needs and the Clay searches; off: it stops, saying
// why. The counts' own switch is not one: as a count going reads on, an add
// going reads on when counts are switched off, and Stop adding ends it); the
// disk line (the database and its WAL at or over
// clay_search.count.disk_line_gib, or a size it can't read: it waits, looking
// again every 5 minutes); the rows its tables still have to work (held,
// queued, running or waiting: 2,000 or more in the table it writes, or for
// people in the Companies table, and it waits, looking again every minute);
// either wait ends it done instead when nothing is left in its count's list
// (its last slice took the rest, or a later pull or count took it); then the
// next 500 records still in its count's list (counted, no row, its count the
// last to see them), at most its size and the room, sorted again as a pull
// sorts a page against the tables as they are now (a record a count only
// listed is weighed again: already held, past the room, else written), and
// written with a pull's one statement and no result read: rows and their
// cells (companies queued, people held with the company row built free from
// their job), which client got which record (each record taken leaves the
// list: written with its row, or what it is now; not a sighting, so its times
// seen are kept), the counters (fetched stays 0) and the cursor
// (progress.taken), counted once by a page id, and written only while the add
// is running and its claim is this slice's, so a Stop adding (a cancel), or a
// claim another worker took over, before the write leaves the rest counted.
// It ends done when its count's list has no more or it has taken its size
// (Add N: N; Add all: what was left in the list at its Start, so records its
// count lists later, by Keep counting or Continue, mostly wait for the next Add).
// Its rows' clay_run is the add, whose filters keep its count's (the keyword
// union every row's rule check reads). A failing slice backs off as a pull's
// (6 tries), its wait dropped so the card shows the failure.
//
// Plain JavaScript: the worker and the tests share it.

import { randomUUID } from "node:crypto";
import { clientRunIdOf } from "../client-runs/link.mjs";
import { settingsFrom } from "../enrich/settings.mjs";
import { trackOf } from "../aiark/people-requests.mjs";
import { ClayError, clayFor, clip } from "./client.mjs";
import { DEMO_WORKSPACE } from "./demo.mjs";
import {
  asksCurrentJob, clayCompanyInputs, clayIdOf, clayPersonInputs, companyKey, companySearchText, currentJob, linkedinKey, matchedJobAt, nameKey, officePlaceOf,
  personCompanyInputs, personCompanyRowKey, personSearchText, sane,
} from "./map.mjs";
import { CLAY_LABELS } from "./labels.mjs";
import {
  AT_COMPANIES_QUERY_CHARS, AT_INLINE_IDS_MAX, AT_QUERY_CHARS_MAX, atCompaniesPiece, atCompaniesQueries, PEOPLE_EXCLUDE_FN, PEOPLE_PER_COMPANY, QUERIES_MAX, withHeld,
} from "./query.mjs";
import { lostPageStreak, pageAsk, pauseAfter402, pauseText, readClayQuota, recordPeriodQuota } from "./quota.mjs";
import { claySwitchRefusal } from "./refusals.mjs";
import { atCompaniesHeld, CLAY_LEASE_MIN, clayTableOf, companiesTableOf, databaseSize, heldDomains, heldPeople, heldPeopleAt } from "./start.mjs";
import { COUNT_ATTEMPTS, countAhead, countMost, countNumbersOf, countStopWords, isClayCount } from "./count.mjs";
import {
  ADD_DISK_LOOK_MS, ADD_LOOK_MS, ADD_OPEN_COUNT_MAX, ADD_OPEN_STATUSES, ADD_SLICE, addDiskWait, addRoom, addStopWords, isClayAdd,
} from "./add.mjs";
import { bareDomain } from "../enrich/domain.mjs";

/** A slice holds its pull this long; a pull claimed longer ago is taken again (start.mjs keeps it, for Continue too). */
export { CLAY_LEASE_MIN };
/** Tries of a failing slice (no answer, a 5xx, a rate limit given up) before a pull ends in error (a count's: COUNT_ATTEMPTS, 12). */
export const PULL_ATTEMPTS = 6;
/** The tries a row's failing slices get: a count's 12, a pull's 6. */
const attemptsOf = (run) => (isClayCount(run) ? COUNT_ATTEMPTS : PULL_ATTEMPTS);
const BACKOFF_MAX_MS = 15 * 60_000;
/** How long a paused pull waits before it looks at the pause again (a pause a person clears has no end time). */
export const PAUSE_LOOK_MS = 15 * 60_000;
/** A query's search is made again at most this often after it expired (404). */
export const REMAKES_MAX = 2;
const WRITE_RETRIES = 3;
const WRITE_RETRY_MS = 500;

/**
 * What an earlier Clay pull did with a person that is weighed again when Clay returns them (fix 6): nothing was
 * written then. Past the room at their company (over_room), at none of the companies a run-2 query asked about
 * (other_company), or with no company at all (skipped: the one way a person's record is kept as skipped).
 */
export const REWEIGHED_OUTCOMES = Object.freeze(["over_room", "other_company", "skipped"]);
const REWEIGHED = new Set(REWEIGHED_OUTCOMES);
const REWEIGHED_SQL = REWEIGHED_OUTCOMES.map((o) => `'${o}'`).join(", ");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n).toLocaleString("en-US");
const backoffMs = (attempts) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
const text = (v) => (v == null ? "" : String(v).trim());
const HAS_WORK = `q.status IN ('queued', 'running')`;
/**
 * The rows this worker works: pulls, counts (C10 step 3) and adds (step 5; a worker before it never claimed one). Read
 * through to_jsonb, so before 166 (no purpose column) every row is a pull.
 */
const WORKED = `coalesce(to_jsonb(q) ->> 'purpose', 'pull') IN ('pull', 'count', 'add')`;

/**
 * A record a count only listed (C10 step 3): counted (new to the client), or a duplicate of one it counted (another
 * record with its web address, LinkedIn address or name at the company), and no row written for it yet. Neither is
 * held by the client: every later pull and count weighs it again, and it takes what that run did with it. `t` the
 * table's alias.
 */
const LISTED_ONLY = (t) => `(${t}.outcome IN ('counted', 'duplicate') AND ${t}.row_id IS NULL)`;
/** The same, as a prior record reads in a page's sort. */
const listedOnly = (p) => (p?.outcome === "counted" || p?.outcome === "duplicate") && (p.row_id === null || p.row_id === undefined);

/** "count", "add" or "pull", in a log line. */
const nounOf = (run) => (isClayCount(run) ? "count" : isClayAdd(run) ? "add" : "pull");

/** A count as it stands in this slice (its counters and progress as written so far), for its numbers and words. */
const countRow = (ctx) => ({ ...ctx.run, fetched: ctx.fetched, lost_results: ctx.lost, progress: ctx.progress, queries: ctx.queries });

/**
 * A page's Clay answer time kept (C10 step 3: Clay's time for a 500-result page is not measured yet), in progress.answer:
 * the pages timed, the last, the longest and the sum, in ms. Small at any size.
 */
function answerTimes(prev, ms) {
  const p = prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {};
  const n = (v) => Math.max(0, Math.floor(Number(v) || 0));
  const t = Math.max(0, Math.round(Number(ms) || 0));
  return { pages: n(p.pages) + 1, last_ms: t, max_ms: Math.max(n(p.max_ms), t), total_ms: n(p.total_ms) + t };
}

/** Is the pull run 2, "Find People from LinkedIn (Clay): at its companies" (a people pull whose filters say phase at_companies)? */
const atCompaniesPull = (run) => run?.kind === "people" && run?.filters?.phase === "at_companies";

// ── Run 2's own parts: an entry's pieces and the pull's progress.at ─────────

/** The refused web addresses run 2's progress lists by name (each with Clay's words); the count goes on past them. */
const REFUSED_LISTED = 20;
/**
 * The most companies one run-2 pull settles "refused", one by one. Clay is sent only registrable domains a batch can
 * hold, so more than this many means something other than the companies is wrong: the pull ends in error rather than
 * lock more of them out for recheck_days.
 */
export const REFUSED_MAX = 10;
/** A role as clay_company_asks.roles_done holds it (161's check): never marked otherwise. */
const ROLE_KEY = /^[a-z][a-z_]{0,31}$/;

/**
 * Is this entry of a run-2 pull's queries one that asks about a batch of the client's companies (its role, its rows
 * and their domains, query.mjs atCompaniesQueries)?
 */
const atEntry = (run, query) =>
  atCompaniesPull(run) && typeof query?.role === "string" && Array.isArray(query?.rows) && Array.isArray(query?.domains);

/**
 * @typedef {{ rows: number[], domains: string[] }} AtPiece  companies one search asks about: rows and the domains sent, in order
 */

/** A piece as stored, each company kept only with its row and its domain. @returns {AtPiece} */
function cleanPiece(p) {
  /** @type {AtPiece} */
  const out = { rows: [], domains: [] };
  const rows = Array.isArray(p?.rows) ? p.rows : [];
  rows.forEach((v, i) => {
    const id = Number(v);
    const d = p?.domains?.[i];
    if (Number.isSafeInteger(id) && id > 0 && typeof d === "string" && d && !out.rows.includes(id)) {
      out.rows.push(id);
      out.domains.push(d);
    }
  });
  return out;
}

/** The companies a run-2 entry's search asks about now: its piece (what a refusal left it on), else its whole batch. */
const pieceOf = (query) => cleanPiece(query?.piece ?? query);
/** The pieces a run-2 entry still has to ask after this one, in order. @returns {AtPiece[]} */
const queueOf = (query) => (Array.isArray(query?.queue) ? query.queue.map(cleanPiece).filter((p) => p.rows.length) : []);
/** A piece less the companies already matched back in this pass (their role is marked: never asked again by a split). */
function unanswered(piece, mapped) {
  /** @type {AtPiece} */
  const out = { rows: [], domains: [] };
  piece.rows.forEach((id, i) => {
    if (!mapped.has(id)) {
      out.rows.push(id);
      out.domains.push(piece.domains[i]);
    }
  });
  return out;
}

/**
 * Run 2's own progress (progress.at), read with its defaults:
 *   role, roles    the role read last, and every role read, in order (the role reached)
 *   asked          companies a role was marked asked for (counted in the page's own statement)
 *   found          companies a person was written under, the round's first (the same)
 *   settled        companies settled "all_roles": every role asked, nobody written (the same)
 *   refused        web addresses Clay refused (settled "refused"); refused_list the first REFUSED_LISTED, with its words
 *   splits         queries split in two after Clay refused them
 *   accepted       the roles Clay has taken a query of (a page came back)
 *   suspect        a company refused alone before Clay took any query of its role: not settled until it does
 *   mapped         the companies matched back in this pass (their role marked; never asked the next role in this pull)
 *   pass_from      where this pass's entries begin; passes: passes made (each later role's batches are one)
 *   waiting        companies left for the next pull with their next role (the size, or the queries a pull holds)
 *   paged          the search a page was last read from (a 400 on another one's first page splits its companies)
 *   next_piece     the entry whose piece's search ended, its next piece not yet made
 */
function atProgress(p) {
  const a = p?.at && typeof p.at === "object" && !Array.isArray(p.at) ? p.at : {};
  const n = (v) => Math.max(0, Math.floor(Number(v) || 0));
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    role: typeof a.role === "string" ? a.role : null,
    roles: list(a.roles).filter((r) => typeof r === "string"),
    asked: n(a.asked),
    found: n(a.found),
    settled: n(a.settled),
    refused: n(a.refused),
    refused_list: list(a.refused_list).slice(0, REFUSED_LISTED),
    splits: n(a.splits),
    accepted: list(a.accepted).filter((r) => typeof r === "string"),
    suspect: a.suspect && typeof a.suspect === "object" && Number.isSafeInteger(Number(a.suspect.row_id)) ? a.suspect : null,
    mapped: [...new Set(list(a.mapped).map(Number).filter((x) => Number.isSafeInteger(x) && x > 0))],
    pass_from: n(a.pass_from),
    passes: Math.max(1, n(a.passes)),
    waiting: n(a.waiting),
    paged: typeof a.paged === "string" ? a.paged : null,
    next_piece: Number.isInteger(a.next_piece) ? a.next_piece : null,
  };
}

/** A role's words on a run-2 pull (its parts' label), else its key. */
const roleLabel = (run, role) => {
  const r = (Array.isArray(run?.filters?.parts?.roles) ? run.filters.parts.roles : []).find((x) => x?.role === role);
  return text(r?.label) || text(role) || "?";
};

/** Run 2's longest query, as its parts keep it (12,000 unless set). */
const atLimitOf = (parts) => {
  const n = Number(parts?.queryChars);
  return Number.isInteger(n) && n >= 1000 && n <= AT_QUERY_CHARS_MAX ? n : AT_COMPANIES_QUERY_CHARS;
};

/** A refused company as run 2's progress lists it, Clay's words cut. */
const refusedEntry = (one) => ({ row_id: Number(one.row_id), domain: text(one.domain).slice(0, 253), role: text(one.role).slice(0, 32), words: clip(text(one.words), 300) });

class LostClaim extends Error {}
class Cancelled extends Error {}

/** Is any Clay pull or count due now? (The worker's drain-and-exit mode asks.) False before migration 158. */
export async function clayRunDue(pool) {
  try {
    const { rows } = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM clay_runs q WHERE ${HAS_WORK} AND q.next_try_at <= now()
                       AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $1)) AND ${WORKED}) AS due`,
      [CLAY_LEASE_MIN]
    );
    return rows[0].due === true;
  } catch (e) {
    if (e?.code === "42P01") return false;
    throw e;
  }
}

async function claimRun(pool) {
  const { rows } = await pool.query(
    `UPDATE clay_runs r
        SET claim_token = $1, claimed_at = now(), started_at = coalesce(r.started_at, now()), status = 'running'
      WHERE r.id = (
        SELECT q.id FROM clay_runs q
         WHERE ${HAS_WORK} AND q.next_try_at <= now()
           AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $2)) AND ${WORKED}
         ORDER BY q.next_try_at, q.created_at
         LIMIT 1
           FOR UPDATE SKIP LOCKED)
      RETURNING r.*`,
    [randomUUID(), CLAY_LEASE_MIN]
  );
  return rows[0] ?? null;
}

/** Saves the cursor (fenced on the claim), the queries too when given. A cancel stops the slice here, before anything is asked. */
async function savePosition(ctx, { queries = null, lost = 0, workspace = null } = {}) {
  const { rows } = await ctx.pool.query(
    `UPDATE clay_runs SET progress = $3, queries = coalesce($4::jsonb, queries), lost_results = lost_results + $5,
            workspace_id = coalesce($6, workspace_id), claimed_at = now()
      WHERE id = $1 AND claim_token = $2 RETURNING status`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress, queries === null ? null : JSON.stringify(queries), lost, workspace]
  );
  if (!rows[0]) throw new LostClaim();
  if (lost) ctx.lost += lost;
  if (queries) ctx.queries = queries;
  if (rows[0].status === "cancelled") throw new Cancelled();
}

/** Lets go of the pull until `inMs` from now. */
async function release(ctx, { inMs = 0, attempts = 0, lastError = null } = {}) {
  await ctx.pool.query(
    `UPDATE clay_runs SET claim_token = NULL, claimed_at = NULL, progress = $3, attempts = $4, last_error = $5,
            next_try_at = now() + make_interval(secs => $6)
      WHERE id = $1 AND claim_token = $2`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress, attempts, lastError, Math.max(0, inMs) / 1000]
  );
}

/**
 * Ends the pull (a cancelled pull stays cancelled), and gives its deliveries their counts. How it ended is kept in
 * progress.stop_code: `code` for a stop (reserve: Clay's reserve; switch: a switch turned off; lost: answers lost in a
 * row; expired: its search expired too often), else its status (done, error, cancelled; a pull cancelled meanwhile:
 * cancelled). A manager's pull's people step reads it (client-runs/pull.mjs clayEndCode): run 2 never follows a run 1
 * that stopped at the reserve or on a switch, and never needs the words to tell. An add's delivery (C10 step 5)
 * received the records it took from its count's list (it reads no Clay result).
 */
async function finish(ctx, { status, stopReason = null, lastError = null, code = null }) {
  const { rows: [r] } = await ctx.pool.query(
    `UPDATE clay_runs
        SET status = CASE WHEN status = 'running' THEN $3 ELSE status END,
            stop_reason = coalesce($4, stop_reason),
            last_error = CASE WHEN $3 IN ('done', 'stopped') THEN $5 ELSE coalesce($5, last_error) END,
            progress = $6::jsonb || jsonb_build_object('stop_code', CASE WHEN status = 'running' THEN $7::text ELSE status END),
            finished_at = coalesce(finished_at, now()), claim_token = NULL, claimed_at = NULL
      WHERE id = $1 AND claim_token = $2
      RETURNING status, fetched, written, source_id, company_source_id, coalesce((progress ->> 'companies_made')::int, 0) AS companies_made,
                coalesce((progress ->> 'taken')::int, 0) AS taken`,
    [ctx.run.id, ctx.run.claim_token, status, stopReason, lastError, ctx.progress, code ?? status]
  );
  const received = isClayAdd(ctx.run) ? r?.taken : r?.fetched;
  if (r?.source_id) await ctx.pool.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, received, r.written]);
  if (r?.company_source_id) await ctx.pool.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [r.company_source_id, r.companies_made]);
  ctx.log?.(`${labelOf(ctx.run)} ${nounOf(ctx.run)} ${ctx.run.id.slice(0, 8)} (${ctx.run.client_tag}): ${r?.status ?? "?"}${stopReason ? `: ${stopReason}` : ""}${lastError ? ` (${lastError})` : ""}`);
  return r?.status;
}

/**
 * Ends a count (C10 step 3) with its stop code and its words (count.mjs countStopWords): done when every search ended
 * (exact or at least) or at its ceiling, else stopped (its check-in, the reserve, lost answers, a search dropped too
 * often or past remake_max). Answers the count's id.
 *
 * @param {any} ctx
 * @param {"done" | "ceiling" | "check_in" | "reserve" | "lost" | "expired" | "remake"} code
 * @param {Record<string, any>} [extra]  what the words name (countStopWords)
 * @param {string | null} [lastError]
 */
async function endCount(ctx, code, extra = {}, lastError = null) {
  ctx.progress = settled(ctx.progress);
  const status = code === "done" || code === "ceiling" ? "done" : "stopped";
  await finish(ctx, { status, stopReason: countStopWords(countRow(ctx), code, extra), code, lastError });
  return ctx.run.id;
}

/** A pull's label in a log line. */
const labelOf = (run) => (atCompaniesPull(run) ? CLAY_LABELS.peopleAtCompanies : CLAY_LABELS[/** @type {"companies" | "people"} */ (run?.kind)] ?? "Clay");

/** The progress without the page in flight. */
const settled = (p) => {
  const { inflight, ...rest } = p ?? {};
  void inflight;
  return rest;
};

/** Why every query ended, in plain words. */
function endReason(p, count, kind = "companies") {
  const ended = Object.values(p.ended ?? {});
  if (ended.length && ended.every((e) => e === "query_limit")) return `Reached the query's limit: Clay stopped this search at its own limit.`;
  if (ended.some((e) => e === "search_spent")) return "Clay's allowance for one search was used up, so the pull ended there. A new pull makes a new search.";
  const what = kind === "people" ? "people" : "companies";
  return count > 1 ? `All matches pulled: Clay had no more ${what} for these searches.` : `All matches pulled: Clay had no more ${what} for this search.`;
}

/**
 * How a run-2 pull ended, in plain words: every role it could ask asked ("all": "Every role asked", or "Done for now"
 * when companies wait for the next pull), or its size used ("size"); the companies asked about, the role reached, how
 * many had someone new written, and the web addresses Clay refused and the companies left for the next pull, when
 * there are any.
 *
 * @param {{ run: any, queries: any[], progress: any }} ctx
 * @param {"all" | "size"} why
 */
function atEndReason(ctx, why) {
  const at = atProgress(ctx.progress);
  const companies = new Set();
  for (const q of ctx.queries) if (Array.isArray(q?.rows)) for (const r of q.rows) companies.add(Number(r));
  const n = companies.size;
  const of = `${fmt(n)} of the client's companies`;
  const reached = at.roles.length ? `"${roleLabel(ctx.run, at.roles[at.roles.length - 1])}"` : null;
  const found = at.found ? `someone new was found at ${fmt(at.found)} of them` : "nobody new was found";
  const head = why === "size"
    ? `The pull has the results it asked for (${fmt(ctx.run.size_requested)}): Clay was asked about ${of}${reached ? `, role by role up to ${reached}` : ""}, and ${found}. The companies not yet asked every role carry on in the next pull.`
    : `${at.waiting ? "Done for now" : "Every role asked"}: Clay was asked about ${of}${reached ? `, role by role up to ${reached}` : ""}, and ${found}.`;
  const refused = at.refused ? ` Clay refused ${fmt(at.refused)} web ${at.refused === 1 ? "address" : "addresses"}, each settled with Clay's words.` : "";
  const waiting = at.waiting
    ? ` ${fmt(at.waiting)} ${at.waiting === 1 ? "company waits" : "companies wait"} for the next pull, which carries ${at.waiting === 1 ? "it" : "each"} on where this one left off (the pull's size, the ${fmt(QUERIES_MAX)} queries a pull holds, or a search Clay cut short).`
    : "";
  return `${head}${refused}${waiting}`;
}

// ── The page write ──────────────────────────────────────────────────────────

// One statement: rows and input cells (new records), the registry, which
// client got which record, the counters and the cursor. Stamped (a pull a
// lead run started) it writes the run's id on the rows it inserts. A record a
// count only listed (LISTED_ONLY: counted or a duplicate, no row), weighed again, takes what
// this pull did with it (written, with its row; or already held).
//
// An add's (C10 step 5, `add`): the same statement, writing only while the add
// is running and its claim is still this slice's (st.live: a Stop adding that
// lands before it, or a claim another worker took over or took and let go
// meanwhile, leaves the rest counted: no row, no record off the list, no
// counter, no cursor; a pull writes a page even then, since Clay charged for
// it, but an add loses nothing by not writing), with no registry write (its
// count registered the records) and a record it takes kept as seen as it was
// (an add is no sighting: its times seen and when last seen unchanged). Its
// fetched and lost are 0 (no Clay result is read), a page written before
// (repeat) keeps the progress it wrote then, and it answers the progress kept
// (unchanged when it wrote nothing).
const addParts = (add) => ({
  live: add ? ", status = 'running' AND coalesce(claim_token = $2, false) AS live" : "",
  only: add ? " AND (SELECT live FROM st)" : "",
  none: add ? "(SELECT repeat FROM st) OR NOT (SELECT live FROM st)" : "(SELECT repeat FROM st)",
  seen: add ? "seen_count = clay_client_records.seen_count, last_seen_at = clay_client_records.last_seen_at" : "seen_count = clay_client_records.seen_count + 1, last_seen_at = now()",
  progressOk: add ? " AND (SELECT live FROM st) AND NOT (SELECT repeat FROM st)" : "",
});
const writeSql = (stamp, { add = false } = {}) => {
  const a = addParts(add);
  const g = add
    ? ""
    : `
  ), g AS (
    INSERT INTO clay_records (kind, clay_id, demo, name, domain, linkedin_key, record, first_run_id)
    SELECT $13, x.clay_id, $6::boolean, x.name, x.domain, x.linkedin_key, x.record, $1::uuid FROM x
     WHERE NOT (SELECT repeat FROM st)
    ON CONFLICT (kind, clay_id, demo) DO UPDATE
      SET seen_count = clay_records.seen_count + 1, last_seen_at = now(), record = EXCLUDED.record,
          name = coalesce(EXCLUDED.name, clay_records.name), domain = coalesce(EXCLUDED.domain, clay_records.domain),
          linkedin_key = coalesce(EXCLUDED.linkedin_key, clay_records.linkedin_key)
    RETURNING 1`;
  return `
  WITH st AS (
    SELECT status, claim_token = $2 AS held, (progress->>'last_page') IS NOT DISTINCT FROM $7::text AS repeat${a.live}
      FROM clay_runs WHERE id = $1 FOR UPDATE
  ), x AS (
    SELECT * FROM jsonb_to_recordset($5::jsonb)
           AS x(clay_id text, row_key text, search text, cells jsonb, record jsonb, name text, domain text, linkedin_key text,
                company_key text, outcome text)
  ), r AS (
    INSERT INTO enrich_rows (table_id, source_id, row_key, search_text${stamp ? ", client_run_id" : ""})
    SELECT $3::uuid, $4::uuid, x.row_key, x.search${stamp ? ", $16::uuid" : ""} FROM x WHERE x.outcome = 'written'${a.only}
    ON CONFLICT (table_id, row_key) DO NOTHING
    RETURNING id, row_key
  ), c AS (
    INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
    SELECT r.id, kv.key, $3::uuid, 'done', to_jsonb(kv.value), left(kv.value, 300)
      FROM r JOIN x ON x.row_key = r.row_key CROSS JOIN LATERAL jsonb_each_text(x.cells) AS kv
    RETURNING 1${g}
  ), k AS (
    INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, first_run_id, last_run_id, row_id, outcome, domain, linkedin_key, company_key)
    SELECT $14, $13, x.clay_id, $6::boolean, $1::uuid, $1::uuid, r.id,
           CASE WHEN r.id IS NOT NULL THEN 'written' WHEN x.outcome = 'written' THEN 'already_held' ELSE x.outcome END,
           x.domain, x.linkedin_key, x.company_key
      FROM x LEFT JOIN r ON r.row_key = x.row_key
     WHERE NOT (SELECT repeat FROM st)${a.only}
    ON CONFLICT (client_tag, kind, clay_id, demo) DO UPDATE
      SET last_run_id = EXCLUDED.last_run_id, ${a.seen},
          row_id = coalesce(clay_client_records.row_id, EXCLUDED.row_id),
          outcome = CASE WHEN ${LISTED_ONLY("clay_client_records")} THEN EXCLUDED.outcome ELSE clay_client_records.outcome END,
          domain = coalesce(clay_client_records.domain, EXCLUDED.domain),
          linkedin_key = coalesce(clay_client_records.linkedin_key, EXCLUDED.linkedin_key),
          company_key = coalesce(clay_client_records.company_key, EXCLUDED.company_key)
    RETURNING 1
  ), u AS (
    UPDATE clay_runs q
       SET fetched = q.fetched + CASE WHEN ${a.none} THEN 0 ELSE $8::int END,
           written = q.written + (SELECT count(*) FROM r)::int,
           already_held = q.already_held + CASE WHEN ${a.none} THEN 0
                            ELSE $9::int + ((SELECT count(*) FROM x WHERE x.outcome = 'written') - (SELECT count(*) FROM r))::int END,
           seen_before = q.seen_before + CASE WHEN ${a.none} THEN 0 ELSE $10::int END,
           skipped = q.skipped + CASE WHEN ${a.none} THEN 0 ELSE $11::int END,
           lost_results = q.lost_results + CASE WHEN ${a.none} THEN 0 ELSE $12::int END,
           progress = CASE WHEN (SELECT held FROM st)${a.progressOk} THEN $15::jsonb ELSE q.progress END,
           claimed_at = CASE WHEN q.claim_token = $2 THEN now() ELSE q.claimed_at END
     WHERE q.id = $1
    RETURNING q.fetched, q.written, q.lost_results${add ? ", q.progress" : ""}
  )
  SELECT (SELECT held FROM st) AS held, (SELECT status FROM st) AS status, (SELECT repeat FROM st) AS repeat,
         (SELECT count(*) FROM r)::int AS inserted, ${add ? "0" : "(SELECT count(*) FROM g)::int"} AS registered,
         (SELECT fetched FROM u) AS fetched, (SELECT written FROM u) AS written, (SELECT lost_results FROM u) AS lost${add ? ",\n         (SELECT progress FROM u) AS progress" : ""}`;
};
const WRITE_SQL = writeSql(false);
const WRITE_SQL_STAMPED = writeSql(true);
/** An add's companies (C10 step 5): never stamped (no lead run makes an add). */
const WRITE_ADD_SQL = writeSql(false, { add: true });

// A people page, one statement: the company rows the page's people need and the
// client lacks (built from their jobs; co), each person's company row (theirs
// already, or the one just made: coid), the held People rows and their input
// cells (the source object kept as a JSON object, company_row added), the
// registry, which client got which record (with the dedupe keys), the counters
// (over_room too) and the cursor. Stamped (a pull a lead run started), every
// row it inserts carries the run's id. A record kept as not written (fix 6:
// REWEIGHED_OUTCOMES; and, C10 step 3, one a count only listed: LISTED_ONLY)
// takes what this pull did with it, and, written now, the keys of the row it
// was written as (run 2: the company asked about).
//
// Run 2's page (`at`) also keeps its companies' asks rows, in the same
// statement: the marks ($20, stamped $21: [{ row_id, role }], the companies of
// the piece asked when its search ended, else those that returned someone)
// add the role to each row's roles_done, its person written on this page
// becomes its found_row_id (the round's first), and a row whose roles are all
// asked with nobody written in the round is settled "all_roles". Only this
// pull's rows still asking are touched (a later pull's or a settled one never
// is), and nothing on a page written before (repeat). How many were marked,
// found and settled is added to progress.at; a page written before keeps the
// progress it wrote then.
//
// An add's people (C10 step 5, `add`): run 1's statement with the changes the
// companies' one makes for an add (writeSql): written only while the add is
// running and its claim is this slice's (its company rows too), no registry
// write, the records' times seen kept, and a page written before keeping the
// progress it wrote then.
const writePeopleSql = (stamp, at = false, { add = false } = {}) => {
  const a = addParts(add);
  const weighed = `(clay_client_records.outcome IN (${REWEIGHED_SQL}) OR ${LISTED_ONLY("clay_client_records")})`;
  const rekeyed = (col) =>
    `CASE WHEN ${weighed} AND EXCLUDED.outcome = 'written'
               THEN coalesce(EXCLUDED.${col}, clay_client_records.${col}) ELSE coalesce(clay_client_records.${col}, EXCLUDED.${col}) END`;
  const marks = `$${stamp ? 21 : 20}`;
  // Settled "all_roles": every role of the round asked once the marks are in, and nobody written in the round.
  const allAsked = `cardinality(an.after) >= an.roles_total AND an.found_after IS NULL`;
  // The asks rows are locked in row order, as a Start locks them (start.mjs atCompaniesMoved), so a page written late
  // by a cancelled pull and the next pull's Start never wait on each other in a circle.
  const asks = `
  ), am AS (
    SELECT m.row_id, m.role, a.roles_done AS before, a.roles_total, a.found_row_id AS found_before
      FROM jsonb_to_recordset(${marks}::jsonb) AS m(row_id bigint, role text)
      JOIN clay_company_asks a ON a.company_row_id = m.row_id AND a.demo = $6::boolean AND a.last_run_id = $1::uuid AND a.state = 'asking'
     WHERE NOT (SELECT repeat FROM st)
     ORDER BY a.company_row_id
       FOR UPDATE OF a
  ), an AS (
    SELECT am.*, CASE WHEN am.role = ANY (am.before) THEN am.before ELSE am.before || am.role END AS after,
           coalesce(am.found_before, (SELECT min(r.id) FROM r JOIN x ON x.row_key = r.row_key WHERE x.co_id = am.row_id)) AS found_after
      FROM am
  ), ak AS (
    UPDATE clay_company_asks a
       SET roles_done = an.after,
           last_asked_at = CASE WHEN cardinality(an.after) > cardinality(an.before) THEN now() ELSE a.last_asked_at END,
           found_row_id = an.found_after,
           state = CASE WHEN ${allAsked} THEN 'settled' ELSE a.state END,
           settled_why = CASE WHEN ${allAsked} THEN 'all_roles' ELSE a.settled_why END,
           settled_at = CASE WHEN ${allAsked} THEN now() ELSE a.settled_at END
      FROM an
     WHERE a.company_row_id = an.row_id AND a.demo = $6::boolean AND a.last_run_id = $1::uuid AND a.state = 'asking'
       AND (cardinality(an.after) > cardinality(an.before) OR an.found_after IS DISTINCT FROM an.found_before)
    RETURNING cardinality(an.after) > cardinality(an.before) AS marked, an.found_before IS NULL AND an.found_after IS NOT NULL AS found,
              a.state = 'settled' AS settled`;
  const counted = (key, sum) => `'{at,${key}}', to_jsonb(coalesce(($15::jsonb #>> '{at,${key}}')::int, 0) + (${sum})::int)`;
  const progress = at
    ? `CASE WHEN NOT (SELECT held FROM st) OR (SELECT repeat FROM st) THEN q.progress
                           ELSE jsonb_set(jsonb_set(jsonb_set(jsonb_set($15::jsonb, '{companies_made}',
                                          to_jsonb(coalesce(($15::jsonb ->> 'companies_made')::int, 0) + (SELECT count(*) FROM rc)::int)),
                                          ${counted("asked", "SELECT count(*) FROM ak WHERE ak.marked")}),
                                          ${counted("found", "SELECT count(*) FROM ak WHERE ak.found")}),
                                          ${counted("settled", "SELECT count(*) FROM ak WHERE ak.settled")}) END`
    : `CASE WHEN (SELECT held FROM st)${a.progressOk}
                           THEN jsonb_set($15::jsonb, '{companies_made}',
                                          to_jsonb(coalesce(($15::jsonb ->> 'companies_made')::int, 0) + (SELECT count(*) FROM rc)::int))
                           ELSE q.progress END`;
  return `
  WITH st AS (
    SELECT status, claim_token = $2 AS held, (progress->>'last_page') IS NOT DISTINCT FROM $7::text AS repeat${a.live}
      FROM clay_runs WHERE id = $1 FOR UPDATE
  ), co AS (
    SELECT * FROM jsonb_to_recordset($16::jsonb) AS co(row_key text, search text, cells jsonb)
  ), rc AS (
    INSERT INTO enrich_rows (table_id, source_id, row_key, search_text${stamp ? ", client_run_id" : ""})
    SELECT $17::uuid, $18::uuid, co.row_key, co.search${stamp ? ", $20::uuid" : ""} FROM co${add ? " WHERE (SELECT live FROM st)" : ""}
    ON CONFLICT (table_id, row_key) DO NOTHING
    RETURNING id, row_key
  ), cc AS (
    INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
    SELECT rc.id, kv.key, $17::uuid, 'done', to_jsonb(kv.value), left(kv.value, 300)
      FROM rc JOIN co ON co.row_key = rc.row_key CROSS JOIN LATERAL jsonb_each_text(co.cells) AS kv
    RETURNING 1
  ), coid AS (
    SELECT co.row_key, coalesce(rc.id, (SELECT e.id FROM enrich_rows e WHERE e.table_id = $17::uuid AND e.row_key = co.row_key)) AS id
      FROM co LEFT JOIN rc ON rc.row_key = co.row_key
  ), x AS (
    SELECT x.*, coalesce(x.company_row_id, (SELECT coid.id FROM coid WHERE coid.row_key = x.company_row_key)) AS co_id
      FROM jsonb_to_recordset($5::jsonb)
           AS x(clay_id text, row_key text, search text, cells jsonb, record jsonb, name text, domain text, linkedin_key text,
                company_key text, name_key text, company_row_id bigint, company_row_key text, outcome text)
  ), r AS (
    INSERT INTO enrich_rows (table_id, source_id, row_key, search_text, run_status${stamp ? ", client_run_id" : ""})
    SELECT $3::uuid, $4::uuid, x.row_key, x.search, 'held'${stamp ? ", $20::uuid" : ""} FROM x WHERE x.outcome = 'written' AND x.co_id IS NOT NULL${a.only}
    ON CONFLICT (table_id, row_key) DO NOTHING
    RETURNING id, row_key
  ), c AS (
    INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
    SELECT r.id, kv.key, $3::uuid, 'done', kv.value,
           left(CASE WHEN jsonb_typeof(kv.value) = 'string' THEN kv.value #>> '{}' ELSE coalesce(kv.value ->> 'name', kv.value::text) END, 300)
      FROM r JOIN x ON x.row_key = r.row_key
      CROSS JOIN LATERAL jsonb_each(x.cells || jsonb_build_object('company_row', x.co_id::text)) AS kv
    RETURNING 1${add ? "" : `
  ), g AS (
    INSERT INTO clay_records (kind, clay_id, demo, name, domain, linkedin_key, record, first_run_id)
    SELECT $13, x.clay_id, $6::boolean, x.name, x.domain, x.linkedin_key, x.record, $1::uuid FROM x
     WHERE NOT (SELECT repeat FROM st)
    ON CONFLICT (kind, clay_id, demo) DO UPDATE
      SET seen_count = clay_records.seen_count + 1, last_seen_at = now(), record = EXCLUDED.record,
          name = coalesce(EXCLUDED.name, clay_records.name), domain = coalesce(EXCLUDED.domain, clay_records.domain),
          linkedin_key = coalesce(EXCLUDED.linkedin_key, clay_records.linkedin_key)
    RETURNING 1`}
  ), k AS (
    INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, first_run_id, last_run_id, row_id, outcome, domain, linkedin_key, company_key, name_key)
    SELECT $14, $13, x.clay_id, $6::boolean, $1::uuid, $1::uuid, r.id,
           CASE WHEN r.id IS NOT NULL THEN 'written' WHEN x.outcome = 'written' THEN 'already_held' ELSE x.outcome END,
           x.domain, x.linkedin_key, x.company_key, x.name_key
      FROM x LEFT JOIN r ON r.row_key = x.row_key
     WHERE NOT (SELECT repeat FROM st)${a.only}
    ON CONFLICT (client_tag, kind, clay_id, demo) DO UPDATE
      SET last_run_id = EXCLUDED.last_run_id, ${a.seen},
          row_id = coalesce(clay_client_records.row_id, EXCLUDED.row_id),
          -- Not written before (past the room, at another company than the one asked about, with no company, or only
          -- listed by a count) and weighed again now: what this pull did with it; written now, the keys of the row it
          -- was written as.
          outcome = CASE WHEN ${weighed} THEN EXCLUDED.outcome ELSE clay_client_records.outcome END,
          domain = ${rekeyed("domain")},
          linkedin_key = coalesce(clay_client_records.linkedin_key, EXCLUDED.linkedin_key),
          company_key = ${rekeyed("company_key")},
          name_key = ${rekeyed("name_key")}
    RETURNING 1${at ? asks : ""}
  ), u AS (
    UPDATE clay_runs q
       SET fetched = q.fetched + CASE WHEN ${a.none} THEN 0 ELSE $8::int END,
           written = q.written + (SELECT count(*) FROM r)::int,
           already_held = q.already_held + CASE WHEN ${a.none} THEN 0
                            ELSE $9::int + ((SELECT count(*) FROM x WHERE x.outcome = 'written') - (SELECT count(*) FROM r))::int END,
           seen_before = q.seen_before + CASE WHEN ${a.none} THEN 0 ELSE $10::int END,
           over_room = q.over_room + CASE WHEN ${a.none} THEN 0 ELSE $19::int END,
           skipped = q.skipped + CASE WHEN ${a.none} THEN 0 ELSE $11::int END,
           lost_results = q.lost_results + CASE WHEN ${a.none} THEN 0 ELSE $12::int END,
           progress = ${progress},
           claimed_at = CASE WHEN q.claim_token = $2 THEN now() ELSE q.claimed_at END
     WHERE q.id = $1
    RETURNING q.fetched, q.written, q.lost_results, q.progress
  )
  SELECT (SELECT held FROM st) AS held, (SELECT status FROM st) AS status, (SELECT repeat FROM st) AS repeat,
         (SELECT count(*) FROM r)::int AS inserted, ${add ? "0" : "(SELECT count(*) FROM g)::int"} AS registered, (SELECT count(*) FROM rc)::int AS companies,
         (SELECT fetched FROM u) AS fetched, (SELECT written FROM u) AS written, (SELECT lost_results FROM u) AS lost,
         (SELECT progress FROM u) AS progress`;
};
const WRITE_PEOPLE_SQL = writePeopleSql(false);
const WRITE_PEOPLE_SQL_STAMPED = writePeopleSql(true);
const WRITE_PEOPLE_AT_SQL = writePeopleSql(false, true);
const WRITE_PEOPLE_AT_SQL_STAMPED = writePeopleSql(true, true);
/** An add's people (C10 step 5): run 1's people, never stamped. */
const WRITE_PEOPLE_ADD_SQL = writePeopleSql(false, false, { add: true });

// A count's page (C10 step 3), one statement for both kinds: the registry,
// which client got which record (outcome counted, already_held, duplicate,
// seen_before, over_room or skipped; no row, so no row_id), the counters and
// the cursor (fenced on the claim, as a pull's). No row, cell or delivery. A
// record of another run's that was only listed by a count (LISTED_ONLY), or
// (people) not written then (REWEIGHED_OUTCOMES), takes what this count did
// with it, and its keys; one
// this count read already (last_run_id is this count: the same record again)
// keeps what it has. A page id (progress.last_page) makes a retried write count
// once. $1 the count, $2 its claim, $3 the records, $4 demo, $5 the page id,
// $6 the results read, $7 already held, $8 seen before, $9 skipped, $10
// possibly used by answers that were lost, $11 the kind, $12 the client, $13
// the progress, $14 past the room.
const AGAIN = `(o.last_run_id IS DISTINCT FROM EXCLUDED.last_run_id AND (${LISTED_ONLY("o")} OR o.outcome IN (${REWEIGHED_SQL})))`;
const rekeyedCount = (col) => `CASE WHEN ${AGAIN} THEN coalesce(EXCLUDED.${col}, o.${col}) ELSE coalesce(o.${col}, EXCLUDED.${col}) END`;
const COUNT_SQL = `
  WITH st AS (
    SELECT status, claim_token = $2 AS held, (progress->>'last_page') IS NOT DISTINCT FROM $5::text AS repeat
      FROM clay_runs WHERE id = $1 FOR UPDATE
  ), x AS (
    SELECT * FROM jsonb_to_recordset($3::jsonb)
           AS x(clay_id text, record jsonb, name text, domain text, linkedin_key text, company_key text, name_key text, outcome text)
  ), g AS (
    INSERT INTO clay_records (kind, clay_id, demo, name, domain, linkedin_key, record, first_run_id)
    SELECT $11, x.clay_id, $4::boolean, x.name, x.domain, x.linkedin_key, x.record, $1::uuid FROM x
     WHERE NOT (SELECT repeat FROM st)
    ON CONFLICT (kind, clay_id, demo) DO UPDATE
      SET seen_count = clay_records.seen_count + 1, last_seen_at = now(), record = EXCLUDED.record,
          name = coalesce(EXCLUDED.name, clay_records.name), domain = coalesce(EXCLUDED.domain, clay_records.domain),
          linkedin_key = coalesce(EXCLUDED.linkedin_key, clay_records.linkedin_key)
    RETURNING 1
  ), k AS (
    INSERT INTO clay_client_records AS o (client_tag, kind, clay_id, demo, first_run_id, last_run_id, outcome, domain, linkedin_key, company_key, name_key)
    SELECT $12, $11, x.clay_id, $4::boolean, $1::uuid, $1::uuid, x.outcome, x.domain, x.linkedin_key, x.company_key, x.name_key FROM x
     WHERE NOT (SELECT repeat FROM st)
    ON CONFLICT (client_tag, kind, clay_id, demo) DO UPDATE
      SET last_run_id = EXCLUDED.last_run_id, seen_count = o.seen_count + 1, last_seen_at = now(),
          outcome = CASE WHEN ${AGAIN} THEN EXCLUDED.outcome ELSE o.outcome END,
          domain = ${rekeyedCount("domain")},
          linkedin_key = coalesce(o.linkedin_key, EXCLUDED.linkedin_key),
          company_key = ${rekeyedCount("company_key")},
          name_key = ${rekeyedCount("name_key")}
    RETURNING 1
  ), u AS (
    UPDATE clay_runs q
       SET fetched = q.fetched + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $6::int END,
           already_held = q.already_held + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $7::int END,
           seen_before = q.seen_before + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $8::int END,
           skipped = q.skipped + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $9::int END,
           lost_results = q.lost_results + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $10::int END,
           over_room = q.over_room + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $14::int END,
           progress = CASE WHEN (SELECT held FROM st) THEN $13::jsonb ELSE q.progress END,
           claimed_at = CASE WHEN q.claim_token = $2 THEN now() ELSE q.claimed_at END
     WHERE q.id = $1
    RETURNING q.fetched, q.lost_results
  )
  SELECT (SELECT held FROM st) AS held, (SELECT status FROM st) AS status, (SELECT repeat FROM st) AS repeat,
         (SELECT count(*) FROM g)::int AS registered, (SELECT count(*) FROM k)::int AS kept,
         (SELECT fetched FROM u) AS fetched, (SELECT lost_results FROM u) AS lost`;

/** The client's records a count's page reads before it sorts (the same in a pull's): what each earlier run did with them. */
const PRIOR_SQL = (kind) =>
  `SELECT clay_id, first_run_id, last_run_id, outcome, row_id FROM clay_client_records
    WHERE client_tag = $1 AND kind = '${kind}' AND demo = $2 AND clay_id = ANY($3::text[])`;

/**
 * Run 2: a company Clay refused alone, settled "refused" with Clay's words (the days before it is asked again count
 * from now). Only this pull's row still asking. $1 the row, $2 demo, $3 the pull, $4 Clay's words.
 */
const ASKS_REFUSED_SQL = `
  UPDATE clay_company_asks SET state = 'settled', settled_why = 'refused', settled_at = now(), refused = $4
   WHERE company_row_id = $1 AND demo = $2 AND last_run_id = $3 AND state = 'asking'`;

/** Run 2: settles a company Clay refused alone (ASKS_REFUSED_SQL). */
async function settleRefused(ctx, one) {
  await ctx.pool.query(ASKS_REFUSED_SQL, [Number(one.row_id), ctx.run.mode === "demo", ctx.run.id, clip(text(one.words) || "Clay refused it.", 500)]);
}

// A LinkedIn address as linkedinKey (map.mjs) keys it, in SQL: lower case, no scheme, no query or fragment, no
// trailing slash, no "www." or country subdomain.
const LINKEDIN_KEY_SQL = (v) =>
  `regexp_replace(regexp_replace(regexp_replace(regexp_replace(lower(btrim(${v})), '^[a-z]+://', ''), '[?#].*$', ''), '/+$', ''), '^(www|[a-z]{2})\\.', '')`;
/** The People table's LinkedIn addresses (any source: the source object's, the worked-out one, an upload's) that are these keys. */
const HELD_LINKEDIN_SQL = `
  SELECT DISTINCT k.key FROM (
    SELECT ${LINKEDIN_KEY_SQL(`CASE WHEN jsonb_typeof(c.value) = 'object' THEN c.value ->> 'url' ELSE c.value #>> '{}' END`)} AS key
      FROM enrich_cells c
     WHERE c.table_id = $1 AND c.status = 'done'
       AND c.column_key IN ('find_people_from_linkedin_company_url', 'person_linkedin_url', 'written_person_linkedin_url')
  ) k WHERE k.key = ANY($2::text[])`;
/** The People table's people with these names (lower case, trimmed): the source object's, or a write-to's or an upload's written one. */
const HELD_NAMES_SQL = `
  SELECT lower(btrim(c.value ->> 'name')) AS name, c.value ->> 'domain' AS domain, c.value ->> 'latest_experience_company' AS company
    FROM enrich_cells c
   WHERE c.table_id = $1 AND c.column_key = 'find_people_from_linkedin_company_url' AND c.status = 'done'
     AND lower(btrim(c.value ->> 'name')) = ANY($2::text[])
  UNION ALL
  SELECT lower(btrim(n.value #>> '{}')), w.value #>> '{}', co.value #>> '{}'
    FROM enrich_cells n
    LEFT JOIN enrich_cells co ON co.row_id = n.row_id AND co.column_key = 'written_company' AND co.status = 'done'
    LEFT JOIN enrich_cells w ON w.row_id = n.row_id AND w.column_key = 'company_website' AND w.status = 'done'
   WHERE n.table_id = $1 AND n.column_key = 'written_full_name' AND n.status = 'done' AND lower(btrim(n.value #>> '{}')) = ANY($2::text[])`;

/**
 * The people the client's People table holds at these company rows (their company_row input), counting only those
 * with a usable email and those still to be worked (held, queued, running or waiting): a person worked with no usable
 * email frees the room. This pull's own rows are held until released, so they count too.
 */
const PEOPLE_AT_SQL = `
  SELECT c.value #>> '{}' AS company_row, count(*)::int AS n
    FROM enrich_cells c
    JOIN enrich_rows r ON r.id = c.row_id
    LEFT JOIN enrich_contacts k ON k.row_id = c.row_id
   WHERE c.table_id = $1 AND c.column_key = 'company_row' AND c.status = 'done' AND c.value #>> '{}' = ANY($2::text[])
     AND (coalesce(k.usable, false) OR r.run_status IN ('held', 'queued', 'running', 'waiting'))
   GROUP BY 1`;

/**
 * Run 1: the company row a person goes under, by the domain of their current job: for each domain, the client's
 * Companies row with that domain input (any source). A row that is not a duplicate of another row (C6, migration 164:
 * enrich_companies.duplicate_of) comes first, then the lowest row id, so a person lands under the company's own row,
 * not under a row the duplicate check stops. A row with no summary yet counts as not a duplicate. A person whose domain
 * only a duplicate holds still goes under that duplicate (its People row's company_row, so its fields stay the row
 * matched by its domain), and its contact is listed under the duplicate's own row (build stage 10: projectContact,
 * project-contacts.mjs). $1 the Companies table, $2 the domains (bare, as written). Exported for the checks (test-clay).
 */
export const PERSON_COMPANY_ROW_SQL = `
  SELECT DISTINCT ON (c.value #>> '{}') c.value #>> '{}' AS domain, c.row_id
    FROM enrich_cells c
    LEFT JOIN enrich_companies e ON e.row_id = c.row_id
   WHERE c.table_id = $1 AND c.column_key = 'domain' AND c.status = 'done' AND c.value #>> '{}' = ANY($2::text[])
   ORDER BY c.value #>> '{}', (e.duplicate_of IS NOT NULL), c.row_id`;

/**
 * Run 2: the company rows a query asked about, read once a page: each one still in the pull's Companies table (a row
 * deleted since, or one of another table, is none), its name (the summary's, else its company input) and its office
 * cell (client_office's answer). $1 the Companies table, $2 the rows (bigint).
 */
const AT_TARGETS_SQL = `
  SELECT r.id,
         coalesce(nullif(btrim(e.company), ''),
                  (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'company' AND c.status = 'done')) AS name,
         (SELECT c.value FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'office' AND c.status = 'done') AS office
    FROM enrich_rows r
    LEFT JOIN enrich_companies e ON e.row_id = r.id
   WHERE r.table_id = $1 AND r.id = ANY($2::bigint[])`;

/**
 * @typedef {{ row_id: number, domain: string, name: string | null, place: { city: string, state: string } | null }} AtTargetRow
 *   a company a run-2 query asked about: its row, the domain Clay was sent, its name, and where its people are written
 *   (its office inside the client's area, map.mjs officePlaceOf; null: the person's own place)
 */

/**
 * The companies a run-2 query asked about (its piece: the part of its batch a refusal left it on, else its batch: the
 * rows and the domains sent, in the same order), each with its name and its office as read now (AT_TARGETS_SQL). None
 * for an entry with no rows.
 *
 * @returns {Promise<AtTargetRow[]>}
 */
async function atTargetsOf(ctx, query) {
  const piece = pieceOf(query);
  /** @type {Array<{ row_id: number, domain: string }>} */
  const asked = [];
  piece.rows.forEach((id, i) => {
    const domain = bareDomain(piece.domains[i]);
    if (domain && !asked.some((a) => a.row_id === id)) asked.push({ row_id: id, domain });
  });
  if (!asked.length || !ctx.run.companies_table_id) return [];
  const { rows } = await ctx.pool.query(AT_TARGETS_SQL, [ctx.run.companies_table_id, asked.map((a) => a.row_id)]);
  const found = new Map(rows.map((r) => [Number(r.id), r]));
  return asked
    .filter((a) => found.has(a.row_id))
    .map((a) => ({ ...a, name: text(found.get(a.row_id).name) || null, place: officePlaceOf(found.get(a.row_id).office) }));
}

const words = (v) => (text(v).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");

/**
 * A page's people sorted before the write, the first that applies:
 *   skipped       no Clay id, the same record twice on the page, or no company
 *                 (Clay matched no job with a company name or domain); run 2:
 *                 other_company instead of no company, one placed at none of
 *                 the companies the query asked about (matchedJobAt), counted
 *                 by why (past_job, tie, none);
 *   seen_before   a record this client got from an earlier Clay pull (from this
 *                 pull: already_held); one that was not written then (past the
 *                 room, other_company or no company: REWEIGHED_OUTCOMES) is
 *                 weighed again;
 *   already_held  already in the client's People table from any source: by
 *                 LinkedIn address, or by name at the same company (its domain,
 *                 else its name), or the same person twice on the page;
 *   over_room     past the room at their company: people a company (the
 *                 client's Clay lists', else the setting's; run 2: one), less
 *                 the people the client's People table holds there with a
 *                 usable email or still to be worked (this pull's own held rows
 *                 among them, so the room holds across its role queries), and
 *                 those written earlier on the page;
 *   written       the rest, each with its company row: the client's row with
 *                 that domain (any source; one that is not a duplicate of
 *                 another row first, C6), else the one built from the job
 *                 (one per company a page; a company with no domain by its name);
 *                 run 2: the row the query asked about, with its office as the
 *                 written place, the matched job in P#1 and its domain as the
 *                 website, and no company row built.
 * A run-2 person's record keeps the asked company's domain and company key
 * (the person's own job's when other_company). `query` is the page's query
 * entry (run 2: its batch). Run 2 also answers `mapped`: the companies asked
 * about that a person was matched back to, whatever was done with them (the
 * role counts as asked there).
 *
 * A count (C10 step 3) sorts as run 1 does, but a new person is counted (no
 * row, no company row, no cells) and, since it writes no row, its own records
 * join the checks: the same record it read already (under a second job type,
 * or again after Clay dropped a search) is already held (dupes.record, counted
 * once); a LinkedIn address or a name at the same company it counted already
 * (on the page or before) is a duplicate (dupes.person: the same person, never
 * held by the client); and the room at a company counts the people it counted
 * there with those the People table holds. A record a count only listed
 * (counted or a duplicate, no row) is weighed again, by a pull or a count.
 */
async function sortPeople(ctx, data, query = null) {
  const { run, pool } = ctx;
  const demo = run.mode === "demo";
  const count = isClayCount(run);
  const fresh = count ? "counted" : "written";
  const tracks = run.filters?.tracks ?? null;
  const at = atCompaniesPull(run);
  const perCompany = at ? 1 : Math.max(1, Math.floor(Number(run.filters?.people_per_company) || PEOPLE_PER_COMPANY));
  const why = { no_id: 0, twice: 0, no_company: 0, ...(at ? { other_company: 0 } : {}) };
  /** Run 2: by which tier each person was matched back, and why the rest were not (other_company). */
  const matched = { domain: 0, registrable: 0, name: 0, past_job: 0, tie: 0, none: 0 };
  /** Run 2: the companies asked about a person was matched back to. @type {Set<number>} */
  const mapped = new Set();
  const targets = at ? await atTargetsOf(ctx, query) : [];
  // Run 2's queries ask for the current job in the job's own block (T3), so a job Clay sends with no is_current (as
  // the probe saw on every person) is the current one; a query that didn't ask leaves such a job uncounted.
  const askedCurrent = at && asksCurrentJob(query?.text ?? query?.base);
  const seenIds = new Set();
  const out = [];
  for (const rec of data) {
    const id = clayIdOf(rec?.clay_profile_id);
    if (!id) {
      why.no_id++;
      continue;
    }
    if (seenIds.has(id)) {
      why.twice++;
      continue;
    }
    seenIds.add(id);
    let job = currentJob(rec);
    let ckey = job ? companyKey(job.domain, job.company) : null;
    let domain = job?.domain ?? null;
    /** @type {AtTargetRow | null} */
    let target = null;
    if (at) {
      const m = matchedJobAt(rec, targets, { askedCurrent });
      if (m.target) {
        target = /** @type {AtTargetRow} */ (m.target);
        job = m.job;
        ckey = companyKey(target.domain, target.name);
        domain = target.domain;
        matched[m.tier]++;
        mapped.add(target.row_id);
      } else matched[m.why]++;
    }
    const name = text(rec.name) || [text(rec.first_name), text(rec.last_name)].filter(Boolean).join(" ");
    // The room is counted by company key (run 2: by the row asked about).
    const room = target ? `row:${target.row_id}` : ckey;
    out.push({ id, rec, job, ckey, domain, target, room, lkey: linkedinKey(rec.linkedin_url), name, nkey: nameKey(name, ckey) });
  }
  const ids = out.map((x) => x.id);
  const { rows: prior } = ids.length ? await pool.query(PRIOR_SQL("people"), [run.client_tag, demo, ids]) : { rows: [] };
  const before = new Map(prior.map((p) => [p.clay_id, p]));
  /** Weighed again: one not written then (REWEIGHED_OUTCOMES), or one a count only listed. */
  const weighable = (p) => REWEIGHED.has(p.outcome) || listedOnly(p);
  const lkeys = [...new Set(out.map((x) => x.lkey).filter(Boolean))];
  const { rows: heldL } = lkeys.length && run.table_id ? await pool.query(HELD_LINKEDIN_SQL, [run.table_id, lkeys]) : { rows: [] };
  const heldLinkedin = new Set(heldL.map((r) => r.key));
  const names = [...new Set(out.map((x) => x.name.toLowerCase().trim()).filter(Boolean))];
  const { rows: heldN } = names.length && run.table_id ? await pool.query(HELD_NAMES_SQL, [run.table_id, names]) : { rows: [] };
  const heldNames = heldN.map((r) => ({ name: words(r.name), domain: bareDomain(r.domain) ?? null, company: words(r.company) }));
  const heldByName = (x) =>
    heldNames.some((h) => h.name === words(x.name) && (x.domain && h.domain ? h.domain === x.domain : Boolean(h.company) && h.company === words(x.job?.company)));

  /** @type {Map<string, number>} company key -> the company row (run 1) */
  const rowOf = new Map();
  /** @type {Map<string, number>} a company's room key -> the people the client holds there (usable, or still to be worked) */
  const taken = new Map();
  if (at) {
    // Run 2: the rows asked about, and the people the People table holds under each.
    const rowIds = targets.map((t) => t.row_id);
    const { rows: atCompany } = rowIds.length && run.table_id ? await pool.query(PEOPLE_AT_SQL, [run.table_id, rowIds.map(String)]) : { rows: [] };
    const heldAt = new Map(atCompany.map((r) => [Number(r.company_row), r.n]));
    for (const t of targets) taken.set(`row:${t.row_id}`, heldAt.get(t.row_id) ?? 0);
  } else {
    // The company rows the people may go under: the client's rows with their domains (any source), else the ones a
    // Clay people pull built (by key); and the people the People table holds at each (usable, or still to be worked).
    const domains = [...new Set(out.map((x) => x.domain).filter(Boolean))];
    const { rows: byDomain } = domains.length && run.companies_table_id
      ? await pool.query(PERSON_COMPANY_ROW_SQL, [run.companies_table_id, domains])
      : { rows: [] };
    const builtKeys = [...new Set(out.filter((x) => x.ckey).map((x) => personCompanyRowKey(x.ckey)))];
    const { rows: byKey } = builtKeys.length && run.companies_table_id
      ? await pool.query(`SELECT id, row_key FROM enrich_rows WHERE table_id = $1 AND row_key = ANY($2::text[])`, [run.companies_table_id, builtKeys])
      : { rows: [] };
    for (const r of byKey) rowOf.set(String(r.row_key).slice("clay-co:".length), Number(r.id));
    for (const r of byDomain) rowOf.set(r.domain, Number(r.row_id)); // a row with the domain (any source, a company's own row first), first
    const rowIds = [...new Set(rowOf.values())];
    const { rows: atCompany } = rowIds.length && run.table_id ? await pool.query(PEOPLE_AT_SQL, [run.table_id, rowIds.map(String)]) : { rows: [] };
    const heldAt = new Map(atCompany.map((r) => [Number(r.company_row), r.n]));
    for (const [k, id] of rowOf) taken.set(k, heldAt.get(id) ?? 0);
  }

  // A count's own (C10 step 3): it writes no row, so what it counted is read from its records: the LinkedIn addresses
  // and names it counted (by their indexes), and how many people it counted at each company (by the domain index, the
  // company key being its domain when it has one; a company known by name only, among the records this count read
  // first, by the run index), which join the room.
  /** @type {Set<string>} */
  const mineL = new Set();
  /** @type {Set<string>} */
  const mineN = new Set();
  if (count && out.length) {
    const nkeys = [...new Set(out.map((x) => x.nkey).filter(Boolean))];
    if (lkeys.length || nkeys.length) {
      const { rows: mine } = await pool.query(
        `SELECT linkedin_key, name_key FROM clay_client_records
          WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND last_run_id = $3 AND outcome = 'counted'
            AND (linkedin_key = ANY($4::text[]) OR name_key = ANY($5::text[]))`,
        [run.client_tag, demo, run.id, lkeys, nkeys]
      );
      for (const m of mine) {
        if (m.linkedin_key) mineL.add(m.linkedin_key);
        if (m.name_key) mineN.add(m.name_key);
      }
    }
    const doms = [...new Set(out.map((x) => x.domain).filter(Boolean))];
    const byName = [...new Set(out.filter((x) => x.ckey && !x.domain).map((x) => x.ckey))];
    if (doms.length || byName.length) {
      const { rows: mineAt } = await pool.query(
        `SELECT company_key, count(*)::int AS n FROM clay_client_records
          WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND last_run_id = $3 AND outcome = 'counted' AND company_key IS NOT NULL
            AND (domain = ANY($4::text[]) OR (first_run_id = $3 AND company_key = ANY($5::text[])))
          GROUP BY 1`,
        [run.client_tag, demo, run.id, doms, byName]
      );
      for (const m of mineAt) taken.set(m.company_key, (taken.get(m.company_key) ?? 0) + Number(m.n));
    }
  }

  const rows = [];
  /** @type {Map<string, { row_key: string, search: string, cells: Record<string, string> }>} */
  const built = new Map();
  const counts = { written: 0, counted: 0, already_held: 0, seen_before: 0, over_room: 0, skipped: 0 };
  /** A count's own duplicates (part of already_held): the same record again; a person it counted already by LinkedIn address or name. */
  const dupes = { record: 0, web: 0, person: 0 };
  const onPage = { linkedin: new Set(), names: new Set() };
  for (const x of out) {
    let outcome = fresh;
    const p = before.get(x.id);
    if (at && !x.target) outcome = "other_company";
    else if (!x.ckey) outcome = "no_company";
    else if (count && p && p.last_run_id === run.id) {
      outcome = "already_held"; // this count read this record already: counted once
      dupes.record++;
    } else if (p && !weighable(p)) outcome = p.first_run_id === run.id ? "already_held" : "seen_before";
    else if ((x.lkey && heldLinkedin.has(x.lkey)) || heldByName(x)) outcome = "already_held";
    else if ((x.lkey && (onPage.linkedin.has(x.lkey) || mineL.has(x.lkey))) || (x.nkey && (onPage.names.has(x.nkey) || mineN.has(x.nkey)))) {
      // The same person twice on the page; a count's: the same person as one it counted (kept as a duplicate, never held).
      outcome = count ? "duplicate" : "already_held";
      if (count) dupes.person++;
    } else if ((taken.get(x.room) ?? 0) >= perCompany) outcome = "over_room";
    if (outcome === fresh) {
      taken.set(x.room, (taken.get(x.room) ?? 0) + 1);
      if (x.lkey) onPage.linkedin.add(x.lkey);
      if (x.nkey) onPage.names.add(x.nkey);
    }
    if (outcome === "no_company" || outcome === "other_company") {
      why[outcome] = (why[outcome] ?? 0) + 1;
      counts.skipped++;
    } else counts[/** @type {"written" | "counted" | "already_held" | "seen_before" | "over_room"} */ (outcome === "duplicate" ? "already_held" : outcome)]++;
    let cells = {};
    let companyRowId = null;
    let companyRowKey = null;
    if (outcome === "written") {
      const t = trackOf(x.job?.title, tracks);
      if (x.target) {
        // Run 2 (D13): under the row asked about, written at its office, the matched job in P#1, its domain the website.
        cells = clayPersonInputs(x.rec, {
          runId: run.id, clientTag: run.client_tag, track: t?.track ?? null, rank: t?.rank ?? null, source: CLAY_LABELS.peopleAtCompanies,
          job: x.job, written: x.target.place, website: `https://${x.target.domain}`,
        });
        companyRowId = x.target.row_id;
      } else {
        cells = clayPersonInputs(x.rec, { runId: run.id, clientTag: run.client_tag, track: t?.track ?? null, rank: t?.rank ?? null });
        companyRowId = rowOf.get(x.ckey) ?? null;
        if (companyRowId === null) {
          companyRowKey = personCompanyRowKey(x.ckey);
          if (!built.has(companyRowKey)) {
            const co = personCompanyInputs(x.rec, { runId: run.id, clientTag: run.client_tag });
            built.set(companyRowKey, { row_key: companyRowKey, search: companySearchText(co), cells: co });
          }
        }
      }
    }
    rows.push({
      clay_id: x.id,
      row_key: `clay:${x.id}`,
      search: outcome === "written" ? personSearchText(cells) : "",
      cells,
      record: sane(x.rec),
      name: x.name ? x.name.slice(0, 300) : null,
      domain: x.domain,
      linkedin_key: x.lkey,
      company_key: x.ckey,
      name_key: x.nkey,
      company_row_id: companyRowId,
      company_row_key: companyRowKey,
      outcome: outcome === "no_company" ? "skipped" : outcome,
    });
  }
  return {
    rows, companies: [...built.values()], counts, skipped: why.no_id + why.twice + why.no_company + (why.other_company ?? 0), why,
    matched: at ? matched : null, mapped: at ? [...mapped] : null, dupes,
  };
}

/**
 * A page's companies sorted before the write: a record with no Clay id is
 * skipped; the same record twice on a page once; a record this client got
 * from an earlier Clay pull is seen_before (from this pull: already_held),
 * unless a count only listed it (counted or a duplicate, no row: weighed again); a domain
 * already in the client's Companies table, from any source, or earlier on the
 * page, is already_held; the rest are written. A count (C10 step 3): the rest
 * are counted (no row, no cells), and its own records join the checks, since
 * it writes no row: the same record it read already is already held
 * (dupes.record), and another record with a web address it counted already is
 * a duplicate (dupes.web: one live pull's 260 "already in the table" were all these; never held by the client).
 */
async function sortCompanies(ctx, data) {
  const { run, pool } = ctx;
  const demo = run.mode === "demo";
  const count = isClayCount(run);
  const fresh = count ? "counted" : "written";
  const out = [];
  const why = { no_id: 0, twice: 0 };
  const seenIds = new Set();
  for (const rec of data) {
    const id = clayIdOf(rec?.clay_company_id);
    if (!id) {
      why.no_id++;
      continue;
    }
    if (seenIds.has(id)) {
      why.twice++;
      continue;
    }
    seenIds.add(id);
    out.push({ id, rec, domain: bareDomain(rec.domain) ?? null });
  }
  const ids = out.map((x) => x.id);
  const { rows: prior } = ids.length ? await pool.query(PRIOR_SQL("companies"), [run.client_tag, demo, ids]) : { rows: [] };
  const before = new Map(prior.map((p) => [p.clay_id, p]));
  const domains = [...new Set(out.map((x) => x.domain).filter(Boolean))];
  const { rows: inTable } = domains.length && run.table_id
    ? await pool.query(
        `SELECT DISTINCT value #>> '{}' AS domain FROM enrich_cells
          WHERE table_id = $1 AND column_key = 'domain' AND status = 'done' AND value #>> '{}' = ANY($2::text[])`,
        [run.table_id, domains]
      )
    : { rows: [] };
  const held = new Set(inTable.map((r) => r.domain));
  // A count's own web addresses (clay_client_records_domain_idx): one it counted is the same company to the client.
  const { rows: mine } = count && domains.length
    ? await pool.query(
        `SELECT DISTINCT domain FROM clay_client_records
          WHERE client_tag = $1 AND kind = 'companies' AND domain = ANY($2::text[]) AND demo = $3 AND last_run_id = $4 AND outcome = 'counted'`,
        [run.client_tag, domains, demo, run.id]
      )
    : { rows: [] };
  const counted = new Set(mine.map((r) => r.domain));
  const rows = [];
  const counts = { written: 0, counted: 0, already_held: 0, seen_before: 0 };
  /** A count's own duplicates (part of already_held): the same record again; a web address it counted already. */
  const dupes = { record: 0, web: 0, person: 0 };
  for (const x of out) {
    let outcome = fresh;
    const p = before.get(x.id);
    if (count && p && p.last_run_id === run.id) {
      outcome = "already_held"; // this count read this record already: counted once
      dupes.record++;
    } else if (p && !listedOnly(p)) outcome = p.first_run_id === run.id ? "already_held" : "seen_before";
    else if (x.domain && held.has(x.domain)) outcome = "already_held";
    else if (x.domain && counted.has(x.domain)) {
      outcome = "duplicate"; // the same company as one this count counted: kept as a duplicate, never held
      dupes.web++;
    }
    if (outcome === fresh && x.domain) (count ? counted : held).add(x.domain); // a second company with the same domain on this page is held
    counts[outcome === "duplicate" ? "already_held" : outcome]++;
    const cells = outcome === "written" ? clayCompanyInputs(x.rec, { runId: run.id, clientTag: run.client_tag }) : {};
    rows.push({
      clay_id: x.id,
      row_key: `clay:${x.id}`,
      search: outcome === "written" ? companySearchText(cells) : "",
      cells,
      record: sane(x.rec),
      name: text(x.rec.name) ? String(x.rec.name).slice(0, 300) : null,
      domain: x.domain,
      linkedin_key: linkedinKey(x.rec.linkedin_url),
      company_key: companyKey(x.domain, x.rec.name),
      outcome,
    });
  }
  return { rows, counts, skipped: why.no_id + why.twice, why, dupes };
}

/**
 * Writes a page (retried; a page id makes a retry of a write that committed count once). Run 2's page also marks its
 * companies' asks rows (`marks`: [{ row_id, role }], writePeopleSql). An add's slice (C10 step 5) is written as a
 * page of a pull with no lead run (its add statements: only while it is running, no registry write).
 */
async function writePage(ctx, args) {
  const people = ctx.run.kind === "people";
  const add = isClayAdd(ctx.run);
  const at = people && !add && atCompaniesPull(ctx.run);
  const count = isClayCount(ctx.run);
  // A count's page (COUNT_SQL): its records, counters and cursor, no row (its records without a row's fields).
  const params = count
    ? [
        ctx.run.id, ctx.run.claim_token,
        JSON.stringify(args.rows.map((x) => ({
          clay_id: x.clay_id, record: x.record, name: x.name, domain: x.domain, linkedin_key: x.linkedin_key, company_key: x.company_key,
          name_key: x.name_key ?? null, outcome: x.outcome,
        }))),
        ctx.run.mode === "demo", args.pageId, args.fetched, args.held, args.seenBefore, args.skipped, args.lost, ctx.run.kind, ctx.run.client_tag,
        JSON.stringify(args.progress), args.overRoom ?? 0,
      ]
    : [
        ctx.run.id, ctx.run.claim_token, ctx.run.table_id, ctx.run.source_id, JSON.stringify(args.rows), ctx.run.mode === "demo", args.pageId,
        args.fetched, args.held, args.seenBefore, args.skipped, args.lost, ctx.run.kind, ctx.run.client_tag, JSON.stringify(args.progress),
        ...(people ? [JSON.stringify(args.companies ?? []), ctx.run.companies_table_id, ctx.run.company_source_id, args.overRoom ?? 0] : []),
        ...(ctx.clientRunId && !add ? [ctx.clientRunId] : []),
        ...(at ? [JSON.stringify(args.marks ?? [])] : []),
      ];
  const sql = count
    ? COUNT_SQL
    : add
      ? people ? WRITE_PEOPLE_ADD_SQL : WRITE_ADD_SQL
      : people
        ? at ? (ctx.clientRunId ? WRITE_PEOPLE_AT_SQL_STAMPED : WRITE_PEOPLE_AT_SQL) : ctx.clientRunId ? WRITE_PEOPLE_SQL_STAMPED : WRITE_PEOPLE_SQL
        : ctx.clientRunId ? WRITE_SQL_STAMPED : WRITE_SQL;
  for (let tries = 0; ; tries++) {
    try {
      const { rows: [r] } = await ctx.pool.query(sql, params);
      ctx.fetched = Number(r.fetched);
      ctx.lost = Number(r.lost);
      // A people page, and an add's (whose write keeps the progress it had when it wrote nothing), answer the progress kept.
      if (r.held) ctx.progress = (people || add) && r.progress ? r.progress : args.progress;
      if (!r.held) throw new LostClaim();
      return r;
    } catch (e) {
      if (e instanceof LostClaim) throw e;
      if (tries < WRITE_RETRIES) {
        await sleep(WRITE_RETRY_MS * (tries + 1));
        continue;
      }
      // A write whose answer was lost may have committed: the pull's own row says (its last page is this page).
      const back = await ctx.pool
        .query(`SELECT status, progress, fetched, written, lost_results FROM clay_runs WHERE id = $1 AND claim_token = $2`, [ctx.run.id, ctx.run.claim_token])
        .then((x) => x.rows[0] ?? null)
        .catch(() => null);
      if (back?.progress?.last_page === args.pageId) {
        ctx.progress = back.progress;
        ctx.fetched = Number(back.fetched);
        ctx.lost = Number(back.lost_results);
        return { held: true, status: back.status, repeat: true, fetched: back.fetched, written: back.written, lost: back.lost_results };
      }
      throw e;
    }
  }
}

// ── One slice ───────────────────────────────────────────────────────────────

/**
 * Claims one due Clay pull, count or add, works one slice of it and lets go. Answers
 * its id when one was worked, null when none was due (or before 158).
 *
 * `clientFor(mode)` replaces clayFor (the tests hand in a client on the
 * stand-in). `shouldStop()` turning true stops every wait and asks nothing new.
 * `disk(db)` reads the database's size for an add's disk line (start.mjs
 * databaseSize; the tests hand in their own).
 *
 * @param {{ pool: any, env?: Record<string, string | undefined>, log?: (m: string) => void,
 *           clientFor?: ((mode: string) => Promise<{ client: any, why?: string }> | { client: any, why?: string }) | null,
 *           shouldStop?: () => boolean, now?: () => number,
 *           disk?: (db: any) => Promise<{ bytes: number | null, walBytes?: number | null }> }} p
 */
export async function advanceOneClayRun({
  pool, env = process.env, log = () => {}, clientFor = null, shouldStop = () => false, now = Date.now, disk = databaseSize,
}) {
  let run;
  try {
    run = await claimRun(pool);
  } catch (e) {
    if (e?.code === "42P01") return null; // before 158
    throw e;
  }
  if (!run) return null;
  const count = isClayCount(run);
  const ctx = {
    pool, log, run, shouldStop, now, progress: run.progress ?? {}, queries: Array.isArray(run.queries) ? run.queries : [],
    fetched: Number(run.fetched), lost: Number(run.lost_results), clientRunId: clientRunIdOf(run), client: null,
  };
  const demo = run.mode === "demo";
  // An add (C10 step 5) asks Clay nothing: its own slice, with no Clay client.
  if (isClayAdd(run)) return advanceAdd(ctx, { disk });

  // A page asked for while the last slice died: Clay may have served and counted it, and it can't be asked again (its
  // records may be missing: a count read past it is "at least").
  if (ctx.progress.inflight) {
    const ask = Math.max(0, Math.floor(Number(ctx.progress.inflight.ask) || 0));
    const streak = lostPageStreak(ctx.progress.lost_in_row, { failed: true });
    ctx.progress = {
      ...settled(ctx.progress), lost_in_row: streak.streak, lost_pages: Number(ctx.progress.lost_pages ?? 0) + 1, missing: Number(ctx.progress.missing ?? 0) + ask,
    };
    try {
      await savePosition(ctx, { lost: ask });
    } catch (e) {
      if (e instanceof Cancelled) {
        await finish(ctx, { status: "cancelled" });
        return run.id;
      }
      if (e instanceof LostClaim) return run.id;
      throw e;
    }
    log(`${labelOf(run)} ${nounOf(run)} ${run.id.slice(0, 8)}: a page asked for before the worker stopped was never written; ${fmt(ask)} results counted as possibly used`);
    if (streak.stop) {
      if (count) return await endCount(ctx, "lost", { streak: streak.streak });
      await finish(ctx, { status: "stopped", stopReason: lostStopText(streak.streak), code: "lost" });
      return run.id;
    }
  }

  if (run.kind !== "companies" && run.kind !== "people") {
    await finish(ctx, { status: "error", lastError: `This worker can't do a Clay ${nounOf(run)} of kind "${String(run.kind).slice(0, 20)}".` });
    return run.id;
  }
  if (count) {
    // A count writes no row: the client's tables are only read (what it holds), and a client with none yet holds
    // nothing. Looked up again while there is none (no write).
    if (!run.table_id) run.table_id = await clayTableOf(pool, run.client_tag, run.kind);
    if (run.kind === "people" && !run.companies_table_id) run.companies_table_id = await companiesTableOf(pool, run.client_tag);
  } else if (!run.table_id) {
    await finish(ctx, { status: "error", lastError: `The client's ${run.kind === "people" ? "People" : "Companies"} table was deleted, so the pull has nowhere to write.` });
    return run.id;
  } else if (run.kind === "people" && !run.companies_table_id) {
    await finish(ctx, { status: "error", lastError: "The client's Companies table was deleted, so the people's companies have nowhere to go." });
    return run.id;
  }
  const got = clientFor ? await clientFor(run.mode) : clayFor(run.mode, { env, shouldStop });
  if (!got?.client) {
    await finish(ctx, { status: "error", lastError: got?.why ?? "No Clay client" });
    return run.id;
  }
  ctx.client = got.client;

  try {
    const { rows: settingRows } = await pool.query(`SELECT key, value FROM enrich_settings`);
    const settings = settingsFrom(settingRows);
    const cs = settings.clay_search;
    const sw = claySwitchRefusal(settings, run.client_tag, run.kind, "asked of Clay after that");
    if (sw) {
      await finish(ctx, { status: "stopped", stopReason: `Stopped: ${sw.error}`, code: "switch" });
      return run.id;
    }

    // The workspace whose allowance the pull uses: the demo's, or the key's (read once, free).
    let workspaceId = run.workspace_id ?? null;
    if (!workspaceId) {
      workspaceId = demo ? DEMO_WORKSPACE.id : (await ctx.client.me({ stop: shouldStop })).workspaceId;
      run.workspace_id = workspaceId;
      await savePosition(ctx, { workspace: workspaceId });
    }
    const q = await readClayQuota(pool, { workspaceId, demo, now: now() });
    if (q?.pause?.paused) {
      const until = q.pause.until ? Math.max(0, Date.parse(q.pause.until) - now()) : PAUSE_LOOK_MS;
      ctx.progress = { ...settled(ctx.progress), waiting: { why: pauseText(q.pause), since: ctx.progress.waiting?.since ?? new Date(now()).toISOString() } };
      await release(ctx, { inMs: Math.min(until, PAUSE_LOOK_MS) || PAUSE_LOOK_MS, attempts: run.attempts });
      return run.id;
    }

    const at2 = atCompaniesPull(run);
    let qi = Math.max(0, Math.floor(Number(ctx.progress.query) || 0));
    let want;
    if (count) {
      // A count (C10 step 3): every search read, it is done; at the most it reads now (its ceiling), it ends there; past
      // its check-in with the search it was on ended (or past the most one search reads before it asks), it stops to
      // ask. Else a page asks at most what is left of its ceiling and, while its check-in is ahead, of the search's own
      // most.
      const row = countRow(ctx);
      const nums = countNumbersOf(row);
      const ahead = countAhead(row);
      const used = ctx.fetched + ctx.lost;
      const readHere = Math.max(0, Math.floor(Number(ctx.progress.read?.[qi]) || 0));
      if (qi >= ctx.queries.length) return await endCount(ctx, "done");
      if (used >= countMost(row)) return await endCount(ctx, "ceiling");
      if (ahead && used >= run.size_requested && (readHere >= nums.search_max || (readHere === 0 && !ctx.queries[qi]?.search_id))) {
        return await endCount(ctx, "check_in");
      }
      want = Math.min(countMost(row) - used, ahead ? nums.search_max - readHere : Number.POSITIVE_INFINITY);
    } else {
      want = run.size_requested - ctx.fetched - ctx.lost;
      if (want <= 0) {
        await finish(ctx, { status: "done", ...(at2 ? { stopReason: atEndReason(ctx, "size") } : {}) });
        return run.id;
      }
      // Run 2: an entry whose piece's search ended moves on to its next piece first (the page was written, the piece
      // not yet made when the last slice ended).
      if (at2 && qi < ctx.queries.length && atProgress(ctx.progress).next_piece === qi) {
        await nextPiece(ctx, qi);
        qi = Math.max(0, Math.floor(Number(ctx.progress.query) || 0));
      }
      if (qi >= ctx.queries.length) {
        // Run 2 (check issue 1): every query read, the companies still open are asked their next role, and the pull
        // ends only when there is none.
        if (at2 && (await extendAtCompanies(ctx))) {
          await release(ctx, { attempts: 0 });
          return run.id;
        }
        await finish(ctx, { status: "done", stopReason: at2 ? atEndReason(ctx, "all") : endReason(ctx.progress, ctx.queries.length, run.kind) });
        return run.id;
      }
    }
    const searchLeft = ctx.progress.search_left?.[qi];
    const plan = pageAsk({
      want, pageSize: count ? cs.count.page_size : cs.page_size, quota: q?.quota ?? null, readAt: q?.readAt ?? null, pct: cs.reserve_pct,
      requestMax: q?.request_max ?? null, searchRemaining: typeof searchLeft === "number" ? searchLeft : null, now: now(),
    });
    if (plan.stop?.code === "clay_reserve") {
      if (count) return await endCount(ctx, "reserve", { quota: q?.quota ?? null, pct: cs.reserve_pct });
      await finish(ctx, { status: "stopped", stopReason: plan.stop.reason, code: "reserve" });
      return run.id;
    }
    if (plan.stop?.code === "clay_search_spent") {
      if (atEntry(run, ctx.queries[qi]) && queueOf(ctx.queries[qi]).length) {
        // Run 2: this piece's search has used its own allowance; the entry's next piece is a search of its own.
        ctx.progress = { ...settled(ctx.progress), at: { ...atProgress(ctx.progress), next_piece: qi } };
        await nextPiece(ctx, qi, { why: "search_spent" });
      } else {
        ctx.progress = { ...settled(ctx.progress), query: qi + 1, ended: { ...(ctx.progress.ended ?? {}), [qi]: "search_spent" } };
        await savePosition(ctx);
      }
      await release(ctx, { attempts: 0 });
      return run.id;
    }
    if (plan.stop) {
      if (count) return await endCount(ctx, countAhead(countRow(ctx)) ? "check_in" : "ceiling");
      await finish(ctx, { status: "done", ...(at2 ? { stopReason: atEndReason(ctx, "size") } : {}) });
      return run.id;
    }
    if (shouldStop()) {
      await release(ctx, { attempts: run.attempts });
      return run.id;
    }

    // The search, made when the query has none (free).
    let query = ctx.queries[qi];
    if (!query?.search_id) {
      let made;
      try {
        made = await ctx.client.create(query.text, { stop: shouldStop });
      } catch (e) {
        // Run 2 (fix 2): a query Clay refuses is split, never by itself the end of the pull.
        if (e instanceof ClayError && e.kind === "bad_request" && atEntry(run, query)) return await refusedAtCompanies(ctx, qi, e);
        throw e;
      }
      const queries = ctx.queries.map((x, i) => (i === qi ? { ...x, search_id: made.searchId } : x));
      await savePosition(ctx, { queries });
      query = queries[qi];
    }

    // The page: in flight from here, so a worker that dies before the write still counts it.
    const pageId = randomUUID();
    ctx.progress = { ...settled(ctx.progress), inflight: { query: qi, ask: plan.ask, at: new Date(now()).toISOString() } };
    delete ctx.progress.waiting;
    await savePosition(ctx); // a cancel is seen here, before anything is asked
    let page;
    const askedAt = now();
    try {
      page = await ctx.client.run(query.search_id, { limit: plan.ask, clamp: true, stop: shouldStop });
    } catch (e) {
      return await afterFailedPage(ctx, e, { qi, workspaceId, demo, attempts: run.attempts });
    }
    const answerMs = now() - askedAt;

    const sorted = run.kind === "people" ? await sortPeople(ctx, page.data, query) : await sortCompanies(ctx, page.data);
    const streak = lostPageStreak(ctx.progress.lost_in_row, { possiblyCharged: page.possiblyCharged });
    const ended = !page.hasMore;
    // Run 2: the entry's piece read to its end moves on to the entry's next piece (when it has one) rather than to the
    // next entry; its role is marked asked for the piece's companies (else only for those that returned someone).
    const isAt = atEntry(run, query);
    const piecesLeft = isAt && ended && queueOf(query).length > 0;
    const advance = ended && !piecesLeft;
    /** @type {Array<{ row_id: number, role: string }>} */
    let marks = [];
    /** @type {ReturnType<typeof atProgress> | null} */
    let atNext = null;
    /** A company refused alone before this role's query was taken, now put down to its web address: settled after the write. */
    let confirmed = null;
    if (at2) {
      const a = atProgress(ctx.progress);
      const mappedNow = new Set(sorted.mapped ?? []);
      // Read to its end only when Clay had nobody more: a search Clay cut short (its own allowance used up, or a limit
      // it stopped at) may not have reached every company, so only those that returned someone are marked.
      const cutShort = page.exhaustionReason === "query_limit" || (page.searchQuota !== null && page.searchQuota !== undefined && page.searchQuota.remaining <= 0);
      const searched = ended && !cutShort;
      if (isAt && ROLE_KEY.test(query.role)) {
        marks = pieceOf(query).rows.filter((id) => searched || mappedNow.has(id)).map((id) => ({ row_id: id, role: query.role }));
      }
      if (isAt && a.suspect && a.suspect.role === query.role) confirmed = a.suspect;
      atNext = {
        ...a,
        ...(isAt
          ? {
              role: query.role,
              roles: a.roles.includes(query.role) ? a.roles : [...a.roles, query.role],
              accepted: a.accepted.includes(query.role) ? a.accepted : [...a.accepted, query.role],
              paged: query.search_id,
            }
          : {}),
        mapped: [...new Set([...a.mapped, ...mappedNow])],
        next_piece: piecesLeft ? qi : null,
        ...(confirmed
          ? { suspect: null, refused: a.refused + 1, refused_list: [...a.refused_list, refusedEntry(confirmed)].slice(0, REFUSED_LISTED) }
          : {}),
      };
    }
    const next = {
      ...settled(ctx.progress),
      query: advance ? qi + 1 : qi,
      pages: Number(ctx.progress.pages ?? 0) + 1,
      lost_in_row: streak.streak,
      ...(page.possiblyCharged ? { lost_pages: Number(ctx.progress.lost_pages ?? 0) + 1 } : {}),
      read: { ...(ctx.progress.read ?? {}), [qi]: Number(ctx.progress.read?.[qi] ?? 0) + page.data.length },
      ...(page.searchQuota ? { search_left: { ...(ctx.progress.search_left ?? {}), [qi]: page.searchQuota.remaining } } : {}),
      ...(advance ? { ended: { ...(ctx.progress.ended ?? {}), [qi]: page.exhaustionReason ?? "no_more_results" } } : {}),
      skipped_why: {
        no_id: Number(ctx.progress.skipped_why?.no_id ?? 0) + sorted.why.no_id,
        twice: Number(ctx.progress.skipped_why?.twice ?? 0) + sorted.why.twice,
        ...(run.kind === "people" ? { no_company: Number(ctx.progress.skipped_why?.no_company ?? 0) + Number(sorted.why.no_company ?? 0) } : {}),
        // Run 2: people placed at none of the companies asked about (part of skipped).
        ...("other_company" in sorted.why ? { other_company: Number(ctx.progress.skipped_why?.other_company ?? 0) + Number(sorted.why.other_company ?? 0) } : {}),
      },
      // Run 2: how its people were matched back (domain, registrable, name) and why the rest were not (past_job, tie,
      // none: together skipped_why.other_company).
      ...("matched" in sorted && sorted.matched
        ? { matched: Object.fromEntries(Object.entries(sorted.matched).map(([k, n]) => [k, Number(ctx.progress.matched?.[k] ?? 0) + n])) }
        : {}),
      // Run 2's own: the role read, the companies matched back in this pass, the asks counted in the write itself.
      ...(atNext ? { at: atNext } : {}),
      // Clay's answer time for the page (C10 step 3: pages of 500 are not measured yet).
      answer: answerTimes(ctx.progress.answer, answerMs),
      // A count's own: the new records it counted, and its own duplicates (the same record again, already held; another
      // with a web address or a person it counted already, a duplicate: both part of already_held).
      ...(count
        ? {
            counted: Number(ctx.progress.counted ?? 0) + sorted.counts.counted,
            dupes: Object.fromEntries(["record", "web", "person"].map((k) => [k, Number(ctx.progress.dupes?.[k] ?? 0) + Number(sorted.dupes?.[k] ?? 0)])),
          }
        : {}),
      last_page: pageId,
    };
    const w = await writePage(ctx, {
      rows: sorted.rows, pageId, fetched: page.data.length, held: sorted.counts.already_held, seenBefore: sorted.counts.seen_before,
      skipped: sorted.skipped, lost: page.possiblyCharged, progress: next,
      ...(run.kind === "people" ? { companies: sorted.companies, overRoom: sorted.counts.over_room } : {}),
      ...(at2 ? { marks } : {}),
    });
    // Clay took a query of the suspect's role: the company it refused alone is settled refused, with Clay's words.
    if (confirmed) {
      await settleRefused(ctx, confirmed);
      log(`${labelOf(run)} pull ${run.id.slice(0, 8)} (${run.client_tag}): Clay refused ${text(confirmed.domain)} alone and took another query of the role "${roleLabel(run, confirmed.role)}", so it was settled as refused. Clay said: "${text(confirmed.words)}"`);
    }
    // The allowance Clay said is left (kept as it was when the answer has none). Best effort: the page is written.
    try {
      await recordPeriodQuota(pool, { workspaceId, demo, quota: page.periodQuota, requestMax: page.requestMax });
    } catch (e) {
      log(`${labelOf(run)} ${nounOf(run)} ${run.id.slice(0, 8)}: the allowance could not be kept (${String(e?.message ?? e).slice(0, 200)})`);
    }
    if (w.status === "cancelled") throw new Cancelled();
    if (count) {
      // A count's page end, in this order: lost answers in a row; every search read (done, even when the last page
      // also reached its ceiling); at its ceiling; past its check-in with the search it was on ended (or at the most one
      // search reads before it asks): it stops to ask; else it reads on.
      const row = countRow(ctx);
      const used = ctx.fetched + ctx.lost;
      const readHere = Math.max(0, Math.floor(Number(ctx.progress.read?.[qi]) || 0));
      if (streak.stop) await endCount(ctx, "lost", { streak: streak.streak });
      else if (advance && qi + 1 >= ctx.queries.length) await endCount(ctx, "done");
      else if (used >= countMost(row)) await endCount(ctx, "ceiling");
      else if (countAhead(row) && used >= run.size_requested && (advance || readHere >= countNumbersOf(row).search_max)) await endCount(ctx, "check_in");
      else await release(ctx, { attempts: 0 });
      return run.id;
    }
    if (streak.stop) {
      await finish(ctx, { status: "stopped", stopReason: lostStopText(streak.streak), code: "lost" });
    } else if (!at2 && advance && qi + 1 >= ctx.queries.length) {
      // Every query read to its end: Clay had no more, even when the last page also filled the size (C10 step 3: the
      // size was checked first, so such a pull ended with no words).
      await finish(ctx, { status: "done", stopReason: endReason(ctx.progress, ctx.queries.length, run.kind) });
    } else if (ctx.fetched + ctx.lost >= run.size_requested) {
      await finish(ctx, { status: "done", ...(at2 ? { stopReason: atEndReason(ctx, "size") } : {}) });
    } else if (piecesLeft) {
      // Run 2: the entry's next piece, made now (the next slice makes it if this one ends first).
      await nextPiece(ctx, qi);
      await release(ctx, { attempts: 0 });
    } else if (advance && qi + 1 >= ctx.queries.length) {
      // Run 2 (check issue 1): before finishing, the companies still open are asked their next role.
      if (at2 && (await extendAtCompanies(ctx))) await release(ctx, { attempts: 0 });
      else await finish(ctx, { status: "done", stopReason: at2 ? atEndReason(ctx, "all") : endReason(ctx.progress, ctx.queries.length, run.kind) });
    } else {
      await release(ctx, { attempts: 0 });
    }
  } catch (e) {
    if (e instanceof LostClaim) {
      log(`${labelOf(run)} ${nounOf(run)} ${run.id.slice(0, 8)}: claim lost mid-slice (reclaimed elsewhere), stopped`);
    } else if (e instanceof Cancelled) {
      ctx.progress = settled(ctx.progress);
      await finish(ctx, { status: "cancelled" });
    } else if (e instanceof ClayError && e.kind === "stopped") {
      ctx.progress = settled(ctx.progress);
      await release(ctx, { attempts: run.attempts }).catch(() => {});
    } else if (e instanceof ClayError && (e.kind === "key" || e.kind === "bad_request")) {
      ctx.progress = settled(ctx.progress);
      await finish(ctx, { status: "error", lastError: e.message });
    } else {
      // Anything else (no answer to a create, a rate limit given up, the database): backed off (a count 12 tries, a pull
      // 6). A page in flight stays marked, so the next slice counts it.
      const attempts = run.attempts + 1;
      const most = attemptsOf(run);
      const msg = String(e?.message ?? e).slice(0, 300);
      if (attempts >= most) await finish(ctx, { status: "error", lastError: `Gave up after ${attempts} tries: ${msg}` }).catch(() => {});
      else await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: msg }).catch(() => {});
      log(`${labelOf(run)} ${nounOf(run)} ${run.id.slice(0, 8)}: ${msg} (try ${attempts} of ${most})`);
    }
  }
  return run.id;
}

const lostStopText = (n) =>
  `Stopped: Clay's answer was lost ${n} times in a row. Each of those pages may have counted against the allowance, so nothing more was asked.`;

// ── Adds (C10 step 5): Add from the count ───────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The next records still in a count's list: counted, no row, and the count the last run to see them (a later pull or
 * count that saw one took it), by 166's counted index, oldest sighting first, each with the record Clay gave (null when
 * the registry has none). $1 the client, $2 the kind, $3 demo, $4 the count, $5 how many.
 */
const ADD_LIST_SQL = `
  SELECT k.clay_id, g.record
    FROM clay_client_records k
    LEFT JOIN clay_records g ON g.kind = k.kind AND g.clay_id = k.clay_id AND g.demo = k.demo
   WHERE k.client_tag = $1 AND k.kind = $2 AND k.demo = $3 AND k.outcome = 'counted' AND k.row_id IS NULL AND k.last_run_id = $4::uuid
   ORDER BY k.last_seen_at, k.clay_id
   LIMIT $5`;

/** A table's rows still to work (held, queued, running or waiting), by enrich_rows' status index, counted no further than ADD_OPEN_COUNT_MAX. */
const OPEN_ROWS_SQL = `
  SELECT count(*)::int AS n
    FROM (SELECT 1 FROM enrich_rows WHERE table_id = $1 AND run_status = ANY($2::text[]) LIMIT $3) x`;

const openRowsOf = async (pool, tableId) => Number((await pool.query(OPEN_ROWS_SQL, [tableId, [...ADD_OPEN_STATUSES], ADD_OPEN_COUNT_MAX])).rows[0]?.n ?? 0);

/** An add's progress without the page in flight or a wait. */
const quiet = (p) => {
  const { waiting, ...rest } = settled(p);
  void waiting;
  return rest;
};

/** Is anything still in an add's count's list (ADD_LIST_SQL's records)? $1 the client, $2 the kind, $3 demo, $4 the count. */
const ADD_LEFT_SQL = `
  SELECT EXISTS (SELECT 1 FROM clay_client_records k
                  WHERE k.client_tag = $1 AND k.kind = $2 AND k.demo = $3 AND k.outcome = 'counted' AND k.row_id IS NULL AND k.last_run_id = $4::uuid) AS more`;

/** Is anything still in the add's count's list (ADD_LEFT_SQL)? */
const addListHasMore = async (ctx) =>
  (await ctx.pool.query(ADD_LEFT_SQL, [ctx.run.client_tag, ctx.run.kind, ctx.run.mode === "demo", ctx.run.filters?.add?.count_id])).rows[0]?.more === true;

/**
 * An add waits (for the disk, or for its tables to have room): why, which (`code`: disk or rows), since when (kept while
 * it waits for the same thing), and it looks again in `inMs`. Nothing is taken. With nothing left in its count's list
 * (its last slice took the rest, or a later pull or count took it meanwhile) there is nothing to wait for: it ends done
 * instead, so its slot and its delivery's counts don't wait for room it no longer needs.
 */
async function addWaits(ctx, why, code, inMs) {
  if (!(await addListHasMore(ctx))) return endAdd(ctx, "done");
  const was = ctx.progress?.waiting;
  const since = was?.code === code && typeof was.since === "string" ? was.since : new Date(ctx.now()).toISOString();
  ctx.progress = { ...quiet(ctx.progress), waiting: { why, code, since } };
  await release(ctx, { inMs, attempts: ctx.run.attempts });
  return ctx.run.id;
}

/**
 * Ends an add, done, with its words (add.mjs addStopWords): `done` when its count's list had no more, `size` when it
 * took its size (Add N; Add all, what was left at its Start) and the list still holds more (one that took its size and
 * emptied the list is done).
 */
async function endAdd(ctx, code) {
  ctx.progress = quiet(ctx.progress);
  let how = code;
  if (how === "size" && !(await addListHasMore(ctx))) how = "done";
  const { rows: [now] } = await ctx.pool.query(`SELECT written, already_held, seen_before, over_room, skipped FROM clay_runs WHERE id = $1`, [ctx.run.id]);
  await finish(ctx, { status: "done", stopReason: addStopWords({ ...ctx.run, ...now, progress: ctx.progress }, how), code: how });
  return ctx.run.id;
}

/**
 * One slice of an add (C10 step 5; add.mjs): Add from the count, no Clay call. The switches (off: it stops, saying
 * why; the counts' own switch is not one of them: like a count going, an add going reads on when counts are switched
 * off, and Stop adding ends it); the disk line (it waits, add.mjs addDiskWait); the rows its tables still have to work
 * (it waits, addRoom); either wait ends it done instead when nothing is left in its count's list; then the next
 * ADD_SLICE records still in its count's list, at most its size left and the room, sorted again as a pull sorts a page
 * (sortCompanies, sortPeople: each a record a count only listed, so weighed again against the tables as they are now:
 * already held, past the room, else written; a record the sort can't place is skipped) and written with the add's one
 * statement (writePage: rows queued, or held people with the company rows built free from their jobs; each record
 * taken leaves the list; fetched 0; written only while the add is running and its claim is this slice's). Done when its
 * count's list has no more or it has taken its size. A failing slice drops its wait, so the card shows the failure.
 * Answers its id.
 *
 * @param {any} ctx
 * @param {{ disk: (db: any) => Promise<{ bytes: number | null, walBytes?: number | null }> }} opts
 */
async function advanceAdd(ctx, { disk }) {
  const { run, pool, log } = ctx;
  const people = run.kind === "people";
  const demo = run.mode === "demo";
  const countId = run.filters?.add?.count_id;
  if (run.kind !== "companies" && !people) {
    await finish(ctx, { status: "error", lastError: `This worker can't do a Clay add of kind "${String(run.kind).slice(0, 20)}".` });
    return run.id;
  }
  if (typeof countId !== "string" || !UUID_RE.test(countId)) {
    await finish(ctx, { status: "error", lastError: "This add names no Clay count to take its records from." });
    return run.id;
  }
  if (!run.table_id) {
    await finish(ctx, { status: "error", lastError: `The client's ${people ? "People" : "Companies"} table was deleted, so the add has nowhere to write.` });
    return run.id;
  }
  if (people && !run.companies_table_id) {
    await finish(ctx, { status: "error", lastError: "The client's Companies table was deleted, so the people's companies have nowhere to go." });
    return run.id;
  }
  if (ctx.shouldStop()) {
    await release(ctx, { attempts: run.attempts });
    return run.id;
  }
  try {
    const settings = settingsFrom((await pool.query(`SELECT key, value FROM enrich_settings`)).rows);
    const sw = claySwitchRefusal(settings, run.client_tag, run.kind, "added after that");
    if (sw) {
      ctx.progress = quiet(ctx.progress);
      await finish(ctx, { status: "stopped", stopReason: `Stopped: ${sw.error}`, code: "switch" });
      return run.id;
    }
    // The disk line: a size that can't be read pauses it too (never added blind to the disk).
    const full = addDiskWait(await disk(pool).catch(() => null), settings.clay_search.count.disk_line_gib);
    if (full) return await addWaits(ctx, full, "disk", ADD_DISK_LOOK_MS);
    // The rows its tables still have to work: the table it writes, and for people the Companies table (each person may
    // bring their company's row).
    const open = { table: await openRowsOf(pool, run.table_id), companies: people ? await openRowsOf(pool, run.companies_table_id) : null };
    const gate = addRoom({ tag: run.client_tag, kind: run.kind, open });
    if (gate.why) return await addWaits(ctx, gate.why, "rows", ADD_LOOK_MS);
    const taken = Math.max(0, Math.floor(Number(ctx.progress.taken) || 0));
    const want = Math.min(ADD_SLICE, run.size_requested - taken, gate.room);
    if (want <= 0) return await endAdd(ctx, "size");
    const { rows: list } = await pool.query(ADD_LIST_SQL, [run.client_tag, run.kind, demo, countId, want]);
    if (!list.length) return await endAdd(ctx, "done");
    // Sorted again as a pull sorts a page, against the tables as they are now.
    const records = list.map((x) => x.record).filter((x) => x && typeof x === "object");
    const sorted = people ? await sortPeople(ctx, records) : await sortCompanies(ctx, records);
    // Every record taken leaves the list: one the sort could not place (no record kept, or not the id it is listed
    // under) is skipped, so no slice ever takes it again.
    const placed = new Set(sorted.rows.map((x) => x.clay_id));
    const unplaced = list
      .filter((x) => !placed.has(String(x.clay_id)))
      .map((x) => ({
        clay_id: String(x.clay_id), row_key: `clay:${x.clay_id}`, search: "", cells: {}, name: null, domain: null, linkedin_key: null, company_key: null,
        ...(people ? { name_key: null, company_row_id: null, company_row_key: null } : {}), outcome: "skipped",
      }));
    const pageId = randomUUID();
    const before = quiet(ctx.progress);
    const why = before.skipped_why && typeof before.skipped_why === "object" ? before.skipped_why : {};
    const next = {
      ...before,
      taken: taken + list.length,
      pages: Math.max(0, Math.floor(Number(before.pages) || 0)) + 1,
      skipped_why: {
        ...Object.fromEntries(Object.entries(sorted.why).map(([k, n]) => [k, Math.max(0, Math.floor(Number(why[k]) || 0)) + Number(n || 0)])),
        no_record: Math.max(0, Math.floor(Number(why.no_record) || 0)) + unplaced.length,
      },
      last_page: pageId,
    };
    const w = await writePage(ctx, {
      // An add writes no registry: its records' keys, outcomes and cells only.
      rows: [...sorted.rows.map((x) => ({ ...x, record: null })), ...unplaced], pageId, fetched: 0, held: sorted.counts.already_held,
      seenBefore: sorted.counts.seen_before, skipped: sorted.skipped + unplaced.length, lost: 0, progress: next,
      ...(people ? { companies: sorted.companies, overRoom: sorted.counts.over_room } : {}),
    });
    if (w.status === "cancelled") throw new Cancelled();
    if (list.length < want) return await endAdd(ctx, "done");
    if (taken + list.length >= run.size_requested) return await endAdd(ctx, "size");
    await release(ctx, { attempts: 0 });
  } catch (e) {
    if (e instanceof LostClaim) {
      log(`${labelOf(run)} add ${run.id.slice(0, 8)}: claim lost mid-slice (reclaimed elsewhere), stopped`);
    } else if (e instanceof Cancelled) {
      ctx.progress = quiet(ctx.progress);
      await finish(ctx, { status: "cancelled" });
    } else {
      // The database, mostly: backed off as a pull is (6 tries). A wait from an earlier slice is dropped, so the card
      // shows this failure, not the old wait.
      ctx.progress = quiet(ctx.progress);
      const attempts = run.attempts + 1;
      const msg = String(e?.message ?? e).slice(0, 300);
      if (attempts >= PULL_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${attempts} tries: ${msg}` }).catch(() => {});
      else await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: msg }).catch(() => {});
      log(`${labelOf(run)} add ${run.id.slice(0, 8)}: ${msg} (try ${attempts} of ${PULL_ATTEMPTS})`);
    }
  }
  return run.id;
}

// ── Run 2: pieces after a refusal, and the next role ────────────────────────

/**
 * A run-2 entry set to ask `piece` (its queue then `queue`): the T3 query for the entry's role and the piece's
 * companies (query.mjs atCompaniesPiece, as a batch's is written), with the people at them left out first
 * (heldPeopleAt: under the piece's rows, at its domains, then this pull's own), within run 2's longest query and the
 * 1,000 inline identifiers less its companies; no search yet. The queries with it in place, or null when the query
 * can't be written (the pull's parts lack the role, or it doesn't fit).
 *
 * @param {any} ctx
 * @param {number} qi
 * @param {AtPiece} piece
 * @param {AtPiece[]} queue
 * @param {Record<string, unknown>} [extra]  kept on the entry (Clay's words for the refusal that split it)
 */
async function entryWithPiece(ctx, qi, piece, queue, extra = {}) {
  const { run, pool } = ctx;
  const entry = ctx.queries[qi];
  const parts = run.filters?.parts;
  const built = atCompaniesPiece({ parts, role: entry.role, domains: piece.domains });
  if (!built) return null;
  const em = Math.max(0, Math.floor(Number(parts.excludeMax) || 0));
  const max = Math.max(0, Math.min(em, AT_INLINE_IDS_MAX - piece.domains.length));
  const held = max
    ? await heldPeopleAt(pool, { tag: run.client_tag, peopleTableId: run.table_id, rowIds: piece.rows, domains: piece.domains, runId: run.id, limit: max, demo: run.mode === "demo" })
    : [];
  const h = withHeld(built.base, held, { limit: atLimitOf(parts), max, fn: PEOPLE_EXCLUDE_FN });
  return ctx.queries.map((x, i) => {
    if (i !== qi) return x;
    const { remade, ...rest } = x;
    void remade;
    return { ...rest, ...extra, piece, queue, base: built.base, text: h.text, held: h.held, keywords: built.keywords, search_id: null };
  });
}

/**
 * Run 2: the entry at `qi` moves on to its next piece with a company not yet matched back in this pass (its own
 * search, its own allowance and remakes); with none left (or none that can be written), the pull moves on to the next
 * entry, this one ended (`why`). Saved at once (a cancel is seen here).
 *
 * @param {any} ctx
 * @param {number} qi
 * @param {{ why?: string }} [opts]
 */
async function nextPiece(ctx, qi, { why = "no_more_results" } = {}) {
  const entry = ctx.queries[qi];
  const at = atProgress(ctx.progress);
  const mapped = new Set(at.mapped);
  let queue = queueOf(entry);
  /** @type {any[] | null} */
  let queries = null;
  while (queue.length && !queries) {
    const piece = unanswered(queue[0], mapped);
    queue = queue.slice(1);
    if (piece.rows.length) queries = await entryWithPiece(ctx, qi, piece, queue);
  }
  const { [qi]: _left, ...searchLeft } = ctx.progress.search_left ?? {};
  const { [qi]: _made, ...remade } = ctx.progress.remade ?? {};
  void _left;
  void _made;
  if (queries) {
    ctx.progress = { ...settled(ctx.progress), search_left: searchLeft, remade, at: { ...at, next_piece: null } };
    await savePosition(ctx, { queries });
    return;
  }
  ctx.progress = { ...settled(ctx.progress), query: qi + 1, ended: { ...(ctx.progress.ended ?? {}), [qi]: why }, at: { ...at, next_piece: null } };
  await savePosition(ctx, { queries: ctx.queries.map((x, i) => (i === qi && Array.isArray(x.queue) ? { ...x, queue: [] } : x)) });
}

/**
 * Run 2 (fix 2, check issue 1): Clay refused an entry's query, when its search was made or on its search's first page
 * (400, 409 or 422: nothing came back, nothing was charged), so its companies, not the pull, are the likely cause.
 *   Two or more companies (less those matched back in this pass): split in two inside the entry, the first half asked
 *     next and the second queued before the rest (making a search is free; the queries a pull holds never grow).
 *   One, once Clay has taken a query of the same role in this pull: its web address is what Clay refuses. Its asks row
 *     is settled "refused" with Clay's words, counted and listed, and the entry moves on; past REFUSED_MAX of them in
 *     one pull, the pull ends in error instead, the last one not settled.
 *   One, before Clay has taken any query of the role: held as suspect (not settled) while the next is tried; a second
 *     such refusal means the query itself is what Clay refuses, for another reason, and the pull ends in error with
 *     Clay's words, neither company settled (the next pull asks them again).
 * A suspect is settled refused once Clay takes a query of its role (the page write).
 *
 * @param {any} ctx
 * @param {number} qi
 * @param {ClayError} e
 */
async function refusedAtCompanies(ctx, qi, e) {
  const { run } = ctx;
  const entry = ctx.queries[qi];
  const words = clip(text(e.clayMessage) || text(e.message), 300);
  const at = atProgress(ctx.progress);
  const piece = unanswered(pieceOf(entry), new Set(at.mapped));
  const label = roleLabel(run, entry.role);
  const said = words ? ` Clay said: "${words}"` : "";
  const line = (m) => ctx.log?.(`${labelOf(run)} pull ${run.id.slice(0, 8)} (${run.client_tag}): ${m}`);
  if (piece.rows.length > 1) {
    const half = Math.ceil(piece.rows.length / 2);
    const first = { rows: piece.rows.slice(0, half), domains: piece.domains.slice(0, half) };
    const second = { rows: piece.rows.slice(half), domains: piece.domains.slice(half) };
    const queries = await entryWithPiece(ctx, qi, first, [second, ...queueOf(entry)], { refusal: words });
    if (queries) {
      ctx.progress = { ...settled(ctx.progress), at: { ...at, splits: at.splits + 1, next_piece: null } };
      await savePosition(ctx, { queries });
      await release(ctx, { attempts: 0 });
      line(`Clay refused a query about ${fmt(piece.rows.length)} companies (role "${label}"), so it was split in two, each half asked on its own.${said}`);
      return run.id;
    }
    ctx.progress = settled(ctx.progress);
    await finish(ctx, { status: "error", lastError: `Clay refused the query about ${fmt(piece.rows.length)} companies for the role "${label}", and it could not be split.${said}` });
    return run.id;
  }
  if (piece.rows.length === 1) {
    const one = { row_id: piece.rows[0], domain: piece.domains[0], role: entry.role, words };
    if (!at.accepted.includes(entry.role)) {
      if (at.suspect && at.suspect.role === entry.role) {
        ctx.progress = settled(ctx.progress);
        await finish(ctx, {
          status: "error",
          lastError: `Clay refused the query for the role "${label}" even about one company, twice (${text(at.suspect.domain)}, then ${one.domain}), and has taken no query of that role, so the query itself is what Clay refuses, not a company: the pull ended there.${said}`,
        });
        return run.id;
      }
      ctx.progress = { ...settled(ctx.progress), at: { ...at, suspect: one, next_piece: qi } };
      line(`Clay refused the query about ${one.domain} alone (role "${label}") before taking any query of that role, so another company is tried before its web address is blamed.${said}`);
    } else if (at.refused >= REFUSED_MAX) {
      ctx.progress = settled(ctx.progress);
      await finish(ctx, {
        status: "error",
        lastError: `Clay refused ${fmt(at.refused + 1)} companies' queries one by one in this pull, the last about ${one.domain} (role "${label}"): more than any pull should meet, so it ended there rather than settle another, since something other than the companies may be wrong.${said}`,
      });
      return run.id;
    } else {
      await settleRefused(ctx, one);
      ctx.progress = {
        ...settled(ctx.progress),
        at: { ...at, refused: at.refused + 1, refused_list: [...at.refused_list, refusedEntry(one)].slice(0, REFUSED_LISTED), next_piece: qi },
      };
      line(`Clay refused the query about ${one.domain} alone (role "${label}"), so that web address is settled as refused.${said}`);
    }
  } else {
    // Every company of the piece was matched back in this pass already: nothing left in it to ask.
    ctx.progress = { ...settled(ctx.progress), at: { ...at, next_piece: qi } };
  }
  await nextPiece(ctx, qi, { why: "refused" });
  await release(ctx, { attempts: 0 });
  return run.id;
}

/**
 * Run 2's next role (check issue 1), when every query has been read: before the pull finishes, after its last page,
 * or before a page with nothing left. The companies of this pass whose role was marked asked (the batch's search
 * ended, or it returned someone) and that are still open (still asking for this pull, nobody matched back there in
 * this pass, and no one under the row now with a usable email or still being worked: PEOPLE_AT_SQL; a person an
 * earlier pull of the round wrote there who ended with no usable email leaves it open) are asked their next role in
 * the client's order: atCompaniesQueries' batches (T3, batch_ids a query) within the queries the pull has left
 * (QUERIES_MAX, room kept for the roles after) and the results it has left (one person a company), with the people at
 * them left out first (heldPeopleAt, this pull's own third). Appended as a new pass. The open ones that don't fit, and
 * those whose role was never marked (a search Clay cut short at its own allowance, a company held as suspect), wait
 * for the next pull, which carries each on where it left off (progress.at.waiting). True when something was appended.
 *
 * @param {any} ctx
 * @returns {Promise<boolean>}
 */
async function extendAtCompanies(ctx) {
  const { run, pool } = ctx;
  const parts = run.filters?.parts;
  const at = atProgress(ctx.progress);
  const order = (Array.isArray(parts?.roles) ? parts.roles : []).map((r) => text(r?.role)).filter(Boolean);
  if (!order.length) return false;
  /** @type {Map<number, { domain: string, role: string }>} this pass's companies, each with the role it was asked */
  const pass = new Map();
  for (const q of ctx.queries.slice(Math.min(at.pass_from, ctx.queries.length))) {
    if (!atEntry(run, q)) continue;
    const batch = cleanPiece(q);
    batch.rows.forEach((id, i) => {
      if (!pass.has(id)) pass.set(id, { domain: batch.domains[i], role: q.role });
    });
  }
  if (!pass.size) return false;
  const ids = [...pass.keys()];
  const demo = run.mode === "demo";
  const { rows: asks } = await pool.query(
    `SELECT company_row_id, roles_done FROM clay_company_asks
      WHERE company_row_id = ANY($1::bigint[]) AND demo = $2 AND last_run_id = $3 AND state = 'asking'`,
    [ids, demo, run.id]
  );
  const askOf = new Map(asks.map((a) => [Number(a.company_row_id), a]));
  const { rows: held } = run.table_id ? await pool.query(PEOPLE_AT_SQL, [run.table_id, ids.map(String)]) : { rows: [] };
  const taken = new Set(held.filter((r) => Number(r.n) > 0).map((r) => Number(r.company_row)));
  const mapped = new Set(at.mapped);
  /** @type {Map<string, Array<{ row_id: number, domain: string, roles_done: string[] }>>} the open companies by their next role */
  const groups = new Map();
  let waiting = 0;
  for (const [id, c] of pass) {
    const a = askOf.get(id);
    if (!a || mapped.has(id) || taken.has(id)) continue;
    const done = Array.isArray(a.roles_done) ? a.roles_done.filter((r) => typeof r === "string") : [];
    if (!done.includes(c.role)) {
      waiting++; // its role not asked to the end in this pull: the next pull asks it again
      continue;
    }
    const role = order.find((r) => !done.includes(r));
    if (!role) continue;
    const g = groups.get(role);
    if (g) g.push({ row_id: id, domain: c.domain, roles_done: done });
    else groups.set(role, [{ row_id: id, domain: c.domain, roles_done: done }]);
  }
  let room = QUERIES_MAX - ctx.queries.length;
  let most = run.size_requested - ctx.fetched - ctx.lost;
  const added = [];
  for (const role of order) {
    const rows = groups.get(role);
    if (!rows?.length) continue;
    if (room < 1 || most < 1) {
      waiting += rows.length;
      continue;
    }
    const res = atCompaniesQueries({ parts, role, rows, queriesLeft: room, size: most });
    waiting += res.waiting.length + res.left.length;
    if (!res.queries.length) continue;
    const withHeldPeople = await atCompaniesHeld(pool, { tag: run.client_tag, peopleTableId: run.table_id, demo, parts, queries: res.queries, runId: run.id });
    for (const q of withHeldPeople) {
      added.push({
        text: q.text, base: q.base, places: q.places, keywords: q.keywords, held: q.held, search_id: null, role: q.role, titles: q.titles, batch: q.batch,
        rows: q.rows, domains: q.domains, pass: at.passes + 1,
      });
    }
    room -= res.queriesNeeded;
    most -= res.asked.length;
  }
  if (!added.length) {
    ctx.progress = { ...settled(ctx.progress), at: { ...at, waiting: at.waiting + waiting } };
    return false;
  }
  const from = ctx.queries.length;
  ctx.progress = { ...settled(ctx.progress), at: { ...at, pass_from: from, passes: at.passes + 1, mapped: [], waiting: at.waiting + waiting, next_piece: null } };
  await savePosition(ctx, { queries: [...ctx.queries, ...added] });
  const roles = [...new Set(added.map((q) => q.role))].map((r) => `"${roleLabel(run, r)}"`).join(", ");
  const companies = added.reduce((n, q) => n + q.rows.length, 0);
  ctx.log?.(`${labelOf(run)} pull ${run.id.slice(0, 8)} (${run.client_tag}): ${fmt(companies)} ${companies === 1 ? "company" : "companies"} with nobody found asked the next role (${roles}) in ${fmt(added.length)} more ${added.length === 1 ? "query" : "queries"}${waiting ? `; ${fmt(waiting)} wait for the next pull` : ""}`);
  return true;
}

/** A page that came back with no data: what it may have used is counted, and the pull waits, stops or makes its search again. */
async function afterFailedPage(ctx, e, { qi, workspaceId, demo, attempts }) {
  const { run, pool } = ctx;
  if (!(e instanceof ClayError)) {
    // Refused before anything was sent (a page size out of bounds): nothing was asked.
    ctx.progress = settled(ctx.progress);
    await finish(ctx, { status: "error", lastError: String(e?.message ?? e).slice(0, 300) });
    return run.id;
  }
  const lost = Math.max(0, Math.floor(Number(e.possiblyCharged) || 0));
  const count = isClayCount(run);
  const most = attemptsOf(run);
  if (e.kind === "expired") {
    const read = Math.max(0, Math.floor(Number(ctx.progress.read?.[qi]) || 0));
    if (count && read > countNumbersOf(countRow(ctx)).remake_max && ctx.progress.remake_ok !== qi) {
      // A count (C10 step 3): Clay dropped a search that had read more than remake_max. Reading it again from the top
      // would use those results again, so the count stops and says so; Continue (a person's choice) reads it again.
      ctx.progress = { ...settled(ctx.progress), dropped: { ...(ctx.progress.dropped ?? {}), [qi]: read } };
      await savePosition(ctx, { lost });
      return await endCount(ctx, "remake", { query: qi, read });
    }
    const remade = Number(ctx.progress.remade?.[qi] ?? 0) + 1;
    const { remake_ok: _ok, ...kept } = settled(ctx.progress);
    void _ok;
    ctx.progress = { ...kept, remade: { ...(ctx.progress.remade ?? {}), [qi]: remade }, ...(count ? { dropped: { ...(ctx.progress.dropped ?? {}), [qi]: read } } : {}) };
    if (remade > REMAKES_MAX) {
      await savePosition(ctx, { lost });
      if (count) return await endCount(ctx, "expired", { remade });
      await finish(ctx, { status: "stopped", stopReason: `Stopped: Clay's search expired ${remade} times (404), so nothing more was asked. A new pull starts it afresh.`, code: "expired" });
      return run.id;
    }
    // Made again from the top: this pull's own domains (people: LinkedIn addresses) are left out first, as far as they
    // fit; the rest are skipped after each page (and count as results).
    const cs = settingsFrom((await pool.query(`SELECT key, value FROM enrich_settings`)).rows).clay_search;
    const query = ctx.queries[qi];
    const people = run.kind === "people";
    let again;
    if (atEntry(run, query) && run.filters?.parts && typeof query.base === "string") {
      // Run 2: from its own base, which holds its companies in the job's block (T3), never dropped; the people at them
      // left out first (heldPeopleAt), within run 2's longest query and the inline identifiers its companies leave.
      const parts = run.filters.parts;
      const piece = pieceOf(query);
      const max = Math.max(0, Math.min(Math.floor(Number(parts.excludeMax ?? cs.exclude_max) || 0), AT_INLINE_IDS_MAX - piece.domains.length));
      const held = max
        ? await heldPeopleAt(pool, { tag: run.client_tag, peopleTableId: run.table_id, rowIds: piece.rows, domains: piece.domains, runId: run.id, limit: max, demo })
        : [];
      again = withHeld(query.base, held, { limit: atLimitOf(parts), max, fn: PEOPLE_EXCLUDE_FN });
    } else {
      const held = people
        ? await heldPeople(pool, { tag: run.client_tag, tableId: run.table_id, demo, limit: cs.exclude_max, runId: run.id })
        : await heldDomains(pool, { tag: run.client_tag, tableId: run.table_id, demo, limit: cs.exclude_max, runId: run.id });
      again = withHeld(query.base ?? query.text, held, { limit: cs.query_chars, max: cs.exclude_max, ...(people ? { fn: PEOPLE_EXCLUDE_FN } : {}) });
    }
    const queries = ctx.queries.map((x, i) => (i === qi ? { ...x, text: again.text, held: again.held, search_id: null, remade } : x));
    await savePosition(ctx, { queries, lost });
    await release(ctx, { attempts });
    return run.id;
  }
  if (e.kind === "quota") {
    ctx.progress = settled(ctx.progress);
    await savePosition(ctx, { lost });
    const pause = await pauseAfter402(pool, ctx.client, { workspaceId, demo, message: e.clayMessage, stop: ctx.shouldStop, now: ctx.now() });
    const wait = pause.until ? Math.max(0, Date.parse(pause.until) - ctx.now()) : PAUSE_LOOK_MS;
    ctx.progress = { ...ctx.progress, waiting: { why: e.message, since: new Date(ctx.now()).toISOString() } };
    await release(ctx, { inMs: Math.min(wait, PAUSE_LOOK_MS) || PAUSE_LOOK_MS, attempts, lastError: e.message });
    ctx.log?.(`${labelOf(run)} ${nounOf(run)} ${run.id.slice(0, 8)}: ${e.message} Clay pulls are paused (${pause.kind}).`);
    return run.id;
  }
  if (e.kind === "stopped") {
    ctx.progress = settled(ctx.progress);
    if (lost) await savePosition(ctx, { lost });
    await release(ctx, { attempts });
    return run.id;
  }
  if (e.kind === "network" || e.kind === "server") {
    const streak = lostPageStreak(ctx.progress.lost_in_row, { failed: true, possiblyCharged: lost });
    // A 200 with no list: Clay served the page and it is gone (its records may be missing). A call that failed with no
    // answer or a 5xx is served again when asked again, so it is only possibly charged twice.
    const gone = e.kind === "server" && e.status >= 200 && e.status < 300 ? lost : 0;
    ctx.progress = {
      ...settled(ctx.progress), lost_in_row: streak.streak, lost_pages: Number(ctx.progress.lost_pages ?? 0) + (lost ? 1 : 0),
      ...(gone ? { missing: Number(ctx.progress.missing ?? 0) + gone } : {}),
    };
    await savePosition(ctx, { lost });
    if (streak.stop) {
      if (count) return await endCount(ctx, "lost", { streak: streak.streak }, e.message);
      await finish(ctx, { status: "stopped", stopReason: lostStopText(streak.streak), lastError: e.message, code: "lost" });
      return run.id;
    }
    const next = attempts + 1;
    if (next >= most) await finish(ctx, { status: "error", lastError: `Gave up after ${next} tries: ${e.message}` });
    else await release(ctx, { inMs: backoffMs(next), attempts: next, lastError: e.message });
    return run.id;
  }
  // 400, 401, 403, a rate limit given up: nothing came back, and only a failed call above may have been charged.
  ctx.progress = settled(ctx.progress);
  await savePosition(ctx, { lost });
  // Run 2 (check issue 1): refused on its search's first page, as if refused when it was made: its companies split.
  const query = ctx.queries[qi];
  if (e.kind === "bad_request" && atEntry(run, query) && atProgress(ctx.progress).paged !== query.search_id) return await refusedAtCompanies(ctx, qi, e);
  if (e.kind === "rate") {
    const next = attempts + 1;
    if (next >= most) await finish(ctx, { status: "error", lastError: `Gave up after ${next} tries: ${e.message}` });
    else await release(ctx, { inMs: backoffMs(next), attempts: next, lastError: e.message });
    return run.id;
  }
  await finish(ctx, { status: "error", lastError: e.message });
  return run.id;
}
