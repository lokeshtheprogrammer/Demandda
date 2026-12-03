BEGIN;

-- Multi-resource capacity planning. An offering can draw on several linked
-- resources, each with its own conversion factor
-- (resource_qty_per_offering_unit). capacity_window_check applies the same
-- arithmetic and window rule as the reserve operation, without writing: a
-- request for N offering units needs N x factor of every linked resource whose
-- single window covers the whole request. Discovery uses it for the capacity
-- gate, and the plan function exposes it as a read-only quote.

CREATE FUNCTION public.capacity_window_check(
  p_tenant uuid,
  p_offering uuid,
  p_units numeric,
  p_from timestamptz,
  p_until timestamptz
) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  WITH linked AS (
    SELECT link.capacity_id,
           link.resource_qty_per_offering_unit AS factor,
           link.resource_unit_code AS unit_code,
           cap.name, cap.available_qty, cap.reserved_qty, cap.verification_state,
           cap.period_start, cap.period_end,
           p_units * link.resource_qty_per_offering_unit AS need
    FROM public.offering_capacity_link link
    JOIN public.operational_capacity cap
      ON cap.tenant_id = link.tenant_id AND cap.id = link.capacity_id
    WHERE link.tenant_id = p_tenant
      AND link.offering_id = p_offering
      AND cap.withdrawn_at IS NULL
      AND cap.period_start <= p_from
      AND cap.period_end >= p_until
  ), judged AS (
    SELECT linked.*, CASE
        WHEN available_qty IS NULL THEN 'UNKNOWN_QUANTITY'
        WHEN reserved_qty + need > available_qty THEN 'INSUFFICIENT'
        WHEN verification_state <> 'VERIFIED' THEN 'UNVERIFIED'
        ELSE 'FEASIBLE'
      END AS resource_state
    FROM linked
  )
  SELECT jsonb_build_object(
    'state', CASE
      WHEN NOT EXISTS (SELECT 1 FROM judged) THEN 'NO_CAPACITY'
      WHEN EXISTS (SELECT 1 FROM judged WHERE resource_state = 'INSUFFICIENT') THEN 'INSUFFICIENT'
      WHEN EXISTS (SELECT 1 FROM judged WHERE resource_state = 'UNKNOWN_QUANTITY') THEN 'UNKNOWN_QUANTITY'
      WHEN EXISTS (SELECT 1 FROM judged WHERE resource_state = 'UNVERIFIED') THEN 'UNVERIFIED'
      ELSE 'FEASIBLE'
    END,
    'units', p_units::text,
    'from', p_from,
    'until', p_until,
    'resources', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'capacityId', capacity_id,
        'name', name,
        'unitCode', unit_code,
        'factor', factor::text,
        'need', need::text,
        'available', available_qty::text,
        'reserved', reserved_qty::text,
        'remaining', (available_qty - reserved_qty - need)::text,
        'verification', verification_state,
        'state', resource_state,
        'windowFrom', period_start,
        'windowUntil', period_end
      ) ORDER BY name, capacity_id)
      FROM judged
    ), '[]'::jsonb)
  )
$$;

ALTER FUNCTION public.capacity_window_check(uuid, uuid, numeric, timestamptz, timestamptz) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.capacity_window_check(uuid, uuid, numeric, timestamptz, timestamptz) FROM PUBLIC;

-- Read-only plan for one offering: its linked resources with conversion
-- factors, the capacity windows that could still be linked, and an optional
-- quote. Any active member may read; links are created by workspace_capacity_ops.
CREATE FUNCTION public.workspace_capacity_plan(
  session_digest text,
  workspace_id uuid,
  offering_id uuid,
  request jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_id uuid;
  workspace_status public.tenant_status;
  product public.business_offering%ROWTYPE;
  qty_re text := '^[0-9]{1,14}(\.[0-9]{1,6})?$';
  units_val numeric;
  req_from timestamptz;
  req_until timestamptz;
  quote jsonb;
BEGIN
  SELECT s.user_id INTO identity_id
  FROM public.identity_session s
  JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest
    AND s.expires_at > statement_timestamp()
    AND u.status = 'ACTIVE';
  IF identity_id IS NULL THEN
    RETURN jsonb_build_object('code', 'UNAUTHENTICATED');
  END IF;

  PERFORM set_config('app.workspace_user_id', identity_id::text, true);

  SELECT m.id, t.status INTO actor_id, workspace_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = identity_id
    AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF actor_id IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  SELECT * INTO product FROM public.business_offering o
  WHERE o.id = offering_id AND o.tenant_id = workspace_id AND o.is_active;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'OFFERING_NOT_FOUND');
  END IF;

  IF request IS NOT NULL THEN
    IF jsonb_typeof(request) <> 'object'
       OR coalesce(request->>'units', '') !~ qty_re
       OR coalesce(request->>'from', '') = ''
       OR coalesce(request->>'until', '') = '' THEN
      RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
    END IF;
    BEGIN
      units_val := (request->>'units')::numeric;
      req_from := (request->>'from')::timestamptz;
      req_until := (request->>'until')::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation THEN
      RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
    END;
    IF units_val <= 0 OR req_until <= req_from OR req_until - req_from > interval '366 days' THEN
      RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
    END IF;
    quote := public.capacity_window_check(workspace_id, product.id, units_val, req_from, req_until);
  END IF;

  RETURN jsonb_build_object('data', jsonb_build_object(
    'offering', jsonb_build_object('id', product.id, 'name', product.name, 'unitCode', product.unit_code),
    'links', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'linkId', x.link_id,
        'capacityId', x.capacity_id,
        'name', x.name,
        'unitCode', x.resource_unit_code,
        'factor', x.factor::text,
        'from', x.period_start,
        'until', x.period_end,
        'available', x.available_qty::text,
        'reserved', x.reserved_qty::text,
        'verification', x.verification_state,
        'own', x.resource_code = product.id::text
      ) ORDER BY x.name, x.period_start, x.capacity_id)
      FROM (
        SELECT link.id AS link_id, link.capacity_id, link.resource_unit_code,
               link.resource_qty_per_offering_unit AS factor,
               cap.name, cap.period_start, cap.period_end, cap.available_qty,
               cap.reserved_qty, cap.verification_state, cap.resource_code
        FROM public.offering_capacity_link link
        JOIN public.operational_capacity cap ON cap.tenant_id = link.tenant_id AND cap.id = link.capacity_id
        WHERE link.tenant_id = workspace_id AND link.offering_id = product.id AND cap.withdrawn_at IS NULL
        ORDER BY cap.name, cap.period_start, cap.id
        LIMIT 100
      ) x
    ), '[]'::jsonb),
    'candidates', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'capacityId', c.id,
        'name', c.name,
        'unitCode', c.unit_code,
        'from', c.period_start,
        'until', c.period_end,
        'verification', c.verification_state
      ) ORDER BY c.name, c.period_start, c.id)
      FROM (
        SELECT cap.* FROM public.operational_capacity cap
        WHERE cap.tenant_id = workspace_id
          AND cap.withdrawn_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.offering_capacity_link l
            WHERE l.tenant_id = workspace_id AND l.offering_id = product.id AND l.capacity_id = cap.id
          )
        ORDER BY cap.name, cap.period_start, cap.id
        LIMIT 100
      ) c
    ), '[]'::jsonb),
    'quote', quote
  ));
END $$;

ALTER FUNCTION public.workspace_capacity_plan(text, uuid, uuid, jsonb) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_capacity_plan(text, uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_capacity_plan(text, uuid, uuid, jsonb) TO demandda_identity;

COMMIT;
