BEGIN;

-- S5 safe engagement. Drafts and approvals are immutable and bound to a SHA-256
-- envelope computed here. Consent is append-only and the latest entry decides.
-- A dispatch is authorized once per draft, in the same transaction that enqueues
-- its outbox event, and only while the approval matches the envelope, consent is
-- granted, the draft is unexpired, the kill switch is off and the connector is
-- enabled and verified. The outbox is claimed with FOR UPDATE SKIP LOCKED. A
-- result that is not known to have been sent becomes UNKNOWN_OUTCOME and is never
-- retried before it is reconciled. Every workspace write goes through the guarded
-- workspace_engagement function; the worker writes outbox results only through
-- the functions owned by demandda_engagement_worker.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'demandda_engagement_worker') THEN
    CREATE ROLE demandda_engagement_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

CREATE TABLE public.connector_config (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  provider varchar(32) NOT NULL CHECK (provider IN ('NRITAX_AI')),
  enabled boolean NOT NULL DEFAULT false,
  verified_until timestamptz NULL,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, provider)
);

CREATE TABLE public.engagement_kill_switch (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE RESTRICT,
  engaged boolean NOT NULL DEFAULT false,
  reason varchar(300) NOT NULL DEFAULT '' CHECK (length(reason) <= 300),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.lead (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  display_name varchar(120) NOT NULL CHECK (length(btrim(display_name)) >= 2),
  source_kind varchar(24) NOT NULL CHECK (source_kind IN ('REFERRAL', 'WEBSITE', 'PARTNER', 'OUTBOUND', 'OTHER')),
  attribution varchar(120) NOT NULL DEFAULT '' CHECK (length(attribution) <= 120),
  stage varchar(16) NOT NULL DEFAULT 'NEW' CHECK (stage IN ('NEW', 'QUALIFYING', 'QUALIFIED', 'QUOTED', 'BOOKED', 'WON', 'LOST', 'DISQUALIFIED')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.lead_stage_change (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  lead_id uuid NOT NULL,
  from_stage varchar(16) NOT NULL,
  to_stage varchar(16) NOT NULL,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE public.consent_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  lead_id uuid NOT NULL,
  purpose varchar(24) NOT NULL DEFAULT 'OUTREACH' CHECK (purpose IN ('OUTREACH')),
  status varchar(16) NOT NULL CHECK (status IN ('GRANTED', 'WITHDRAWN')),
  source varchar(120) NOT NULL CHECK (length(btrim(source)) > 0),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, id)
);
CREATE INDEX consent_record_latest_idx ON public.consent_record (tenant_id, lead_id, purpose, created_at DESC, id DESC);

CREATE TABLE public.engagement_draft (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  lead_id uuid NULL,
  destination varchar(200) NOT NULL CHECK (length(btrim(destination)) >= 3),
  payload varchar(4000) NOT NULL CHECK (length(btrim(payload)) >= 1),
  cost_micro bigint NOT NULL DEFAULT 0 CHECK (cost_micro >= 0 AND cost_micro <= 1000000000000000),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  policy_version varchar(32) NOT NULL DEFAULT 'v1' CHECK (length(policy_version) BETWEEN 1 AND 32),
  expires_at timestamptz NOT NULL,
  envelope_sha256 char(64) NOT NULL CHECK (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES public.lead(tenant_id, id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.approval_review (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  draft_id uuid NOT NULL,
  envelope_sha256 char(64) NOT NULL CHECK (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  decision varchar(8) NOT NULL CHECK (decision IN ('APPROVE', 'REJECT')),
  reason varchar(300) NOT NULL DEFAULT '' CHECK (length(reason) <= 300),
  reviewer_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, draft_id) REFERENCES public.engagement_draft(tenant_id, id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, draft_id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.dispatch_authorization (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  draft_id uuid NOT NULL,
  approval_review_id uuid NOT NULL,
  consent_record_id uuid NOT NULL,
  envelope_sha256 char(64) NOT NULL CHECK (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  authorized_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, draft_id) REFERENCES public.engagement_draft(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, approval_review_id) REFERENCES public.approval_review(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, consent_record_id) REFERENCES public.consent_record(tenant_id, id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, draft_id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.outbox_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  dispatch_authorization_id uuid NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'IN_FLIGHT', 'SENT', 'UNKNOWN_OUTCOME', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  lease_owner varchar(120) NULL CHECK (lease_owner IS NULL OR length(lease_owner) BETWEEN 1 AND 120),
  lease_expires_at timestamptz NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provider_reference varchar(120) NULL,
  last_error varchar(300) NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'IN_FLIGHT') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, dispatch_authorization_id) REFERENCES public.dispatch_authorization(tenant_id, id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, dispatch_authorization_id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX outbox_event_claim_idx ON public.outbox_event (status, next_attempt_at, id);

-- Lead stages. Terminal stages accept no further transitions.
CREATE FUNCTION public.lead_may_transition(from_stage text, to_stage text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO pg_catalog
AS $$
  SELECT CASE from_stage
    WHEN 'NEW' THEN to_stage IN ('QUALIFYING', 'LOST', 'DISQUALIFIED')
    WHEN 'QUALIFYING' THEN to_stage IN ('QUALIFIED', 'LOST', 'DISQUALIFIED')
    WHEN 'QUALIFIED' THEN to_stage IN ('QUOTED', 'BOOKED', 'LOST', 'DISQUALIFIED')
    WHEN 'QUOTED' THEN to_stage IN ('BOOKED', 'WON', 'LOST', 'DISQUALIFIED')
    WHEN 'BOOKED' THEN to_stage IN ('WON', 'LOST', 'DISQUALIFIED')
    ELSE false
  END
$$;

-- Canonical envelope: the fields a reviewer approves, hashed in the database.
CREATE FUNCTION public.engagement_envelope_sha256(
  p_tenant uuid, p_draft uuid, p_destination text, p_payload text, p_cost bigint,
  p_currency text, p_policy text, p_expires timestamptz
) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO pg_catalog
SET TimeZone TO 'UTC'
AS $$
  SELECT encode(sha256(convert_to(jsonb_build_object(
      'tenantId', p_tenant, 'draftId', p_draft, 'destination', p_destination,
      'payload', p_payload, 'costMicro', p_cost::text, 'currency', p_currency,
      'policyVersion', p_policy,
      'expiresAt', to_char(p_expires AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text,
    'UTF8')), 'hex')
$$;

-- Append-only history. Drafts, reviews, consent, stage changes and authorizations
-- are never updated, deleted or truncated.
CREATE FUNCTION public.reject_engagement_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'engagement history is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER engagement_draft_append_only BEFORE UPDATE OR DELETE ON public.engagement_draft
  FOR EACH ROW EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER approval_review_append_only BEFORE UPDATE OR DELETE ON public.approval_review
  FOR EACH ROW EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER consent_record_append_only BEFORE UPDATE OR DELETE ON public.consent_record
  FOR EACH ROW EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER lead_stage_change_append_only BEFORE UPDATE OR DELETE ON public.lead_stage_change
  FOR EACH ROW EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER dispatch_authorization_append_only BEFORE UPDATE OR DELETE ON public.dispatch_authorization
  FOR EACH ROW EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER engagement_draft_no_truncate BEFORE TRUNCATE ON public.engagement_draft
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER approval_review_no_truncate BEFORE TRUNCATE ON public.approval_review
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER consent_record_no_truncate BEFORE TRUNCATE ON public.consent_record
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER lead_stage_change_no_truncate BEFORE TRUNCATE ON public.lead_stage_change
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_engagement_history_mutation();
CREATE TRIGGER dispatch_authorization_no_truncate BEFORE TRUNCATE ON public.dispatch_authorization
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_engagement_history_mutation();

ALTER TABLE public.connector_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connector_config FORCE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_kill_switch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_kill_switch FORCE ROW LEVEL SECURITY;
ALTER TABLE public.lead ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lead FORCE ROW LEVEL SECURITY;
ALTER TABLE public.lead_stage_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lead_stage_change FORCE ROW LEVEL SECURITY;
ALTER TABLE public.consent_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consent_record FORCE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_draft ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.engagement_draft FORCE ROW LEVEL SECURITY;
ALTER TABLE public.approval_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.approval_review FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dispatch_authorization ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dispatch_authorization FORCE ROW LEVEL SECURITY;
ALTER TABLE public.outbox_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbox_event FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.connector_config, public.engagement_kill_switch, public.lead, public.lead_stage_change,
  public.consent_record, public.engagement_draft, public.approval_review, public.dispatch_authorization,
  public.outbox_event FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON public.connector_config, public.engagement_kill_switch TO demandda_workspace_guard;
GRANT SELECT, INSERT ON public.lead, public.lead_stage_change, public.consent_record, public.engagement_draft,
  public.approval_review, public.dispatch_authorization, public.outbox_event TO demandda_workspace_guard;
GRANT UPDATE (display_name, stage, revision, updated_at) ON public.lead TO demandda_workspace_guard;

GRANT SELECT ON public.connector_config, public.engagement_kill_switch, public.engagement_draft,
  public.approval_review, public.dispatch_authorization, public.consent_record TO demandda_engagement_worker;
GRANT SELECT, UPDATE ON public.outbox_event TO demandda_engagement_worker;

CREATE POLICY connector_config_guard ON public.connector_config TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY engagement_kill_switch_guard ON public.engagement_kill_switch TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY lead_guard ON public.lead TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY lead_stage_change_guard ON public.lead_stage_change TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY consent_record_guard ON public.consent_record TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY engagement_draft_guard ON public.engagement_draft TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY approval_review_guard ON public.approval_review TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY dispatch_authorization_guard ON public.dispatch_authorization TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY outbox_event_guard ON public.outbox_event TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The worker role sees every tenant's outbox and kill switch, because it claims
-- work across tenants. It can change outbox state and nothing else.
CREATE POLICY connector_config_worker ON public.connector_config TO demandda_engagement_worker USING (true);
CREATE POLICY engagement_kill_switch_worker ON public.engagement_kill_switch TO demandda_engagement_worker USING (true);
CREATE POLICY consent_record_worker ON public.consent_record TO demandda_engagement_worker USING (true);
CREATE POLICY engagement_draft_worker ON public.engagement_draft TO demandda_engagement_worker USING (true);
CREATE POLICY approval_review_worker ON public.approval_review TO demandda_engagement_worker USING (true);
CREATE POLICY dispatch_authorization_worker ON public.dispatch_authorization TO demandda_engagement_worker USING (true);
CREATE POLICY outbox_event_worker ON public.outbox_event TO demandda_engagement_worker USING (true) WITH CHECK (true);

CREATE POLICY audit_event_engagement_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND (
      (action IN ('engagement.lead_created', 'engagement.lead_stage_changed') AND object_type = 'lead')
      OR (action = 'engagement.consent_recorded' AND object_type = 'consent_record')
      OR (action = 'engagement.draft_created' AND object_type = 'engagement_draft')
      OR (action = 'engagement.draft_reviewed' AND object_type = 'approval_review')
      OR (action = 'engagement.dispatch_authorized' AND object_type = 'dispatch_authorization')
      OR (action IN ('engagement.kill_switch_set', 'engagement.connector_set') AND object_type IN ('engagement_kill_switch', 'connector_config'))
    )
  );

-- Worker results are audited as system actions. The worker can record nothing else.
CREATE POLICY audit_event_engagement_worker ON public.audit_event FOR INSERT TO demandda_engagement_worker
  WITH CHECK (
    actor_type = 'SYSTEM' AND actor_id IS NULL
    AND action IN ('engagement.outbox_sent', 'engagement.outbox_failed', 'engagement.outbox_unknown', 'engagement.outbox_reconciled')
    AND object_type = 'outbox_event'
  );
GRANT INSERT ON public.audit_event TO demandda_engagement_worker;

-- Guarded admission for every engagement write and the snapshot read.
CREATE FUNCTION public.workspace_engagement(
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
  draft_row public.engagement_draft%ROWTYPE;
  review_row public.approval_review%ROWTYPE;
  lead_row public.lead%ROWTYPE;
  new_id uuid;
  latest_consent text;
  latest_consent_id uuid;
  kill_engaged boolean;
  connector_ok boolean;
  now_at timestamptz := statement_timestamp();
  leads_json jsonb;
  drafts_json jsonb;
  consents_json jsonb;
  outbox_json jsonb;
  switch_json jsonb;
  connector_json jsonb;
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

  IF operation NOT IN ('list', 'create_lead', 'transition_lead', 'record_consent', 'create_draft',
    'review_draft', 'dispatch_draft', 'set_kill_switch', 'set_connector', 'set_connector_verification') THEN
    RETURN jsonb_build_object('code', 'INVALID_ENGAGEMENT');
  END IF;
  IF operation <> 'list' AND (audit_request_id IS NULL OR audit_request_id = '') THEN
    RETURN jsonb_build_object('code', 'INVALID_ENGAGEMENT');
  END IF;

  BEGIN
    IF operation <> 'list' THEN
      PERFORM 1 FROM public.tenant WHERE id = workspace_id AND status = 'ACTIVE' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'WORKSPACE_SUSPENDED';
      END IF;
    END IF;

    SELECT m.role INTO actor_role FROM public.tenant_member m
    WHERE m.id = actor_id AND m.tenant_id = workspace_id AND m.status = 'ACTIVE';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'WORKSPACE_NOT_FOUND';
    END IF;
    IF operation <> 'list' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR') THEN
      RAISE EXCEPTION 'ENGAGEMENT_WRITE_FORBIDDEN';
    END IF;
    IF operation IN ('set_kill_switch', 'set_connector', 'set_connector_verification', 'dispatch_draft')
       AND actor_role NOT IN ('OWNER', 'ADMIN') THEN
      RAISE EXCEPTION 'ENGAGEMENT_WRITE_FORBIDDEN';
    END IF;
    IF operation = 'review_draft' AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER') THEN
      RAISE EXCEPTION 'ENGAGEMENT_WRITE_FORBIDDEN';
    END IF;

    IF operation = 'list' THEN
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'displayName', l.display_name, 'sourceKind', l.source_kind,
          'attribution', l.attribution, 'stage', l.stage, 'revision', l.revision, 'updatedAt', l.updated_at)
          ORDER BY l.updated_at DESC, l.id), '[]'::jsonb)
        INTO leads_json
        FROM (SELECT * FROM public.lead ll WHERE ll.tenant_id = workspace_id ORDER BY ll.updated_at DESC, ll.id LIMIT 100) l;

      SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'leadId', d.lead_id, 'destination', d.destination,
          'costMicro', d.cost_micro::text, 'currency', d.currency, 'expiresAt', d.expires_at,
          'envelopeSha256', d.envelope_sha256,
          'review', (SELECT jsonb_build_object('decision', r.decision, 'reviewerId', r.reviewer_id)
            FROM public.approval_review r WHERE r.draft_id = d.id AND r.tenant_id = workspace_id),
          'dispatched', EXISTS (SELECT 1 FROM public.dispatch_authorization a WHERE a.draft_id = d.id AND a.tenant_id = workspace_id))
          ORDER BY d.created_at DESC, d.id), '[]'::jsonb)
        INTO drafts_json
        FROM (SELECT * FROM public.engagement_draft dd WHERE dd.tenant_id = workspace_id ORDER BY dd.created_at DESC, dd.id LIMIT 50) d;

      SELECT coalesce(jsonb_agg(jsonb_build_object('leadId', c.lead_id, 'status', c.status, 'recordedAt', c.created_at)
          ORDER BY c.lead_id), '[]'::jsonb)
        INTO consents_json
        FROM (SELECT DISTINCT ON (cc.lead_id) cc.* FROM public.consent_record cc
          WHERE cc.tenant_id = workspace_id AND cc.purpose = 'OUTREACH'
          ORDER BY cc.lead_id, cc.created_at DESC, cc.id DESC) c;

      SELECT coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'status', o.status, 'attempts', o.attempts,
          'providerReference', o.provider_reference, 'lastError', o.last_error, 'updatedAt', o.updated_at)
          ORDER BY o.updated_at DESC, o.id), '[]'::jsonb)
        INTO outbox_json
        FROM (SELECT * FROM public.outbox_event oo WHERE oo.tenant_id = workspace_id ORDER BY oo.updated_at DESC, oo.id LIMIT 50) o;

      SELECT jsonb_build_object('engaged', coalesce((SELECT k.engaged FROM public.engagement_kill_switch k WHERE k.tenant_id = workspace_id), false),
        'reason', coalesce((SELECT k.reason FROM public.engagement_kill_switch k WHERE k.tenant_id = workspace_id), ''))
        INTO switch_json;

      SELECT coalesce(jsonb_agg(jsonb_build_object('provider', c.provider, 'enabled', c.enabled,
          'verifiedUntil', c.verified_until, 'live', c.enabled AND c.verified_until > statement_timestamp())
          ORDER BY c.provider), '[]'::jsonb)
        INTO connector_json
        FROM public.connector_config c WHERE c.tenant_id = workspace_id;

      RETURN jsonb_build_object('data', jsonb_build_object('leads', leads_json, 'drafts', drafts_json,
        'consents', consents_json, 'outbox', outbox_json, 'killSwitch', switch_json, 'connectors', connector_json));
    END IF;

    IF operation = 'create_lead' THEN
      IF length(btrim(coalesce(payload->>'displayName', ''))) NOT BETWEEN 2 AND 120
         OR coalesce(payload->>'sourceKind', '') NOT IN ('REFERRAL', 'WEBSITE', 'PARTNER', 'OUTBOUND', 'OTHER')
         OR length(coalesce(payload->>'attribution', '')) > 120 THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      INSERT INTO public.lead (tenant_id, display_name, source_kind, attribution, created_by)
      VALUES (workspace_id, btrim(payload->>'displayName'), payload->>'sourceKind',
        coalesce(payload->>'attribution', ''), actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.lead_created', 'lead', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'stage', 'NEW'));
    END IF;

    IF operation = 'transition_lead' THEN
      IF coalesce(payload->>'leadId', '') !~ uuid_re OR coalesce(payload->>'revision', '') !~ digits_re THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      target_id := (payload->>'leadId')::uuid;
      SELECT * INTO lead_row FROM public.lead l WHERE l.id = target_id AND l.tenant_id = workspace_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'LEAD_NOT_FOUND';
      END IF;
      IF lead_row.revision <> (payload->>'revision')::integer THEN
        RAISE EXCEPTION 'AI_CONFLICT';
      END IF;
      IF NOT public.lead_may_transition(lead_row.stage, payload->>'toStage') THEN
        RAISE EXCEPTION 'LEAD_TRANSITION_INVALID';
      END IF;
      UPDATE public.lead SET stage = payload->>'toStage', revision = revision + 1, updated_at = clock_timestamp()
        WHERE id = target_id AND tenant_id = workspace_id;
      INSERT INTO public.lead_stage_change (tenant_id, lead_id, from_stage, to_stage, actor_id)
      VALUES (workspace_id, target_id, lead_row.stage, payload->>'toStage', actor_id);
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.lead_stage_changed', 'lead', target_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', target_id, 'stage', payload->>'toStage',
        'revision', lead_row.revision + 1));
    END IF;

    IF operation = 'record_consent' THEN
      IF coalesce(payload->>'leadId', '') !~ uuid_re
         OR coalesce(payload->>'status', '') NOT IN ('GRANTED', 'WITHDRAWN')
         OR length(btrim(coalesce(payload->>'source', ''))) NOT BETWEEN 1 AND 120 THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      target_id := (payload->>'leadId')::uuid;
      PERFORM 1 FROM public.lead l WHERE l.id = target_id AND l.tenant_id = workspace_id FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'LEAD_NOT_FOUND';
      END IF;
      INSERT INTO public.consent_record (tenant_id, lead_id, status, source, recorded_by)
      VALUES (workspace_id, target_id, payload->>'status', btrim(payload->>'source'), actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.consent_recorded', 'consent_record', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'status', payload->>'status'));
    END IF;

    IF operation = 'create_draft' THEN
      IF coalesce(payload->>'destination', '') = '' OR length(btrim(payload->>'destination')) NOT BETWEEN 3 AND 200
         OR length(btrim(coalesce(payload->>'payload', ''))) NOT BETWEEN 1 AND 4000
         OR coalesce(payload->>'costMicro', '') !~ digits_re
         OR coalesce(payload->>'currency', '') !~ '^[A-Z]{3}$'
         OR coalesce(payload->>'policyVersion', 'v1') !~ '^[A-Za-z0-9._-]{1,32}$'
         OR coalesce(payload->>'expiresAt', '') = ''
         OR (payload->>'expiresAt')::timestamptz <= now_at
         OR (payload->>'expiresAt')::timestamptz > now_at + interval '30 days' THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      IF payload->>'leadId' IS NOT NULL AND payload->>'leadId' !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      -- The draft id is fixed before the envelope is hashed, so the hashed draftId
      -- is the stored row id.
      new_id := gen_random_uuid();
      INSERT INTO public.engagement_draft (id, tenant_id, lead_id, destination, payload, cost_micro, currency,
        policy_version, expires_at, envelope_sha256, created_by)
      VALUES (new_id, workspace_id,
        nullif(payload->>'leadId', '')::uuid,
        btrim(payload->>'destination'),
        payload->>'payload',
        (payload->>'costMicro')::bigint,
        payload->>'currency',
        coalesce(payload->>'policyVersion', 'v1'),
        (payload->>'expiresAt')::timestamptz,
        public.engagement_envelope_sha256(workspace_id, new_id, btrim(payload->>'destination'),
          payload->>'payload', (payload->>'costMicro')::bigint, payload->>'currency',
          coalesce(payload->>'policyVersion', 'v1'), (payload->>'expiresAt')::timestamptz),
        actor_id);
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.draft_created', 'engagement_draft', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id));
    END IF;

    IF operation = 'review_draft' THEN
      IF coalesce(payload->>'draftId', '') !~ uuid_re OR coalesce(payload->>'decision', '') NOT IN ('APPROVE', 'REJECT')
         OR length(coalesce(payload->>'reason', '')) > 300 THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      target_id := (payload->>'draftId')::uuid;
      SELECT * INTO draft_row FROM public.engagement_draft d WHERE d.id = target_id AND d.tenant_id = workspace_id FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'DRAFT_NOT_FOUND';
      END IF;
      IF draft_row.created_by = actor_id THEN
        RAISE EXCEPTION 'SEPARATION_OF_DUTIES';
      END IF;
      IF draft_row.expires_at <= now_at THEN
        RAISE EXCEPTION 'DRAFT_EXPIRED';
      END IF;
      INSERT INTO public.approval_review (tenant_id, draft_id, envelope_sha256, decision, reason, reviewer_id)
      VALUES (workspace_id, target_id, draft_row.envelope_sha256, payload->>'decision',
        coalesce(payload->>'reason', ''), actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.draft_reviewed', 'approval_review', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'decision', payload->>'decision'));
    END IF;

    IF operation = 'dispatch_draft' THEN
      IF coalesce(payload->>'draftId', '') !~ uuid_re THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      target_id := (payload->>'draftId')::uuid;
      SELECT * INTO draft_row FROM public.engagement_draft d WHERE d.id = target_id AND d.tenant_id = workspace_id FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'DRAFT_NOT_FOUND';
      END IF;
      IF EXISTS (SELECT 1 FROM public.dispatch_authorization a WHERE a.draft_id = target_id AND a.tenant_id = workspace_id) THEN
        RAISE EXCEPTION 'DISPATCH_ALREADY_AUTHORIZED';
      END IF;
      SELECT * INTO review_row FROM public.approval_review r WHERE r.draft_id = target_id AND r.tenant_id = workspace_id;
      IF NOT FOUND OR review_row.decision <> 'APPROVE' OR review_row.envelope_sha256 <> draft_row.envelope_sha256 THEN
        RAISE EXCEPTION 'APPROVAL_REQUIRED';
      END IF;
      IF draft_row.expires_at <= now_at THEN
        RAISE EXCEPTION 'DRAFT_EXPIRED';
      END IF;
      SELECT coalesce(k.engaged, false) INTO kill_engaged FROM public.engagement_kill_switch k WHERE k.tenant_id = workspace_id;
      IF coalesce(kill_engaged, false) THEN
        RAISE EXCEPTION 'KILL_SWITCH_ENGAGED';
      END IF;
      SELECT EXISTS (SELECT 1 FROM public.connector_config c
        WHERE c.tenant_id = workspace_id AND c.provider = 'NRITAX_AI' AND c.enabled
          AND c.verified_until > now_at)
        INTO connector_ok;
      IF NOT connector_ok THEN
        RAISE EXCEPTION 'CONNECTOR_UNVERIFIED';
      END IF;
      IF draft_row.lead_id IS NULL THEN
        RAISE EXCEPTION 'CONSENT_REQUIRED';
      END IF;
      SELECT c.status, c.id INTO latest_consent, latest_consent_id FROM public.consent_record c
        WHERE c.tenant_id = workspace_id AND c.lead_id = draft_row.lead_id AND c.purpose = 'OUTREACH'
        ORDER BY c.created_at DESC, c.id DESC LIMIT 1;
      IF latest_consent IS DISTINCT FROM 'GRANTED' THEN
        RAISE EXCEPTION 'CONSENT_REQUIRED';
      END IF;
      INSERT INTO public.dispatch_authorization (tenant_id, draft_id, approval_review_id, consent_record_id,
        envelope_sha256, authorized_by)
      VALUES (workspace_id, target_id, review_row.id, latest_consent_id, draft_row.envelope_sha256, actor_id)
      RETURNING id INTO new_id;
      INSERT INTO public.outbox_event (tenant_id, dispatch_authorization_id, status)
      VALUES (workspace_id, new_id, 'PENDING');
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.dispatch_authorized', 'dispatch_authorization', new_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', new_id, 'status', 'PENDING'));
    END IF;

    IF operation = 'set_kill_switch' THEN
      IF jsonb_typeof(payload->'engaged') IS DISTINCT FROM 'boolean'
         OR length(coalesce(payload->>'reason', '')) > 300 THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      INSERT INTO public.engagement_kill_switch (tenant_id, engaged, reason, updated_by, updated_at)
      VALUES (workspace_id, (payload->>'engaged')::boolean, coalesce(payload->>'reason', ''), actor_id, clock_timestamp())
      ON CONFLICT (tenant_id) DO UPDATE SET engaged = EXCLUDED.engaged, reason = EXCLUDED.reason,
        updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.kill_switch_set', 'engagement_kill_switch', workspace_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('engaged', (payload->>'engaged')::boolean));
    END IF;

    IF operation = 'set_connector' THEN
      IF coalesce(payload->>'provider', '') NOT IN ('NRITAX_AI') OR jsonb_typeof(payload->'enabled') IS DISTINCT FROM 'boolean' THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      INSERT INTO public.connector_config (tenant_id, provider, enabled, updated_by, updated_at)
      VALUES (workspace_id, payload->>'provider', (payload->>'enabled')::boolean, actor_id, clock_timestamp())
      ON CONFLICT (tenant_id, provider) DO UPDATE SET enabled = EXCLUDED.enabled,
        updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.connector_set', 'connector_config', workspace_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('provider', payload->>'provider', 'enabled', (payload->>'enabled')::boolean));
    END IF;

    IF operation = 'set_connector_verification' THEN
      -- Verification is recorded only with an explicit expiry no more than 90 days away.
      IF coalesce(payload->>'provider', '') NOT IN ('NRITAX_AI')
         OR coalesce(payload->>'verifiedUntil', '') = ''
         OR (payload->>'verifiedUntil')::timestamptz <= now_at
         OR (payload->>'verifiedUntil')::timestamptz > now_at + interval '90 days' THEN
        RAISE EXCEPTION 'INVALID_ENGAGEMENT';
      END IF;
      INSERT INTO public.connector_config (tenant_id, provider, enabled, verified_until, updated_by, updated_at)
      VALUES (workspace_id, payload->>'provider', false, (payload->>'verifiedUntil')::timestamptz, actor_id, clock_timestamp())
      ON CONFLICT (tenant_id, provider) DO UPDATE SET verified_until = EXCLUDED.verified_until,
        updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.connector_set', 'connector_config', workspace_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('provider', payload->>'provider',
        'verifiedUntil', payload->>'verifiedUntil'));
    END IF;

    RAISE EXCEPTION 'INVALID_ENGAGEMENT';
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'AI_CONFLICT');
    WHEN check_violation OR invalid_text_representation OR invalid_datetime_format
      OR datetime_field_overflow OR numeric_value_out_of_range OR foreign_key_violation THEN
      RETURN jsonb_build_object('code', 'INVALID_ENGAGEMENT');
  END;

  RETURN jsonb_build_object('code', 'INVALID_ENGAGEMENT');
END $$;

-- Worker: claim pending work across tenants. Skips rows another worker holds,
-- and nothing for a tenant whose kill switch is engaged.
CREATE FUNCTION public.engagement_claim_outbox(
  worker text,
  batch_size integer,
  lease_seconds integer
) RETURNS TABLE (outbox_id uuid, tenant_id uuid, dispatch_authorization_id uuid, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
BEGIN
  IF worker IS NULL OR length(worker) NOT BETWEEN 1 AND 120
     OR batch_size NOT BETWEEN 1 AND 50 OR lease_seconds NOT BETWEEN 10 AND 900 THEN
    RAISE EXCEPTION 'INVALID_ENGAGEMENT';
  END IF;
  RETURN QUERY
  WITH candidate AS (
    SELECT o.id FROM public.outbox_event o
    WHERE o.status = 'PENDING'
      AND o.next_attempt_at <= clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM public.engagement_kill_switch k
        WHERE k.tenant_id = o.tenant_id AND k.engaged)
    ORDER BY o.next_attempt_at, o.id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outbox_event o
    SET status = 'IN_FLIGHT',
        attempts = o.attempts + 1,
        lease_owner = worker,
        lease_expires_at = clock_timestamp() + make_interval(secs => lease_seconds),
        updated_at = clock_timestamp()
    FROM candidate c
    WHERE o.id = c.id
    RETURNING o.id, o.tenant_id, o.dispatch_authorization_id, o.attempts;
END $$;

-- Worker: expire leases whose holder vanished. The send may have happened, so
-- the row becomes UNKNOWN_OUTCOME and is not retried until reconciled.
CREATE FUNCTION public.engagement_expire_leases()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  expired integer;
BEGIN
  WITH expiring AS (
    UPDATE public.outbox_event o
      SET status = 'UNKNOWN_OUTCOME', lease_owner = NULL, lease_expires_at = NULL,
          last_error = 'lease expired before a result was recorded', updated_at = clock_timestamp()
      WHERE o.status = 'IN_FLIGHT' AND o.lease_expires_at < clock_timestamp()
      RETURNING o.id
  )
  SELECT count(*)::integer INTO expired FROM expiring;
  RETURN expired;
END $$;

-- Worker: record the outcome of one attempt that holds the lease.
--   SENT         -> SENT, with the provider reference.
--   NOT_SENT     -> PENDING with backoff, or FAILED once attempts are spent.
--   UNKNOWN      -> UNKNOWN_OUTCOME; never retried automatically.
CREATE FUNCTION public.engagement_record_outcome(
  worker text,
  outbox_id uuid,
  outcome text,
  reference_text text,
  error_text text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  row_state public.outbox_event%ROWTYPE;
  next_status text;
  action_name text;
BEGIN
  IF outcome NOT IN ('SENT', 'NOT_SENT', 'UNKNOWN') THEN
    RAISE EXCEPTION 'INVALID_ENGAGEMENT';
  END IF;
  SELECT * INTO row_state FROM public.outbox_event o
    WHERE o.id = outbox_id AND o.status = 'IN_FLIGHT' AND o.lease_owner = worker
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'OUTBOX_LEASE_LOST';
  END IF;

  IF outcome = 'SENT' THEN
    next_status := 'SENT';
    action_name := 'engagement.outbox_sent';
  ELSIF outcome = 'UNKNOWN' THEN
    next_status := 'UNKNOWN_OUTCOME';
    action_name := 'engagement.outbox_unknown';
  ELSIF row_state.attempts >= row_state.max_attempts THEN
    next_status := 'FAILED';
    action_name := 'engagement.outbox_failed';
  ELSE
    next_status := 'PENDING';
    action_name := 'engagement.outbox_failed';
  END IF;

  UPDATE public.outbox_event o
    SET status = next_status,
        lease_owner = NULL,
        lease_expires_at = NULL,
        provider_reference = CASE WHEN outcome = 'SENT' THEN left(reference_text, 120) ELSE o.provider_reference END,
        last_error = left(coalesce(error_text, ''), 300),
        next_attempt_at = CASE WHEN next_status = 'PENDING'
          THEN clock_timestamp() + make_interval(mins => least(60, power(2, row_state.attempts)::integer))
          ELSE o.next_attempt_at END,
        updated_at = clock_timestamp()
    WHERE o.id = outbox_id;

  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (row_state.tenant_id, 'SYSTEM', NULL, action_name, 'outbox_event', outbox_id,
    'engagement-worker-' || outbox_id::text);
  RETURN next_status;
END $$;

-- Worker: reconcile an UNKNOWN_OUTCOME row against the provider's own record.
-- Only a determined answer moves it: SENT, or NOT_SENT which returns it to PENDING.
CREATE FUNCTION public.engagement_reconcile_outbox(
  worker text,
  outbox_id uuid,
  determined text,
  reference_text text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  row_state public.outbox_event%ROWTYPE;
BEGIN
  IF worker IS NULL OR length(worker) NOT BETWEEN 1 AND 120 OR determined NOT IN ('SENT', 'NOT_SENT') THEN
    RAISE EXCEPTION 'INVALID_ENGAGEMENT';
  END IF;
  SELECT * INTO row_state FROM public.outbox_event o WHERE o.id = outbox_id AND o.status = 'UNKNOWN_OUTCOME' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'OUTBOX_NOT_RECONCILABLE';
  END IF;
  UPDATE public.outbox_event o
    SET status = CASE WHEN determined = 'SENT' THEN 'SENT' ELSE 'PENDING' END,
        provider_reference = CASE WHEN determined = 'SENT' THEN left(reference_text, 120) ELSE o.provider_reference END,
        last_error = CASE WHEN determined = 'SENT' THEN NULL ELSE 'reconciled: not sent' END,
        next_attempt_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE o.id = outbox_id;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (row_state.tenant_id, 'SYSTEM', NULL, 'engagement.outbox_reconciled', 'outbox_event', outbox_id,
    'engagement-worker-' || outbox_id::text);
  RETURN CASE WHEN determined = 'SENT' THEN 'SENT' ELSE 'PENDING' END;
END $$;

ALTER FUNCTION public.workspace_engagement(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.workspace_engagement(text, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_engagement(text, uuid, text, jsonb, text) TO demandda_identity;
GRANT EXECUTE ON FUNCTION public.lead_may_transition(text, text) TO demandda_workspace_guard;
GRANT EXECUTE ON FUNCTION public.engagement_envelope_sha256(uuid, uuid, text, text, bigint, text, text, timestamptz) TO demandda_workspace_guard;

ALTER FUNCTION public.engagement_claim_outbox(text, integer, integer) OWNER TO demandda_engagement_worker;
ALTER FUNCTION public.engagement_expire_leases() OWNER TO demandda_engagement_worker;
ALTER FUNCTION public.engagement_record_outcome(text, uuid, text, text, text) OWNER TO demandda_engagement_worker;
ALTER FUNCTION public.engagement_reconcile_outbox(text, uuid, text, text) OWNER TO demandda_engagement_worker;
REVOKE EXECUTE ON FUNCTION public.engagement_claim_outbox(text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.engagement_expire_leases() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.engagement_record_outcome(text, uuid, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.engagement_reconcile_outbox(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.engagement_claim_outbox(text, integer, integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.engagement_expire_leases() TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.engagement_record_outcome(text, uuid, text, text, text) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.engagement_reconcile_outbox(text, uuid, text, text) TO demandda_engagement_worker;

COMMIT;
