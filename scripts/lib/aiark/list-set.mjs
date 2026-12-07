// Rolling exclusion lists for the AI Ark tab's runs: the plan, worked out from
// counts alone (no database, no AI Ark), so it can be checked on its own.
//
// Why. A run asks AI Ark to leave out the newest 100,000 people the registry
// holds (aiark_people), through lists: at most 10 lists of 10,000 a request,
// 50 new lists a day, each gone after 24 hours. The lists used to be made
// again, all of them, whenever a job had bought anyone, so once the registry
// held 90,000 people every job cost 10 of the day's lists and about four jobs
// a day could run (2026-12-07: a pull stopped after 21,888 of 29,199 people,
// with 40 lists made for 4 jobs). Now the lists are kept, and the people a job
// bought cost one new list, sometimes two.
//
// How. The lists are "slots": one AI Ark list each, holding one or more
// "parts". A part is a stretch of the registry in key order (pulled_at,
// person_id): everyone after `lo` (null: from the very first) up to and
// including `hi`. The parts of all the slots tile one unbroken stretch, so a
// person registered inside it later is counted in exactly one part, and a
// person registered after it is new ("fresh").
//
// Before a job, every part is counted again. People past the newest 100,000
// come off the oldest parts; the new people go where there is room, first into
// a slot being made again anyway, then into the one slot that takes them all;
// only the slots whose people changed are made again. What the lists leave out
// is exactly what making them all again would: the newest 100,000 (or everyone,
// below that).

/**
 * The plan for a run's lists before a job.
 *
 * @param {object} s
 * @param {Array<{ made: number }>} s.slots  each slot's list, and when it was made (ms)
 * @param {Array<{ slot: number, n: number, now: number, rank: number }>} s.parts
 *   each part: its slot, the people its list was made with (n), the people the
 *   registry holds in it now (now), and its place in key order (0 = oldest)
 * @param {number} s.fresh  people registered after the newest part
 * @param {number} s.below  people at or before the oldest part's start
 * @param {number} s.held   people the registry holds (the tab's)
 * @param {number} s.want   people to leave out: min(held, 100,000)
 * @param {number} s.cap    people a list takes (10,000)
 * @param {number} s.maxSlots  lists a request takes (10)
 * @param {number} s.now
 * @param {number} s.refreshMs  a list this old is made again when the budget allows
 * @param {number} s.lifeMs     a list this old is gone
 * @returns {{ scratch: string } | {
 *   scratch: null, drop: number, trimmed: number | null, gone: number[], newest: number | null,
 *   pieces: Array<{ slot: number | null, size: number }>, merge: boolean,
 *   slots: Array<{ slot: number | null, action: "keep" | "make" | "refresh" | "remove", parts: number[], pieces: number[] }>,
 *   make: number, refresh: number
 * }}
 *   scratch: why the lists must be made from the start instead (rare: the
 *   registry changed under them). Otherwise: `drop` people come off the oldest
 *   parts (those in `gone` whole; `trimmed` keeps only its newer people); the
 *   new people, oldest first, are cut into `pieces`, each for a slot (null: a
 *   new one), and with `merge` the first joins the newest part (`newest`, the
 *   newest part kept); `slots` says what happens to each slot, new ones last.
 *   `make` lists must be made for the right people to be left out; `refresh`
 *   more are due by age and made only if the day's budget allows.
 */
export function planLists({ slots, parts, fresh, below, held, want, cap, maxSlots, now, refreshMs, lifeMs }) {
  const size = slots.map(() => 0);
  for (const p of parts) size[p.slot] += p.now;
  if (size.some((n) => n > cap)) return { scratch: "a list would hold more people than AI Ark takes" };
  const covered = parts.reduce((t, p) => t + p.now, 0);
  if (below + covered + fresh !== held) return { scratch: "the lists no longer line up with the people held" };
  const total = covered + fresh;
  if (total < want) return { scratch: "the lists hold fewer people than they should" };

  // The oldest people past the newest `want` come off the oldest parts.
  const order = parts.map((_, i) => i).sort((a, b) => parts[a].rank - parts[b].rank);
  const keep = parts.map((p) => p.now);
  const gone = new Set();
  const changed = new Set(); // slots whose people change
  const drop = total - want;
  let rest = drop;
  let trimmed = null;
  for (const i of order) {
    if (!rest) break;
    const take = Math.min(rest, keep[i]);
    keep[i] -= take;
    rest -= take;
    if (take) changed.add(parts[i].slot);
    if (keep[i] === 0) gone.add(i);
    else trimmed = i;
  }
  if (rest) return { scratch: "more new people than the lists can hold" };
  // Someone registered inside a part since its list was made (or gone from it): its slot is made again.
  for (const p of parts) if (p.now !== p.n) changed.add(p.slot);

  const alive = (k) => now - slots[k].made < lifeMs;
  const stale = (k) => now - slots[k].made >= refreshMs;
  const kept = slots.map(() => []);
  const left = slots.map(() => 0);
  for (const i of order) {
    if (gone.has(i)) continue;
    kept[parts[i].slot].push(i);
    left[parts[i].slot] += keep[i];
  }
  const newest = [...order].reverse().find((i) => !gone.has(i)) ?? null;
  const newestSlot = newest === null ? null : parts[newest].slot;

  // Room for the new people. A slot being made anyway (its people changed, its
  // list is gone or due a refresh) costs nothing more; any other slot costs a
  // list, as does a new one. A slot left with nobody is dropped.
  const inUse = slots.map((_, k) => k).filter((k) => left[k] > 0);
  const options = inUse
    .filter((k) => left[k] < cap)
    .map((k) => ({ slot: k, room: cap - left[k], cost: changed.has(k) || !alive(k) || stale(k) ? 0 : 1, newest: k === newestSlot }));
  for (let j = inUse.length; j < maxSlots; j++) options.push({ slot: null, room: cap, cost: 1, newest: false });

  const pieces = [];
  if (fresh > 0) {
    // One slot that takes them all when there is one: the cheapest, the newest
    // part's own (they join it), then the tightest fit, an old slot before a new one.
    const fits = options
      .filter((o) => o.room >= fresh)
      .sort((a, b) => a.cost - b.cost || Number(b.newest) - Number(a.newest) || a.room - b.room || Number(a.slot === null) - Number(b.slot === null));
    if (fits.length) {
      pieces.push({ slot: fits[0].slot, size: fresh });
    } else {
      const used = [];
      let open = fresh;
      for (const o of [...options].sort((a, b) => a.cost - b.cost || Number(b.newest) - Number(a.newest) || b.room - a.room)) {
        if (!open) break;
        const n = Math.min(o.room, open);
        used.push({ slot: o.slot, n, newest: o.newest });
        open -= n;
      }
      if (open) return { scratch: "more new people than the lists can hold" };
      // The newest part's slot, if it takes any, takes the oldest of them: they join that part.
      used.sort((a, b) => Number(b.newest) - Number(a.newest));
      for (const u of used) pieces.push({ slot: u.slot, size: u.n });
    }
  }
  const merge = pieces.length > 0 && newestSlot !== null && pieces[0].slot === newestSlot;

  const out = [];
  for (let k = 0; k < slots.length; k++) {
    const mine = pieces.map((p, j) => (p.slot === k ? j : -1)).filter((j) => j >= 0);
    if (left[k] === 0 && !mine.length) {
      out.push({ slot: k, action: "remove", parts: [], pieces: [] });
      continue;
    }
    const action = changed.has(k) || mine.length || !alive(k) ? "make" : stale(k) ? "refresh" : "keep";
    out.push({ slot: k, action, parts: kept[k], pieces: mine });
  }
  pieces.forEach((p, j) => {
    if (p.slot === null) out.push({ slot: null, action: "make", parts: [], pieces: [j] });
  });
  return {
    scratch: null,
    drop,
    trimmed,
    gone: [...gone],
    newest,
    pieces,
    merge,
    slots: out,
    make: out.filter((a) => a.action === "make").length,
    refresh: out.filter((a) => a.action === "refresh").length,
  };
}
