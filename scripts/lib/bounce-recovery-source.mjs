// The label of the bounce-recovery put-back's push batches
// (scripts/bounce-recovery-repush.mjs). Plain JavaScript with no imports, so
// the web app's routes can read it without pulling in a script's database
// code.

/**
 * push_options.source of the put-back's push batches. The refill's held-lead
 * pick (scripts/lib/campaign-refill.mjs HELD_SQL), the Exports page's Retry
 * (src/app/api/bison/push-batches/retry/route.ts) and the push route's
 * 24-hour guard (src/app/api/bison/push-batch/route.ts) leave them out.
 */
export const REPUSH_SOURCE = "bounce_recovery";
