BEGIN;

-- Lexical knowledge base. Chunks carry a generated tsvector with a GIN index.
-- The pgvector column is intentionally deferred until CI enables the extension.
CREATE TABLE public.knowledge_base (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  name varchar(100) NOT NULL CHECK (length(btrim(name)) >= 2),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE public.knowledge_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  knowledge_base_id uuid NOT NULL,
  title varchar(200) NOT NULL CHECK (length(btrim(title)) >= 2),
  body_text text NOT NULL CHECK (length(btrim(body_text)) >= 3 AND length(body_text) <= 200000),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, knowledge_base_id, sha256),
  FOREIGN KEY (tenant_id, knowledge_base_id) REFERENCES public.knowledge_base (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.knowledge_chunk (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  knowledge_base_id uuid NOT NULL,
  document_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  content varchar(1000) NOT NULL CHECK (length(btrim(content)) > 0),
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_id, ordinal),
  FOREIGN KEY (tenant_id, knowledge_base_id) REFERENCES public.knowledge_base (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, document_id) REFERENCES public.knowledge_document (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX knowledge_chunk_search_vector_idx ON public.knowledge_chunk USING GIN (search_vector);
CREATE INDEX knowledge_chunk_tenant_id_base_idx ON public.knowledge_chunk (tenant_id, knowledge_base_id);

ALTER TABLE public.knowledge_base ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_base FORCE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_document FORCE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_chunk ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_chunk FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_base, public.knowledge_document, public.knowledge_chunk FROM PUBLIC;
GRANT SELECT, INSERT ON public.knowledge_base, public.knowledge_document, public.knowledge_chunk TO demandda_workspace_guard;
GRANT UPDATE (archived_at) ON public.knowledge_base TO demandda_workspace_guard;
GRANT UPDATE (chunk_count) ON public.knowledge_document TO demandda_workspace_guard;

CREATE POLICY knowledge_base_guard ON public.knowledge_base TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY knowledge_document_guard ON public.knowledge_document TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY knowledge_chunk_guard ON public.knowledge_chunk TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_knowledge_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action = 'knowledge.base_created' AND object_type = 'knowledge_base')
      OR (action = 'knowledge.document_added' AND object_type = 'knowledge_document')
    )
  );

CREATE FUNCTION public.workspace_knowledge(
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
      INSERT INTO public.knowledge_document (tenant_id, knowledge_base_id, title, body_text, sha256)
      VALUES (workspace_id, base_id, btrim(payload->>'title'), body, doc_hash)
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

ALTER FUNCTION public.workspace_knowledge(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_knowledge(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_knowledge(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
