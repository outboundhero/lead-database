// Text Postgres refuses inside jsonb, made safe before the worker saves it
// (2026-12-11). On 12-07 and 12-10 a row's save failed on a NUL character
// ("unsupported Unicode escape sequence": a web page's text in a run record)
// or on half of a UTF-16 surrogate pair ("invalid input syntax for type json":
// a pair cut in two, or sent alone), so the row was tried again and parked
// after 3 tries. As src/lib/enrich/gmaps.ts wellFormed() does for the intake:
// a lone half becomes U+FFFD, then every NUL is dropped. Every other character,
// and the value's shape, stay as they are.

/** A string as jsonb takes it. */
export function jsonbText(s) {
  return s.isWellFormed() && !s.includes("\u0000") ? s : s.toWellFormed().replace(/\u0000/g, "");
}

/**
 * A plain object from any realm: its prototype is null or a realm's root
 * Object.prototype, whose own prototype is null (2026-12-11). Formulas run in
 * a node:vm context of their own (formula.mjs), so an object one builds, or
 * one its JSON.parse gives, has that context's Object.prototype, not this one's.
 */
function plain(v) {
  const p = Object.getPrototypeOf(v);
  return p === null || Object.getPrototypeOf(p) === null;
}

/**
 * Every string in a value, object keys too, as jsonb takes it. Arrays and
 * plain objects (a formula's too) are copied; anything else (a number, a
 * boolean, null, a Date, a class instance) is kept as it is, for
 * JSON.stringify to write as before.
 *
 * @param {any} v
 * @returns {any}
 */
export function jsonbSafe(v) {
  if (typeof v === "string") return jsonbText(v);
  if (Array.isArray(v)) return v.map(jsonbSafe);
  if (v !== null && typeof v === "object" && plain(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [jsonbText(k), jsonbSafe(x)]));
  }
  return v;
}
