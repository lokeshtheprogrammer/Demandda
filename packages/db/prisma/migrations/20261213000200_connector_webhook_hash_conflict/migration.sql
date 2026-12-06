BEGIN;

-- T-23: a delivery that reuses an event id with a different payload hash is not
-- a replay. It is refused as EVENT_HASH_CONFLICT and recorded in the audit log
-- as the alert. An identical redelivery is still refused as REPLAYED.

CREATE OR REPLACE FUNCTION public.connector_webhook_accept(
  p_provider text,
  p_account text,
  p_event text,
  p_payload_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  bound_tenant uuid;
  stored_sha256 text;
BEGIN
  IF p_provider IS NULL OR p_account IS NULL OR p_event IS NULL OR p_payload_sha256 IS NULL
     OR length(btrim(p_event)) = 0 OR length(p_event) > 128
     OR p_payload_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('code', 'INVALID_WEBHOOK');
  END IF;

  SELECT c.tenant_id INTO bound_tenant
  FROM public.connector_config c
  WHERE c.provider = p_provider AND c.account_ref = p_account AND c.enabled;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'ACCOUNT_MISMATCH');
  END IF;

  PERFORM set_config('app.tenant_id', bound_tenant::text, true);
  BEGIN
    INSERT INTO public.connector_webhook_receipt (tenant_id, provider, event_id, payload_sha256)
    VALUES (bound_tenant, p_provider, p_event, p_payload_sha256);
  EXCEPTION WHEN unique_violation THEN
    SELECT r.payload_sha256 INTO stored_sha256
    FROM public.connector_webhook_receipt r
    WHERE r.provider = p_provider AND r.event_id = p_event;
    IF stored_sha256 IS DISTINCT FROM p_payload_sha256 THEN
      INSERT INTO public.audit_event (tenant_id, actor_type, actor_id, action, object_type, object_id, request_id, reason)
      VALUES (bound_tenant, 'SYSTEM', NULL, 'connector.webhook_hash_conflict', 'connector_webhook_receipt', NULL,
              'connector-webhook:' || p_provider, 'EVENT_HASH_CONFLICT');
      RETURN jsonb_build_object('code', 'EVENT_HASH_CONFLICT');
    END IF;
    RETURN jsonb_build_object('code', 'REPLAYED');
  END;
  RETURN jsonb_build_object('data', jsonb_build_object('accepted', true));
END $$;

ALTER FUNCTION public.connector_webhook_accept(text, text, text, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.connector_webhook_accept(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.connector_webhook_accept(text, text, text, text) TO demandda_identity;

COMMIT;
