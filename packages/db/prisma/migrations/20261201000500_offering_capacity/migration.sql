BEGIN;

CREATE TABLE operational_capacity (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    entity_id uuid NOT NULL,
    entity_kind twin_entity_kind NOT NULL DEFAULT 'RESOURCE' CHECK (entity_kind = 'RESOURCE'),
    resource_code text NOT NULL,
    resource_type text NOT NULL CHECK (resource_type IN ('INVENTORY', 'STAFF_HOURS', 'DELIVERY_SLOTS', 'SERVICE_CASES', 'OTHER')),
    name varchar(100) NOT NULL,
    unit_code varchar(32) NOT NULL,
    period_start timestamptz NOT NULL,
    period_end timestamptz NOT NULL CHECK (period_end > period_start),
    available_qty numeric(24,6) CHECK (available_qty >= 0),
    reserved_qty numeric(24,6) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0 AND (available_qty IS NOT NULL OR reserved_qty = 0) AND (available_qty IS NULL OR reserved_qty <= available_qty)),
    verification_state text NOT NULL DEFAULT 'DECLARED' CHECK (verification_state IN ('DECLARED', 'VERIFIED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    CONSTRAINT operational_capacity_resource_window_key UNIQUE (tenant_id, resource_code, period_start, period_end),
    FOREIGN KEY (tenant_id, entity_id, entity_kind) REFERENCES twin_entity(tenant_id, id, kind) ON DELETE RESTRICT
);

CREATE TABLE offering_capacity_link (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    offering_id uuid NOT NULL,
    capacity_id uuid NOT NULL,
    resource_qty_per_offering_unit numeric(24,6) NOT NULL CHECK (resource_qty_per_offering_unit > 0),
    resource_unit_code varchar(32) NOT NULL,
    max_lead_days integer CHECK (max_lead_days >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, offering_id, capacity_id),
    FOREIGN KEY (tenant_id, offering_id) REFERENCES business_offering(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, capacity_id) REFERENCES operational_capacity(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX offering_capacity_link_tenant_id_capacity_id_idx ON offering_capacity_link(tenant_id, capacity_id);

ALTER TABLE operational_capacity ENABLE ROW LEVEL SECURITY;
ALTER TABLE operational_capacity FORCE ROW LEVEL SECURITY;
ALTER TABLE offering_capacity_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE offering_capacity_link FORCE ROW LEVEL SECURITY;
REVOKE ALL ON operational_capacity, offering_capacity_link FROM PUBLIC;
GRANT SELECT, INSERT ON operational_capacity, offering_capacity_link TO demandda_workspace_guard;
CREATE POLICY capacity_guard ON operational_capacity TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY capacity_link_guard ON offering_capacity_link TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY twin_capacity_guard ON twin_entity TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND kind = 'RESOURCE')
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND kind = 'RESOURCE');
CREATE POLICY audit_event_capacity_guard ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action = 'capacity.declared' AND object_type = 'operational_capacity');

CREATE FUNCTION public.workspace_offering_capacity(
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
                WHERE link.tenant_id = workspace_id AND link.offering_id = product.id
                ORDER BY cap.period_start, cap.id LIMIT 100
            ) item
        ), '[]'::jsonb));
    END IF;

    window_start := (declaration->>'from')::timestamptz;
    window_end := (declaration->>'until')::timestamptz;
    IF EXISTS (
        SELECT 1 FROM public.operational_capacity cap
        WHERE cap.tenant_id = workspace_id AND cap.resource_code = product.id::text
          AND cap.period_start < window_end AND cap.period_end > window_start
    ) THEN RETURN jsonb_build_object('code', 'CAPACITY_OVERLAP'); END IF;

    SELECT id INTO entity_id FROM public.twin_entity
    WHERE tenant_id = workspace_id AND kind = 'RESOURCE' AND external_key = product.id::text;
    IF NOT FOUND THEN
        INSERT INTO public.twin_entity (tenant_id, kind, external_key) VALUES (workspace_id, 'RESOURCE', product.id::text)
        RETURNING id INTO entity_id;
    END IF;
    INSERT INTO public.operational_capacity (
        tenant_id, entity_id, resource_code, resource_type, name, unit_code, period_start, period_end, available_qty
    ) VALUES (workspace_id, entity_id, product.id::text, 'OTHER', product.name, product.unit_code, window_start, window_end,
        (declaration->>'available')::numeric) RETURNING id INTO window_id;
    INSERT INTO public.offering_capacity_link (tenant_id, offering_id, capacity_id, resource_qty_per_offering_unit, resource_unit_code)
    VALUES (workspace_id, product.id, window_id, 1, product.unit_code);
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'capacity.declared', 'operational_capacity', window_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', window_id));
END $$;

GRANT CREATE ON SCHEMA public TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_offering_capacity(text, uuid, uuid, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE CREATE ON SCHEMA public FROM demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_offering_capacity(text, uuid, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_offering_capacity(text, uuid, uuid, jsonb, text) TO demandda_identity;

CREATE FUNCTION public.guard_linked_offering_unit() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
    IF NEW.unit_code IS DISTINCT FROM OLD.unit_code AND EXISTS (
        SELECT 1 FROM public.offering_capacity_link link
        WHERE link.tenant_id = OLD.tenant_id AND link.offering_id = OLD.id
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'offering_unit_has_capacity',
            MESSAGE = 'An offering with linked capacity must retain its unit';
    END IF;
    RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_linked_offering_unit() FROM PUBLIC;
CREATE TRIGGER offering_unit_has_capacity
BEFORE UPDATE OF unit_code ON business_offering
FOR EACH ROW EXECUTE FUNCTION public.guard_linked_offering_unit();

COMMIT;
