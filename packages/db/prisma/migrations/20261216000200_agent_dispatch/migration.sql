BEGIN;

-- Dispatch for member-admitted AI employee runs. Admission leaves a run QUEUED
-- at fence 0; nothing enqueued it, so it waited until the stranded-run
-- reconciler failed it. The worker now asks for queued runs and enqueues each
-- once (the job id is the run id, so BullMQ drops duplicates, and
-- worker_agent_start's fence refuses a second start).
CREATE FUNCTION public.worker_queued_runs(p_limit integer)
RETURNS TABLE (queued_tenant_id uuid, queued_run_id uuid, queued_fence_token bigint)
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
      SELECT r.id, r.fence_token FROM public.agent_run r
      WHERE r.tenant_id = tenant_row.id AND r.status = 'QUEUED'
      ORDER BY r.created_at, r.id
      LIMIT 25
    LOOP
      EXIT WHEN v_returned >= p_limit;
      queued_tenant_id := tenant_row.id;
      queued_run_id := candidate.id;
      queued_fence_token := candidate.fence_token;
      v_returned := v_returned + 1;
      RETURN NEXT;
    END LOOP;
  END LOOP;
  RETURN;
END $$;

ALTER FUNCTION public.worker_queued_runs(integer) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.worker_queued_runs(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_queued_runs(integer) TO demandda_engagement_worker;

COMMIT;
