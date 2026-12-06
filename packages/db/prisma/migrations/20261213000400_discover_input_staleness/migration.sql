BEGIN;

-- Re-scoring inputs. A revision also records a digest of the tenant's economics
-- and business facts, so a later change to either marks the match stale. Capacity
-- staleness needs no stored digest: the current window quote is compared with the
-- capacity state the revision recorded.

ALTER TABLE public.opportunity_score_revision
  ADD COLUMN economics_basis text,
  ADD COLUMN fact_basis text;

CREATE FUNCTION public.discover_economics_basis(p_tenant uuid)
RETURNS text LANGUAGE sql STABLE SET search_path TO pg_catalog SET TimeZone TO 'UTC' AS $$
  SELECT coalesce(md5(string_agg(e.id::text || ':' || coalesce(e.superseded_at::text, '-'), ',' ORDER BY e.id)), 'none')
  FROM public.business_economics e WHERE e.tenant_id = p_tenant
$$;

CREATE FUNCTION public.discover_fact_basis(p_tenant uuid)
RETURNS text LANGUAGE sql STABLE SET search_path TO pg_catalog SET TimeZone TO 'UTC' AS $$
  SELECT coalesce(md5(string_agg(f.id::text || ':' || coalesce(f.superseded_at::text, '-')
         || ':' || coalesce(f.valid_until::text, '-') || ':' || f.verification_state, ',' ORDER BY f.id)), 'none')
  FROM public.business_fact f WHERE f.tenant_id = p_tenant
$$;

-- Fills the basis when a revision is written, so every write path records it.
CREATE FUNCTION public.discover_revision_basis_fill() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NEW.economics_basis IS NULL THEN
    NEW.economics_basis := public.discover_economics_basis(NEW.tenant_id);
  END IF;
  IF NEW.fact_basis IS NULL THEN
    NEW.fact_basis := public.discover_fact_basis(NEW.tenant_id);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER opportunity_score_revision_basis_fill
  BEFORE INSERT ON public.opportunity_score_revision
  FOR EACH ROW EXECUTE FUNCTION public.discover_revision_basis_fill();

CREATE OR REPLACE FUNCTION public.discover_stale_reasons(p_tenant uuid, p_match uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  WITH m AS (
    SELECT om.* FROM public.opportunity_match om WHERE om.tenant_id = p_tenant AND om.id = p_match
  ), b AS (
    SELECT r.* FROM public.opportunity_score_revision r
    WHERE r.tenant_id = p_tenant AND r.opportunity_match_id = p_match
    ORDER BY r.revision DESC LIMIT 1
  )
  SELECT coalesce(jsonb_agg(reason ORDER BY reason), '[]'::jsonb) FROM (
    SELECT 'SIGNAL_REVISED' AS reason FROM b, m
      JOIN public.demand_signal s ON s.tenant_id = p_tenant AND s.id = m.demand_signal_id
      WHERE s.revision <> b.signal_revision
    UNION ALL
    SELECT 'SCORING_CONFIG_CHANGED' FROM b
      WHERE b.scoring_version <> (SELECT coalesce(max(sc.version), 0) FROM public.scoring_config sc WHERE sc.tenant_id = p_tenant)
    UNION ALL
    SELECT 'EVIDENCE_CHANGED' FROM b, m
      WHERE b.evidence_count <> public.discover_evidence_count(p_tenant,
        CASE WHEN m.offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
        coalesce(m.offering_id, m.capability_id))
    UNION ALL
    SELECT 'TARGET_CHANGED' FROM b, m
      WHERE b.target_basis <> public.discover_target_basis(p_tenant, m.offering_id, m.capability_id)
    UNION ALL
    SELECT 'ECONOMICS_CHANGED' FROM b
      WHERE b.economics_basis IS NOT NULL AND b.economics_basis <> public.discover_economics_basis(p_tenant)
    UNION ALL
    SELECT 'FACT_CHANGED' FROM b
      WHERE b.fact_basis IS NOT NULL AND b.fact_basis <> public.discover_fact_basis(p_tenant)
    UNION ALL
    -- Capacity is judged for offering targets with a requested window. Capability
    -- targets have no single window, so they are not judged here.
    SELECT 'CAPACITY_CHANGED' FROM b, m
      WHERE m.requested_units IS NOT NULL AND m.offering_id IS NOT NULL
        AND b.capacity_state <> (
          public.capacity_window_check(p_tenant, m.offering_id, m.requested_units, m.window_start, m.window_end) ->> 'state'
        )
  ) changed(reason)
$$;

REVOKE EXECUTE ON FUNCTION public.discover_economics_basis(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.discover_fact_basis(uuid) FROM PUBLIC;
ALTER FUNCTION public.discover_economics_basis(uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_fact_basis(uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_stale_reasons(uuid, uuid) OWNER TO demandda_workspace_guard;

COMMIT;
