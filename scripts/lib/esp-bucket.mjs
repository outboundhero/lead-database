// ESP → routing bucket (client req #9). Shared by the push-worker and the
// campaign-remediation tooling so both route identically.
//
//   outlook — Microsoft / Outlook / Office 365 mailboxes
//   seg     — recognized security email gateways (filtering appliances in
//             front of the real mailbox)
//   default — Google, Zoho, custom mail servers, unknown: everything else
//
// The leads.esp column currently holds: Barracuda, Custom, Google,
// Microsoft / Outlook, Mimecast, Proofpoint, Zoho — but match generously so
// future enrichment values route correctly without a code change.

// Exported so the refill (scripts/lib/campaign-refill.mjs) builds its SQL
// bucket test from the same lists.
export const SEG_PATTERNS = Object.freeze([
  "mimecast", "proofpoint", "barracuda", "ironscales", "abnormal", "avanan",
  "sophos", "trend micro", "trendmicro", "cisco", "ironport", "messagelabs",
  "symantec", "broadcom", "fortinet", "fortimail", "trustwave", "mxlogic",
  "mx layer", "spamtitan", "mailguard", "perception point", "agari", "area 1",
  "greathorn", "zerospam", "libraesva", "hornetsecurity", "retarus", "vipre",
]);

/** An ESP value that is Microsoft's; checked before the gateways. */
export const OUTLOOK_RE = /microsoft|outlook|office\s*365|o365|exchange/;

export function espBucket(esp) {
  const v = String(esp ?? "").toLowerCase();
  if (OUTLOOK_RE.test(v)) return "outlook";
  if (SEG_PATTERNS.some((s) => v.includes(s))) return "seg";
  return "default";
}

// Campaign-name → suggested bucket, for pre-filling routing UIs
// ("CWSJ-OS: SEGs (Cleaning Client)" -> seg).
export function suggestBucketFromName(name) {
  const n = String(name ?? "").toLowerCase();
  if (/\bseg s?\b|\bsegs?\b|gateway/.test(n)) return "seg";
  if (/outlook|microsoft|o365/.test(n)) return "outlook";
  // "Gmail + Others" is the OLDER naming for the default bucket and was being
  // missed entirely: across all four installs it left 165 of 1,158 main
  // campaigns unlabelled (measured 2026-08-26). Adding it drops that to 34,
  // and those 34 are genuinely bespoke campaigns with no ESP split
  // ("JMCC: Golf Tournament Ask", "SSP: Deans") which correctly get none.
  if (/google|gmail|custom|gsuite|workspace/.test(n)) return "default";
  return null;
}
