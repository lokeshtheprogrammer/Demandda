BEGIN;

CREATE TABLE public.business_economics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  unit_cost_micro bigint CHECK (unit_cost_micro IS NULL OR unit_cost_micro >= 0),
  fixed_cost_micro bigint CHECK (fixed_cost_micro IS NULL OR fixed_cost_micro >= 0),
  target_margin_bps integer CHECK (target_margin_bps IS NULL OR target_margin_bps BETWEEN 0 AND 10000),
  valid_from timestamptz NOT NULL,
  valid_until timestamptz,
  superseded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);
CREATE INDEX business_economics_tenant_id_valid_from_superseded_at_idx ON public.business_economics (tenant_id, valid_from, superseded_at);

CREATE TABLE public.business_state_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  economics_id uuid NOT NULL,
  reason varchar(64) NOT NULL CHECK (reason IN ('economics.recorded')),
  snapshot_hash char(64) NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, economics_id) REFERENCES public.business_economics(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX business_state_snapshot_tenant_id_created_at_idx ON public.business_state_snapshot (tenant_id, created_at);

ALTER TABLE public.business_economics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_economics FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_state_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_state_snapshot FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.business_economics FROM PUBLIC;
REVOKE ALL ON public.business_state_snapshot FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (superseded_at) ON public.business_economics TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.business_state_snapshot TO demandda_workspace_guard;

CREATE POLICY business_economics_guard ON public.business_economics TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY business_state_snapshot_guard ON public.business_state_snapshot TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_economics_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action IN ('business_economics.recorded', 'business_economics.superseded') AND object_type = 'business_economics')
      OR (action = 'business_state_snapshot.captured' AND object_type = 'business_state_snapshot')
    )
  );

CREATE FUNCTION public.workspace_business_economics(
  session_digest text,
  workspace_id uuid,
  operation text,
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
  supersedes_id uuid;
  new_id uuid;
  new_currency text;
  new_unit bigint;
  new_fixed bigint;
  new_margin integer;
  new_from timestamptz;
  new_until timestamptz;
  snapshot_payload jsonb;
  snapshot_id uuid;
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
        'id', e.id,
        'currency', e.currency,
        'unitCostMicro', e.unit_cost_micro::text,
        'fixedCostMicro', e.fixed_cost_micro::text,
        'targetMarginBps', e.target_margin_bps,
        'validFrom', e.valid_from,
        'validUntil', e.valid_until
      ) ORDER BY e.valid_from, e.id)
      FROM public.business_economics e
      WHERE e.tenant_id = workspace_id AND e.superseded_at IS NULL
    ), '[]'::jsonb));
  END IF;

  IF operation = 'snapshots' THEN
    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    RETURN jsonb_build_object('data', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', x.id,
        'economicsId', x.economics_id,
        'reason', x.reason,
        'snapshotHash', x.snapshot_hash,
        'createdAt', x.created_at
      ) ORDER BY x.created_at DESC, x.id)
      FROM (
        SELECT * FROM public.business_state_snapshot
        WHERE tenant_id = workspace_id
        ORDER BY created_at DESC, id
        LIMIT 20
      ) x
    ), '[]'::jsonb));
  END IF;

  IF operation <> 'record' THEN
    RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
  END IF;

  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'ECONOMICS_WRITE_FORBIDDEN');
  END IF;

  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
  END IF;

  new_currency := change->>'currency';
  IF new_currency IS NULL OR new_currency !~ '^[A-Z]{3}$' THEN
    RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
  END IF;

  IF nullif(change->>'unitCostMicro', '') IS NOT NULL THEN
    IF (change->>'unitCostMicro') !~ '^[0-9]{1,18}$' THEN
      RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
    END IF;
    new_unit := (change->>'unitCostMicro')::bigint;
  END IF;
  IF nullif(change->>'fixedCostMicro', '') IS NOT NULL THEN
    IF (change->>'fixedCostMicro') !~ '^[0-9]{1,18}$' THEN
      RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
    END IF;
    new_fixed := (change->>'fixedCostMicro')::bigint;
  END IF;
  IF nullif(change->>'targetMarginBps', '') IS NOT NULL THEN
    IF (change->>'targetMarginBps') !~ '^[0-9]{1,5}$' OR (change->>'targetMarginBps')::integer > 10000 THEN
      RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
    END IF;
    new_margin := (change->>'targetMarginBps')::integer;
  END IF;

  BEGIN
    new_from := (change->>'validFrom')::timestamptz;
    IF nullif(change->>'validUntil', '') IS NOT NULL THEN
      new_until := (change->>'validUntil')::timestamptz;
    END IF;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
  END;
  IF new_from IS NULL OR (new_until IS NOT NULL AND new_until <= new_from) THEN
    RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  SELECT m.role INTO actor_role
  FROM public.tenant_member m
  WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
  IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'ECONOMICS_WRITE_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  IF nullif(change->>'supersedesId', '') IS NOT NULL THEN
    BEGIN
      supersedes_id := (change->>'supersedesId')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
    END;
    UPDATE public.business_economics
    SET superseded_at = statement_timestamp()
    WHERE id = supersedes_id AND tenant_id = workspace_id AND superseded_at IS NULL;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('code', 'INVALID_ECONOMICS');
    END IF;
    INSERT INTO public.audit_event (
      tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
    ) VALUES (
      workspace_id, 'MEMBER', actor_id, 'business_economics.superseded', 'business_economics', supersedes_id, audit_request_id
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.business_economics e
    WHERE e.tenant_id = workspace_id
      AND e.superseded_at IS NULL
      AND e.valid_from < coalesce(new_until, 'infinity'::timestamptz)
      AND new_from < coalesce(e.valid_until, 'infinity'::timestamptz)
  ) THEN
    RETURN jsonb_build_object('code', 'ECONOMICS_OVERLAP');
  END IF;

  INSERT INTO public.business_economics (
    tenant_id, currency, unit_cost_micro, fixed_cost_micro, target_margin_bps, valid_from, valid_until
  ) VALUES (
    workspace_id, new_currency, new_unit, new_fixed, new_margin, new_from, new_until
  )
  RETURNING id INTO new_id;

  INSERT INTO public.audit_event (
    tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
  ) VALUES (
    workspace_id, 'MEMBER', actor_id, 'business_economics.recorded', 'business_economics', new_id, audit_request_id
  );

  snapshot_payload := jsonb_build_object(
    'economics', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'currency', e.currency,
        'unitCostMicro', e.unit_cost_micro::text,
        'fixedCostMicro', e.fixed_cost_micro::text,
        'targetMarginBps', e.target_margin_bps,
        'validFrom', e.valid_from,
        'validUntil', e.valid_until
      ) ORDER BY e.valid_from, e.currency, e.unit_cost_micro, e.fixed_cost_micro, e.target_margin_bps)
      FROM public.business_economics e
      WHERE e.tenant_id = workspace_id AND e.superseded_at IS NULL
    ), '[]'::jsonb),
    'facts', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'key', f.fact_key,
        'value', f.value_json,
        'unitCode', f.unit_code,
        'verification', f.verification_state,
        'validFrom', f.valid_from,
        'validUntil', f.valid_until
      ) ORDER BY f.fact_key)
      FROM public.business_fact f
      WHERE f.tenant_id = workspace_id AND f.superseded_at IS NULL
    ), '[]'::jsonb)
  );

  INSERT INTO public.business_state_snapshot (
    tenant_id, economics_id, reason, snapshot_hash, payload
  ) VALUES (
    workspace_id,
    new_id,
    'economics.recorded',
    encode(sha256(convert_to(snapshot_payload::text, 'UTF8')), 'hex'),
    snapshot_payload
  )
  RETURNING id INTO snapshot_id;

  INSERT INTO public.audit_event (
    tenant_id, actor_type, actor_id, action, object_type, object_id, request_id
  ) VALUES (
    workspace_id, 'MEMBER', actor_id, 'business_state_snapshot.captured', 'business_state_snapshot', snapshot_id, audit_request_id
  );

  RETURN jsonb_build_object('data', jsonb_build_object(
    'id', new_id,
    'snapshotId', snapshot_id,
    'snapshotHash', (SELECT snapshot_hash FROM public.business_state_snapshot WHERE id = snapshot_id)
  ));
END $$;

ALTER FUNCTION public.workspace_business_economics(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_business_economics(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_business_economics(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
