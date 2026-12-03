BEGIN;

-- S6 demo workspaces. The workspace listing now reports demo_mode so every workspace
-- page can show the synthetic-data banner. The column already exists on tenant and
-- only the seed script sets it; no request path can change it.

DROP FUNCTION public.authorized_workspaces(text, uuid);

CREATE FUNCTION public.authorized_workspaces(session_digest text, requested_id uuid DEFAULT NULL)
RETURNS TABLE (id uuid, slug text, name text, status text, role text, demo_mode boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
BEGIN
  SELECT session.user_id INTO identity_id
  FROM public.identity_session session JOIN public.user_account account ON account.id = session.user_id
  WHERE session.token_hash = session_digest AND session.expires_at > statement_timestamp()
    AND account.status = 'ACTIVE';
  IF identity_id IS NULL THEN RETURN; END IF;

  PERFORM set_config('app.workspace_user_id', identity_id::text, true);
  RETURN QUERY
    SELECT workspace.id, workspace.slug::text, workspace.name::text, workspace.status::text, member.role::text,
           workspace.demo_mode
    FROM public.tenant_member member JOIN public.tenant workspace ON workspace.id = member.tenant_id
    WHERE member.user_id = identity_id AND member.status = 'ACTIVE'
      AND workspace.status IN ('ACTIVE', 'SUSPENDED')
      AND (requested_id IS NULL OR workspace.id = requested_id)
    ORDER BY workspace.name, workspace.id
    LIMIT 100;
END $$;

REVOKE EXECUTE ON FUNCTION public.authorized_workspaces(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.authorized_workspaces(text, uuid) TO demandda_identity;
ALTER FUNCTION public.authorized_workspaces(text, uuid) OWNER TO demandda_workspace_guard;

COMMIT;
