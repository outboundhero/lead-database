-- 164: one client term rule for every matcher of a client's exclusion and
-- inclusion terms (2026-12-17). PLACEHOLDER NUMBER: 162 and 163 are taken on
-- other branches, so renumber at push: the file name, the "164:" in the
-- messages below, and "migration 164" in scripts/lib/enrich/client-checks.mjs,
-- the tests (scripts/test-term-rule.mjs reads the number from the file name)
-- and CLAUDE.md.
--
-- The rule (fn_exclusion_term_regex, new). Case is ignored. A term of 5
-- characters or fewer (every character of the trimmed term counts, spaces and
-- punctuation too) must stand as a whole word: no letter or digit right before
-- it or right after it, with one plural ending allowed before that last check
-- ("s", or "es" when the term ends in s, x, z, ch or sh). Inside the term a run
-- of spaces matches any run of white space; every other character must match
-- as written ("at&t" never catches "at T-Series"). A term of 6 characters or
-- more matches anywhere, exactly as since 093.
--
-- Why. Since 093 every term matched anywhere, so a short term also matched
-- inside longer, unrelated words: "pub" refused "Certified public accountant",
-- "bar" Subaru dealers and anyone named Barry, "deli" delivery firms, "spa"
-- aerospace and "mall" "small business". Measured read-only on 2026-12-16,
-- that wrongly held back about 1.2M lead-client pairs of the active clients
-- (a median client lost 2.2% of its in-area leads) and about 3,000 pipeline
-- companies. In that data the new rule refuses nothing the old one let
-- through. Longer terms keep 093's "contains", for 093's reason: "cleaning"
-- still catches "Drycleaning" and "CleaningCo". What the rule gives up are
-- compound spellings of a short term (brewpub, steakhouse, medspa), which the
-- client lists hold as terms of their own.
--
-- What changes:
--   fn_exclusion_term_regex(term)     new: the rule for one term, as a regular
--                                     expression for ~*; IMMUTABLE; postgres
--                                     and service_role only
--   fn_client_eligibility_conditions  the push gate, rebuilt from its LIVE body
--                                     (127's): only the term helper is swapped
--                                     (fn_regex_escape -> fn_exclusion_term_regex)
--                                     and its comments are brought up to date.
--                                     Every caller follows with no code change:
--                                     the push worker, send-preview, push-batch,
--                                     push-forecast, push-stats, availability,
--                                     coverage, the weekly top-up, the
--                                     validation refill, the campaign refill and
--                                     cap trim, question variables, the fit
--                                     push and lead sharing (fn_share_rule_fits)
--   fn_lead_filter_conditions         the Leads page, rebuilt from its LIVE
--                                     body (141's): categorySearch takes a third
--                                     mode, 'rule' (includeMode, excludeMode or
--                                     matchMode), which matches each term with
--                                     fn_exclusion_term_regex. 'contains' and
--                                     'exact' are unchanged.
-- The pipeline's copy of the rule is clientTermTest
-- (scripts/lib/enrich/client-checks.mjs); scripts/test-term-rule.mjs runs one
-- table of cases through both and checks they agree case by case.
--
-- Word characters. [[:alnum:]] is the letters and digits of the database's
-- ICU (the default collation's provider on production and the local test
-- database alike; Unicode 15.1): superscripts and fractions, Roman numerals,
-- combining marks, "_" and every punctuation mark are word breaks. "_" has to
-- be one ("bar_and_grill"), which is why the rule cannot reuse
-- fn_whole_term_regex: \m and \M count "_" as a letter. The JavaScript copy
-- uses [\p{L}\p{Nd}] with the flags "iu", which agrees with [[:alnum:]] on
-- every character Unicode 15.1 has but one: U+0345 (a combining Greek mark)
-- counts as a letter there, because "i" folds it to iota. Case is not ignored
-- the same way either: ~* matches each character of the term in its own lower
-- and upper case only, while JavaScript's "i" folds case (the long s matches
-- "s", the Kelvin sign "k", a final sigma "σ"). Such characters are rare in
-- business names; scripts/fixtures/term-rule-cases.json lists each
-- difference with both answers, and scripts/test-term-rule.mjs checks them.
--
-- Safety. It refuses to run unless both live bodies are the ones it was
-- written from (127's and 141's, md5-equal to production's on 2026-12-17) or
-- its own, so a re-run passes and a hotfix made in production is never
-- silently reverted. Before it commits it checks the end state: the helper
-- answers a table of cases; every client's gate conditions are exactly the old
-- ones with the term condition rebuilt by the helper, and every client's new
-- alternation compiles; the Leads filter gives the same conditions as before
-- in 'contains' and 'exact' mode, follows the gate for applyClientTargeting
-- and gives the gate's alternation in 'rule' mode; both functions keep their
-- grants, owner, volatility and SECURITY DEFINER; and only postgres and
-- service_role may run the helper. Any difference raises and nothing changes.
--
-- Not changed: fn_regex_escape (the Leads page's 'contains' filters),
-- fn_exact_term_regex ('exact'), fn_whole_term_regex and
-- fn_commercial_cleaning_condition (the cleaning job titles, whole words).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- The two bodies this migration replaces must be the ones it was written from
-- (127's gate and 141's Leads filter), or its own, so a re-run passes. The hash
-- is of the body with runs of white space collapsed, as in 127.
DO $$
DECLARE h_elig text; h_filter text;
BEGIN
  SELECT md5(regexp_replace(btrim(p.prosrc), '\s+', ' ', 'g')) INTO h_elig
    FROM pg_proc p WHERE p.oid = 'public.fn_client_eligibility_conditions(text)'::regprocedure;
  SELECT md5(regexp_replace(btrim(p.prosrc), '\s+', ' ', 'g')) INTO h_filter
    FROM pg_proc p WHERE p.oid = 'public.fn_lead_filter_conditions(jsonb)'::regprocedure;
  -- First hash of each pair: the live body (127's, 141's; production,
  -- 2026-12-17). Second: this migration's own body.
  IF h_elig IN ('99f93d5a8d5c99d5a3f3444f5d355f4a', 'd1d7b53aba038bbf329bb1b4095b0fa4')
     AND h_filter IN ('12bff1a8d5ff68c171ebb08f31d974c5', '27b83e813e0c5146de587bff69e2ea47') THEN
    RETURN;
  END IF;
  RAISE EXCEPTION '164: the live bodies differ from 127/141 (gate %, Leads filter %); rebase 164 on pg_get_functiondef first',
    h_elig, h_filter;
END $$;

-- Every client's gate, and the Leads filter in each mode, before this migration.
CREATE TEMP TABLE _term_rule_clients ON COMMIT DROP AS
  SELECT t.tag, coalesce(ct.exclude_terms, '{}') AS terms
    FROM (SELECT tag FROM client_tags UNION SELECT client_tag FROM client_targeting) t
    LEFT JOIN client_targeting ct ON ct.client_tag = t.tag;
CREATE TEMP TABLE _term_rule_before ON COMMIT DROP AS
  SELECT c.tag,
         public.fn_client_eligibility_conditions(c.tag) AS gate,
         public.fn_lead_filter_conditions(jsonb_build_object('applyClientTargeting', c.tag)) AS apply,
         public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
           'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'includeMode', 'contains', 'excludeMode', 'contains'))) AS contains_mode,
         public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
           'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'includeMode', 'exact', 'excludeMode', 'exact'))) AS exact_mode,
         public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
           'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'matchMode', 'exact'))) AS match_mode
    FROM _term_rule_clients c;
CREATE TEMP TABLE _term_rule_attrs ON COMMIT DROP AS
  SELECT p.oid AS fn, p.proowner, p.provolatile, p.prosecdef, p.proconfig, p.proacl::text AS acl
    FROM pg_proc p
   WHERE p.oid IN ('public.fn_client_eligibility_conditions(text)'::regprocedure, 'public.fn_lead_filter_conditions(jsonb)'::regprocedure);

-- The rule for one term, as a regular expression for ~* (case is ignored), or
-- NULL for a blank term (string_agg leaves it out). A term of 5 characters or
-- fewer, counted on the trimmed term: no letter or digit before it
-- ((?<![[:alnum:]])), the escaped term with its runs of spaces as \s+, an
-- optional plural ((?:es)? after s, x, z, ch or sh, else s?), no letter or
-- digit after it ((?![[:alnum:]])). A longer term: fn_regex_escape alone, a
-- substring match, exactly as since 093.
CREATE OR REPLACE FUNCTION public.fn_exclusion_term_regex(p_term text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT PARALLEL SAFE
AS $fn$
  SELECT CASE
    WHEN p_term ~ '^\s*$' THEN NULL
    WHEN char_length(btrim(p_term)) <= 5 THEN
      '(?<![[:alnum:]])'
      || regexp_replace(public.fn_regex_escape(p_term), '\s+', '\\s+', 'g')
      || CASE WHEN lower(btrim(p_term)) ~ '(s|x|z|ch|sh)$' THEN '(?:es)?' ELSE 's?' END
      || '(?![[:alnum:]])'
    ELSE public.fn_regex_escape(p_term)
  END
$fn$;
-- Server-only, as every new function since 148: the gate and the Leads filter
-- run it as postgres (the workers, and the SECURITY DEFINER filter) or as
-- service_role (the server routes).
REVOKE ALL ON FUNCTION public.fn_exclusion_term_regex(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_exclusion_term_regex(text) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_client_eligibility_conditions(p_tag text)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
  t RECORD;
  conds text[] := '{}';
  inc text[] := '{}';
  exc text;
  entry jsonb;
  c text;
BEGIN
  SELECT * INTO t FROM client_targeting WHERE client_tag = p_tag;
  IF NOT FOUND THEN
    -- no targeting config: only the global unsupported-country gate applies
    -- (and, from 127, the fit gate while it is on for this client)
    IF public.fn_fit_gate_applies(p_tag) THEN
      RETURN ARRAY['(l.location_status IS DISTINCT FROM ''unsupported'')', public.fn_fit_condition()];
    END IF;
    RETURN ARRAY['(l.location_status IS DISTINCT FROM ''unsupported'')'];
  END IF;

  -- supported/targeted countries (unknown-location leads pass unless require_location)
  IF t.require_location THEN
    conds := array_append(conds, format('l.country_code = ANY(%L::text[])', t.countries));
  ELSE
    conds := array_append(conds, format('(l.country_code = ANY(%L::text[]) OR l.country_code IS NULL)', t.countries));
  END IF;
  conds := array_append(conds, '(l.location_status IS DISTINCT FROM ''unsupported'')');
  conds := array_append(conds, '(l.location_status IS DISTINCT FROM ''unresolved'')');

  -- inferred-location policy
  IF NOT t.allow_inferred_location THEN
    conds := array_append(conds, '(l.location_source IS NULL OR l.location_source NOT LIKE ''company-%'')');
  END IF;

  -- include locations (OR of entries; leads with unknown location pass only
  -- when require_location is false AND no include list is set)
  IF jsonb_array_length(t.include_locations) > 0 THEN
    FOR entry IN SELECT jsonb_array_elements(t.include_locations) LOOP
      c := fn_location_entry_condition(entry, false);
      IF c IS NOT NULL THEN inc := array_append(inc, c); END IF;
    END LOOP;
    IF array_length(inc, 1) > 0 THEN
      IF t.require_location THEN
        conds := array_append(conds, '(' || array_to_string(inc, ' OR ') || ')');
      ELSE
        conds := array_append(conds, '((' || array_to_string(inc, ' OR ') || ') OR l.state_code IS NULL)');
      END IF;
    END IF;
  END IF;

  -- exclude locations (every exclusion is a hard AND; it overrides inclusions)
  IF jsonb_array_length(t.exclude_locations) > 0 THEN
    FOR entry IN SELECT jsonb_array_elements(t.exclude_locations) LOOP
      exc := fn_location_entry_condition(entry, true);
      IF exc IS NOT NULL THEN conds := array_append(conds, exc); END IF;
    END LOOP;
  END IF;

  -- Unified term exclusions (migration 079): the two old lists are merged into
  -- exclude_terms, matched by the client term rule (fn_exclusion_term_regex)
  -- across six columns.
  --
  -- ONE alternation regex per column rather than one condition per term - the
  -- same shape fn_commercial_cleaning_condition uses for its 230 titles. A list
  -- of 201 terms used to generate 201 separate conditions (53,635 characters of
  -- SQL); it now generates 1. Company overview is deliberately NOT searched.
  IF array_length(t.exclude_terms, 1) > 0 THEN
    DECLARE ex_rx text; BEGIN
      -- THE CLIENT TERM RULE. A term of 5 characters or fewer must stand
      -- as a whole word: no letter or digit right before or after it, one
      -- plural "s" (or "es" after s, x, z, ch, sh) allowed, and "_", "-", "&",
      -- "/", "." and the other punctuation marks are word breaks. So "bar"
      -- catches "Sports Bars" and "bar_and_grill" but not "Barbershop",
      -- "Subaru" or "Barry", and "pub" no longer catches "Public". A
      -- longer term still matches anywhere, as since 093 (client decision
      -- 2026-08-27): "cleaning" catches "drycleaning" and "CleaningCo". The
      -- Leads page's client rule ('rule' mode of categorySearch in
      -- fn_lead_filter_conditions) and the pipeline (clientTermTest,
      -- scripts/lib/enrich/client-checks.mjs) use the same rule, so what the
      -- Leads view shows and what the push actually sends agree.
      SELECT string_agg('(' || public.fn_exclusion_term_regex(x) || ')', '|') INTO ex_rx
      FROM unnest(t.exclude_terms) x WHERE btrim(x) <> '';
      IF ex_rx IS NOT NULL THEN
        conds := array_append(conds, format(
          '(COALESCE(l.category, '''') !~* %L AND COALESCE(l.subcategory, '''') !~* %L AND COALESCE(l.additional_category, '''') !~* %L AND COALESCE(l.company, '''') !~* %L AND COALESCE(l.general_industry, '''') !~* %L AND COALESCE(l.specific_industry, '''') !~* %L)',
          ex_rx, ex_rx, ex_rx, ex_rx, ex_rx, ex_rx));
      END IF;
    END;
  END IF;


  IF t.commercial_cleaning THEN
    conds := array_append(conds, fn_commercial_cleaning_condition());
  END IF;

  -- SUPPRESSED ADDRESSES (091): never eligible for any client, on any campaign,
  -- with no override. This is the point of the list: a deleted lead comes back
  -- on the next Bison sync, so the gate has to be on the address, permanently.
  conds := array_append(conds, '(l.is_suppressed = false)');

  -- FIT GATE (127): a company scored under the threshold, or unscorable while
  -- require_scored is on, is never eligible for a client the gate covers
  -- (fn_fit_gate_applies: on, its client type listed, its tag listed). Off,
  -- the array is exactly as before.
  IF public.fn_fit_gate_applies(p_tag) THEN
    conds := array_append(conds, public.fn_fit_condition());
  END IF;

  RETURN conds;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.fn_lead_filter_conditions(p_filters jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  conditions TEXT[] := '{}';
  v TEXT;
  vals TEXT[];
BEGIN
  DECLARE su BOOLEAN := COALESCE((p_filters->'jobTitle'->>'selectUnknown')::boolean, false);
          m_jt TEXT := COALESCE(p_filters->'jobTitle'->>'includeMode', 'exact');
          jt_cond TEXT; BEGIN
    IF p_filters ? 'jobTitle' AND jsonb_array_length(COALESCE(p_filters->'jobTitle'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'jobTitle'->'include') x;
      IF m_jt = 'contains' THEN
        jt_cond := format('l.id IN (SELECT lead_id FROM lead_job_titles WHERE title ILIKE ANY(%L::text[]))', (SELECT array_agg('%' || u || '%') FROM unnest(vals) u));
      ELSE
        jt_cond := format('l.id IN (SELECT lead_id FROM lead_job_titles WHERE LOWER(title) = ANY(%L::text[]))', (SELECT array_agg(LOWER(u)) FROM unnest(vals) u));
      END IF;
      IF su THEN
        conditions := array_append(conditions, '(' || jt_cond || ' OR l.title IS NULL OR TRIM(l.title) = '''')');
      ELSE
        conditions := array_append(conditions, jt_cond);
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.title IS NULL OR TRIM(l.title) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'generalIndustry'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'generalIndustry' AND jsonb_array_length(COALESCE(p_filters->'generalIndustry'->'include', '[]'::jsonb)) > 0 THEN
      DECLARE gi TEXT[] := '{}'; BEGIN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'generalIndustry'->'include') LOOP
          gi := array_append(gi, format('LOWER(l.general_industry) = LOWER(%L)', v));
        END LOOP;
        IF su THEN
          conditions := array_append(conditions, '(' || array_to_string(gi, ' OR ') || ' OR l.general_industry IS NULL OR TRIM(l.general_industry) = '''')');
        ELSE
          conditions := array_append(conditions, '(' || array_to_string(gi, ' OR ') || ')');
        END IF;
      END;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.general_industry IS NULL OR TRIM(l.general_industry) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'specificIndustry'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'specificIndustry' AND jsonb_array_length(COALESCE(p_filters->'specificIndustry'->'include', '[]'::jsonb)) > 0 THEN
      DECLARE si TEXT[] := '{}'; BEGIN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'specificIndustry'->'include') LOOP
          si := array_append(si, format('LOWER(l.specific_industry) = LOWER(%L)', v));
        END LOOP;
        IF su THEN
          conditions := array_append(conditions, '(' || array_to_string(si, ' OR ') || ' OR l.specific_industry IS NULL OR TRIM(l.specific_industry) = '''')');
        ELSE
          conditions := array_append(conditions, '(' || array_to_string(si, ' OR ') || ')');
        END IF;
      END;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.specific_industry IS NULL OR TRIM(l.specific_industry) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'source'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'source' AND jsonb_array_length(COALESCE(p_filters->'source'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'source'->'include') x;
      IF su THEN
        conditions := array_append(conditions, format('(l.source = ANY(%L::text[]) OR l.source IS NULL OR TRIM(l.source) = '''')', vals));
      ELSE
        conditions := array_append(conditions, format('l.source = ANY(%L::text[])', vals));
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.source IS NULL OR TRIM(l.source) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'company'->>'selectUnknown')::boolean, false);
          m_company TEXT := COALESCE(p_filters->'company'->>'includeMode', 'exact');
          mc_company TEXT; BEGIN
    IF p_filters ? 'company' AND jsonb_array_length(COALESCE(p_filters->'company'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'company'->'include') x;
      mc_company := fn_sided_match('l.company', vals, m_company, false);
      IF su THEN
        conditions := array_append(conditions, '(' || mc_company || ' OR l.company IS NULL OR TRIM(l.company) = '''')');
      ELSE
        conditions := array_append(conditions, mc_company);
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.company IS NULL OR TRIM(l.company) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'seniority'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'seniority' AND jsonb_array_length(COALESCE(p_filters->'seniority'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'seniority'->'include') x;
      IF su THEN
        conditions := array_append(conditions, format('(l.seniority = ANY(%L::text[]) OR l.seniority IS NULL OR TRIM(l.seniority) = '''')', vals));
      ELSE
        conditions := array_append(conditions, format('l.seniority = ANY(%L::text[])', vals));
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.seniority IS NULL OR TRIM(l.seniority) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'esp'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'esp' AND jsonb_array_length(COALESCE(p_filters->'esp'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'esp'->'include') x;
      IF su THEN
        conditions := array_append(conditions, format('(l.esp = ANY(%L::text[]) OR l.esp IS NULL OR TRIM(l.esp) = '''')', vals));
      ELSE
        conditions := array_append(conditions, format('l.esp = ANY(%L::text[])', vals));
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.esp IS NULL OR TRIM(l.esp) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'category'->>'selectUnknown')::boolean, false);
          m_category TEXT := COALESCE(p_filters->'category'->>'includeMode', 'exact');
          mc_category TEXT; BEGIN
    IF p_filters ? 'category' AND jsonb_array_length(COALESCE(p_filters->'category'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'category'->'include') x;
      mc_category := fn_sided_match('l.category', vals, m_category, false);
      IF su THEN
        conditions := array_append(conditions, '(' || mc_category || ' OR l.category IS NULL OR TRIM(l.category) = '''')');
      ELSE
        conditions := array_append(conditions, mc_category);
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.category IS NULL OR TRIM(l.category) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'subcategory'->>'selectUnknown')::boolean, false);
          m_subcategory TEXT := COALESCE(p_filters->'subcategory'->>'includeMode', 'exact');
          mc_subcategory TEXT; BEGIN
    IF p_filters ? 'subcategory' AND jsonb_array_length(COALESCE(p_filters->'subcategory'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'subcategory'->'include') x;
      mc_subcategory := fn_sided_match('l.subcategory', vals, m_subcategory, false);
      IF su THEN
        conditions := array_append(conditions, '(' || mc_subcategory || ' OR l.subcategory IS NULL OR TRIM(l.subcategory) = '''')');
      ELSE
        conditions := array_append(conditions, mc_subcategory);
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.subcategory IS NULL OR TRIM(l.subcategory) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'additionalCategory'->>'selectUnknown')::boolean, false);
          m_additionalCategory TEXT := COALESCE(p_filters->'additionalCategory'->>'includeMode', 'exact');
          mc_additionalCategory TEXT; BEGIN
    IF p_filters ? 'additionalCategory' AND jsonb_array_length(COALESCE(p_filters->'additionalCategory'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'additionalCategory'->'include') x;
      mc_additionalCategory := fn_sided_match('l.additional_category', vals, m_additionalCategory, false);
      IF su THEN
        conditions := array_append(conditions, '(' || mc_additionalCategory || ' OR l.additional_category IS NULL OR TRIM(l.additional_category) = '''')');
      ELSE
        conditions := array_append(conditions, mc_additionalCategory);
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.additional_category IS NULL OR TRIM(l.additional_category) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'location'->'country'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'location' AND p_filters->'location' ? 'country' AND jsonb_array_length(COALESCE(p_filters->'location'->'country'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'location'->'country'->'include') x;
      IF su THEN
        conditions := array_append(conditions, format('(l.country = ANY(%L::text[]) OR l.country IS NULL OR TRIM(l.country) = '''')', vals));
      ELSE
        conditions := array_append(conditions, format('l.country = ANY(%L::text[])', vals));
      END IF;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.country IS NULL OR TRIM(l.country) = '''')');
    END IF;
  END;

  DECLARE su BOOLEAN := COALESCE((p_filters->'location'->'state'->>'selectUnknown')::boolean, false); BEGIN
    IF p_filters ? 'location' AND p_filters->'location' ? 'state' AND jsonb_array_length(COALESCE(p_filters->'location'->'state'->'include', '[]'::jsonb)) > 0 THEN
      SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'location'->'state'->'include') x;
      DECLARE mst TEXT := CASE WHEN COALESCE(p_filters->'location'->'state'->>'includeMode', 'exact') = 'exact'
                          THEN fn_state_match(vals, false)
                          ELSE fn_sided_match('l.state', vals, 'contains', false) END; BEGIN
      IF su THEN
        conditions := array_append(conditions, '(' || mst || ' OR l.state IS NULL OR TRIM(l.state) = '''')');
      ELSE
        conditions := array_append(conditions, mst);
      END IF;
      END;
    ELSIF su THEN
      conditions := array_append(conditions, '(l.state IS NULL OR TRIM(l.state) = '''')');
    END IF;
  END;

  -- City: new shape {include[],exclude[]}; legacy plain string still accepted.
  IF p_filters ? 'location' AND p_filters->'location' ? 'city' THEN
    IF jsonb_typeof(p_filters->'location'->'city') = 'string' THEN
      IF (p_filters->'location'->>'city') <> '' THEN
        conditions := array_append(conditions, format('l.city ILIKE %L', '%' || (p_filters->'location'->>'city') || '%'));
      END IF;
    ELSIF jsonb_typeof(p_filters->'location'->'city') = 'object' THEN
      BEGIN
        IF jsonb_array_length(COALESCE(p_filters->'location'->'city'->'include', '[]'::jsonb)) > 0 THEN
          SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'location'->'city'->'include') x;
          conditions := array_append(conditions, fn_sided_match('l.city', vals, COALESCE(p_filters->'location'->'city'->>'includeMode', 'contains'), false));
        END IF;
        IF jsonb_array_length(COALESCE(p_filters->'location'->'city'->'exclude', '[]'::jsonb)) > 0 THEN
          SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'location'->'city'->'exclude') x;
          conditions := array_append(conditions, fn_sided_match('l.city', vals, COALESCE(p_filters->'location'->'city'->>'excludeMode', 'contains'), true));
        END IF;
      END;
    END IF;
  END IF;

  IF p_filters ? 'companyName' AND (p_filters->>'companyName') <> '' THEN
    conditions := array_append(conditions, format('l.company ILIKE %L', '%' || (p_filters->>'companyName') || '%'));
  END IF;

  IF p_filters ? 'fullName' AND (p_filters->>'fullName') <> '' THEN
    conditions := array_append(conditions, format('(l.first_name ILIKE %L OR l.last_name ILIKE %L)',
      '%' || (p_filters->>'fullName') || '%', '%' || (p_filters->>'fullName') || '%'));
  END IF;

  IF p_filters ? 'jobTitle' AND jsonb_array_length(COALESCE(p_filters->'jobTitle'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'jobTitle'->'exclude') x;
    IF COALESCE(p_filters->'jobTitle'->>'excludeMode', 'exact') = 'contains' THEN
      conditions := array_append(conditions, format('NOT EXISTS (SELECT 1 FROM lead_job_titles ljt WHERE ljt.lead_id = l.id AND ljt.title ILIKE ANY(%L::text[]))', (SELECT array_agg('%' || u || '%') FROM unnest(vals) u)));
    ELSE
      conditions := array_append(conditions, format('NOT EXISTS (SELECT 1 FROM lead_job_titles ljt WHERE ljt.lead_id = l.id AND LOWER(ljt.title) = ANY(%L::text[]))', (SELECT array_agg(LOWER(u)) FROM unnest(vals) u)));
    END IF;
  END IF;
  IF p_filters ? 'generalIndustry' AND jsonb_array_length(COALESCE(p_filters->'generalIndustry'->'exclude', '[]'::jsonb)) > 0 THEN
    FOR v IN SELECT jsonb_array_elements_text(p_filters->'generalIndustry'->'exclude') LOOP
      conditions := array_append(conditions, format('(l.general_industry IS NULL OR LOWER(l.general_industry) <> LOWER(%L))', v));
    END LOOP;
  END IF;
  IF p_filters ? 'specificIndustry' AND jsonb_array_length(COALESCE(p_filters->'specificIndustry'->'exclude', '[]'::jsonb)) > 0 THEN
    FOR v IN SELECT jsonb_array_elements_text(p_filters->'specificIndustry'->'exclude') LOOP
      conditions := array_append(conditions, format('(l.specific_industry IS NULL OR LOWER(l.specific_industry) <> LOWER(%L))', v));
    END LOOP;
  END IF;
  IF p_filters ? 'source' AND jsonb_array_length(COALESCE(p_filters->'source'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'source'->'exclude') x;
    conditions := array_append(conditions, format('(l.source IS NULL OR l.source <> ALL(%L::text[]))', vals));
  END IF;

  IF p_filters ? 'company' AND jsonb_array_length(COALESCE(p_filters->'company'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'company'->'exclude') x;
    conditions := array_append(conditions, fn_sided_match('l.company', vals, COALESCE(p_filters->'company'->>'excludeMode', 'exact'), true));
  END IF;
  IF p_filters ? 'seniority' AND jsonb_array_length(COALESCE(p_filters->'seniority'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'seniority'->'exclude') x;
    conditions := array_append(conditions, format('(l.seniority IS NULL OR l.seniority <> ALL(%L::text[]))', vals));
  END IF;
  IF p_filters ? 'esp' AND jsonb_array_length(COALESCE(p_filters->'esp'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'esp'->'exclude') x;
    conditions := array_append(conditions, format('(l.esp IS NULL OR l.esp <> ALL(%L::text[]))', vals));
  END IF;

  IF p_filters ? 'category' AND jsonb_array_length(COALESCE(p_filters->'category'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'category'->'exclude') x;
    conditions := array_append(conditions, fn_sided_match('l.category', vals, COALESCE(p_filters->'category'->>'excludeMode', 'exact'), true));
  END IF;

  IF p_filters ? 'subcategory' AND jsonb_array_length(COALESCE(p_filters->'subcategory'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'subcategory'->'exclude') x;
    conditions := array_append(conditions, fn_sided_match('l.subcategory', vals, COALESCE(p_filters->'subcategory'->>'excludeMode', 'exact'), true));
  END IF;
  IF p_filters ? 'additionalCategory' AND jsonb_array_length(COALESCE(p_filters->'additionalCategory'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'additionalCategory'->'exclude') x;
    conditions := array_append(conditions, fn_sided_match('l.additional_category', vals, COALESCE(p_filters->'additionalCategory'->>'excludeMode', 'exact'), true));
  END IF;
  IF p_filters ? 'location' AND p_filters->'location' ? 'country' AND jsonb_array_length(COALESCE(p_filters->'location'->'country'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'location'->'country'->'exclude') x;
    conditions := array_append(conditions, format('(l.country IS NULL OR l.country <> ALL(%L::text[]))', vals));
  END IF;
  IF p_filters ? 'location' AND p_filters->'location' ? 'state' AND jsonb_array_length(COALESCE(p_filters->'location'->'state'->'exclude', '[]'::jsonb)) > 0 THEN
    SELECT array_agg(x) INTO vals FROM jsonb_array_elements_text(p_filters->'location'->'state'->'exclude') x;
    IF COALESCE(p_filters->'location'->'state'->>'excludeMode', 'exact') = 'exact' THEN
      conditions := array_append(conditions, fn_state_match(vals, true));
    ELSE
      conditions := array_append(conditions, fn_sided_match('l.state', vals, 'contains', true));
    END IF;
  END IF;

  IF p_filters ? 'jobTitle' AND COALESCE((p_filters->'jobTitle'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.title IS NOT NULL AND TRIM(l.title) <> '''')');
  END IF;
  IF p_filters ? 'generalIndustry' AND COALESCE((p_filters->'generalIndustry'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.general_industry IS NOT NULL AND TRIM(l.general_industry) <> '''')');
  END IF;
  IF p_filters ? 'specificIndustry' AND COALESCE((p_filters->'specificIndustry'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.specific_industry IS NOT NULL AND TRIM(l.specific_industry) <> '''')');
  END IF;
  IF p_filters ? 'source' AND COALESCE((p_filters->'source'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.source IS NOT NULL AND TRIM(l.source) <> '''')');
  END IF;

  IF p_filters ? 'company' AND COALESCE((p_filters->'company'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.company IS NOT NULL AND TRIM(l.company) <> '''')');
  END IF;
  IF p_filters ? 'seniority' AND COALESCE((p_filters->'seniority'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.seniority IS NOT NULL AND TRIM(l.seniority) <> '''')');
  END IF;
  IF p_filters ? 'esp' AND COALESCE((p_filters->'esp'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.esp IS NOT NULL AND TRIM(l.esp) <> '''')');
  END IF;

  IF p_filters ? 'category' AND COALESCE((p_filters->'category'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.category IS NOT NULL AND TRIM(l.category) <> '''')');
  END IF;

  IF p_filters ? 'subcategory' AND COALESCE((p_filters->'subcategory'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.subcategory IS NOT NULL AND TRIM(l.subcategory) <> '''')');
  END IF;
  IF p_filters ? 'additionalCategory' AND COALESCE((p_filters->'additionalCategory'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.additional_category IS NOT NULL AND TRIM(l.additional_category) <> '''')');
  END IF;
  IF p_filters ? 'location' AND p_filters->'location' ? 'country' AND COALESCE((p_filters->'location'->'country'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.country IS NOT NULL AND TRIM(l.country) <> '''')');
  END IF;
  IF p_filters ? 'location' AND p_filters->'location' ? 'state' AND COALESCE((p_filters->'location'->'state'->>'includeUnknown')::boolean, false) THEN
    conditions := array_append(conditions, '(l.state IS NOT NULL AND TRIM(l.state) <> '''')');
  END IF;

  IF (p_filters->>'excludeEmptyName')::boolean IS TRUE THEN
    conditions := array_append(conditions, '(l.first_name IS NOT NULL AND l.first_name <> '''' OR l.last_name IS NOT NULL AND l.last_name <> '''')');
  END IF;
  IF (p_filters->>'excludeEmptyCompany')::boolean IS TRUE THEN
    conditions := array_append(conditions, '(l.company IS NOT NULL AND l.company <> '''')');
  END IF;

  IF p_filters ? 'companySize' THEN
    DECLARE cs_cond TEXT; BEGIN
      cs_cond := fn_handle_company_size(p_filters);
      IF cs_cond IS NOT NULL THEN
        conditions := array_append(conditions, cs_cond);
      END IF;
    END;
  END IF;

  IF p_filters ? 'revenue' THEN
    DECLARE
      rb JSONB := COALESCE(p_filters->'revenue'->'buckets', '[]'::jsonb);
      iu BOOLEAN := COALESCE((p_filters->'revenue'->>'includeUnknown')::boolean, false);
      rc TEXT[] := '{}'; b TEXT;
    BEGIN
      IF jsonb_array_length(rb) > 0 THEN
        FOR b IN SELECT jsonb_array_elements_text(rb) LOOP
          CASE b
            WHEN '<$1M' THEN rc := array_append(rc, '(l.annual_revenue >= 0 AND l.annual_revenue < 1000000)');
            WHEN '$1M-$10M' THEN rc := array_append(rc, '(l.annual_revenue >= 1000000 AND l.annual_revenue < 10000000)');
            WHEN '$10M-$50M' THEN rc := array_append(rc, '(l.annual_revenue >= 10000000 AND l.annual_revenue < 50000000)');
            WHEN '$50M-$100M' THEN rc := array_append(rc, '(l.annual_revenue >= 50000000 AND l.annual_revenue < 100000000)');
            WHEN '$100M-$500M' THEN rc := array_append(rc, '(l.annual_revenue >= 100000000 AND l.annual_revenue < 500000000)');
            WHEN '$500M+' THEN rc := array_append(rc, '(l.annual_revenue >= 500000000)');
            ELSE NULL;
          END CASE;
        END LOOP;
        conditions := array_append(conditions, '(' || array_to_string(rc, ' OR ') || ')');
      ELSIF iu THEN
        conditions := array_append(conditions, 'l.annual_revenue IS NOT NULL');
      END IF;
    END;
  END IF;

  -- KEYWORD — two modes:
  --   contains (default): substring across company/industries/overview.
  --   exact: whole-term matching across company, domain, category, subcategory,
  --     additional_category. Multi-word terms match as a word-boundaried phrase
  --     (plural-tolerant: "dry cleaner" also hits "dry cleaners" but NEVER bare
  --     "cleaner"); single words are word-START anchored so "house" catches
  --     "housecleaning" while "cleaner" does not catch "drycleaner".
  IF p_filters ? 'keyword' THEN
    DECLARE
      kw_inc_exact BOOLEAN := COALESCE(p_filters->'keyword'->>'includeMode', p_filters->'keyword'->>'matchMode', 'contains') = 'exact';
      kw_exc_exact BOOLEAN := COALESCE(p_filters->'keyword'->>'excludeMode', p_filters->'keyword'->>'matchMode', 'contains') = 'exact';
      kw_rx TEXT;
    BEGIN
    IF jsonb_array_length(COALESCE(p_filters->'keyword'->'include', '[]'::jsonb)) > 0 THEN
      IF kw_inc_exact THEN
        DECLARE kw_any TEXT[] := '{}'; BEGIN
          FOR v IN SELECT jsonb_array_elements_text(p_filters->'keyword'->'include') LOOP
            kw_rx := fn_exact_term_regex(v);
            kw_any := array_append(kw_any, format(
              '(l.company ~* %L OR l.domain ~* %L OR l.category ~* %L OR l.subcategory ~* %L OR l.additional_category ~* %L)',
              kw_rx, kw_rx, kw_rx, kw_rx, kw_rx));
          END LOOP;
          conditions := array_append(conditions, '(' || array_to_string(kw_any, ' OR ') || ')');
        END;
      ELSE
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'keyword'->'include') LOOP
          conditions := array_append(conditions, format(
            '(l.company ILIKE %L OR l.general_industry ILIKE %L OR l.specific_industry ILIKE %L OR l.company_overview ILIKE %L)',
            '%' || v || '%', '%' || v || '%', '%' || v || '%', '%' || v || '%'));
        END LOOP;
      END IF;
    END IF;
    IF jsonb_array_length(COALESCE(p_filters->'keyword'->'exclude', '[]'::jsonb)) > 0 THEN
      FOR v IN SELECT jsonb_array_elements_text(p_filters->'keyword'->'exclude') LOOP
        IF kw_exc_exact THEN
          kw_rx := fn_exact_term_regex(v);
          conditions := array_append(conditions, format(
            '(COALESCE(l.company, '''') !~* %L AND COALESCE(l.domain, '''') !~* %L AND COALESCE(l.category, '''') !~* %L AND COALESCE(l.subcategory, '''') !~* %L AND COALESCE(l.additional_category, '''') !~* %L)',
            kw_rx, kw_rx, kw_rx, kw_rx, kw_rx));
        ELSE
          conditions := array_append(conditions, format(
            '(COALESCE(l.company, '''') NOT ILIKE %L AND COALESCE(l.general_industry, '''') NOT ILIKE %L AND COALESCE(l.specific_industry, '''') NOT ILIKE %L AND COALESCE(l.company_overview, '''') NOT ILIKE %L)',
            '%' || v || '%', '%' || v || '%', '%' || v || '%', '%' || v || '%'));
        END IF;
      END LOOP;
    END IF;
    END;
  END IF;

  -- CATEGORY SEARCH: contains-match terms across category / subcategory /
  -- additional_category. Type "dry" -> matches "Dry cleaner", "Dry cleaning
  -- service", etc. Include = OR of the terms; exclude removes any match.
  -- Each side has its mode (includeMode / excludeMode, else matchMode):
  -- 'contains' (the default), 'exact' (whole term) or 'rule': the client term
  -- rule the push gate uses (fn_exclusion_term_regex), which the client
  -- prefill sets, so the Leads count and the push agree.
  IF p_filters ? 'categorySearch' THEN
    DECLARE
      cs_inc_exact BOOLEAN := COALESCE(p_filters->'categorySearch'->>'includeMode', p_filters->'categorySearch'->>'matchMode', 'contains') = 'exact';
      cs_exc_exact BOOLEAN := COALESCE(p_filters->'categorySearch'->>'excludeMode', p_filters->'categorySearch'->>'matchMode', 'contains') = 'exact';
      cs_inc_rule BOOLEAN := COALESCE(p_filters->'categorySearch'->>'includeMode', p_filters->'categorySearch'->>'matchMode', 'contains') = 'rule';
      cs_exc_rule BOOLEAN := COALESCE(p_filters->'categorySearch'->>'excludeMode', p_filters->'categorySearch'->>'matchMode', 'contains') = 'rule';
      cs_rx TEXT;
    BEGIN
      -- ONE alternation regex covering every term, tested once per column, instead
      -- of one condition PER TERM x 7 columns. Identical result set:
      --   OR over terms of (OR over cols: col ~ t)  ==  OR over cols of (col ~ t1|t2|...)
      --   AND over terms of (AND over cols: NOT col ~ t) == AND over cols of (NOT col ~ t1|t2|...)
      -- but 91 terms goes from 637 regex evaluations per row to 7. Same collapse
      -- migration 079 applied to fn_client_eligibility_conditions.
      IF jsonb_array_length(COALESCE(p_filters->'categorySearch'->'include', '[]'::jsonb)) > 0 THEN
        SELECT string_agg('(' || CASE WHEN cs_inc_exact THEN fn_exact_term_regex(x) WHEN cs_inc_rule THEN public.fn_exclusion_term_regex(x) ELSE fn_regex_escape(x) END || ')', '|')
          INTO cs_rx
          FROM jsonb_array_elements_text(p_filters->'categorySearch'->'include') AS x
         WHERE NULLIF(TRIM(x), '') IS NOT NULL;
        IF cs_rx IS NOT NULL THEN
          conditions := array_append(conditions, format(
            '(l.category ~* %L OR l.subcategory ~* %L OR l.additional_category ~* %L OR l.company ~* %L OR l.general_industry ~* %L OR l.specific_industry ~* %L OR l.company_overview ~* %L)',
            cs_rx, cs_rx, cs_rx, cs_rx, cs_rx, cs_rx, cs_rx));
        END IF;
      END IF;
      IF jsonb_array_length(COALESCE(p_filters->'categorySearch'->'exclude', '[]'::jsonb)) > 0 THEN
        SELECT string_agg('(' || CASE WHEN cs_exc_exact THEN fn_exact_term_regex(x) WHEN cs_exc_rule THEN public.fn_exclusion_term_regex(x) ELSE fn_regex_escape(x) END || ')', '|')
          INTO cs_rx
          FROM jsonb_array_elements_text(p_filters->'categorySearch'->'exclude') AS x
         WHERE NULLIF(TRIM(x), '') IS NOT NULL;
        IF cs_rx IS NOT NULL THEN
          conditions := array_append(conditions, format(
            '(COALESCE(l.category, '''') !~* %L AND COALESCE(l.subcategory, '''') !~* %L AND COALESCE(l.additional_category, '''') !~* %L AND COALESCE(l.company, '''') !~* %L AND COALESCE(l.general_industry, '''') !~* %L AND COALESCE(l.specific_industry, '''') !~* %L AND COALESCE(l.company_overview, '''') !~* %L)',
            cs_rx, cs_rx, cs_rx, cs_rx, cs_rx, cs_rx, cs_rx));
        END IF;
      END IF;
    END;
  END IF;

  -- CUSTOM TAGS: free-text substring match on leads.tags (any tag, not just
  -- client tags). Separate from the 'tags' (Client Tags) filter.
  IF p_filters ? 'customTags' THEN
    DECLARE ctg TEXT[] := '{}';
            ct_mi TEXT := COALESCE(p_filters->'customTags'->>'includeMode', 'contains');
            ct_me TEXT := COALESCE(p_filters->'customTags'->>'excludeMode', 'contains'); BEGIN
      IF jsonb_array_length(COALESCE(p_filters->'customTags'->'include', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'customTags'->'include') LOOP
          IF ct_mi = 'exact' THEN
            ctg := array_append(ctg, format('l.tags ~* %L', '(^|,)\s*' || fn_regex_escape(v) || '\s*(,|$)'));
          ELSE
            ctg := array_append(ctg, format('l.tags ILIKE %L', '%' || v || '%'));
          END IF;
        END LOOP;
        conditions := array_append(conditions, '(' || array_to_string(ctg, ' OR ') || ')');
      END IF;
      IF jsonb_array_length(COALESCE(p_filters->'customTags'->'exclude', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'customTags'->'exclude') LOOP
          IF ct_me = 'exact' THEN
            conditions := array_append(conditions, format('(l.tags IS NULL OR l.tags !~* %L)', '(^|,)\s*' || fn_regex_escape(v) || '\s*(,|$)'));
          ELSE
            conditions := array_append(conditions, format('(l.tags IS NULL OR l.tags NOT ILIKE %L)', '%' || v || '%'));
          END IF;
        END LOOP;
      END IF;
    END;
  END IF;

  -- WEBSITE / DOMAIN search: matches the website column, the domain column, OR
  -- the domain derived from the email (so it works even where domain is unset).
  IF p_filters ? 'website' THEN
    DECLARE wq TEXT[] := '{}'; dom TEXT := 'COALESCE(l.domain, split_part(lower(l.email), ''@'', 2))';
            wb_mi TEXT := COALESCE(p_filters->'website'->>'includeMode', 'contains');
            wb_me TEXT := COALESCE(p_filters->'website'->>'excludeMode', 'contains'); BEGIN
      IF jsonb_array_length(COALESCE(p_filters->'website'->'include', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'website'->'include') LOOP
          IF wb_mi = 'exact' THEN
            wq := array_append(wq, format('(LOWER(COALESCE(l.website, '''')) = LOWER(%L) OR ' || dom || ' = LOWER(%L))', v, v));
          ELSE
            wq := array_append(wq, format('(COALESCE(l.website, '''') ILIKE %L OR ' || dom || ' ILIKE %L)', '%' || v || '%', '%' || v || '%'));
          END IF;
        END LOOP;
        conditions := array_append(conditions, '(' || array_to_string(wq, ' OR ') || ')');
      END IF;
      IF jsonb_array_length(COALESCE(p_filters->'website'->'exclude', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'website'->'exclude') LOOP
          IF wb_me = 'exact' THEN
            conditions := array_append(conditions, format('(LOWER(COALESCE(l.website, '''')) <> LOWER(%L) AND ' || dom || ' <> LOWER(%L))', v, v));
          ELSE
            conditions := array_append(conditions, format('(COALESCE(l.website, '''') NOT ILIKE %L AND ' || dom || ' NOT ILIKE %L)', '%' || v || '%', '%' || v || '%'));
          END IF;
        END LOOP;
      END IF;
    END;
  END IF;

  -- EMAIL CONTAINS (weebly.com / .gov / walmart.com purge-style searches)
  IF p_filters ? 'emailContains' THEN
    DECLARE ec TEXT[] := '{}'; BEGIN
      IF jsonb_array_length(COALESCE(p_filters->'emailContains'->'include', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'emailContains'->'include') LOOP
          ec := array_append(ec, format('l.email ILIKE %L', '%' || v || '%'));
        END LOOP;
        conditions := array_append(conditions, '(' || array_to_string(ec, ' OR ') || ')');
      END IF;
      IF jsonb_array_length(COALESCE(p_filters->'emailContains'->'exclude', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'emailContains'->'exclude') LOOP
          conditions := array_append(conditions, format('l.email NOT ILIKE %L', '%' || v || '%'));
        END LOOP;
      END IF;
    END;
  END IF;

  -- EMAIL ENDS WITH ('.in', '.org', '@gmail.com' — client request 2026-09-18).
  -- OR within include; each exclude is an AND-NOT. Case-insensitive. NULL /
  -- blank / whitespace-only values are ignored (right(x, 0) = '' would match
  -- every row) and a non-array value is ignored rather than raising. No index
  -- (same cost class as emailContains).
  -- 118: INCLUDE values are grouped by length — one right(lower(l.email), N)
  -- = ANY (...) per distinct length, OR'd — instead of one test per value.
  -- Same rows; a 50-ending include measured 8.25 s -> 1.12 s on a 2% sample.
  -- EXCLUDES deliberately stay one condition per value: Postgres runs those
  -- cheap quals first and the first excluded ending that matches (usually
  -- .com) rejects the lead after a single lower()+right(); grouped, the same
  -- 56-value exclude list measured 1.7x slower.
  IF p_filters ? 'emailSuffix' THEN
    DECLARE es TEXT[]; sv TEXT; BEGIN
      IF jsonb_typeof(p_filters->'emailSuffix'->'include') = 'array' THEN
        SELECT array_agg(format('right(lower(l.email), %s) = ANY (%L::text[])', g.len, g.vals) ORDER BY g.len)
          INTO es
          FROM (SELECT length(s.sv) AS len, array_agg(DISTINCT s.sv ORDER BY s.sv) AS vals
                  FROM (SELECT lower(btrim(x.val, E' \t\n\r' || chr(160))) AS sv
                          FROM jsonb_array_elements_text(p_filters->'emailSuffix'->'include') AS x(val)) s
                 WHERE s.sv <> ''
                 GROUP BY length(s.sv)) g;
        IF array_length(es, 1) > 0 THEN
          conditions := array_append(conditions, '(' || array_to_string(es, ' OR ') || ')');
        END IF;
      END IF;
      IF jsonb_typeof(p_filters->'emailSuffix'->'exclude') = 'array' THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'emailSuffix'->'exclude') LOOP
          sv := lower(btrim(v, E' \t\n\r' || chr(160))); CONTINUE WHEN sv IS NULL OR sv = '';
          conditions := array_append(conditions, format('right(lower(l.email), %s) <> %L', length(sv), sv));
        END LOOP;
      END IF;
    END;
  END IF;

  -- DOMAIN ENDS WITH: judged on the HOST of the company domain. leads.domain is
  -- not clean — ~3.3% of rows hold a URL ('https://x.com/', 'x.com/contact-us',
  -- 'x.in/usa/…?srsltid=…'; all written by the Bison sync, which does not
  -- normalise) — and a raw suffix test would miss those on include and LEAK
  -- them on exclude (111, review finding). So: scheme stripped, cut at the first
  -- '/', '?', '#', ':' or whitespace, trailing dot dropped. A NULL/empty domain
  -- falls back to the email's domain (Website-chip rule), so a lead is never
  -- silently dropped for lacking one.
  -- 119: the host expression (two regexp_replace calls, ~2.4 µs a lead) is the
  -- cost, so each side (include, exclude) is ONE condition built to compute it
  -- as few times as possible. First an ending that ends with another listed
  -- ending is dropped ('.co.uk' when '.uk' is listed — it adds nothing to an OR,
  -- or to an AND of NOTs). Then, with N endings over L distinct lengths:
  --   * N >= 31*(L-1): 118's grouped form, one right(<host>, len) = ANY ('{…}')
  --     per length — L host evaluations, each a hashed lookup;
  --   * otherwise: <host> LIKE ANY ('{%<ending>,…}') — ONE host evaluation, then
  --     each pattern in turn (~0.078 µs each; 31 patterns ≈ one host).
  -- An exclude is NOT (…) of the same. 118 ran the host once per include
  -- length and once per EXCLUDE VALUE (56 excludes = 56 host evaluations).
  -- Measured 2026-10-23 (counts, full table, 2 workers): 20 endings over 6
  -- lengths 42.8 s -> 14.6 s; 56 excludes 23.6 s -> 13.2 s; and the grouped
  -- form keeps long same-length lists (all 213 country endings) at 118's speed,
  -- where LIKE ANY alone was 2.6x slower. Both forms select the same rows
  -- (verified on every lead). LIKE's wildcards (% and _) and its escape (\)
  -- are escaped in each ending, so an ending matches literally.
  IF p_filters ? 'domainSuffix' THEN
    DECLARE dside TEXT; dall TEXT[]; dv TEXT[]; dn INT; dl INT; dgrp TEXT[]; dpat TEXT[]; dcond TEXT;
            dcol TEXT := 'rtrim(regexp_replace(regexp_replace(lower(btrim(COALESCE(NULLIF(btrim(l.domain), ''''), split_part(l.email, ''@'', 2)))), ''^[a-z][a-z0-9+.-]*://'', ''''), ''[/?#:[:space:]].*$'', ''''), ''.'')'; BEGIN
      FOREACH dside IN ARRAY ARRAY['include', 'exclude'] LOOP
        CONTINUE WHEN jsonb_typeof(p_filters->'domainSuffix'->dside) IS DISTINCT FROM 'array';
        SELECT array_agg(DISTINCT q.dval ORDER BY q.dval)
          INTO dall
          FROM (SELECT lower(btrim(x.val, E' \t\n\r' || chr(160))) AS dval
                  FROM jsonb_array_elements_text(p_filters->'domainSuffix'->dside) AS x(val)) q
         WHERE q.dval <> '';
        CONTINUE WHEN dall IS NULL;
        -- Drop an ending that ends with another listed ending: it adds nothing.
        SELECT array_agg(a.dval ORDER BY a.dval)
          INTO dv
          FROM unnest(dall) AS a(dval)
         WHERE NOT EXISTS (SELECT 1 FROM unnest(dall) AS b(dval)
                            WHERE length(b.dval) < length(a.dval)
                              AND right(a.dval, length(b.dval)) = b.dval);
        dn := array_length(dv, 1);
        SELECT count(DISTINCT length(c.dval)) INTO dl FROM unnest(dv) AS c(dval);
        IF dn >= 31 * (dl - 1) THEN
          SELECT array_agg(format('right(%s, %s) = ANY (%L::text[])', dcol, g.glen, g.gvals) ORDER BY g.glen)
            INTO dgrp
            FROM (SELECT length(e.dval) AS glen, array_agg(e.dval ORDER BY e.dval) AS gvals
                    FROM unnest(dv) AS e(dval)
                   GROUP BY length(e.dval)) g;
          dcond := '(' || array_to_string(dgrp, ' OR ') || ')';
        ELSE
          SELECT array_agg('%' || replace(replace(replace(f.dval, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') ORDER BY f.dval)
            INTO dpat
            FROM unnest(dv) AS f(dval);
          dcond := format('(%s LIKE ANY (%L::text[]))', dcol, dpat);
        END IF;
        conditions := array_append(conditions, CASE dside WHEN 'include' THEN dcond ELSE '(NOT ' || dcond || ')' END);
      END LOOP;
    END;
  END IF;

  -- DESELECTED ROWS. "Select all N" then unchecking a few is "everything
  -- matching, MINUS these ids" — the ids are sent with the action (export,
  -- delete, push), never saved in a preset or a shared link. Every consumer
  -- reads this function, so one branch keeps them all honest: an export cannot
  -- ship a row the operator unchecked, and a delete cannot remove it.
  -- Guarded to real uuids so a malformed id is dropped rather than casting the
  -- whole array and failing the query. 1,000 is the cap the UI enforces.
  IF p_filters ? 'excludeIds' THEN
    DECLARE ex_ids TEXT;
    BEGIN
      SELECT array_agg(x)::text INTO ex_ids
        FROM (SELECT x FROM jsonb_array_elements_text(p_filters->'excludeIds') x
               WHERE x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               LIMIT 1000) s(x);
      IF ex_ids IS NOT NULL THEN
        conditions := array_append(conditions, format('NOT (l.id = ANY (%L::uuid[]))', ex_ids));
      END IF;
    END;
  END IF;

  -- TAGS (Bison comma-separated tags: client tags, ESP tags, ...)
  IF p_filters ? 'tags' THEN
    DECLARE tg TEXT[] := '{}';
            tg_mi TEXT := COALESCE(p_filters->'tags'->>'includeMode', 'contains');
            tg_me TEXT := COALESCE(p_filters->'tags'->>'excludeMode', 'contains'); BEGIN
      IF jsonb_array_length(COALESCE(p_filters->'tags'->'include', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'tags'->'include') LOOP
          IF tg_mi = 'exact' THEN
            tg := array_append(tg, format('l.tags ~* %L', '(^|,)\s*' || fn_regex_escape(v) || '\s*(,|$)'));
          ELSE
            tg := array_append(tg, format('l.tags ILIKE %L', '%' || v || '%'));
          END IF;
        END LOOP;
        conditions := array_append(conditions, '(' || array_to_string(tg, ' OR ') || ')');
      END IF;
      IF jsonb_array_length(COALESCE(p_filters->'tags'->'exclude', '[]'::jsonb)) > 0 THEN
        FOR v IN SELECT jsonb_array_elements_text(p_filters->'tags'->'exclude') LOOP
          IF tg_me = 'exact' THEN
            conditions := array_append(conditions, format('(l.tags IS NULL OR l.tags !~* %L)', '(^|,)\s*' || fn_regex_escape(v) || '\s*(,|$)'));
          ELSE
            conditions := array_append(conditions, format('(l.tags IS NULL OR l.tags NOT ILIKE %L)', '%' || v || '%'));
          END IF;
        END LOOP;
      END IF;
    END;
  END IF;

  -- GLOBAL SEARCH: comma-separated terms OR'd across email/company/name/domain/categories
  IF p_filters ? 'globalSearch' AND TRIM(COALESCE(p_filters->>'globalSearch', '')) <> '' THEN
    DECLARE gs TEXT[] := '{}'; term TEXT; BEGIN
      FOREACH term IN ARRAY string_to_array(p_filters->>'globalSearch', ',') LOOP
        term := TRIM(term);
        IF term <> '' THEN
          gs := array_append(gs, format(
            '(l.email ILIKE %L OR l.company ILIKE %L OR l.first_name ILIKE %L OR l.last_name ILIKE %L OR l.domain ILIKE %L OR l.category ILIKE %L OR l.subcategory ILIKE %L)',
            '%' || term || '%', '%' || term || '%', '%' || term || '%', '%' || term || '%', '%' || term || '%', '%' || term || '%', '%' || term || '%'));
        END IF;
      END LOOP;
      IF array_length(gs, 1) > 0 THEN
        conditions := array_append(conditions, '(' || array_to_string(gs, ' OR ') || ')');
      END IF;
    END;
  END IF;

  -- EMAIL SIDE (send-to-Bison split): 'b2c' = freemail domain, 'b2b' = business
  IF COALESCE(p_filters->>'emailSide', '') = 'b2c' THEN
    conditions := array_append(conditions, 'split_part(lower(l.email), ''@'', 2) IN (SELECT domain FROM freemail_domains)');
  ELSIF COALESCE(p_filters->>'emailSide', '') = 'b2b' THEN
    conditions := array_append(conditions, 'split_part(lower(l.email), ''@'', 2) NOT IN (SELECT domain FROM freemail_domains)');
  END IF;

  -- EMAIL TYPE (same logic as fn_filter_leads_v2)
  IF p_filters ? 'emailType' THEN
    DECLARE
      want_personal BOOLEAN := COALESCE((p_filters->'emailType'->>'personal')::boolean, true);
      want_general  BOOLEAN := COALESCE((p_filters->'emailType'->>'general')::boolean, true);
    BEGIN
      IF want_personal AND NOT want_general THEN
        conditions := array_append(conditions, 'l.email_type = ''personal''');
      ELSIF want_general AND NOT want_personal THEN
        conditions := array_append(conditions, 'l.email_type = ''general''');
      ELSIF NOT want_personal AND NOT want_general THEN
        conditions := array_append(conditions, 'false');
      END IF;
    END;
  END IF;

  -- COMMERCIAL CLEANING CLIENT: exclude leads whose title matches the default
  -- exclusion list (whole-word, plural-tolerant). Leads without a title stay.
  IF COALESCE((p_filters->>'commercialCleaning')::boolean, false) THEN
    DECLARE cc_rx TEXT; BEGIN
      SELECT string_agg('(' || fn_whole_term_regex(term) || ')', '|') INTO cc_rx
      FROM commercial_cleaning_excluded_titles;
      IF cc_rx IS NOT NULL THEN
        conditions := array_append(conditions, format('(l.title IS NULL OR TRIM(l.title) = '''' OR l.title !~* %L)', cc_rx));
      END IF;
    END;
  END IF;

  -- LOCATION TARGETS: entity-based hierarchy targeting (migration 066).
  -- {include:[{country,state,city}], exclude:[...]} — exact normalized
  -- matching, exclusions override inclusions.
  IF p_filters ? 'locationTargets' THEN
    DECLARE lt_inc TEXT[] := '{}'; lt_c TEXT; lt_e JSONB; BEGIN
      IF jsonb_array_length(COALESCE(p_filters->'locationTargets'->'include', '[]'::jsonb)) > 0 THEN
        FOR lt_e IN SELECT jsonb_array_elements(p_filters->'locationTargets'->'include') LOOP
          lt_c := fn_location_entry_condition(lt_e, false);
          IF lt_c IS NOT NULL THEN lt_inc := array_append(lt_inc, lt_c); END IF;
        END LOOP;
        IF array_length(lt_inc, 1) > 0 THEN
          conditions := array_append(conditions, '(' || array_to_string(lt_inc, ' OR ') || ')');
        END IF;
      END IF;
      IF jsonb_array_length(COALESCE(p_filters->'locationTargets'->'exclude', '[]'::jsonb)) > 0 THEN
        FOR lt_e IN SELECT jsonb_array_elements(p_filters->'locationTargets'->'exclude') LOOP
          lt_c := fn_location_entry_condition(lt_e, true);
          IF lt_c IS NOT NULL THEN conditions := array_append(conditions, lt_c); END IF;
        END LOOP;
      END IF;
    END;
  END IF;

  -- CLIENT TARGETING: full per-client rule set (send-preview / push-worker)
  IF COALESCE(p_filters->>'applyClientTargeting', '') <> '' THEN
    conditions := conditions || fn_client_eligibility_conditions(p_filters->>'applyClientTargeting');
  END IF;

  -- SILENT GATES: leads confidently outside supported countries, and leads in
  -- the unresolved-location review queue, are hidden from search + campaigns
  -- unless explicitly overridden.
  IF NOT COALESCE((p_filters->>'includeUnsupported')::boolean, false) THEN
    conditions := array_append(conditions, '(l.location_status IS DISTINCT FROM ''unsupported'')');
  END IF;
  IF NOT COALESCE((p_filters->>'includeUnresolved')::boolean, false) THEN
    conditions := array_append(conditions, '(l.location_status IS DISTINCT FROM ''unresolved'')');
  END IF;

  -- COLUMN FILTERS — the spreadsheet-style dropdown on each table header
  -- (2026-08-25). Shape: {"state": ["Nevada","Utah"], "esp": ["google"]}.
  --
  -- Semantics deliberately match a spreadsheet: the array is a KEEP-list of
  -- values the user left ticked, so an ABSENT or EMPTY array means "no
  -- constraint on this column", never "match nothing" — unticking everything
  -- would otherwise silently empty the table with no filter chip to explain it.
  --
  -- '__BLANK__' is the sentinel for NULL/empty, so rows with no value can be
  -- kept or dropped like any other value rather than being unfilterable.
  IF p_filters ? 'columnFilters' THEN
    DECLARE
      cf_col TEXT; cf_want TEXT[]; cf_blank BOOLEAN; cf_vals TEXT[]; cf_cond TEXT;
    BEGIN
      FOR cf_col IN SELECT jsonb_object_keys(p_filters->'columnFilters') LOOP
        -- Column names are never taken on trust: anything outside this fixed
        -- set is skipped, so a crafted payload cannot reach the SQL text. %I
        -- quotes the identifier on top of that.
        IF cf_col NOT IN (
          'source','title','company','city','state','email_type','esp','category',
          'subcategory','validation_status','replies','country','seniority',
          'general_industry','specific_industry','company_size','location_status',
          'additional_category','postal_code','annual_revenue'
        ) THEN
          CONTINUE;
        END IF;

        SELECT array_agg(x) INTO cf_want
          FROM jsonb_array_elements_text(p_filters->'columnFilters'->cf_col) x;
        IF cf_want IS NULL OR array_length(cf_want, 1) IS NULL THEN CONTINUE; END IF;

        cf_blank := '__BLANK__' = ANY(cf_want);
        SELECT array_agg(x) INTO cf_vals FROM unnest(cf_want) x WHERE x <> '__BLANK__';

        cf_cond := NULL;
        IF cf_vals IS NOT NULL AND array_length(cf_vals, 1) > 0 THEN
          cf_cond := format('TRIM(l.%I::text) = ANY(%L::text[])', cf_col, cf_vals);
        END IF;
        IF cf_blank THEN
          cf_cond := COALESCE(cf_cond || ' OR ', '')
                  || format('l.%I IS NULL OR TRIM(l.%I::text) = ''''', cf_col, cf_col);
        END IF;
        IF cf_cond IS NOT NULL THEN
          conditions := array_append(conditions, '(' || cf_cond || ')');
        END IF;
      END LOOP;
    END;
  END IF;

  -- SUPPRESSED ADDRESSES (091): permanently do-not-contact, hidden from browse
  -- and every export by default. includeSuppressed:true is the deliberate
  -- escape hatch for reviewing what has been suppressed.
  IF NOT COALESCE((p_filters->>'includeSuppressed')::boolean, false) THEN
    conditions := array_append(conditions, '(l.is_suppressed = false)');
  END IF;

  RETURN conditions;
END;
$function$;

-- The end state, or nothing.
DO $$
DECLARE
  gate_tpl CONSTANT text := '(COALESCE(l.category, '''') !~* %L AND COALESCE(l.subcategory, '''') !~* %L AND COALESCE(l.additional_category, '''') !~* %L AND COALESCE(l.company, '''') !~* %L AND COALESCE(l.general_industry, '''') !~* %L AND COALESCE(l.specific_industry, '''') !~* %L)';
  inc_tpl CONSTANT text := '(l.category ~* %L OR l.subcategory ~* %L OR l.additional_category ~* %L OR l.company ~* %L OR l.general_industry ~* %L OR l.specific_industry ~* %L OR l.company_overview ~* %L)';
  exc_tpl CONSTANT text := '(COALESCE(l.category, '''') !~* %L AND COALESCE(l.subcategory, '''') !~* %L AND COALESCE(l.additional_category, '''') !~* %L AND COALESCE(l.company, '''') !~* %L AND COALESCE(l.general_industry, '''') !~* %L AND COALESCE(l.specific_industry, '''') !~* %L AND COALESCE(l.company_overview, '''') !~* %L)';
  bad text;
  c record;
  old_rx text;
  new_rx text;
  old_cond text;
  new_cond text;
  want text[];
  got text[];
  n_clients int := 0;
  n_changed int := 0;
BEGIN
  -- 1. The rule, case by case (term, text, does the term match the text). The
  --    same cases, and more, are in scripts/fixtures/term-rule-cases.json.
  SELECT string_agg(format('%s in %s', v.term, v.txt), '; ') INTO bad
    FROM (VALUES
      ('pub', 'Riverside Public Library', false), ('pub', 'Certified public accountant', false), ('pub', 'Brewpub', false),
      ('pub', 'Joe''s Pub & Grill', true), ('bar', 'Sports Bars', true), ('bar', 'bar_and_grill', true), ('bar', 'BAR', true),
      ('bar', 'Joe''s Barbershop', false), ('bar', 'Subaru Dealer', false), ('bar', 'Barringford Dental', false),
      ('spa', 'Day Spas', true), ('spa', 'day_spa', true), ('spa', 'Aerospace', false),
      ('car', 'Car-Wash', true), ('car', 'Home Care', false), ('car', 'Comfort Cares', false),
      ('inn', 'Lakeside Inn Express', true), ('inn', 'Brinnville Dental', false),
      ('deli', 'Delis & More', true), ('deli', 'Same-day delivery', false), ('deli', 'Delies', false),
      ('mall', 'Outlet Mall', true), ('mall', 'Small Business', false), ('hoa', 'Twin Shoals HOA', true), ('hoa', 'Shoals', false),
      ('at&t', 'AT&T Store', true), ('at&t', 'at T-Series', false), ('n/a', 'N/A', true), ('n/a', 'Bank, N.A.', false),
      ('co.', 'Acme Co. Ltd', true), ('co.', 'Acme Corp', false),
      ('bus', 'Buses', true), ('bus', 'Buss Ford', false), ('glass', 'Glasses Express', true), ('box', 'Boxes Unlimited', true),
      ('lunch', 'School Lunches', true), ('bars', 'Bar', false),
      ('pre k', 'Pre K Academy', true), ('pre k', E'Pre\tK Academy', true), ('pre k', E'Pre K Academy', true), ('pre k', 'Pre-K Academy', false),
      ('café', 'CAFÉ RIO', true), ('cafe', 'Café Rio', false),
      ('bar', E'Bar² Lounge', true), ('bar', E'BarⅫ Lounge', true), ('cafe', E'Café Rio', true),
      ('bar', E'١bar', false), ('inn', E'İnn Express', false),
      ('club', 'Pine Hollow Country Club', true), ('barber', 'Barber School', true), ('cleaning', 'Drycleaning Express', true),
      ('cleaning', 'CleaningCo LLC', true), ('car wash', 'Oscar Washington Law', true), ('restaurant', 'mexican_restaurant', true),
      ('shane co.', 'Shane Co. Jewelers', true), ('shane co.', 'Shane Cox Jewelers', false), ('fast food', 'Fast-Food', false)
    ) AS v(term, txt, hit)
   WHERE (v.txt ~* public.fn_exclusion_term_regex(v.term)) IS DISTINCT FROM v.hit;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '164: the term rule answers these cases wrongly: %', bad;
  END IF;
  IF public.fn_exclusion_term_regex('') IS NOT NULL OR public.fn_exclusion_term_regex(E' \t ') IS NOT NULL
     OR public.fn_exclusion_term_regex(NULL) IS NOT NULL THEN
    RAISE EXCEPTION '164: a blank term must give no regex';
  END IF;
  IF public.fn_exclusion_term_regex('restaurants') IS DISTINCT FROM public.fn_regex_escape('restaurants')
     OR public.fn_exclusion_term_regex('shane co.') IS DISTINCT FROM public.fn_regex_escape('shane co.') THEN
    RAISE EXCEPTION '164: a term of 6 characters or more must stay fn_regex_escape''s substring match';
  END IF;

  -- 2. Every client. The gate: the old conditions with only the term condition
  --    rebuilt by the helper (on a re-run there is nothing left to rebuild),
  --    and the new alternation compiles and runs. The Leads filter: the same
  --    for applyClientTargeting, unchanged in 'contains' and 'exact' mode, and
  --    the gate's alternation on its seven columns in 'rule' mode.
  FOR c IN SELECT b.*, k.terms FROM _term_rule_before b JOIN _term_rule_clients k USING (tag) ORDER BY b.tag LOOP
    n_clients := n_clients + 1;
    SELECT string_agg('(' || public.fn_regex_escape(x) || ')', '|'),
           string_agg('(' || public.fn_exclusion_term_regex(x) || ')', '|')
      INTO old_rx, new_rx
      FROM unnest(c.terms) x WHERE btrim(x) <> '';
    old_cond := CASE WHEN old_rx IS NOT NULL THEN format(gate_tpl, old_rx, old_rx, old_rx, old_rx, old_rx, old_rx) END;
    new_cond := CASE WHEN new_rx IS NOT NULL THEN format(gate_tpl, new_rx, new_rx, new_rx, new_rx, new_rx, new_rx) END;
    IF new_rx IS NOT NULL THEN
      PERFORM 'a' ~* new_rx;
    END IF;
    want := ARRAY(SELECT CASE WHEN e IS NOT DISTINCT FROM old_cond THEN new_cond ELSE e END
                    FROM unnest(c.gate) WITH ORDINALITY u(e, i)
                   WHERE NOT (e IS NOT DISTINCT FROM old_cond AND new_cond IS NULL)
                   ORDER BY i);
    got := public.fn_client_eligibility_conditions(c.tag);
    IF got IS DISTINCT FROM want THEN
      RAISE EXCEPTION '164: the gate for % changed beyond its term condition', c.tag;
    END IF;
    IF got IS DISTINCT FROM c.gate THEN
      n_changed := n_changed + 1;
    END IF;
    want := ARRAY(SELECT CASE WHEN e IS NOT DISTINCT FROM old_cond THEN new_cond ELSE e END
                    FROM unnest(c.apply) WITH ORDINALITY u(e, i)
                   WHERE NOT (e IS NOT DISTINCT FROM old_cond AND new_cond IS NULL)
                   ORDER BY i);
    IF public.fn_lead_filter_conditions(jsonb_build_object('applyClientTargeting', c.tag)) IS DISTINCT FROM want THEN
      RAISE EXCEPTION '164: the Leads filter''s applyClientTargeting for % does not follow the gate', c.tag;
    END IF;
    IF public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
         'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'includeMode', 'contains', 'excludeMode', 'contains'))) IS DISTINCT FROM c.contains_mode
       OR public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
         'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'includeMode', 'exact', 'excludeMode', 'exact'))) IS DISTINCT FROM c.exact_mode
       OR public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
         'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'matchMode', 'exact'))) IS DISTINCT FROM c.match_mode THEN
      RAISE EXCEPTION '164: the Leads filter''s contains or exact mode changed for %''s terms', c.tag;
    END IF;
    IF new_rx IS NOT NULL THEN
      got := public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
               'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'includeMode', 'rule', 'excludeMode', 'rule')));
      IF NOT (format(inc_tpl, new_rx, new_rx, new_rx, new_rx, new_rx, new_rx, new_rx) = ANY (got)
              AND format(exc_tpl, new_rx, new_rx, new_rx, new_rx, new_rx, new_rx, new_rx) = ANY (got))
         OR public.fn_lead_filter_conditions(jsonb_build_object('categorySearch', jsonb_build_object(
              'include', to_jsonb(c.terms), 'exclude', to_jsonb(c.terms), 'matchMode', 'rule'))) IS DISTINCT FROM got THEN
        RAISE EXCEPTION '164: the Leads filter''s rule mode does not give the gate''s alternation for %', c.tag;
      END IF;
    END IF;
  END LOOP;
  IF n_clients = 0 THEN
    RAISE EXCEPTION '164: no client was checked';
  END IF;

  -- 3. Both functions keep their owner, grants, volatility, settings and SECURITY DEFINER, and run the bodies written above.
  SELECT string_agg(a.fn::regprocedure::text, ', ') INTO bad
    FROM _term_rule_attrs a JOIN pg_proc p ON p.oid = a.fn
   WHERE (p.proowner, p.provolatile, p.prosecdef, p.proconfig, p.proacl::text)
         IS DISTINCT FROM (a.proowner, a.provolatile, a.prosecdef, a.proconfig, a.acl);
  IF bad IS NOT NULL OR (SELECT count(*) FROM _term_rule_attrs) <> 2 THEN
    RAISE EXCEPTION '164: the owner, grants or attributes changed for: %', coalesce(bad, 'a function that is missing');
  END IF;
  IF (SELECT md5(regexp_replace(btrim(p.prosrc), '\s+', ' ', 'g')) FROM pg_proc p
       WHERE p.oid = 'public.fn_client_eligibility_conditions(text)'::regprocedure) <> 'd1d7b53aba038bbf329bb1b4095b0fa4'
     OR (SELECT md5(regexp_replace(btrim(p.prosrc), '\s+', ' ', 'g')) FROM pg_proc p
          WHERE p.oid = 'public.fn_lead_filter_conditions(jsonb)'::regprocedure) <> '27b83e813e0c5146de587bff69e2ea47' THEN
    RAISE EXCEPTION '164: the gate or the Leads filter does not run the body written here';
  END IF;

  -- 4. The helper: IMMUTABLE, not SECURITY DEFINER, for postgres and service_role only.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.fn_exclusion_term_regex(text)'::regprocedure
                    AND p.provolatile = 'i' AND NOT p.prosecdef AND p.proowner = 'postgres'::regrole)
     OR has_function_privilege('anon', 'public.fn_exclusion_term_regex(text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_exclusion_term_regex(text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.fn_exclusion_term_regex(text)', 'EXECUTE')
     OR NOT has_function_privilege('postgres', 'public.fn_exclusion_term_regex(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '164: fn_exclusion_term_regex must be IMMUTABLE, owned by postgres and run by postgres and service_role only';
  END IF;

  RAISE NOTICE '164: % clients checked; the term rule changed the gate of % of them', n_clients, n_changed;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
