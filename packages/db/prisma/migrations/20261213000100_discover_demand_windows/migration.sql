BEGIN;

-- S3 demand windows and capability-to-capacity links. A match records the
-- quantity and UTC window it was scored against, plus the capacity state the API
-- verified for it. A capability is verified through the active offerings linked
-- to it, never through its own active flag alone.

ALTER TABLE public.opportunity_match
  ADD COLUMN requested_units numeric(20,6),
  ADD COLUMN window_start timestamptz,
  ADD COLUMN window_end timestamptz,
  ADD COLUMN capacity_state varchar(24) NOT NULL DEFAULT 'NOT_REQUESTED'
    CHECK (capacity_state IN ('FEASIBLE', 'INSUFFICIENT', 'UNVERIFIED', 'UNKNOWN_QUANTITY', 'NO_CAPACITY', 'NOT_REQUESTED')),
  ADD CONSTRAINT opportunity_match_demand_window_check CHECK (
    (requested_units IS NULL AND window_start IS NULL AND window_end IS NULL)
    OR (requested_units > 0 AND window_start IS NOT NULL AND window_end > window_start
        AND window_end - window_start <= interval '366 days')
  ),
  ADD CONSTRAINT opportunity_match_capacity_request_check CHECK (
    (capacity_state = 'NOT_REQUESTED') = (requested_units IS NULL)
  );

CREATE TABLE public.capability_offering_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  capability_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, capability_id) REFERENCES public.business_capability (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, offering_id) REFERENCES public.business_offering (tenant_id, id) ON DELETE RESTRICT
);
-- One active link per pair; an archived link may be linked again.
CREATE UNIQUE INDEX capability_offering_link_active_key
  ON public.capability_offering_link (tenant_id, capability_id, offering_id)
  WHERE archived_at IS NULL;
CREATE INDEX capability_offering_link_tenant_capability_idx
  ON public.capability_offering_link (tenant_id, capability_id);

ALTER TABLE public.capability_offering_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.capability_offering_link FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.capability_offering_link FROM PUBLIC;
GRANT SELECT, INSERT ON public.capability_offering_link TO demandda_workspace_guard;
GRANT UPDATE (archived_at) ON public.capability_offering_link TO demandda_workspace_guard;

CREATE POLICY capability_offering_link_guard ON public.capability_offering_link TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY audit_event_capability_link_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND object_type = 'capability_offering_link'
    AND action IN ('capability.offering_linked', 'capability.offering_unlinked')
  );

-- Immutable assessment history. The first assessment is recorded here when a
-- match is created; each re-score appends the next revision with the basis it
-- was scored against. The newest revision is the current assessment.
CREATE TABLE public.opportunity_score_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  opportunity_match_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  scoring_version integer NOT NULL CHECK (scoring_version >= 0),
  signal_revision integer NOT NULL CHECK (signal_revision >= 1),
  target_basis varchar(64) NOT NULL,
  evidence_count integer NOT NULL CHECK (evidence_count >= 0),
  capacity_state varchar(24) NOT NULL CHECK (capacity_state IN ('FEASIBLE', 'INSUFFICIENT', 'UNVERIFIED', 'UNKNOWN_QUANTITY', 'NO_CAPACITY', 'NOT_REQUESTED')),
  fit_score integer CHECK (fit_score IS NULL OR fit_score BETWEEN 0 AND 100),
  feasibility_status varchar(16) NOT NULL CHECK (feasibility_status IN ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN')),
  reasons jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reasons) = 'array' AND jsonb_array_length(reasons) <= 20),
  requirements jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(requirements) = 'array' AND jsonb_array_length(requirements) <= 20),
  score_inputs jsonb NOT NULL CHECK (jsonb_typeof(score_inputs) = 'object'),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, opportunity_match_id, revision),
  FOREIGN KEY (tenant_id, opportunity_match_id) REFERENCES public.opportunity_match (tenant_id, id) ON DELETE RESTRICT,
  CHECK ((feasibility_status = 'FEASIBLE') = (fit_score IS NOT NULL))
);
CREATE INDEX opportunity_score_revision_tenant_match_idx
  ON public.opportunity_score_revision (tenant_id, opportunity_match_id);

CREATE TRIGGER opportunity_score_revision_append_only
  BEFORE UPDATE OR DELETE ON public.opportunity_score_revision
  FOR EACH ROW EXECUTE FUNCTION public.reject_discover_history_mutation();
CREATE TRIGGER opportunity_score_revision_no_truncate
  BEFORE TRUNCATE ON public.opportunity_score_revision
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_discover_history_mutation();

ALTER TABLE public.opportunity_score_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.opportunity_score_revision FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.opportunity_score_revision FROM PUBLIC;
GRANT SELECT, INSERT ON public.opportunity_score_revision TO demandda_workspace_guard;
CREATE POLICY opportunity_score_revision_guard ON public.opportunity_score_revision TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Re-scoring writes the current match values, so the guard may update those
-- columns. Assessment history stays in the append-only revision table.
GRANT UPDATE (scoring_version, score_inputs, fit_score, feasibility_status, capacity_state)
  ON public.opportunity_match TO demandda_workspace_guard;

CREATE POLICY audit_event_rescore_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND object_type = 'opportunity_match'
    AND action = 'discover.match_rescored'
  );

-- Basis helpers. A revision records these facts; a later difference marks the
-- match stale. They run inside the guarded function, which sets the tenant.
CREATE FUNCTION public.discover_target_basis(p_tenant uuid, p_offering uuid, p_capability uuid)
RETURNS text LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN p_offering IS NOT NULL THEN (
      SELECT o.row_version::text FROM public.business_offering o WHERE o.tenant_id = p_tenant AND o.id = p_offering)
    ELSE (
      SELECT coalesce(c.archived_at::text, 'active') FROM public.business_capability c
      WHERE c.tenant_id = p_tenant AND c.id = p_capability)
    END
$$;

CREATE FUNCTION public.discover_evidence_count(p_tenant uuid, p_kind text, p_target uuid)
RETURNS integer LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT count(*)::int FROM public.evidence_record ev
  WHERE ev.tenant_id = p_tenant AND ev.subject_kind = p_kind AND ev.subject_id = p_target
$$;

CREATE FUNCTION public.discover_stale_reasons(p_tenant uuid, p_match uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  WITH m AS (
    SELECT om.* FROM public.opportunity_match om WHERE om.tenant_id = p_tenant AND om.id = p_match
  ), b AS (
    SELECT r.* FROM public.opportunity_score_revision r
    WHERE r.tenant_id = p_tenant AND r.opportunity_match_id = p_match
    ORDER BY r.revision DESC LIMIT 1
  )
  SELECT coalesce(jsonb_agg(reason ORDER BY reason), '[]'::jsonb) FROM (
    SELECT 'SIGNAL_REVISED' AS reason FROM b, m
      JOIN public.demand_signal s ON s.tenant_id = p_tenant AND s.id = m.demand_signal_id
      WHERE s.revision <> b.signal_revision
    UNION ALL
    SELECT 'SCORING_CONFIG_CHANGED' FROM b
      WHERE b.scoring_version <> (SELECT coalesce(max(sc.version), 0) FROM public.scoring_config sc WHERE sc.tenant_id = p_tenant)
    UNION ALL
    SELECT 'EVIDENCE_CHANGED' FROM b, m
      WHERE b.evidence_count <> public.discover_evidence_count(p_tenant,
        CASE WHEN m.offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
        coalesce(m.offering_id, m.capability_id))
    UNION ALL
    SELECT 'TARGET_CHANGED' FROM b, m
      WHERE b.target_basis <> public.discover_target_basis(p_tenant, m.offering_id, m.capability_id)
  ) changed(reason)
$$;

REVOKE EXECUTE ON FUNCTION public.discover_target_basis(uuid, uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.discover_evidence_count(uuid, text, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.discover_stale_reasons(uuid, uuid) FROM PUBLIC;
ALTER FUNCTION public.discover_target_basis(uuid, uuid, uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_evidence_count(uuid, text, uuid) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.discover_stale_reasons(uuid, uuid) OWNER TO demandda_workspace_guard;

-- Matches recorded before this migration have no revision, so they have no
-- basis to compare and are not reported stale until they are re-recorded.

CREATE OR REPLACE FUNCTION public.workspace_discover(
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
  link_capability_id uuid;
  link_offering_id uuid;
  for_rescore boolean := false;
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
              'demand', CASE WHEN m.requested_units IS NULL THEN NULL ELSE jsonb_build_object(
                'requestedUnits', m.requested_units::text,
                'windowStart', m.window_start,
                'windowEnd', m.window_end) END,
              'capacityState', m.capacity_state,
              -- The newest revision is current; matches recorded before revisions
              -- existed still show their original assessment.
              'feasibility', coalesce((
                SELECT jsonb_build_object('status', r.feasibility_status, 'reasons', r.reasons, 'requirements', r.requirements)
                FROM public.opportunity_score_revision r
                WHERE r.tenant_id = workspace_id AND r.opportunity_match_id = m.id
                ORDER BY r.revision DESC LIMIT 1
              ), (
                SELECT jsonb_build_object('status', f.status, 'reasons', f.reasons, 'requirements', f.requirements)
                FROM public.feasibility_assessment f
                WHERE f.tenant_id = workspace_id AND f.opportunity_match_id = m.id
              )),
              'stale', public.discover_stale_reasons(workspace_id, m.id),
              'rescoreCount', (
                SELECT greatest(count(*)::int - 1, 0) FROM public.opportunity_score_revision r
                WHERE r.tenant_id = workspace_id AND r.opportunity_match_id = m.id
              ),
              'scoredAt', (
                SELECT max(r.created_at) FROM public.opportunity_score_revision r
                WHERE r.tenant_id = workspace_id AND r.opportunity_match_id = m.id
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
      'capabilityLinks', coalesce((
        SELECT jsonb_agg(jsonb_build_object('capabilityId', l.capability_id, 'offeringId', l.offering_id,
          'offeringName', o.name, 'offeringActive', o.is_active) ORDER BY o.name, l.id)
        FROM public.capability_offering_link l
        JOIN public.business_offering o ON o.tenant_id = l.tenant_id AND o.id = l.offering_id
        WHERE l.tenant_id = workspace_id AND l.archived_at IS NULL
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

  IF operation NOT IN ('context', 'create_signal', 'revise_signal', 'record_match', 'record_decision', 'set_scoring_config',
      'link_capability', 'unlink_capability', 'record_rescore') THEN
    RETURN jsonb_build_object('code', 'INVALID_DISCOVER');
  END IF;

  IF operation IN ('create_signal', 'revise_signal', 'record_match', 'context') AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
    RETURN jsonb_build_object('code', 'DISCOVER_WRITE_FORBIDDEN');
  END IF;
  IF operation IN ('record_decision', 'link_capability', 'unlink_capability') AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER') THEN
    RETURN jsonb_build_object('code', 'DISCOVER_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'record_rescore' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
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
      -- A re-score reads the context of a match that already exists.
      for_rescore := coalesce((payload->>'forRescore')::boolean, false);

      IF NOT EXISTS (SELECT 1 FROM public.demand_signal WHERE id = signal_id AND tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'DEMAND_SIGNAL_NOT_FOUND';
      END IF;
      IF payload->>'targetKind' = 'OFFERING' THEN
        IF NOT EXISTS (SELECT 1 FROM public.business_offering WHERE id = target_id AND tenant_id = workspace_id) THEN
          RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
        END IF;
        IF NOT for_rescore AND EXISTS (SELECT 1 FROM public.opportunity_match WHERE tenant_id = workspace_id AND demand_signal_id = signal_id AND offering_id = target_id) THEN
          RAISE EXCEPTION 'MATCH_EXISTS';
        END IF;
      ELSE
        IF NOT EXISTS (SELECT 1 FROM public.business_capability WHERE id = target_id AND tenant_id = workspace_id) THEN
          RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
        END IF;
        IF NOT for_rescore AND EXISTS (SELECT 1 FROM public.opportunity_match WHERE tenant_id = workspace_id AND demand_signal_id = signal_id AND capability_id = target_id) THEN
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
        -- Active offerings linked to a capability. Their capacity, not the
        -- capability flag alone, decides whether the capability is verified.
        'linkedOfferings', coalesce((
          SELECT jsonb_agg(l.offering_id ORDER BY l.offering_id)
          FROM public.capability_offering_link l
          JOIN public.business_offering lo ON lo.tenant_id = l.tenant_id AND lo.id = l.offering_id
          WHERE l.tenant_id = workspace_id AND l.capability_id = target_id
            AND l.archived_at IS NULL AND lo.is_active
        ), '[]'::jsonb),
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
      -- A requested quantity and its window are recorded together, or not at all.
      IF (payload->>'requestedUnits' IS NULL) <> (payload->>'windowStart' IS NULL)
         OR (payload->>'requestedUnits' IS NULL) <> (payload->>'windowEnd' IS NULL)
         OR (payload->>'requestedUnits' IS NULL AND payload->>'capacityState' IS NOT NULL
             AND payload->>'capacityState' <> 'NOT_REQUESTED')
         OR (payload->>'requestedUnits' IS NOT NULL AND coalesce(payload->>'capacityState', '') NOT IN
             ('FEASIBLE', 'INSUFFICIENT', 'UNVERIFIED', 'UNKNOWN_QUANTITY', 'NO_CAPACITY')) THEN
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
        scoring_version, score_inputs, fit_score, feasibility_status,
        requested_units, window_start, window_end, capacity_state)
      VALUES (workspace_id, signal_id,
        CASE WHEN payload->>'targetKind' = 'OFFERING' THEN target_id END,
        CASE WHEN payload->>'targetKind' = 'CAPABILITY' THEN target_id END,
        (payload->>'scoringVersion')::integer, payload->'inputs',
        CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
        payload->>'feasibilityStatus',
        (payload->>'requestedUnits')::numeric,
        (payload->>'windowStart')::timestamptz,
        (payload->>'windowEnd')::timestamptz,
        coalesce(payload->>'capacityState', 'NOT_REQUESTED'))
      RETURNING id INTO new_match_id;
      INSERT INTO public.feasibility_assessment (tenant_id, opportunity_match_id, status, reasons, requirements)
      VALUES (workspace_id, new_match_id, payload->>'feasibilityStatus', payload->'reasons', payload->'requirements');
      -- The first revision is the basis that later re-scores compare against.
      INSERT INTO public.opportunity_score_revision (tenant_id, opportunity_match_id, revision, scoring_version,
        signal_revision, target_basis, evidence_count, capacity_state, fit_score, feasibility_status,
        reasons, requirements, score_inputs, actor_id)
      SELECT workspace_id, new_match_id, 1, (payload->>'scoringVersion')::integer, s.revision,
        public.discover_target_basis(workspace_id,
          CASE WHEN payload->>'targetKind' = 'OFFERING' THEN target_id END,
          CASE WHEN payload->>'targetKind' = 'CAPABILITY' THEN target_id END),
        public.discover_evidence_count(workspace_id, payload->>'targetKind', target_id),
        coalesce(payload->>'capacityState', 'NOT_REQUESTED'),
        CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
        payload->>'feasibilityStatus', payload->'reasons', payload->'requirements', payload->'inputs', actor_id
      FROM public.demand_signal s WHERE s.id = signal_id AND s.tenant_id = workspace_id;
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

    IF operation IN ('link_capability', 'unlink_capability') THEN
      IF coalesce(payload->>'capabilityId', '') !~ uuid_re
         OR coalesce(payload->>'offeringId', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      link_capability_id := (payload->>'capabilityId')::uuid;
      link_offering_id := (payload->>'offeringId')::uuid;

      IF operation = 'link_capability' THEN
        IF NOT EXISTS (SELECT 1 FROM public.business_capability WHERE id = link_capability_id AND tenant_id = workspace_id AND archived_at IS NULL) THEN
          RAISE EXCEPTION 'OPPORTUNITY_TARGET_NOT_FOUND';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.business_offering WHERE id = link_offering_id AND tenant_id = workspace_id AND is_active) THEN
          RAISE EXCEPTION 'OFFERING_NOT_FOUND';
        END IF;
        INSERT INTO public.capability_offering_link (tenant_id, capability_id, offering_id, actor_id)
        VALUES (workspace_id, link_capability_id, link_offering_id, actor_id)
        RETURNING id INTO new_id;
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'capability.offering_linked', 'capability_offering_link', new_id, audit_request_id);
        RETURN jsonb_build_object('data', jsonb_build_object('id', new_id,
          'capabilityId', link_capability_id, 'offeringId', link_offering_id));
      END IF;

      UPDATE public.capability_offering_link SET archived_at = statement_timestamp()
      WHERE tenant_id = workspace_id AND capability_id = link_capability_id
        AND offering_id = link_offering_id AND archived_at IS NULL
      RETURNING id INTO new_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'LINK_NOT_FOUND';
      END IF;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'capability.offering_unlinked', 'capability_offering_link', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id,
        'capabilityId', link_capability_id, 'offeringId', link_offering_id));
    END IF;

    IF operation = 'record_rescore' THEN
      IF coalesce(payload->>'matchId', '') !~ uuid_re
         OR coalesce(payload->>'scoringVersion', '') !~ '^[0-9]{1,6}$'
         OR payload->>'feasibilityStatus' NOT IN ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN')
         OR coalesce(payload->>'capacityState', '') NOT IN ('FEASIBLE', 'INSUFFICIENT', 'UNVERIFIED', 'UNKNOWN_QUANTITY', 'NO_CAPACITY', 'NOT_REQUESTED')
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
      match_id := (payload->>'matchId')::uuid;
      SELECT coalesce(max(sc.version), 0) INTO current_version FROM public.scoring_config sc WHERE sc.tenant_id = workspace_id;
      IF current_version <> (payload->>'scoringVersion')::integer THEN
        RAISE EXCEPTION 'SCORING_CONFIG_STALE';
      END IF;
      -- Lock the match so two re-scores cannot both claim the same revision.
      SELECT om.demand_signal_id, om.offering_id, om.capability_id INTO signal_id, link_offering_id, link_capability_id
      FROM public.opportunity_match om
      WHERE om.id = match_id AND om.tenant_id = workspace_id
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'MATCH_NOT_FOUND';
      END IF;
      -- Demand is fixed when the match is recorded; a re-score cannot add or drop it.
      IF (payload->>'capacityState' = 'NOT_REQUESTED') <> ((SELECT om.requested_units FROM public.opportunity_match om
          WHERE om.id = match_id AND om.tenant_id = workspace_id) IS NULL) THEN
        RAISE EXCEPTION 'INVALID_DISCOVER';
      END IF;
      SELECT coalesce(max(r.revision), 0) + 1 INTO new_version FROM public.opportunity_score_revision r
      WHERE r.tenant_id = workspace_id AND r.opportunity_match_id = match_id;
      INSERT INTO public.opportunity_score_revision (tenant_id, opportunity_match_id, revision, scoring_version,
        signal_revision, target_basis, evidence_count, capacity_state, fit_score, feasibility_status,
        reasons, requirements, score_inputs, actor_id)
      SELECT workspace_id, match_id, new_version, current_version, s.revision,
        public.discover_target_basis(workspace_id, link_offering_id, link_capability_id),
        public.discover_evidence_count(workspace_id,
          CASE WHEN link_offering_id IS NOT NULL THEN 'OFFERING' ELSE 'CAPABILITY' END,
          coalesce(link_offering_id, link_capability_id)),
        payload->>'capacityState',
        CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
        payload->>'feasibilityStatus', payload->'reasons', payload->'requirements', payload->'inputs', actor_id
      FROM public.demand_signal s WHERE s.id = signal_id AND s.tenant_id = workspace_id;
      UPDATE public.opportunity_match
      SET scoring_version = current_version, score_inputs = payload->'inputs',
          fit_score = CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
          feasibility_status = payload->>'feasibilityStatus', capacity_state = payload->>'capacityState'
      WHERE id = match_id AND tenant_id = workspace_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'discover.match_rescored', 'opportunity_match', match_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', match_id, 'revision', new_version,
        'fitScore', CASE WHEN jsonb_typeof(payload->'fitScore') = 'number' THEN (payload->>'fitScore')::integer END,
        'feasibilityStatus', payload->>'feasibilityStatus'));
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
