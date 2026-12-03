BEGIN;

-- S6 data requests. EXPORT returns a bounded, tenant-scoped copy of leads, consent
-- and stage history to an owner or admin immediately, and stores nothing but its
-- own record. DELETE is filed with a seven-day cooling-off period and revokes
-- automation at once: the connector is disabled, the kill switch is engaged, queued
-- and running agent runs are cancelled and recurring schedules are disabled. It can
-- be cancelled while scheduled and is executed only after the period. Execution
-- anonymizes lead names and attribution. Consent, stage and draft history is
-- append-only and is retained as a legal record; the retention report says so.
-- Every write goes through workspace_data_requests, which is owned by
-- demandda_workspace_guard and restricted to owners and admins.

CREATE TABLE public.data_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  kind varchar(16) NOT NULL CHECK (kind IN ('EXPORT', 'DELETE')),
  status varchar(16) NOT NULL CHECK (status IN ('SCHEDULED', 'COMPLETED', 'CANCELLED')),
  requested_by uuid NOT NULL,
  scheduled_for timestamptz NULL,
  completed_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  report jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(report) = 'object' AND octet_length(report::text) <= 8192),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES public.tenant_member(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((kind = 'DELETE' AND scheduled_for IS NOT NULL) OR (kind = 'EXPORT' AND scheduled_for IS NULL AND status = 'COMPLETED')),
  CHECK (status <> 'COMPLETED' OR completed_at IS NOT NULL),
  CHECK (status <> 'CANCELLED' OR cancelled_at IS NOT NULL)
);

ALTER TABLE public.data_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_request FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.data_request FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.data_request TO demandda_workspace_guard;
GRANT UPDATE (attribution) ON public.lead TO demandda_workspace_guard;

CREATE POLICY data_request_guard ON public.data_request TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_privacy_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND object_type = 'data_request'
    AND action IN ('privacy.export_completed', 'privacy.delete_requested', 'privacy.delete_cancelled', 'privacy.delete_executed')
  );

CREATE FUNCTION public.workspace_data_requests(
  session_digest text,
  workspace_id uuid,
  operation text,
  payload jsonb DEFAULT NULL,
  audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  v_identity uuid;
  v_member uuid;
  v_role public.member_role;
  v_tenant_status public.tenant_status;
  v_now timestamptz := statement_timestamp();
  v_request public.data_request%ROWTYPE;
  v_request_id uuid;
  v_target uuid;
  v_scheduled timestamptz;
  v_export jsonb;
  v_lead_count integer;
  v_truncated boolean;
  v_rows integer;
  v_connectors integer;
  v_runs integer;
  v_schedules integer;
  v_retained jsonb;
  v_existing uuid;
  v_requests jsonb;
BEGIN
  SELECT s.user_id INTO v_identity
  FROM public.identity_session s
  JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest
    AND s.expires_at > statement_timestamp()
    AND u.status = 'ACTIVE';
  IF v_identity IS NULL THEN
    RETURN jsonb_build_object('code', 'UNAUTHENTICATED');
  END IF;

  PERFORM set_config('app.workspace_user_id', v_identity::text, true);

  SELECT m.id, m.role, t.status INTO v_member, v_role, v_tenant_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = v_identity
    AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF v_member IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  IF v_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'PRIVACY_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  IF operation NOT IN ('list', 'request_export', 'request_delete', 'cancel_request', 'execute_delete') THEN
    RETURN jsonb_build_object('code', 'INVALID_PRIVACY_REQUEST');
  END IF;
  IF operation <> 'list' AND (audit_request_id IS NULL OR audit_request_id = '') THEN
    RETURN jsonb_build_object('code', 'INVALID_PRIVACY_REQUEST');
  END IF;

  IF operation = 'list' THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'kind', r.kind, 'status', r.status,
      'scheduledFor', r.scheduled_for, 'completedAt', r.completed_at,
      'cancelledAt', r.cancelled_at, 'report', r.report, 'createdAt', r.created_at
    ) ORDER BY r.created_at DESC), '[]'::jsonb) INTO v_requests
    FROM public.data_request r;
    RETURN jsonb_build_object('data', jsonb_build_object('requests', v_requests));
  END IF;

  IF v_tenant_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  -- Serialize privacy writes for this workspace.
  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  IF operation = 'request_export' THEN
    SELECT count(*) INTO v_lead_count FROM public.lead WHERE tenant_id = workspace_id;
    v_truncated := v_lead_count > 1000;
    v_export := jsonb_build_object(
      'leads', (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (
        SELECT l.id, l.display_name, l.source_kind, l.attribution, l.stage, l.created_at, l.updated_at
        FROM public.lead l WHERE l.tenant_id = workspace_id ORDER BY l.created_at, l.id LIMIT 1000) x),
      'consents', (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (
        SELECT c.lead_id, c.status, c.source, c.created_at FROM public.consent_record c
        WHERE c.tenant_id = workspace_id ORDER BY c.created_at, c.id LIMIT 1000) x),
      'stageChanges', (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (
        SELECT s.lead_id, s.from_stage, s.to_stage, s.created_at FROM public.lead_stage_change s
        WHERE s.tenant_id = workspace_id ORDER BY s.created_at, s.id LIMIT 1000) x),
      'truncated', v_truncated
    );
    INSERT INTO public.data_request (tenant_id, kind, status, requested_by, completed_at, report)
    VALUES (workspace_id, 'EXPORT', 'COMPLETED', v_member, v_now,
      jsonb_build_object('leadCount', least(v_lead_count, 1000), 'truncated', v_truncated))
    RETURNING id INTO v_request_id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', v_member, 'privacy.export_completed', 'data_request', v_request_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('requestId', v_request_id, 'export', v_export));
  END IF;

  IF operation = 'request_delete' THEN
    SELECT r.id INTO v_existing FROM public.data_request r
    WHERE r.kind = 'DELETE' AND r.status = 'SCHEDULED' LIMIT 1;
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('code', 'DELETE_ALREADY_SCHEDULED', 'requestId', v_existing);
    END IF;

    v_scheduled := v_now + interval '7 days';
    INSERT INTO public.data_request (tenant_id, kind, status, requested_by, scheduled_for)
    VALUES (workspace_id, 'DELETE', 'SCHEDULED', v_member, v_scheduled)
    RETURNING id INTO v_request_id;

    UPDATE public.connector_config
    SET enabled = false, verified_until = NULL, updated_by = v_member, updated_at = v_now
    WHERE tenant_id = workspace_id AND enabled;
    GET DIAGNOSTICS v_connectors = ROW_COUNT;

    INSERT INTO public.engagement_kill_switch (tenant_id, engaged, reason, updated_by, updated_at)
    VALUES (workspace_id, true, 'Deletion requested', v_member, v_now)
    ON CONFLICT (tenant_id) DO UPDATE
      SET engaged = true, reason = 'Deletion requested', updated_by = v_member, updated_at = v_now;

    UPDATE public.agent_run
    SET status = 'CANCELLED', updated_at = v_now
    WHERE tenant_id = workspace_id AND status IN ('QUEUED', 'RUNNING');
    GET DIAGNOSTICS v_runs = ROW_COUNT;

    UPDATE public.recurring_schedule
    SET enabled = false, updated_at = v_now
    WHERE tenant_id = workspace_id AND enabled;
    GET DIAGNOSTICS v_schedules = ROW_COUNT;

    v_retained := jsonb_build_object(
      'revoked', jsonb_build_object(
        'connectorsDisabled', v_connectors,
        'killSwitchEngaged', true,
        'runsCancelled', v_runs,
        'schedulesDisabled', v_schedules),
      'scheduledFor', v_scheduled);
    UPDATE public.data_request SET report = v_retained, updated_at = v_now WHERE id = v_request_id;

    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', v_member, 'privacy.delete_requested', 'data_request', v_request_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('requestId', v_request_id, 'scheduledFor', v_scheduled, 'report', v_retained));
  END IF;

  -- cancel_request and execute_delete address one existing request.
  v_target := NULL;
  IF payload ? 'requestId' AND (payload->>'requestId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_target := (payload->>'requestId')::uuid;
  END IF;
  IF v_target IS NULL THEN
    RETURN jsonb_build_object('code', 'INVALID_PRIVACY_REQUEST');
  END IF;

  SELECT * INTO v_request FROM public.data_request r WHERE r.id = v_target AND r.kind = 'DELETE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'DATA_REQUEST_NOT_FOUND');
  END IF;
  IF v_request.status <> 'SCHEDULED' THEN
    RETURN jsonb_build_object('code', 'DATA_REQUEST_NOT_OPEN');
  END IF;

  IF operation = 'cancel_request' THEN
    UPDATE public.data_request
    SET status = 'CANCELLED', cancelled_at = v_now, updated_at = v_now
    WHERE id = v_request.id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', v_member, 'privacy.delete_cancelled', 'data_request', v_request.id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('requestId', v_request.id, 'note', 'Automation and connector revocations remain in effect until re-enabled.'));
  END IF;

  -- execute_delete
  IF v_request.scheduled_for > v_now THEN
    RETURN jsonb_build_object('code', 'DELETE_COOLING_OFF', 'scheduledFor', v_request.scheduled_for);
  END IF;

  UPDATE public.lead
  SET display_name = '[erased]', attribution = '', updated_at = v_now
  WHERE tenant_id = workspace_id AND (display_name <> '[erased]' OR attribution <> '');
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  v_retained := jsonb_build_object(
    'erased', jsonb_build_object('leadsAnonymized', v_rows),
    'retained', jsonb_build_object(
      'basis', 'APPEND_ONLY_LEGAL_RECORD',
      'consentRecords', (SELECT count(*) FROM public.consent_record WHERE tenant_id = workspace_id),
      'leadStageChanges', (SELECT count(*) FROM public.lead_stage_change WHERE tenant_id = workspace_id),
      'engagementDrafts', (SELECT count(*) FROM public.engagement_draft WHERE tenant_id = workspace_id)));

  UPDATE public.data_request
  SET status = 'COMPLETED', completed_at = v_now, updated_at = v_now, report = report || v_retained
  WHERE id = v_request.id;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (workspace_id, 'MEMBER', v_member, 'privacy.delete_executed', 'data_request', v_request.id, audit_request_id);
  RETURN jsonb_build_object('data', jsonb_build_object('requestId', v_request.id, 'report', v_retained));
END;
$$;

REVOKE EXECUTE ON FUNCTION public.workspace_data_requests(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_data_requests(text, uuid, text, jsonb, text) TO demandda_identity;
ALTER FUNCTION public.workspace_data_requests(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;

COMMIT;
