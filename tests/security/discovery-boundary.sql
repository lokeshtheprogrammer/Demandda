-- Demand discovery boundary checks. Run against a disposable migrated database
-- as its administration role. Everything is rolled back.
BEGIN;
SET CONSTRAINTS ALL DEFERRED;

INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000001', 'https://identity.example.invalid', 'synthetic-owner');
INSERT INTO tenant (id, slug, name, timezone, locale, reporting_currency, demo_mode) VALUES
('20000000-0000-4000-8000-000000000001', 'discovery-a', 'Discovery A', 'UTC', 'en', 'INR', true),
('20000000-0000-4000-8000-000000000002', 'discovery-b', 'Discovery B', 'UTC', 'en', 'INR', true);
INSERT INTO tenant_member (id, tenant_id, user_id, role, status) VALUES
('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE'),
('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE');
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-discovery-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

-- 1. Members configure sources; terms and URLs are enforced.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    session_token text := 'synthetic-discovery-session';
BEGIN
    res := public.workspace_offerings(session_token, tenant_a,
        '{"sku":"nri-tax","name":"NRI tax filing","description":"Capital gains returns","category":"tax","unitCode":"filing","currency":"INR","priceMinMicro":"1000000000","priceMaxMicro":"2000000000","minOrder":"1"}'::jsonb, 'dis-req-0');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Offering fixture failed: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'create_source',
        '{"kind":"RSS","category":"NEWS","name":"Tax news","config":{"url":"https://news.example.com/rss"}}'::jsonb, 'dis-req-1');
    IF res->>'code' <> 'TERMS_NOT_CONFIRMED' THEN RAISE EXCEPTION 'Source without terms confirmation accepted: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'create_source',
        '{"kind":"RSS","category":"NEWS","name":"Plain HTTP","config":{"url":"http://news.example.com/rss"},"termsConfirmed":true}'::jsonb, 'dis-req-2');
    IF res->>'code' <> 'INVALID_SOURCES' THEN RAISE EXCEPTION 'Non-HTTPS source accepted: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'create_source',
        '{"kind":"CSV_IMPORT","category":"NEWS","name":"Wrong category","termsConfirmed":true}'::jsonb, 'dis-req-3');
    IF res->>'code' <> 'INVALID_SOURCES' THEN RAISE EXCEPTION 'CSV source with a non-CRM category accepted: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'create_source',
        '{"kind":"HTTP_JSON","category":"MARKET_INTELLIGENCE","name":"Bad credential ref","config":{"url":"https://api.example.com"},"credentialRef":"lower-case","termsConfirmed":true}'::jsonb, 'dis-req-4');
    IF res->>'code' <> 'INVALID_SOURCES' THEN RAISE EXCEPTION 'Malformed credential reference accepted: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'create_source',
        '{"kind":"RSS","category":"NEWS","name":"Tax news","config":{"url":"https://news.example.com/rss"},"pollIntervalMinutes":60,"termsConfirmed":true}'::jsonb, 'dis-req-5');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Valid RSS source rejected: %', res; END IF;
    PERFORM set_config('discovery_test.rss', res->'data'->>'id', true);

    res := public.workspace_sources(session_token, tenant_a, 'create_source',
        '{"kind":"CSV_IMPORT","category":"CRM_IMPORT","name":"CRM export","termsConfirmed":true}'::jsonb, 'dis-req-6');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Valid CSV source rejected: %', res; END IF;
    PERFORM set_config('discovery_test.csv', res->'data'->>'id', true);
END $$;

-- 2. The worker polls only pollable sources, through fences, storing valid items once.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    run_id uuid;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    tenant_b uuid := '20000000-0000-4000-8000-000000000002';
    rss uuid := current_setting('discovery_test.rss')::uuid;
    csv uuid := current_setting('discovery_test.csv')::uuid;
    item jsonb := jsonb_build_object('dedupeKey', repeat('a', 64), 'url', 'https://news.example.com/a',
      'title', 'NRI tax demand rises', 'excerpt', 'Filing help wanted', 'publishedAt', '2026-12-01T00:00:00.000Z',
      'industry', 'FINANCE_TAX', 'geography', '["IN"]'::jsonb, 'demandCategory', 'DEMAND_TREND',
      'confidenceBps', 6400, 'evidence', '[{"kind":"SOURCE","text":"From a public news feed"}]'::jsonb,
      'matches', '[]'::jsonb);
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.worker_sources_due(10) d WHERE d.due_source_id = rss) THEN
        RAISE EXCEPTION 'New RSS source not due';
    END IF;
    IF EXISTS (SELECT 1 FROM public.worker_sources_due(10) d WHERE d.due_source_id = csv) THEN
        RAISE EXCEPTION 'CSV import source reported due for polling';
    END IF;

    res := public.worker_source_claim(tenant_a, csv, 'worker-1', 60);
    IF res->>'code' <> 'SOURCE_NOT_POLLABLE' THEN RAISE EXCEPTION 'CSV source claimed: %', res; END IF;
    res := public.worker_source_claim(tenant_b, rss, 'worker-1', 60);
    IF res->>'code' <> 'SOURCE_NOT_FOUND' THEN RAISE EXCEPTION 'Source claimed from another tenant: %', res; END IF;

    res := public.worker_source_claim(tenant_a, rss, 'worker-1', 60);
    run_id := (res->'data'->>'runId')::uuid;
    IF run_id IS NULL OR res->'data'->'source'->>'kind' <> 'RSS'
       OR jsonb_array_length(res->'data'->'twin'->'targets') <> 1 THEN
        RAISE EXCEPTION 'Claim failed or twin missing: %', res;
    END IF;
    res := public.worker_source_claim(tenant_a, rss, 'worker-2', 60);
    IF res->>'code' <> 'POLL_IN_PROGRESS' THEN RAISE EXCEPTION 'Second poll allowed: %', res; END IF;

    res := public.worker_source_store(tenant_a, run_id, 1, jsonb_build_array(item || '{"url":"javascript:x"}'::jsonb));
    IF res->>'code' <> 'INVALID_ITEM' THEN RAISE EXCEPTION 'Non-web URL stored: %', res; END IF;
    res := public.worker_source_store(tenant_a, run_id, 1, jsonb_build_array(item || jsonb_build_object('excerpt', repeat('x', 501))));
    IF res->>'code' <> 'INVALID_ITEM' THEN RAISE EXCEPTION 'Over-long excerpt stored: %', res; END IF;
    res := public.worker_source_store(tenant_a, run_id, 1, jsonb_build_array(item || '{"confidenceBps":20000}'::jsonb));
    IF res->>'code' <> 'INVALID_ITEM' THEN RAISE EXCEPTION 'Out-of-range confidence stored: %', res; END IF;
    res := public.worker_source_store(tenant_b, run_id, 1, jsonb_build_array(item));
    IF res->>'code' <> 'RUN_NOT_FOUND' THEN RAISE EXCEPTION 'Cross-tenant store accepted: %', res; END IF;
    res := public.worker_source_store(tenant_a, run_id, 7, jsonb_build_array(item));
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Wrong fence accepted: %', res; END IF;

    res := public.worker_source_store(tenant_a, run_id, 1, jsonb_build_array(item, item));
    IF (res->'data'->>'stored')::int <> 1 OR (res->'data'->>'duplicates')::int <> 1 THEN
        RAISE EXCEPTION 'Duplicate handling wrong: %', res;
    END IF;

    res := public.worker_source_finish(tenant_a, run_id, 1, 'FAILED', 2, 1, 1, 0, NULL);
    IF res->>'code' <> 'INVALID_WORKER' THEN RAISE EXCEPTION 'Failure without an error code accepted: %', res; END IF;
    res := public.worker_source_finish(tenant_a, run_id, 1, 'SUCCEEDED', 2, 1, 1, 0, NULL);
    IF res->'data'->>'status' <> 'SUCCEEDED' THEN RAISE EXCEPTION 'Finish failed: %', res; END IF;
    res := public.worker_source_store(tenant_a, run_id, 1, jsonb_build_array(item));
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Store after finish accepted: %', res; END IF;

    IF EXISTS (SELECT 1 FROM public.worker_sources_due(10) d WHERE d.due_source_id = rss) THEN
        RAISE EXCEPTION 'Freshly polled source reported due';
    END IF;

    BEGIN
        PERFORM 1 FROM public.discovered_signal LIMIT 1;
        RAISE EXCEPTION 'Worker read discovered signals directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

-- 3. Failures back off, and ten in a row switch the source off.
RESET ROLE;
DO $$
DECLARE
    s record;
    res jsonb;
    run_id uuid;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    rss uuid := current_setting('discovery_test.rss')::uuid;
BEGIN
    UPDATE demand_source SET next_poll_at = now() - interval '1 minute' WHERE id = rss;
    EXECUTE 'SET LOCAL ROLE demandda_engagement_worker';
    res := public.worker_source_claim(tenant_a, rss, 'worker-3', 60);
    run_id := (res->'data'->>'runId')::uuid;
    res := public.worker_source_finish(tenant_a, run_id, 1, 'FAILED', 0, 0, 0, 0, 'HTTP_ERROR');
    EXECUTE 'RESET ROLE';
    SELECT * INTO s FROM demand_source WHERE id = rss;
    IF s.consecutive_failures <> 1 OR s.last_error_code <> 'HTTP_ERROR'
       OR s.next_poll_at NOT BETWEEN statement_timestamp() + interval '14 minutes' AND statement_timestamp() + interval '16 minutes' THEN
        RAISE EXCEPTION 'Backoff not applied: % % %', s.consecutive_failures, s.last_error_code, s.next_poll_at;
    END IF;

    UPDATE demand_source SET next_poll_at = now() - interval '1 minute', consecutive_failures = 9 WHERE id = rss;
    EXECUTE 'SET LOCAL ROLE demandda_engagement_worker';
    res := public.worker_source_claim(tenant_a, rss, 'worker-4', 60);
    run_id := (res->'data'->>'runId')::uuid;
    res := public.worker_source_finish(tenant_a, run_id, 1, 'FAILED', 0, 0, 0, 0, 'HTTP_ERROR');
    EXECUTE 'RESET ROLE';
    SELECT * INTO s FROM demand_source WHERE id = rss;
    IF s.enabled OR s.last_error_code <> 'AUTO_DISABLED' THEN
        RAISE EXCEPTION 'Source not auto-disabled after ten failures: % %', s.enabled, s.last_error_code;
    END IF;
END $$;

-- 4. Members review the feed: tenant isolation, imports, dismissal, promotion.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    discovered uuid;
    signal_a text;
    signal_b text;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    tenant_b uuid := '20000000-0000-4000-8000-000000000002';
    session_token text := 'synthetic-discovery-session';
    csv_item jsonb := jsonb_build_object('url', 'https://crm.example.com/lead/1', 'title', 'Hotel group asks for tax help',
      'excerpt', '', 'publishedAt', NULL, 'industry', NULL, 'geography', '[]'::jsonb, 'demandCategory', 'GENERAL',
      'confidenceBps', 3000, 'evidence', '[]'::jsonb, 'matches', '[]'::jsonb);
BEGIN
    res := public.workspace_sources(session_token, tenant_a, 'feed', '{}'::jsonb);
    IF jsonb_array_length(res->'data'->'signals') <> 1 THEN RAISE EXCEPTION 'Feed wrong: %', res; END IF;
    discovered := (res->'data'->'signals'->0->>'id')::uuid;
    res := public.workspace_sources(session_token, tenant_b, 'feed', '{}'::jsonb);
    IF jsonb_array_length(res->'data'->'signals') <> 0 THEN RAISE EXCEPTION 'Feed leaked across tenants: %', res; END IF;
    res := public.workspace_sources(session_token, tenant_b, 'get', jsonb_build_object('discoveredId', discovered));
    IF res->>'code' <> 'DISCOVERED_NOT_FOUND' THEN RAISE EXCEPTION 'Discovered item leaked: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'list');
    IF jsonb_array_length(res->'data'->'sources') <> 2 OR jsonb_array_length(res->'data'->'runs') <> 3 THEN
        RAISE EXCEPTION 'List wrong: %', res;
    END IF;

    res := public.workspace_sources(session_token, tenant_a, 'import_items',
        jsonb_build_object('sourceId', current_setting('discovery_test.csv'),
          'items', jsonb_build_array(csv_item || jsonb_build_object('dedupeKey', repeat('b', 64)),
                                     csv_item || jsonb_build_object('dedupeKey', repeat('c', 64)))), 'dis-req-7');
    IF (res->'data'->>'stored')::int <> 2 THEN RAISE EXCEPTION 'CSV import failed: %', res; END IF;
    res := public.workspace_sources(session_token, tenant_a, 'import_items',
        jsonb_build_object('sourceId', current_setting('discovery_test.rss'),
          'items', jsonb_build_array(csv_item || jsonb_build_object('dedupeKey', repeat('d', 64)))), 'dis-req-8');
    IF res->>'code' <> 'SOURCE_NOT_IMPORTABLE' THEN RAISE EXCEPTION 'Import into a polled source accepted: %', res; END IF;
    res := public.workspace_sources(session_token, tenant_b, 'import_items',
        jsonb_build_object('sourceId', current_setting('discovery_test.csv'),
          'items', jsonb_build_array(csv_item || jsonb_build_object('dedupeKey', repeat('e', 64)))), 'dis-req-9');
    IF res->>'code' <> 'SOURCE_NOT_FOUND' THEN RAISE EXCEPTION 'Import into another tenant accepted: %', res; END IF;

    -- Promotion needs a demand signal in the same workspace.
    res := public.workspace_discover(session_token, tenant_b, 'create_signal',
        '{"sourceKind":"MARKET_REPORT","title":"Other tenant signal","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'dis-req-10');
    signal_b := res->'data'->>'id';
    res := public.workspace_sources(session_token, tenant_a, 'mark_promoted',
        jsonb_build_object('discoveredId', discovered, 'demandSignalId', signal_b), 'dis-req-11');
    IF res->>'code' <> 'DEMAND_SIGNAL_NOT_FOUND' THEN RAISE EXCEPTION 'Promotion to another tenant signal accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a, 'create_signal',
        '{"sourceKind":"MARKET_REPORT","title":"NRI tax demand rises","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'dis-req-12');
    signal_a := res->'data'->>'id';
    res := public.workspace_sources(session_token, tenant_a, 'mark_promoted',
        jsonb_build_object('discoveredId', discovered, 'demandSignalId', signal_a), 'dis-req-13');
    IF res->'data'->>'status' <> 'PROMOTED' THEN RAISE EXCEPTION 'Promotion failed: %', res; END IF;
    res := public.workspace_sources(session_token, tenant_a, 'dismiss',
        jsonb_build_object('discoveredId', discovered), 'dis-req-14');
    IF res->>'code' <> 'DISCOVERED_NOT_FOUND' THEN RAISE EXCEPTION 'Promoted item dismissed: %', res; END IF;

    res := public.workspace_sources(session_token, tenant_a, 'feed', '{"status":"NEW"}'::jsonb);
    IF jsonb_array_length(res->'data'->'signals') <> 2 THEN RAISE EXCEPTION 'Imported items missing from feed: %', res; END IF;
    res := public.workspace_sources(session_token, tenant_a, 'dismiss',
        jsonb_build_object('discoveredId', res->'data'->'signals'->0->>'id'), 'dis-req-15');
    IF res->'data'->>'status' <> 'DISMISSED' THEN RAISE EXCEPTION 'Dismiss failed: %', res; END IF;

    -- Re-enabling an auto-disabled source clears its failure streak.
    res := public.workspace_sources(session_token, tenant_a, 'update_source',
        jsonb_build_object('sourceId', current_setting('discovery_test.rss'), 'enabled', true,
          'pollIntervalMinutes', 120, 'maxItemsPerPoll', 25), 'dis-req-16');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Update failed: %', res; END IF;
    res := public.workspace_sources(session_token, tenant_a, 'list');
    IF (SELECT count(*) FROM jsonb_array_elements(res->'data'->'sources') s
        WHERE s->>'kind' = 'RSS' AND (s->>'enabled')::boolean AND (s->>'consecutiveFailures')::int = 0
          AND s->>'lastErrorCode' IS NULL) <> 1 THEN
        RAISE EXCEPTION 'Re-enable did not reset the source: %', res;
    END IF;

    res := public.workspace_sources(session_token, tenant_a, 'archive_source',
        jsonb_build_object('sourceId', current_setting('discovery_test.rss')), NULL);
    IF res->>'code' <> 'INVALID_SOURCES' THEN RAISE EXCEPTION 'Archive without request id accepted: %', res; END IF;
END $$;

RESET ROLE;
ROLLBACK;
