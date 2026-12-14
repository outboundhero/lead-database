// The values Clay's search accepts, pinned from its query reference (GET
// /search/query-mode/reference, read 2026-12-14 through the CLI; the copy kept
// with the plan). The query builder (./query.mjs) checks every value against
// these before a query is sent, so Clay never refuses one for a value it does
// not know (a refused query is free, but it ends the pull with a 400). An
// enum field takes only =, !=, in and not_in, and only these exact strings.
//
//   industry            company industry (LinkedIn's 2022 list, 457 names): companies
//                       `industry`, people `company.industry`
//   company_size        company size buckets: `company_size`
//   company_type        company types: `company_type`
//   seniority           an experience's seniority (people: inside `experiences.any(...)`)
//   country_name        an office's country (companies: `locations.any(country_name ...)`)
//   location_country    a person's own country (people: `location_country`)
//
// How our lists become these values (the client's Clay lists are stored in AI
// Ark's shape, clay-lists.mjs): an AI Ark industry (lower case) is Clay's name
// matched ignoring case and "&" (clayIndustriesFor), together with every
// LinkedIn name of the same industry Clay also lists (industries.mjs
// LINKEDIN_RENAMES: Clay's "Janitorial Services" is AI Ark's "janitorial
// service"); a size band is Clay's buckets when its ends fall on bucket edges,
// else an employee count range (sizeParts). A value Clay does not list is not
// sent, and the plan says why.
//
// Plain JavaScript: the worker, the routes and the tests share it.

import { keyOf, LINKEDIN_RENAMES } from "../aiark/industries.mjs";

/** Clay's company industries (the reference's `industry` values), in its order. */
export const CLAY_INDUSTRIES = Object.freeze([
// industry: 457
  "Abrasives and Nonmetallic Minerals Manufacturing", "Accessible Architecture and Design", "Accommodation Services",
  "Accounting", "Administration of Justice", "Administrative and Support Services", "Advertising Services",
  "Agricultural Chemical Manufacturing", "Agriculture, Construction, Mining Machinery Manufacturing",
  "Air, Water, and Waste Program Management", "Airlines and Aviation", "Alternative Dispute Resolution",
  "Alternative Medicine", "Ambulance Services", "Amusement Parks and Arcades", "Animal Feed Manufacturing",
  "Animation", "Animation and Post-production", "Apparel Manufacturing", "Apparel and Fashion",
  "Appliances, Electrical, and Electronics Manufacturing", "Architectural and Structural Metal Manufacturing",
  "Architecture and Planning", "Armed Forces", "Artists and Writers", "Arts and Crafts",
  "Audio and Video Equipment Manufacturing", "Automation Machinery Manufacturing", "Automotive",
  "Aviation & Aerospace", "Aviation and Aerospace Component Manufacturing", "Baked Goods Manufacturing", "Banking",
  "Bars, Taverns, and Nightclubs", "Bed-and-Breakfasts, Hostels, Homestays", "Beverage Manufacturing",
  "Biomass Electric Power Generation", "Biotechnology", "Biotechnology Research", "Blockchain Services", "Blogs",
  "Boilers, Tanks, and Shipping Container Manufacturing", "Book Publishing", "Book and Periodical Publishing",
  "Breweries", "Broadcast Media Production and Distribution", "Building Construction",
  "Building Equipment Contractors", "Building Finishing Contractors", "Building Materials",
  "Building Structure and Exterior Contractors", "Business Consulting and Services", "Business Content",
  "Business Intelligence Platforms", "Business Supplies and Equipment", "Capital Markets", "Caterers",
  "Chemical Manufacturing", "Chemical Raw Materials Manufacturing", "Child Day Care Services", "Chiropractors",
  "Civic and Social Organizations", "Civil Engineering", "Claims Adjusting, Actuarial Services",
  "Clay and Refractory Products Manufacturing", "Climate Data and Analytics",
  "Climate Technology Product Manufacturing", "Coal Mining", "Collection Agencies", "Commercial Real Estate",
  "Commercial and Industrial Equipment Rental", "Commercial and Industrial Machinery Maintenance",
  "Commercial and Service Industry Machinery Manufacturing", "Communications Equipment Manufacturing",
  "Community Development and Urban Planning", "Community Services", "Computer Games", "Computer Hardware",
  "Computer Hardware Manufacturing", "Computer Networking", "Computer Networking Products",
  "Computer and Network Security", "Computers and Electronics Manufacturing", "Conservation Programs", "Construction",
  "Construction Hardware Manufacturing", "Consumer Electronics", "Consumer Goods", "Consumer Goods Rental",
  "Consumer Services", "Cosmetics", "Cosmetology and Barber Schools", "Courts of Law", "Credit Intermediation",
  "Dairy", "Dairy Product Manufacturing", "Dance Companies", "Data Infrastructure and Analytics",
  "Data Security Software Products", "Defense & Space", "Defense and Space Manufacturing", "Dentists", "Design",
  "Design Services", "Desktop Computing Software Products", "Digital Accessibility Services", "Distilleries",
  "E-Learning", "E-Learning Providers", "Economic Programs", "Education", "Education Administration Programs",
  "Education Management", "Electric Lighting Equipment Manufacturing", "Electric Power Generation",
  "Electric Power Transmission, Control, and Distribution", "Electrical Equipment Manufacturing",
  "Electronic and Precision Equipment Maintenance", "Embedded Software Products", "Emergency and Relief Services",
  "Engineering Services", "Engines and Power Transmission Equipment Manufacturing", "Entertainment",
  "Entertainment Providers", "Environmental Quality Programs", "Environmental Services", "Equipment Rental Services",
  "Events Services", "Executive Offices", "Executive Search Services", "Fabricated Metal Products",
  "Facilities Services", "Farming, Ranching, Forestry", "Farming", "Fashion Accessories Manufacturing",
  "Financial Services", "Fine Art", "Fine Arts Schools", "Fire Protection", "Fisheries", "Flight Training",
  "Food & Beverages", "Food and Beverage Manufacturing", "Food and Beverage Retail", "Food and Beverage Services",
  "Food Production", "Footwear Manufacturing", "Forestry and Logging", "Freight and Package Transportation",
  "Fruit and Vegetable Preserves Manufacturing", "Fundraising", "Funds and Trusts", "Furniture",
  "Furniture and Home Furnishings Manufacturing", "Gambling Facilities and Casinos",
  "Geothermal Electric Power Generation", "Glass Product Manufacturing", "Glass, Ceramics and Concrete Manufacturing",
  "Golf Courses and Country Clubs", "Government Administration", "Government Relations",
  "Government Relations Services", "Graphic Design", "Ground Passenger Transportation",
  "HVAC and Refrigeration Equipment Manufacturing", "Health and Human Services", "Health, Wellness and Fitness",
  "Higher Education", "Highway, Street, and Bridge Construction", "Historical Sites", "Holding Companies",
  "Home Health Care Services", "Horticulture", "Hospitality", "Hospitals", "Hospitals and Health Care",
  "Hotels and Motels", "Household Appliance Manufacturing", "Household Services",
  "Household and Institutional Furniture Manufacturing", "Housing Programs", "Housing and Community Development",
  "Human Resources", "Human Resources Services", "Hydroelectric Power Generation", "IT Services and IT Consulting",
  "IT System Custom Software Development", "IT System Data Services", "IT System Design Services",
  "IT System Installation and Disposal", "IT System Operations and Maintenance", "IT System Testing and Evaluation",
  "IT System Training and Support", "Import and Export", "Individual and Family Services", "Industrial Automation",
  "Industrial Machinery Manufacturing", "Industry Associations", "Information Services",
  "Information Technology and Services", "Insurance", "Insurance Agencies and Brokerages", "Insurance Carriers",
  "Insurance and Employee Benefit Funds", "Interior Design", "International Affairs",
  "International Trade and Development", "Internet Marketplace Platforms", "Internet News", "Internet Publishing",
  "Investment Advice", "Investment Banking", "Investment Management", "Janitorial Services", "Landscaping Services",
  "Language Schools", "Laundry and Drycleaning Services", "Law Enforcement", "Law Practice",
  "Leasing Non-residential Real Estate", "Leasing Residential Real Estate", "Leather Product Manufacturing",
  "Legal Services", "Legislative Offices", "Leisure, Travel & Tourism", "Libraries", "Loan Brokers",
  "Luxury Goods and Jewelry", "Machinery Manufacturing", "Manufacturing", "Maritime", "Maritime Transportation",
  "Market Research", "Marketing Services", "Mattress and Blinds Manufacturing",
  "Measuring and Control Instrument Manufacturing", "Meat Products Manufacturing",
  "Mechanical or Industrial Engineering", "Media & Telecommunications", "Media Production", "Medical Devices",
  "Medical Equipment Manufacturing", "Medical Practices", "Medical and Diagnostic Laboratories", "Mental Health Care",
  "Metal Ore Mining", "Metal Treatments", "Metal Valve, Ball, and Roller Manufacturing",
  "Metalworking Machinery Manufacturing", "Military and International Affairs", "Mining",
  "Mobile Computing Software Products", "Mobile Food Services", "Mobile Gaming Apps", "Motor Vehicle Manufacturing",
  "Motor Vehicle Parts Manufacturing", "Movies and Sound Recording", "Movies, Videos and Sound", "Museums",
  "Museums, Historical Sites, and Zoos", "Music", "Musicians", "Nanotechnology Research", "Natural Gas Distribution",
  "Newspaper Publishing", "Non-profit Organization Management", "Non-profit Organizations",
  "Nonmetallic Mineral Mining", "Nonresidential Building Construction", "Nuclear Electric Power Generation",
  "Nursing Homes and Residential Care Facilities", "Office Administration",
  "Office Furniture and Fixtures Manufacturing", "Oil and Gas", "Oil, Gas, and Mining",
  "Online Audio and Video Media", "Online Media", "Online and Mail Order Retail", "Operations Consulting",
  "Optometrists", "Outpatient Care Centers", "Outsourcing and Offshoring Consulting", "Outsourcing/Offshoring",
  "Packaging and Containers", "Packaging and Containers Manufacturing", "Paint, Coating, and Adhesive Manufacturing",
  "Paper and Forest Product Manufacturing", "Paper and Forest Products", "Performing Arts",
  "Performing Arts and Spectator Sports", "Periodical Publishing", "Personal Care Product Manufacturing",
  "Personal Care Services", "Personal and Laundry Services", "Pet Services", "Pharmaceutical Manufacturing",
  "Philanthropic Fundraising Services", "Philanthropy", "Photography", "Physical, Occupational and Speech Therapists",
  "Physicians", "Plastics Manufacturing", "Plastics and Rubber Product Manufacturing", "Political Organizations",
  "Primary Metal Manufacturing", "Primary and Secondary Education", "Printing Services", "Professional Organizations",
  "Professional Services", "Professional Training and Coaching", "Program Development", "Public Assistance Programs",
  "Public Health", "Public Policy", "Public Policy Offices", "Public Relations and Communications Services",
  "Public Safety", "Radio and Television Broadcasting", "Rail Transportation", "Railroad Equipment Manufacturing",
  "Ranching", "Real Estate", "Real Estate Agents and Brokers", "Real Estate and Equipment Rental Services",
  "Recreational Facilities", "Religious Institutions", "Renewable Energy Equipment Manufacturing",
  "Renewable Energy Power Generation", "Renewable Energy Semiconductor Manufacturing", "Renewables & Environment",
  "Repair and Maintenance", "Research", "Research Services", "Residential Building Construction", "Restaurants",
  "Retail", "Retail Apparel and Fashion", "Retail Appliances, Electrical, and Electronic Equipment",
  "Retail Art Dealers", "Retail Art Supplies", "Retail Books and Printed News",
  "Retail Building Materials and Garden Equipment", "Retail Florists", "Retail Furniture and Home Furnishings",
  "Retail Gasoline", "Retail Groceries", "Retail Health and Personal Care Products",
  "Retail Luxury Goods and Jewelry", "Retail Motor Vehicles", "Retail Musical Instruments", "Retail Office Equipment",
  "Retail Office Supplies and Gifts", "Retail Pharmacies", "Retail Recyclable Materials & Used Merchandise",
  "Reupholstery and Furniture Repair", "Robotics Engineering", "Rubber Products Manufacturing",
  "Satellite Telecommunications", "School and Employee Bus Services", "Seafood Product Manufacturing",
  "Securities and Commodity Exchanges", "Security Guards and Patrol Services", "Security Systems Services",
  "Security and Investigations", "Semiconductor Manufacturing", "Semiconductors", "Services for Renewable Energy",
  "Services for the Elderly and Disabled", "Sheet Music Publishing", "Shipbuilding",
  "Shuttles and Special Needs Transportation Services", "Sightseeing Transportation",
  "Soap and Cleaning Product Manufacturing", "Social Networking Platforms", "Software Development",
  "Solar Electric Power Generation", "Sound Recording", "Space Research and Technology",
  "Specialty Trade Contractors", "Spectator Sports", "Sporting Goods", "Sporting Goods Manufacturing",
  "Sports Teams and Clubs", "Sports and Recreation Instruction", "Spring and Wire Product Manufacturing",
  "Staffing and Recruiting", "Steam and Air-Conditioning Supply", "Strategic Management Services",
  "Subdivision of Land", "Sugar and Confectionery Product Manufacturing", "Surveying and Mapping Services",
  "Taxi and Limousine Services", "Technical and Vocational Training", "Technology, Information and Internet",
  "Technology, Information and Media", "Telecommunications", "Telecommunications Carriers", "Telephone Call Centers",
  "Temporary Help Services", "Textile Manufacturing", "Theater Companies", "Think Tanks", "Tobacco",
  "Tobacco Manufacturing", "Translation and Localization", "Transportation Equipment Manufacturing",
  "Transportation Programs", "Transportation, Logistics, Supply Chain and Storage",
  "Transportation/Trucking/Railroad", "Travel Arrangements", "Truck Transportation", "Trusts and Estates",
  "Turned Products and Fastener Manufacturing", "Urban Transit Services", "Utilities", "Utilities Administration",
  "Utility System Construction", "Vehicle Repair and Maintenance", "Venture Capital and Private Equity Principals",
  "Veterinary", "Veterinary Services", "Vocational Rehabilitation Services", "Warehousing", "Warehousing and Storage",
  "Waste Collection", "Waste Treatment and Disposal", "Water Supply and Irrigation Systems",
  "Water, Waste, Steam, and Air Conditioning Services", "Wellness and Fitness Services", "Wholesale",
  "Wholesale Alcoholic Beverages", "Wholesale Apparel and Sewing Supplies",
  "Wholesale Appliances, Electrical, and Electronics", "Wholesale Building Materials",
  "Wholesale Chemical and Allied Products", "Wholesale Computer Equipment", "Wholesale Drugs and Sundries",
  "Wholesale Food and Beverage", "Wholesale Footwear", "Wholesale Furniture and Home Furnishings",
  "Wholesale Hardware, Plumbing, Heating Equipment", "Wholesale Import and Export",
  "Wholesale Luxury Goods and Jewelry", "Wholesale Machinery", "Wholesale Metals and Minerals",
  "Wholesale Motor Vehicles and Parts", "Wholesale Paper Products", "Wholesale Petroleum and Petroleum Products",
  "Wholesale Raw Farm Products", "Wholesale Recyclable Materials", "Wind Electric Power Generation",
  "Wine and Spirits", "Wineries", "Wireless Services", "Wood Product Manufacturing", "Writing and Editing",
  "Zoos and Botanical Gardens",
]);

/** An office's country (`country_name` in `locations.any(...)`), as Clay spells it. */
export const CLAY_COUNTRY_NAMES = Object.freeze([
  "Afghanistan", "Albania", "Algeria", "Andorra", "Angola", "Anguilla", "Antarctica", "Antigua and Barbuda",
  "Argentina", "Armenia", "Aruba", "Australia", "Austria", "Azerbaijan", "Bahamas", "Bahrain", "Bangladesh",
  "Barbados", "Belarus", "Belgium", "Belize", "Benin", "Bermuda", "Bhutan", "Bolivia",
  "Bonaire, Saint Eustatius and Saba ", "Bosnia and Herzegovina", "Botswana", "Brazil", "British Virgin Islands",
  "Brunei", "Bulgaria", "Burkina Faso", "Burundi", "Cambodia", "Cameroon", "Canada", "Cape Verde", "Cayman Islands",
  "Central African Republic", "Chad", "Chile", "China", "Colombia", "Comoros", "Costa Rica", "Croatia", "Cuba",
  "Curacao", "Cyprus", "Czechia", "Democratic Republic of the Congo", "Denmark", "Djibouti", "Dominican Republic",
  "East Timor", "Ecuador", "Egypt", "El Salvador", "Equatorial Guinea", "Estonia", "Ethiopia", "Faroe Islands",
  "Fiji", "Finland", "France", "French Guiana", "French Polynesia", "Gabon", "Gambia", "Georgia", "Germany", "Ghana",
  "Gibraltar", "Greece", "Greenland", "Grenada", "Guadeloupe", "Guam", "Guatemala", "Guernsey", "Guinea", "Guyana",
  "Haiti", "Honduras", "Hong Kong", "Hungary", "Iceland", "India", "Indonesia", "Iran", "Iraq", "Ireland",
  "Isle of Man", "Israel", "Italy", "Ivory Coast", "Jamaica", "Japan", "Jersey", "Jordan", "Kazakhstan", "Kenya",
  "Kosovo", "Kuwait", "Kyrgyzstan", "Laos", "Latvia", "Lebanon", "Lesotho", "Liberia", "Libya", "Liechtenstein",
  "Lithuania", "Luxembourg", "Macao", "Macedonia", "Madagascar", "Malawi", "Malaysia", "Maldives", "Mali", "Malta",
  "Marshall Islands", "Martinique", "Mauritania", "Mauritius", "Mayotte", "Mexico", "Moldova", "Monaco", "Mongolia",
  "Montenegro", "Morocco", "Mozambique", "Myanmar", "Namibia", "Nepal", "Netherlands", "Netherlands Antilles",
  "New Caledonia", "New Zealand", "Nicaragua", "Niger", "Nigeria", "North Korea", "Northern Mariana Islands",
  "Norway", "Oman", "Pakistan", "Palestinian Territory", "Panama", "Papua New Guinea", "Paraguay", "Peru",
  "Philippines", "Poland", "Portugal", "Puerto Rico", "Qatar", "Republic of the Congo", "Reunion", "Romania",
  "Russia", "Rwanda", "Saint Barthelemy", "Saint Kitts and Nevis", "Saint Lucia", "Saint Vincent and the Grenadines",
  "Samoa", "San Marino", "Sao Tome and Principe", "Saudi Arabia", "Senegal", "Serbia", "Serbia and Montenegro",
  "Seychelles", "Sierra Leone", "Singapore", "Sint Maarten", "Slovakia", "Slovenia", "Somalia", "South Africa",
  "South Korea", "South Sudan", "Spain", "Sri Lanka", "Sudan", "Suriname", "Svalbard and Jan Mayen", "Swaziland",
  "Sweden", "Switzerland", "Syria", "Taiwan", "Tajikistan", "Tanzania", "Thailand", "Togo", "Tonga",
  "Trinidad and Tobago", "Tunisia", "Turkey", "Turkmenistan", "Turks and Caicos Islands", "U.S. Virgin Islands",
  "Uganda", "Ukraine", "United Arab Emirates", "United Kingdom", "United States", "Uruguay", "Uzbekistan", "Vanuatu",
  "Venezuela", "Vietnam", "Yemen", "Zambia", "Zimbabwe",
]);

/** A person's own country (`location_country`), as Clay spells it. */
export const CLAY_PERSON_COUNTRIES = Object.freeze([
  "Afghanistan", "Åland Islands", "Albania", "Algeria", "American Samoa", "Andorra", "Angola", "Anguilla",
  "Antarctica", "Antigua and Barbuda", "Argentina", "Armenia", "Aruba", "Australia", "Austria", "Azerbaijan",
  "Bahamas", "Bahrain", "Bangladesh", "Barbados", "Belarus", "Belgium", "Belize", "Benin", "Bermuda", "Bhutan",
  "Bolivia", "Bosnia and Herzegovina", "Botswana", "Bouvet Island", "Brazil", "British Indian Ocean Territory",
  "Brunei Darussalam", "Bulgaria", "Burkina Faso", "Burundi", "Cambodia", "Cameroon", "Canada", "Cape Verde",
  "Cayman Islands", "Central African Republic", "Chad", "Chile", "China", "Christmas Island",
  "Cocos (Keeling) Islands", "Collectivity of Saint Martin", "Colombia", "Comoros", "Cook Islands", "Costa Rica",
  "Côte d'Ivoire", "Croatia", "Cuba", "Curaçao", "Cyprus", "Czech Republic", "Democratic Republic of the Congo",
  "Denmark", "Djibouti", "Dominica", "Dominican Republic", "Ecuador", "Egypt", "El Salvador", "Equatorial Guinea",
  "Eritrea", "Estonia", "Ethiopia", "Falkland Islands (Malvinas)", "Faroe Islands", "Fiji", "Finland", "France",
  "French Guiana", "French Polynesia", "French Southern Territories", "Gabon", "Gambia", "Georgia", "Germany",
  "Ghana", "Gibralta", "Greece", "Greenland", "Grenada", "Guadeloupe", "Guam", "Guatemala", "Guernsey",
  "Guinea-Bissau", "Guinea", "Guyana", "Haiti", "Heard Island and McDonald Islands", "Holy See", "Honduras",
  "Hong Kong", "Hungary", "Iceland", "India", "Indonesia", "Iran", "Iraq", "Ireland", "Isle of Man", "Israel",
  "Italy", "Jamaica", "Japan", "Jersey", "Jordan", "Kazakhstan", "Kenya", "Kiribati", "Kuwait", "Kyrgyzstan", "Laos",
  "Latvia", "Lebanon", "Lesotho", "Liberia", "Libya", "Liechtenstein", "Lithuania", "Luxembourg", "Macao",
  "Madagascar", "Malawi", "Malaysia", "Maldives", "Mali", "Malta", "Marshall Islands", "Martinique", "Mauritania",
  "Mauritius", "Mayotte", "Mexico", "Micronesia", "Moldova", "Monaco", "Mongolia", "Montenegro", "Montserrat",
  "Morocco", "Mozambique", "Myanmar", "Namibia", "Nauru", "Nepal", "Netherlands", "New Caledonia", "New Zealand",
  "Nicaragua", "Niger", "Nigeria", "Niue", "Norfolk Island", "North Korea", "North Macedonia",
  "Northern Mariana Islands", "Norway", "Oman", "Pakistan", "Palau", "Palestine", "Panama", "Papua New Guinea",
  "Paraguay", "Peru", "Philippines", "Pitcairn", "Poland", "Portugal", "Puerto Rico", "Qatar",
  "Republic of the Congo", "Réunion", "Romania", "Russia", "Rwanda", "Saint Barthélemy",
  "Saint Helena, Ascension and Tristan da Cunha", "Saint Kitts and Nevis", "Saint Lucia", "Saint Pierre and Miquelon",
  "Saint Vincent and the Grenadines", "Samoa", "San Marino", "Sao Tome and Principe", "Saudi Arabia", "Senegal",
  "Serbia", "Seychelles", "Sierra Leone", "Singapore", "Sint Maarten", "Slovakia", "Slovenia", "Solomon Islands",
  "Somalia", "South Africa", "South Georgia and the South Sandwich Islands", "South Korea", "South Sudan", "Spain",
  "Sri Lanka", "Sudan", "Suriname", "Swaziland", "Sweden", "Switzerland", "Syria", "Taiwan", "Tajikistan", "Tanzania",
  "Thailand", "Timor-Leste", "Togo", "Tokelau", "Tonga", "Trinidad and Tobago", "Tunisia", "Turkey", "Turkmenistan",
  "Turks and Caicos Islands", "Tuvalu", "Uganda", "Ukraine", "United Arab Emirates", "United Kingdom",
  "United States Minor Outlying Islands", "United States", "Uruguay", "Uzbekistan", "Vanuatu", "Venezuela", "Vietnam",
  "Virgin Islands, British", "Virgin Islands, U.S.", "Wallis and Futuna", "Western Sahara", "Yemen", "Zambia",
  "Zimbabwe",
]);

/** Clay's company size buckets: the value, and the employees each holds (null: no upper end). */
export const CLAY_COMPANY_SIZES = Object.freeze([
  Object.freeze({ value: "1", start: 1, end: 1 }),
  Object.freeze({ value: "2-10", start: 2, end: 10 }),
  Object.freeze({ value: "11-50", start: 11, end: 50 }),
  Object.freeze({ value: "51-200", start: 51, end: 200 }),
  Object.freeze({ value: "201-500", start: 201, end: 500 }),
  Object.freeze({ value: "501-1,000", start: 501, end: 1000 }),
  Object.freeze({ value: "1,001-5,000", start: 1001, end: 5000 }),
  Object.freeze({ value: "5,001-10,000", start: 5001, end: 10000 }),
  Object.freeze({ value: "10,001+", start: 10001, end: null }),
]);

/** Clay's company types. */
export const CLAY_COMPANY_TYPES = Object.freeze([
  "Privately Held", "Public Company", "Partnership", "Self Employed", "Non Profit", "Educational", "Self Owned", "Government Agency",
]);

/** Clay's seniority levels (an experience's `seniority`). */
export const CLAY_SENIORITY = Object.freeze([
  "Founder", "Owner", "Board Member", "Partner", "C-suite", "VP", "Director", "Head", "Manager", "Senior", "Mid-level", "Entry",
  "Intern / In Training", "Unknown",
]);

/**
 * The company types every Clay search leaves out, as the LinkedIn searches
 * did (AI Ark's GOVERNMENT_AGENCY and SELF_EMPLOYED, cleaning-filters.mjs);
 * a company with no type is kept.
 */
export const COMPANY_TYPES_LEFT_OUT = Object.freeze(["Government Agency", "Self Employed"]);

/**
 * The stored seniority codes (AI Ark's, filters.mjs SENIORITY: the client's
 * Clay lists were stored in that shape, clay-lists.mjs) as Clay's levels.
 */
export const CLAY_SENIORITY_OF = Object.freeze({
  founder: "Founder", owner: "Owner", partner: "Partner", c_suite: "C-suite", vp: "VP", director: "Director", head: "Head",
  manager: "Manager", senior: "Senior", mid_level: "Mid-level", entry: "Entry", intern: "Intern / In Training",
});

const SENIORITY_BY_KEY = new Map(CLAY_SENIORITY.map((v) => [v.toLowerCase(), v]));

/**
 * Clay's level for a stored seniority: an AI Ark code (CLAY_SENIORITY_OF),
 * or one of Clay's own level names (a level AI Ark could not take, kept in
 * not_sent), matched ignoring case; null when Clay has no such level.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function claySeniority(value) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  const code = /** @type {Record<string, string>} */ (CLAY_SENIORITY_OF)[s.toLowerCase().replace(/[\s-]+/g, "_")];
  return code ?? SENIORITY_BY_KEY.get(s.toLowerCase()) ?? null;
}

const INDUSTRY_BY_KEY = new Map(CLAY_INDUSTRIES.map((v) => [keyOf(v), v]));
const COUNTRIES = new Set(CLAY_COUNTRY_NAMES);
const PERSON_COUNTRIES = new Set(CLAY_PERSON_COUNTRIES);

/** Clay's spelling of an industry name (case and "&" aside), or null when Clay has no industry of that name. */
export function clayIndustry(name) {
  const k = keyOf(name);
  return k ? INDUSTRY_BY_KEY.get(k) ?? null : null;
}

/**
 * The Clay industries one stored industry stands for: Clay's own name for it
 * (AI Ark's lower-case value matched ignoring case), and every LinkedIn name
 * of the same industry that Clay also lists (LINKEDIN_RENAMES maps those to
 * AI Ark's value). Empty when Clay lists none of them.
 *
 * @param {string} value  an industry as the stored lists hold it (AI Ark's catalog spelling, or a Clay name)
 * @returns {string[]}
 */
export function clayIndustriesFor(value) {
  const out = [];
  const add = (v) => {
    if (v && !out.includes(v)) out.push(v);
  };
  add(clayIndustry(value));
  const k = keyOf(value);
  for (const [from, to] of Object.entries(LINKEDIN_RENAMES)) if (to === k) add(clayIndustry(from));
  return out;
}

/** Is this an office country Clay lists (`country_name`)? */
export const isClayCountry = (name) => COUNTRIES.has(String(name ?? ""));
/** Is this a person's country Clay lists (`location_country`)? */
export const isClayPersonCountry = (name) => PERSON_COUNTRIES.has(String(name ?? ""));
/** Is this a company type Clay lists? */
export const isClayCompanyType = (v) => CLAY_COMPANY_TYPES.includes(String(v ?? ""));

/**
 * Size bands ({ start, end? }, as the stored lists hold them) as Clay asks
 * for them: a band whose ends fall on bucket edges is the buckets inside it
 * (1 to 200 is "1", "2-10", "11-50", "51-200"); any other band is an
 * employee count range (start, end; end null: no upper end), which, as AI
 * Ark's ranges did, leaves out companies whose size is not known.
 *
 * @param {Array<{ start?: number | null, end?: number | null }>} bands
 * @returns {{ buckets: string[], ranges: Array<{ start: number, end: number | null }> }}
 */
export function sizeParts(bands) {
  const buckets = [];
  const ranges = [];
  for (const b of Array.isArray(bands) ? bands : []) {
    const start = Number.isInteger(b?.start) && /** @type {number} */ (b.start) >= 1 ? /** @type {number} */ (b.start) : 1;
    const end = Number.isInteger(b?.end) && /** @type {number} */ (b.end) >= start ? /** @type {number} */ (b.end) : null;
    const startsOnEdge = CLAY_COMPANY_SIZES.some((s) => s.start === start);
    const endsOnEdge = end === null || CLAY_COMPANY_SIZES.some((s) => s.end === end);
    if (startsOnEdge && endsOnEdge) {
      for (const s of CLAY_COMPANY_SIZES) {
        if (s.start >= start && (end === null || (s.end !== null && s.end <= end)) && !buckets.includes(s.value)) buckets.push(s.value);
      }
    } else ranges.push({ start, end });
  }
  // Clay's order, whatever order the bands came in.
  buckets.sort((a, b) => CLAY_COMPANY_SIZES.findIndex((s) => s.value === a) - CLAY_COMPANY_SIZES.findIndex((s) => s.value === b));
  return { buckets, ranges };
}
