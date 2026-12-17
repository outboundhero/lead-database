// Clearing Bison's own "bounced" mark on the sending-side bounces our checker
// says are valid (migration 154). Used by scripts/bounce-recovery-bison.mjs and
// its test; Bison is reached only through the client passed in.
//
// A contact is changed only when it is still "bounced" in Bison and is the same
// address: anything else (unsubscribed above all) is never touched. The change
// is PATCH /api/leads/{id}/update-status {"status": "unverified"} (tried live on
// one contact per install 2026-12-10; the campaign it bounced in keeps its own
// "bounced" row). The undo sets "unsubscribed": Bison can't set "bounced" back,
// and it loads no unsubscribed contact into a campaign.
import { ADDRESSES_SQL } from "./bounce-recovery.mjs";

export const RESET_TO = "unverified";
export const UNDO_TO = "unsubscribed";
/** The most contacts one run may change. */
export const RESET_MAX = 20_000;

// The rule for "valid now", exactly as the apply step's restore
// (scripts/bounce-recovery-apply.mjs): a valid result newer than the last
// bounce, or, when every bounce was on our side, one from the last TTL days.
const VALID_NOW = `v.status = 'valid'
  AND (v.validated_at > a.last_bounced_at OR (a.our_side_only AND v.validated_at > now() - make_interval(days => $1)))`;
// Looked at before: reset, skipped or gone (and not undone). A failed one is tried again.
const DONE = `EXISTS (SELECT 1 FROM bounce_recovery_bison b
                WHERE b.instance_url = r.instance_url AND b.bison_lead_id = r.bison_lead_id
                  AND b.outcome <> 'failed' AND b.undone_at IS NULL)`;

/** Every re-check contact the scan saw "bounced", by install and why it is or isn't reset. $1 = TTL days. */
export const BREAKDOWN_SQL = `
  WITH a AS (${ADDRESSES_SQL})
  SELECT r.instance_url,
         CASE WHEN EXISTS (SELECT 1 FROM suppressed_emails s WHERE s.email = r.email) THEN 'never-contact'
              WHEN r.bison_lead_id IS NULL THEN 'no Bison id'
              WHEN ${DONE} THEN 'looked at before'
              WHEN v.status IS NULL THEN 'not validated yet'
              WHEN v.status <> 'valid' THEN 'validated ' || v.status
              WHEN ${VALID_NOW} THEN 'to reset'
              ELSE 'valid, but too old or from before the bounce'
         END AS bucket,
         count(*)::int AS n
    FROM bounce_recovery r
    JOIN a ON a.email = r.email
    LEFT JOIN email_validations v ON v.email = r.email
   WHERE NOT a.is_out AND r.bison_status = 'bounced'
   GROUP BY 1, 2
   ORDER BY 1, 2`;

/** The contacts to reset, our-side-only first, newest bounce first. $1 = TTL days, $2 = one install or null, $3 = limit. */
export const CANDIDATES_SQL = `
  WITH a AS (${ADDRESSES_SQL})
  SELECT r.instance_url, r.bison_lead_id::text AS bison_lead_id, r.email
    FROM bounce_recovery r
    JOIN a ON a.email = r.email
    JOIN email_validations v ON v.email = r.email
   WHERE NOT a.is_out AND r.bison_status = 'bounced' AND r.bison_lead_id IS NOT NULL
     AND ($2::text IS NULL OR r.instance_url = $2)
     AND ${VALID_NOW}
     AND NOT EXISTS (SELECT 1 FROM suppressed_emails s WHERE s.email = r.email)
     AND NOT ${DONE}
   ORDER BY a.our_side_only DESC, a.last_bounced_at DESC, r.instance_url, r.email
   LIMIT $3`;

/** EMAILBISON_KEYS (JSON: install domain -> token), domains bare and lower case. Never printed. */
export function bisonKeys(raw = process.env.EMAILBISON_KEYS) {
  const norm = (v) => String(v).replace(/^https?:\/\//, "").replace(/\/.*$/, "").trim().toLowerCase();
  let parsed = {};
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    throw new Error("EMAILBISON_KEYS is not JSON");
  }
  return Object.fromEntries(Object.entries(parsed).map(([d, k]) => [norm(d), String(k).trim()]));
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A Bison client for one contact at a time: a 429 waits (45 s, at most 6
 * times), a 5xx or a dropped connection is tried again (3 times). Setting the
 * same status twice is harmless, so a status change is safe to repeat.
 */
export function bisonClient({ fetchImpl = globalThis.fetch, keys, wait429Ms = 45_000, max429 = 6, timeoutMs = 60_000, sleep = realSleep } = {}) {
  async function call(dom, method, path, body) {
    const key = keys?.[dom];
    if (!key) return { status: 0, json: null, error: `no Bison key for ${dom}` };
    let tries429 = 0;
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(`https://${dom}${path}`, {
          method,
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (attempt < 4) {
          await sleep(5000 * attempt);
          continue;
        }
        return { status: 0, json: null, error: String(e?.message ?? e).slice(0, 200) };
      }
      if (res.status === 429 && tries429 < max429) {
        tries429++;
        attempt--;
        await sleep(wait429Ms);
        continue;
      }
      if (res.status >= 500 && attempt < 4) {
        await sleep(5000 * attempt);
        continue;
      }
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, json, error: json ? null : String(text).slice(0, 200) };
    }
  }
  return {
    lead: (dom, id) => call(dom, "GET", `/api/leads/${id}`),
    setStatus: (dom, id, status) => call(dom, "PATCH", `/api/leads/${id}/update-status`, { status }),
  };
}

const lower = (v) => String(v ?? "").trim().toLowerCase();

/** Bison's status after a change: the answer's own, else read back. */
async function statusAfter(client, dom, id, answer) {
  const s = lower(answer.json?.data?.status);
  if (s) return s;
  const back = await client.lead(dom, id);
  return back.status === 200 ? lower(back.json?.data?.status) : "";
}

/** One contact: read, check, change to "unverified". Returns its log row's outcome, statuses and note. */
export async function resetOne(client, c) {
  const before = await client.lead(c.instance_url, c.bison_lead_id);
  if (before.status === 404) return { outcome: "gone", status_before: null, status_after: null, note: "Bison has no such contact" };
  const L = before.json?.data;
  if (before.status !== 200 || !L) return { outcome: "failed", status_before: null, status_after: null, note: `read: http ${before.status} ${before.error ?? ""}`.trim() };
  const status = lower(L.status);
  if (lower(L.email) !== lower(c.email)) return { outcome: "skipped", status_before: status, status_after: null, note: "the Bison contact is another address" };
  if (status !== "bounced") return { outcome: "skipped", status_before: status, status_after: null, note: `not bounced now: ${status || "no status"}` };
  const inSequence = (Array.isArray(L.lead_campaign_data) ? L.lead_campaign_data : []).filter((x) => lower(x?.status) === "in_sequence").length;
  const patch = await client.setStatus(c.instance_url, c.bison_lead_id, RESET_TO);
  const after = patch.status === 200 ? await statusAfter(client, c.instance_url, c.bison_lead_id, patch) : lower(patch.json?.data?.status);
  if (patch.status !== 200 || after !== RESET_TO) {
    const why = patch.json?.message ?? patch.error ?? "";
    return { outcome: "failed", status_before: status, status_after: after || null, note: `change: http ${patch.status} ${String(why).slice(0, 150)}`.trim() };
  }
  return { outcome: "reset", status_before: status, status_after: after, note: inSequence ? `in sequence in ${inSequence} other campaign(s)` : null };
}

const LOG_SQL = `INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome, status_before, status_after, note)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

/** Groups contacts by install, keeping their order. */
function byInstall(list) {
  const m = new Map();
  for (const c of list) {
    if (!m.has(c.instance_url)) m.set(c.instance_url, []);
    m.get(c.instance_url).push(c);
  }
  return m;
}

/**
 * Resets the contacts: one install after the other contact by contact, the
 * installs side by side, `paceMs` between two contacts of one install. Each
 * contact's row is logged as soon as it is done. Returns the counts.
 */
export async function resetBison(pool, runId, contacts, { client, paceMs = 300, sleep = realSleep, onProgress = () => {} } = {}) {
  const counts = { reset: 0, skipped: 0, gone: 0, failed: 0, inSequenceElsewhere: 0, perInstall: {} };
  await Promise.all(
    [...byInstall(contacts)].map(async ([dom, list]) => {
      const p = (counts.perInstall[dom] = { reset: 0, skipped: 0, gone: 0, failed: 0 });
      for (const c of list) {
        let r;
        try {
          r = await resetOne(client, c);
        } catch (e) {
          r = { outcome: "failed", status_before: null, status_after: null, note: String(e?.message ?? e).slice(0, 200) };
        }
        await pool.query(LOG_SQL, [runId, dom, c.bison_lead_id, c.email, r.outcome, r.status_before, r.status_after, r.note]);
        counts[r.outcome]++;
        p[r.outcome]++;
        if (r.outcome === "reset" && r.note) counts.inSequenceElsewhere++;
        onProgress(counts);
        if (paceMs) await sleep(paceMs);
      }
    })
  );
  return counts;
}

/**
 * The contacts a reset run changed and no undo has taken back. With onlyOut, only those whose address is
 * 'out' now (a hard bounce on any install, e.g. one a later read of older bounces found); the rest stay reset.
 */
export async function undoCandidates(pool, ofRunId, { onlyOut = false } = {}) {
  const { rows } = await pool.query(
    `SELECT b.id, b.instance_url, b.bison_lead_id::text AS bison_lead_id, b.email
       FROM bounce_recovery_bison b
      WHERE b.run_id = $1 AND b.outcome = 'reset' AND b.undone_at IS NULL
        AND (NOT $2::boolean OR EXISTS (SELECT 1 FROM bounce_recovery o WHERE o.email = b.email AND o.address_class = 'out'))
      ORDER BY b.id`,
    [ofRunId, onlyOut]
  );
  return rows;
}

/**
 * Takes a reset run back: each contact it changed that still reads
 * "unverified" (and is the same address) is set to "unsubscribed" and marked
 * undone; a contact whose status changed since is left alone and counted.
 */
export async function undoBison(pool, undoRunId, rows, { client, paceMs = 300, sleep = realSleep } = {}) {
  const counts = { undone: 0, changedSince: 0, gone: 0, failed: 0 };
  await Promise.all(
    [...byInstall(rows)].map(async ([dom, list]) => {
      for (const c of list) {
        const now = await client.lead(dom, c.bison_lead_id);
        const L = now.json?.data;
        if (now.status === 404) counts.gone++;
        else if (now.status !== 200 || !L) counts.failed++;
        else if (lower(L.status) !== RESET_TO || lower(L.email) !== lower(c.email)) counts.changedSince++;
        else {
          const patch = await client.setStatus(dom, c.bison_lead_id, UNDO_TO);
          const after = patch.status === 200 ? await statusAfter(client, dom, c.bison_lead_id, patch) : "";
          if (after === UNDO_TO) {
            await pool.query(`UPDATE bounce_recovery_bison SET undone_at = now(), undo_run_id = $2 WHERE id = $1 AND undone_at IS NULL`, [c.id, undoRunId]);
            counts.undone++;
          } else {
            counts.failed++;
          }
        }
        if (paceMs) await sleep(paceMs);
      }
    })
  );
  return counts;
}
