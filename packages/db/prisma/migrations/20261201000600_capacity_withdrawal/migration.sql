BEGIN;

ALTER TABLE public.operational_capacity
    ADD COLUMN withdrawn_at timestamptz,
    ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    DROP CONSTRAINT operational_capacity_resource_window_key,
    ADD CONSTRAINT operational_capacity_resource_window_key UNIQUE (tenant_id, resource_code, period_start, period_end, revision);
GRANT UPDATE (withdrawn_at) ON public.operational_capacity TO demandda_workspace_guard;

CREATE POLICY audit_event_capacity_withdraw_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action = 'capacity.withdrawn' AND object_type = 'operational_capacity'
  );

CREATE OR REPLACE FUNCTION public.workspace_offering_capacity(
    session_digest text, workspace_id uuid, offering_id uuid, declaration jsonb, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
    identity_id uuid;
    actor_id uuid;
    actor_role public.member_role;
    workspace_status public.tenant_status;
    product public.business_offering%ROWTYPE;
    entity_id uuid;
    window_id uuid;
    window_start timestamptz;
    window_end timestamptz;
    next_revision integer;
BEGIN
    SELECT session.user_id INTO identity_id
    FROM public.identity_session session JOIN public.user_account account ON account.id = session.user_id
    WHERE session.token_hash = session_digest AND session.expires_at > statement_timestamp()
      AND account.status = 'ACTIVE';
    IF identity_id IS NULL THEN RETURN jsonb_build_object('code', 'UNAUTHENTICATED'); END IF;
    PERFORM set_config('app.workspace_user_id', identity_id::text, true);
    SELECT member.id, member.role, workspace.status INTO actor_id, actor_role, workspace_status
    FROM public.tenant_member member JOIN public.tenant workspace ON workspace.id = member.tenant_id
    WHERE member.user_id = identity_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE'
      AND workspace.status IN ('ACTIVE', 'SUSPENDED');
    IF actor_id IS NULL THEN RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND'); END IF;
    IF workspace_status = 'SUSPENDED' THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
    IF declaration IS NOT NULL THEN
        IF actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'OFFERING_WRITE_FORBIDDEN'); END IF;
        PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
        IF NOT FOUND THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
        SELECT member.role INTO actor_role FROM public.tenant_member member
        WHERE member.id = actor_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE';
        IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
            RETURN jsonb_build_object('code', 'OFFERING_WRITE_FORBIDDEN');
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', workspace_id::text, true);

    SELECT * INTO product FROM public.business_offering WHERE id = offering_id AND tenant_id = workspace_id AND is_active;
    IF NOT FOUND THEN RETURN jsonb_build_object('code', 'OFFERING_NOT_FOUND'); END IF;
    IF declaration IS NULL THEN
        RETURN jsonb_build_object('offering', jsonb_build_object('name', product.name, 'unitCode', product.unit_code), 'data', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', item.id, 'from', item.period_start, 'until', item.period_end,
                'available', item.available_qty::text, 'reserved', item.reserved_qty::text,
                'unitCode', item.unit_code, 'verification', item.verification_state) ORDER BY item.period_start, item.id)
            FROM (
                SELECT cap.* FROM public.operational_capacity cap
                JOIN public.offering_capacity_link link ON link.tenant_id = cap.tenant_id AND link.capacity_id = cap.id
                WHERE link.tenant_id = workspace_id AND link.offering_id = product.id AND cap.withdrawn_at IS NULL
                ORDER BY cap.period_start, cap.id LIMIT 100
            ) item
        ), '[]'::jsonb));
    END IF;

    IF declaration ? 'withdrawId' THEN
        UPDATE public.operational_capacity cap SET withdrawn_at = statement_timestamp()
        FROM public.offering_capacity_link link
        WHERE cap.tenant_id = workspace_id AND cap.id = (declaration->>'withdrawId')::uuid
          AND link.tenant_id = workspace_id AND link.capacity_id = cap.id AND link.offering_id = product.id
          AND cap.withdrawn_at IS NULL AND cap.reserved_qty = 0 AND cap.verification_state = 'DECLARED'
        RETURNING cap.id INTO window_id;
        IF NOT FOUND THEN RETURN jsonb_build_object('code', 'CAPACITY_WITHDRAWAL_UNAVAILABLE'); END IF;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'capacity.withdrawn', 'operational_capacity', window_id, audit_request_id);
        RETURN jsonb_build_object('data', jsonb_build_object('id', window_id));
    END IF;


    window_start := (declaration->>'from')::timestamptz;
    window_end := (declaration->>'until')::timestamptz;
    IF EXISTS (
        SELECT 1 FROM public.operational_capacity cap
        WHERE cap.tenant_id = workspace_id AND cap.resource_code = product.id::text
          AND cap.withdrawn_at IS NULL AND cap.period_start < window_end AND cap.period_end > window_start
    ) THEN RETURN jsonb_build_object('code', 'CAPACITY_OVERLAP'); END IF;

    SELECT id INTO entity_id FROM public.twin_entity
    WHERE tenant_id = workspace_id AND kind = 'RESOURCE' AND external_key = product.id::text;
    IF NOT FOUND THEN
        INSERT INTO public.twin_entity (tenant_id, kind, external_key) VALUES (workspace_id, 'RESOURCE', product.id::text)
        RETURNING id INTO entity_id;
    END IF;
    SELECT coalesce(max(cap.revision), 0) + 1 INTO next_revision
    FROM public.operational_capacity cap
    WHERE cap.tenant_id = workspace_id AND cap.resource_code = product.id::text
      AND cap.period_start = window_start AND cap.period_end = window_end;
    INSERT INTO public.operational_capacity (
        tenant_id, entity_id, resource_code, resource_type, name, unit_code, period_start, period_end, available_qty, revision
    ) VALUES (workspace_id, entity_id, product.id::text, 'OTHER', product.name, product.unit_code, window_start, window_end,
        (declaration->>'available')::numeric, next_revision) RETURNING id INTO window_id;
    INSERT INTO public.offering_capacity_link (tenant_id, offering_id, capacity_id, resource_qty_per_offering_unit, resource_unit_code)
    VALUES (workspace_id, product.id, window_id, 1, product.unit_code);
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'capacity.declared', 'operational_capacity', window_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', window_id));
END $$;

COMMIT;
