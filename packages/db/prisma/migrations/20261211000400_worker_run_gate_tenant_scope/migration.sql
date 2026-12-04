BEGIN;

-- worker_run_gate reads agent_run under forced RLS keyed on app.tenant_id. It
-- never set that setting, so every run lookup returned no row and every
-- run-bearing job failed closed as RUN_NOT_FOUND. Scope the transaction to the
-- job's tenant after the tenant gate passes, as worker_current_run already does.
-- CREATE OR REPLACE keeps the guard-role owner and the worker EXECUTE grant.
CREATE OR REPLACE FUNCTION public.worker_run_gate(p_tenant_id uuid, p_run_id uuid, p_expected_fence bigint)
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

  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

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

COMMIT;
