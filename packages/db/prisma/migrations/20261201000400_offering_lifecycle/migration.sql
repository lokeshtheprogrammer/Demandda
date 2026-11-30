BEGIN;

CREATE OR REPLACE FUNCTION public.workspace_offerings(
    session_digest text, workspace_id uuid, offering jsonb DEFAULT NULL, audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
    identity_id uuid;
    actor_id uuid;
    actor_role public.member_role;
    workspace_status public.tenant_status;
    offering_entity_id uuid;
    created_id uuid;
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

    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    IF offering IS NULL THEN
        RETURN jsonb_build_object('data', coalesce((
            SELECT jsonb_agg(item.record ORDER BY item.name, item.id)
            FROM (
                SELECT off.id, off.name, jsonb_build_object(
                    'id', off.id, 'sku', off.sku, 'name', off.name, 'description', off.description,
                    'category', off.category, 'unitCode', off.unit_code, 'currency', off.currency,
                    'priceMinMicro', off.base_price_min_micro::text, 'priceMaxMicro', off.base_price_max_micro::text,
                    'minOrder', off.min_order_qty::text, 'version', off.row_version::text
                ) AS record
                FROM public.business_offering off
                WHERE off.tenant_id = workspace_id AND off.is_active
                ORDER BY off.name, off.id LIMIT 100
            ) item
        ), '[]'::jsonb));
    END IF;
    IF actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'OFFERING_WRITE_FORBIDDEN'); END IF;
    PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
    SELECT member.role INTO actor_role FROM public.tenant_member member
    WHERE member.id = actor_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE';
    IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
        RETURN jsonb_build_object('code', 'OFFERING_WRITE_FORBIDDEN');
    END IF;

    INSERT INTO public.twin_entity (tenant_id, kind, external_key)
    VALUES (workspace_id, 'OFFERING', offering->>'sku') RETURNING id INTO offering_entity_id;
    INSERT INTO public.business_offering (
        tenant_id, entity_id, sku, name, description, category, unit_code,
        base_price_min_micro, base_price_max_micro, currency, min_order_qty
    ) VALUES (
        workspace_id, offering_entity_id, offering->>'sku', offering->>'name', offering->>'description',
        offering->>'category', offering->>'unitCode', (offering->>'priceMinMicro')::bigint,
        (offering->>'priceMaxMicro')::bigint, offering->>'currency', (offering->>'minOrder')::numeric
    ) RETURNING id INTO created_id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'business_offering.created', 'business_offering', created_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', created_id));
END $$;

GRANT UPDATE (name, description, category, unit_code, base_price_min_micro, base_price_max_micro, currency, min_order_qty, is_active, row_version, updated_at) ON business_offering TO demandda_workspace_guard;
GRANT UPDATE (archived_at) ON twin_entity TO demandda_workspace_guard;
CREATE POLICY audit_event_offering_change_guard ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action IN ('business_offering.updated', 'business_offering.archived')
    AND object_type = 'business_offering'
  );

CREATE FUNCTION public.change_workspace_offering(
    session_digest text, workspace_id uuid, target_id uuid, expected_version bigint,
    offering jsonb, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
    identity_id uuid;
    actor_id uuid;
    actor_role public.member_role;
    workspace_status public.tenant_status;
    target public.business_offering%ROWTYPE;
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
    IF actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'OFFERING_WRITE_FORBIDDEN'); END IF;

    PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
    SELECT member.role INTO actor_role FROM public.tenant_member member
    WHERE member.id = actor_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE';
    IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
        RETURN jsonb_build_object('code', 'OFFERING_WRITE_FORBIDDEN');
    END IF;

    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    SELECT * INTO target FROM public.business_offering
    WHERE tenant_id = workspace_id AND id = target_id AND is_active FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code', 'OFFERING_NOT_FOUND'); END IF;
    IF target.row_version IS DISTINCT FROM expected_version THEN
        RETURN jsonb_build_object('code', 'OFFERING_VERSION_CONFLICT');
    END IF;
    IF offering IS NULL THEN
        UPDATE public.business_offering SET is_active = false, updated_at = statement_timestamp(),
            row_version = row_version + 1 WHERE id = target.id AND tenant_id = workspace_id;
        UPDATE public.twin_entity SET archived_at = statement_timestamp()
        WHERE id = target.entity_id AND tenant_id = workspace_id AND kind = 'OFFERING';
    ELSE
        IF target.sku IS DISTINCT FROM offering->>'sku' THEN
            RETURN jsonb_build_object('code', 'OFFERING_SKU_IMMUTABLE');
        END IF;
        UPDATE public.business_offering SET name = offering->>'name', description = offering->>'description',
            category = offering->>'category', unit_code = offering->>'unitCode', currency = offering->>'currency',
            base_price_min_micro = (offering->>'priceMinMicro')::bigint,
            base_price_max_micro = (offering->>'priceMaxMicro')::bigint,
            min_order_qty = (offering->>'minOrder')::numeric,
            updated_at = statement_timestamp(), row_version = row_version + 1
        WHERE id = target.id AND tenant_id = workspace_id;
    END IF;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id,
        CASE WHEN offering IS NULL THEN 'business_offering.archived' ELSE 'business_offering.updated' END,
        'business_offering', target.id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', target.id, 'version', (target.row_version + 1)::text));
END $$;

GRANT CREATE ON SCHEMA public TO demandda_workspace_guard;
ALTER FUNCTION public.change_workspace_offering(text, uuid, uuid, bigint, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE CREATE ON SCHEMA public FROM demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.change_workspace_offering(text, uuid, uuid, bigint, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.change_workspace_offering(text, uuid, uuid, bigint, jsonb, text) TO demandda_identity;

COMMIT;
