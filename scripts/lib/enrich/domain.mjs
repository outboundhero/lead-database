// A website or address reduced to its bare domain (Clay's "Normalize a Domain",
// type "bare"). Its own module so the Clay actions (actions.mjs), the company
// actions (company-actions.mjs) and the AI Ark client can share it without
// importing each other. actions.mjs re-exports it. Also why a company domain
// can't be searched by the by-name email finders (companyDomainProblem).

import { parse } from "tldts";

const text = (v) => (v == null ? "" : String(v).trim());

/** "https://www.Example.com/about?x" -> "example.com"; anything without a domain -> null. */
export function bareDomain(input) {
  let s = text(input).toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.replace(/^[^/@]*@/, "");
  s = s.split(/[/?#\s]/)[0];
  s = s.replace(/:\d+$/, "").replace(/\.+$/, "");
  s = s.replace(/^www\d?\./, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null;
}

/** What companyDomainProblem answers. */
export const DOMAIN_PROBLEMS = Object.freeze({
  ip: "an IP address",
  linkPage: "a link page or short link",
});

/** Link pages and short links (registrable domains): nobody's mailbox is there. */
const LINK_PAGES = new Set([
  "linktr.ee", "linktree.com", "bit.ly", "beacons.ai", "lnk.bio", "bio.link", "hoo.be", "msha.ke", "flow.page",
  "carrd.co", "tinyurl.com", "goo.gl", "g.page", "ow.ly", "t.co", "taplink.cc", "solo.to", "about.me",
]);

/**
 * Why a company domain can't work for a search by name and domain, or null
 * when it may (2026-12-11): Findymail and Prospeo by name were sent IP
 * addresses, link pages and short links, which found nothing (14 days to
 * 12-10: 35 and 5 calls, 0 finds). Only those two are held back, as agreed on
 * 12-11: a made-up ending (".c0m") or a free-mail host is sent as before. Read
 * as a host with tldts (the public suffix list): case, "www." and "http(s)://"
 * don't matter. Empty, or nothing read as a host, is null: those go on as before.
 *
 * @param {unknown} domain
 * @returns {string | null}  one of DOMAIN_PROBLEMS
 */
export function companyDomainProblem(domain) {
  const s = text(domain);
  if (!s) return null;
  const p = parse(s);
  if (p.isIp) return DOMAIN_PROBLEMS.ip;
  if (p.domain && LINK_PAGES.has(p.domain)) return DOMAIN_PROBLEMS.linkPage;
  return null;
}
