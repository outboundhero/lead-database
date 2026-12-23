// The made-up leads of the company-sync tests (scripts/test-company-sync.mjs, and
// the base of scripts/test-categorize-worker.mjs): deterministic, so every run and
// both suites see the same rows. 5,000 company names, skewed so that some have
// many leads, written in several spellings (case, spaces, TX or Texas); about 55%
// categorized, mostly agreeing per key; a third of the keys already have a company
// (half of them categorized); one 'manual' lead. Addresses are at lead.example.

/** n made-up leads, in a shuffled insert order (heap order is not created_at order). */
export function madeUpLeads(n = 40000) {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const NAMES = Array.from({ length: 5000 }, (_, i) => `Company ${i} Plumbing`);
  const CITIES = Array.from({ length: 120 }, (_, i) => `City${i}`);
  const STATES = [["TX", "Texas"], ["CA", "California"], ["NY", "New York"], ["FL", "Florida"]];
  const CATS = ["Plumbing", "Roofing", "Dental", "Legal", "Retail", "Food", "HVAC", "Auto"];
  const SRC = ["clay", "bison", "upload", null];
  const variant = (s) => {
    const r = rnd();
    return r < 0.7 ? s : r < 0.8 ? s.toUpperCase() : r < 0.9 ? ` ${s.toLowerCase()} ` : s + " ";
  };
  const keyCat = new Map(); // a key's "true" category, so most leads of a key agree
  const base = Date.parse("2026-06-01T00:00:00Z");
  const leads = [];
  for (let i = 0; i < n; i++) {
    const nameIdx = Math.floor(Math.pow(rnd(), 2.2) * NAMES.length); // skewed: some names have many leads
    const blank = rnd() < 0.05;
    const company = blank ? (rnd() < 0.5 ? null : "  ") : variant(NAMES[nameIdx]);
    const city = rnd() < 0.05 ? null : variant(CITIES[(nameIdx * 7 + Math.floor(rnd() * 3)) % CITIES.length]);
    const st = STATES[(nameIdx + Math.floor(rnd() * 2)) % STATES.length];
    const state = rnd() < 0.05 ? null : variant(rnd() < 0.5 ? st[0] : st[1]);
    const k = `${nameIdx}|${city?.trim().toLowerCase()}|${state?.trim().toUpperCase()}`;
    if (!keyCat.has(k)) keyCat.set(k, pick(CATS));
    const categorized = rnd() < 0.55;
    const category = categorized ? (rnd() < 0.85 ? keyCat.get(k) : pick(CATS)) : null;
    leads.push({
      email: `t${i}@lead.example`, company, city, state,
      domain: rnd() < 0.2 ? null : `n${nameIdx}${rnd() < 0.15 ? "-alt" : ""}.example`,
      question: rnd() < 0.5 ? `we do ${pick(CATS).toLowerCase()} work` : null,
      created_at: new Date(base + i * 997 + Math.floor(rnd() * 900)).toISOString(), // unique, unordered vs insert order below
      category,
      subcategory: rnd() < 0.5 ? `sub ${pick(CATS)}` : null,
      additional_category: rnd() < 0.3 ? `add ${pick(CATS)}` : null,
      category_source: categorized ? pick(SRC) : null,
      categorized_at: categorized && rnd() < 0.9 ? new Date(base + Math.floor(rnd() * 1e10)).toISOString() : null,
      category_confidence: categorized ? 1 : null,
    });
  }
  // shuffle insert order so heap order != created_at order
  for (let i = leads.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [leads[i], leads[j]] = [leads[j], leads[i]];
  }
  return leads;
}

/**
 * Loads the leads (committed): leads, then some re-keyed after the fact (TX -> Texas),
 * the companies that already exist, the 'manual' lead, VACUUM ANALYZE leads.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<unknown> }} db
 * @param {ReturnType<typeof madeUpLeads>} leads
 */
export async function loadMadeUpLeads(db, leads) {
  await db.query("TRUNCATE leads, companies, worker_locks");
  const cols = ["email", "company", "city", "state", "domain", "question", "created_at", "category", "subcategory", "additional_category", "category_source", "categorized_at", "category_confidence"];
  for (let i = 0; i < leads.length; i += 2000) {
    const chunk = leads.slice(i, i + 2000);
    await db.query(
      `INSERT INTO leads (${cols.join(",")}, filler)
       SELECT ${cols.map((c) => `x.${c}`).join(",")}, repeat('x', 400) FROM jsonb_to_recordset($1::jsonb) AS x(email text, company text, city text, state text, domain text, question text,
         created_at timestamptz, category text, subcategory text, additional_category text, category_source text, categorized_at timestamptz, category_confidence real)`,
      [JSON.stringify(chunk)]);
  }
  // re-key some leads after the fact (state code -> full name), and scatter tuples
  await db.query(`UPDATE leads SET state = 'Texas' WHERE state = 'TX' AND (hashtext(email) % 5) = 0`);
  // companies that already exist: a third of the keys, half of them categorized. The rows picked by email are picked
  // in byte order (COLLATE "C"), so that the data is the same whatever the server's collation.
  await db.query(`
    INSERT INTO companies (name, city, state, domain, category, category_source, categorized_at)
    SELECT DISTINCT ON (k) TRIM(company), city, state, 'old.example',
           CASE WHEN hashtext(k) % 2 = 0 THEN 'Legal' END, CASE WHEN hashtext(k) % 2 = 0 THEN 'keyword' END,
           CASE WHEN hashtext(k) % 2 = 0 THEN now() - interval '100 days' END
    FROM (SELECT *, lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, ''))) AS k FROM leads
          WHERE company IS NOT NULL AND TRIM(company) <> '') x
    WHERE hashtext(k) % 3 = 0 ORDER BY k, email COLLATE "C"`);
  // a manual lead and a manual company that must never change
  await db.query(`UPDATE leads SET category = 'Manual Cat', category_source = 'manual' WHERE email = (SELECT email FROM leads WHERE category IS NULL AND company IS NOT NULL ORDER BY email COLLATE "C" LIMIT 1)`);
  await db.query(`VACUUM ANALYZE leads`).catch(() => {});
}
