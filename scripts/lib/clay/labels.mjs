// What the two Clay searches are called wherever they are written or shown
// (migration 158). Every label starts "Find", never "LinkedIn": the rows of the
// LinkedIn searches on AI Ark are told apart by a source that starts
// "LinkedIn" (isLinkedinSource in ../aiark/linkedin-labels.mjs), and a Clay row
// must never be taken for one (an AI Ark pull clears such a row's
// head-office-only judgement; a Clay row keeps it).
//
// Plain JavaScript: the engine, the templates' projection, the routes and the
// tests share it.

export const CLAY_LABELS = Object.freeze({
  companies: "Find Companies from LinkedIn (Clay)", // the pull, its enrich_sources label and its rows' source input
  people: "Find People from LinkedIn (Clay)", // the pull, its People rows' delivery and source input
  // A Find People pull's company rows: the company each person works at, built from their job (free) when the
  // client's Companies table has no row with its domain yet. Starts with the people label, so isClaySource holds.
  peopleCompanies: "Find People from LinkedIn (Clay): their company",
  // Run 2's People rows: people Clay found at the client's own companies that have no good lead yet, each written
  // under the company row it was asked about (companies.mjs, query.mjs atCompaniesQueries, runs.mjs). Starts with the
  // people label, so isClaySource holds.
  peopleAtCompanies: "Find People from LinkedIn (Clay): at its companies",
  projection: "LinkedIn (Clay)", // enrich_companies.source of a Clay row (the Companies tab's source)
});

/** The words a pull of each kind is shown with. */
export const CLAY_PULL_LABEL = Object.freeze({ companies: CLAY_LABELS.companies, people: CLAY_LABELS.people });

/** found_by on a Find People from LinkedIn (Clay) row of the People (pipeline) table (people-template.mjs). */
export const CLAY_FOUND_BY = "clay";

/** Does a row's source input name a Clay search? */
export const isClaySource = (source) =>
  typeof source === "string" && (source.startsWith(CLAY_LABELS.companies) || source.startsWith(CLAY_LABELS.people));
