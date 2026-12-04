BEGIN;

-- Fence-token lookup for the worker. The engagement worker may read one run's
-- status and fence token for one tenant, and nothing else. The function is owned
-- by the guard role that already holds forced-RLS access to agent_run, and it
-- scopes the read to the tenant it was given. The worker role gets no table grants.
CREATE FUNCTION public.worker_current_run(p_tenant_id uuid, p_run_id uuid)
RETURNS TABLE (status text, fence_token bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  RETURN QUERY
    SELECT r.status::text, r.fence_token
    FROM public.agent_run r
    WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id;
END $$;

ALTER FUNCTION public.worker_current_run(uuid, uuid) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.worker_current_run(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_current_run(uuid, uuid) TO demandda_engagement_worker;

COMMIT;
