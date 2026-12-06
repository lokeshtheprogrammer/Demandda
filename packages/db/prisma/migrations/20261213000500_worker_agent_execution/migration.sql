BEGIN;

-- S4 worker execution. The agent queue starts a QUEUED run, executes it, and
-- settles it. The stranded-run reconciler closes runs that a dead worker left
-- behind. Every write goes through a worker-scoped SECURITY DEFINER function owned
-- by the guard role; the engagement worker role gets EXECUTE only, never table
-- access. Each function checks the tenant gate first and re-checks the fence and
-- status under a row lock.

-- Worker-written audit rows: a SYSTEM actor with no member id and fixed actions.
CREATE POLICY audit_event_agent_worker_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM'
    AND actor_id IS NULL
    AND action IN ('ai.worker_run_started', 'ai.worker_run_finished', 'ai.run_reconciled')
    AND object_type = 'agent_run'
  );

-- Starts one QUEUED run. The expected fence is the one the scheduler enqueued
-- (0 for scheduled runs). A successful start bumps the fence, so a duplicate job
-- with the old fence is refused.
CREATE FUNCTION public.worker_agent_start(p_tenant_id uuid, p_run_id uuid, p_expected_fence bigint)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_status text;
  v_fence bigint;
  v_tools integer;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_expected_fence IS NULL OR p_expected_fence < 0 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  -- The gate's own tenant setting does not survive this function's SET clause on
  -- return, so the tenant is set again before any tenant-scoped read.
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT r.status::text, r.fence_token, jsonb_array_length(r.requested_tool_keys)
    INTO v_status, v_fence, v_tools
  FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF v_fence <> p_expected_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF v_status <> 'QUEUED' OR NOT public.ai_may_transition(v_status, 'RUNNING') THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_QUEUED');
  END IF;

  UPDATE public.agent_run SET status = 'RUNNING', fence_token = fence_token + 1, updated_at = statement_timestamp()
    WHERE tenant_id = p_tenant_id AND id = p_run_id;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'ai.worker_run_started', 'agent_run', p_run_id, 'worker-start-' || p_run_id::text);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'runId', p_run_id, 'fenceToken', v_fence + 1, 'toolCount', v_tools));
END $$;

-- Settles one RUNNING run. Only zero-tool runs may succeed: a run that requested
-- tools cannot be marked SUCCEEDED until a tool executor exists. A FAILED run with
-- requested tools gets one FAILED agent_task per tool, so the stream shows why.
-- The unused part of the reservation is released exactly once.
CREATE FUNCTION public.worker_agent_finish(p_tenant_id uuid, p_run_id uuid, p_expected_fence bigint,
  p_status text, p_actual_micro bigint)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_status text;
  v_fence bigint;
  v_reserved bigint;
  v_period date;
  v_tool_keys jsonb;
  v_tools integer;
  v_released bigint;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_expected_fence IS NULL OR p_expected_fence < 0
     OR p_status NOT IN ('SUCCEEDED', 'FAILED') OR p_actual_micro IS NULL OR p_actual_micro < 0 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  -- The gate's own tenant setting does not survive this function's SET clause on
  -- return, so the tenant is set again before any tenant-scoped read.
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT r.status::text, r.fence_token, r.reserved_micro, r.period_start, r.requested_tool_keys
    INTO v_status, v_fence, v_reserved, v_period, v_tool_keys
  FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF v_fence <> p_expected_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF NOT public.ai_may_transition(v_status, p_status) THEN
    RETURN jsonb_build_object('code', 'RUN_STATE_INVALID');
  END IF;
  v_tools := jsonb_array_length(v_tool_keys);
  IF p_status = 'SUCCEEDED' AND v_tools > 0 THEN
    RETURN jsonb_build_object('code', 'TOOL_EXECUTION_REQUIRED');
  END IF;
  IF p_actual_micro > v_reserved THEN
    RETURN jsonb_build_object('code', 'ACTUAL_EXCEEDS_RESERVATION');
  END IF;

  UPDATE public.agent_run SET status = p_status, actual_micro = p_actual_micro,
      fence_token = fence_token + 1, updated_at = statement_timestamp()
    WHERE tenant_id = p_tenant_id AND id = p_run_id;

  IF p_status = 'FAILED' AND v_tools > 0 THEN
    INSERT INTO public.agent_task (tenant_id, agent_run_id, ordinal, tool_key, status, output)
    SELECT p_tenant_id, p_run_id, t.ord::integer, t.key, 'FAILED',
           jsonb_build_object('reason', 'TOOL_EXECUTOR_NOT_IMPLEMENTED')
    FROM jsonb_array_elements_text(v_tool_keys) WITH ORDINALITY AS t(key, ord);
  END IF;

  v_released := v_reserved - p_actual_micro;
  IF v_released > 0 THEN
    INSERT INTO public.budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id)
    VALUES (p_tenant_id, v_period, (v_period + interval '1 month')::date, 'RELEASE', v_released, p_run_id);
  END IF;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'ai.worker_run_finished', 'agent_run', p_run_id, 'worker-finish-' || p_run_id::text);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'runId', p_run_id, 'status', p_status, 'actualMicro', p_actual_micro::text,
    'releasedMicro', v_released::text, 'failedTasks', CASE WHEN p_status = 'FAILED' THEN v_tools ELSE 0 END));
END $$;

-- Lists runs a dead worker left behind. A QUEUED run that nobody started within
-- 15 minutes, or a RUNNING run with no update for 10 minutes, is stranded. Each
-- tenant passes the gate before its runs are read.
CREATE FUNCTION public.worker_stranded_runs(p_limit integer)
RETURNS TABLE (stranded_tenant_id uuid, stranded_run_id uuid, stranded_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  tenant_row record;
  candidate record;
  v_returned integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RETURN;
  END IF;

  FOR tenant_row IN SELECT tn.id FROM public.tenant tn WHERE tn.status = 'ACTIVE' ORDER BY tn.id LOOP
    EXIT WHEN v_returned >= p_limit;
    IF (public.worker_tenant_gate(tenant_row.id)->'data'->>'allowed') IS DISTINCT FROM 'true' THEN
      CONTINUE;
    END IF;
    PERFORM set_config('app.tenant_id', tenant_row.id::text, true);
    FOR candidate IN
      SELECT r.id, r.status::text AS status
      FROM public.agent_run r
      WHERE r.tenant_id = tenant_row.id
        AND ((r.status = 'QUEUED' AND r.updated_at < now() - interval '15 minutes')
          OR (r.status = 'RUNNING' AND r.updated_at < now() - interval '10 minutes'))
      ORDER BY r.updated_at, r.id
      LIMIT 100
    LOOP
      EXIT WHEN v_returned >= p_limit;
      stranded_tenant_id := tenant_row.id;
      stranded_run_id := candidate.id;
      stranded_status := candidate.status;
      v_returned := v_returned + 1;
      RETURN NEXT;
    END LOOP;
  END LOOP;
  RETURN;
END $$;

-- Closes one stranded run. The staleness is checked again under the row lock, so a
-- run that a live worker just started is left alone. QUEUED becomes CANCELLED and
-- RUNNING becomes FAILED. Both release the full reservation exactly once.
CREATE FUNCTION public.worker_reconcile_run(p_tenant_id uuid, p_run_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_status text;
  v_fence bigint;
  v_reserved bigint;
  v_period date;
  v_updated timestamptz;
  v_target text;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  -- The gate's own tenant setting does not survive this function's SET clause on
  -- return, so the tenant is set again before any tenant-scoped read.
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT r.status::text, r.fence_token, r.reserved_micro, r.period_start, r.updated_at
    INTO v_status, v_fence, v_reserved, v_period, v_updated
  FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF NOT ((v_status = 'QUEUED' AND v_updated < now() - interval '15 minutes')
       OR (v_status = 'RUNNING' AND v_updated < now() - interval '10 minutes')) THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_STALE');
  END IF;

  v_target := CASE WHEN v_status = 'QUEUED' THEN 'CANCELLED' ELSE 'FAILED' END;
  IF NOT public.ai_may_transition(v_status, v_target) THEN
    RETURN jsonb_build_object('code', 'RUN_STATE_INVALID');
  END IF;

  UPDATE public.agent_run SET status = v_target, actual_micro = 0,
      fence_token = fence_token + 1, updated_at = statement_timestamp()
    WHERE tenant_id = p_tenant_id AND id = p_run_id;
  IF v_reserved > 0 THEN
    INSERT INTO public.budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id)
    VALUES (p_tenant_id, v_period, (v_period + interval '1 month')::date, 'RELEASE', v_reserved, p_run_id);
  END IF;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'ai.run_reconciled', 'agent_run', p_run_id, 'worker-reconcile-' || p_run_id::text);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'runId', p_run_id, 'status', v_target, 'releasedMicro', v_reserved::text));
END $$;

-- Read-only task progress for one workspace, for the AI stream. It uses the same
-- session and membership checks as workspace_ai, so a revoked member gets the
-- same not-found answer as any other read.
CREATE FUNCTION public.workspace_ai_tasks(session_digest text, workspace_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  member_id uuid;
  workspace_status public.tenant_status;
  tasks_json jsonb;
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
  -- tenant_member reads are scoped to this user, as in workspace_ai.
  PERFORM set_config('app.workspace_user_id', identity_id::text, true);

  SELECT m.id, t.status INTO member_id, workspace_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = identity_id
    AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF member_id IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', k.id, 'runId', k.agent_run_id, 'ordinal', k.ordinal,
      'toolKey', k.tool_key, 'status', k.status, 'output', k.output, 'createdAt', k.created_at)
      ORDER BY k.created_at DESC, k.id), '[]'::jsonb)
    INTO tasks_json
    FROM (SELECT at.* FROM public.agent_task at WHERE at.tenant_id = workspace_id
      ORDER BY at.created_at DESC, at.id LIMIT 100) k;

  RETURN jsonb_build_object('data', jsonb_build_object('tasks', tasks_json));
END $$;

-- Due schedules are read per tenant after that tenant's gate passes. Under forced
-- RLS, a read before any gate sees no rows in a fresh transaction, so the scheduler
-- could never find a due schedule in production.
CREATE OR REPLACE FUNCTION public.worker_due_schedules(p_limit integer)
RETURNS TABLE (due_tenant_id uuid, due_schedule_id uuid, due_goal_id uuid, due_cadence text, due_next_run_at timestamptz, due_fence_token bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  tenant_row record;
  candidate record;
  v_returned integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RETURN;
  END IF;

  FOR tenant_row IN SELECT tn.id FROM public.tenant tn WHERE tn.status = 'ACTIVE' ORDER BY tn.id LOOP
    EXIT WHEN v_returned >= p_limit;
    IF (public.worker_tenant_gate(tenant_row.id)->'data'->>'allowed') IS DISTINCT FROM 'true' THEN
      CONTINUE;
    END IF;
    PERFORM set_config('app.tenant_id', tenant_row.id::text, true);
    FOR candidate IN
      SELECT rs.tenant_id, rs.id, rs.goal_id, rs.cadence, rs.next_run_at, rs.fence_token
      FROM public.recurring_schedule rs
      WHERE rs.tenant_id = tenant_row.id AND rs.enabled AND rs.next_run_at <= now()
      ORDER BY rs.next_run_at, rs.id
      LIMIT 100
    LOOP
      EXIT WHEN v_returned >= p_limit;
      due_tenant_id := candidate.tenant_id;
      due_schedule_id := candidate.id;
      due_goal_id := candidate.goal_id;
      due_cadence := candidate.cadence;
      due_next_run_at := candidate.next_run_at;
      due_fence_token := candidate.fence_token;
      v_returned := v_returned + 1;
      RETURN NEXT;
    END LOOP;
  END LOOP;
  RETURN;
END $$;

ALTER FUNCTION public.worker_agent_start(uuid, uuid, bigint) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_agent_finish(uuid, uuid, bigint, text, bigint) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_stranded_runs(integer) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_reconcile_run(uuid, uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_ai_tasks(text, uuid) OWNER TO demandda_workspace_guard;

REVOKE ALL ON FUNCTION public.worker_agent_start(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_agent_finish(uuid, uuid, bigint, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_stranded_runs(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_reconcile_run(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_ai_tasks(text, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.worker_agent_start(uuid, uuid, bigint) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_agent_finish(uuid, uuid, bigint, text, bigint) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_stranded_runs(integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_reconcile_run(uuid, uuid) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.workspace_ai_tasks(text, uuid) TO demandda_identity;

COMMIT;
