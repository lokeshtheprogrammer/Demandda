BEGIN;

CREATE TABLE public.capacity_reservation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  group_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  capacity_id uuid NOT NULL,
  quantity numeric(24,6) NOT NULL CHECK (quantity > 0),
  requested_from timestamptz NOT NULL,
  requested_until timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK (requested_until > requested_from),
  CHECK ((status = 'RELEASED') = (released_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, offering_id) REFERENCES public.business_offering(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, capacity_id) REFERENCES public.operational_capacity(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX capacity_reservation_tenant_id_group_id_idx ON public.capacity_reservation (tenant_id, group_id);

ALTER TABLE public.capacity_reservation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.capacity_reservation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.capacity_reservation FROM PUBLIC;
GRANT SELECT, INSERT ON public.capacity_reservation TO demandda_workspace_guard;
GRANT UPDATE (status, released_at) ON public.capacity_reservation TO demandda_workspace_guard;
GRANT UPDATE (reserved_qty, verification_state) ON public.operational_capacity TO demandda_workspace_guard;

CREATE POLICY capacity_reservation_guard ON public.capacity_reservation TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_capacity_ops_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action = 'capacity.linked' AND object_type = 'offering_capacity_link')
      OR (action = 'capacity.verified' AND object_type = 'operational_capacity')
      OR (action IN ('capacity.reserved', 'capacity.released') AND object_type = 'capacity_reservation')
    )
  );

CREATE FUNCTION public.workspace_capacity_ops(
  session_digest text,
  workspace_id uuid,
  operation text,
  payload jsonb DEFAULT NULL,
  audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_id uuid;
  actor_role public.member_role;
  workspace_status public.tenant_status;
  product public.business_offering%ROWTYPE;
  cap public.operational_capacity%ROWTYPE;
  candidate RECORD;
  uuid_re text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  qty_re text := '^[0-9]{1,14}(\.[0-9]{1,6})?$';
  target_id uuid;
  group_id uuid := gen_random_uuid();
  row_id uuid;
  factor_val numeric;
  units_val numeric;
  need numeric;
  req_from timestamptz;
  req_until timestamptz;
  reserved_count integer := 0;
  released_count integer := 0;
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

  SELECT m.id, m.role, t.status INTO actor_id, actor_role, workspace_status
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

  IF operation = 'list' THEN
    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    RETURN jsonb_build_object('data', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'groupId', x.group_id,
        'offeringId', x.offering_id,
        'capacityId', x.capacity_id,
        'quantity', x.quantity::text,
        'from', x.requested_from,
        'until', x.requested_until,
        'status', x.status
      ) ORDER BY x.created_at DESC, x.id)
      FROM (
        SELECT * FROM public.capacity_reservation
        WHERE tenant_id = workspace_id
        ORDER BY created_at DESC, id
        LIMIT 100
      ) x
    ), '[]'::jsonb));
  END IF;

  IF operation NOT IN ('link', 'verify', 'reserve', 'release') THEN
    RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
  END IF;
  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'CAPACITY_WRITE_FORBIDDEN');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  SELECT m.role INTO actor_role
  FROM public.tenant_member m
  WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
  IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'CAPACITY_WRITE_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  -- Business rejections are raised inside this sub-block, so every write made
  -- before the rejection is rolled back and no partial reservation can persist.
  BEGIN
    IF operation = 'link' THEN
      IF coalesce(payload->>'offeringId', '') !~ uuid_re
         OR coalesce(payload->>'capacityId', '') !~ uuid_re
         OR coalesce(payload->>'factor', '') !~ qty_re THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      factor_val := (payload->>'factor')::numeric;
      IF factor_val <= 0 THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      SELECT * INTO product FROM public.business_offering
      WHERE id = (payload->>'offeringId')::uuid AND tenant_id = workspace_id AND is_active;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'OFFERING_NOT_FOUND';
      END IF;
      SELECT * INTO cap FROM public.operational_capacity
      WHERE id = (payload->>'capacityId')::uuid AND tenant_id = workspace_id AND withdrawn_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'CAPACITY_NOT_FOUND';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.offering_capacity_link
        WHERE tenant_id = workspace_id AND offering_id = product.id AND capacity_id = cap.id
      ) THEN
        RAISE EXCEPTION 'CAPACITY_LINK_EXISTS';
      END IF;
      INSERT INTO public.offering_capacity_link (
        tenant_id, offering_id, capacity_id, resource_qty_per_offering_unit, resource_unit_code
      ) VALUES (workspace_id, product.id, cap.id, factor_val, cap.unit_code)
      RETURNING id INTO row_id;
      INSERT INTO public.audit_event (
        tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
      ) VALUES (
        workspace_id, 'MEMBER', actor_id, 'capacity.linked', 'offering_capacity_link', row_id, audit_request_id
      );
      RETURN jsonb_build_object('data', jsonb_build_object('id', row_id));
    END IF;

    IF operation = 'verify' THEN
      IF coalesce(payload->>'capacityId', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      SELECT * INTO cap FROM public.operational_capacity
      WHERE id = (payload->>'capacityId')::uuid AND tenant_id = workspace_id AND withdrawn_at IS NULL
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'CAPACITY_NOT_FOUND';
      END IF;
      IF cap.verification_state = 'VERIFIED' THEN
        RAISE EXCEPTION 'CAPACITY_ALREADY_VERIFIED';
      END IF;
      UPDATE public.operational_capacity SET verification_state = 'VERIFIED'
      WHERE tenant_id = workspace_id AND id = cap.id;
      INSERT INTO public.audit_event (
        tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
      ) VALUES (
        workspace_id, 'MEMBER', actor_id, 'capacity.verified', 'operational_capacity', cap.id, audit_request_id
      );
      RETURN jsonb_build_object('data', jsonb_build_object('id', cap.id, 'verification', 'VERIFIED'));
    END IF;

    IF operation = 'reserve' THEN
      IF coalesce(payload->>'offeringId', '') !~ uuid_re
         OR coalesce(payload->>'units', '') !~ qty_re
         OR coalesce(payload->>'from', '') = ''
         OR coalesce(payload->>'until', '') = '' THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      units_val := (payload->>'units')::numeric;
      IF units_val <= 0 THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      req_from := (payload->>'from')::timestamptz;
      req_until := (payload->>'until')::timestamptz;
      IF req_until <= req_from THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      SELECT * INTO product FROM public.business_offering
      WHERE id = (payload->>'offeringId')::uuid AND tenant_id = workspace_id AND is_active;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'OFFERING_NOT_FOUND';
      END IF;
      FOR candidate IN
        SELECT cap2.id AS capacity_id, cap2.available_qty, cap2.reserved_qty, cap2.verification_state,
               link.resource_qty_per_offering_unit AS factor
        FROM public.offering_capacity_link link
        JOIN public.operational_capacity cap2 ON cap2.tenant_id = link.tenant_id AND cap2.id = link.capacity_id
        WHERE link.tenant_id = workspace_id
          AND link.offering_id = product.id
          AND cap2.withdrawn_at IS NULL
          AND cap2.period_start <= req_from
          AND cap2.period_end >= req_until
        ORDER BY cap2.id
        FOR UPDATE OF cap2
      LOOP
        IF candidate.verification_state <> 'VERIFIED' THEN
          RAISE EXCEPTION 'CAPACITY_NOT_VERIFIED';
        END IF;
        need := units_val * candidate.factor;
        IF candidate.available_qty IS NULL OR candidate.reserved_qty + need > candidate.available_qty THEN
          RAISE EXCEPTION 'CAPACITY_INSUFFICIENT';
        END IF;
        UPDATE public.operational_capacity
        SET reserved_qty = reserved_qty + need
        WHERE tenant_id = workspace_id AND id = candidate.capacity_id;
        INSERT INTO public.capacity_reservation (
          tenant_id, group_id, offering_id, capacity_id, quantity, requested_from, requested_until
        ) VALUES (
          workspace_id, group_id, product.id, candidate.capacity_id, need, req_from, req_until
        );
        reserved_count := reserved_count + 1;
      END LOOP;
      IF reserved_count = 0 THEN
        RAISE EXCEPTION 'CAPACITY_UNAVAILABLE';
      END IF;
      INSERT INTO public.audit_event (
        tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
      ) VALUES (
        workspace_id, 'MEMBER', actor_id, 'capacity.reserved', 'capacity_reservation', group_id, audit_request_id
      );
      RETURN jsonb_build_object('data', jsonb_build_object(
        'groupId', group_id,
        'reservations', reserved_count
      ));
    END IF;

    IF operation = 'release' THEN
      IF coalesce(payload->>'groupId', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_CAPACITY';
      END IF;
      target_id := (payload->>'groupId')::uuid;
      FOR candidate IN
        SELECT r.id AS reservation_id, r.capacity_id, r.quantity
        FROM public.capacity_reservation r
        WHERE r.tenant_id = workspace_id AND r.group_id = target_id AND r.status = 'ACTIVE'
        FOR UPDATE
      LOOP
        UPDATE public.operational_capacity
        SET reserved_qty = reserved_qty - candidate.quantity
        WHERE tenant_id = workspace_id AND id = candidate.capacity_id;
        UPDATE public.capacity_reservation
        SET status = 'RELEASED', released_at = statement_timestamp()
        WHERE tenant_id = workspace_id AND id = candidate.reservation_id;
        released_count := released_count + 1;
      END LOOP;
      IF released_count = 0 THEN
        RAISE EXCEPTION 'RESERVATION_NOT_FOUND';
      END IF;
      INSERT INTO public.audit_event (
        tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
      ) VALUES (
        workspace_id, 'MEMBER', actor_id, 'capacity.released', 'capacity_reservation', target_id, audit_request_id
      );
      RETURN jsonb_build_object('data', jsonb_build_object(
        'groupId', target_id,
        'released', released_count
      ));
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN invalid_datetime_format OR invalid_text_representation OR datetime_field_overflow OR numeric_value_out_of_range THEN
      RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
  END;

  RETURN jsonb_build_object('code', 'INVALID_CAPACITY');
END $$;

ALTER FUNCTION public.workspace_capacity_ops(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_capacity_ops(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_capacity_ops(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
