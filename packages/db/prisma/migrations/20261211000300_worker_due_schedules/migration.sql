BEGIN;

-- Scheduler read (PRD §8.5). The guard role may read recurring schedules across
-- tenants only when they are enabled and due. That is the one widening: every
-- other read stays keyed on app.tenant_id. The worker role still gets no table
-- grants, only EXECUTE on the function below.
CREATE POLICY recurring_schedule_due_read ON public.recurring_schedule FOR SELECT TO demandda_workspace_guard
  USING (enabled AND next_run_at <= now());

-- Returns at most p_limit due schedules whose tenant passes the tenant gate
-- (active, unpaused, kill switch off, no scheduled or executed DELETE). Each
-- candidate is gated individually, so a blocked tenant never occupies a result.
CREATE FUNCTION public.worker_due_schedules(p_limit integer)
RETURNS TABLE (due_tenant_id uuid, due_goal_id uuid, due_cadence text, due_next_run_at timestamptz, due_fence_token bigint)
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
    SELECT rs.tenant_id, rs.goal_id, rs.cadence, rs.next_run_at, rs.fence_token
    FROM public.recurring_schedule rs
    WHERE rs.enabled AND rs.next_run_at <= now()
    ORDER BY rs.next_run_at, rs.tenant_id, rs.goal_id
    LIMIT 1000
  LOOP
    EXIT WHEN v_returned >= p_limit;
    v_gate := public.worker_tenant_gate(candidate.tenant_id);
    IF (v_gate->'data'->>'allowed') = 'true' THEN
      due_tenant_id := candidate.tenant_id;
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
