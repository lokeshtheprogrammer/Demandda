BEGIN;

-- Storage objects: metadata for files uploaded to S3-compatible storage. The
-- row is the source of truth for state; bytes live in the bucket under a key
-- derived from tenant and id. Upload bytes are never trusted on claim alone:
-- complete_upload requires the API-observed sha256 and size of the stored
-- object to match the declared row before the object becomes READY.
CREATE TABLE public.storage_object (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  kind varchar(32) NOT NULL CHECK (kind IN ('KNOWLEDGE_SOURCE')),
  object_key varchar(160) NOT NULL UNIQUE,
  content_type varchar(100) NOT NULL CHECK (content_type IN ('text/plain', 'text/markdown')),
  byte_size bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  state varchar(16) NOT NULL CHECK (state IN ('UPLOADING', 'QUARANTINED', 'READY', 'DELETING', 'DELETED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (object_key = 'workspaces/' || tenant_id::text || '/storage/' || id::text)
);
CREATE INDEX storage_object_tenant_state_idx ON public.storage_object (tenant_id, state);

-- Optional link from a knowledge document to the storage object it was built
-- from. Existing rows keep a NULL link and stay valid.
ALTER TABLE public.knowledge_document ADD COLUMN storage_object_id uuid;
ALTER TABLE public.knowledge_document
  ADD FOREIGN KEY (tenant_id, storage_object_id) REFERENCES public.storage_object (tenant_id, id) ON DELETE RESTRICT;
-- NULLs are distinct in a UNIQUE constraint, so legacy rows without a link never collide.
ALTER TABLE public.knowledge_document
  ADD UNIQUE (tenant_id, storage_object_id);

ALTER TABLE public.storage_object ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_object FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.storage_object FROM PUBLIC;
GRANT SELECT, INSERT ON public.storage_object TO demandda_workspace_guard;
GRANT UPDATE (state, state_changed_at) ON public.storage_object TO demandda_workspace_guard;

CREATE POLICY storage_object_guard ON public.storage_object TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_storage_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND object_type = 'storage_object'
    AND action IN (
      'storage.upload_started',
      'storage.upload_completed',
      'storage.upload_quarantined',
      'storage.delete_requested',
      'storage.deleted'
    )
  );

-- Guarded storage operations. Shape: list (any member), create_upload,
-- complete_upload, request_delete (OWNER/ADMIN). Rejections are RAISE
-- EXCEPTION codes mapped to a jsonb code, as in workspace_knowledge.
CREATE FUNCTION public.workspace_storage(
  session_digest text,
  workspace_id uuid,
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
  sha_re text := '^[0-9a-f]{64}$';
  size_re text := '^[0-9]{1,10}$';
  max_bytes constant bigint := 10485760;
  object_id uuid;
  row_state text;
  stored_bytes bigint;
  stored_sha text;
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

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  IF operation = 'list' THEN
    RETURN jsonb_build_object('data', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', s.id, 'kind', s.kind, 'contentType', s.content_type,
        'byteSize', s.byte_size, 'sha256', s.sha256, 'state', s.state)
        ORDER BY s.created_at, s.id)
      FROM public.storage_object s
      WHERE s.tenant_id = workspace_id AND s.state <> 'DELETED'
    ), '[]'::jsonb));
  END IF;

  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'STORAGE_WRITE_FORBIDDEN');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_STORAGE');
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  SELECT m.role INTO actor_role
  FROM public.tenant_member m
  WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
  IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'STORAGE_WRITE_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  BEGIN
    IF operation = 'create_upload' THEN
      IF coalesce(payload->>'kind', '') <> 'KNOWLEDGE_SOURCE'
         OR coalesce(payload->>'sha256', '') !~ sha_re
         OR coalesce(payload->>'byteSize', '') !~ size_re THEN
        RAISE EXCEPTION 'INVALID_STORAGE';
      END IF;
      IF (payload->>'byteSize')::bigint < 1 THEN
        RAISE EXCEPTION 'INVALID_STORAGE';
      END IF;
      IF (payload->>'byteSize')::bigint > max_bytes THEN
        RAISE EXCEPTION 'STORAGE_TOO_LARGE';
      END IF;
      IF coalesce(payload->>'contentType', '') NOT IN ('text/plain', 'text/markdown') THEN
        RAISE EXCEPTION 'STORAGE_CONTENT_TYPE_REJECTED';
      END IF;

      object_id := gen_random_uuid();
      INSERT INTO public.storage_object (id, tenant_id, kind, object_key, content_type, byte_size, sha256, state)
      VALUES (object_id, workspace_id, 'KNOWLEDGE_SOURCE',
              'workspaces/' || workspace_id::text || '/storage/' || object_id::text,
              payload->>'contentType', (payload->>'byteSize')::bigint, payload->>'sha256', 'UPLOADING');

      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'storage.upload_started', 'storage_object', object_id, audit_request_id);

      RETURN jsonb_build_object('data', jsonb_build_object('id', object_id,
        'objectKey', 'workspaces/' || workspace_id::text || '/storage/' || object_id::text,
        'state', 'UPLOADING'));
    END IF;

    IF operation = 'complete_upload' THEN
      IF coalesce(payload->>'id', '') !~ uuid_re
         OR coalesce(payload->>'sha256', '') !~ sha_re
         OR coalesce(payload->>'byteSize', '') !~ size_re
         OR coalesce(payload->>'observedSha256', '') !~ sha_re
         OR coalesce(payload->>'observedByteSize', '') !~ size_re THEN
        RAISE EXCEPTION 'INVALID_STORAGE';
      END IF;
      object_id := (payload->>'id')::uuid;

      SELECT s.state, s.byte_size, s.sha256 INTO row_state, stored_bytes, stored_sha
      FROM public.storage_object s
      WHERE s.tenant_id = workspace_id AND s.id = object_id
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'STORAGE_OBJECT_NOT_FOUND';
      END IF;
      IF row_state <> 'UPLOADING' THEN
        RAISE EXCEPTION 'STORAGE_STATE_CONFLICT';
      END IF;

      -- Claimed and observed values must both equal the declared row. Any
      -- mismatch quarantines the object; it never becomes READY.
      IF payload->>'sha256' <> stored_sha
         OR payload->>'observedSha256' <> stored_sha
         OR (payload->>'byteSize')::bigint <> stored_bytes
         OR (payload->>'observedByteSize')::bigint <> stored_bytes THEN
        UPDATE public.storage_object SET state = 'QUARANTINED', state_changed_at = statement_timestamp()
        WHERE tenant_id = workspace_id AND id = object_id;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'storage.upload_quarantined', 'storage_object', object_id, audit_request_id);
        RETURN jsonb_build_object('code', 'STORAGE_VERIFICATION_FAILED');
      END IF;

      UPDATE public.storage_object SET state = 'QUARANTINED', state_changed_at = statement_timestamp()
      WHERE tenant_id = workspace_id AND id = object_id;
      UPDATE public.storage_object SET state = 'READY', state_changed_at = statement_timestamp()
      WHERE tenant_id = workspace_id AND id = object_id;

      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'storage.upload_completed', 'storage_object', object_id, audit_request_id);

      RETURN jsonb_build_object('data', jsonb_build_object('id', object_id, 'state', 'READY'));
    END IF;

    IF operation = 'request_delete' THEN
      IF coalesce(payload->>'id', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_STORAGE';
      END IF;
      object_id := (payload->>'id')::uuid;

      SELECT s.state INTO row_state
      FROM public.storage_object s
      WHERE s.tenant_id = workspace_id AND s.id = object_id
      FOR UPDATE;
      IF NOT FOUND OR row_state = 'DELETED' THEN
        RAISE EXCEPTION 'STORAGE_OBJECT_NOT_FOUND';
      END IF;
      IF row_state NOT IN ('UPLOADING', 'QUARANTINED', 'READY') THEN
        RAISE EXCEPTION 'STORAGE_STATE_CONFLICT';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.knowledge_document d
        WHERE d.tenant_id = workspace_id AND d.storage_object_id = object_id
      ) THEN
        RAISE EXCEPTION 'STORAGE_IN_USE';
      END IF;

      UPDATE public.storage_object SET state = 'DELETING', state_changed_at = statement_timestamp()
      WHERE tenant_id = workspace_id AND id = object_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'storage.delete_requested', 'storage_object', object_id, audit_request_id);

      UPDATE public.storage_object SET state = 'DELETED', state_changed_at = statement_timestamp()
      WHERE tenant_id = workspace_id AND id = object_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'storage.deleted', 'storage_object', object_id, audit_request_id);

      RETURN jsonb_build_object('data', jsonb_build_object('id', object_id, 'state', 'DELETED'));
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'STORAGE_EXISTS');
    WHEN invalid_text_representation OR datetime_field_overflow OR numeric_value_out_of_range THEN
      RETURN jsonb_build_object('code', 'INVALID_STORAGE');
  END;

  RETURN jsonb_build_object('code', 'INVALID_STORAGE');
END $$;

ALTER FUNCTION public.workspace_storage(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_storage(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_storage(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
