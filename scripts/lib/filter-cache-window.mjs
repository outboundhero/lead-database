// The filter-cache refresh's daily window (scripts/refresh-filter-cache.mjs).
//
// The refresh reads all of leads. It used to run at whichever 6-hourly
// client-sync firing found the cache over 20 h old, so a failed refresh was
// retried at every firing, each spending its timeout reading before it rolled
// back (2026-12-18). It now runs only in a 3-hour window that holds exactly
// one firing of `0 */6 * * *`: the 06:00 UTC one by default, a quiet hour for
// the database. A failed refresh waits for the next day's window. --force runs
// it at any hour.
//
// FILTER_CACHE_HOUR_UTC (0-23, a whole hour) moves the window; anything else
// falls back to 06.

export const DEFAULT_HOUR_UTC = 6;
export const WINDOW_HOURS = 3;

/**
 * Whether `now` is in the refresh window. Pure.
 * @param {Date} [now]
 * @param {string | undefined} [hourSetting] FILTER_CACHE_HOUR_UTC
 * @returns {{ open: boolean, hour: number, text: string }}
 */
export function refreshWindow(now = new Date(), hourSetting = process.env.FILTER_CACHE_HOUR_UTC) {
  const raw = String(hourSetting ?? "").trim();
  const n = /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
  const hour = Number.isInteger(n) && n >= 0 && n <= 23 ? n : DEFAULT_HOUR_UTC;
  const since = (now.getUTCHours() - hour + 24) % 24;
  const open = since < WINDOW_HOURS;
  const hh = (h) => String(h % 24).padStart(2, "0");
  return { open, hour, text: `the refresh window is ${hh(hour)}:00-${hh(hour + WINDOW_HOURS)}:00 UTC` };
}
