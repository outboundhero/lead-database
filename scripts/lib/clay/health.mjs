// The enrich-worker's free reads of Clay, for its heartbeat (info.clay): is
// CLAY_API_KEY set (never its value), which workspace the key belongs to
// (GET /me, read once at the start, and again at most every 15 minutes until
// it answers), and the workspace's data credits (GET /credits/balance, at most
// every 15 minutes, never on every heartbeat). Both reads are free. Only the
// workspace's id and name and the balances are kept: the key owner's email and
// name, which both answers carry, never leave the client.
//
// Nothing here spends or searches. A read that fails keeps what was read
// before and says why in plain words (info.clay.error); the next try is 15
// minutes later. The web app reads all of it from the heartbeat: it holds no
// Clay key itself.
//
// Plain JavaScript: the worker and the tests share it.

import { ClayError, clayFor } from "./client.mjs";

/** How often the credit balance is read, and /me tried again after it failed. */
export const CLAY_READ_EVERY_MS = 15 * 60_000;

/** A failed read in plain words, with no key in it (a ClayError's words never hold one). */
function why(e) {
  if (e instanceof ClayError) return e.message;
  return "Clay could not be read (an unexpected error).";
}

/**
 * The worker's Clay health: tick() makes the free reads when they are due
 * (never throws); info() is what the heartbeat carries.
 *
 * @param {{ env?: Record<string, string | undefined>, clientFor?: typeof clayFor, now?: () => number,
 *           shouldStop?: () => boolean }} [opts]
 */
export function createClayHealth({ env = process.env, clientFor = clayFor, now = Date.now, shouldStop = () => false } = {}) {
  const hasKey = typeof env.CLAY_API_KEY === "string" && env.CLAY_API_KEY.trim() !== "";
  const st = {
    /** @type {{ id: string, name: string | null } | null} */
    workspace: null,
    workspaceReadAt: /** @type {string | null} */ (null),
    meTried: Number.NEGATIVE_INFINITY,
    /** @type {{ balance: number, action_balance: number | null, user_limit: number | null, user_balance: number | null } | null} */
    credits: null,
    creditsReadAt: /** @type {string | null} */ (null),
    creditsTried: Number.NEGATIVE_INFINITY,
    /** @type {string | null} */
    error: null,
    /** @type {any} */
    client: null,
  };

  async function tick() {
    if (!hasKey) return;
    try {
      const got = clientFor("live", { env, shouldStop });
      if (!got.client) {
        st.error = got.why ?? "No Clay client";
        return;
      }
      st.client = got.client;
      const t = now();
      if (!st.workspace && t - st.meTried >= CLAY_READ_EVERY_MS) {
        st.meTried = t;
        try {
          const me = await got.client.me({ stop: shouldStop });
          st.workspace = { id: me.workspaceId, name: me.workspaceName };
          st.workspaceReadAt = new Date(now()).toISOString();
          st.error = null;
        } catch (e) {
          st.error = why(e);
        }
      }
      if (shouldStop()) return;
      if (t - st.creditsTried >= CLAY_READ_EVERY_MS) {
        st.creditsTried = t;
        try {
          const c = await got.client.credits({ stop: shouldStop });
          st.credits = { balance: c.balance, action_balance: c.actionBalance, user_limit: c.userLimit, user_balance: c.userBalance };
          st.creditsReadAt = new Date(now()).toISOString();
          if (st.workspace) st.error = null;
        } catch (e) {
          st.error = why(e);
        }
      }
    } catch (e) {
      st.error = why(e);
    }
  }

  /** What the heartbeat carries (info.clay): no key, no email, no name of a person. */
  function info() {
    const s = st.client?.stats ?? null;
    return {
      key: hasKey,
      demo: env.CLAY_DEMO === "1",
      workspace: st.workspace ? { ...st.workspace } : null,
      workspace_read_at: st.workspaceReadAt,
      credits: st.credits ? { ...st.credits, read_at: st.creditsReadAt } : null,
      error: st.error,
      calls: s ? { calls: s.calls, rate_limited: s.rate_limited, waited_ms: s.waited_ms, gave_up: s.gave_up } : null,
    };
  }

  return { tick, info };
}
