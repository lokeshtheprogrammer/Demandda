BEGIN;

-- Phase 3: the AI employee's tools. The worker executes READ and INTERNAL_WRITE
-- tools inside the workspace and records every call as an agent_task. Drafts,
-- analyses and reports become reviewable artifacts. EXTERNAL_EFFECT tools never
-- act on their own: each becomes an approval request bound to a hash of its
-- exact payload, decided by a member with the right role. The worker role gets
-- EXECUTE on guarded functions only; tenants enable tools individually (the
-- existing fail-closed tenant_tool_config).

-- 1. Registry. -----------------------------------------------------------------

ALTER TABLE public.tool_registry
  ADD COLUMN approval_category varchar(24)
    CHECK (approval_category IS NULL OR approval_category IN ('PUBLISH_OFFERING', 'SEND_OUTREACH',
      'FINANCIAL_COMMITMENT', 'EXTERNAL_SYSTEM', 'SHARE_CONFIDENTIAL', 'ACCEPT_CONTRACT')),
  ADD CONSTRAINT tool_registry_approval_check
    CHECK ((risk_class = 'EXTERNAL_EFFECT') = (approval_category IS NOT NULL));

INSERT INTO public.tool_registry (key, risk_class, description, approval_category) VALUES
  ('opportunities.research', 'READ', 'Research discovered demand and its best matches', NULL),
  ('demand.analyze', 'READ', 'Analyse discovered demand by category, industry and geography', NULL),
  ('opportunities.prioritize', 'READ', 'Rank scored opportunities for follow-up', NULL),
  ('opportunities.rescore', 'INTERNAL_WRITE', 'Request a background re-score of opportunities', NULL),
  ('offerings.draft', 'INTERNAL_WRITE', 'Draft an offering for uncovered demand', NULL),
  ('pricing.recommend', 'INTERNAL_WRITE', 'Recommend a price from recorded economics', NULL),
  ('proposals.draft', 'INTERNAL_WRITE', 'Draft a proposal for the top opportunity', NULL),
  ('outreach.draft', 'INTERNAL_WRITE', 'Draft an outreach message for the top opportunity', NULL),
  ('reports.generate', 'INTERNAL_WRITE', 'Generate an internal demand report', NULL),
  ('offerings.publish', 'EXTERNAL_EFFECT', 'Publish a drafted offering', 'PUBLISH_OFFERING'),
  ('outreach.send', 'EXTERNAL_EFFECT', 'Send a drafted outreach message', 'SEND_OUTREACH'),
  ('commitments.make', 'EXTERNAL_EFFECT', 'Make a financial commitment', 'FINANCIAL_COMMITMENT'),
  ('external.update', 'EXTERNAL_EFFECT', 'Change an external system', 'EXTERNAL_SYSTEM'),
  ('data.share', 'EXTERNAL_EFFECT', 'Share confidential business or customer information', 'SHARE_CONFIDENTIAL'),
  ('contracts.accept', 'EXTERNAL_EFFECT', 'Accept a contract or commercial agreement', 'ACCEPT_CONTRACT');

-- 2. Execution log. ------------------------------------------------------------

ALTER TABLE public.agent_task DROP CONSTRAINT agent_task_status_check;
ALTER TABLE public.agent_task ALTER COLUMN status TYPE varchar(20);
ALTER TABLE public.agent_task
  ADD CONSTRAINT agent_task_status_check
    CHECK (status IN ('PLANNED', 'RUNNING', 'DONE', 'FAILED', 'SKIPPED', 'AWAITING_APPROVAL')),
  ADD COLUMN input jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(input) = 'object' AND pg_column_size(input) <= 4096),
  ADD CONSTRAINT agent_task_output_size CHECK (pg_column_size(output) <= 16384);

-- 3. Artifacts. -----------------------------------------------------------------

CREATE TABLE public.agent_artifact (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  agent_run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 50),
  kind varchar(24) NOT NULL CHECK (kind IN ('RESEARCH', 'ANALYSIS', 'PRIORITY_LIST', 'OFFERING_DRAFT',
    'PRICING_RECOMMENDATION', 'PROPOSAL_DRAFT', 'OUTREACH_DRAFT', 'REPORT')),
  title varchar(200) NOT NULL CHECK (length(btrim(title)) >= 1),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object' AND pg_column_size(content) <= 32768),
  status varchar(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'DISCARDED', 'APPLIED')),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_run_id) REFERENCES public.agent_run (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'DRAFT') = (decided_at IS NULL))
);
CREATE INDEX agent_artifact_tenant_created_idx ON public.agent_artifact (tenant_id, created_at);

-- 4. Approvals. -----------------------------------------------------------------

CREATE TABLE public.tool_approval_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  agent_run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 50),
  tool_key varchar(64) NOT NULL REFERENCES public.tool_registry(key) ON DELETE RESTRICT,
  category varchar(24) NOT NULL CHECK (category IN ('PUBLISH_OFFERING', 'SEND_OUTREACH',
    'FINANCIAL_COMMITMENT', 'EXTERNAL_SYSTEM', 'SHARE_CONFIDENTIAL', 'ACCEPT_CONTRACT')),
  artifact_id uuid,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) <= 16384),
  payload_hash char(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  status varchar(20) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXECUTED', 'EXECUTION_FAILED', 'MANUAL_ACTION')),
  reason varchar(500),
  decided_by uuid,
  decided_at timestamptz,
  executed_at timestamptz,
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object' AND pg_column_size(result) <= 4096)),
  requested_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, agent_run_id, ordinal),
  FOREIGN KEY (tenant_id, agent_run_id) REFERENCES public.agent_run (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, artifact_id) REFERENCES public.agent_artifact (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, decided_by) REFERENCES public.tenant_member (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'PENDING') = (decided_at IS NULL)),
  CHECK ((status IN ('EXECUTED', 'EXECUTION_FAILED', 'MANUAL_ACTION')) = (executed_at IS NOT NULL))
);
CREATE INDEX tool_approval_request_tenant_status_idx ON public.tool_approval_request (tenant_id, status, requested_at);

-- A request's content is fixed at creation; it may only move forward:
-- PENDING -> APPROVED | REJECTED, then APPROVED -> EXECUTED | EXECUTION_FAILED | MANUAL_ACTION.
CREATE FUNCTION public.tool_approval_transition_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'approval requests are append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.agent_run_id <> OLD.agent_run_id
     OR NEW.ordinal <> OLD.ordinal OR NEW.tool_key <> OLD.tool_key OR NEW.category <> OLD.category
     OR NEW.artifact_id IS DISTINCT FROM OLD.artifact_id OR NEW.payload <> OLD.payload
     OR NEW.payload_hash <> OLD.payload_hash OR NEW.requested_at <> OLD.requested_at
     OR NOT (
       (OLD.status = 'PENDING' AND NEW.status IN ('APPROVED', 'REJECTED'))
       OR (OLD.status = 'APPROVED' AND NEW.status IN ('EXECUTED', 'EXECUTION_FAILED', 'MANUAL_ACTION')
           AND NEW.decided_by = OLD.decided_by AND NEW.decided_at = OLD.decided_at)
     ) THEN
    RAISE EXCEPTION 'approval request transition is not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tool_approval_request_transition
  BEFORE UPDATE OR DELETE ON public.tool_approval_request
  FOR EACH ROW EXECUTE FUNCTION public.tool_approval_transition_guard();

-- 5. Row-level security, grants and audit. ------------------------------------------

ALTER TABLE public.agent_artifact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_artifact FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_approval_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_approval_request FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_artifact FROM PUBLIC;
REVOKE ALL ON public.tool_approval_request FROM PUBLIC;
GRANT SELECT, INSERT ON public.agent_artifact TO demandda_workspace_guard;
GRANT UPDATE (status, decided_by, decided_at) ON public.agent_artifact TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.tool_approval_request TO demandda_workspace_guard;
GRANT UPDATE (status, reason, decided_by, decided_at, executed_at, result) ON public.tool_approval_request TO demandda_workspace_guard;
CREATE POLICY agent_artifact_guard ON public.agent_artifact TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY tool_approval_request_guard ON public.tool_approval_request TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_agent_tool_worker_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM' AND actor_id IS NULL
    AND ((object_type = 'agent_task' AND action = 'ai.tool_executed')
      OR (object_type = 'tool_approval_request' AND action = 'ai.approval_requested'))
  );
CREATE POLICY audit_event_agent_tool_member_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND ((object_type = 'tool_approval_request' AND action IN ('ai.approval_decided', 'ai.approval_executed'))
      OR (object_type = 'agent_artifact' AND action = 'ai.artifact_discarded'))
  );

-- 6. Worker functions. -------------------------------------------------------------

-- Everything the tools need, read once per run under the tenant and the run's fence.
CREATE FUNCTION public.worker_agent_context(p_tenant_id uuid, p_run_id uuid, p_fence bigint)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_run record;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_run_gate(p_tenant_id, p_run_id, p_fence);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  SELECT r.goal_id, r.requested_tool_keys INTO v_run FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id;

  RETURN jsonb_build_object('data', jsonb_build_object(
    'goal', (SELECT jsonb_build_object('title', g.title, 'objective', g.objective)
             FROM public.goal g WHERE g.tenant_id = p_tenant_id AND g.id = v_run.goal_id),
    'workspace', (SELECT jsonb_build_object('name', t.name, 'currency', t.reporting_currency)
                  FROM public.tenant t WHERE t.id = p_tenant_id),
    'tools', coalesce((
      SELECT jsonb_agg(jsonb_build_object('ordinal', req.ord, 'key', req.key,
        'riskClass', tr.risk_class, 'approvalCategory', tr.approval_category,
        'enabled', coalesce(c.enabled, false)) ORDER BY req.ord)
      FROM jsonb_array_elements_text(v_run.requested_tool_keys) WITH ORDINALITY AS req(key, ord)
      LEFT JOIN public.tool_registry tr ON tr.key = req.key
      LEFT JOIN public.tenant_tool_config c ON c.tenant_id = p_tenant_id AND c.tool_key = req.key
    ), '[]'::jsonb),
    'offerings', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'category', o.category,
        'description', coalesce(o.description, ''), 'isActive', o.is_active, 'currency', o.currency,
        'priceMinMicro', o.base_price_min_micro::text, 'priceMaxMicro', o.base_price_max_micro::text)
        ORDER BY o.name, o.id)
      FROM (SELECT * FROM public.business_offering x WHERE x.tenant_id = p_tenant_id ORDER BY x.name, x.id LIMIT 100) o
    ), '[]'::jsonb),
    'economics', (
      SELECT jsonb_build_object('currency', e.currency, 'unitCostMicro', e.unit_cost_micro::text,
        'fixedCostMicro', e.fixed_cost_micro::text, 'targetMarginBps', e.target_margin_bps)
      FROM public.business_economics e
      WHERE e.tenant_id = p_tenant_id AND e.superseded_at IS NULL
        AND (e.valid_until IS NULL OR e.valid_until > statement_timestamp())
      ORDER BY e.valid_from DESC, e.id LIMIT 1),
    'discovered', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.id, 'title', d.title, 'excerpt', d.excerpt, 'url', d.source_url,
        'publishedAt', d.published_at, 'demandCategory', d.demand_category, 'industry', d.industry,
        'geography', d.geography, 'confidenceBps', d.confidence_bps, 'matches', d.matches)
        ORDER BY d.confidence_bps DESC, d.id)
      FROM (SELECT * FROM public.discovered_signal x WHERE x.tenant_id = p_tenant_id AND x.status = 'NEW'
            ORDER BY x.confidence_bps DESC, x.id LIMIT 50) d
    ), '[]'::jsonb),
    'opportunities', coalesce((
      SELECT jsonb_agg(jsonb_build_object('matchId', m.id, 'signalTitle', s.title,
        'targetKind', CASE WHEN m.offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
        'targetId', coalesce(m.offering_id, m.capability_id),
        'targetName', coalesce(o.name, c.name), 'fitScore', m.fit_score, 'feasibility', m.feasibility_status,
        'observedAt', s.observed_at,
        'lastDecision', (SELECT d.action FROM public.opportunity_decision d
          WHERE d.tenant_id = p_tenant_id AND d.opportunity_match_id = m.id
          ORDER BY d.created_at DESC, d.id DESC LIMIT 1))
        ORDER BY m.created_at DESC, m.id)
      FROM (SELECT * FROM public.opportunity_match x WHERE x.tenant_id = p_tenant_id
            ORDER BY x.created_at DESC, x.id LIMIT 100) m
      JOIN public.demand_signal s ON s.tenant_id = m.tenant_id AND s.id = m.demand_signal_id
      LEFT JOIN public.business_offering o ON o.tenant_id = m.tenant_id AND o.id = m.offering_id
      LEFT JOIN public.business_capability c ON c.tenant_id = m.tenant_id AND c.id = m.capability_id
    ), '[]'::jsonb)
  ));
END $$;

-- Records one tool call: the task row, plus its artifact, its approval request,
-- or its in-workspace effect. The tool must be the one requested at this
-- ordinal and still enabled for the tenant (fail closed).
CREATE FUNCTION public.worker_agent_record_task(p_tenant_id uuid, p_run_id uuid, p_fence bigint,
  p_ordinal integer, p_tool_key text, p_status text, p_input jsonb, p_output jsonb,
  p_artifact jsonb, p_approval jsonb, p_effect text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_requested text;
  v_risk text;
  v_category text;
  v_enabled boolean;
  v_task uuid;
  v_artifact uuid;
  v_approval uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_fence IS NULL OR p_ordinal IS NULL
     OR p_status NOT IN ('DONE', 'SKIPPED', 'FAILED', 'AWAITING_APPROVAL')
     OR jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR jsonb_typeof(p_output) IS DISTINCT FROM 'object'
     OR (p_effect IS NOT NULL AND p_effect <> 'REQUEST_RESCORE')
     OR ((p_status = 'AWAITING_APPROVAL') <> (p_approval IS NOT NULL)) THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  v_gate := public.worker_run_gate(p_tenant_id, p_run_id, p_fence);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT r.requested_tool_keys ->> (p_ordinal - 1) INTO v_requested FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id;
  IF v_requested IS DISTINCT FROM p_tool_key THEN
    RETURN jsonb_build_object('code', 'TOOL_NOT_REQUESTED');
  END IF;
  SELECT tr.risk_class, tr.approval_category, coalesce(c.enabled, false)
    INTO v_risk, v_category, v_enabled
  FROM public.tool_registry tr
  LEFT JOIN public.tenant_tool_config c ON c.tenant_id = p_tenant_id AND c.tool_key = tr.key
  WHERE tr.key = p_tool_key;
  IF NOT FOUND OR NOT v_enabled THEN
    RETURN jsonb_build_object('code', 'TOOL_NOT_AUTHORIZED');
  END IF;
  IF p_approval IS NOT NULL AND (v_risk <> 'EXTERNAL_EFFECT' OR p_approval->>'category' IS DISTINCT FROM v_category
     OR jsonb_typeof(p_approval->'payload') IS DISTINCT FROM 'object'
     OR coalesce(p_approval->>'payloadHash', '') !~ '^[0-9a-f]{64}$') THEN
    RETURN jsonb_build_object('code', 'INVALID_APPROVAL');
  END IF;
  -- An external-effect tool may only ever request approval, never report DONE.
  IF v_risk = 'EXTERNAL_EFFECT' AND p_status = 'DONE' THEN
    RETURN jsonb_build_object('code', 'APPROVAL_REQUIRED');
  END IF;
  IF p_effect IS NOT NULL AND v_risk = 'READ' THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;
  IF p_artifact IS NOT NULL AND v_risk = 'EXTERNAL_EFFECT' THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  BEGIN
    INSERT INTO public.agent_task (tenant_id, agent_run_id, ordinal, tool_key, status, input, output)
    VALUES (p_tenant_id, p_run_id, p_ordinal, p_tool_key, p_status, p_input, p_output)
    RETURNING id INTO v_task;

    IF p_artifact IS NOT NULL THEN
      INSERT INTO public.agent_artifact (tenant_id, agent_run_id, ordinal, kind, title, content)
      VALUES (p_tenant_id, p_run_id, p_ordinal, p_artifact->>'kind', left(btrim(p_artifact->>'title'), 200),
        p_artifact->'content')
      RETURNING id INTO v_artifact;
    END IF;

    IF p_approval IS NOT NULL THEN
      INSERT INTO public.tool_approval_request (tenant_id, agent_run_id, ordinal, tool_key, category,
        artifact_id, payload, payload_hash)
      VALUES (p_tenant_id, p_run_id, p_ordinal, p_tool_key, v_category,
        nullif(p_approval->>'artifactId', '')::uuid, p_approval->'payload', p_approval->>'payloadHash')
      RETURNING id INTO v_approval;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (p_tenant_id, 'SYSTEM', NULL, 'ai.approval_requested', 'tool_approval_request', v_approval,
        'approval-' || v_approval::text);
    END IF;

    IF p_effect = 'REQUEST_RESCORE' THEN
      INSERT INTO public.discover_rescore_policy (tenant_id, requested_at, updated_at)
      VALUES (p_tenant_id, statement_timestamp(), statement_timestamp())
      ON CONFLICT (tenant_id) DO UPDATE SET requested_at = EXCLUDED.requested_at, updated_at = EXCLUDED.updated_at;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'TASK_EXISTS');
    WHEN check_violation OR not_null_violation OR invalid_text_representation OR foreign_key_violation THEN
      RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'ai.tool_executed', 'agent_task', v_task, 'tool-' || v_task::text);
  RETURN jsonb_build_object('data', jsonb_build_object('taskId', v_task, 'artifactId', v_artifact,
    'approvalId', v_approval));
END $$;

-- Settles one RUNNING run. A run that requested tools may succeed only once every
-- requested tool has a recorded outcome (done, skipped or awaiting approval). A
-- failed run marks each tool that never ran as FAILED with TOOL_NOT_RUN. The
-- unused part of the reservation is released exactly once.
CREATE OR REPLACE FUNCTION public.worker_agent_finish(p_tenant_id uuid, p_run_id uuid, p_expected_fence bigint,
  p_status text, p_actual_micro bigint)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_gate jsonb;
  v_status text;
  v_fence bigint;
  v_reserved bigint;
  v_period date;
  v_tool_keys jsonb;
  v_tools integer;
  v_recorded integer;
  v_failed integer := 0;
  v_released bigint;
BEGIN
  IF p_tenant_id IS NULL OR p_run_id IS NULL OR p_expected_fence IS NULL OR p_expected_fence < 0
     OR p_status NOT IN ('SUCCEEDED', 'FAILED') OR p_actual_micro IS NULL OR p_actual_micro < 0 THEN
    RETURN jsonb_build_object('code', 'INVALID_WORKER');
  END IF;

  v_gate := public.worker_tenant_gate(p_tenant_id);
  IF v_gate ? 'code' THEN
    RETURN v_gate;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT r.status::text, r.fence_token, r.reserved_micro, r.period_start, r.requested_tool_keys
    INTO v_status, v_fence, v_reserved, v_period, v_tool_keys
  FROM public.agent_run r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_run_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'RUN_NOT_FOUND');
  END IF;
  IF v_fence <> p_expected_fence THEN
    RETURN jsonb_build_object('code', 'FENCE_REJECTED');
  END IF;
  IF NOT public.ai_may_transition(v_status, p_status) THEN
    RETURN jsonb_build_object('code', 'RUN_STATE_INVALID');
  END IF;
  v_tools := jsonb_array_length(v_tool_keys);
  SELECT count(*) INTO v_recorded FROM public.agent_task t
  WHERE t.tenant_id = p_tenant_id AND t.agent_run_id = p_run_id
    AND t.status IN ('DONE', 'SKIPPED', 'AWAITING_APPROVAL');
  IF p_status = 'SUCCEEDED' AND v_recorded < v_tools THEN
    RETURN jsonb_build_object('code', 'TOOL_EXECUTION_REQUIRED');
  END IF;
  IF p_actual_micro > v_reserved THEN
    RETURN jsonb_build_object('code', 'ACTUAL_EXCEEDS_RESERVATION');
  END IF;

  UPDATE public.agent_run SET status = p_status, actual_micro = p_actual_micro,
      fence_token = fence_token + 1, updated_at = statement_timestamp()
    WHERE tenant_id = p_tenant_id AND id = p_run_id;

  IF p_status = 'FAILED' AND v_tools > 0 THEN
    INSERT INTO public.agent_task (tenant_id, agent_run_id, ordinal, tool_key, status, output)
    SELECT p_tenant_id, p_run_id, t.ord::integer, t.key, 'FAILED', jsonb_build_object('reason', 'TOOL_NOT_RUN')
    FROM jsonb_array_elements_text(v_tool_keys) WITH ORDINALITY AS t(key, ord)
    WHERE NOT EXISTS (SELECT 1 FROM public.agent_task x
      WHERE x.tenant_id = p_tenant_id AND x.agent_run_id = p_run_id AND x.ordinal = t.ord::integer);
    GET DIAGNOSTICS v_failed = ROW_COUNT;
  END IF;

  v_released := v_reserved - p_actual_micro;
  IF v_released > 0 THEN
    INSERT INTO public.budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id)
    VALUES (p_tenant_id, v_period, (v_period + interval '1 month')::date, 'RELEASE', v_released, p_run_id);
  END IF;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (p_tenant_id, 'SYSTEM', NULL, 'ai.worker_run_finished', 'agent_run', p_run_id, 'worker-finish-' || p_run_id::text);

  RETURN jsonb_build_object('data', jsonb_build_object(
    'runId', p_run_id, 'status', p_status, 'actualMicro', p_actual_micro::text,
    'releasedMicro', v_released::text, 'failedTasks', v_failed));
END $$;

-- 7. Member function: tools, artifacts, approvals and decisions. ---------------------

CREATE FUNCTION public.workspace_agent(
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
  v_request record;
  v_result jsonb;
  -- The parameter shares its name with tool_approval_request.payload.
  v_in jsonb := payload;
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

  IF operation = 'overview' THEN
    RETURN jsonb_build_object('data', jsonb_build_object(
      'tools', coalesce((
        SELECT jsonb_agg(jsonb_build_object('key', tr.key, 'riskClass', tr.risk_class,
          'approvalCategory', tr.approval_category, 'description', tr.description,
          'enabled', coalesce(c.enabled, false)) ORDER BY tr.risk_class, tr.key)
        FROM public.tool_registry tr
        LEFT JOIN public.tenant_tool_config c ON c.tenant_id = workspace_id AND c.tool_key = tr.key
      ), '[]'::jsonb),
      'artifacts', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'runId', a.agent_run_id, 'ordinal', a.ordinal,
          'kind', a.kind, 'title', a.title, 'content', a.content, 'status', a.status, 'createdAt', a.created_at)
          ORDER BY a.created_at DESC, a.id)
        FROM (SELECT * FROM public.agent_artifact x WHERE x.tenant_id = workspace_id
              ORDER BY x.created_at DESC, x.id LIMIT 50) a
      ), '[]'::jsonb),
      'approvals', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', r.id, 'runId', r.agent_run_id, 'toolKey', r.tool_key,
          'category', r.category, 'artifactId', r.artifact_id, 'payload', r.payload, 'payloadHash', r.payload_hash,
          'status', r.status, 'reason', r.reason, 'decidedAt', r.decided_at, 'executedAt', r.executed_at,
          'result', r.result, 'requestedAt', r.requested_at)
          ORDER BY (r.status = 'PENDING') DESC, r.requested_at DESC, r.id)
        FROM (SELECT * FROM public.tool_approval_request x WHERE x.tenant_id = workspace_id
              ORDER BY x.requested_at DESC, x.id LIMIT 50) r
      ), '[]'::jsonb),
      'role', actor_role
    ));
  END IF;

  IF operation = 'approval' THEN
    IF coalesce(v_in->>'approvalId', '') !~ uuid_re THEN
      RETURN jsonb_build_object('code', 'INVALID_AGENT');
    END IF;
    SELECT jsonb_build_object('id', r.id, 'toolKey', r.tool_key, 'category', r.category,
        'artifactId', r.artifact_id, 'payload', r.payload, 'payloadHash', r.payload_hash, 'status', r.status)
      INTO v_result
    FROM public.tool_approval_request r WHERE r.tenant_id = workspace_id AND r.id = (v_in->>'approvalId')::uuid;
    IF v_result IS NULL THEN
      RETURN jsonb_build_object('code', 'APPROVAL_NOT_FOUND');
    END IF;
    RETURN jsonb_build_object('data', v_result);
  END IF;

  IF operation NOT IN ('decide', 'record_execution', 'discard_artifact') THEN
    RETURN jsonb_build_object('code', 'INVALID_AGENT');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_AGENT');
  END IF;
  IF actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'AGENT_WRITE_FORBIDDEN');
  END IF;

  IF operation = 'discard_artifact' THEN
    IF coalesce(v_in->>'artifactId', '') !~ uuid_re THEN
      RETURN jsonb_build_object('code', 'INVALID_AGENT');
    END IF;
    v_id := (v_in->>'artifactId')::uuid;
    UPDATE public.agent_artifact SET status = 'DISCARDED', decided_by = actor_id, decided_at = statement_timestamp()
    WHERE tenant_id = workspace_id AND id = v_id AND status = 'DRAFT';
    IF NOT FOUND THEN
      RETURN jsonb_build_object('code', 'ARTIFACT_NOT_FOUND');
    END IF;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'ai.artifact_discarded', 'agent_artifact', v_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'status', 'DISCARDED'));
  END IF;

  IF coalesce(v_in->>'approvalId', '') !~ uuid_re THEN
    RETURN jsonb_build_object('code', 'INVALID_AGENT');
  END IF;
  v_id := (v_in->>'approvalId')::uuid;
  SELECT r.* INTO v_request FROM public.tool_approval_request r
  WHERE r.tenant_id = workspace_id AND r.id = v_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'APPROVAL_NOT_FOUND');
  END IF;

  IF operation = 'decide' THEN
    IF v_in->>'decision' NOT IN ('APPROVE', 'REJECT')
       OR coalesce(v_in->>'expectedHash', '') !~ '^[0-9a-f]{64}$'
       OR (v_in->>'reason' IS NOT NULL AND length(v_in->>'reason') > 500) THEN
      RETURN jsonb_build_object('code', 'INVALID_AGENT');
    END IF;
    IF v_request.status <> 'PENDING' THEN
      RETURN jsonb_build_object('code', 'APPROVAL_NOT_PENDING');
    END IF;
    -- The decision is valid only for the exact payload the member reviewed.
    IF v_request.payload_hash <> v_in->>'expectedHash' THEN
      RETURN jsonb_build_object('code', 'APPROVAL_HASH_MISMATCH');
    END IF;
    -- Money and contracts need the workspace owner.
    IF v_request.category IN ('FINANCIAL_COMMITMENT', 'ACCEPT_CONTRACT') AND actor_role <> 'OWNER' THEN
      RETURN jsonb_build_object('code', 'OWNER_APPROVAL_REQUIRED');
    END IF;
    UPDATE public.tool_approval_request
    SET status = CASE WHEN v_in->>'decision' = 'APPROVE' THEN 'APPROVED' ELSE 'REJECTED' END,
        reason = nullif(btrim(coalesce(v_in->>'reason', '')), ''),
        decided_by = actor_id, decided_at = statement_timestamp()
    WHERE tenant_id = workspace_id AND id = v_id;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'ai.approval_decided', 'tool_approval_request', v_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', v_id,
      'status', CASE WHEN v_in->>'decision' = 'APPROVE' THEN 'APPROVED' ELSE 'REJECTED' END,
      'category', v_request.category, 'payload', v_request.payload, 'payloadHash', v_request.payload_hash,
      'artifactId', v_request.artifact_id));
  END IF;

  -- record_execution: the API reports what happened after an approval.
  IF v_in->>'outcome' NOT IN ('EXECUTED', 'EXECUTION_FAILED', 'MANUAL_ACTION')
     OR (v_in->'result' IS NOT NULL AND jsonb_typeof(v_in->'result') <> 'object') THEN
    RETURN jsonb_build_object('code', 'INVALID_AGENT');
  END IF;
  IF v_request.status <> 'APPROVED' THEN
    RETURN jsonb_build_object('code', 'APPROVAL_NOT_APPROVED');
  END IF;
  UPDATE public.tool_approval_request SET status = v_in->>'outcome', executed_at = statement_timestamp(),
    result = coalesce(v_in->'result', '{}'::jsonb)
  WHERE tenant_id = workspace_id AND id = v_id;
  IF v_in->>'outcome' = 'EXECUTED' AND v_request.artifact_id IS NOT NULL THEN
    UPDATE public.agent_artifact SET status = 'APPLIED', decided_by = actor_id, decided_at = statement_timestamp()
    WHERE tenant_id = workspace_id AND id = v_request.artifact_id AND status = 'DRAFT';
  END IF;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (workspace_id, 'MEMBER', actor_id, 'ai.approval_executed', 'tool_approval_request', v_id, audit_request_id);
  RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'status', v_in->>'outcome'));
END $$;

-- 8. Ownership and grants. ----------------------------------------------------------------

ALTER FUNCTION public.tool_approval_transition_guard() OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_agent_context(uuid, uuid, bigint) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.worker_agent_record_task(uuid, uuid, bigint, integer, text, text, jsonb, jsonb, jsonb, jsonb, text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.workspace_agent(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;

REVOKE ALL ON FUNCTION public.worker_agent_context(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.worker_agent_record_task(uuid, uuid, bigint, integer, text, text, jsonb, jsonb, jsonb, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_agent(text, uuid, text, jsonb, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.worker_agent_context(uuid, uuid, bigint) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.worker_agent_record_task(uuid, uuid, bigint, integer, text, text, jsonb, jsonb, jsonb, jsonb, text) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.workspace_agent(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
