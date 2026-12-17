BEGIN;

-- Phase 1: background re-scoring. The worker re-evaluates opportunity matches
-- when their basis goes stale (signal, target, evidence, economics, facts,
-- capacity or scoring weights changed) and on a per-tenant schedule, so that
-- time-based freshness decay is reflected without a member clicking re-score.
--
-- The worker role gets EXECUTE on guarded functions only, never table access.
-- Every function checks the tenant gate, sets the tenant, and verifies the run's
-- fence and lease before writing. One open run per tenant is enforced by a
-- partial unique index, so duplicate jobs cannot score the same tenant at once.

-- 1. Score history explains every revision. -----------------------------------

ALTER TABLE public.opportunity_score_revision
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_type varchar(8) NOT NULL DEFAULT 'MEMBER'
    CHECK (actor_type IN ('MEMBER', 'SYSTEM')),
  ADD COLUMN trigger_kind varchar(12) NOT NULL DEFAULT 'MANUAL'
    CHECK (trigger_kind IN ('INITIAL', 'MANUAL', 'SCHEDULED', 'EVENT')),
  ADD COLUMN change_reasons jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(change_reasons) = 'array' AND jsonb_array_length(change_reasons) <= 12),
  ADD COLUMN previous_fit_score integer
    CHECK (previous_fit_score IS NULL OR previous_fit_score BETWEEN 0 AND 100),
  ADD COLUMN rescore_run_id uuid,
  ADD CONSTRAINT opportunity_score_revision_actor_check
    CHECK ((actor_type = 'MEMBER') = (actor_id IS NOT NULL)),
  ADD CONSTRAINT opportunity_score_revision_system_run_check
    CHECK (actor_type = 'MEMBER' OR rescore_run_id IS NOT NULL);

-- When a match was last evaluated, whether or not the result changed.
ALTER TABLE public.opportunity_match
  ADD COLUMN last_evaluated_at timestamptz;
GRANT UPDATE (last_evaluated_at) ON public.opportunity_match TO demandda_workspace_guard;

-- Fills the explanation for revisions written by paths that do not supply one
-- (the first assessment and a member's manual re-score). It runs before the
-- insert, so the newest stored revision is still the previous one.
CREATE FUNCTION public.discover_revision_explain_fill() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NEW.revision = 1 THEN
    NEW.trigger_kind := 'INITIAL';
    RETURN NEW;
  END IF;
  IF NEW.previous_fit_score IS NULL THEN
    SELECT r.fit_score INTO NEW.previous_fit_score
    FROM public.opportunity_score_revision r
    WHERE r.tenant_id = NEW.tenant_id AND r.opportunity_match_id = NEW.opportunity_match_id
    ORDER BY r.revision DESC LIMIT 1;
  END IF;
  IF jsonb_array_length(NEW.change_reasons) = 0 THEN
    NEW.change_reasons := public.discover_stale_reasons(NEW.tenant_id, NEW.opportunity_match_id);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER opportunity_score_revision_explain_fill
  BEFORE INSERT ON public.opportunity_score_revision
  FOR EACH ROW EXECUTE FUNCTION public.discover_revision_explain_fill();

-- Every recorded revision is also an evaluation.
CREATE FUNCTION public.discover_revision_mark_evaluated() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  UPDATE public.opportunity_match SET last_evaluated_at = NEW.created_at
  WHERE tenant_id = NEW.tenant_id AND id = NEW.opportunity_match_id;
  RETURN NEW;
END $$;

CREATE TRIGGER opportunity_score_revision_mark_evaluated
  AFTER INSERT ON public.opportunity_score_revision
  FOR EACH ROW EXECUTE FUNCTION public.discover_revision_mark_evaluated();

-- 2. Per-tenant policy. -------------------------------------------------------

CREATE TABLE public.discover_rescore_policy (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT true,
  interval_minutes integer NOT NULL DEFAULT 1440 CHECK (interval_minutes BETWEEN 15 AND 10080),
  debounce_seconds integer NOT NULL DEFAULT 60 CHECK (debounce_seconds BETWEEN 30 AND 3600),
  max_matches_per_run integer NOT NULL DEFAULT 200 CHECK (max_matches_per_run BETWEEN 1 AND 1000),
  requested_at timestamptz,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.discover_rescore_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discover_rescore_policy FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.discover_rescore_policy FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.discover_rescore_policy TO demandda_workspace_guard;
CREATE POLICY discover_rescore_policy_guard ON public.discover_rescore_policy TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 3. Run ledger. --------------------------------------------------------------

CREATE TABLE public.discover_rescore_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  trigger_kind varchar(12) NOT NULL CHECK (trigger_kind IN ('SCHEDULED', 'EVENT')),
  status varchar(12) NOT NULL DEFAULT 'RUNNING'
    CHECK (status IN ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED')),
  fence_token bigint NOT NULL DEFAULT 1 CHECK (fence_token >= 1),
  worker varchar(120) NOT NULL,
  job_key varchar(200) NOT NULL,
  lease_seconds integer NOT NULL CHECK (lease_seconds BETWEEN 30 AND 3600),
  lease_expires_at timestamptz NOT NULL,
  recovered_from uuid,
  examined integer NOT NULL DEFAULT 0 CHECK (examined >= 0),
  rescored integer NOT NULL DEFAULT 0 CHECK (rescored >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  error_code varchar(64),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK ((status = 'RUNNING') = (finished_at IS NULL))
);
-- At most one open run per tenant: the database, not Redis, is the dedupe of record.
CREATE UNIQUE INDEX discover_rescore_run_open_key
  ON public.discover_rescore_run (tenant_id) WHERE status = 'RUNNING';
CREATE INDEX discover_rescore_run_tenant_started_idx
  ON public.discover_rescore_run (tenant_id, started_at);

ALTER TABLE public.discover_rescore_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discover_rescore_run FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.discover_rescore_run FROM PUBLIC;
GRANT SELECT, INSERT ON public.discover_rescore_run TO demandda_workspace_guard;
GRANT UPDATE (status, fence_token, lease_expires_at, examined, rescored, failed, error_code, finished_at)
  ON public.discover_rescore_run TO demandda_workspace_guard;
CREATE POLICY discover_rescore_run_guard ON public.discover_rescore_run TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- 4. Audit trail. -------------------------------------------------------------

CREATE POLICY audit_event_rescore_worker_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM'
    AND actor_id IS NULL
    AND (
      (object_type = 'opportunity_match' AND action = 'discover.match_rescored_system')
      OR (object_type = 'discover_rescore_run'
          AND action IN ('discover.rescore_run_started', 'discover.rescore_run_finished',
                         'discover.rescore_run_recovered'))
    )
  );

CREATE POLICY audit_event_rescore_member_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND object_type = 'discover_rescore_policy'
    AND action IN ('discover.rescore_policy_set', 'discover.rescore_requested')
  );

-- 5. Helpers. -----------------------------------------------------------------

CREATE FUNCTION public.discover_capacity_rank(p_state text)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT CASE p_state
    WHEN 'FEASIBLE' THEN 5 WHEN 'UNVERIFIED' THEN 4 WHEN 'UNKNOWN_QUANTITY' THEN 3
    WHEN 'INSUFFICIENT' THEN 2 WHEN 'NO_CAPACITY' THEN 1 ELSE 0 END
$$;

-- Current capacity state for a match, exactly as the API computes it: an
-- offering is checked directly; a capability takes the best state among its
-- active linked offerings, and NO_CAPACITY when it has none.
CREATE FUNCTION public.discover_match_capacity_state(p_tenant uuid, p_match uuid)
RETURNS text LANGUAGE plpgsql STABLE SET search_path TO pg_catalog AS $$
DECLARE
  m record;
  v_state text := 'NO_CAPACITY';
  v_candidate text;
  link record;
BEGIN
  SELECT om.offering_id, om.capability_id, om.requested_units, om.window_start, om.window_end
    INTO m
  FROM public.opportunity_match om WHERE om.tenant_id = p_tenant AND om.id = p_match;
  IF NOT FOUND OR m.requested_units IS NULL THEN
    RETURN 'NOT_REQUESTED';
  END IF;
  IF m.offering_id IS NOT NULL THEN
    RETURN public.capacity_window_check(p_tenant, m.offering_id, m.requested_units, m.window_start, m.window_end) ->> 'state';
  END IF;
  FOR link IN
    SELECT l.offering_id FROM public.capability_offering_link l
    JOIN public.business_offering lo ON lo.tenant_id = l.tenant_id AND lo.id = l.offering_id
    WHERE l.tenant_id = p_tenant AND l.capability_id = m.capability_id
      AND l.archived_at IS NULL AND lo.is_active
    ORDER BY l.offering_id
  LOOP
    v_candidate := public.capacity_window_check(p_tenant, link.offering_id, m.requested_units,
      m.window_start, m.window_end) ->> 'state';
    IF public.discover_capacity_rank(v_candidate) > public.discover_capacity_rank(v_state) THEN
      v_state := v_candidate;
    END IF;
  END LOOP;
  RETURN v_state;
END $$;

-- Verifies that a run is open, owned at this fence, and its lease unexpired,
-- then extends the lease. Returns NULL when the caller may proceed.
CREATE FUNCTION public.discover_rescore_run_check(p_tenant uuid, p_run uuid, p_fence bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  r record;
BEGIN
  SELECT dr.status, dr.fence_token, dr.lease_expires_at, dr.lease_seconds INTO r
  FROM public.discover_rescore_run dr
  WHERE dr.tenant_id = p_tenant AND dr.id = p_run
  FOR UPDATE;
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
  UPDATE public.discover_rescore_run
  SET lease_expires_at = statement_timestamp() + make_interval(secs => r.lease_seconds)
  WHERE tenant_id = p_tenant AND id = p_run;
  RETURN NULL;
END $$;

-- 6. Worker functions. --------------------------------------------------------

-- Tenants due for a background run. EVENT: a match is stale, or a member asked
-- for a run, and the debounce window since the last run has passed. SCHEDULED:
-- the tenant has matches and its last successful run is older than the interval.
-- A tenant with an open run whose lease is still live is skipped.
CREATE FUNCTION public.worker_rescore_due_tenants(p_limit integer)
RETURNS TABLE (due_tenant_id uuid, due_trigger text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  tenant_row record;
  p record;
  v_returned integer := 0;
  v_last_start timestamptz;
  v_last_success timestamptz;
  v_has_matches boolean;
  v_has_stale boolean;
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

    SELECT coalesce(rp.enabled, true) AS enabled,
           coalesce(rp.interval_minutes, 1440) AS interval_minutes,
           coalesce(rp.debounce_seconds, 60) AS debounce_seconds,
           rp.requested_at
      INTO p
    FROM (SELECT 1) one
    LEFT JOIN public.discover_rescore_policy rp ON rp.tenant_id = tenant_row.id;
    IF NOT p.enabled THEN
      CONTINUE;
    END IF;

    IF EXISTS (SELECT 1 FROM public.discover_rescore_run dr
               WHERE dr.tenant_id = tenant_row.id AND dr.status = 'RUNNING'
                 AND dr.lease_expires_at > statement_timestamp()) THEN
      CONTINUE;
    END IF;

    SELECT max(dr.started_at), max(dr.finished_at) FILTER (WHERE dr.status IN ('SUCCEEDED', 'PARTIAL'))
      INTO v_last_start, v_last_success
    FROM public.discover_rescore_run dr WHERE dr.tenant_id = tenant_row.id;

    SELECT EXISTS (SELECT 1 FROM public.opportunity_match om WHERE om.tenant_id = tenant_row.id)
      INTO v_has_matches;
    IF NOT v_has_matches THEN
      CONTINUE;
    END IF;

    IF v_last_start IS NULL OR v_last_start <= statement_timestamp() - make_interval(secs => p.debounce_seconds) THEN
      IF p.requested_at IS NOT NULL AND (v_last_start IS NULL OR p.requested_at > v_last_start) THEN
        due_tenant_id := tenant_row.id;
        due_trigger := 'EVENT';
        v_returned := v_returned + 1;
        RETURN NEXT;
        CONTINUE;
      END IF;
      SELECT EXISTS (
        SELECT 1 FROM public.opportunity_match om
        WHERE om.tenant_id = tenant_row.id
          AND public.discover_stale_reasons(tenant_row.id, om.id) <> '[]'::jsonb
      ) INTO v_has_stale;
      IF v_has_stale THEN
        due_tenant_id := tenant_row.id;
        due_trigger := 'EVENT';
        v_returned := v_returned + 1;
        RETURN NEXT;
        CONTINUE;
      END IF;
    END IF;

    IF v_last_success IS NULL OR v_last_success <= statement_timestamp() - make_interval(mins => p.interval_minutes) THEN
      due_tenant_id := tenant_row.id;
      due_trigger := 'SCHEDULED';
      v_returned := v_returned + 1;
      RETURN NEXT;
    END IF;
  END LOOP;
  RETURN;
END $$;

-- Opens a run for one tenant. A live open run refuses the claim (dedupe). An
-- open run whose lease expired belonged to a dead worker: it is closed as
-- FAILED with LEASE_EXPIRED and the new run records where it recovered from.
CREATE FUNCTION public.worker_rescore_claim(p_tenant_id uuid, p_trigger text, p_worker text,
  p_job_key text, p_lease_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_enabled boolean;
  v_max integer;
  v_open record;
  v_recovered uuid;
  v_run uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_trigger NOT IN ('SCHEDULED', 'EVENT')
     OR length(coalesce(p_worker, '')) NOT BETWEEN 1 AND 120
     OR length(coalesce(p_job_key, '')) NOT BETWEEN 1 AND 200
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT coalesce(rp.enabled, true), coalesce(rp.max_matches_per_run, 200) INTO v_enabled, v_max
  FROM (SELECT 1) one
  LEFT JOIN public.discover_rescore_policy rp ON rp.tenant_id = p_tenant_id;
  IF NOT v_enabled THEN
    RETURN jsonb_build_object('code', 'RESCORE_DISABLED');
  END IF;

  -- Serialises claims for one tenant across workers.
  PERFORM pg_advisory_xact_lock(hashtextextended('discover_rescore:' || p_tenant_id::text, 0));

  SELECT dr.id, dr.lease_expires_at INTO v_open
  FROM public.discover_rescore_run dr
  WHERE dr.tenant_id = p_tenant_id AND dr.status = 'RUNNING'
  FOR UPDATE;
  IF FOUND THEN
    IF v_open.lease_expires_at > statement_timestamp() THEN
      RETURN jsonb_build_object('code', 'RUN_IN_PROGRESS');
    END IF;
    UPDATE public.discover_rescore_run
    SET status = 'FAILED', error_code = 'LEASE_EXPIRED', finished_at = statement_timestamp(),
        fence_token = fence_token + 1
    WHERE tenant_id = p_tenant_id AND id = v_open.id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (p_tenant_id, 'SYSTEM', NULL, 'discover.rescore_run_recovered', 'discover_rescore_run', v_open.id,
      'rescore-recover-' || v_open.id::text);
    v_recovered := v_open.id;
  END IF;

  INSERT INTO public.discover_rescore_run (tenant_id, trigger_kind, worker, job_key, lease_seconds,
    lease_expires_at, recovered_from)
  VALUES (p_tenant_id, p_trigger, p_worker, p_job_key, p_lease_seconds,
    statement_timestamp() + make_interval(secs => p_lease_seconds), v_recovered)
  RETURNING id INTO v_run;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'discover.rescore_run_started', 'discover_rescore_run', v_run,
    'rescore-start-' || v_run::text);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'runId', v_run, 'fenceToken', 1, 'maxMatches', v_max, 'recoveredFrom', v_recovered));
END $$;

-- The matches a run should evaluate, stale ones first, each with the facts the
-- shared scoring module needs and the previous assessment to compare against.
CREATE FUNCTION public.worker_rescore_candidates(p_tenant_id uuid, p_run_id uuid, p_fence bigint,
  p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_check jsonb;
  v_scoring jsonb;
  v_items jsonb;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  v_check := public.discover_rescore_run_check(p_tenant_id, p_run_id, p_fence);
  IF v_check IS NOT NULL THEN
    RETURN v_check;
  END IF;

  SELECT coalesce((
    SELECT jsonb_build_object('version', sc.version, 'evidenceBps', sc.evidence_bps,
      'freshnessBps', sc.freshness_bps, 'commercialBps', sc.commercial_bps)
    FROM public.scoring_config sc WHERE sc.tenant_id = p_tenant_id
    ORDER BY sc.version DESC LIMIT 1
  ), '{"version":0,"evidenceBps":4500,"freshnessBps":2000,"commercialBps":3500}'::jsonb)
  INTO v_scoring;

  WITH base AS (
    SELECT om.*, public.discover_stale_reasons(p_tenant_id, om.id) AS stale
    FROM public.opportunity_match om
    WHERE om.tenant_id = p_tenant_id
  ), picked AS (
    SELECT * FROM base
    ORDER BY (stale <> '[]'::jsonb) DESC, last_evaluated_at ASC NULLS FIRST, id
    LIMIT p_limit
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'matchId', pk.id,
    'stale', pk.stale,
    'previous', coalesce((
      SELECT jsonb_build_object('revision', r.revision, 'fitScore', r.fit_score,
        'feasibilityStatus', r.feasibility_status, 'capacityState', r.capacity_state,
        'inputs', r.score_inputs)
      FROM public.opportunity_score_revision r
      WHERE r.tenant_id = p_tenant_id AND r.opportunity_match_id = pk.id
      ORDER BY r.revision DESC LIMIT 1
    ), jsonb_build_object('revision', 0, 'fitScore', pk.fit_score,
        'feasibilityStatus', pk.feasibility_status, 'capacityState', pk.capacity_state,
        'inputs', pk.score_inputs)),
    'capacityState', public.discover_match_capacity_state(p_tenant_id, pk.id),
    'context', jsonb_build_object(
      'signal', (SELECT jsonb_build_object('title', s.title, 'summary', s.summary, 'observedAt', s.observed_at)
                 FROM public.demand_signal s WHERE s.tenant_id = p_tenant_id AND s.id = pk.demand_signal_id),
      'target', CASE WHEN pk.offering_id IS NOT NULL THEN (
          SELECT jsonb_build_object('kind', 'OFFERING', 'name', o.name, 'category', o.category,
            'description', coalesce(o.description, ''), 'isActive', o.is_active)
          FROM public.business_offering o WHERE o.tenant_id = p_tenant_id AND o.id = pk.offering_id)
        ELSE (
          SELECT jsonb_build_object('kind', 'CAPABILITY', 'name', c.name, 'category', coalesce(c.category, ''),
            'description', coalesce(c.description, ''), 'isActive', c.archived_at IS NULL)
          FROM public.business_capability c WHERE c.tenant_id = p_tenant_id AND c.id = pk.capability_id)
        END,
      'evidenceCount', public.discover_evidence_count(p_tenant_id,
        CASE WHEN pk.offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
        coalesce(pk.offering_id, pk.capability_id)),
      'scoring', v_scoring)
  ) ORDER BY (pk.stale <> '[]'::jsonb) DESC, pk.last_evaluated_at ASC NULLS FIRST, pk.id), '[]'::jsonb)
  INTO v_items
  FROM picked pk;

  RETURN jsonb_build_object('data', jsonb_build_object(
    'scoringVersion', (v_scoring->>'version')::integer, 'matches', v_items));
END $$;

-- Records one system re-score. The expected revision guards against a member's
-- manual re-score landing between the read and this write.
CREATE FUNCTION public.worker_rescore_record(p_tenant_id uuid, p_run_id uuid, p_fence bigint,
  p_match_id uuid, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_check jsonb;
  v_trigger text;
  v_version integer;
  v_latest integer;
  v_prev_fit integer;
  v_requested numeric;
  v_signal uuid;
  v_offering uuid;
  v_capability uuid;
  v_new integer;
  v_fit integer;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL OR p_match_id IS NULL
     OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  v_check := public.discover_rescore_run_check(p_tenant_id, p_run_id, p_fence);
  IF v_check IS NOT NULL THEN
    RETURN v_check;
  END IF;

  IF coalesce(p_payload->>'scoringVersion', '') !~ '^[0-9]{1,6}$'
     OR coalesce(p_payload->>'expectedRevision', '') !~ '^[0-9]{1,9}$'
     OR p_payload->>'feasibilityStatus' NOT IN ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN')
     OR coalesce(p_payload->>'capacityState', '') NOT IN ('FEASIBLE', 'INSUFFICIENT', 'UNVERIFIED',
        'UNKNOWN_QUANTITY', 'NO_CAPACITY', 'NOT_REQUESTED')
     OR (p_payload->'fitScore' IS NOT NULL AND jsonb_typeof(p_payload->'fitScore') <> 'null'
         AND (jsonb_typeof(p_payload->'fitScore') <> 'number'
              OR (p_payload->>'fitScore')::numeric NOT BETWEEN 0 AND 100
              OR (p_payload->>'fitScore')::numeric <> trunc((p_payload->>'fitScore')::numeric)))
     OR ((p_payload->'fitScore' IS NULL OR jsonb_typeof(p_payload->'fitScore') = 'null')
         <> (p_payload->>'feasibilityStatus' <> 'FEASIBLE'))
     OR jsonb_typeof(p_payload->'reasons') IS DISTINCT FROM 'array' OR jsonb_array_length(p_payload->'reasons') > 20
     OR jsonb_typeof(p_payload->'requirements') IS DISTINCT FROM 'array' OR jsonb_array_length(p_payload->'requirements') > 20
     OR jsonb_typeof(p_payload->'inputs') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_payload->'changeReasons') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_payload->'changeReasons') NOT BETWEEN 1 AND 12 THEN
    RETURN jsonb_build_object('code', 'INVALID_RESCORE');
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_payload->'inputs')) <> 3
     OR EXISTS (
       SELECT 1 FROM jsonb_each(p_payload->'inputs') kv
       WHERE kv.key NOT IN ('evidenceCoverage', 'freshness', 'commercialFit')
          OR jsonb_typeof(kv.value) <> 'number' OR (kv.value #>> '{}')::numeric NOT BETWEEN 0 AND 1)
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_payload->'changeReasons') cr
       WHERE jsonb_typeof(cr) <> 'string' OR cr #>> '{}' NOT IN ('SIGNAL_REVISED', 'SCORING_CONFIG_CHANGED',
         'EVIDENCE_CHANGED', 'TARGET_CHANGED', 'ECONOMICS_CHANGED', 'FACT_CHANGED', 'CAPACITY_CHANGED',
         'FRESHNESS_DECAY', 'INPUTS_CHANGED', 'FEASIBILITY_CHANGED', 'SCORE_CHANGED')) THEN
    RETURN jsonb_build_object('code', 'INVALID_RESCORE');
  END IF;

  SELECT coalesce(max(sc.version), 0) INTO v_version FROM public.scoring_config sc WHERE sc.tenant_id = p_tenant_id;
  IF v_version <> (p_payload->>'scoringVersion')::integer THEN
    RETURN jsonb_build_object('code', 'SCORING_CONFIG_STALE');
  END IF;

  SELECT om.demand_signal_id, om.offering_id, om.capability_id, om.requested_units
    INTO v_signal, v_offering, v_capability, v_requested
  FROM public.opportunity_match om
  WHERE om.tenant_id = p_tenant_id AND om.id = p_match_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'MATCH_NOT_FOUND');
  END IF;
  IF (p_payload->>'capacityState' = 'NOT_REQUESTED') <> (v_requested IS NULL) THEN
    RETURN jsonb_build_object('code', 'INVALID_RESCORE');
  END IF;

  SELECT r.revision, r.fit_score INTO v_latest, v_prev_fit
  FROM public.opportunity_score_revision r
  WHERE r.tenant_id = p_tenant_id AND r.opportunity_match_id = p_match_id
  ORDER BY r.revision DESC LIMIT 1;
  v_latest := coalesce(v_latest, 0);
  IF v_latest <> (p_payload->>'expectedRevision')::integer THEN
    RETURN jsonb_build_object('code', 'REVISION_CONFLICT');
  END IF;

  SELECT dr.trigger_kind INTO v_trigger FROM public.discover_rescore_run dr
  WHERE dr.tenant_id = p_tenant_id AND dr.id = p_run_id;
  v_new := v_latest + 1;
  v_fit := CASE WHEN jsonb_typeof(p_payload->'fitScore') = 'number' THEN (p_payload->>'fitScore')::integer END;

  INSERT INTO public.opportunity_score_revision (tenant_id, opportunity_match_id, revision, scoring_version,
    signal_revision, target_basis, evidence_count, capacity_state, fit_score, feasibility_status,
    reasons, requirements, score_inputs, actor_id, actor_type, trigger_kind, change_reasons,
    previous_fit_score, rescore_run_id)
  SELECT p_tenant_id, p_match_id, v_new, v_version, s.revision,
    public.discover_target_basis(p_tenant_id, v_offering, v_capability),
    public.discover_evidence_count(p_tenant_id,
      CASE WHEN v_offering IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
      coalesce(v_offering, v_capability)),
    p_payload->>'capacityState', v_fit, p_payload->>'feasibilityStatus',
    p_payload->'reasons', p_payload->'requirements', p_payload->'inputs',
    NULL, 'SYSTEM', v_trigger, p_payload->'changeReasons', v_prev_fit, p_run_id
  FROM public.demand_signal s WHERE s.tenant_id = p_tenant_id AND s.id = v_signal;

  UPDATE public.opportunity_match
  SET scoring_version = v_version, score_inputs = p_payload->'inputs', fit_score = v_fit,
      feasibility_status = p_payload->>'feasibilityStatus', capacity_state = p_payload->>'capacityState'
  WHERE tenant_id = p_tenant_id AND id = p_match_id;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'discover.match_rescored_system', 'opportunity_match', p_match_id,
    'rescore-' || p_run_id::text || '-' || p_match_id::text);

  RETURN jsonb_build_object('data', jsonb_build_object('matchId', p_match_id, 'revision', v_new,
    'fitScore', v_fit, 'previousFitScore', v_prev_fit));
END $$;

-- Marks matches that were evaluated and found unchanged, so the UI can show
-- when each was last checked even when no revision was written.
CREATE FUNCTION public.worker_rescore_touch(p_tenant_id uuid, p_run_id uuid, p_fence bigint,
  p_match_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_check jsonb;
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL OR p_match_ids IS NULL
     OR cardinality(p_match_ids) > 1000 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  v_check := public.discover_rescore_run_check(p_tenant_id, p_run_id, p_fence);
  IF v_check IS NOT NULL THEN
    RETURN v_check;
  END IF;
  UPDATE public.opportunity_match SET last_evaluated_at = statement_timestamp()
  WHERE tenant_id = p_tenant_id AND id = ANY (p_match_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN jsonb_build_object('data', jsonb_build_object('touched', v_count));
END $$;

-- Closes a run with its outcome. The fence is bumped so a late duplicate
-- cannot write after the run has finished.
CREATE FUNCTION public.worker_rescore_finish(p_tenant_id uuid, p_run_id uuid, p_fence bigint,
  p_status text, p_examined integer, p_rescored integer, p_failed integer, p_error_code text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  r record;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL
     OR p_status NOT IN ('SUCCEEDED', 'PARTIAL', 'FAILED')
     OR p_examined IS NULL OR p_examined < 0 OR p_rescored IS NULL OR p_rescored < 0
     OR p_failed IS NULL OR p_failed < 0
     OR (p_error_code IS NOT NULL AND p_error_code !~ '^[A-Z][A-Z0-9_]{1,63}$') THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  -- A run must close even when the tenant gate now refuses new work, so the
  -- gate is not checked here; the tenant is set directly.
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT dr.status, dr.fence_token INTO r FROM public.discover_rescore_run dr
  WHERE dr.tenant_id = p_tenant_id AND dr.id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF r.fence_token <> p_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF r.status <> 'RUNNING' THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_RUNNING');
  END IF;

  UPDATE public.discover_rescore_run
  SET status = p_status, examined = p_examined, rescored = p_rescored, failed = p_failed,
      error_code = p_error_code, finished_at = statement_timestamp(), fence_token = fence_token + 1
  WHERE tenant_id = p_tenant_id AND id = p_run_id;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'discover.rescore_run_finished', 'discover_rescore_run', p_run_id,
    'rescore-finish-' || p_run_id::text);
  RETURN jsonb_build_object('data', jsonb_build_object('runId', p_run_id, 'status', p_status));
END $$;

-- 7. Member function: status, history, policy and on-demand requests. ---------

CREATE FUNCTION public.workspace_rescore(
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
  v_match uuid;
  v_policy jsonb;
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
  WHERE m.user_id = identity_id AND m.tenant_id = workspace_id
    AND m.status = 'ACTIVE' AND t.status IN ('ACTIVE', 'SUSPENDED');
  IF actor_id IS NULL THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_NOT_FOUND');
  END IF;
  PERFORM set_config('app.tenant_id', workspace_id::text, true);

  SELECT jsonb_build_object(
      'enabled', coalesce(rp.enabled, true),
      'intervalMinutes', coalesce(rp.interval_minutes, 1440),
      'debounceSeconds', coalesce(rp.debounce_seconds, 60),
      'maxMatchesPerRun', coalesce(rp.max_matches_per_run, 200),
      'requestedAt', rp.requested_at,
      'updatedAt', rp.updated_at)
    INTO v_policy
  FROM (SELECT 1) one
  LEFT JOIN public.discover_rescore_policy rp ON rp.tenant_id = workspace_id;

  IF operation = 'status' THEN
    RETURN jsonb_build_object('data', jsonb_build_object(
      'policy', v_policy,
      'runs', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', dr.id, 'trigger', dr.trigger_kind, 'status', dr.status,
          'examined', dr.examined, 'rescored', dr.rescored, 'failed', dr.failed, 'errorCode', dr.error_code,
          'recoveredFrom', dr.recovered_from, 'startedAt', dr.started_at, 'finishedAt', dr.finished_at)
          ORDER BY dr.started_at DESC, dr.id)
        FROM (SELECT * FROM public.discover_rescore_run x WHERE x.tenant_id = workspace_id
              ORDER BY x.started_at DESC, x.id LIMIT 10) dr
      ), '[]'::jsonb),
      'lastSuccessAt', (SELECT max(dr.finished_at) FROM public.discover_rescore_run dr
        WHERE dr.tenant_id = workspace_id AND dr.status IN ('SUCCEEDED', 'PARTIAL')),
      'matches', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', om.id, 'lastEvaluatedAt', om.last_evaluated_at,
          'stale', public.discover_stale_reasons(workspace_id, om.id)) ORDER BY om.created_at DESC, om.id)
        FROM (SELECT * FROM public.opportunity_match mm WHERE mm.tenant_id = workspace_id
              ORDER BY mm.created_at DESC, mm.id LIMIT 200) om
      ), '[]'::jsonb)
    ));
  END IF;

  IF operation = 'history' THEN
    IF coalesce(payload->>'matchId', '') !~ uuid_re THEN
      RETURN jsonb_build_object('code', 'INVALID_RESCORE');
    END IF;
    v_match := (payload->>'matchId')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.opportunity_match om WHERE om.tenant_id = workspace_id AND om.id = v_match) THEN
      RETURN jsonb_build_object('code', 'MATCH_NOT_FOUND');
    END IF;
    RETURN jsonb_build_object('data', jsonb_build_object('revisions', coalesce((
      SELECT jsonb_agg(jsonb_build_object('revision', r.revision, 'createdAt', r.created_at,
        'actorType', r.actor_type, 'trigger', r.trigger_kind, 'fitScore', r.fit_score,
        'previousFitScore', r.previous_fit_score, 'feasibilityStatus', r.feasibility_status,
        'capacityState', r.capacity_state, 'changeReasons', r.change_reasons, 'inputs', r.score_inputs)
        ORDER BY r.revision DESC)
      FROM (SELECT * FROM public.opportunity_score_revision x
            WHERE x.tenant_id = workspace_id AND x.opportunity_match_id = v_match
            ORDER BY x.revision DESC LIMIT 50) r
    ), '[]'::jsonb)));
  END IF;

  IF operation NOT IN ('set_policy', 'request') THEN
    RETURN jsonb_build_object('code', 'INVALID_RESCORE');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_RESCORE');
  END IF;
  IF operation = 'set_policy' AND actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'RESCORE_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'request' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
    RETURN jsonb_build_object('code', 'RESCORE_WRITE_FORBIDDEN');
  END IF;

  IF operation = 'set_policy' THEN
    IF jsonb_typeof(payload->'enabled') IS DISTINCT FROM 'boolean'
       OR coalesce(payload->>'intervalMinutes', '') !~ '^[0-9]{1,5}$'
       OR coalesce(payload->>'debounceSeconds', '') !~ '^[0-9]{1,4}$'
       OR coalesce(payload->>'maxMatchesPerRun', '') !~ '^[0-9]{1,4}$'
       OR (payload->>'intervalMinutes')::integer NOT BETWEEN 15 AND 10080
       OR (payload->>'debounceSeconds')::integer NOT BETWEEN 30 AND 3600
       OR (payload->>'maxMatchesPerRun')::integer NOT BETWEEN 1 AND 1000 THEN
      RETURN jsonb_build_object('code', 'INVALID_RESCORE');
    END IF;
    INSERT INTO public.discover_rescore_policy (tenant_id, enabled, interval_minutes, debounce_seconds,
      max_matches_per_run, updated_by, updated_at)
    VALUES (workspace_id, (payload->>'enabled')::boolean, (payload->>'intervalMinutes')::integer,
      (payload->>'debounceSeconds')::integer, (payload->>'maxMatchesPerRun')::integer, actor_id,
      statement_timestamp())
    ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled,
      interval_minutes = EXCLUDED.interval_minutes, debounce_seconds = EXCLUDED.debounce_seconds,
      max_matches_per_run = EXCLUDED.max_matches_per_run, updated_by = EXCLUDED.updated_by,
      updated_at = EXCLUDED.updated_at;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'discover.rescore_policy_set', 'discover_rescore_policy',
      workspace_id, audit_request_id);
  ELSE
    INSERT INTO public.discover_rescore_policy (tenant_id, requested_at, updated_by, updated_at)
    VALUES (workspace_id, statement_timestamp(), actor_id, statement_timestamp())
    ON CONFLICT (tenant_id) DO UPDATE SET requested_at = EXCLUDED.requested_at,
      updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'discover.rescore_requested', 'discover_rescore_policy',
      workspace_id, audit_request_id);
  END IF;

  SELECT jsonb_build_object(
      'enabled', rp.enabled, 'intervalMinutes', rp.interval_minutes,
      'debounceSeconds', rp.debounce_seconds, 'maxMatchesPerRun', rp.max_matches_per_run,
      'requestedAt', rp.requested_at, 'updatedAt', rp.updated_at)
    INTO v_policy
  FROM public.discover_rescore_policy rp WHERE rp.tenant_id = workspace_id;
  RETURN jsonb_build_object('data', jsonb_build_object('policy', v_policy));
END $$;

-- 8. Ownership and grants. ----------------------------------------------------

ALTER FUNCTION public.discover_capacity_rank(text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_match_capacity_state(uuid, uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_rescore_run_check(uuid, uuid, bigint) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_revision_explain_fill() OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_revision_mark_evaluated() OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_rescore_due_tenants(integer) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_rescore_claim(uuid, text, text, text, integer) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_rescore_candidates(uuid, uuid, bigint, integer) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_rescore_record(uuid, uuid, bigint, uuid, jsonb) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_rescore_touch(uuid, uuid, bigint, uuid[]) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_rescore_finish(uuid, uuid, bigint, text, integer, integer, integer, text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_rescore(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;

REVOKE ALL ON FUNCTION public.discover_capacity_rank(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.discover_match_capacity_state(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.discover_rescore_run_check(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_rescore_due_tenants(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_rescore_claim(uuid, text, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_rescore_candidates(uuid, uuid, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_rescore_record(uuid, uuid, bigint, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_rescore_touch(uuid, uuid, bigint, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_rescore_finish(uuid, uuid, bigint, text, integer, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_rescore(text, uuid, text, jsonb, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.worker_rescore_due_tenants(integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_rescore_claim(uuid, text, text, text, integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_rescore_candidates(uuid, uuid, bigint, integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_rescore_record(uuid, uuid, bigint, uuid, jsonb) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_rescore_touch(uuid, uuid, bigint, uuid[]) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_rescore_finish(uuid, uuid, bigint, text, integer, integer, integer, text) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.workspace_rescore(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
