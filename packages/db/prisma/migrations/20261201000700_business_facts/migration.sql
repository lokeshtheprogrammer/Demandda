BEGIN;

CREATE TABLE public.business_fact (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  fact_key varchar(100) NOT NULL CHECK (fact_key ~ '^[a-z][a-z0-9_.-]{0,99}$'),
  value_json jsonb NOT NULL,
  unit_code varchar(32),
  source_kind varchar(32) NOT NULL CHECK (source_kind IN ('MANUAL', 'DOCUMENT', 'WEBSITE', 'CONNECTOR')),
  source_reference varchar(2048),
  verification_state varchar(16) NOT NULL DEFAULT 'DECLARED' CHECK (verification_state IN ('DECLARED', 'VERIFIED', 'CONFLICTED', 'UNKNOWN')),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  superseded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);
CREATE UNIQUE INDEX business_fact_active_key ON public.business_fact(tenant_id, fact_key) WHERE superseded_at IS NULL;
CREATE INDEX business_fact_tenant_id_fact_key_superseded_at_idx ON public.business_fact(tenant_id, fact_key, superseded_at);

ALTER TABLE public.business_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_fact FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.business_fact FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (superseded_at) ON public.business_fact TO demandda_workspace_guard;

CREATE POLICY business_fact_guard ON public.business_fact TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_fact_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND action IN ('business_fact.recorded', 'business_fact.superseded')
    AND object_type = 'business_fact'
  );

CREATE FUNCTION public.workspace_business_facts(
  session_digest text,
  workspace_id uuid,
  change jsonb DEFAULT NULL,
  audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_id uuid;
  actor_role public.member_role;
  workspace_status public.tenant_status;
  prior_id uuid;
  new_id uuid;
  fact_key_val text;
  fact_source_kind text;
  fact_valid_until timestamptz;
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

  IF change IS NULL THEN
    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    RETURN jsonb_build_object(
      'data',
      coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', id,
            'key', fact_key,
            'value', value_json,
            'unitCode', unit_code,
            'sourceKind', source_kind,
            'sourceReference', source_reference,
            'verification', verification_state,
            'validFrom', valid_from,
            'validUntil', valid_until
          )
          ORDER BY fact_key
        )
        FROM public.business_fact
        WHERE tenant_id = workspace_id AND superseded_at IS NULL
      ), '[]'::jsonb)
    );
  END IF;

  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'FACT_WRITE_FORBIDDEN');
  END IF;

  fact_key_val := change->>'key';
  fact_source_kind := change->>'sourceKind';
  IF fact_key_val IS NULL
     OR fact_key_val !~ '^[a-z][a-z0-9_.-]{0,99}$'
     OR change->'value' IS NULL
     OR fact_source_kind IS NULL
     OR fact_source_kind NOT IN ('MANUAL', 'DOCUMENT', 'WEBSITE', 'CONNECTOR') THEN
    RETURN jsonb_build_object('code', 'INVALID_FACT');
  END IF;

  IF nullif(change->>'validUntil', '') IS NOT NULL THEN
    BEGIN
      fact_valid_until := (change->>'validUntil')::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RETURN jsonb_build_object('code', 'INVALID_FACT');
    END;
    IF fact_valid_until <= statement_timestamp() THEN
      RETURN jsonb_build_object('code', 'INVALID_FACT');
    END IF;
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  SELECT m.role INTO actor_role
  FROM public.tenant_member m
  WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
  IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'FACT_WRITE_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  SELECT id INTO prior_id
  FROM public.business_fact
  WHERE tenant_id = workspace_id AND fact_key = fact_key_val AND superseded_at IS NULL
  FOR UPDATE;

  IF prior_id IS NOT NULL THEN
    UPDATE public.business_fact
    SET superseded_at = statement_timestamp()
    WHERE id = prior_id;

    INSERT INTO public.audit_event (
      tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
    ) VALUES (
      workspace_id, 'MEMBER', actor_id, 'business_fact.superseded', 'business_fact', prior_id, audit_request_id
    );
  END IF;

  INSERT INTO public.business_fact (
    tenant_id,
    fact_key,
    value_json,
    unit_code,
    source_kind,
    source_reference,
    verification_state,
    valid_from,
    valid_until
  ) VALUES (
    workspace_id,
    fact_key_val,
    change->'value',
    nullif(change->>'unitCode', ''),
    fact_source_kind,
    nullif(change->>'sourceReference', ''),
    CASE WHEN fact_source_kind = 'MANUAL' THEN 'DECLARED' ELSE 'UNKNOWN' END,
    statement_timestamp(),
    fact_valid_until
  )
  RETURNING id INTO new_id;

  INSERT INTO public.audit_event (
    tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
  ) VALUES (
    workspace_id, 'MEMBER', actor_id, 'business_fact.recorded', 'business_fact', new_id, audit_request_id
  );

  RETURN jsonb_build_object('data', jsonb_build_object('id', new_id));
END $$;

ALTER FUNCTION public.workspace_business_facts(text, uuid, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_business_facts(text, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_business_facts(text, uuid, jsonb, text) TO demandda_identity;

COMMIT;
