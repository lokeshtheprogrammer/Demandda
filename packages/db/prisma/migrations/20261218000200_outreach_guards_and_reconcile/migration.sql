-- Outreach guards and reconciliation.
--   1. Claims are serialised with an advisory lock, so two workers cannot both
--      read the same usage count and exceed a channel's hourly or daily limit.
--   2. The send-time re-check finalises a suppressed message as FAILED itself.
--      A kill-switch block only returns a code; the worker records it as
--      NOT_SENT, which returns the row to the queue with backoff.
--   3. Approvals that stay APPROVED without a recorded execution (process crash
--      between decide and record_execution) are moved to MANUAL_ACTION for a
--      person to reconcile. They are never executed again automatically.

CREATE OR REPLACE FUNCTION public.outreach_claim_outbox(
  worker text,
  batch_size integer,
  lease_seconds integer
) RETURNS TABLE (outbox_id uuid, tenant_id uuid, dispatch_authorization_id uuid, attempts integer, provider text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  v_ids uuid[];
BEGIN
  -- Serialise claims: usage counts are read here and must not race another worker.
  PERFORM pg_advisory_xact_lock(hashtext('outreach_claim'));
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


CREATE OR REPLACE FUNCTION public.outreach_message(worker text, p_outbox_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  v_result jsonb;
  v_blocked text;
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

  SELECT CASE
      WHEN EXISTS (SELECT 1 FROM public.engagement_kill_switch k
        WHERE k.tenant_id = o.tenant_id AND k.engaged) THEN 'KILL_SWITCH_ENGAGED'
      WHEN EXISTS (SELECT 1 FROM public.outreach_suppression s
        WHERE s.tenant_id = o.tenant_id AND s.channel = public.outreach_provider_channel(o.provider)
          AND s.recipient_hash = o.recipient_hash AND s.lifted_at IS NULL) THEN 'RECIPIENT_SUPPRESSED'
    END
    INTO v_blocked
  FROM public.outbox_event o
  WHERE o.id = p_outbox_id;

  IF v_blocked = 'RECIPIENT_SUPPRESSED' THEN
    UPDATE public.outbox_event o
      SET status = 'FAILED', last_error = 'RECIPIENT_SUPPRESSED', lease_owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
      WHERE o.id = p_outbox_id AND o.status = 'IN_FLIGHT';
    INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
    VALUES ((v_result->>'tenantId')::uuid, 'SYSTEM', NULL, 'engagement.outbox_failed', 'outbox_event', p_outbox_id,
      'outreach-recheck-' || p_outbox_id::text);
  END IF;
  IF v_blocked IS NOT NULL THEN
    RETURN jsonb_build_object('code', v_blocked);
  END IF;

  RETURN jsonb_build_object('data', v_result);
END $$;

-- Approvals stranded in APPROVED are reconciled by a person. The sweep runs per
-- tenant under that tenant's context, as worker_queued_runs does.
CREATE FUNCTION public.worker_reconcile_stranded_approvals(p_max_age_seconds integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  tenant_row record;
  v_count integer := 0;
  v_moved integer;
BEGIN
  IF p_max_age_seconds IS NULL OR p_max_age_seconds < 60 OR p_max_age_seconds > 86400 THEN
    RAISE EXCEPTION 'INVALID_AGENT';
  END IF;
  FOR tenant_row IN SELECT tn.id FROM public.tenant tn ORDER BY tn.id LOOP
    PERFORM set_config('app.tenant_id', tenant_row.id::text, true);
    WITH moved AS (
      UPDATE public.tool_approval_request r
        SET status = 'MANUAL_ACTION', reason = 'EXECUTION_NOT_RECORDED', executed_at = clock_timestamp()
      WHERE r.tenant_id = tenant_row.id AND r.status = 'APPROVED'
        AND r.decided_at < clock_timestamp() - make_interval(secs => p_max_age_seconds)
      RETURNING r.tenant_id, r.id
    ), audited AS (
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
      SELECT m.tenant_id, 'SYSTEM', NULL, 'ai.approval_reconciled', 'tool_approval_request', m.id,
        'approval-reconcile-' || m.id::text
      FROM moved m
      RETURNING 1
    )
    SELECT count(*)::integer INTO v_moved FROM audited;
    v_count := v_count + v_moved;
  END LOOP;
  RETURN v_count;
END $$;

CREATE POLICY audit_event_approval_reconcile_guard ON public.audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM' AND actor_id IS NULL
    AND object_type = 'tool_approval_request' AND action = 'ai.approval_reconciled'
  );

ALTER FUNCTION public.worker_reconcile_stranded_approvals(integer) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.worker_reconcile_stranded_approvals(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_reconcile_stranded_approvals(integer) TO demandda_engagement_worker;
