BEGIN;

-- Resumable five-step onboarding. Progress lives in tenant_settings.onboarding_step;
-- each step advances only when real workspace data satisfies it.
CREATE POLICY audit_event_onboarding_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND action = 'onboarding.advanced'
    AND object_type = 'tenant_settings'
  );

CREATE FUNCTION public.workspace_onboarding(
  session_digest text,
  workspace_id uuid,
  operation text,
  audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_id uuid;
  actor_role public.member_role;
  workspace_status public.tenant_status;
  keys text[] := ARRAY['profile', 'offering', 'capacity', 'economics', 'twin'];
  current_step integer;
  next_step integer;
  met jsonb;
  state jsonb;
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

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  SELECT ts.onboarding_step INTO current_step
  FROM public.tenant_settings ts
  WHERE ts.tenant_id = workspace_id;
  current_step := coalesce(current_step, 0);

  met := jsonb_build_object(
    'profile', EXISTS (SELECT 1 FROM public.business_profile p WHERE p.tenant_id = workspace_id),
    'offering', EXISTS (SELECT 1 FROM public.business_offering o WHERE o.tenant_id = workspace_id AND o.is_active),
    'capacity', EXISTS (SELECT 1 FROM public.operational_capacity c WHERE c.tenant_id = workspace_id),
    'economics', EXISTS (SELECT 1 FROM public.business_economics e WHERE e.tenant_id = workspace_id),
    'twin', EXISTS (SELECT 1 FROM public.business_capability b WHERE b.tenant_id = workspace_id AND b.archived_at IS NULL)
      OR EXISTS (SELECT 1 FROM public.customer_persona p WHERE p.tenant_id = workspace_id AND p.archived_at IS NULL)
  );

  state := jsonb_build_object(
    'step', current_step,
    'completed', current_step >= 5,
    'steps', (SELECT jsonb_agg(jsonb_build_object('step', i, 'key', keys[i],
        'satisfied', (met->>keys[i])::boolean) ORDER BY i)
      FROM generate_series(1, 5) AS i)
  );

  IF operation = 'get' THEN
    RETURN jsonb_build_object('data', state);
  END IF;

  IF operation <> 'advance' THEN
    RETURN jsonb_build_object('code', 'INVALID_ONBOARDING');
  END IF;

  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'ONBOARDING_WRITE_FORBIDDEN');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_ONBOARDING');
  END IF;
  IF current_step >= 5 THEN
    RETURN jsonb_build_object('code', 'ONBOARDING_COMPLETE');
  END IF;

  next_step := current_step + 1;
  IF NOT (met->>keys[next_step])::boolean THEN
    RETURN jsonb_build_object('code', 'ONBOARDING_STEP_INCOMPLETE');
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  INSERT INTO public.tenant_settings (tenant_id, onboarding_step, onboarding_completed_at, updated_at)
  VALUES (workspace_id, next_step, CASE WHEN next_step = 5 THEN statement_timestamp() END, statement_timestamp())
  ON CONFLICT (tenant_id) DO UPDATE SET
    onboarding_step = excluded.onboarding_step,
    onboarding_completed_at = coalesce(excluded.onboarding_completed_at, tenant_settings.onboarding_completed_at),
    updated_at = statement_timestamp(),
    row_version = tenant_settings.row_version + 1;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (workspace_id, 'MEMBER', actor_id, 'onboarding.advanced', 'tenant_settings', workspace_id, audit_request_id);

  RETURN jsonb_build_object('data', jsonb_build_object('step', next_step, 'completed', next_step >= 5));
END $$;

ALTER FUNCTION public.workspace_onboarding(text, uuid, text, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_onboarding(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_onboarding(text, uuid, text, text) TO demandda_identity;

COMMIT;
