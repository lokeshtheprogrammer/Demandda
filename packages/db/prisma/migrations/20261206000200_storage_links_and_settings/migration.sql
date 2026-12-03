BEGIN;

-- 1. Settings no longer accept client writes to onboarding_step. Progress is
--    owned by workspace_onboarding, which gates each step on satisfied data.
CREATE OR REPLACE FUNCTION public.workspace_tenant_settings(session_digest text, workspace_id uuid, change jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE identity_id uuid; actor_id uuid; actor_role public.member_role; workspace_status public.tenant_status;
BEGIN
  SELECT s.user_id INTO identity_id FROM public.identity_session s JOIN public.user_account u ON u.id=s.user_id
    WHERE s.token_hash=session_digest AND s.expires_at > statement_timestamp() AND u.status='ACTIVE';
  IF identity_id IS NULL THEN RETURN jsonb_build_object('code','UNAUTHENTICATED'); END IF;
  PERFORM set_config('app.workspace_user_id',identity_id::text,true);
  SELECT m.id,m.role,t.status INTO actor_id,actor_role,workspace_status FROM public.tenant_member m JOIN public.tenant t ON t.id=m.tenant_id
    WHERE m.user_id=identity_id AND m.tenant_id=workspace_id AND m.status='ACTIVE' AND t.status IN ('ACTIVE','SUSPENDED');
  IF actor_id IS NULL THEN RETURN jsonb_build_object('code','WORKSPACE_NOT_FOUND'); END IF;
  IF workspace_status='SUSPENDED' THEN RETURN jsonb_build_object('code','WORKSPACE_SUSPENDED'); END IF;
  PERFORM set_config('app.tenant_id',workspace_id::text,true);
  IF change IS NOT NULL THEN
    IF actor_role NOT IN ('OWNER','ADMIN') OR jsonb_typeof(change) <> 'object' THEN RETURN jsonb_build_object('code','SETTINGS_FORBIDDEN'); END IF;
    IF change->'onboardingStep' IS NOT NULL THEN RETURN jsonb_build_object('code','ONBOARDING_STEP_READ_ONLY'); END IF;
    INSERT INTO public.tenant_settings(tenant_id,onboarding_step,retention_days,notifications_json,dispatch_paused,updated_at,row_version)
    VALUES (workspace_id,0,nullif(change->>'retentionDays','')::int,coalesce(change->'notifications','{}'::jsonb),coalesce((change->>'dispatchPaused')::boolean,false),statement_timestamp(),1)
    ON CONFLICT (tenant_id) DO UPDATE SET retention_days=coalesce(nullif(change->>'retentionDays','')::int,tenant_settings.retention_days), notifications_json=coalesce(change->'notifications',tenant_settings.notifications_json), dispatch_paused=coalesce((change->>'dispatchPaused')::boolean,tenant_settings.dispatch_paused), updated_at=statement_timestamp(),row_version=tenant_settings.row_version+1;
  END IF;
  RETURN jsonb_build_object('data',coalesce((SELECT jsonb_build_object('onboardingStep',onboarding_step,'retentionDays',retention_days,'notifications',notifications_json,'dispatchPaused',dispatch_paused,'version',row_version::text) FROM public.tenant_settings WHERE tenant_id=workspace_id),'{"onboardingStep":0,"retentionDays":null,"notifications":{},"dispatchPaused":false,"version":"0"}'::jsonb));
END $$;

-- 2. Knowledge documents may reference a READY storage object. When they do,
--    the body must match the object's stored sha256 and byte size.
CREATE OR REPLACE FUNCTION public.workspace_knowledge(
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
  base_id uuid;
  doc_id uuid;
  doc_hash text;
  storage_id uuid;
  storage_sha text;
  storage_bytes bigint;
  storage_state text;
  chunk_size constant integer := 800;
  pos integer;
  ord integer;
  piece text;
  body text;
  query_text text;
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
      SELECT jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name,
        'documents', (SELECT count(*) FROM public.knowledge_document d
                      WHERE d.tenant_id = workspace_id AND d.knowledge_base_id = b.id),
        'chunks', (SELECT count(*) FROM public.knowledge_chunk c
                   WHERE c.tenant_id = workspace_id AND c.knowledge_base_id = b.id))
        ORDER BY b.name, b.id)
      FROM public.knowledge_base b WHERE b.tenant_id = workspace_id AND b.archived_at IS NULL
    ), '[]'::jsonb));
  END IF;

  IF operation = 'search' THEN
    query_text := btrim(coalesce(payload->>'query', ''));
    IF length(query_text) NOT BETWEEN 2 AND 200 THEN
      RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
    END IF;
    RETURN jsonb_build_object('data', coalesce((
      SELECT jsonb_agg(jsonb_build_object('chunkId', x.id, 'documentId', x.document_id, 'title', x.title,
        'ordinal', x.ordinal, 'excerpt', x.excerpt, 'rank', x.rank) ORDER BY x.rank DESC, x.id)
      FROM (
        SELECT c.id, c.document_id, d.title, c.ordinal, left(c.content, 300) AS excerpt,
               ts_rank(c.search_vector, q.query) AS rank
        FROM public.knowledge_chunk c
        JOIN public.knowledge_document d ON d.tenant_id = c.tenant_id AND d.id = c.document_id
        CROSS JOIN LATERAL (SELECT websearch_to_tsquery('simple', query_text) AS query) q
        WHERE c.tenant_id = workspace_id AND c.search_vector @@ q.query
        ORDER BY rank DESC, c.id
        LIMIT 10
      ) x
    ), '[]'::jsonb));
  END IF;

  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'KNOWLEDGE_WRITE_FORBIDDEN');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
  END IF;

  PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;

  SELECT m.role INTO actor_role
  FROM public.tenant_member m
  WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
  IF NOT FOUND OR actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'KNOWLEDGE_WRITE_FORBIDDEN');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  BEGIN
    IF operation = 'create_base' THEN
      IF length(btrim(coalesce(payload->>'name', ''))) NOT BETWEEN 2 AND 100 THEN
        RAISE EXCEPTION 'INVALID_KNOWLEDGE';
      END IF;
      INSERT INTO public.knowledge_base (tenant_id, name)
      VALUES (workspace_id, btrim(payload->>'name'))
      RETURNING id INTO base_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'knowledge.base_created', 'knowledge_base', base_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', base_id));
    END IF;

    IF operation = 'add_document' THEN
      IF coalesce(payload->>'knowledgeBaseId', '') !~ uuid_re
         OR length(btrim(coalesce(payload->>'title', ''))) NOT BETWEEN 2 AND 200
         OR length(btrim(coalesce(payload->>'bodyText', ''))) < 3
         OR length(coalesce(payload->>'bodyText', '')) > 200000 THEN
        RAISE EXCEPTION 'INVALID_KNOWLEDGE';
      END IF;
      base_id := (payload->>'knowledgeBaseId')::uuid;
      PERFORM 1 FROM public.knowledge_base
      WHERE id = base_id AND tenant_id = workspace_id AND archived_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'KNOWLEDGE_BASE_NOT_FOUND';
      END IF;

      body := payload->>'bodyText';
      doc_hash := encode(sha256(convert_to(body, 'UTF8')), 'hex');

      storage_id := NULL;
      IF coalesce(payload->>'storageObjectId', '') <> '' THEN
        IF payload->>'storageObjectId' !~ uuid_re THEN
          RAISE EXCEPTION 'INVALID_KNOWLEDGE';
        END IF;
        storage_id := (payload->>'storageObjectId')::uuid;
        SELECT s.state, s.sha256, s.byte_size INTO storage_state, storage_sha, storage_bytes
        FROM public.storage_object s
        WHERE s.tenant_id = workspace_id AND s.id = storage_id AND s.kind = 'KNOWLEDGE_SOURCE';
        IF NOT FOUND OR storage_state <> 'READY' THEN
          RAISE EXCEPTION 'STORAGE_NOT_READY';
        END IF;
        IF storage_sha <> doc_hash
           OR storage_bytes <> octet_length(convert_to(body, 'UTF8')) THEN
          RAISE EXCEPTION 'STORAGE_HASH_MISMATCH';
        END IF;
      END IF;

      INSERT INTO public.knowledge_document (tenant_id, knowledge_base_id, title, body_text, sha256, storage_object_id)
      VALUES (workspace_id, base_id, btrim(payload->>'title'), body, doc_hash, storage_id)
      RETURNING id INTO doc_id;

      -- Fixed-width windows, trimmed; whitespace-only windows are skipped.
      pos := 1;
      ord := 0;
      WHILE pos <= length(body) LOOP
        piece := btrim(substr(body, pos, chunk_size));
        IF piece <> '' THEN
          INSERT INTO public.knowledge_chunk (tenant_id, knowledge_base_id, document_id, ordinal, content)
          VALUES (workspace_id, base_id, doc_id, ord, piece);
          ord := ord + 1;
        END IF;
        pos := pos + chunk_size;
      END LOOP;

      UPDATE public.knowledge_document SET chunk_count = ord
      WHERE id = doc_id AND tenant_id = workspace_id;

      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'knowledge.document_added', 'knowledge_document', doc_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', doc_id, 'chunkCount', ord));
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'KNOWLEDGE_EXISTS');
    WHEN invalid_text_representation OR datetime_field_overflow THEN
      RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
  END;

  RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
END $$;

COMMIT;
