BEGIN;

-- Phase 4: live outreach channels on top of the S5 engagement pipeline. Drafts,
-- approvals bound to the envelope, consent and the kill switch are unchanged. A
-- draft's destination names its channel ("email:", "whatsapp:", "linkedin:"),
-- and the envelope covers destination and payload, so the channel and subject
-- are approved with the message. This migration adds tenant-specific channel
-- connectors (credentials stay on the worker, referenced by name), a
-- suppression list, delivery events, rate limits applied at claim time, and a
-- manual-send queue for LinkedIn. NRITAX.AI dispatch is untouched and its claim
-- now ignores channel rows.

-- 1. Channel connectors. ---------------------------------------------------------

ALTER TABLE public.connector_config DROP CONSTRAINT connector_config_provider_check;
ALTER TABLE public.connector_config
  ADD CONSTRAINT connector_config_provider_check CHECK (provider IN ('NRITAX_AI', 'EMAIL_SMTP', 'EMAIL_GMAIL',
    'EMAIL_MICROSOFT', 'WHATSAPP_CLOUD', 'LINKEDIN_MANUAL')),
  ADD COLUMN credential_ref varchar(48)
    CHECK (credential_ref IS NULL OR credential_ref ~ '^[A-Z][A-Z0-9_]{1,47}$'),
  ADD COLUMN sender_identity varchar(200)
    CHECK (sender_identity IS NULL OR length(btrim(sender_identity)) BETWEEN 3 AND 200),
  ADD COLUMN hourly_limit integer NOT NULL DEFAULT 20 CHECK (hourly_limit BETWEEN 1 AND 1000),
  ADD COLUMN daily_limit integer NOT NULL DEFAULT 100 CHECK (daily_limit BETWEEN 1 AND 10000),
  ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(settings) = 'object' AND pg_column_size(settings) <= 2048);

ALTER TABLE public.connector_webhook_receipt DROP CONSTRAINT connector_webhook_receipt_provider_check;
ALTER TABLE public.connector_webhook_receipt
  ADD CONSTRAINT connector_webhook_receipt_provider_check CHECK (provider IN ('NRITAX_AI', 'WHATSAPP_CLOUD'));

CREATE FUNCTION public.outreach_provider_channel(p_provider text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT CASE
    WHEN p_provider IN ('EMAIL_SMTP', 'EMAIL_GMAIL', 'EMAIL_MICROSOFT') THEN 'EMAIL'
    WHEN p_provider = 'WHATSAPP_CLOUD' THEN 'WHATSAPP'
    WHEN p_provider = 'LINKEDIN_MANUAL' THEN 'LINKEDIN'
    ELSE NULL END
$$;
GRANT EXECUTE ON FUNCTION public.outreach_provider_channel(text) TO demandda_workspace_guard, demandda_engagement_worker;

-- At most one enabled provider per channel and tenant, so routing is unambiguous.
CREATE UNIQUE INDEX connector_config_enabled_channel_key
  ON public.connector_config (tenant_id, public.outreach_provider_channel(provider))
  WHERE enabled AND provider <> 'NRITAX_AI';

-- 2. Outbox rows know their provider and recipient. --------------------------------

ALTER TABLE public.outbox_event
  ADD COLUMN provider varchar(32)
    CHECK (provider IS NULL OR provider IN ('EMAIL_SMTP', 'EMAIL_GMAIL', 'EMAIL_MICROSOFT', 'WHATSAPP_CLOUD', 'LINKEDIN_MANUAL')),
  ADD COLUMN recipient_hash char(64) CHECK (recipient_hash IS NULL OR recipient_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT outbox_event_channel_recipient_check CHECK ((provider IS NULL) = (recipient_hash IS NULL));
CREATE INDEX outbox_event_tenant_provider_idx ON public.outbox_event (tenant_id, provider, updated_at)
  WHERE provider IS NOT NULL;
CREATE INDEX outbox_event_tenant_reference_idx ON public.outbox_event (tenant_id, provider_reference)
  WHERE provider_reference IS NOT NULL;
-- Members mark LinkedIn messages sent by hand (or cancel them).
GRANT UPDATE (status, provider_reference, last_error, updated_at) ON public.outbox_event TO demandda_workspace_guard;

-- 3. Suppression list. --------------------------------------------------------------

CREATE TABLE public.outreach_suppression (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  channel varchar(12) NOT NULL CHECK (channel IN ('EMAIL', 'WHATSAPP', 'LINKEDIN')),
  recipient_hash char(64) NOT NULL CHECK (recipient_hash ~ '^[0-9a-f]{64}$'),
  address_hint varchar(80) NOT NULL DEFAULT '',
  reason varchar(16) NOT NULL CHECK (reason IN ('UNSUBSCRIBED', 'BOUNCED', 'COMPLAINED', 'OPTED_OUT', 'MANUAL')),
  source varchar(120) NOT NULL CHECK (length(btrim(source)) > 0),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lifted_at timestamptz,
  lifted_by uuid,
  lift_reason varchar(300),
  UNIQUE (tenant_id, id),
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL))
);
CREATE UNIQUE INDEX outreach_suppression_active_key
  ON public.outreach_suppression (tenant_id, channel, recipient_hash) WHERE lifted_at IS NULL;

-- 4. Delivery events. -----------------------------------------------------------------

CREATE TABLE public.outreach_delivery_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  outbox_id uuid,
  channel varchar(12) NOT NULL CHECK (channel IN ('EMAIL', 'WHATSAPP', 'LINKEDIN')),
  event varchar(16) NOT NULL CHECK (event IN ('DELIVERED', 'READ', 'BOUNCED', 'COMPLAINED', 'FAILED',
    'OPTED_OUT', 'MANUAL_SENT', 'UNSUBSCRIBED')),
  provider_reference varchar(120),
  detail varchar(300) NOT NULL DEFAULT '',
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, outbox_id) REFERENCES public.outbox_event (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX outreach_delivery_event_tenant_idx ON public.outreach_delivery_event (tenant_id, recorded_at);
CREATE TRIGGER outreach_delivery_event_append_only BEFORE UPDATE OR DELETE ON public.outreach_delivery_event
  FOR EACH ROW EXECUTE FUNCTION public.reject_engagement_history_mutation();

-- 5. Row-level security, grants and audit. ------------------------------------------------

ALTER TABLE public.outreach_suppression ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_suppression FORCE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_delivery_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_delivery_event FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.outreach_suppression, public.outreach_delivery_event FROM PUBLIC;
GRANT SELECT, INSERT ON public.outreach_suppression, public.outreach_delivery_event TO demandda_workspace_guard;
GRANT UPDATE (lifted_at, lifted_by, lift_reason) ON public.outreach_suppression TO demandda_workspace_guard;
GRANT SELECT ON public.outreach_suppression TO demandda_engagement_worker;
CREATE POLICY outreach_suppression_guard ON public.outreach_suppression TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY outreach_delivery_event_guard ON public.outreach_delivery_event TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- The worker reads suppressions for every tenant it claims for, like the rest of S5.
CREATE POLICY outreach_suppression_worker ON public.outreach_suppression FOR SELECT TO demandda_engagement_worker
  USING (true);

CREATE POLICY audit_event_outreach_member_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'MEMBER'
    AND ((action = 'outreach.channel_set' AND object_type = 'connector_config')
      OR (action IN ('outreach.suppressed', 'outreach.suppression_lifted') AND object_type = 'outreach_suppression')
      OR (action IN ('outreach.manual_sent', 'outreach.manual_cancelled', 'outreach.bounce_recorded') AND object_type = 'outbox_event'))
  );
CREATE POLICY audit_event_outreach_system_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM' AND actor_id IS NULL
    AND ((action IN ('outreach.unsubscribed', 'outreach.opted_out') AND object_type = 'outreach_suppression')
      OR (action = 'outreach.delivery_recorded' AND object_type = 'outreach_delivery_event'))
  );

-- 6. Claims. -------------------------------------------------------------------------------

-- The S5 claim now leaves channel rows to the channel claim below.
CREATE OR REPLACE FUNCTION public.engagement_claim_outbox(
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
      AND o.provider IS NULL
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

-- Channel claim. Suppressed recipients fail without a send. Rows over their
-- connector's hourly or daily limit stay PENDING and spend no attempt. LinkedIn
-- rows are never claimed: a person sends them.
CREATE FUNCTION public.outreach_claim_outbox(
  worker text,
  batch_size integer,
  lease_seconds integer
) RETURNS TABLE (outbox_id uuid, tenant_id uuid, dispatch_authorization_id uuid, attempts integer, provider text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF worker IS NULL OR length(worker) NOT BETWEEN 1 AND 120
     OR batch_size NOT BETWEEN 1 AND 50 OR lease_seconds NOT BETWEEN 10 AND 900 THEN
    RAISE EXCEPTION 'INVALID_ENGAGEMENT';
  END IF;

  WITH suppressed AS (
    UPDATE public.outbox_event o
      SET status = 'FAILED', last_error = 'RECIPIENT_SUPPRESSED', updated_at = clock_timestamp()
      WHERE o.status = 'PENDING' AND o.provider IS NOT NULL
        AND EXISTS (SELECT 1 FROM public.outreach_suppression s
          WHERE s.tenant_id = o.tenant_id AND s.channel = public.outreach_provider_channel(o.provider)
            AND s.recipient_hash = o.recipient_hash AND s.lifted_at IS NULL)
      RETURNING o.tenant_id, o.id
  )
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  SELECT s.tenant_id, 'SYSTEM', NULL, 'engagement.outbox_failed', 'outbox_event', s.id,
    'outreach-suppressed-' || s.id::text
  FROM suppressed s;

  WITH eligible AS (
    SELECT o.id, o.tenant_id, o.provider, o.next_attempt_at,
           row_number() OVER (PARTITION BY o.tenant_id, o.provider ORDER BY o.next_attempt_at, o.id) AS rn
    FROM public.outbox_event o
    JOIN public.connector_config c ON c.tenant_id = o.tenant_id AND c.provider = o.provider
      AND c.enabled AND c.verified_until > clock_timestamp()
    WHERE o.status = 'PENDING' AND o.provider IS NOT NULL AND o.provider <> 'LINKEDIN_MANUAL'
      AND o.next_attempt_at <= clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM public.engagement_kill_switch k WHERE k.tenant_id = o.tenant_id AND k.engaged)
  ), usage AS (
    SELECT u.tenant_id, u.provider,
      count(*) FILTER (WHERE u.updated_at > clock_timestamp() - interval '1 hour') AS last_hour,
      count(*) FILTER (WHERE u.updated_at > clock_timestamp() - interval '1 day') AS last_day
    FROM public.outbox_event u
    WHERE u.provider IS NOT NULL AND u.status IN ('SENT', 'IN_FLIGHT', 'UNKNOWN_OUTCOME')
      AND u.updated_at > clock_timestamp() - interval '1 day'
    GROUP BY u.tenant_id, u.provider
  )
  SELECT array_agg(e.id ORDER BY e.next_attempt_at, e.id) INTO v_ids
  FROM (
    SELECT e.* FROM eligible e
    JOIN public.connector_config c ON c.tenant_id = e.tenant_id AND c.provider = e.provider
    LEFT JOIN usage u ON u.tenant_id = e.tenant_id AND u.provider = e.provider
    WHERE e.rn + coalesce(u.last_hour, 0) <= c.hourly_limit
      AND e.rn + coalesce(u.last_day, 0) <= c.daily_limit
    ORDER BY e.next_attempt_at, e.id
    LIMIT batch_size
  ) e;

  IF v_ids IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH locked AS (
    SELECT o.id FROM public.outbox_event o
    WHERE o.id = ANY (v_ids) AND o.status = 'PENDING'
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outbox_event o
    SET status = 'IN_FLIGHT', attempts = o.attempts + 1, lease_owner = worker,
        lease_expires_at = clock_timestamp() + make_interval(secs => lease_seconds),
        updated_at = clock_timestamp()
    FROM locked l
    WHERE o.id = l.id
    RETURNING o.id, o.tenant_id, o.dispatch_authorization_id, o.attempts, o.provider::text;
END $$;

-- The message and connector settings for one row this worker holds. Credentials
-- are returned by reference only.
CREATE FUNCTION public.outreach_message(worker text, p_outbox_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  v_result jsonb;
BEGIN
  SELECT jsonb_build_object('outboxId', o.id, 'tenantId', o.tenant_id, 'provider', o.provider,
      'channel', public.outreach_provider_channel(o.provider), 'recipientHash', o.recipient_hash,
      'destination', d.destination, 'payload', d.payload,
      'credentialRef', c.credential_ref, 'senderIdentity', c.sender_identity, 'accountRef', c.account_ref,
      'settings', c.settings)
    INTO v_result
  FROM public.outbox_event o
  JOIN public.dispatch_authorization a ON a.tenant_id = o.tenant_id AND a.id = o.dispatch_authorization_id
  JOIN public.engagement_draft d ON d.tenant_id = a.tenant_id AND d.id = a.draft_id
  JOIN public.connector_config c ON c.tenant_id = o.tenant_id AND c.provider = o.provider
  WHERE o.id = p_outbox_id AND o.status = 'IN_FLIGHT' AND o.lease_owner = worker AND o.provider IS NOT NULL;
  IF v_result IS NULL THEN
    RETURN jsonb_build_object('code', 'OUTBOX_LEASE_LOST');
  END IF;
  RETURN jsonb_build_object('data', v_result);
END $$;

-- 7. Member function. -------------------------------------------------------------------

CREATE FUNCTION public.workspace_outreach(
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
  v_in jsonb := payload;
  v_id uuid;
  v_draft record;
  v_review record;
  v_provider text;
  v_channel text;
  v_consent text;
  v_consent_id uuid;
  v_outbox record;
  v_new uuid;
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
      'channels', coalesce((
        SELECT jsonb_agg(jsonb_build_object('provider', c.provider,
          'channel', public.outreach_provider_channel(c.provider), 'enabled', c.enabled,
          'verifiedUntil', c.verified_until, 'credentialRef', c.credential_ref,
          'senderIdentity', c.sender_identity, 'accountRef', c.account_ref,
          'hourlyLimit', c.hourly_limit, 'dailyLimit', c.daily_limit, 'settings', c.settings) ORDER BY c.provider)
        FROM public.connector_config c WHERE c.tenant_id = workspace_id AND c.provider <> 'NRITAX_AI'
      ), '[]'::jsonb),
      'killSwitch', coalesce((SELECT k.engaged FROM public.engagement_kill_switch k WHERE k.tenant_id = workspace_id), false),
      'readyToDispatch', coalesce((
        SELECT jsonb_agg(jsonb_build_object('draftId', d.id, 'destination', d.destination, 'payload', d.payload,
          'leadId', d.lead_id, 'expiresAt', d.expires_at) ORDER BY d.created_at DESC)
        FROM public.engagement_draft d
        JOIN public.approval_review r ON r.tenant_id = d.tenant_id AND r.draft_id = d.id
          AND r.decision = 'APPROVE' AND r.envelope_sha256 = d.envelope_sha256
        WHERE d.tenant_id = workspace_id AND d.expires_at > statement_timestamp()
          AND lower(split_part(d.destination, ':', 1)) IN ('email', 'whatsapp', 'linkedin')
          AND NOT EXISTS (SELECT 1 FROM public.dispatch_authorization a WHERE a.tenant_id = d.tenant_id AND a.draft_id = d.id)
      ), '[]'::jsonb),
      'manualQueue', coalesce((
        SELECT jsonb_agg(jsonb_build_object('outboxId', o.id, 'destination', d.destination, 'payload', d.payload,
          'createdAt', o.created_at) ORDER BY o.created_at)
        FROM public.outbox_event o
        JOIN public.dispatch_authorization a ON a.tenant_id = o.tenant_id AND a.id = o.dispatch_authorization_id
        JOIN public.engagement_draft d ON d.tenant_id = a.tenant_id AND d.id = a.draft_id
        WHERE o.tenant_id = workspace_id AND o.provider = 'LINKEDIN_MANUAL' AND o.status = 'PENDING'
      ), '[]'::jsonb),
      'recent', coalesce((
        SELECT jsonb_agg(jsonb_build_object('outboxId', o.id, 'provider', o.provider,
          'channel', public.outreach_provider_channel(o.provider), 'destination', d.destination,
          'status', o.status, 'attempts', o.attempts, 'lastError', o.last_error,
          'providerReference', o.provider_reference, 'updatedAt', o.updated_at,
          'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('event', e.event, 'detail', e.detail,
              'occurredAt', e.occurred_at) ORDER BY e.occurred_at DESC), '[]'::jsonb)
            FROM public.outreach_delivery_event e WHERE e.tenant_id = o.tenant_id AND e.outbox_id = o.id))
          ORDER BY o.updated_at DESC, o.id)
        FROM (SELECT * FROM public.outbox_event x WHERE x.tenant_id = workspace_id AND x.provider IS NOT NULL
              ORDER BY x.updated_at DESC, x.id LIMIT 50) o
        JOIN public.dispatch_authorization a ON a.tenant_id = o.tenant_id AND a.id = o.dispatch_authorization_id
        JOIN public.engagement_draft d ON d.tenant_id = a.tenant_id AND d.id = a.draft_id
      ), '[]'::jsonb),
      'suppressions', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', s.id, 'channel', s.channel, 'addressHint', s.address_hint,
          'reason', s.reason, 'source', s.source, 'createdAt', s.created_at) ORDER BY s.created_at DESC)
        FROM (SELECT * FROM public.outreach_suppression x WHERE x.tenant_id = workspace_id AND x.lifted_at IS NULL
              ORDER BY x.created_at DESC LIMIT 200) s
      ), '[]'::jsonb),
      'role', actor_role
    ));
  END IF;

  IF operation NOT IN ('set_channel', 'set_channel_verification', 'dispatch', 'suppress', 'lift_suppression',
      'mark_manual_sent', 'cancel_manual', 'record_bounce') THEN
    RETURN jsonb_build_object('code', 'INVALID_OUTREACH');
  END IF;
  IF workspace_status = 'SUSPENDED' THEN
    RETURN jsonb_build_object('code', 'WORKSPACE_SUSPENDED');
  END IF;
  IF audit_request_id IS NULL OR audit_request_id = '' THEN
    RETURN jsonb_build_object('code', 'INVALID_OUTREACH');
  END IF;
  IF operation IN ('set_channel', 'set_channel_verification', 'dispatch') AND actor_role NOT IN ('OWNER', 'ADMIN') THEN
    RETURN jsonb_build_object('code', 'OUTREACH_WRITE_FORBIDDEN');
  END IF;
  IF operation = 'lift_suppression' AND actor_role <> 'OWNER' THEN
    RETURN jsonb_build_object('code', 'OUTREACH_WRITE_FORBIDDEN');
  END IF;
  IF operation IN ('suppress', 'record_bounce', 'mark_manual_sent', 'cancel_manual')
     AND actor_role NOT IN ('OWNER', 'ADMIN', 'REVIEWER') THEN
    RETURN jsonb_build_object('code', 'OUTREACH_WRITE_FORBIDDEN');
  END IF;

  BEGIN
    IF operation = 'set_channel' THEN
      IF coalesce(v_in->>'provider', '') NOT IN ('EMAIL_SMTP', 'EMAIL_GMAIL', 'EMAIL_MICROSOFT', 'WHATSAPP_CLOUD', 'LINKEDIN_MANUAL')
         OR jsonb_typeof(v_in->'enabled') IS DISTINCT FROM 'boolean'
         OR coalesce(v_in->>'hourlyLimit', '') !~ '^[0-9]{1,4}$' OR coalesce(v_in->>'dailyLimit', '') !~ '^[0-9]{1,5}$'
         OR (v_in->>'provider' <> 'LINKEDIN_MANUAL' AND coalesce(v_in->>'credentialRef', '') = '')
         OR (v_in->>'provider' = 'WHATSAPP_CLOUD' AND coalesce(v_in->>'accountRef', '') = '')
         OR (v_in->>'provider' LIKE 'EMAIL_%' AND coalesce(v_in->>'senderIdentity', '') = '')
         OR (v_in->'settings' IS NOT NULL AND jsonb_typeof(v_in->'settings') <> 'object') THEN
        RAISE EXCEPTION 'INVALID_OUTREACH';
      END IF;
      INSERT INTO public.connector_config (tenant_id, provider, enabled, credential_ref, sender_identity, account_ref,
        hourly_limit, daily_limit, settings, updated_by, updated_at)
      VALUES (workspace_id, v_in->>'provider', (v_in->>'enabled')::boolean, nullif(v_in->>'credentialRef', ''),
        nullif(btrim(coalesce(v_in->>'senderIdentity', '')), ''), nullif(btrim(coalesce(v_in->>'accountRef', '')), ''),
        (v_in->>'hourlyLimit')::integer, (v_in->>'dailyLimit')::integer, coalesce(v_in->'settings', '{}'::jsonb),
        actor_id, clock_timestamp())
      ON CONFLICT (tenant_id, provider) DO UPDATE SET enabled = EXCLUDED.enabled,
        credential_ref = EXCLUDED.credential_ref, sender_identity = EXCLUDED.sender_identity,
        account_ref = EXCLUDED.account_ref, hourly_limit = EXCLUDED.hourly_limit, daily_limit = EXCLUDED.daily_limit,
        settings = EXCLUDED.settings, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.channel_set', 'connector_config', workspace_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('provider', v_in->>'provider', 'enabled', (v_in->>'enabled')::boolean));
    END IF;

    IF operation = 'set_channel_verification' THEN
      -- Verification records that a person tested the connector end to end, with
      -- an explicit expiry no more than 90 days away.
      IF coalesce(v_in->>'provider', '') NOT IN ('EMAIL_SMTP', 'EMAIL_GMAIL', 'EMAIL_MICROSOFT', 'WHATSAPP_CLOUD', 'LINKEDIN_MANUAL')
         OR coalesce(v_in->>'verifiedUntil', '') = ''
         OR (v_in->>'verifiedUntil')::timestamptz <= statement_timestamp()
         OR (v_in->>'verifiedUntil')::timestamptz > statement_timestamp() + interval '90 days' THEN
        RAISE EXCEPTION 'INVALID_OUTREACH';
      END IF;
      UPDATE public.connector_config SET verified_until = (v_in->>'verifiedUntil')::timestamptz,
        updated_by = actor_id, updated_at = clock_timestamp()
      WHERE tenant_id = workspace_id AND provider = v_in->>'provider';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'CHANNEL_NOT_CONFIGURED';
      END IF;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.channel_set', 'connector_config', workspace_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('provider', v_in->>'provider', 'verifiedUntil', v_in->>'verifiedUntil'));
    END IF;

    IF operation = 'dispatch' THEN
      IF coalesce(v_in->>'draftId', '') !~ uuid_re OR v_in->>'channel' NOT IN ('EMAIL', 'WHATSAPP', 'LINKEDIN')
         OR coalesce(v_in->>'recipientHash', '') !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'INVALID_OUTREACH';
      END IF;
      v_channel := v_in->>'channel';
      SELECT * INTO v_draft FROM public.engagement_draft d WHERE d.tenant_id = workspace_id AND d.id = (v_in->>'draftId')::uuid;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'DRAFT_NOT_FOUND';
      END IF;
      IF lower(split_part(v_draft.destination, ':', 1)) <> lower(v_channel) THEN
        RAISE EXCEPTION 'CHANNEL_MISMATCH';
      END IF;
      IF EXISTS (SELECT 1 FROM public.dispatch_authorization a WHERE a.tenant_id = workspace_id AND a.draft_id = v_draft.id) THEN
        RAISE EXCEPTION 'DISPATCH_ALREADY_AUTHORIZED';
      END IF;
      SELECT * INTO v_review FROM public.approval_review r WHERE r.tenant_id = workspace_id AND r.draft_id = v_draft.id;
      IF NOT FOUND OR v_review.decision <> 'APPROVE' OR v_review.envelope_sha256 <> v_draft.envelope_sha256 THEN
        RAISE EXCEPTION 'APPROVAL_REQUIRED';
      END IF;
      IF v_draft.expires_at <= statement_timestamp() THEN
        RAISE EXCEPTION 'DRAFT_EXPIRED';
      END IF;
      IF coalesce((SELECT k.engaged FROM public.engagement_kill_switch k WHERE k.tenant_id = workspace_id), false) THEN
        RAISE EXCEPTION 'KILL_SWITCH_ENGAGED';
      END IF;
      SELECT c.provider INTO v_provider FROM public.connector_config c
      WHERE c.tenant_id = workspace_id AND c.enabled AND public.outreach_provider_channel(c.provider) = v_channel
        AND (c.provider = 'LINKEDIN_MANUAL' OR c.verified_until > statement_timestamp());
      IF v_provider IS NULL THEN
        RAISE EXCEPTION 'CHANNEL_NOT_READY';
      END IF;
      IF v_draft.lead_id IS NULL THEN
        RAISE EXCEPTION 'CONSENT_REQUIRED';
      END IF;
      SELECT c.status, c.id INTO v_consent, v_consent_id FROM public.consent_record c
      WHERE c.tenant_id = workspace_id AND c.lead_id = v_draft.lead_id AND c.purpose = 'OUTREACH'
      ORDER BY c.created_at DESC, c.id DESC LIMIT 1;
      IF v_consent IS DISTINCT FROM 'GRANTED' THEN
        RAISE EXCEPTION 'CONSENT_REQUIRED';
      END IF;
      IF EXISTS (SELECT 1 FROM public.outreach_suppression s WHERE s.tenant_id = workspace_id AND s.channel = v_channel
                 AND s.recipient_hash = v_in->>'recipientHash' AND s.lifted_at IS NULL) THEN
        RAISE EXCEPTION 'RECIPIENT_SUPPRESSED';
      END IF;
      INSERT INTO public.dispatch_authorization (tenant_id, draft_id, approval_review_id, consent_record_id,
        envelope_sha256, authorized_by)
      VALUES (workspace_id, v_draft.id, v_review.id, v_consent_id, v_draft.envelope_sha256, actor_id)
      RETURNING id INTO v_new;
      INSERT INTO public.outbox_event (tenant_id, dispatch_authorization_id, status, provider, recipient_hash)
      VALUES (workspace_id, v_new, 'PENDING', v_provider, v_in->>'recipientHash');
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'engagement.dispatch_authorized', 'dispatch_authorization', v_new, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_new, 'provider', v_provider,
        'status', CASE WHEN v_provider = 'LINKEDIN_MANUAL' THEN 'MANUAL_SEND_REQUIRED' ELSE 'PENDING' END));
    END IF;

    IF operation = 'suppress' THEN
      IF v_in->>'channel' NOT IN ('EMAIL', 'WHATSAPP', 'LINKEDIN')
         OR coalesce(v_in->>'recipientHash', '') !~ '^[0-9a-f]{64}$'
         OR v_in->>'reason' NOT IN ('MANUAL', 'BOUNCED', 'COMPLAINED')
         OR length(coalesce(v_in->>'addressHint', '')) > 80 THEN
        RAISE EXCEPTION 'INVALID_OUTREACH';
      END IF;
      INSERT INTO public.outreach_suppression (tenant_id, channel, recipient_hash, address_hint, reason, source, created_by)
      VALUES (workspace_id, v_in->>'channel', v_in->>'recipientHash', coalesce(v_in->>'addressHint', ''),
        v_in->>'reason', 'member', actor_id)
      ON CONFLICT (tenant_id, channel, recipient_hash) WHERE lifted_at IS NULL DO NOTHING
      RETURNING id INTO v_new;
      IF v_new IS NOT NULL THEN
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.suppressed', 'outreach_suppression', v_new, audit_request_id);
      END IF;
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_new, 'alreadySuppressed', v_new IS NULL));
    END IF;

    IF operation = 'lift_suppression' THEN
      IF coalesce(v_in->>'suppressionId', '') !~ uuid_re OR length(btrim(coalesce(v_in->>'reason', ''))) NOT BETWEEN 5 AND 300 THEN
        RAISE EXCEPTION 'INVALID_OUTREACH';
      END IF;
      v_id := (v_in->>'suppressionId')::uuid;
      UPDATE public.outreach_suppression SET lifted_at = clock_timestamp(), lifted_by = actor_id,
        lift_reason = btrim(v_in->>'reason')
      WHERE tenant_id = workspace_id AND id = v_id AND lifted_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'SUPPRESSION_NOT_FOUND';
      END IF;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.suppression_lifted', 'outreach_suppression', v_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_id));
    END IF;

    -- The remaining operations act on one outbox row of this workspace.
    IF coalesce(v_in->>'outboxId', '') !~ uuid_re THEN
      RAISE EXCEPTION 'INVALID_OUTREACH';
    END IF;
    v_id := (v_in->>'outboxId')::uuid;
    SELECT o.* INTO v_outbox FROM public.outbox_event o WHERE o.tenant_id = workspace_id AND o.id = v_id FOR UPDATE;
    IF NOT FOUND OR v_outbox.provider IS NULL THEN
      RAISE EXCEPTION 'OUTBOX_NOT_FOUND';
    END IF;

    IF operation IN ('mark_manual_sent', 'cancel_manual') THEN
      IF v_outbox.provider <> 'LINKEDIN_MANUAL' OR v_outbox.status <> 'PENDING' THEN
        RAISE EXCEPTION 'NOT_IN_MANUAL_QUEUE';
      END IF;
      IF operation = 'mark_manual_sent' THEN
        UPDATE public.outbox_event SET status = 'SENT', provider_reference = 'manual-' || actor_id::text,
          last_error = NULL, updated_at = clock_timestamp()
        WHERE tenant_id = workspace_id AND id = v_id;
        INSERT INTO public.outreach_delivery_event (tenant_id, outbox_id, channel, event, provider_reference, detail, occurred_at)
        VALUES (workspace_id, v_id, 'LINKEDIN', 'MANUAL_SENT', 'manual-' || actor_id::text, 'Sent by a member', clock_timestamp());
        INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
        VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.manual_sent', 'outbox_event', v_id, audit_request_id);
        RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'status', 'SENT'));
      END IF;
      UPDATE public.outbox_event SET status = 'FAILED', last_error = 'CANCELLED_BY_MEMBER', updated_at = clock_timestamp()
      WHERE tenant_id = workspace_id AND id = v_id;
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.manual_cancelled', 'outbox_event', v_id, audit_request_id);
      RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'status', 'FAILED'));
    END IF;

    -- record_bounce: a member records an email bounce reported to the sender.
    IF public.outreach_provider_channel(v_outbox.provider) <> 'EMAIL' OR v_outbox.status <> 'SENT'
       OR length(coalesce(v_in->>'detail', '')) > 300 THEN
      RAISE EXCEPTION 'INVALID_OUTREACH';
    END IF;
    INSERT INTO public.outreach_delivery_event (tenant_id, outbox_id, channel, event, provider_reference, detail, occurred_at)
    VALUES (workspace_id, v_id, 'EMAIL', 'BOUNCED', v_outbox.provider_reference, coalesce(v_in->>'detail', ''), clock_timestamp());
    INSERT INTO public.outreach_suppression (tenant_id, channel, recipient_hash, reason, source, created_by)
    VALUES (workspace_id, 'EMAIL', v_outbox.recipient_hash, 'BOUNCED', 'member bounce report', actor_id)
    ON CONFLICT (tenant_id, channel, recipient_hash) WHERE lifted_at IS NULL DO NOTHING;
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (workspace_id, 'MEMBER', actor_id, 'outreach.bounce_recorded', 'outbox_event', v_id, audit_request_id);
    RETURN jsonb_build_object('data', jsonb_build_object('id', v_id, 'event', 'BOUNCED'));
  EXCEPTION
    WHEN raise_exception THEN
      RETURN jsonb_build_object('code', SQLERRM);
    WHEN unique_violation THEN
      RETURN jsonb_build_object('code', 'CHANNEL_ALREADY_ENABLED');
    WHEN check_violation OR invalid_text_representation OR datetime_field_overflow OR numeric_value_out_of_range THEN
      RETURN jsonb_build_object('code', 'INVALID_OUTREACH');
  END;
END $$;

-- 8. Public entry points (called by the API after it verified a signature). -------------

-- One-click unsubscribe. The API verifies the HMAC token first; this records it.
CREATE FUNCTION public.outreach_unsubscribe(p_tenant_id uuid, p_channel text, p_recipient_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_new uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_channel NOT IN ('EMAIL', 'WHATSAPP', 'LINKEDIN')
     OR coalesce(p_recipient_hash, '') !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('code', 'INVALID_OUTREACH');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = p_tenant_id) THEN
    RETURN jsonb_build_object('code', 'TENANT_NOT_FOUND');
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  INSERT INTO public.outreach_suppression (tenant_id, channel, recipient_hash, reason, source)
  VALUES (p_tenant_id, p_channel, p_recipient_hash, 'UNSUBSCRIBED', 'recipient unsubscribe link')
  ON CONFLICT (tenant_id, channel, recipient_hash) WHERE lifted_at IS NULL DO NOTHING
  RETURNING id INTO v_new;
  IF v_new IS NOT NULL THEN
    INSERT INTO public.outreach_delivery_event (tenant_id, channel, event, detail, occurred_at)
    VALUES (p_tenant_id, p_channel, 'UNSUBSCRIBED', 'Recipient unsubscribed', clock_timestamp());
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES (p_tenant_id, 'SYSTEM', NULL, 'outreach.unsubscribed', 'outreach_suppression', v_new, 'unsubscribe-' || v_new::text);
  END IF;
  RETURN jsonb_build_object('data', jsonb_build_object('suppressed', true));
END $$;

-- A delivery receipt or opt-out from a provider webhook, after the API verified
-- the provider's signature. The connector binding maps the provider account to
-- one tenant; the receipt table refuses a replayed event id.
CREATE FUNCTION public.outreach_record_delivery(p_provider text, p_account text, p_event_id text,
  p_payload_sha256 text, p_reference text, p_event text, p_detail text, p_occurred_at timestamptz,
  p_recipient_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_tenant uuid;
  v_channel text;
  v_outbox_id uuid;
  v_outbox_hash text;
  v_hash text;
  v_event uuid;
BEGIN
  IF p_provider <> 'WHATSAPP_CLOUD' OR coalesce(p_account, '') = '' OR coalesce(p_event_id, '') = ''
     OR length(p_event_id) > 128 OR coalesce(p_payload_sha256, '') !~ '^[0-9a-f]{64}$'
     OR p_event NOT IN ('DELIVERED', 'READ', 'FAILED', 'OPTED_OUT', 'BOUNCED', 'COMPLAINED')
     OR p_occurred_at IS NULL OR (p_reference IS NULL AND p_recipient_hash IS NULL) THEN
    RETURN jsonb_build_object('code', 'INVALID_OUTREACH');
  END IF;
  SELECT c.tenant_id INTO v_tenant FROM public.connector_config c
  WHERE c.provider = p_provider AND c.account_ref = p_account AND c.enabled;
  IF v_tenant IS NULL THEN
    RETURN jsonb_build_object('code', 'CONNECTOR_NOT_BOUND');
  END IF;
  PERFORM set_config('app.tenant_id', v_tenant::text, true);
  v_channel := public.outreach_provider_channel(p_provider);

  BEGIN
    INSERT INTO public.connector_webhook_receipt (tenant_id, provider, event_id, payload_sha256)
    VALUES (v_tenant, p_provider, p_event_id, p_payload_sha256);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('code', 'DUPLICATE_EVENT');
  END;

  IF p_reference IS NOT NULL THEN
    SELECT o.id, o.recipient_hash INTO v_outbox_id, v_outbox_hash FROM public.outbox_event o
    WHERE o.tenant_id = v_tenant AND o.provider = p_provider AND o.provider_reference = left(p_reference, 120);
  END IF;
  v_hash := coalesce(v_outbox_hash, p_recipient_hash);

  INSERT INTO public.outreach_delivery_event (tenant_id, outbox_id, channel, event, provider_reference, detail, occurred_at)
  VALUES (v_tenant, v_outbox_id, v_channel, p_event, left(p_reference, 120), left(coalesce(p_detail, ''), 300), p_occurred_at)
  RETURNING id INTO v_event;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (v_tenant, 'SYSTEM', NULL, 'outreach.delivery_recorded', 'outreach_delivery_event', v_event, 'delivery-' || v_event::text);

  IF p_event IN ('OPTED_OUT', 'BOUNCED', 'COMPLAINED') AND v_hash IS NOT NULL THEN
    INSERT INTO public.outreach_suppression (tenant_id, channel, recipient_hash, reason, source)
    VALUES (v_tenant, v_channel, v_hash, p_event, 'provider webhook')
    ON CONFLICT (tenant_id, channel, recipient_hash) WHERE lifted_at IS NULL DO NOTHING;
  END IF;
  RETURN jsonb_build_object('data', jsonb_build_object('eventId', v_event, 'matched', v_outbox_id IS NOT NULL));
END $$;

-- 9. Ownership and grants. --------------------------------------------------------------

ALTER FUNCTION public.outreach_provider_channel(text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.engagement_claim_outbox(text, integer, integer) OWNER TO demandda_engagement_worker;
ALTER FUNCTION public.outreach_claim_outbox(text, integer, integer) OWNER TO demandda_engagement_worker;
ALTER FUNCTION public.outreach_message(text, uuid) OWNER TO demandda_engagement_worker;
ALTER FUNCTION public.workspace_outreach(text, uuid, text, jsonb, text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.outreach_unsubscribe(uuid, text, text) OWNER TO demandda_workspace_guard;
ALTER FUNCTION public.outreach_record_delivery(text, text, text, text, text, text, text, timestamptz, text) OWNER TO demandda_workspace_guard;

REVOKE ALL ON FUNCTION public.outreach_claim_outbox(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.outreach_message(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_outreach(text, uuid, text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.outreach_unsubscribe(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.outreach_record_delivery(text, text, text, text, text, text, text, timestamptz, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.outreach_claim_outbox(text, integer, integer) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.outreach_message(text, uuid) TO demandda_engagement_worker;
GRANT EXECUTE ON FUNCTION public.workspace_outreach(text, uuid, text, jsonb, text) TO demandda_identity;
GRANT EXECUTE ON FUNCTION public.outreach_unsubscribe(uuid, text, text) TO demandda_identity;
GRANT EXECUTE ON FUNCTION public.outreach_record_delivery(text, text, text, text, text, text, text, timestamptz, text) TO demandda_identity;

COMMIT;
