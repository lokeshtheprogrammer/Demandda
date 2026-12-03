BEGIN;

-- Inbound connector webhooks (T-23). A delivery is accepted only when its
-- connector account is bound to an enabled connector_config row. Each event id
-- is recorded once per provider, so a replayed delivery is refused even when
-- its signature is still valid.

ALTER TABLE public.connector_config
  ADD COLUMN account_ref varchar(128) NULL
    CHECK (account_ref IS NULL OR length(btrim(account_ref)) > 0);
CREATE UNIQUE INDEX connector_config_provider_account_key
  ON public.connector_config (provider, account_ref);

CREATE TABLE public.connector_webhook_receipt (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  provider varchar(32) NOT NULL CHECK (provider IN ('NRITAX_AI')),
  event_id varchar(128) NOT NULL CHECK (length(btrim(event_id)) > 0),
  payload_sha256 char(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX connector_webhook_receipt_tenant_idx ON public.connector_webhook_receipt (tenant_id, received_at);

ALTER TABLE public.connector_webhook_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connector_webhook_receipt FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.connector_webhook_receipt FROM PUBLIC;
GRANT SELECT, INSERT ON public.connector_webhook_receipt TO demandda_workspace_guard;

CREATE POLICY connector_webhook_receipt_guard ON public.connector_webhook_receipt TO demandda_workspace_guard
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The lookup runs before a tenant is known, so the guard role may read
-- connector bindings for enabled connectors only. Nothing else is opened up.
CREATE POLICY connector_config_binding_lookup ON public.connector_config FOR SELECT TO demandda_workspace_guard
  USING (enabled AND account_ref IS NOT NULL);

CREATE FUNCTION public.reject_connector_receipt_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'connector webhook receipts are append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
REVOKE EXECUTE ON FUNCTION public.reject_connector_receipt_mutation() FROM PUBLIC;

CREATE TRIGGER connector_webhook_receipt_append_only
  BEFORE UPDATE OR DELETE ON public.connector_webhook_receipt
  FOR EACH ROW EXECUTE FUNCTION public.reject_connector_receipt_mutation();
CREATE TRIGGER connector_webhook_receipt_no_truncate
  BEFORE TRUNCATE ON public.connector_webhook_receipt
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_connector_receipt_mutation();

CREATE FUNCTION public.connector_webhook_accept(
  p_provider text,
  p_account text,
  p_event text,
  p_payload_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
SET TimeZone TO 'UTC' SET app.tenant_id = '' AS $$
DECLARE
  bound_tenant uuid;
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
    RETURN jsonb_build_object('code', 'REPLAYED');
  END;
  RETURN jsonb_build_object('data', jsonb_build_object('accepted', true));
END $$;

ALTER FUNCTION public.connector_webhook_accept(text, text, text, text) OWNER TO demandda_workspace_guard;
REVOKE EXECUTE ON FUNCTION public.connector_webhook_accept(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.connector_webhook_accept(text, text, text, text) TO demandda_identity;

COMMIT;
