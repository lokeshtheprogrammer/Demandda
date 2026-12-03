BEGIN;

-- S3 demand intelligence. Signals are tenant-scoped with an append-only revision
-- history. Matches store the fit score and feasibility computed in the API by
-- @demandda/domain; the guarded function only stores and bounds-checks them.

CREATE TABLE public.demand_signal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  source_kind varchar(32) NOT NULL CHECK (source_kind IN ('CUSTOMER_REQUEST', 'RFQ', 'SEARCH_TREND', 'MARKET_REPORT', 'REFERRAL', 'OTHER')),
  title varchar(200) NOT NULL CHECK (length(btrim(title)) >= 3),
  summary varchar(2000) NOT NULL DEFAULT '' CHECK (length(summary) <= 2000),
  observed_at timestamptz NOT NULL,
  source_reference varchar(2048) CHECK (source_reference IS NULL OR length(btrim(source_reference)) > 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX demand_signal_tenant_id_observed_at_idx ON public.demand_signal (tenant_id, observed_at);

CREATE TABLE public.demand_signal_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  demand_signal_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  title varchar(200) NOT NULL,
  summary varchar(2000) NOT NULL,
  observed_at timestamptz NOT NULL,
  source_reference varchar(2048),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, demand_signal_id, revision),
  FOREIGN KEY (tenant_id, demand_signal_id) REFERENCES public.demand_signal (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.scoring_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version >= 1),
  evidence_bps integer NOT NULL CHECK (evidence_bps BETWEEN 0 AND 10000),
  freshness_bps integer NOT NULL CHECK (freshness_bps BETWEEN 0 AND 10000),
  commercial_bps integer NOT NULL CHECK (commercial_bps BETWEEN 0 AND 10000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, version),
  CHECK (evidence_bps + freshness_bps + commercial_bps = 10000)
);

CREATE TABLE public.opportunity_match (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  demand_signal_id uuid NOT NULL,
  offering_id uuid,
  capability_id uuid,
  scoring_version integer NOT NULL CHECK (scoring_version >= 0),
  score_inputs jsonb NOT NULL CHECK (jsonb_typeof(score_inputs) = 'object'),
  fit_score integer CHECK (fit_score IS NULL OR fit_score BETWEEN 0 AND 100),
  feasibility_status varchar(16) NOT NULL CHECK (feasibility_status IN ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, demand_signal_id, offering_id),
  UNIQUE (tenant_id, demand_signal_id, capability_id),
  FOREIGN KEY (tenant_id, demand_signal_id) REFERENCES public.demand_signal (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, offering_id) REFERENCES public.business_offering (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, capability_id) REFERENCES public.business_capability (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((offering_id IS NULL) <> (capability_id IS NULL)),
  -- A score exists exactly when feasibility is established.
  CHECK ((feasibility_status = 'FEASIBLE') = (fit_score IS NOT NULL))
);
CREATE INDEX opportunity_match_tenant_id_signal_idx ON public.opportunity_match (tenant_id, demand_signal_id);

CREATE TABLE public.feasibility_assessment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  opportunity_match_id uuid NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN')),
  reasons jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reasons) = 'array' AND jsonb_array_length(reasons) <= 20),
  requirements jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(requirements) = 'array' AND jsonb_array_length(requirements) <= 20),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, opportunity_match_id),
  FOREIGN KEY (tenant_id, opportunity_match_id) REFERENCES public.opportunity_match (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.opportunity_decision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  opportunity_match_id uuid NOT NULL,
  action varchar(8) NOT NULL CHECK (action IN ('ACCEPT', 'DEFER', 'REJECT')),
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) >= 5),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, opportunity_match_id) REFERENCES public.opportunity_match (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX opportunity_decision_tenant_id_match_idx ON public.opportunity_decision (tenant_id, opportunity_match_id);

-- Append-only history: revisions and decisions can never be changed or removed,
-- even by the table owner.
CREATE FUNCTION public.reject_discover_history_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'discover history is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
REVOKE EXECUTE ON FUNCTION public.reject_discover_history_mutation() FROM PUBLIC;

CREATE TRIGGER demand_signal_revision_append_only
  BEFORE UPDATE OR DELETE ON public.demand_signal_revision
  FOR EACH ROW EXECUTE FUNCTION public.reject_discover_history_mutation();
CREATE TRIGGER demand_signal_revision_no_truncate
  BEFORE TRUNCATE ON public.demand_signal_revision
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_discover_history_mutation();
CREATE TRIGGER opportunity_decision_append_only
  BEFORE UPDATE OR DELETE ON public.opportunity_decision
  FOR EACH ROW EXECUTE FUNCTION public.reject_discover_history_mutation();
CREATE TRIGGER opportunity_decision_no_truncate
  BEFORE TRUNCATE ON public.opportunity_decision
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_discover_history_mutation();

ALTER TABLE public.demand_signal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.demand_signal FORCE ROW LEVEL SECURITY;
ALTER TABLE public.demand_signal_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.demand_signal_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.scoring_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scoring_config FORCE ROW LEVEL SECURITY;
ALTER TABLE public.opportunity_match ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.opportunity_match FORCE ROW LEVEL SECURITY;
ALTER TABLE public.feasibility_assessment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feasibility_assessment FORCE ROW LEVEL SECURITY;
ALTER TABLE public.opportunity_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.opportunity_decision FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.demand_signal, public.demand_signal_revision, public.scoring_config,
  public.opportunity_match, public.feasibility_assessment, public.opportunity_decision FROM PUBLIC;
GRANT SELECT, INSERT ON public.demand_signal, public.demand_signal_revision, public.scoring_config,
  public.opportunity_match, public.feasibility_assessment, public.opportunity_decision TO demandda_workspace_guard;
GRANT UPDATE (title, summary, observed_at, source_reference, revision) ON public.demand_signal TO demandda_workspace_guard;

CREATE POLICY demand_signal_guard ON public.demand_signal TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY demand_signal_revision_guard ON public.demand_signal_revision TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY scoring_config_guard ON public.scoring_config TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY opportunity_match_guard ON public.opportunity_match TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY feasibility_assessment_guard ON public.feasibility_assessment TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY opportunity_decision_guard ON public.opportunity_decision TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_discover_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action = 'discover.signal_created' AND object_type = 'demand_signal')
      OR (action = 'discover.signal_revised' AND object_type = 'demand_signal')
      OR (action = 'discover.match_recorded' AND object_type = 'opportunity_match')
      OR (action = 'discover.decision_recorded' AND object_type = 'opportunity_decision')
      OR (action = 'discover.scoring_config_set' AND object_type = 'scoring_config')
    )
  );

CREATE FUNCTION public.workspace_discover(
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
  signal_id uuid;
  target_id uuid;
  match_id uuid;
  new_id uuid;
  current_revision integer;
  current_version integer;
  new_version integer;
  new_match_id uuid;
  result jsonb;
  default_weights jsonb := '{"evidenceBps":4500,"freshnessBps":2000,"commercialBps":3500,"version":0}'::jsonb;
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
    RETURN jsonb_build_object('data', jsonb_build_object(
      'signals', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'id', s.id,
          'sourceKind', s.source_kind,
          'title', s.title,
          'summary', s.summary,
          'observedAt', s.observed_at,
          'sourceReference', s.source_reference,
          'revision', s.revision,
          'revisions', (
            SELECT coalesce(jsonb_agg(jsonb_build_object(
              'revision', r.revision, 'title', r.title, 'summary', r.summary,
              'observedAt', r.observed_at, 'sourceReference', r.source_reference,
              'createdAt', r.created_at) ORDER BY r.revision DESC), '[]'::jsonb)
            FROM (
              SELECT * FROM public.demand_signal_revision rr
              WHERE rr.tenant_id = workspace_id AND rr.demand_signal_id = s.id
              ORDER BY rr.revision DESC LIMIT 20
            ) r
          ),
          'matches', (
            SELECT coalesce(jsonb_agg(jsonb_build_object(
              'id', m.id,
              'targetKind', CASE WHEN m.offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
              'target', CASE WHEN m.offering_id IS NOT NULL THEN (
                SELECT jsonb_build_object('id', o.id, 'name', o.name, 'category', o.category,
                  'description', o.description, 'unitCode', o.unit_code, 'currency', o.currency,
                  'priceMinMicro', o.base_price_min_micro::text, 'priceMaxMicro', o.base_price_max_micro::text,
                  'isActive', o.is_active)
                FROM public.business_offering o WHERE o.tenant_id = workspace_id AND o.id = m.offering_id)
              ELSE (
                SELECT jsonb_build_object('id', c.id, 'name', c.name, 'category', c.category,
                  'description', c.description, 'isActive', c.archived_at IS NULL)
                FROM public.business_capability c WHERE c.tenant_id = workspace_id AND c.id = m.capability_id)
              END,
              'fitScore', m.fit_score,
              'scoringVersion', m.scoring_version,
              'feasibility', (
                SELECT jsonb_build_object('status', f.status, 'reasons', f.reasons, 'requirements', f.requirements)
                FROM public.feasibility_assessment f
                WHERE f.tenant_id = workspace_id AND f.opportunity_match_id = m.id
              ),
              'evidence', (
                SELECT coalesce(jsonb_agg(jsonb_build_object('claim', e.claim, 'sourceKind', e.source_kind,
                  'sourceReference', e.source_reference, 'observedAt', e.observed_at)
                  ORDER BY e.observed_at DESC, e.id), '[]'::jsonb)
                FROM (
                  SELECT * FROM public.evidence_record ev
                  WHERE ev.tenant_id = workspace_id
                    AND ev.subject_kind = CASE WHEN m.offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END
                    AND ev.subject_id = coalesce(m.offering_id, m.capability_id)
                  ORDER BY ev.observed_at DESC, ev.id LIMIT 10
                ) e
              ),
              'decisions', (
                SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'action', d.action,
                  'reason', d.reason, 'createdAt', d.created_at) ORDER BY d.created_at DESC, d.id), '[]'::jsonb)
                FROM (
                  SELECT * FROM public.opportunity_decision dd
                  WHERE dd.tenant_id = workspace_id AND dd.opportunity_match_id = m.id
                  ORDER BY dd.created_at DESC, dd.id LIMIT 20
                ) d
              ),
              'createdAt', m.created_at
            ) ORDER BY m.created_at DESC, m.id), '[]'::jsonb)
            FROM (
              SELECT * FROM public.opportunity_match mm
              WHERE mm.tenant_id = workspace_id AND mm.demand_signal_id = s.id
              ORDER BY mm.created_at DESC, mm.id LIMIT 20
            ) m
          )
        ) ORDER BY s.observed_at DESC, s.id)
        FROM (
          SELECT * FROM public.demand_signal ds
          WHERE ds.tenant_id = workspace_id
          ORDER BY ds.observed_at DESC, ds.id LIMIT 50
        ) s
      ), '[]'::jsonb),
      'offerings', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name) ORDER BY o.name, o.id)
        FROM (SELECT * FROM public.business_offering bo WHERE bo.tenant_id = workspace_id AND bo.is_active ORDER BY bo.name, bo.id LIMIT 100) o
      ), '[]'::jsonb),
      'capabilities', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) ORDER BY c.name, c.id)
        FROM (SELECT * FROM public.business_capability bc WHERE bc.tenant_id = workspace_id AND bc.archived_at IS NULL ORDER BY bc.name, bc.id LIMIT 100) c
      ), '[]'::jsonb),
      'scoringConfig', coalesce((
        SELECT jsonb_build_object('version', sc.version, 'evidenceBps', sc.evidence_bps,
          'freshnessBps', sc.freshness_bps, 'commercialBps', sc.commercial_bps)
        FROM public.scoring_config sc WHERE sc.tenant_id = workspace_id
        ORDER BY sc.version DESC LIMIT 1
      ), jsonb_build_object('version', 0, 'evidenceBps', 4500, 'freshnessBps', 2000, 'commercialBps', 3500)),
      'economics', (
        SELECT jsonb_build_object('currency', e.currency, 'unitCostMicro', e.unit_cost_micro::text,
          'fixedCostMicro', e.fixed_cost_micro::text, 'targetMarginBps', e.target_margin_bps,
          'validFrom', e.valid_from)
        FROM public.business_economics e
        WHERE e.tenant_id = workspace_id AND e.superseded_at IS NULL
          AND (e.valid_until IS NULL OR e.valid_until > statement_timestamp())
        ORDER BY e.valid_from DESC, e.id LIMIT 1
      )
    ));
  END IF;

  IF operation NOT IN ('context', 'create_signal', 'revise_signal', 'record_match', 'record_decision', 'set_scoring_config') THEN
    RETURN jsonb_build_object('code', 'INVALID_DISCOVER');
  END IF;

  IF operation IN ('create_signal', 'revise_signal', 'record_match', 'context') AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
    RETURN jsonb_build_object('code', 'DISCOVER_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'record_decision' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER') THEN
    RETURN jsonb_build_object('code', 'DISCOVER_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'set_scoring_config' AND actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'DISCOVER_WRITE_FORBIDDEN');
  END IF;
  IF operation <> 'context' AND (audit_request_id IS NULL OR audit_request_id = '') THEN
    RETURN jsonb_build_object('code', 'INVALID_DISCOVER');
  END IF;

  BEGIN
    IF operation <> 'context' THEN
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

    IF operation = 'context' THEN
      IF coalesce(payload->>'demandSignalId', '') !~ uuid_re
         OR coalesce(payload->>'targetId', '') !~ uuid_re
         OR payload->>'targetKind' NOT IN ('OFFERING', 'CAPABILITY') THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      signal_id := (payload->>'demandSignalId')::uuid;
      target_id := (payload->>'targetId')::uuid;

      IF NOT EXISTS (SELECT 1 FROM public.demand_signal WHERE id = signal_id AND tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'DEMAND_SIGNAL_NOT_FOUND';
      END IF;
      IF payload->>'targetKind' = 'OFFERING' THEN
        IF NOT EXISTS (SELECT 1 FROM public.business_offering WHERE id = target_id AND tenant_id = workspace_id) THEN
          RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
        END IF;
        IF EXISTS (SELECT 1 FROM public.opportunity_match WHERE tenant_id = workspace_id AND demand_signal_id = signal_id AND offering_id = target_id) THEN
          RAISE EXCEPTION 'MATCH_EXISTS';
        END IF;
      ELSE
        IF NOT EXISTS (SELECT 1 FROM public.business_capability WHERE id = target_id AND tenant_id = workspace_id) THEN
          RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
        END IF;
        IF EXISTS (SELECT 1 FROM public.opportunity_match WHERE tenant_id = workspace_id AND demand_signal_id = signal_id AND capability_id = target_id) THEN
          RAISE EXCEPTION 'MATCH_EXISTS';
        END IF;
      END IF;

      SELECT jsonb_build_object(
        'signal', jsonb_build_object('id', s.id, 'sourceKind', s.source_kind, 'title', s.title,
          'summary', s.summary, 'observedAt', s.observed_at, 'sourceReference', s.source_reference,
          'revision', s.revision),
        'target', CASE WHEN payload->>'targetKind' = 'OFFERING' THEN (
            SELECT jsonb_build_object('kind', 'OFFERING', 'id', o.id, 'name', o.name, 'category', o.category,
              'description', coalesce(o.description, ''), 'isActive', o.is_active)
            FROM public.business_offering o WHERE o.id = target_id AND o.tenant_id = workspace_id)
          ELSE (
            SELECT jsonb_build_object('kind', 'CAPABILITY', 'id', c.id, 'name', c.name, 'category', coalesce(c.category, ''),
              'description', coalesce(c.description, ''), 'isActive', c.archived_at IS NULL)
            FROM public.business_capability c WHERE c.id = target_id AND c.tenant_id = workspace_id)
          END,
        'evidenceCount', (
          SELECT count(*)::int FROM public.evidence_record ev
          WHERE ev.tenant_id = workspace_id AND ev.subject_id = target_id
            AND ev.subject_kind = payload->>'targetKind'
        ),
        'economics', (
          SELECT jsonb_build_object('currency', e.currency, 'unitCostMicro', e.unit_cost_micro::text,
            'fixedCostMicro', e.fixed_cost_micro::text, 'targetMarginBps', e.target_margin_bps)
          FROM public.business_economics e
          WHERE e.tenant_id = workspace_id AND e.superseded_at IS NULL
            AND (e.valid_until IS NULL OR e.valid_until > statement_timestamp())
          ORDER BY e.valid_from DESC, e.id LIMIT 1
        ),
        'scoring', coalesce((
          SELECT jsonb_build_object('version', sc.version, 'evidenceBps', sc.evidence_bps,
            'freshnessBps', sc.freshness_bps, 'commercialBps', sc.commercial_bps)
          FROM public.scoring_config sc WHERE sc.tenant_id = workspace_id
          ORDER BY sc.version DESC LIMIT 1
        ), default_weights)
      ) INTO result
      FROM public.demand_signal s WHERE s.id = signal_id AND s.tenant_id = workspace_id;
      RETURN jsonb_build_object('data', result);
    END IF;

    IF operation = 'create_signal' THEN
      IF coalesce(payload->>'sourceKind', '') NOT IN ('CUSTOMER_REQUEST', 'RFQ', 'SEARCH_TREND', 'MARKET_REPORT', 'REFERRAL', 'OTHER')
         OR length(btrim(coalesce(payload->>'title', ''))) NOT BETWEEN 3 AND 200
         OR length(coalesce(payload->>'summary', '')) > 2000
         OR coalesce(payload->>'observedAt', '') = ''
         OR (payload->>'observedAt')::timestamptz > statement_timestamp() + interval '1 day'
         OR (payload->>'sourceReference' IS NOT NULL AND length(btrim(payload->>'sourceReference')) NOT BETWEEN 1 AND 2048) THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      INSERT INTO public.demand_signal (tenant_id, source_kind, title, summary, observed_at, source_reference)
      VALUES (workspace_id, payload->>'sourceKind', btrim(payload->>'title'), coalesce(payload->>'summary', ''),
        (payload->>'observedAt')::timestamptz, nullif(btrim(coalesce(payload->>'sourceReference', '')), ''))
      RETURNING id INTO new_id;
      INSERT INTO public.demand_signal_revision (tenant_id, demand_signal_id, revision, title, summary, observed_at, source_reference, actor_id)
      SELECT workspace_id, s.id, 1, s.title, s.summary, s.observed_at, s.source_reference, actor_id
      FROM public.demand_signal s WHERE s.id = new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discover.signal_created', 'demand_signal', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'revision', 1));
    END IF;

    IF operation = 'revise_signal' THEN
      IF coalesce(payload->>'demandSignalId', '') !~ uuid_re
         OR coalesce(payload->>'expectedRevision', '') !~ '^[1-9][0-9]{0,8}$'
         OR length(btrim(coalesce(payload->>'title', ''))) NOT BETWEEN 3 AND 200
         OR length(coalesce(payload->>'summary', '')) > 2000
         OR coalesce(payload->>'observedAt', '') = ''
         OR (payload->>'observedAt')::timestamptz > statement_timestamp() + interval '1 day'
         OR (payload->>'sourceReference' IS NOT NULL AND length(btrim(payload->>'sourceReference')) NOT BETWEEN 1 AND 2048) THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      signal_id := (payload->>'demandSignalId')::uuid;
      SELECT s.revision INTO current_revision FROM public.demand_signal s
      WHERE s.id = signal_id AND s.tenant_id = workspace_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'DEMAND_SIGNAL_NOT_FOUND';
      END IF;
      IF current_revision <> (payload->>'expectedRevision')::integer THEN
        RAISE EXCEPTION 'REVISION_CONFLICT';
      END IF;
      UPDATE public.demand_signal
      SET title = btrim(payload->>'title'), summary = coalesce(payload->>'summary', ''),
          observed_at = (payload->>'observedAt')::timestamptz,
          source_reference = nullif(btrim(coalesce(payload->>'sourceReference', '')), ''),
          revision = current_revision + 1
      WHERE id = signal_id AND tenant_id = workspace_id;
      INSERT INTO public.demand_signal_revision (tenant_id, demand_signal_id, revision, title, summary, observed_at, source_reference, actor_id)
      SELECT workspace_id, s.id, s.revision, s.title, s.summary, s.observed_at, s.source_reference, actor_id
      FROM public.demand_signal s WHERE s.id = signal_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discover.signal_revised', 'demand_signal', signal_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', signal_id, 'revision', current_revision + 1));
    END IF;

    IF operation = 'record_match' THEN
      IF coalesce(payload->>'demandSignalId', '') !~ uuid_re
         OR coalesce(payload->>'targetId', '') !~ uuid_re
         OR payload->>'targetKind' NOT IN ('OFFERING', 'CAPABILITY')
         OR coalesce(payload->>'scoringVersion', '') !~ '^[0-9]{1,6}$'
         OR payload->>'feasibilityStatus' NOT IN ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN')
         OR (payload->'fitScore' IS NOT NULL AND jsonb_typeof(payload->'fitScore') <> 'null'
             AND (jsonb_typeof(payload->'fitScore') <> 'number' OR (payload->>'fitScore')::numeric NOT BETWEEN 0 AND 100
                  OR (payload->>'fitScore')::numeric <> trunc((payload->>'fitScore')::numeric)))
         OR ((payload->'fitScore' IS NULL OR jsonb_typeof(payload->'fitScore') = 'null') <> (payload->>'feasibilityStatus' <> 'FEASIBLE'))
         OR jsonb_typeof(payload->'reasons') <> 'array' OR jsonb_array_length(payload->'reasons') > 20
         OR jsonb_typeof(payload->'requirements') <> 'array' OR jsonb_array_length(payload->'requirements') > 20
         OR jsonb_typeof(payload->'inputs') <> 'object' THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      IF (SELECT count(*) FROM jsonb_object_keys(payload->'inputs')) <> 3
         OR EXISTS (
           SELECT 1 FROM jsonb_each(payload->'inputs') kv
           WHERE jsonb_typeof(kv.value) <> 'number' OR (kv.value #>> '{}')::numeric NOT BETWEEN 0 AND 1
         ) THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      signal_id := (payload->>'demandSignalId')::uuid;
      target_id := (payload->>'targetId')::uuid;
      SELECT coalesce(max(sc.version), 0) INTO current_version FROM public.scoring_config sc WHERE sc.tenant_id = workspace_id;
      IF current_version <> (payload->>'scoringVersion')::integer THEN
        RAISE EXCEPTION 'SCORING_CONFIG_STALE';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.demand_signal WHERE id = signal_id AND tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'DEMAND_SIGNAL_NOT_FOUND';
      END IF;
      IF payload->>'targetKind' = 'OFFERING' THEN
        IF NOT EXISTS (SELECT 1 FROM public.business_offering WHERE id = target_id AND tenant_id = workspace_id) THEN
          RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
        END IF;
      ELSIF NOT EXISTS (SELECT 1 FROM public.business_capability WHERE id = target_id AND tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
      END IF;

      INSERT INTO public.opportunity_match (tenant_id, demand_signal_id, offering_id, capability_id,
        scoring_version, score_inputs, fit_score, feasibility_status)
      VALUES (workspace_id, signal_id,
        CASE WHEN payload->>'targetKind' = 'OFFERING' THEN target_id END,
        CASE WHEN payload->>'targetKind' = 'CAPABILITY' THEN target_id END,
        (payload->>'scoringVersion')::integer, payload->'inputs',
        CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
        payload->>'feasibilityStatus')
      RETURNING id INTO new_match_id;
      INSERT INTO public.feasibility_assessment (tenant_id, opportunity_match_id, status, reasons, requirements)
      VALUES (workspace_id, new_match_id, payload->>'feasibilityStatus', payload->'reasons', payload->'requirements');
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discover.match_recorded', 'opportunity_match', new_match_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_match_id,
        'fitScore', CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
        'feasibilityStatus', payload->>'feasibilityStatus'));
    END IF;

    IF operation = 'record_decision' THEN
      IF coalesce(payload->>'matchId', '') !~ uuid_re
         OR payload->>'action' NOT IN ('ACCEPT', 'DEFER', 'REJECT')
         OR length(btrim(coalesce(payload->>'reason', ''))) NOT BETWEEN 5 AND 500 THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      match_id := (payload->>'matchId')::uuid;
      IF NOT EXISTS (SELECT 1 FROM public.opportunity_match WHERE id = match_id AND tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'MATCH_NOT_FOUND';
      END IF;
      INSERT INTO public.opportunity_decision (tenant_id, opportunity_match_id, action, reason, actor_id)
      VALUES (workspace_id, match_id, payload->>'action', btrim(payload->>'reason'), actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discover.decision_recorded', 'opportunity_decision', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'action', payload->>'action'));
    END IF;

    IF operation = 'set_scoring_config' THEN
      IF coalesce(payload->>'evidenceBps', '') !~ '^[0-9]{1,5}$'
         OR coalesce(payload->>'freshnessBps', '') !~ '^[0-9]{1,5}$'
         OR coalesce(payload->>'commercialBps', '') !~ '^[0-9]{1,5}$'
         OR (payload->>'evidenceBps')::integer + (payload->>'freshnessBps')::integer + (payload->>'commercialBps')::integer <> 10000 THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      SELECT coalesce(max(sc.version), 0) + 1 INTO new_version FROM public.scoring_config sc WHERE sc.tenant_id = workspace_id;
      INSERT INTO public.scoring_config (tenant_id, version, evidence_bps, freshness_bps, commercial_bps)
      VALUES (workspace_id, new_version, (payload->>'evidenceBps')::integer,
        (payload->>'freshnessBps')::integer, (payload->>'commercialBps')::integer)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discover.scoring_config_set', 'scoring_config', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('version', new_version));
    END IF;

    RAISE EXCEPTION 'INVALID_DISCOVER';
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'DISCOVER_EXISTS');
    WHEN check_violation OR invalid_text_representation OR datetime_field_overflow
      OR numeric_value_out_of_range OR foreign_key_violation THEN
      RETURN jsonb_build_object('code', 'INVALID_DISCOVER');
  END;

  RETURN jsonb_build_object('code', 'INVALID_DISCOVER');
END $$;

ALTER FUNCTION public.workspace_discover(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_discover(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_discover(text, uuid, text, jsonb, text) TO demandda_identity;

COMMIT;
