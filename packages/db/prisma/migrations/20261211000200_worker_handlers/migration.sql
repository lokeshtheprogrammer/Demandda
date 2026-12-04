BEGIN;

-- Worker gates (PRD §8.5). The engagement worker role may ask two narrow
-- questions: may this tenant do work right now, and does this run still belong
-- to this worker. Each function is owned by the guard role, sets the tenant it
-- was given, and returns a decision rather than data. The worker role holds no
-- table grants.

-- Tenant gate: the workspace is active, dispatch is not paused, the kill switch
-- is off, and no DataRequest DELETE is scheduled or executed for the tenant.
CREATE FUNCTION public.worker_tenant_gate(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_status public.tenant_status;
  v_paused boolean;
  v_engaged boolean;
  v_delete_blocks boolean;
BEGIN
  IF p_tenant_id IS NULL THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT t.status INTO v_status FROM public.tenant t WHERE t.id = p_tenant_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'TENANT_NOT_FOUND');
  END IF;
  IF v_status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('code', 'TENANT_NOT_ACTIVE');
  END IF;

  SELECT s.dispatch_paused INTO v_paused
  FROM public.tenant_settings s WHERE s.tenant_id = p_tenant_id;
  IF coalesce(v_paused, false) THEN
    RETURN jsonb_build_object('code', 'DISPATCH_PAUSED');
  END IF;

  SELECT k.engaged INTO v_engaged
  FROM public.engagement_kill_switch k WHERE k.tenant_id = p_tenant_id;
  IF coalesce(v_engaged, false) THEN
    RETURN jsonb_build_object('code', 'KILL_SWITCH_ENGAGED');
  END IF;

  -- A scheduled or executed erasure blocks new work. A cancelled one does not.
  SELECT EXISTS (
    SELECT 1 FROM public.data_request r
    WHERE r.tenant_id = p_tenant_id AND r.kind = 'DELETE'
      AND r.status IN ('SCHEDULED', 'COMPLETED')
  ) INTO v_delete_blocks;
  IF v_delete_blocks THEN
    RETURN jsonb_build_object('code', 'DELETE_REQUEST_BLOCKS');
  END IF;

  RETURN jsonb_build_object('data', jsonb_build_object('allowed', true));
END $$;

-- Run gate: the tenant gate passes, the run exists for this tenant, its fence
-- token still matches the job's expected token, and it is RUNNING.
CREATE FUNCTION public.worker_run_gate(p_tenant_id uuid, p_run_id uuid, p_expected_fence bigint)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_status text;
  v_fence bigint;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_expected_fence IS NULL OR p_expected_fence < 0 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;

  SELECT r.status::text, r.fence_token INTO v_status, v_fence
  FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF v_fence <> p_expected_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF v_status <> 'RUNNING' THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_RUNNING');
  END IF;

  RETURN jsonb_build_object('data', jsonb_build_object('allowed', true));
END $$;

ALTER FUNCTION public.worker_tenant_gate(uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_run_gate(uuid, uuid, bigint) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.worker_tenant_gate(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_run_gate(uuid, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_tenant_gate(uuid) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_run_gate(uuid, uuid, bigint) TO demandda_engagement_worker;

COMMIT;
