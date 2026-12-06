BEGIN;

-- The webhook accept function runs as the guard role, which may only append the
-- hash-conflict alert it raises. Nothing else about the audit log is opened up.
CREATE POLICY audit_event_connector_webhook_guard ON audit_event FOR INSERT TO demandda_workspace_guard
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND actor_type = 'SYSTEM' AND actor_id IS NULL
    AND action = 'connector.webhook_hash_conflict' AND object_type = 'connector_webhook_receipt'
    AND reason = 'EVENT_HASH_CONFLICT'
  );

COMMIT;
