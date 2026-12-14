// The push_options.source labels of the 50K cap's push batches, and the
// sources that push only new leads. Plain JavaScript with no imports (as
// bounce-recovery-source.mjs), so the web app's push route can read it without
// pulling in a script's database code.

/** The swap's batches: the new leads it puts into the room it made (scripts/campaign-cap-trim.mjs --swap). */
export const SWAP_SOURCE = "swap";
/** The refill's batches (scripts/campaign-refill.mjs), and the swap undo's put-backs. */
export const REFILL_SOURCE = "refill";
/** ReplyRouter's hard-reset import (written by ReplyRouter, already complete, never claimed by our worker). */
export const RR_HARD_RESET_SOURCE = "reply-router-hard-reset";

/**
 * Batch sources whose every lead is new: promotion's automatic push ("promote",
 * scripts/lib/enrich/promote-push.mjs PROMOTE_PUSH_SOURCE; the client runs'
 * push of AI Ark pull leads uses it too, with push_options.client_run) and the
 * swap's own batches. A lead held at the cap in one of these is a new lead
 * even when its item carries no A3 mark (pushed before migration 152), or a
 * mark the 30-day clock turned to "reused" when it was pushed again.
 */
export const NEW_LEAD_SOURCES = Object.freeze(["promote", SWAP_SOURCE]);
