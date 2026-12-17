BEGIN;

-- Phase 2: automatic demand discovery. Members configure public or licensed
-- sources (and confirm they may use them under the source's terms); the worker
-- polls them, stores structured metadata only (URL, title, short scrubbed
-- excerpt, dates, classification, evidence and Business Twin match
-- suggestions), and a member promotes what matters into the demand pipeline.
-- The worker role gets EXECUTE on guarded functions only.

-- 1. Sources. ------------------------------------------------------------------

CREATE TABLE public.demand_source (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  kind varchar(20) NOT NULL
    CHECK (kind IN ('RSS', 'OPEN_DATA_CKAN', 'PROCUREMENT_OCDS', 'HTTP_JSON', 'CSV_IMPORT')),
  category varchar(24) NOT NULL
    CHECK (category IN ('NEWS', 'GOVERNMENT_OPEN_DATA', 'PUBLIC_PROCUREMENT', 'INDUSTRY_REPORT',
      'COMPANY_ANNOUNCEMENT', 'CRM_IMPORT', 'SEARCH_API', 'MARKET_INTELLIGENCE')),
  name varchar(120) NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  config jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(config) = 'object' AND pg_column_size(config) <= 8192),
  -- Names an environment variable on the worker that holds a licensed API key.
  -- The key itself is never stored in the database.
  credential_ref varchar(48) CHECK (credential_ref IS NULL OR credential_ref ~ '^[A-Z][A-Z0-9_]{1,47}$'),
  enabled boolean NOT NULL DEFAULT true,
  poll_interval_minutes integer NOT NULL DEFAULT 360 CHECK (poll_interval_minutes BETWEEN 60 AND 10080),
  max_items_per_poll integer NOT NULL DEFAULT 50 CHECK (max_items_per_poll BETWEEN 1 AND 200),
  terms_confirmed_by uuid NOT NULL,
  terms_confirmed_at timestamptz NOT NULL DEFAULT now(),
  next_poll_at timestamptz,
  last_polled_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_error_code varchar(64),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK (kind = 'CSV_IMPORT' OR (config->>'url') ~ '^https://'),
  CHECK ((kind = 'CSV_IMPORT') = (category = 'CRM_IMPORT'))
);
CREATE INDEX demand_source_tenant_idx ON public.demand_source (tenant_id, created_at);

-- 2. Discovered signals. ----------------------------------------------------------

CREATE TABLE public.discovered_signal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  source_id uuid NOT NULL,
  dedupe_key char(64) NOT NULL CHECK (dedupe_key ~ '^[0-9a-f]{64}$'),
  source_url varchar(2048) NOT NULL CHECK (source_url ~ '^https?://'),
  title varchar(200) NOT NULL CHECK (length(btrim(title)) >= 1),
  excerpt varchar(500) NOT NULL DEFAULT '',
  published_at timestamptz,
  industry varchar(40),
  geography jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(geography) = 'array' AND jsonb_array_length(geography) <= 10),
  demand_category varchar(20) NOT NULL
    CHECK (demand_category IN ('TENDER', 'REGULATORY', 'EXPANSION', 'FUNDING', 'PARTNERSHIP',
      'HIRING', 'DEMAND_TREND', 'GENERAL')),
  confidence_bps integer NOT NULL CHECK (confidence_bps BETWEEN 0 AND 10000),
  evidence jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) <= 10),
  matches jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(matches) = 'array' AND jsonb_array_length(matches) <= 10),
  status varchar(12) NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'PROMOTED', 'DISMISSED')),
  demand_signal_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  poll_run_id uuid,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, source_id) REFERENCES public.demand_source (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, demand_signal_id) REFERENCES public.demand_signal (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'PROMOTED') = (demand_signal_id IS NOT NULL)),
  CHECK ((status = 'NEW') = (decided_at IS NULL))
);
CREATE INDEX discovered_signal_tenant_status_idx
  ON public.discovered_signal (tenant_id, status, confidence_bps);
CREATE INDEX discovered_signal_tenant_source_idx
  ON public.discovered_signal (tenant_id, source_id);

-- 3. Poll runs. -----------------------------------------------------------------

CREATE TABLE public.source_poll_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  source_id uuid NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED')),
  fence_token bigint NOT NULL DEFAULT 1 CHECK (fence_token >= 1),
  worker varchar(120) NOT NULL,
  lease_seconds integer NOT NULL CHECK (lease_seconds BETWEEN 30 AND 3600),
  lease_expires_at timestamptz NOT NULL,
  fetched integer NOT NULL DEFAULT 0 CHECK (fetched >= 0),
  stored integer NOT NULL DEFAULT 0 CHECK (stored >= 0),
  duplicates integer NOT NULL DEFAULT 0 CHECK (duplicates >= 0),
  skipped integer NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  error_code varchar(64),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES public.demand_source (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'RUNNING') = (finished_at IS NULL))
);
CREATE UNIQUE INDEX source_poll_run_open_key
  ON public.source_poll_run (tenant_id, source_id) WHERE status = 'RUNNING';
CREATE INDEX source_poll_run_tenant_started_idx
  ON public.source_poll_run (tenant_id, started_at);

-- 4. Row-level security and grants. ----------------------------------------------

ALTER TABLE public.demand_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.demand_source FORCE ROW LEVEL SECURITY;
ALTER TABLE public.discovered_signal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discovered_signal FORCE ROW LEVEL SECURITY;
ALTER TABLE public.source_poll_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.source_poll_run FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.demand_source FROM PUBLIC;
REVOKE ALL ON public.discovered_signal FROM PUBLIC;
REVOKE ALL ON public.source_poll_run FROM PUBLIC;

GRANT SELECT, INSERT ON public.demand_source TO demandda_workspace_guard;
GRANT UPDATE (enabled, poll_interval_minutes, max_items_per_poll, next_poll_at, last_polled_at,
  consecutive_failures, last_error_code, archived_at) ON public.demand_source TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.discovered_signal TO demandda_workspace_guard;
GRANT UPDATE (status, demand_signal_id, decided_by, decided_at) ON public.discovered_signal TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.source_poll_run TO demandda_workspace_guard;
GRANT UPDATE (status, fence_token, lease_expires_at, fetched, stored, duplicates, skipped, error_code, finished_at)
  ON public.source_poll_run TO demandda_workspace_guard;

CREATE POLICY demand_source_guard ON public.demand_source TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY discovered_signal_guard ON public.discovered_signal TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY source_poll_run_guard ON public.source_poll_run TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_discovery_worker_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM' AND actor_id IS NULL
    AND object_type = 'source_poll_run'
    AND action IN ('discovery.poll_started', 'discovery.poll_finished', 'discovery.poll_recovered')
  );
CREATE POLICY audit_event_discovery_member_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (object_type = 'demand_source' AND action IN ('discovery.source_created', 'discovery.source_updated',
        'discovery.source_archived', 'discovery.items_imported'))
      OR (object_type = 'discovered_signal' AND action IN ('discovery.signal_dismissed', 'discovery.signal_promoted'))
    )
  );

-- 5. Item validation shared by worker storage and member imports. ------------------

CREATE FUNCTION public.discovery_item_valid(p_item jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT jsonb_typeof(p_item) = 'object'
    AND coalesce(p_item->>'dedupeKey', '') ~ '^[0-9a-f]{64}$'
    AND coalesce(p_item->>'url', '') ~ '^https?://' AND length(p_item->>'url') <= 2048
    AND length(btrim(coalesce(p_item->>'title', ''))) BETWEEN 1 AND 200
    AND length(coalesce(p_item->>'excerpt', '')) <= 500
    AND (p_item->>'publishedAt' IS NULL OR p_item->>'publishedAt' ~ '^\d{4}-\d{2}-\d{2}T')
    AND (p_item->>'industry' IS NULL OR p_item->>'industry' ~ '^[A-Z_]{2,40}$')
    AND coalesce(p_item->>'demandCategory', '') IN ('TENDER', 'REGULATORY', 'EXPANSION', 'FUNDING',
      'PARTNERSHIP', 'HIRING', 'DEMAND_TREND', 'GENERAL')
    AND jsonb_typeof(p_item->'confidenceBps') = 'number'
    AND (p_item->>'confidenceBps')::numeric BETWEEN 0 AND 10000
    AND jsonb_typeof(p_item->'geography') = 'array' AND jsonb_array_length(p_item->'geography') <= 10
    AND jsonb_typeof(p_item->'evidence') = 'array' AND jsonb_array_length(p_item->'evidence') <= 10
    AND jsonb_typeof(p_item->'matches') = 'array' AND jsonb_array_length(p_item->'matches') <= 10
$$;

-- Inserts validated items for one source, skipping duplicates. Returns counts.
CREATE FUNCTION public.discovery_store_items(p_tenant uuid, p_source uuid, p_run uuid, p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  v_item jsonb;
  v_stored integer := 0;
  v_duplicates integer := 0;
  v_rows integer;
BEGIN
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    INSERT INTO public.discovered_signal (tenant_id, source_id, dedupe_key, source_url, title, excerpt,
      published_at, industry, geography, demand_category, confidence_bps, evidence, matches, poll_run_id)
    VALUES (p_tenant, p_source, v_item->>'dedupeKey', v_item->>'url', btrim(v_item->>'title'),
      coalesce(v_item->>'excerpt', ''), (v_item->>'publishedAt')::timestamptz, v_item->>'industry',
      v_item->'geography', v_item->>'demandCategory', round((v_item->>'confidenceBps')::numeric)::integer,
      v_item->'evidence', v_item->'matches', p_run)
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 1 THEN
      v_stored := v_stored + 1;
    ELSE
      v_duplicates := v_duplicates + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('stored', v_stored, 'duplicates', v_duplicates);
END $$;

-- The vocabulary the worker classifies and matches against: active and archived
-- targets (archived ones are skipped by matching but kept for completeness).
CREATE FUNCTION public.discovery_twin(p_tenant uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
    'targets', coalesce((
      SELECT jsonb_agg(t ORDER BY t->>'kind', t->>'id') FROM (
        SELECT jsonb_build_object('kind', 'OFFERING', 'id', o.id, 'name', o.name, 'category', o.category,
          'description', coalesce(o.description, ''), 'isActive', o.is_active,
          'evidenceCount', public.discover_evidence_count(p_tenant, 'OFFERING', o.id)) AS t
        FROM public.business_offering o WHERE o.tenant_id = p_tenant
        UNION ALL
        SELECT jsonb_build_object('kind', 'CAPABILITY', 'id', c.id, 'name', c.name,
          'category', coalesce(c.category, ''), 'description', coalesce(c.description, ''),
          'isActive', c.archived_at IS NULL,
          'evidenceCount', public.discover_evidence_count(p_tenant, 'CAPABILITY', c.id))
        FROM public.business_capability c WHERE c.tenant_id = p_tenant
        LIMIT 200
      ) targets
    ), '[]'::jsonb),
    'scoring', coalesce((
      SELECT jsonb_build_object('evidenceBps', sc.evidence_bps, 'freshnessBps', sc.freshness_bps,
        'commercialBps', sc.commercial_bps)
      FROM public.scoring_config sc WHERE sc.tenant_id = p_tenant ORDER BY sc.version DESC LIMIT 1
    ), '{"evidenceBps":4500,"freshnessBps":2000,"commercialBps":3500}'::jsonb))
$$;

-- 6. Worker functions. ----------------------------------------------------------------

CREATE FUNCTION public.worker_sources_due(p_limit integer)
RETURNS TABLE (due_tenant_id uuid, due_source_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  tenant_row record;
  source_row record;
  v_returned integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RETURN;
  END IF;
  FOR tenant_row IN SELECT tn.id FROM public.tenant tn WHERE tn.status = 'ACTIVE' ORDER BY tn.id LOOP
    EXIT WHEN v_returned >= p_limit;
    IF (public.worker_tenant_gate(tenant_row.id)->'data'->>'allowed') IS DISTINCT FROM 'true' THEN
      CONTINUE;
    END IF;
    PERFORM set_config('app.tenant_id', tenant_row.id::text, true);
    FOR source_row IN
      SELECT ds.id FROM public.demand_source ds
      WHERE ds.tenant_id = tenant_row.id AND ds.enabled AND ds.archived_at IS NULL
        AND ds.kind <> 'CSV_IMPORT'
        AND (ds.next_poll_at IS NULL OR ds.next_poll_at <= statement_timestamp())
        AND NOT EXISTS (SELECT 1 FROM public.source_poll_run pr
          WHERE pr.tenant_id = ds.tenant_id AND pr.source_id = ds.id AND pr.status = 'RUNNING'
            AND pr.lease_expires_at > statement_timestamp())
      ORDER BY ds.next_poll_at NULLS FIRST, ds.id
      LIMIT 50
    LOOP
      EXIT WHEN v_returned >= p_limit;
      due_tenant_id := tenant_row.id;
      due_source_id := source_row.id;
      v_returned := v_returned + 1;
      RETURN NEXT;
    END LOOP;
  END LOOP;
  RETURN;
END $$;

CREATE FUNCTION public.worker_source_claim(p_tenant_id uuid, p_source_id uuid, p_worker text,
  p_lease_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_source record;
  v_open record;
  v_run uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_source_id IS NULL OR length(coalesce(p_worker, '')) NOT BETWEEN 1 AND 120
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT ds.* INTO v_source FROM public.demand_source ds
  WHERE ds.tenant_id = p_tenant_id AND ds.id = p_source_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'SOURCE_NOT_FOUND');
  END IF;
  IF NOT v_source.enabled OR v_source.archived_at IS NOT NULL OR v_source.kind = 'CSV_IMPORT' THEN
    RETURN jsonb_build_object('code', 'SOURCE_NOT_POLLABLE');
  END IF;

  SELECT pr.id, pr.lease_expires_at INTO v_open FROM public.source_poll_run pr
  WHERE pr.tenant_id = p_tenant_id AND pr.source_id = p_source_id AND pr.status = 'RUNNING'
  FOR UPDATE;
  IF FOUND THEN
    IF v_open.lease_expires_at > statement_timestamp() THEN
      RETURN jsonb_build_object('code', 'POLL_IN_PROGRESS');
    END IF;
    UPDATE public.source_poll_run SET status = 'FAILED', error_code = 'LEASE_EXPIRED',
      finished_at = statement_timestamp(), fence_token = fence_token + 1
    WHERE tenant_id = p_tenant_id AND id = v_open.id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (p_tenant_id, 'SYSTEM', NULL, 'discovery.poll_recovered', 'source_poll_run', v_open.id,
      'poll-recover-' || v_open.id::text);
  END IF;

  INSERT INTO public.source_poll_run (tenant_id, source_id, worker, lease_seconds, lease_expires_at)
  VALUES (p_tenant_id, p_source_id, p_worker, p_lease_seconds,
    statement_timestamp() + make_interval(secs => p_lease_seconds))
  RETURNING id INTO v_run;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'discovery.poll_started', 'source_poll_run', v_run,
    'poll-start-' || v_run::text);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'runId', v_run, 'fenceToken', 1,
    'source', jsonb_build_object('id', v_source.id, 'kind', v_source.kind, 'category', v_source.category,
      'name', v_source.name, 'config', v_source.config, 'credentialRef', v_source.credential_ref,
      'maxItems', v_source.max_items_per_poll),
    'twin', public.discovery_twin(p_tenant_id)));
END $$;

CREATE FUNCTION public.discovery_poll_check(p_tenant uuid, p_run uuid, p_fence bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  r record;
BEGIN
  SELECT pr.status, pr.fence_token, pr.lease_expires_at, pr.lease_seconds, pr.source_id INTO r
  FROM public.source_poll_run pr WHERE pr.tenant_id = p_tenant AND pr.id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF r.fence_token <> p_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF r.status <> 'RUNNING' THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_RUNNING');
  END IF;
  IF r.lease_expires_at <= statement_timestamp() THEN
    RETURN jsonb_build_object('code', 'LEASE_EXPIRED');
  END IF;
  UPDATE public.source_poll_run
  SET lease_expires_at = statement_timestamp() + make_interval(secs => r.lease_seconds)
  WHERE tenant_id = p_tenant AND id = p_run;
  RETURN NULL;
END $$;

CREATE FUNCTION public.worker_source_store(p_tenant_id uuid, p_run_id uuid, p_fence bigint, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_check jsonb;
  v_source uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL
     OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) > 200 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  v_check := public.discovery_poll_check(p_tenant_id, p_run_id, p_fence);
  IF v_check IS NOT NULL THEN
    RETURN v_check;
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i WHERE NOT public.discovery_item_valid(i.value)) THEN
    RETURN jsonb_build_object('code', 'INVALID_ITEM');
  END IF;
  SELECT pr.source_id INTO v_source FROM public.source_poll_run pr
  WHERE pr.tenant_id = p_tenant_id AND pr.id = p_run_id;
  RETURN jsonb_build_object('data', public.discovery_store_items(p_tenant_id, v_source, p_run_id, p_items));
END $$;

-- Closes a poll. Success schedules the next poll at the source's interval;
-- failure backs off (15 minutes doubling, capped at the interval) and ten
-- consecutive failures switch the source off with AUTO_DISABLED.
CREATE FUNCTION public.worker_source_finish(p_tenant_id uuid, p_run_id uuid, p_fence bigint, p_status text,
  p_fetched integer, p_stored integer, p_duplicates integer, p_skipped integer, p_error_code text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  r record;
  s record;
  v_failures integer;
  v_next timestamptz;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL OR p_status NOT IN ('SUCCEEDED', 'FAILED')
     OR p_fetched IS NULL OR p_fetched < 0 OR p_stored IS NULL OR p_stored < 0
     OR p_duplicates IS NULL OR p_duplicates < 0 OR p_skipped IS NULL OR p_skipped < 0
     OR (p_error_code IS NOT NULL AND p_error_code !~ '^[A-Z][A-Z0-9_]{1,63}$')
     OR (p_status = 'FAILED') <> (p_error_code IS NOT NULL) THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT pr.status, pr.fence_token, pr.source_id INTO r FROM public.source_poll_run pr
  WHERE pr.tenant_id = p_tenant_id AND pr.id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF r.fence_token <> p_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF r.status <> 'RUNNING' THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_RUNNING');
  END IF;

  UPDATE public.source_poll_run SET status = p_status, fetched = p_fetched, stored = p_stored,
    duplicates = p_duplicates, skipped = p_skipped, error_code = p_error_code,
    finished_at = statement_timestamp(), fence_token = fence_token + 1
  WHERE tenant_id = p_tenant_id AND id = p_run_id;

  SELECT ds.poll_interval_minutes, ds.consecutive_failures INTO s FROM public.demand_source ds
  WHERE ds.tenant_id = p_tenant_id AND ds.id = r.source_id FOR UPDATE;
  IF p_status = 'SUCCEEDED' THEN
    UPDATE public.demand_source SET last_polled_at = statement_timestamp(), consecutive_failures = 0,
      last_error_code = NULL,
      next_poll_at = statement_timestamp() + make_interval(mins => s.poll_interval_minutes)
    WHERE tenant_id = p_tenant_id AND id = r.source_id;
  ELSE
    v_failures := s.consecutive_failures + 1;
    v_next := statement_timestamp() + least(make_interval(mins => s.poll_interval_minutes),
      make_interval(mins => 15 * (2 ^ least(v_failures - 1, 10))::integer));
    UPDATE public.demand_source SET last_polled_at = statement_timestamp(),
      consecutive_failures = v_failures,
      last_error_code = CASE WHEN v_failures >= 10 THEN 'AUTO_DISABLED' ELSE p_error_code END,
      enabled = CASE WHEN v_failures >= 10 THEN false ELSE enabled END,
      next_poll_at = v_next
    WHERE tenant_id = p_tenant_id AND id = r.source_id;
  END IF;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'discovery.poll_finished', 'source_poll_run', p_run_id,
    'poll-finish-' || p_run_id::text);
  RETURN jsonb_build_object('data', jsonb_build_object('runId', p_run_id, 'status', p_status));
END $$;

-- 7. Member function. -------------------------------------------------------------------

CREATE FUNCTION public.workspace_sources(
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
  v_id uuid;
  v_source record;
  v_result jsonb;
  v_status text;
  v_min integer;
BEGIN
  SELECT s.user_id INTO identity_id
  FROM public.identity_session s JOIN public.user_account u ON u.id = s.user_id
  WHERE s.token_hash = session_digest AND s.expires_at > statement_timestamp() AND u.status = 'ACTIVE';
  IF identity_id IS NULL THEN
    RETURN jsonb_build_object('code', 'UNAUTHENTICATED');
  END IF;
  PERFORM set_config('app.workspace_user_id', identity_id::text, true);
  SELECT m.id, m.role, t.status INTO actor_id, actor_role, workspace_status
  FROM public.tenant_member m JOIN public.tenant t ON t.id = m.tenant_id
  WHERE m.user_id = identity_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE'
    AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF actor_id IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  IF operation = 'list' THEN
    RETURN jsonb_build_object('data', jsonb_build_object(
      'sources', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', ds.id, 'kind', ds.kind, 'category', ds.category,
          'name', ds.name, 'url', ds.config->>'url', 'enabled', ds.enabled,
          'pollIntervalMinutes', ds.poll_interval_minutes, 'maxItemsPerPoll', ds.max_items_per_poll,
          'credentialRef', ds.credential_ref, 'termsConfirmedAt', ds.terms_confirmed_at,
          'lastPolledAt', ds.last_polled_at, 'nextPollAt', ds.next_poll_at,
          'consecutiveFailures', ds.consecutive_failures, 'lastErrorCode', ds.last_error_code,
          'newCount', (SELECT count(*) FROM public.discovered_signal d
            WHERE d.tenant_id = workspace_id AND d.source_id = ds.id AND d.status = 'NEW'))
          ORDER BY ds.created_at, ds.id)
        FROM public.demand_source ds WHERE ds.tenant_id = workspace_id AND ds.archived_at IS NULL
      ), '[]'::jsonb),
      'runs', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', pr.id, 'sourceId', pr.source_id, 'status', pr.status,
          'fetched', pr.fetched, 'stored', pr.stored, 'duplicates', pr.duplicates, 'skipped', pr.skipped,
          'errorCode', pr.error_code, 'startedAt', pr.started_at, 'finishedAt', pr.finished_at)
          ORDER BY pr.started_at DESC, pr.id)
        FROM (SELECT * FROM public.source_poll_run x WHERE x.tenant_id = workspace_id
              ORDER BY x.started_at DESC, x.id LIMIT 20) pr
      ), '[]'::jsonb)
    ));
  END IF;

  IF operation = 'feed' THEN
    v_status := coalesce(payload->>'status', 'NEW');
    IF v_status NOT IN ('NEW', 'PROMOTED', 'DISMISSED')
       OR coalesce(payload->>'minConfidenceBps', '0') !~ '^[0-9]{1,5}$' THEN
      RETURN jsonb_build_object('code', 'INVALID_SOURCES');
    END IF;
    v_min := coalesce(payload->>'minConfidenceBps', '0')::integer;
    RETURN jsonb_build_object('data', jsonb_build_object('signals', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.id, 'sourceId', d.source_id, 'sourceName', ds.name,
        'sourceCategory', ds.category, 'url', d.source_url, 'title', d.title, 'excerpt', d.excerpt,
        'publishedAt', d.published_at, 'industry', d.industry, 'geography', d.geography,
        'demandCategory', d.demand_category, 'confidenceBps', d.confidence_bps, 'evidence', d.evidence,
        'matches', d.matches, 'status', d.status, 'demandSignalId', d.demand_signal_id,
        'discoveredAt', d.discovered_at)
        ORDER BY d.confidence_bps DESC, d.discovered_at DESC, d.id)
      FROM (SELECT * FROM public.discovered_signal x WHERE x.tenant_id = workspace_id AND x.status = v_status
              AND x.confidence_bps >= v_min
            ORDER BY x.confidence_bps DESC, x.discovered_at DESC, x.id LIMIT 100) d
      JOIN public.demand_source ds ON ds.tenant_id = d.tenant_id AND ds.id = d.source_id
    ), '[]'::jsonb)));
  END IF;

  IF operation = 'get' THEN
    IF coalesce(payload->>'discoveredId', '') !~ uuid_re THEN
      RETURN jsonb_build_object('code', 'INVALID_SOURCES');
    END IF;
    SELECT jsonb_build_object('id', d.id, 'url', d.source_url, 'title', d.title, 'excerpt', d.excerpt,
        'publishedAt', d.published_at, 'status', d.status, 'matches', d.matches,
        'sourceCategory', ds.category, 'sourceName', ds.name)
      INTO v_result
    FROM public.discovered_signal d
    JOIN public.demand_source ds ON ds.tenant_id = d.tenant_id AND ds.id = d.source_id
    WHERE d.tenant_id = workspace_id AND d.id = (payload->>'discoveredId')::uuid;
    IF v_result IS NULL THEN
      RETURN jsonb_build_object('code', 'DISCOVERED_NOT_FOUND');
    END IF;
    RETURN jsonb_build_object('data', v_result);
  END IF;

  -- The Business Twin vocabulary, so the API can classify a member's CSV import
  -- with exactly the rules the worker uses.
  IF operation = 'twin' THEN
    RETURN jsonb_build_object('data', public.discovery_twin(workspace_id));
  END IF;

  IF operation NOT IN ('create_source', 'update_source', 'archive_source', 'import_items', 'dismiss', 'mark_promoted') THEN
    RETURN jsonb_build_object('code', 'INVALID_SOURCES');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_SOURCES');
  END IF;
  IF operation IN ('create_source', 'update_source', 'archive_source', 'import_items')
     AND actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'SOURCES_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'dismiss' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER') THEN
    RETURN jsonb_build_object('code', 'SOURCES_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'mark_promoted' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
    RETURN jsonb_build_object('code', 'SOURCES_WRITE_FORBIDDEN');
  END IF;

  BEGIN
    IF operation = 'create_source' THEN
      IF (payload->'termsConfirmed') IS DISTINCT FROM 'true'::jsonb THEN
        RAISE EXCEPTION 'TERMS_NOT_CONFIRMED';
      END IF;
      INSERT INTO public.demand_source (tenant_id, kind, category, name, config, credential_ref,
        poll_interval_minutes, max_items_per_poll, terms_confirmed_by, created_by)
      VALUES (workspace_id, payload->>'kind', payload->>'category', btrim(payload->>'name'),
        coalesce(payload->'config', '{}'::jsonb), nullif(payload->>'credentialRef', ''),
        coalesce((payload->>'pollIntervalMinutes')::integer, 360),
        coalesce((payload->>'maxItemsPerPoll')::integer, 50), actor_id, actor_id)
      RETURNING id INTO v_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discovery.source_created', 'demand_source', v_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_id));
    END IF;

    IF coalesce(payload->>'sourceId', payload->>'discoveredId', '') !~ uuid_re THEN
      RAISE EXCEPTION 'INVALID_SOURCES';
    END IF;

    IF operation IN ('update_source', 'archive_source', 'import_items') THEN
      v_id := (payload->>'sourceId')::uuid;
      SELECT ds.* INTO v_source FROM public.demand_source ds
      WHERE ds.tenant_id = workspace_id AND ds.id = v_id AND ds.archived_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'SOURCE_NOT_FOUND';
      END IF;
    END IF;

    IF operation = 'update_source' THEN
      IF jsonb_typeof(payload->'enabled') IS DISTINCT FROM 'boolean'
         OR coalesce(payload->>'pollIntervalMinutes', '') !~ '^[0-9]{1,5}$'
         OR coalesce(payload->>'maxItemsPerPoll', '') !~ '^[0-9]{1,3}$' THEN
        RAISE EXCEPTION 'INVALID_SOURCES';
      END IF;
      UPDATE public.demand_source SET enabled = (payload->>'enabled')::boolean,
        poll_interval_minutes = (payload->>'pollIntervalMinutes')::integer,
        max_items_per_poll = (payload->>'maxItemsPerPoll')::integer,
        -- Re-enabling clears the failure streak and polls promptly.
        consecutive_failures = CASE WHEN (payload->>'enabled')::boolean AND NOT v_source.enabled THEN 0 ELSE consecutive_failures END,
        last_error_code = CASE WHEN (payload->>'enabled')::boolean AND NOT v_source.enabled THEN NULL ELSE last_error_code END,
        next_poll_at = CASE WHEN (payload->>'enabled')::boolean AND NOT v_source.enabled THEN statement_timestamp() ELSE next_poll_at END
      WHERE tenant_id = workspace_id AND id = v_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discovery.source_updated', 'demand_source', v_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_id));
    END IF;

    IF operation = 'archive_source' THEN
      UPDATE public.demand_source SET archived_at = statement_timestamp(), enabled = false
      WHERE tenant_id = workspace_id AND id = v_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discovery.source_archived', 'demand_source', v_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_id));
    END IF;

    IF operation = 'import_items' THEN
      IF v_source.kind <> 'CSV_IMPORT' THEN
        RAISE EXCEPTION 'SOURCE_NOT_IMPORTABLE';
      END IF;
      IF jsonb_typeof(payload->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(payload->'items') NOT BETWEEN 1 AND 500
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'items') i WHERE NOT public.discovery_item_valid(i.value)) THEN
        RAISE EXCEPTION 'INVALID_ITEM';
      END IF;
      v_result := public.discovery_store_items(workspace_id, v_id, NULL, payload->'items');
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discovery.items_imported', 'demand_source', v_id, audit_request_id);
      RETURN jsonb_build_object('data', v_result);
    END IF;

    v_id := (payload->>'discoveredId')::uuid;
    IF operation = 'dismiss' THEN
      UPDATE public.discovered_signal SET status = 'DISMISSED', decided_by = actor_id,
        decided_at = statement_timestamp()
      WHERE tenant_id = workspace_id AND id = v_id AND status = 'NEW';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'DISCOVERED_NOT_FOUND';
      END IF;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discovery.signal_dismissed', 'discovered_signal', v_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'status', 'DISMISSED'));
    END IF;

    -- mark_promoted: the API has already created the demand signal for this member.
    IF coalesce(payload->>'demandSignalId', '') !~ uuid_re THEN
      RAISE EXCEPTION 'INVALID_SOURCES';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.demand_signal s
                   WHERE s.tenant_id = workspace_id AND s.id = (payload->>'demandSignalId')::uuid) THEN
      RAISE EXCEPTION 'DEMAND_SIGNAL_NOT_FOUND';
    END IF;
    UPDATE public.discovered_signal SET status = 'PROMOTED', demand_signal_id = (payload->>'demandSignalId')::uuid,
      decided_by = actor_id, decided_at = statement_timestamp()
    WHERE tenant_id = workspace_id AND id = v_id AND status = 'NEW';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DISCOVERED_NOT_FOUND';
    END IF;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'discovery.signal_promoted', 'discovered_signal', v_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'status', 'PROMOTED'));
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN check_violation OR invalid_text_representation OR not_null_violation
      OR numeric_value_out_of_range OR datetime_field_overflow THEN
      RETURN jsonb_build_object('code', 'INVALID_SOURCES');
  END;
END $$;

-- 8. Ownership and grants. -------------------------------------------------------------

ALTER FUNCTION public.discovery_item_valid(jsonb) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discovery_store_items(uuid, uuid, uuid, jsonb) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discovery_twin(uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discovery_poll_check(uuid, uuid, bigint) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_sources_due(integer) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_source_claim(uuid, uuid, text, integer) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_source_store(uuid, uuid, bigint, jsonb) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_source_finish(uuid, uuid, bigint, text, integer, integer, integer, integer, text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_sources(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;

REVOKE ALL ON FUNCTION public.discovery_item_valid(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.discovery_store_items(uuid, uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.discovery_twin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.discovery_poll_check(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_sources_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_source_claim(uuid, uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_source_store(uuid, uuid, bigint, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_source_finish(uuid, uuid, bigint, text, integer, integer, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_sources(text, uuid, text, jsonb, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.worker_sources_due(integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_source_claim(uuid, uuid, text, integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_source_store(uuid, uuid, bigint, jsonb) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_source_finish(uuid, uuid, bigint, text, integer, integer, integer, integer, text) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.workspace_sources(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
