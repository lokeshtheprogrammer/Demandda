BEGIN;

CREATE TYPE twin_entity_kind AS ENUM ('PROFILE', 'OFFERING', 'CAPABILITY', 'RESOURCE', 'ECONOMICS', 'PERSONA');

CREATE TABLE twin_entity (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    kind twin_entity_kind NOT NULL,
    external_key text,
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, id, kind),
    UNIQUE (tenant_id, kind, external_key)
);

CREATE TABLE business_profile (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    entity_id uuid NOT NULL,
    entity_kind twin_entity_kind NOT NULL DEFAULT 'PROFILE' CHECK (entity_kind = 'PROFILE'),
    industry varchar(100) NOT NULL CHECK (length(btrim(industry)) >= 2),
    website_url varchar(2048),
    description varchar(2000),
    regions_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(regions_json) = 'array' AND jsonb_array_length(regions_json) <= 20),
    restrictions_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(restrictions_json) = 'array' AND jsonb_array_length(restrictions_json) <= 20),
    template_version text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
    CHECK (website_url IS NOT NULL OR length(btrim(coalesce(description, ''))) >= 10),
    UNIQUE (tenant_id),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, entity_id, entity_kind),
    FOREIGN KEY (tenant_id, entity_id, entity_kind)
      REFERENCES twin_entity(tenant_id, id, kind) ON DELETE RESTRICT
);

ALTER TABLE twin_entity ENABLE ROW LEVEL SECURITY;
ALTER TABLE twin_entity FORCE ROW LEVEL SECURITY;
ALTER TABLE business_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_profile FORCE ROW LEVEL SECURITY;
REVOKE ALL ON twin_entity, business_profile FROM PUBLIC;
GRANT SELECT, INSERT ON twin_entity TO demandda_workspace_guard;
GRANT SELECT, INSERT ON business_profile TO demandda_workspace_guard;
GRANT UPDATE (industry, website_url, description, regions_json, restrictions_json, updated_at, row_version) ON business_profile TO demandda_workspace_guard;

CREATE POLICY twin_profile_guard ON twin_entity TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND kind = 'PROFILE')
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND kind = 'PROFILE');
CREATE POLICY business_profile_guard ON business_profile TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY audit_event_profile_guard ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER' AND action = 'business_profile.saved' AND object_type = 'business_profile'
  );

CREATE FUNCTION public.workspace_business_profile(
    session_digest text, workspace_id uuid, changes jsonb DEFAULT NULL,
    expected_version bigint DEFAULT NULL, audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
    identity_id uuid;
    actor_id uuid;
    actor_role public.member_role;
    workspace_status public.tenant_status;
    profile public.business_profile%ROWTYPE;
    profile_entity_id uuid;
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

    IF changes IS NOT NULL THEN
        IF actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'PROFILE_WRITE_FORBIDDEN'); END IF;
        -- Serialize writes to this workspace, including updates to tenant suspension.
        PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
        IF NOT FOUND THEN RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED'); END IF;
        -- Recheck membership after acquiring the workspace lock.
        SELECT member.role INTO actor_role FROM public.tenant_member member
        WHERE member.id = actor_id AND member.tenant_id = workspace_id AND member.status = 'ACTIVE';
        IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
            RETURN jsonb_build_object('code', 'PROFILE_WRITE_FORBIDDEN');
        END IF;
    END IF;

    PERFORM set_config('app.tenant_id', workspace_id::text, true);
    SELECT * INTO profile FROM public.business_profile WHERE tenant_id = workspace_id;

    IF changes IS NOT NULL THEN
        IF coalesce(profile.row_version, 0) IS DISTINCT FROM expected_version THEN
            RETURN jsonb_build_object('code', 'PROFILE_VERSION_CONFLICT');
        END IF;
        IF profile.id IS NULL THEN
            INSERT INTO public.twin_entity (tenant_id, kind, external_key)
            VALUES (workspace_id, 'PROFILE', 'business-profile') RETURNING id INTO profile_entity_id;
            INSERT INTO public.business_profile (tenant_id, entity_id, industry, website_url, description, regions_json, restrictions_json)
            VALUES (workspace_id, profile_entity_id, changes->>'industry', changes->>'websiteUrl',
                    changes->>'description', changes->'regions', changes->'restrictions')
            RETURNING * INTO profile;
        ELSE
            UPDATE public.business_profile SET industry = changes->>'industry', website_url = changes->>'websiteUrl',
                description = changes->>'description', regions_json = changes->'regions', restrictions_json = changes->'restrictions',
                updated_at = statement_timestamp(), row_version = row_version + 1
            WHERE id = profile.id AND tenant_id = workspace_id RETURNING * INTO profile;
        END IF;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'business_profile.saved', 'business_profile', profile.id, audit_request_id);
    END IF;

    RETURN jsonb_build_object('data', CASE WHEN profile.id IS NULL THEN NULL ELSE jsonb_build_object(
       'industry', profile.industry, 'websiteUrl', profile.website_url, 'description', profile.description,
       'regions', profile.regions_json, 'restrictions', profile.restrictions_json, 'version', profile.row_version::text
    ) END);
END $$;

GRANT CREATE ON SCHEMA public TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_business_profile(text, uuid, jsonb, bigint, text) OWNER TO demandda_workspace_guard;
REVOKE CREATE ON SCHEMA public FROM demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_business_profile(text, uuid, jsonb, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_business_profile(text, uuid, jsonb, bigint, text) TO demandda_identity;

COMMIT;
