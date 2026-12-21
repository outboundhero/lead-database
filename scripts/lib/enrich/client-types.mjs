// The client types the question steps are not written for (2026-12-21, Spencer's "cleaning-only Question AI"):
// client_tags.client_type, synced from the onboarding sheet. A client of one of these types is promoted without a
// question while the personalisation list does not cover it (promote.mjs questionRequired: with personalisation
// enabled and the client on its list, its question steps run, so promotion waits for its question as for any other
// client), and the new-client sweep never puts it on the personalisation list by itself (new-client-lists.mjs), so the
// shared cleaning question text is never written for it. Every other type, a misspelt one and no type at all are
// treated as cleaning (fail closed): a new type gets questions and needs one until it is added here.
//
// Only client_type counts here, never the tag. isOsClient (scripts/lib/questions/names.mjs) also counts a tag ending
// "-OS" (the sharing setting's isolated_tag_suffixes) as an OS client, for the export popup's question variable; this
// rule does not, so a client typed Cleaning whose tag ends "-OS" still needs a question and joins personalisation.
//
// Plain JavaScript with JSDoc and no imports, for the worker, the web (the fit panel and the settings sheet build their
// sentences from QUESTION_EXEMPT_CLIENT_TYPES, in the browser too) and the tests.

/** The exempt types as the onboarding sheet writes them. */
export const QUESTION_EXEMPT_CLIENT_TYPES = Object.freeze(["Non-Cleaning", "OS"]);

/** A type as the test compares it: letters only, lower case ("Non-Cleaning", "non cleaning" and "NonCleaning" are one). */
const typeKey = (/** @type {string} */ t) => t.toLowerCase().replace(/[^a-z]/g, "");
const EXEMPT = new Set(QUESTION_EXEMPT_CLIENT_TYPES.map(typeKey));

/**
 * Is this client type one the question steps are not written for (QUESTION_EXEMPT_CLIENT_TYPES, in any case, spacing
 * or hyphenation)? False for a cleaning type, no type (null, blank, not text) and any other or misspelt type. The type
 * alone: a tag ending "-OS" makes no difference here (unlike isOsClient in scripts/lib/questions/names.mjs).
 *
 * @param {unknown} clientType  client_tags.client_type
 * @returns {boolean}
 */
export function questionExemptType(clientType) {
  return typeof clientType === "string" && EXEMPT.has(typeKey(clientType));
}
