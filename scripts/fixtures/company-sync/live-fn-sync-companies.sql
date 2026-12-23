-- fn_sync_companies(integer) as production has it: the body migration 172 was
-- built against, captured with pg_get_functiondef (md5 of that text:
-- ccd5463443f02e334d91edbb27f90442; 172 refuses any other). The live body has
-- drifted from the migration files (statement_timeout 3600s), so the tests load
-- this text, not 049/050/074. Loaded only into the tests' own temporary
-- databases (scripts/test-company-sync.mjs, scripts/test-categorize-worker.mjs).
CREATE OR REPLACE FUNCTION public.fn_sync_companies(p_propagate_limit integer DEFAULT 50000)
 RETURNS TABLE(companies_inserted integer, companies_seeded integer, leads_propagated integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET statement_timeout TO '3600s'
AS $function$
DECLARE
  v_inserted INT;
  v_seeded INT;
  v_propagated INT;
BEGIN
  INSERT INTO companies (name, city, state, domain)
  SELECT src.name, src.city, src.state, src.domain FROM (
    SELECT DISTINCT ON (lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, ''))))
      TRIM(company) AS name, city, state, domain
    FROM leads
    WHERE company IS NOT NULL AND TRIM(company) <> ''
    ORDER BY lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, ''))), created_at DESC
  ) src
  ON CONFLICT (company_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  UPDATE companies c SET
    category = s.category,
    subcategory = COALESCE(c.subcategory, s.subcategory),
    additional_category = COALESCE(c.additional_category, s.additional_category),
    category_source = s.category_source,
    categorized_at = now()
  FROM (
    SELECT DISTINCT ON (lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, ''))))
      lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, ''))) AS key,
      category, subcategory, additional_category, COALESCE(category_source, 'bison') AS category_source
    FROM leads
    WHERE category IS NOT NULL AND company IS NOT NULL AND TRIM(company) <> ''
    ORDER BY lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, ''))), categorized_at DESC NULLS LAST
  ) s
  WHERE c.company_key = s.key AND c.category IS NULL;
  GET DIAGNOSTICS v_seeded = ROW_COUNT;

  -- Propagation: optionally bounded so a 2.4M-row rewrite can be driven in
  -- batches by the caller (loops until a round returns < p_propagate_limit).
  -- Never overwrites a 'manual' assignment.
  IF p_propagate_limit IS NULL THEN
    UPDATE leads l SET
      category = c.category,
      subcategory = COALESCE(l.subcategory, c.subcategory),
      additional_category = COALESCE(l.additional_category, c.additional_category),
      category_source = c.category_source,
      category_confidence = CASE WHEN c.category_source = 'ai' THEN 0.8 ELSE 0.9 END,
      categorized_at = now(),
      updated_at = now()
    FROM companies c
    WHERE l.category IS NULL
      AND l.company IS NOT NULL AND TRIM(l.company) <> ''
      AND c.company_key = lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, '')))
      AND c.category IS NOT NULL;
    GET DIAGNOSTICS v_propagated = ROW_COUNT;
  ELSE
    WITH batch AS (
      SELECT l.id, c.category, c.subcategory, c.additional_category, c.category_source
      FROM leads l
      JOIN companies c
        ON c.company_key = lower(TRIM(l.company)) || '|' || lower(TRIM(COALESCE(l.city, ''))) || '|' || upper(TRIM(COALESCE(l.state, '')))
      WHERE l.category IS NULL
        AND l.company IS NOT NULL AND TRIM(l.company) <> ''
        AND c.category IS NOT NULL
      LIMIT p_propagate_limit
    )
    UPDATE leads l SET
      category = b.category,
      subcategory = COALESCE(l.subcategory, b.subcategory),
      additional_category = COALESCE(l.additional_category, b.additional_category),
      category_source = b.category_source,
      category_confidence = CASE WHEN b.category_source = 'ai' THEN 0.8 ELSE 0.9 END,
      categorized_at = now(),
      updated_at = now()
    FROM batch b
    WHERE l.id = b.id;
    GET DIAGNOSTICS v_propagated = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT v_inserted, v_seeded, v_propagated;
END;
$function$;
