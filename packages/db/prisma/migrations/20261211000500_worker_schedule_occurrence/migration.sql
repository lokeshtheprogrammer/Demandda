BEGIN;

-- One run per recurring schedule per occurrence instant. The unique key is the
-- idempotency guard for duplicate or overlapping scheduler ticks.
CREATE TABLE public.schedule_occurrence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  schedule_id uuid NOT NULL,
  occurrence_at timestamptz NOT NULL,
  agent_run_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, schedule_id, occurrence_at),
  UNIQUE (tenant_id, agent_run_id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES public.recurring_schedule (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, agent_run_id) REFERENCES public.agent_run (tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE public.schedule_occurrence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schedule_occurrence FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.schedule_occurrence FROM PUBLIC;
GRANT SELECT, INSERT ON public.schedule_occurrence TO demandda_workspace_guard;
CREATE POLICY schedule_occurrence_guard ON public.schedule_occurrence TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Occurrence history is append-only, as the other AI budget tables are.
CREATE TRIGGER schedule_occurrence_append_only
  BEFORE UPDATE OR DELETE ON public.schedule_occurrence
  FOR EACH ROW EXECUTE FUNCTION public.reject_ai_history_mutation();

-- The scheduler writes SYSTEM audit rows for exactly these two outcomes.
CREATE POLICY audit_event_scheduler_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM'
    AND actor_id IS NULL
    AND action IN ('schedule.occurrence_enqueued', 'schedule.occurrence_budget_exceeded')
    AND object_type = 'agent_run'
  );

-- Enqueue the latest due occurrence of one enabled schedule, in one transaction.
-- It locks the schedule row, reserves budget under a tenant advisory lock, creates
-- the QUEUED run (or a BUDGET_EXCEEDED run), records the occurrence, and advances
-- next_run_at past the dispatched instant. A second call for the same instant finds
-- the schedule no longer due, so duplicate ticks cannot create duplicate runs.
-- Missed periods collapse to the latest one; the skipped count is returned.
CREATE FUNCTION public.worker_enqueue_schedule_occurrence(p_tenant_id uuid, p_schedule_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  sched record;
  v_now timestamptz := statement_timestamp();
  v_step interval;
  v_step_seconds numeric;
  v_skipped bigint;
  v_occurrence timestamptz;
  v_next timestamptz;
  v_existing uuid;
  v_limit bigint;
  v_committed bigint;
  v_remaining bigint;
  v_period date := (date_trunc('month', v_now AT TIME ZONE 'UTC'))::date;
  v_period_end date := (v_period + interval '1 month')::date;
  -- Placeholder per-occurrence reservation (micro-units). Scheduled runs request
  -- no tools and one step, so this is the only cost the scheduler reserves.
  v_reserve constant bigint := 100000;
  v_run uuid;
  v_request text;
BEGIN
  IF p_tenant_id IS NULL OR p_schedule_id IS NULL THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;

  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT rs.goal_id, rs.cadence, rs.next_run_at, rs.enabled, rs.created_by INTO sched
  FROM public.recurring_schedule rs
  WHERE rs.tenant_id = p_tenant_id AND rs.id = p_schedule_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'SCHEDULE_NOT_FOUND');
  END IF;
  IF NOT sched.enabled THEN
    RETURN jsonb_build_object('code', 'SCHEDULE_DISABLED');
  END IF;
  IF sched.next_run_at > v_now THEN
    RETURN jsonb_build_object('code', 'NOT_DUE');
  END IF;

  v_step := CASE sched.cadence WHEN 'DAILY' THEN interval '24 hours' ELSE interval '168 hours' END;
  v_step_seconds := extract(epoch from v_step);
  v_skipped := floor(extract(epoch from (v_now - sched.next_run_at)) / v_step_seconds)::bigint;
  v_occurrence := sched.next_run_at + v_skipped * v_step;
  v_next := v_occurrence + v_step;

  SELECT so.agent_run_id INTO v_existing FROM public.schedule_occurrence so
  WHERE so.tenant_id = p_tenant_id AND so.schedule_id = p_schedule_id AND so.occurrence_at = v_occurrence;
  IF FOUND THEN
    RETURN jsonb_build_object('data', jsonb_build_object(
      'created', false, 'runId', v_existing, 'occurrence', v_occurrence, 'skipped', v_skipped));
  END IF;

  SELECT bp.limit_micro INTO v_limit FROM public.budget_policy bp
  WHERE bp.tenant_id = p_tenant_id ORDER BY bp.version DESC LIMIT 1;
  IF v_limit IS NULL THEN
    RETURN jsonb_build_object('code', 'BUDGET_NOT_CONFIGURED');
  END IF;

  -- Serialize budget reservations per tenant so concurrent schedules cannot
  -- both reserve the same remaining budget.
  PERFORM pg_advisory_xact_lock(hashtextextended('budget:' || p_tenant_id::text, 0));
  SELECT coalesce(sum(CASE WHEN l.entry_kind = 'RESERVE' THEN l.amount_micro ELSE -l.amount_micro END), 0)
    INTO v_committed
    FROM public.budget_ledger l
    WHERE l.tenant_id = p_tenant_id AND l.period_start = v_period;
  v_remaining := v_limit - v_committed;
  v_request := 'scheduler-' || p_schedule_id::text || '-' || extract(epoch from v_occurrence)::bigint::text;

  IF v_reserve > v_remaining THEN
    INSERT INTO public.agent_run (tenant_id, goal_id, status, requested_tool_keys, max_steps,
      reserved_micro, actual_micro, period_start, requested_by)
    VALUES (p_tenant_id, sched.goal_id, 'BUDGET_EXCEEDED', '[]'::jsonb, 1, 0, 0, v_period, sched.created_by)
    RETURNING id INTO v_run;
    INSERT INTO public.schedule_occurrence (tenant_id, schedule_id, occurrence_at, agent_run_id)
    VALUES (p_tenant_id, p_schedule_id, v_occurrence, v_run);
    UPDATE public.recurring_schedule SET next_run_at = v_next, updated_at = v_now
    WHERE tenant_id = p_tenant_id AND id = p_schedule_id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (p_tenant_id, 'SYSTEM', NULL, 'schedule.occurrence_budget_exceeded', 'agent_run', v_run, v_request);
    RETURN jsonb_build_object('code', 'BUDGET_EXCEEDED', 'runId', v_run, 'occurrence', v_occurrence);
  END IF;

  INSERT INTO public.agent_run (tenant_id, goal_id, status, requested_tool_keys, max_steps,
    reserved_micro, period_start, requested_by)
  VALUES (p_tenant_id, sched.goal_id, 'QUEUED', '[]'::jsonb, 1, v_reserve, v_period, sched.created_by)
  RETURNING id INTO v_run;
  INSERT INTO public.budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id)
  VALUES (p_tenant_id, v_period, v_period_end, 'RESERVE', v_reserve, v_run);
  INSERT INTO public.budget_alert (tenant_id, period_start, threshold_bps, committed_micro, limit_micro)
  SELECT p_tenant_id, v_period, th.bps, v_committed + v_reserve, v_limit
  FROM (VALUES (8000), (9500), (10000)) AS th(bps)
  WHERE (v_committed + v_reserve)::numeric * 10000 >= v_limit::numeric * th.bps
  ON CONFLICT (tenant_id, period_start, threshold_bps) DO NOTHING;
  INSERT INTO public.schedule_occurrence (tenant_id, schedule_id, occurrence_at, agent_run_id)
  VALUES (p_tenant_id, p_schedule_id, v_occurrence, v_run);
  UPDATE public.recurring_schedule SET next_run_at = v_next, updated_at = v_now
  WHERE tenant_id = p_tenant_id AND id = p_schedule_id;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'schedule.occurrence_enqueued', 'agent_run', v_run, v_request);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'created', true, 'runId', v_run, 'fenceToken', 0, 'occurrence', v_occurrence,
    'skipped', v_skipped, 'reservedMicro', v_reserve::text));
END $$;

ALTER FUNCTION public.worker_enqueue_schedule_occurrence(uuid, uuid) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.worker_enqueue_schedule_occurrence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_enqueue_schedule_occurrence(uuid, uuid) TO demandda_engagement_worker;

-- The due list must name each schedule so the scheduler can enqueue it. The
-- return shape changes, so the earlier function is dropped and recreated.
DROP FUNCTION public.worker_due_schedules(integer);
CREATE FUNCTION public.worker_due_schedules(p_limit integer)
RETURNS TABLE (due_tenant_id uuid, due_schedule_id uuid, due_goal_id uuid, due_cadence text, due_next_run_at timestamptz, due_fence_token bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  candidate record;
  v_gate jsonb;
  v_returned integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RETURN;
  END IF;

  FOR candidate IN
    SELECT rs.tenant_id, rs.id, rs.goal_id, rs.cadence, rs.next_run_at, rs.fence_token
    FROM public.recurring_schedule rs
    WHERE rs.enabled AND rs.next_run_at <= now()
    ORDER BY rs.next_run_at, rs.tenant_id, rs.id
    LIMIT 1000
  LOOP
    EXIT WHEN v_returned >= p_limit;
    v_gate := public.worker_tenant_gate(candidate.tenant_id);
    IF (v_gate->'data'->>'allowed') = 'true' THEN
      due_tenant_id := candidate.tenant_id;
      due_schedule_id := candidate.id;
      due_goal_id := candidate.goal_id;
      due_cadence := candidate.cadence;
      due_next_run_at := candidate.next_run_at;
      due_fence_token := candidate.fence_token;
      v_returned := v_returned + 1;
      RETURN NEXT;
    END IF;
  END LOOP;
  RETURN;
END $$;

ALTER FUNCTION public.worker_due_schedules(integer) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.worker_due_schedules(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_due_schedules(integer) TO demandda_engagement_worker;

COMMIT;
