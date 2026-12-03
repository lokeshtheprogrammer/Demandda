BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;
ALTER TABLE public.knowledge_chunk ADD COLUMN embedding vector(384);
-- Prisma 7.10 cannot describe HNSW indexes. Keep it as a functional index so
-- Prisma's schema diff does not mistake it for a plain index on `embedding`.
CREATE FUNCTION public.knowledge_embedding_384(public.vector)
RETURNS public.vector
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE
SET search_path TO pg_catalog AS $$ SELECT $1 $$;
CREATE INDEX knowledge_chunk_embedding_hnsw_idx
  ON public.knowledge_chunk USING hnsw
  ((public.knowledge_embedding_384(embedding)::public.vector(384)) public.vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
GRANT UPDATE (embedding) ON public.knowledge_chunk TO demandda_workspace_guard;

CREATE FUNCTION public.workspace_knowledge_set_embeddings(
  session_digest text,
  workspace_id uuid,
  source_document_id uuid,
  embeddings jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  actor_role public.member_role;
  actor_status public.member_status;
  changed integer;
BEGIN
  SELECT s.user_id INTO identity_id
  FROM public.identity_session s
  JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest AND s.expires_at > statement_timestamp() AND u.status = 'ACTIVE';
  IF identity_id IS NULL THEN RETURN jsonb_build_object('code', 'UNAUTHENTICATED'); END IF;
  PERFORM set_config('app.workspace_user_id', identity_id::text, true);

  SELECT m.role, m.status INTO actor_role, actor_status
  FROM public.tenant_member m
  JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = identity_id AND m.tenant_id = workspace_id AND t.status = 'ACTIVE';
  IF actor_role IS NULL OR actor_status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN RETURN jsonb_build_object('code', 'KNOWLEDGE_WRITE_FORBIDDEN'); END IF;
  IF jsonb_typeof(embeddings) <> 'array' OR jsonb_array_length(embeddings) > 250 THEN
    RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
  END IF;

  PERFORM set_config('app.tenant_id', workspace_id::text, true);
  UPDATE public.knowledge_chunk c
  SET embedding = e.value::text::public.vector
  FROM jsonb_array_elements_text(embeddings) WITH ORDINALITY e(value, ordinal)
  WHERE c.tenant_id = workspace_id AND c.document_id = source_document_id
    AND c.ordinal = e.ordinal - 1 AND e.value IS NOT NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN jsonb_build_object('data', jsonb_build_object('indexed', changed));
EXCEPTION
  WHEN invalid_text_representation OR data_exception THEN
    RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
END $$;

CREATE FUNCTION public.workspace_knowledge_hybrid_search(
  session_digest text,
  workspace_id uuid,
  query_text text,
  query_embedding public.vector(384)
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.workspace_user_id = '' SET app.tenant_id = '' AS $$
DECLARE
  identity_id uuid;
  result jsonb;
BEGIN
  SELECT s.user_id INTO identity_id
  FROM public.identity_session s JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest AND s.expires_at > statement_timestamp() AND u.status = 'ACTIVE';
  IF identity_id IS NULL THEN RETURN jsonb_build_object('code', 'UNAUTHENTICATED'); END IF;
  PERFORM set_config('app.workspace_user_id', identity_id::text, true);
  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_member m JOIN public.tenant t ON t.id = m.tenant_id
    WHERE m.user_id = identity_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE' AND t.status = 'ACTIVE'
  ) THEN RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND'); END IF;
  IF length(btrim(coalesce(query_text, ''))) NOT BETWEEN 2 AND 200 THEN
    RETURN jsonb_build_object('code', 'INVALID_KNOWLEDGE');
  END IF;
  PERFORM set_config('app.tenant_id', workspace_id::text, true);
  WITH q AS (SELECT websearch_to_tsquery('simple', query_text) AS tsq),
  lexical AS (
    SELECT c.id, c.document_id, c.ordinal, c.content,
      ts_rank(c.search_vector, q.tsq) AS lexical_rank, NULL::double precision AS cosine_distance
    FROM public.knowledge_chunk c CROSS JOIN q
    WHERE c.tenant_id = workspace_id AND c.search_vector @@ q.tsq
    ORDER BY lexical_rank DESC, c.id LIMIT 30
  ),
  semantic AS (
    SELECT c.id, c.document_id, c.ordinal, c.content, 0::real AS lexical_rank,
      (public.knowledge_embedding_384(c.embedding)::public.vector(384) OPERATOR(public.<=>) query_embedding) AS cosine_distance
    FROM public.knowledge_chunk c
    WHERE c.tenant_id = workspace_id AND c.embedding IS NOT NULL
    ORDER BY public.knowledge_embedding_384(c.embedding)::public.vector(384) OPERATOR(public.<=>) query_embedding, c.id LIMIT 30
  ),
  candidates AS (
    SELECT * FROM lexical UNION ALL SELECT * FROM semantic
  ),
  ranked AS (
    SELECT c.id, c.document_id, d.title, c.ordinal, left(c.content, 300) AS excerpt,
      (0.55 * coalesce(c.lexical_rank / (1 + c.lexical_rank), 0)
       + 0.45 * coalesce(1 - c.cosine_distance / 2, 0)) AS rank
    FROM candidates c JOIN public.knowledge_document d ON d.tenant_id = workspace_id AND d.id = c.document_id
  )
  SELECT jsonb_build_object('data', coalesce(jsonb_agg(jsonb_build_object(
    'chunkId', id, 'documentId', document_id, 'title', title, 'ordinal', ordinal, 'excerpt', excerpt, 'rank', rank
  ) ORDER BY rank DESC, id), '[]'::jsonb)) INTO result
  FROM (SELECT DISTINCT ON (id) * FROM ranked ORDER BY id, rank DESC) unique_chunks;
  RETURN result;
END $$;

ALTER FUNCTION public.workspace_knowledge_set_embeddings(text, uuid, uuid, jsonb) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_knowledge_hybrid_search(text, uuid, text, public.vector) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.knowledge_embedding_384(public.vector) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.knowledge_embedding_384(public.vector) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knowledge_embedding_384(public.vector) TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.workspace_knowledge_set_embeddings(text, uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_knowledge_hybrid_search(text, uuid, text, public.vector) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_knowledge_set_embeddings(text, uuid, uuid, jsonb) TO demandda_identity;
GRANT EXECUTE ON FUNCTION public.workspace_knowledge_hybrid_search(text, uuid, text, public.vector) TO demandda_identity;

COMMIT;
