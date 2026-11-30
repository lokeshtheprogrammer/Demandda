BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'demandda_workspace_guard') THEN
    CREATE ROLE demandda_workspace_guard NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'demandda_workspace_guard'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'demandda_workspace_guard must be a restricted group role';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO demandda_workspace_guard;
GRANT SELECT ON identity_session TO demandda_workspace_guard;
GRANT SELECT (id, status) ON user_account TO demandda_workspace_guard;
GRANT SELECT, INSERT ON tenant TO demandda_workspace_guard;
GRANT UPDATE (row_version, updated_at) ON tenant TO demandda_workspace_guard;
GRANT SELECT, INSERT ON tenant_member TO demandda_workspace_guard;
GRANT INSERT ON audit_event TO demandda_workspace_guard;

CREATE POLICY tenant_member_guard_read ON tenant_member FOR SELECT TO demandda_workspace_guard
  USING (
    user_id = nullif(current_setting('app.workspace_user_id', true), '')::uuid
    OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  );
CREATE POLICY tenant_member_guard_bootstrap ON tenant_member FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    user_id = nullif(current_setting('app.workspace_user_id', true), '')::uuid
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND role = 'OWNER' AND status = 'ACTIVE'
  );
CREATE POLICY audit_event_guard_bootstrap ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action = 'workspace.created' AND object_type = 'tenant'
    AND object_id = tenant_id
  );

CREATE FUNCTION public.authorized_workspaces(session_digest text, requested_id uuid DEFAULT NULL)
RETURNS TABLE (id uuid, slug text, name text, status text, role text)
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
    SELECT workspace.id, workspace.slug::text, workspace.name::text, workspace.status::text, member.role::text
    FROM public.tenant_member member JOIN public.tenant workspace ON workspace.id = member.tenant_id
    WHERE member.user_id = identity_id AND member.status = 'ACTIVE'
      AND workspace.status IN ('ACTIVE', 'SUSPENDED')
      AND (requested_id IS NULL OR workspace.id = requested_id)
    ORDER BY workspace.name, workspace.id
    LIMIT 100;
END $$;

CREATE FUNCTION public.bootstrap_workspace(
  session_digest text, workspace_slug text, workspace_name text,
  workspace_timezone text, workspace_locale text, workspace_currency text, audit_request_id text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  workspace_id uuid := gen_random_uuid();
  member_id uuid := gen_random_uuid();
BEGIN
  SELECT session.user_id INTO identity_id
  FROM public.identity_session session JOIN public.user_account account ON account.id = session.user_id
  WHERE session.token_hash = session_digest AND session.expires_at > statement_timestamp()
    AND account.status = 'ACTIVE';
  IF identity_id IS NULL THEN RETURN NULL; END IF;

  PERFORM set_config('app.workspace_user_id', identity_id::text, true);
  PERFORM set_config('app.tenant_id', workspace_id::text, true);
  INSERT INTO public.tenant (id, slug, name, timezone, locale, reporting_currency)
  VALUES (workspace_id, workspace_slug, workspace_name, workspace_timezone, workspace_locale, workspace_currency);
  INSERT INTO public.tenant_member (id, tenant_id, user_id, role, status, joined_at)
  VALUES (member_id, workspace_id, identity_id, 'OWNER', 'ACTIVE', statement_timestamp());
  SET CONSTRAINTS public.tenant_requires_active_owner, public.membership_requires_active_owner IMMEDIATE;
  SET CONSTRAINTS public.tenant_requires_active_owner, public.membership_requires_active_owner DEFERRED;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (workspace_id, 'MEMBER', member_id, 'workspace.created', 'tenant', workspace_id, audit_request_id);
  RETURN workspace_id;
END $$;

GRANT CREATE ON SCHEMA public TO demandda_workspace_guard;
ALTER FUNCTION public.authorized_workspaces(text, uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.bootstrap_workspace(text, text, text, text, text, text, text) OWNER TO demandda_workspace_guard;
REVOKE CREATE ON SCHEMA public FROM demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.authorized_workspaces(text, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.bootstrap_workspace(text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.authorized_workspaces(text, uuid) TO demandda_identity;
GRANT EXECUTE ON FUNCTION public.bootstrap_workspace(text, text, text, text, text, text, text) TO demandda_identity;

COMMIT;
