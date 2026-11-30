BEGIN;

GRANT UPDATE (role, status, updated_at, row_version) ON tenant_member TO demandda_workspace_guard;

CREATE POLICY tenant_member_guard_manage ON tenant_member FOR UPDATE TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND role <> 'OWNER')
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND role <> 'OWNER');

CREATE POLICY audit_event_team_guard ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action IN ('member.role_changed', 'member.revoked')
    AND object_type = 'tenant_member'
  );

CREATE FUNCTION public.workspace_team(
    session_digest text, workspace_id uuid, operation text, target_id uuid DEFAULT NULL,
    new_role public.member_role DEFAULT NULL, expected_version bigint DEFAULT NULL, audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
    identity_id uuid;
    actor_id uuid;
    actor_role public.member_role;
    workspace_status public.tenant_status;
    target public.tenant_member%ROWTYPE;
BEGIN
    SELECT session.user_id INTO identity_id
    FROM public.identity_session session JOIN public.user_account account ON account.id = session.user_id
    WHERE session.token_hash = session_digest AND session.expires_at > statement_timestamp()
      AND account.status = 'ACTIVE';
    IF identity_id IS NULL THEN RETURN jsonb_build_object('code', 'UNAUTHENTICATED'); END IF;

    PERFORM set_config('app.workspace_user_id', identity_id::text, true);
    SELECT member.id, member.role, workspace.status INTO actor_id, actor_role, workspace_status
    FROM public.tenant_member member JOIN public.tenant workspace ON workspace.id = member.tenant_id
    WHERE member.user_id = identity_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE'
      AND workspace.status IN ('ACTIVE', 'SUSPENDED');
    IF actor_id IS NULL THEN RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND'); END IF;
    IF workspace_status = 'SUSPENDED' THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
    IF actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'TEAM_FORBIDDEN'); END IF;

    IF operation = 'list' THEN
        PERFORM set_config('app.tenant_id', workspace_id::text, true);
        RETURN jsonb_build_object('data', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'id', member.id, 'role', member.role, 'status', member.status,
                'joinedAt', member.joined_at, 'version', member.row_version::text, 'isYou', member.id = actor_id,
                'manageable', member.id <> actor_id AND member.status = 'ACTIVE'
                    AND member.role <> 'OWNER' AND (actor_role = 'OWNER' OR member.role <> 'ADMIN')
            ) ORDER BY member.created_at, member.id)
            FROM public.tenant_member member
            WHERE member.tenant_id = workspace_id AND member.status = 'ACTIVE'
        ), '[]'::jsonb));
    END IF;

    IF operation IS NULL OR operation NOT IN ('change_role', 'revoke') OR target_id IS NULL
       OR expected_version IS NULL OR (operation = 'change_role' AND new_role IS NULL) THEN
        RETURN jsonb_build_object('code', 'INVALID_TEAM_REQUEST');
    END IF;

    -- Team and workspace edits share this lock. Recheck authority after waiting.
    PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
    SELECT member.role INTO actor_role FROM public.tenant_member member
    WHERE member.id = actor_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE';
    IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'TEAM_FORBIDDEN'); END IF;

    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    SELECT * INTO target FROM public.tenant_member
    WHERE id = target_id AND tenant_id = workspace_id AND status = 'ACTIVE';
    IF NOT FOUND THEN RETURN jsonb_build_object('code', 'MEMBER_NOT_FOUND'); END IF;
    IF target.id = actor_id OR target.role = 'OWNER' OR new_role = 'OWNER'
       OR (actor_role = 'ADMIN' AND (target.role = 'ADMIN' OR new_role = 'ADMIN')) THEN
        RETURN jsonb_build_object('code', 'TEAM_FORBIDDEN');
    END IF;
    IF target.row_version <> expected_version THEN RETURN jsonb_build_object('code', 'MEMBER_VERSION_CONFLICT'); END IF;

    IF operation = 'change_role' AND target.role = new_role THEN
        RETURN jsonb_build_object('data', jsonb_build_object('id', target.id));
    END IF;
    UPDATE public.tenant_member
    SET role = CASE WHEN operation = 'change_role' THEN new_role ELSE target.role END,
        status = CASE WHEN operation = 'revoke' THEN 'REVOKED'::public.member_status ELSE target.status END,
        row_version = row_version + 1, updated_at = statement_timestamp()
    WHERE id = target.id AND tenant_id = workspace_id;
    SET CONSTRAINTS public.membership_requires_active_owner IMMEDIATE;
    SET CONSTRAINTS public.membership_requires_active_owner DEFERRED;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id, redacted_metadata)
    VALUES (workspace_id, 'MEMBER', actor_id,
        CASE WHEN operation = 'revoke' THEN 'member.revoked' ELSE 'member.role_changed' END,
        'tenant_member', target.id, audit_request_id,
        CASE WHEN operation = 'revoke' THEN '{}'::jsonb ELSE jsonb_build_object('fromRole', target.role, 'toRole', new_role) END);
    RETURN jsonb_build_object('data', jsonb_build_object('id', target.id));
END $$;

GRANT CREATE ON SCHEMA public TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_team(text, uuid, text, uuid, public.member_role, bigint, text) OWNER TO demandda_workspace_guard;
REVOKE CREATE ON SCHEMA public FROM demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_team(text, uuid, text, uuid, public.member_role, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_team(text, uuid, text, uuid, public.member_role, bigint, text) TO demandda_identity;

COMMIT;
