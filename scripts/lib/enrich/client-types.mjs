// The client types the question steps are not written for (2026-12-21, Spencer's "cleaning-only Question AI"):
// client_tags.client_type, synced from the onboarding sheet. A client of one of these types is promoted without a
// question (promote.mjs questionRequired), and the new-client sweep never puts it on the personalisation list
// (new-client-lists.mjs), so the shared cleaning question text is never written for it. Every other type, a misspelt
// one and no type at all are treated as cleaning (fail closed): a new type gets questions and needs one until it is
// added here.
//
// Plain JavaScript with JSDoc, for the worker, the web and the tests.

/** The exempt types as the onboarding sheet writes them. */
export const QUESTION_EXEMPT_CLIENT_TYPES = Object.freeze(["Non-Cleaning", "OS"]);

/** A type as the test compares it: letters only, lower case ("Non-Cleaning", "non cleaning" and "NonCleaning" are one). */
const typeKey = (/** @type {string} */ t) => t.toLowerCase().replace(/[^a-z]/g, "");
const EXEMPT = new Set(QUESTION_EXEMPT_CLIENT_TYPES.map(typeKey));

/**
 * Is this client type one the question steps are not written for (QUESTION_EXEMPT_CLIENT_TYPES, in any case, spacing
 * or hyphenation)? False for a cleaning type, no type (null, blank, not text) and any other or misspelt type.
 *
 * @param {unknown} clientType  client_tags.client_type
 * @returns {boolean}
 */
export function questionExemptType(clientType) {
  return typeof clientType === "string" && EXEMPT.has(typeKey(clientType));
}
