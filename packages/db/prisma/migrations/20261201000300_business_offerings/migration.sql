BEGIN;

CREATE TABLE business_offering (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    entity_id uuid NOT NULL,
    entity_kind twin_entity_kind NOT NULL DEFAULT 'OFFERING' CHECK (entity_kind = 'OFFERING'),
    sku varchar(64) NOT NULL,
    name varchar(100) NOT NULL CHECK (length(btrim(name)) >= 2),
    description varchar(2000),
    category varchar(100) NOT NULL,
    unit_code varchar(32) NOT NULL,
    variants_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(variants_json) = 'array'),
    base_price_min_micro bigint CHECK (base_price_min_micro >= 0),
    base_price_max_micro bigint CHECK (base_price_max_micro >= base_price_min_micro),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    min_order_qty numeric(24,6) CHECK (min_order_qty > 0),
    max_order_qty numeric(24,6) CHECK (max_order_qty > 0 AND (min_order_qty IS NULL OR max_order_qty >= min_order_qty)),
    lead_days_min integer CHECK (lead_days_min >= 0),
    lead_days_max integer CHECK (lead_days_max >= 0 AND (lead_days_min IS NULL OR lead_days_max >= lead_days_min)),
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
    CHECK ((base_price_min_micro IS NULL) = (base_price_max_micro IS NULL)),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, sku),
    UNIQUE (tenant_id, entity_id, entity_kind),
    FOREIGN KEY (tenant_id, entity_id, entity_kind)
      REFERENCES twin_entity(tenant_id, id, kind) ON DELETE RESTRICT
);
ALTER TABLE business_offering ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_offering FORCE ROW LEVEL SECURITY;
REVOKE ALL ON business_offering FROM PUBLIC;
GRANT SELECT, INSERT ON business_offering TO demandda_workspace_guard;
CREATE POLICY offering_guard ON business_offering TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY twin_offering_guard ON twin_entity TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND kind = 'OFFERING')
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND kind = 'OFFERING');
CREATE POLICY audit_event_offering_guard ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action = 'business_offering.created' AND object_type = 'business_offering'
  );

CREATE FUNCTION public.workspace_offerings(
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
                    'minOrder', off.min_order_qty::text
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

GRANT CREATE ON SCHEMA public TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_offerings(text, uuid, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE CREATE ON SCHEMA public FROM demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_offerings(text, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_offerings(text, uuid, jsonb, text) TO demandda_identity;

COMMIT;
