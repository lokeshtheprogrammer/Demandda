BEGIN;

CREATE TABLE public.business_capability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  name varchar(100) NOT NULL CHECK (length(btrim(name)) >= 2),
  description varchar(1000),
  category varchar(100),
  verification_state text NOT NULL DEFAULT 'DECLARED' CHECK (verification_state IN ('DECLARED', 'VERIFIED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE public.customer_persona (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  name varchar(100) NOT NULL CHECK (length(btrim(name)) >= 2),
  segment varchar(100),
  pain_points varchar(2000),
  buying_triggers varchar(2000),
  channels_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(channels_json) = 'array' AND jsonb_array_length(channels_json) <= 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE public.evidence_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  subject_kind text NOT NULL CHECK (subject_kind IN ('CAPABILITY', 'PERSONA', 'OFFERING')),
  subject_id uuid NOT NULL,
  claim varchar(500) NOT NULL CHECK (length(btrim(claim)) >= 3),
  source_kind varchar(32) NOT NULL CHECK (source_kind IN ('MANUAL', 'DOCUMENT', 'WEBSITE', 'CONNECTOR')),
  source_reference varchar(2048),
  observed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX evidence_record_tenant_id_subject_idx ON public.evidence_record (tenant_id, subject_kind, subject_id);

ALTER TABLE public.business_capability ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_capability FORCE ROW LEVEL SECURITY;
ALTER TABLE public.customer_persona ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_persona FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_record FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.business_capability, public.customer_persona, public.evidence_record FROM PUBLIC;
GRANT SELECT, INSERT ON public.business_capability, public.customer_persona, public.evidence_record TO demandda_workspace_guard;
GRANT UPDATE (archived_at) ON public.business_capability, public.customer_persona TO demandda_workspace_guard;

CREATE POLICY business_capability_guard ON public.business_capability TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY customer_persona_guard ON public.customer_persona TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY evidence_record_guard ON public.evidence_record TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_twin_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action IN ('capability.declared', 'capability.archived') AND object_type = 'business_capability')
      OR (action IN ('persona.declared', 'persona.archived') AND object_type = 'customer_persona')
      OR (action = 'evidence.recorded' AND object_type = 'evidence_record')
    )
  );

CREATE FUNCTION public.workspace_business_twin(
  session_digest text,
  workspace_id uuid,
  entity text,
  operation text,
  payload jsonb DEFAULT NULL,
  audit_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_id uuid;
  actor_role public.member_role;
  workspace_status public.tenant_status;
  uuid_re text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  target_id uuid;
  row_id uuid;
  subject_ok boolean;
  channel_count integer;
BEGIN
  SELECT s.user_id INTO identity_id
  FROM public.identity_session s
  JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest
    AND s.expires_at > statement_timestamp()
    AND u.status = 'ACTIVE';
  IF identity_id IS NULL THEN
    RETURN jsonb_build_object('code', 'UNAUTHENTICATED');
  END IF;

  PERFORM set_config('app.workspace_user_id', identity_id::text, true);

  SELECT m.id, m.role, t.status INTO actor_id, actor_role, workspace_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = identity_id
    AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF actor_id IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  IF entity NOT IN ('capability', 'persona', 'evidence') THEN
    RETURN jsonb_build_object('code', 'INVALID_TWIN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  IF operation = 'list' THEN
    IF entity = 'capability' THEN
      RETURN jsonb_build_object('data', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'description', x.description,
          'category', x.category, 'verification', x.verification_state) ORDER BY x.name, x.id)
        FROM public.business_capability x WHERE x.tenant_id = workspace_id AND x.archived_at IS NULL
      ), '[]'::jsonb));
    ELSIF entity = 'persona' THEN
      RETURN jsonb_build_object('data', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'segment', x.segment,
          'painPoints', x.pain_points, 'buyingTriggers', x.buying_triggers, 'channels', x.channels_json)
          ORDER BY x.name, x.id)
        FROM public.customer_persona x WHERE x.tenant_id = workspace_id AND x.archived_at IS NULL
      ), '[]'::jsonb));
    ELSE
      RETURN jsonb_build_object('data', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', x.id, 'subjectKind', x.subject_kind, 'subjectId', x.subject_id,
          'claim', x.claim, 'sourceKind', x.source_kind, 'sourceReference', x.source_reference,
          'observedAt', x.observed_at) ORDER BY x.created_at DESC, x.id)
        FROM (SELECT * FROM public.evidence_record WHERE tenant_id = workspace_id
              ORDER BY created_at DESC, id LIMIT 100) x
      ), '[]'::jsonb));
    END IF;
  END IF;

  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'TWIN_WRITE_FORBIDDEN');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_TWIN');
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  SELECT m.role INTO actor_role
  FROM public.tenant_member m
  WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
  IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'TWIN_WRITE_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  BEGIN
    IF operation = 'create' AND entity = 'capability' THEN
      IF length(btrim(coalesce(payload->>'name', ''))) NOT BETWEEN 2 AND 100
         OR length(coalesce(payload->>'description', '')) > 1000
         OR length(coalesce(payload->>'category', '')) > 100 THEN
        RAISE EXCEPTION 'INVALID_TWIN';
      END IF;
      INSERT INTO public.business_capability (tenant_id, name, description, category)
      VALUES (workspace_id, btrim(payload->>'name'), nullif(btrim(coalesce(payload->>'description', '')), ''),
              nullif(btrim(coalesce(payload->>'category', '')), ''))
      RETURNING id INTO row_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'capability.declared', 'business_capability', row_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', row_id));
    END IF;

    IF operation = 'create' AND entity = 'persona' THEN
      IF length(btrim(coalesce(payload->>'name', ''))) NOT BETWEEN 2 AND 100
         OR length(coalesce(payload->>'segment', '')) > 100
         OR length(coalesce(payload->>'painPoints', '')) > 2000
         OR length(coalesce(payload->>'buyingTriggers', '')) > 2000 THEN
        RAISE EXCEPTION 'INVALID_TWIN';
      END IF;
      IF payload ? 'channels' AND jsonb_typeof(payload->'channels') <> 'array' THEN
        RAISE EXCEPTION 'INVALID_TWIN';
      END IF;
      channel_count := coalesce(jsonb_array_length(payload->'channels'), 0);
      IF channel_count > 10 THEN
        RAISE EXCEPTION 'INVALID_TWIN';
      END IF;
      INSERT INTO public.customer_persona (tenant_id, name, segment, pain_points, buying_triggers, channels_json)
      VALUES (workspace_id, btrim(payload->>'name'), nullif(btrim(coalesce(payload->>'segment', '')), ''),
              nullif(btrim(coalesce(payload->>'painPoints', '')), ''),
              nullif(btrim(coalesce(payload->>'buyingTriggers', '')), ''),
              coalesce(payload->'channels', '[]'::jsonb))
      RETURNING id INTO row_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'persona.declared', 'customer_persona', row_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', row_id));
    END IF;

    IF operation = 'create' AND entity = 'evidence' THEN
      IF coalesce(payload->>'subjectKind', '') NOT IN ('CAPABILITY', 'PERSONA', 'OFFERING')
         OR coalesce(payload->>'subjectId', '') !~ uuid_re
         OR length(btrim(coalesce(payload->>'claim', ''))) NOT BETWEEN 3 AND 500
         OR coalesce(payload->>'sourceKind', '') NOT IN ('MANUAL', 'DOCUMENT', 'WEBSITE', 'CONNECTOR')
         OR length(coalesce(payload->>'sourceReference', '')) > 2048 THEN
        RAISE EXCEPTION 'INVALID_TWIN';
      END IF;
      target_id := (payload->>'subjectId')::uuid;
      subject_ok := CASE payload->>'subjectKind'
        WHEN 'CAPABILITY' THEN EXISTS (SELECT 1 FROM public.business_capability WHERE id = target_id AND tenant_id = workspace_id)
        WHEN 'PERSONA' THEN EXISTS (SELECT 1 FROM public.customer_persona WHERE id = target_id AND tenant_id = workspace_id)
        ELSE EXISTS (SELECT 1 FROM public.business_offering WHERE id = target_id AND tenant_id = workspace_id)
      END;
      IF NOT subject_ok THEN
        RAISE EXCEPTION 'SUBJECT_NOT_FOUND';
      END IF;
      INSERT INTO public.evidence_record (tenant_id, subject_kind, subject_id, claim, source_kind, source_reference, observed_at)
      VALUES (workspace_id, payload->>'subjectKind', target_id, btrim(payload->>'claim'), payload->>'sourceKind',
              nullif(btrim(coalesce(payload->>'sourceReference', '')), ''),
              coalesce(nullif(payload->>'observedAt', '')::timestamptz, statement_timestamp()))
      RETURNING id INTO row_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'evidence.recorded', 'evidence_record', row_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', row_id));
    END IF;

    IF operation = 'archive' AND entity IN ('capability', 'persona') THEN
      IF coalesce(payload->>'id', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_TWIN';
      END IF;
      target_id := (payload->>'id')::uuid;
      IF entity = 'capability' THEN
        UPDATE public.business_capability SET archived_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id AND archived_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'TWIN_NOT_FOUND'; END IF;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'capability.archived', 'business_capability', target_id, audit_request_id);
      ELSE
        UPDATE public.customer_persona SET archived_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id AND archived_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'TWIN_NOT_FOUND'; END IF;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'persona.archived', 'customer_persona', target_id, audit_request_id);
      END IF;
      RETURN jsonb_build_object('data', jsonb_build_object('id', target_id, 'archived', true));
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'TWIN_EXISTS');
    WHEN invalid_datetime_format OR invalid_text_representation OR datetime_field_overflow THEN
      RETURN jsonb_build_object('code', 'INVALID_TWIN');
  END;

  RETURN jsonb_build_object('code', 'INVALID_TWIN');
END $$;

ALTER FUNCTION public.workspace_business_twin(text, uuid, text, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_business_twin(text, uuid, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_business_twin(text, uuid, text, text, jsonb, text) TO demandda_identity;

COMMIT;
