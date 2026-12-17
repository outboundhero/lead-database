// A website or address reduced to its bare domain (Clay's "Normalize a Domain",
// type "bare"). Its own module so the Clay actions (actions.mjs), the company
// actions (company-actions.mjs) and the AI Ark client can share it without
// importing each other. actions.mjs re-exports it. Also why a company domain
// can't be searched by the by-name email finders (companyDomainProblem).
//
// The lists of hosts that are never a business's own website live here too
// (C6/C7, migration 164): the directories (DIRECTORY_BLOCKLIST, still
// exported by company-template.mjs), the website builders and the host check
// run 2 sends Clay (WEBSITE_BUILDERS and hostProblem, still exported by
// ../clay/companies.mjs) and the link pages. The company key
// (company-key.mjs) reads them, and it must stay a leaf: this module imports
// only tldts.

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
export const LINK_PAGES = Object.freeze([
  "linktr.ee", "linktree.com", "bit.ly", "beacons.ai", "lnk.bio", "bio.link", "hoo.be", "msha.ke", "flow.page",
  "carrd.co", "tinyurl.com", "goo.gl", "g.page", "ow.ly", "t.co", "taplink.cc", "solo.to", "about.me",
]);
const LINK_PAGE_SET = new Set(LINK_PAGES);

/**
 * Sites that are never a business's own website: directories, review and
 * booking sites, social media, marketplaces, map listings, link pages. A
 * website on one of these (or a page under it) counts as no website.
 * (Moved here from company-template.mjs, which still exports it.)
 */
export const DIRECTORY_BLOCKLIST = [
  "facebook.com", "instagram.com", "twitter.com", "x.com", "linkedin.com", "youtube.com", "tiktok.com", "pinterest.com",
  "linktr.ee", "beacons.ai", "bit.ly", "goo.gl", "google.com", "business.site", "maps.apple.com", "mapquest.com",
  "yelp.com", "yellowpages.com", "yp.com", "bbb.org", "manta.com", "bizapedia.com", "opencorporates.com",
  "chamberofcommerce.com", "zoominfo.com", "apollo.io", "crunchbase.com", "dnb.com", "clearbit.com",
  "angi.com", "angieslist.com", "homeadvisor.com", "thumbtack.com", "houzz.com", "nextdoor.com", "porch.com",
  "tripadvisor.com", "opentable.com", "zagat.com", "restaurantguru.com", "menupages.com", "doordash.com", "ubereats.com",
  "grubhub.com", "healthgrades.com", "zocdoc.com", "webmd.com", "vitals.com", "ratemds.com", "realself.com",
  "opencare.com", "vagaro.com", "booksy.com", "mindbodyonline.com", "squareup.com", "square.site", "upwork.com",
  "fiverr.com", "indeed.com", "glassdoor.com", "amazon.com", "ebay.com", "etsy.com", "walmart.com", "apple.com",
  "microsoft.com", "outlook.com", "gmail.com", "wikipedia.org", "usnews.com", "forbes.com", "nerdwallet.com",
  "loopnet.com", "apartments.com", "zillow.com", "realtor.com", "churchfinder.com", "find-a-church.com",
];

/**
 * Website builders and other shared hosts, by registrable domain: a site
 * there is the platform's, never the business's own domain (fix 1: the
 * generic hosts of the design's q13.sql, beside DIRECTORY_BLOCKLIST and the
 * link pages of companyDomainProblem). (Moved here from ../clay/companies.mjs,
 * which still exports it.)
 */
export const WEBSITE_BUILDERS = Object.freeze([
  "wixsite.com", "wix.com", "squarespace.com", "godaddysites.com", "weebly.com", "wordpress.com", "blogspot.com",
  "myshopify.com", "webflow.io", "ueniweb.com", "site123.me", "jimdosite.com", "business.site", "square.site", "carrd.co",
  "g.page", "fb.com",
]);
const DIRECTORIES = new Set(DIRECTORY_BLOCKLIST);
const BUILDERS = new Set(WEBSITE_BUILDERS);

/**
 * Is the host, or one of its parent domains, on the list?
 *
 * @param {string} host
 * @param {{ has: (s: string) => boolean }} list  a Set (or anything with has())
 */
export function onList(host, list) {
  for (let h = host; h; h = h.includes(".") ? h.slice(h.indexOf(".") + 1) : "") {
    if (list.has(h)) return true;
  }
  return false;
}

/**
 * Why a company's host can't be sent to Clay's company filter, or null when
 * it can: not_a_domain (nothing the public suffix list reads as a domain), ip,
 * directory (DIRECTORY_BLOCKLIST, or a page under it), builder
 * (WEBSITE_BUILDERS), link_page (companyDomainProblem), or subdomain (its
 * registrable domain is not the host: agents.example-brand.com).
 * (Moved here from ../clay/companies.mjs, which still exports it.)
 *
 * @param {unknown} host  a bare domain (enrich_companies.domain)
 * @returns {"not_a_domain" | "ip" | "directory" | "builder" | "link_page" | "subdomain" | null}
 */
export function hostProblem(host) {
  const h = typeof host === "string" ? host.trim().toLowerCase() : "";
  if (!h) return "not_a_domain";
  const p = parse(h);
  if (p.isIp) return "ip";
  if (!p.domain) return "not_a_domain";
  if (onList(h, DIRECTORIES) || DIRECTORIES.has(p.domain)) return "directory";
  if (onList(h, BUILDERS) || BUILDERS.has(p.domain)) return "builder";
  if (companyDomainProblem(h)) return "link_page";
  if (p.domain !== h) return "subdomain";
  return null;
}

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
  if (p.domain && LINK_PAGE_SET.has(p.domain)) return DOMAIN_PROBLEMS.linkPage;
  return null;
}
