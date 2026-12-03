BEGIN;

-- S4 AI employee data layer. Goals, tool authorization, bounded runs with fence
-- tokens, tasks, tenant-local monthly UTC budgets with atomic reservation and
-- reconciliation, budget alerts, and recurring schedules. Every write goes through
-- the guarded workspace_ai function. Budget entries are append-only; a run's
-- reservation is released exactly once, when it reaches a terminal state.

CREATE TABLE public.tool_registry (
  key varchar(64) PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.]{2,63}$'),
  risk_class varchar(24) NOT NULL CHECK (risk_class IN ('READ', 'INTERNAL_WRITE', 'EXTERNAL_EFFECT')),
  description varchar(200) NOT NULL CHECK (length(btrim(description)) > 0)
);
INSERT INTO public.tool_registry (key, risk_class, description) VALUES
  ('knowledge.search', 'READ', 'Search workspace knowledge passages'),
  ('signals.list', 'READ', 'List demand signals and matches'),
  ('drafts.create', 'INTERNAL_WRITE', 'Create an internal draft for review');

CREATE TABLE public.goal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  title varchar(200) NOT NULL CHECK (length(btrim(title)) >= 3),
  objective varchar(2000) NOT NULL DEFAULT '' CHECK (length(objective) <= 2000),
  status varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.tenant_tool_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  tool_key varchar(64) NOT NULL REFERENCES public.tool_registry(key) ON DELETE RESTRICT,
  enabled boolean NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, tool_key)
);

CREATE TABLE public.budget_policy (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version >= 1),
  period_kind varchar(8) NOT NULL DEFAULT 'MONTHLY' CHECK (period_kind = 'MONTHLY'),
  limit_micro bigint NOT NULL CHECK (limit_micro >= 0 AND limit_micro <= 1000000000000000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, version)
);

CREATE TABLE public.agent_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  goal_id uuid NOT NULL,
  status varchar(20) NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'BUDGET_EXCEEDED')),
  requested_tool_keys jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(requested_tool_keys) = 'array' AND jsonb_array_length(requested_tool_keys) <= 20),
  max_steps integer NOT NULL CHECK (max_steps BETWEEN 1 AND 50),
  reserved_micro bigint NOT NULL CHECK (reserved_micro >= 0),
  actual_micro bigint CHECK (actual_micro IS NULL OR actual_micro >= 0),
  period_start date NOT NULL,
  fence_token bigint NOT NULL DEFAULT 0 CHECK (fence_token >= 0),
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, goal_id) REFERENCES public.goal (tenant_id, id) ON DELETE RESTRICT,
  CHECK (actual_micro IS NULL OR actual_micro <= reserved_micro),
  -- Terminal runs record their actual cost; active runs have none yet.
  CHECK ((status IN ('QUEUED', 'RUNNING')) = (actual_micro IS NULL))
);
CREATE INDEX agent_run_tenant_id_goal_idx ON public.agent_run (tenant_id, goal_id);
CREATE INDEX agent_run_tenant_id_created_idx ON public.agent_run (tenant_id, created_at);

CREATE TABLE public.agent_task (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  agent_run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 1 AND ordinal <= 50),
  tool_key varchar(64) NOT NULL REFERENCES public.tool_registry(key) ON DELETE RESTRICT,
  status varchar(16) NOT NULL CHECK (status IN ('PLANNED', 'RUNNING', 'DONE', 'FAILED')),
  output jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(output) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, agent_run_id, ordinal),
  FOREIGN KEY (tenant_id, agent_run_id) REFERENCES public.agent_run (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.budget_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  period_start date NOT NULL,
  period_end date NOT NULL,
  entry_kind varchar(8) NOT NULL CHECK (entry_kind IN ('RESERVE', 'RELEASE')),
  amount_micro bigint NOT NULL CHECK (amount_micro > 0),
  agent_run_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (period_end > period_start),
  FOREIGN KEY (tenant_id, agent_run_id) REFERENCES public.agent_run (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX budget_ledger_tenant_id_period_idx ON public.budget_ledger (tenant_id, period_start);

CREATE TABLE public.budget_alert (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  period_start date NOT NULL,
  threshold_bps integer NOT NULL CHECK (threshold_bps IN (8000, 9500, 10000)),
  committed_micro bigint NOT NULL CHECK (committed_micro >= 0),
  limit_micro bigint NOT NULL CHECK (limit_micro >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, period_start, threshold_bps)
);

CREATE TABLE public.recurring_schedule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  goal_id uuid NOT NULL,
  cadence varchar(8) NOT NULL CHECK (cadence IN ('DAILY', 'WEEKLY')),
  next_run_at timestamptz NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  fence_token bigint NOT NULL DEFAULT 0 CHECK (fence_token >= 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, goal_id) REFERENCES public.goal (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX recurring_schedule_tenant_id_next_run_at_idx ON public.recurring_schedule (tenant_id, next_run_at);

-- Budget entries and alerts are append-only, even for the table owner.
CREATE FUNCTION public.reject_ai_history_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'AI budget history is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
REVOKE EXECUTE ON FUNCTION public.reject_ai_history_mutation() FROM PUBLIC;

CREATE TRIGGER budget_ledger_append_only
  BEFORE UPDATE OR DELETE ON public.budget_ledger
  FOR EACH ROW EXECUTE FUNCTION public.reject_ai_history_mutation();
CREATE TRIGGER budget_ledger_no_truncate
  BEFORE TRUNCATE ON public.budget_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_ai_history_mutation();
CREATE TRIGGER budget_alert_append_only
  BEFORE UPDATE OR DELETE ON public.budget_alert
  FOR EACH ROW EXECUTE FUNCTION public.reject_ai_history_mutation();
CREATE TRIGGER budget_alert_no_truncate
  BEFORE TRUNCATE ON public.budget_alert
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_ai_history_mutation();

-- Mirrors mayTransitionRun in @demandda/domain (packages/domain/src/ai-runs.ts).
CREATE FUNCTION public.ai_may_transition(from_status text, to_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT CASE from_status
    WHEN 'QUEUED' THEN to_status IN ('RUNNING', 'CANCELLED', 'BUDGET_EXCEEDED')
    WHEN 'RUNNING' THEN to_status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'BUDGET_EXCEEDED')
    ELSE false
  END
$$;
REVOKE EXECUTE ON FUNCTION public.ai_may_transition(text, text) FROM PUBLIC;

ALTER TABLE public.goal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.goal FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_tool_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_tool_config FORCE ROW LEVEL SECURITY;
ALTER TABLE public.budget_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.budget_policy FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agent_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_run FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agent_task ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_task FORCE ROW LEVEL SECURITY;
ALTER TABLE public.budget_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.budget_ledger FORCE ROW LEVEL SECURITY;
ALTER TABLE public.budget_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.budget_alert FORCE ROW LEVEL SECURITY;
ALTER TABLE public.recurring_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recurring_schedule FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.tool_registry, public.goal, public.tenant_tool_config, public.budget_policy,
  public.agent_run, public.agent_task, public.budget_ledger, public.budget_alert,
  public.recurring_schedule FROM PUBLIC;
GRANT SELECT ON public.tool_registry TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.goal, public.budget_policy, public.agent_task,
  public.budget_ledger, public.budget_alert, public.agent_run, public.recurring_schedule,
  public.tenant_tool_config TO demandda_workspace_guard;
GRANT UPDATE (title, objective, status, revision, updated_at) ON public.goal TO demandda_workspace_guard;
GRANT UPDATE (enabled, updated_by, updated_at) ON public.tenant_tool_config TO demandda_workspace_guard;
GRANT UPDATE (status, actual_micro, fence_token, updated_at) ON public.agent_run TO demandda_workspace_guard;
GRANT UPDATE (enabled, next_run_at, updated_at) ON public.recurring_schedule TO demandda_workspace_guard;

CREATE POLICY goal_guard ON public.goal TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY tenant_tool_config_guard ON public.tenant_tool_config TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY budget_policy_guard ON public.budget_policy TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY agent_run_guard ON public.agent_run TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY agent_task_guard ON public.agent_task TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY budget_ledger_guard ON public.budget_ledger TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY budget_alert_guard ON public.budget_alert TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY recurring_schedule_guard ON public.recurring_schedule TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_ai_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action IN ('ai.goal_created', 'ai.goal_archived') AND object_type = 'goal')
      OR (action = 'ai.budget_policy_set' AND object_type = 'budget_policy')
      OR (action = 'ai.tool_config_set' AND object_type = 'tenant_tool_config')
      OR (action IN ('ai.run_admitted', 'ai.run_budget_exceeded', 'ai.run_started', 'ai.run_finished') AND object_type = 'agent_run')
      OR (action IN ('ai.schedule_created', 'ai.schedule_updated') AND object_type = 'recurring_schedule')
    )
  );

CREATE FUNCTION public.workspace_ai(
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
  digits_re text := '^[0-9]{1,16}$';
  target_id uuid;
  new_id uuid;
  new_run_id uuid;
  policy_limit bigint;
  policy_version integer;
  committed_micro bigint;
  remaining_micro bigint;
  requested_micro bigint;
  run_status text;
  run_reserved bigint;
  run_period date;
  run_fence bigint;
  current_period date := (date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC'))::date;
  period_end_date date;
  goals_json jsonb;
  runs_json jsonb;
  schedules_json jsonb;
  tools_json jsonb;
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

  IF operation NOT IN ('list', 'create_goal', 'archive_goal', 'set_budget_policy', 'set_tool_enabled',
    'admit_run', 'start_run', 'finish_run', 'create_schedule', 'set_schedule_enabled') THEN
    RETURN jsonb_build_object('code', 'INVALID_AI');
  END IF;
  IF operation <> 'list' AND (audit_request_id IS NULL OR audit_request_id = '') THEN
    RETURN jsonb_build_object('code', 'INVALID_AI');
  END IF;

  BEGIN
    IF operation <> 'list' THEN
      PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'WORKSPACE_SUSPENDED';
      END IF;
    END IF;

    -- Re-read the role under the tenant lock so revoked memberships cannot write.
    SELECT m.role INTO actor_role FROM public.tenant_member m
    WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'WORKSPACE_NOT_FOUND';
    END IF;
    IF operation <> 'list' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
      RAISE EXCEPTION 'AI_WRITE_FORBIDDEN';
    END IF;
    IF operation IN ('set_budget_policy', 'set_tool_enabled') AND actor_role NOT IN ('OWNER', 'ADMIN') THEN
      RAISE EXCEPTION 'AI_WRITE_FORBIDDEN';
    END IF;

    IF operation = 'list' THEN
      SELECT bp.limit_micro INTO policy_limit FROM public.budget_policy bp
        WHERE bp.tenant_id = workspace_id ORDER BY bp.version DESC LIMIT 1;
      SELECT coalesce(sum(CASE WHEN l.entry_kind = 'RESERVE' THEN l.amount_micro ELSE -l.amount_micro END), 0)
        INTO committed_micro
        FROM public.budget_ledger l
        WHERE l.tenant_id = workspace_id AND l.period_start = current_period;

      SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'title', g.title, 'objective', g.objective,
          'status', g.status, 'revision', g.revision, 'updatedAt', g.updated_at)
          ORDER BY g.updated_at DESC, g.id), '[]'::jsonb)
        INTO goals_json
        FROM (SELECT * FROM public.goal gg WHERE gg.tenant_id = workspace_id
          ORDER BY gg.updated_at DESC, gg.id LIMIT 100) g;

      SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'goalId', r.goal_id, 'status', r.status,
          'maxSteps', r.max_steps, 'reservedMicro', r.reserved_micro::text, 'actualMicro', r.actual_micro::text,
          'fenceToken', r.fence_token, 'createdAt', r.created_at)
          ORDER BY r.created_at DESC, r.id), '[]'::jsonb)
        INTO runs_json
        FROM (SELECT * FROM public.agent_run ar WHERE ar.tenant_id = workspace_id
          ORDER BY ar.created_at DESC, ar.id LIMIT 50) r;

      SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'goalId', s.goal_id, 'cadence', s.cadence,
          'nextRunAt', s.next_run_at, 'enabled', s.enabled, 'fenceToken', s.fence_token)
          ORDER BY s.next_run_at, s.id), '[]'::jsonb)
        INTO schedules_json
        FROM (SELECT * FROM public.recurring_schedule rs WHERE rs.tenant_id = workspace_id
          ORDER BY rs.next_run_at, rs.id LIMIT 50) s;

      SELECT coalesce(jsonb_agg(jsonb_build_object('key', t.key, 'riskClass', t.risk_class,
          'description', t.description, 'enabled', coalesce(c.enabled, false))
          ORDER BY t.key), '[]'::jsonb)
        INTO tools_json
        FROM public.tool_registry t
        LEFT JOIN public.tenant_tool_config c ON c.tenant_id = workspace_id AND c.tool_key = t.key;

      RETURN jsonb_build_object('data', jsonb_build_object(
        'budget', jsonb_build_object('periodStart', current_period, 'limitMicro', policy_limit::text,
          'committedMicro', committed_micro::text),
        'goals', goals_json,
        'runs', runs_json,
        'schedules', schedules_json,
        'tools', tools_json));
    END IF;

    IF operation = 'create_goal' THEN
      IF length(btrim(coalesce(payload->>'title', ''))) NOT BETWEEN 3 AND 200
         OR length(coalesce(payload->>'objective', '')) > 2000 THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      INSERT INTO public.goal (tenant_id, title, objective, created_by)
      VALUES (workspace_id, btrim(payload->>'title'), coalesce(payload->>'objective', ''), actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.goal_created', 'goal', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id));
    END IF;

    IF operation = 'archive_goal' THEN
      IF coalesce(payload->>'goalId', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'goalId')::uuid;
      PERFORM 1 FROM public.goal g
        WHERE g.id = target_id AND g.tenant_id = workspace_id AND g.status = 'ACTIVE' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'GOAL_NOT_FOUND';
      END IF;
      IF EXISTS (SELECT 1 FROM public.agent_run ar
          WHERE ar.tenant_id = workspace_id AND ar.goal_id = target_id AND ar.status IN ('QUEUED', 'RUNNING')) THEN
        RAISE EXCEPTION 'GOAL_HAS_ACTIVE_RUNS';
      END IF;
      UPDATE public.goal SET status = 'ARCHIVED', revision = revision + 1, updated_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id;
      UPDATE public.recurring_schedule SET enabled = false, updated_at = statement_timestamp()
        WHERE tenant_id = workspace_id AND goal_id = target_id AND enabled;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.goal_archived', 'goal', target_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', target_id));
    END IF;

    IF operation = 'set_budget_policy' THEN
      IF coalesce(payload->>'limitMicro', '') !~ digits_re THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      SELECT coalesce(max(bp.version), 0) + 1 INTO policy_version
        FROM public.budget_policy bp WHERE bp.tenant_id = workspace_id;
      INSERT INTO public.budget_policy (tenant_id, version, limit_micro, created_by)
      VALUES (workspace_id, policy_version, (payload->>'limitMicro')::bigint, actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.budget_policy_set', 'budget_policy', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'version', policy_version));
    END IF;

    IF operation = 'set_tool_enabled' THEN
      IF NOT EXISTS (SELECT 1 FROM public.tool_registry r WHERE r.key = payload->>'toolKey') THEN
        RAISE EXCEPTION 'TOOL_NOT_FOUND';
      END IF;
      IF jsonb_typeof(payload->'enabled') IS DISTINCT FROM 'boolean' THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      INSERT INTO public.tenant_tool_config (tenant_id, tool_key, enabled, updated_by)
      VALUES (workspace_id, payload->>'toolKey', (payload->>'enabled')::boolean, actor_id)
      ON CONFLICT (tenant_id, tool_key) DO UPDATE
        SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = statement_timestamp()
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.tool_config_set', 'tenant_tool_config', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'enabled', (payload->>'enabled')::boolean));
    END IF;

    IF operation = 'admit_run' THEN
      IF coalesce(payload->>'goalId', '') !~ uuid_re
         OR jsonb_typeof(payload->'requestedToolKeys') IS DISTINCT FROM 'array'
         OR jsonb_array_length(payload->'requestedToolKeys') > 20
         OR coalesce(payload->>'maxSteps', '') !~ '^[0-9]{1,2}$'
         OR (payload->>'maxSteps')::integer NOT BETWEEN 1 AND 50
         OR coalesce(payload->>'maxCostMicro', '') !~ digits_re THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'goalId')::uuid;
      IF NOT EXISTS (SELECT 1 FROM public.goal g WHERE g.id = target_id AND g.tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'GOAL_NOT_FOUND';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.goal g
          WHERE g.id = target_id AND g.tenant_id = workspace_id AND g.status = 'ACTIVE') THEN
        RAISE EXCEPTION 'GOAL_ARCHIVED';
      END IF;
      -- Fail closed: every requested tool must be registered and enabled for this tenant.
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(payload->'requestedToolKeys') AS req(tool_key)
        WHERE NOT EXISTS (
          SELECT 1 FROM public.tenant_tool_config c
          WHERE c.tenant_id = workspace_id AND c.tool_key = req.tool_key AND c.enabled
        )
      ) THEN
        RAISE EXCEPTION 'TOOL_NOT_AUTHORIZED';
      END IF;

      SELECT bp.limit_micro INTO policy_limit FROM public.budget_policy bp
        WHERE bp.tenant_id = workspace_id ORDER BY bp.version DESC LIMIT 1;
      IF policy_limit IS NULL THEN
        RAISE EXCEPTION 'BUDGET_NOT_CONFIGURED';
      END IF;
      SELECT coalesce(sum(CASE WHEN l.entry_kind = 'RESERVE' THEN l.amount_micro ELSE -l.amount_micro END), 0)
        INTO committed_micro
        FROM public.budget_ledger l
        WHERE l.tenant_id = workspace_id AND l.period_start = current_period;
      remaining_micro := policy_limit - committed_micro;
      requested_micro := (payload->>'maxCostMicro')::bigint;
      period_end_date := (current_period + interval '1 month')::date;

      -- Mirrors admitRun in @demandda/domain: a request above the remaining budget is refused.
      IF requested_micro > remaining_micro THEN
        INSERT INTO public.agent_run (tenant_id, goal_id, status, requested_tool_keys, max_steps,
          reserved_micro, actual_micro, period_start, requested_by)
        VALUES (workspace_id, target_id, 'BUDGET_EXCEEDED', payload->'requestedToolKeys',
          (payload->>'maxSteps')::integer, 0, 0, current_period, actor_id)
        RETURNING id INTO new_run_id;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'ai.run_budget_exceeded', 'agent_run', new_run_id, audit_request_id);
        RETURN jsonb_build_object('code', 'BUDGET_EXCEEDED', 'runId', new_run_id);
      END IF;

      INSERT INTO public.agent_run (tenant_id, goal_id, status, requested_tool_keys, max_steps,
        reserved_micro, period_start, requested_by)
      VALUES (workspace_id, target_id, 'QUEUED', payload->'requestedToolKeys',
        (payload->>'maxSteps')::integer, requested_micro, current_period, actor_id)
      RETURNING id INTO new_run_id;

      IF requested_micro > 0 THEN
        INSERT INTO public.budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id)
        VALUES (workspace_id, current_period, period_end_date, 'RESERVE', requested_micro, new_run_id);
        -- Notify once per threshold and period when committed spend first reaches it.
        INSERT INTO public.budget_alert (tenant_id, period_start, threshold_bps, committed_micro, limit_micro)
        SELECT workspace_id, current_period, th.bps, committed_micro + requested_micro, policy_limit
        FROM (VALUES (8000), (9500), (10000)) AS th(bps)
        WHERE (committed_micro + requested_micro)::numeric * 10000 >= policy_limit::numeric * th.bps
        ON CONFLICT (tenant_id, period_start, threshold_bps) DO NOTHING;
      END IF;

      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.run_admitted', 'agent_run', new_run_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('runId', new_run_id, 'status', 'QUEUED',
        'reservedMicro', requested_micro::text));
    END IF;

    IF operation = 'start_run' THEN
      IF coalesce(payload->>'runId', '') !~ uuid_re
         OR coalesce(payload->>'fenceToken', '') !~ '^[0-9]{1,15}$' THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'runId')::uuid;
      SELECT ar.status, ar.fence_token INTO run_status, run_fence
        FROM public.agent_run ar WHERE ar.id = target_id AND ar.tenant_id = workspace_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'RUN_NOT_FOUND';
      END IF;
      IF run_fence <> (payload->>'fenceToken')::bigint THEN
        RAISE EXCEPTION 'FENCE_REJECTED';
      END IF;
      IF NOT public.ai_may_transition(run_status, 'RUNNING') THEN
        RAISE EXCEPTION 'RUN_STATE_INVALID';
      END IF;
      UPDATE public.agent_run SET status = 'RUNNING', fence_token = fence_token + 1, updated_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.run_started', 'agent_run', target_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('runId', target_id, 'status', 'RUNNING',
        'fenceToken', run_fence + 1));
    END IF;

    IF operation = 'finish_run' THEN
      IF coalesce(payload->>'runId', '') !~ uuid_re
         OR coalesce(payload->>'fenceToken', '') !~ '^[0-9]{1,15}$'
         OR coalesce(payload->>'status', '') NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'BUDGET_EXCEEDED')
         OR coalesce(payload->>'actualMicro', '') !~ digits_re THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'runId')::uuid;
      SELECT ar.status, ar.fence_token, ar.reserved_micro, ar.period_start
        INTO run_status, run_fence, run_reserved, run_period
        FROM public.agent_run ar WHERE ar.id = target_id AND ar.tenant_id = workspace_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'RUN_NOT_FOUND';
      END IF;
      IF run_fence <> (payload->>'fenceToken')::bigint THEN
        RAISE EXCEPTION 'FENCE_REJECTED';
      END IF;
      IF NOT public.ai_may_transition(run_status, payload->>'status') THEN
        RAISE EXCEPTION 'RUN_STATE_INVALID';
      END IF;
      requested_micro := (payload->>'actualMicro')::bigint;
      IF requested_micro > run_reserved THEN
        RAISE EXCEPTION 'ACTUAL_EXCEEDS_RESERVATION';
      END IF;
      UPDATE public.agent_run SET status = payload->>'status', actual_micro = requested_micro,
          fence_token = fence_token + 1, updated_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id;
      -- Reconcile: return the unused part of the reservation exactly once.
      IF run_reserved - requested_micro > 0 THEN
        INSERT INTO public.budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id)
        VALUES (workspace_id, run_period, (run_period + interval '1 month')::date, 'RELEASE',
          run_reserved - requested_micro, target_id);
      END IF;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.run_finished', 'agent_run', target_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('runId', target_id, 'status', payload->>'status',
        'actualMicro', requested_micro::text, 'releasedMicro', (run_reserved - requested_micro)::text));
    END IF;

    IF operation = 'create_schedule' THEN
      IF coalesce(payload->>'goalId', '') !~ uuid_re
         OR coalesce(payload->>'cadence', '') NOT IN ('DAILY', 'WEEKLY')
         OR coalesce(payload->>'nextRunAt', '') = ''
         OR (payload->>'nextRunAt')::timestamptz <= statement_timestamp() THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'goalId')::uuid;
      IF NOT EXISTS (SELECT 1 FROM public.goal g WHERE g.id = target_id AND g.tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'GOAL_NOT_FOUND';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.goal g
          WHERE g.id = target_id AND g.tenant_id = workspace_id AND g.status = 'ACTIVE') THEN
        RAISE EXCEPTION 'GOAL_ARCHIVED';
      END IF;
      IF (SELECT count(*) FROM public.recurring_schedule rs
          WHERE rs.tenant_id = workspace_id AND rs.enabled) >= 20 THEN
        RAISE EXCEPTION 'SCHEDULE_LIMIT_REACHED';
      END IF;
      INSERT INTO public.recurring_schedule (tenant_id, goal_id, cadence, next_run_at, created_by)
      VALUES (workspace_id, target_id, payload->>'cadence', (payload->>'nextRunAt')::timestamptz, actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.schedule_created', 'recurring_schedule', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id));
    END IF;

    IF operation = 'set_schedule_enabled' THEN
      IF coalesce(payload->>'scheduleId', '') !~ uuid_re
         OR jsonb_typeof(payload->'enabled') IS DISTINCT FROM 'boolean' THEN
        RAISE EXCEPTION 'INVALID_AI';
      END IF;
      target_id := (payload->>'scheduleId')::uuid;
      IF (payload->>'enabled')::boolean AND NOT EXISTS (
          SELECT 1 FROM public.recurring_schedule rs
          JOIN public.goal g ON g.tenant_id = rs.tenant_id AND g.id = rs.goal_id
          WHERE rs.id = target_id AND rs.tenant_id = workspace_id AND g.status = 'ACTIVE') THEN
        RAISE EXCEPTION 'GOAL_ARCHIVED';
      END IF;
      UPDATE public.recurring_schedule SET enabled = (payload->>'enabled')::boolean, updated_at = statement_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'SCHEDULE_NOT_FOUND';
      END IF;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'ai.schedule_updated', 'recurring_schedule', target_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', target_id, 'enabled', (payload->>'enabled')::boolean));
    END IF;

    RAISE EXCEPTION 'INVALID_AI';
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'AI_CONFLICT');
    WHEN check_violation OR invalid_text_representation OR invalid_datetime_format
      OR datetime_field_overflow OR numeric_value_out_of_range OR foreign_key_violation THEN
      RETURN jsonb_build_object('code', 'INVALID_AI');
  END;

  RETURN jsonb_build_object('code', 'INVALID_AI');
END $$;

ALTER FUNCTION public.workspace_ai(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_ai(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_ai(text, uuid, text, jsonb, text) TO demandda_identity;
GRANT EXECUTE ON FUNCTION public.ai_may_transition(text, text) TO demandda_workspace_guard;

COMMIT;
