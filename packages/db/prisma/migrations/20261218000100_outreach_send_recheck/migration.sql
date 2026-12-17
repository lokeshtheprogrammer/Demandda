-- Re-check suppression and the kill switch under the lease, immediately before
-- a send. The claim checks them too, but a recipient suppressed or a kill
-- switch engaged after the claim must not still be sent (up to a two-minute
-- lease window). Returns a block code instead of the message; the worker
-- records the row as NOT_SENT and never calls a provider.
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
  IF v_blocked IS NOT NULL THEN
    RETURN jsonb_build_object('code', v_blocked);
  END IF;

  RETURN jsonb_build_object('data', v_result);
END $$;
