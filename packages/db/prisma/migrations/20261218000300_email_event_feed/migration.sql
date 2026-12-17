-- Email bounce and complaint feed. An authenticated provider event names the
-- outbox row it concerns. The row supplies the tenant and the recipient hash,
-- so no address travels in the event. A bounce or complaint suppresses the
-- recipient on that channel, and a replayed event is recorded once.
ALTER TABLE public.connector_webhook_receipt DROP CONSTRAINT connector_webhook_receipt_provider_check;
ALTER TABLE public.connector_webhook_receipt
  ADD CONSTRAINT connector_webhook_receipt_provider_check
  CHECK (provider IN ('NRITAX_AI', 'WHATSAPP_CLOUD', 'EMAIL_EVENTS'));

-- Reads the tenant scope of one email outbox row. Owned by the engagement worker,
-- which may read outbox rows without a tenant context (as outreach_message does).
CREATE FUNCTION public.outreach_email_outbox_scope(p_outbox_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' AS $$
DECLARE
  r record;
BEGIN
  SELECT o.tenant_id, o.recipient_hash, o.provider_reference INTO r
  FROM public.outbox_event o
  WHERE o.id = p_outbox_id AND o.provider IN ('EMAIL_SMTP', 'EMAIL_GMAIL', 'EMAIL_MICROSOFT');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('tenantId', r.tenant_id, 'recipientHash', r.recipient_hash,
    'providerReference', r.provider_reference);
END $$;

ALTER FUNCTION public.outreach_email_outbox_scope(uuid) OWNER TO demandda_engagement_worker;
REVOKE ALL ON FUNCTION public.outreach_email_outbox_scope(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.outreach_email_outbox_scope(uuid) TO demandda_workspace_guard;

CREATE FUNCTION public.outreach_record_email_event(
  p_outbox_id uuid,
  p_event_id text,
  p_payload_sha256 text,
  p_event text,
  p_detail text,
  p_occurred_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  v_scope jsonb;
  v_tenant uuid;
  v_hash text;
  v_reference text;
  v_event uuid;
BEGIN
  IF p_outbox_id IS NULL OR coalesce(p_event_id, '') = '' OR length(p_event_id) > 128
     OR coalesce(p_payload_sha256, '') !~ '^[0-9a-f]{64}$'
     OR p_event NOT IN ('BOUNCED', 'COMPLAINED') OR p_occurred_at IS NULL THEN
    RETURN jsonb_build_object('code', 'INVALID_OUTREACH');
  END IF;
  v_scope := public.outreach_email_outbox_scope(p_outbox_id);
  IF v_scope IS NULL THEN
    RETURN jsonb_build_object('code', 'OUTBOX_NOT_FOUND');
  END IF;
  v_tenant := (v_scope->>'tenantId')::uuid;
  v_hash := v_scope->>'recipientHash';
  v_reference := v_scope->>'providerReference';
  PERFORM set_config('app.tenant_id', v_tenant::text, true);

  BEGIN
    INSERT INTO public.connector_webhook_receipt (tenant_id, provider, event_id, payload_sha256)
    VALUES (v_tenant, 'EMAIL_EVENTS', p_event_id, p_payload_sha256);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('code', 'DUPLICATE_EVENT');
  END;

  INSERT INTO public.outreach_delivery_event (tenant_id, outbox_id, channel, event, provider_reference, detail, occurred_at)
  VALUES (v_tenant, p_outbox_id, 'EMAIL', p_event, left(v_reference, 120), left(coalesce(p_detail, ''), 300), p_occurred_at)
  RETURNING id INTO v_event;
  INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id)
  VALUES (v_tenant, 'SYSTEM', NULL, 'outreach.delivery_recorded', 'outreach_delivery_event', v_event, 'delivery-' || v_event::text);

  IF v_hash IS NOT NULL THEN
    INSERT INTO public.outreach_suppression (tenant_id, channel, recipient_hash, reason, source)
    VALUES (v_tenant, 'EMAIL', v_hash, p_event, 'provider webhook')
    ON CONFLICT (tenant_id, channel, recipient_hash) WHERE lifted_at IS NULL DO NOTHING;
  END IF;

  RETURN jsonb_build_object('data', jsonb_build_object('id', v_event, 'suppressed', v_hash IS NOT NULL));
END $$;

ALTER FUNCTION public.outreach_record_email_event(uuid, text, text, text, text, timestamptz) OWNER TO demandda_workspace_guard;
REVOKE ALL ON FUNCTION public.outreach_record_email_event(uuid, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.outreach_record_email_event(uuid, text, text, text, text, timestamptz) TO demandda_identity;
