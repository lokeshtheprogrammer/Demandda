-- Background re-scoring boundary checks. Run against a disposable migrated
-- database as its administration role. Everything is rolled back.
BEGIN;
SET CONSTRAINTS ALL DEFERRED;

INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000001', 'https://identity.example.invalid', 'synthetic-owner');
INSERT INTO tenant (id, slug, name, timezone, locale, reporting_currency, demo_mode) VALUES
('20000000-0000-4000-8000-000000000001', 'rescore-a', 'Rescore A', 'UTC', 'en', 'INR', true),
('20000000-0000-4000-8000-000000000002', 'rescore-b', 'Rescore B', 'UTC', 'en', 'INR', true);
INSERT INTO tenant_member (id, tenant_id, user_id, role, status) VALUES
('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE'),
('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE');
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-rescore-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

-- 1. A member creates an offering, a signal and a match; the signal is then revised.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    offering_id text;
    signal_id text;
    match_id text;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    session_token text := 'synthetic-rescore-session';
BEGIN
    res := public.workspace_offerings(session_token, tenant_a,
        '{"sku":"rescore-planter","name":"Rescore planter","description":"Ceramic planters for hotel lobbies","category":"Plants","unitCode":"plant","currency":"INR","priceMinMicro":"249000000","priceMaxMicro":"250100000","minOrder":"10"}'::jsonb, 'rs-req-0');
    offering_id := res->'data'->>'id';
    IF offering_id IS NULL THEN RAISE EXCEPTION 'Offering fixture failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a, 'create_signal',
        '{"sourceKind":"RFQ","title":"Hotel planter tender","summary":"Hotels need ceramic planters","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'rs-req-1');
    signal_id := res->'data'->>'id';

    res := public.workspace_discover(session_token, tenant_a, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 72, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'rs-req-2');
    match_id := res->'data'->>'id';
    IF match_id IS NULL THEN RAISE EXCEPTION 'Match fixture failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a, 'revise_signal',
        jsonb_build_object('demandSignalId', signal_id, 'expectedRevision', 1, 'title', 'Hotel planter tender 2027',
          'summary', 'Lobby refresh', 'observedAt', '2026-12-01T00:00:00Z'), 'rs-req-3');
    IF (res->'data'->>'revision')::int <> 2 THEN RAISE EXCEPTION 'Signal revision failed: %', res; END IF;

    PERFORM set_config('rescore_test.match', match_id, true);
    PERFORM set_config('rescore_test.signal', signal_id, true);
END $$;

-- 2. The first revision is marked INITIAL and the match records an evaluation time.
RESET ROLE;
DO $$
DECLARE
    v_trigger text;
    v_evaluated timestamptz;
BEGIN
    SELECT r.trigger_kind INTO v_trigger FROM opportunity_score_revision r
    WHERE r.opportunity_match_id = current_setting('rescore_test.match')::uuid AND r.revision = 1;
    IF v_trigger <> 'INITIAL' THEN RAISE EXCEPTION 'First revision not marked INITIAL: %', v_trigger; END IF;
    SELECT om.last_evaluated_at INTO v_evaluated FROM opportunity_match om
    WHERE om.id = current_setting('rescore_test.match')::uuid;
    IF v_evaluated IS NULL THEN RAISE EXCEPTION 'Recording a match did not set last_evaluated_at'; END IF;
END $$;

-- 3. The worker finds the stale tenant, claims it once, and re-scores through fences.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    run_id text;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    tenant_b uuid := '20000000-0000-4000-8000-000000000002';
    match_id uuid := current_setting('rescore_test.match')::uuid;
    due_trigger text;
    good jsonb := jsonb_build_object('scoringVersion', 0, 'expectedRevision', 1, 'fitScore', 65,
      'feasibilityStatus', 'FEASIBLE', 'capacityState', 'NOT_REQUESTED', 'reasons', '[]'::jsonb,
      'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":0.8,"commercialFit":0.5}'::jsonb,
      'changeReasons', '["SIGNAL_REVISED"]'::jsonb);
BEGIN
    SELECT d.due_trigger INTO due_trigger FROM public.worker_rescore_due_tenants(10) d WHERE d.due_tenant_id = tenant_a;
    IF due_trigger IS DISTINCT FROM 'EVENT' THEN RAISE EXCEPTION 'Stale tenant not due as EVENT: %', due_trigger; END IF;
    IF EXISTS (SELECT 1 FROM public.worker_rescore_due_tenants(10) d WHERE d.due_tenant_id = tenant_b) THEN
        RAISE EXCEPTION 'Tenant without matches reported due';
    END IF;

    res := public.worker_rescore_claim(tenant_a, 'EVENT', 'worker-1', 'job-1', 60);
    run_id := res->'data'->>'runId';
    IF run_id IS NULL OR (res->'data'->>'fenceToken')::int <> 1 THEN RAISE EXCEPTION 'Claim failed: %', res; END IF;

    res := public.worker_rescore_claim(tenant_a, 'EVENT', 'worker-2', 'job-2', 60);
    IF res->>'code' <> 'RUN_IN_PROGRESS' THEN RAISE EXCEPTION 'Second open run allowed: %', res; END IF;
    IF EXISTS (SELECT 1 FROM public.worker_rescore_due_tenants(10) d WHERE d.due_tenant_id = tenant_a) THEN
        RAISE EXCEPTION 'Tenant with a live open run reported due';
    END IF;

    res := public.worker_rescore_claim(tenant_a, 'NIGHTLY', 'worker-1', 'job-3', 60);
    IF res->>'code' <> 'INVALID_WORKER' THEN RAISE EXCEPTION 'Unknown trigger accepted: %', res; END IF;

    res := public.worker_rescore_candidates(tenant_a, run_id::uuid, 1, 10);
    IF jsonb_array_length(res->'data'->'matches') <> 1
       OR res->'data'->'matches'->0->'stale' <> '["SIGNAL_REVISED"]'::jsonb
       OR (res->'data'->'matches'->0->'previous'->>'revision')::int <> 1
       OR res->'data'->'matches'->0->>'capacityState' <> 'NOT_REQUESTED'
       OR res->'data'->'matches'->0->'context'->'signal'->>'title' <> 'Hotel planter tender 2027' THEN
        RAISE EXCEPTION 'Unexpected candidates: %', res;
    END IF;

    res := public.worker_rescore_candidates(tenant_a, run_id::uuid, 9, 10);
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Wrong fence accepted: %', res; END IF;
    res := public.worker_rescore_candidates(tenant_b, run_id::uuid, 1, 10);
    IF res->>'code' <> 'RUN_NOT_FOUND' THEN RAISE EXCEPTION 'Run visible to another tenant: %', res; END IF;
    res := public.worker_rescore_record(tenant_b, run_id::uuid, 1, match_id, good);
    IF res->>'code' <> 'RUN_NOT_FOUND' THEN RAISE EXCEPTION 'Cross-tenant record accepted: %', res; END IF;

    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id,
        good || '{"changeReasons":["BECAUSE"]}'::jsonb);
    IF res->>'code' <> 'INVALID_RESCORE' THEN RAISE EXCEPTION 'Unknown change reason accepted: %', res; END IF;
    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id,
        good || '{"changeReasons":[]}'::jsonb);
    IF res->>'code' <> 'INVALID_RESCORE' THEN RAISE EXCEPTION 'Unexplained revision accepted: %', res; END IF;
    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id,
        good || '{"capacityState":"FEASIBLE"}'::jsonb);
    IF res->>'code' <> 'INVALID_RESCORE' THEN RAISE EXCEPTION 'Demand added by a re-score: %', res; END IF;
    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id,
        good || '{"expectedRevision":0}'::jsonb);
    IF res->>'code' <> 'REVISION_CONFLICT' THEN RAISE EXCEPTION 'Stale expected revision accepted: %', res; END IF;
    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id,
        good || '{"scoringVersion":3}'::jsonb);
    IF res->>'code' <> 'SCORING_CONFIG_STALE' THEN RAISE EXCEPTION 'Stale scoring version accepted: %', res; END IF;

    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id, good);
    IF (res->'data'->>'revision')::int <> 2 OR (res->'data'->>'previousFitScore')::int <> 72 THEN
        RAISE EXCEPTION 'Valid re-score rejected: %', res;
    END IF;

    res := public.worker_rescore_touch(tenant_a, run_id::uuid, 1, ARRAY[match_id]);
    IF (res->'data'->>'touched')::int <> 1 THEN RAISE EXCEPTION 'Touch failed: %', res; END IF;

    res := public.worker_rescore_finish(tenant_a, run_id::uuid, 1, 'SUCCEEDED', 1, 1, 0, NULL);
    IF res->'data'->>'status' <> 'SUCCEEDED' THEN RAISE EXCEPTION 'Finish failed: %', res; END IF;
    res := public.worker_rescore_finish(tenant_a, run_id::uuid, 1, 'SUCCEEDED', 1, 1, 0, NULL);
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Double finish accepted: %', res; END IF;
    res := public.worker_rescore_record(tenant_a, run_id::uuid, 1, match_id,
        good || '{"expectedRevision":2}'::jsonb);
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Write after finish accepted: %', res; END IF;
    res := public.worker_rescore_finish(tenant_a, run_id::uuid, 2, 'SUCCEEDED', 1, 1, 0, 'not a code');
    IF res->>'code' <> 'INVALID_WORKER' THEN RAISE EXCEPTION 'Malformed error code accepted: %', res; END IF;

    IF EXISTS (SELECT 1 FROM public.worker_rescore_due_tenants(10) d WHERE d.due_tenant_id = tenant_a) THEN
        RAISE EXCEPTION 'Freshly re-scored tenant reported due';
    END IF;
    PERFORM set_config('rescore_test.run', run_id, true);
END $$;

-- 4. The worker role has no table access of its own.
DO $$
BEGIN
    BEGIN
        PERFORM 1 FROM public.discover_rescore_run LIMIT 1;
        RAISE EXCEPTION 'Worker read the run table directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        PERFORM 1 FROM public.opportunity_score_revision LIMIT 1;
        RAISE EXCEPTION 'Worker read score revisions directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

-- 5. The system revision explains itself and stays append-only.
RESET ROLE;
DO $$
DECLARE
    r record;
    v_audits integer;
BEGIN
    SELECT * INTO r FROM opportunity_score_revision
    WHERE opportunity_match_id = current_setting('rescore_test.match')::uuid AND revision = 2;
    IF r.actor_type <> 'SYSTEM' OR r.actor_id IS NOT NULL OR r.trigger_kind <> 'EVENT'
       OR r.change_reasons <> '["SIGNAL_REVISED"]'::jsonb OR r.previous_fit_score <> 72
       OR r.rescore_run_id <> current_setting('rescore_test.run')::uuid OR r.fit_score <> 65 THEN
        RAISE EXCEPTION 'System revision not recorded as expected: %', row_to_json(r);
    END IF;
    SELECT count(*) INTO v_audits FROM audit_event
    WHERE actor_type = 'SYSTEM' AND action IN ('discover.rescore_run_started', 'discover.match_rescored_system',
      'discover.rescore_run_finished') AND tenant_id = '20000000-0000-4000-8000-000000000001';
    IF v_audits <> 3 THEN RAISE EXCEPTION 'Expected 3 system audit rows, found %', v_audits; END IF;

    BEGIN
        UPDATE opportunity_score_revision SET fit_score = 1
        WHERE opportunity_match_id = current_setting('rescore_test.match')::uuid AND revision = 2;
        RAISE EXCEPTION 'Score revision was mutated';
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM NOT LIKE '%append-only%' THEN RAISE; END IF;
    END;

    BEGIN
        INSERT INTO opportunity_score_revision (tenant_id, opportunity_match_id, revision, scoring_version,
          signal_revision, target_basis, evidence_count, capacity_state, fit_score, feasibility_status,
          score_inputs, actor_id, actor_type)
        VALUES ('20000000-0000-4000-8000-000000000001', current_setting('rescore_test.match')::uuid, 9, 0, 1, 'x', 0,
          'NOT_REQUESTED', NULL, 'UNKNOWN', '{}'::jsonb, NULL, 'SYSTEM');
        RAISE EXCEPTION 'System revision without a run accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Simulate a dead worker: open a run and let its lease lapse.
    EXECUTE 'SET LOCAL ROLE demandda_engagement_worker';
    PERFORM set_config('rescore_test.dead_run',
      public.worker_rescore_claim('20000000-0000-4000-8000-000000000001', 'SCHEDULED', 'worker-dead', 'job-dead', 60)->'data'->>'runId', true);
    EXECUTE 'RESET ROLE';
    UPDATE discover_rescore_run SET lease_expires_at = now() - interval '1 second'
    WHERE id = current_setting('rescore_test.dead_run')::uuid;
END $$;

-- 6. The next claim recovers the dead run, and the dead worker is fenced out.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    dead uuid := current_setting('rescore_test.dead_run')::uuid;
BEGIN
    res := public.worker_rescore_candidates(tenant_a, dead, 1, 10);
    IF res->>'code' <> 'LEASE_EXPIRED' THEN RAISE EXCEPTION 'Expired lease still worked: %', res; END IF;

    res := public.worker_rescore_claim(tenant_a, 'SCHEDULED', 'worker-3', 'job-4', 60);
    IF (res->'data'->>'recoveredFrom')::uuid IS DISTINCT FROM dead THEN
        RAISE EXCEPTION 'Dead run not recovered: %', res;
    END IF;
    res := public.worker_rescore_finish(tenant_a, dead, 1, 'SUCCEEDED', 0, 0, 0, NULL);
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Recovered run finished by the dead worker: %', res; END IF;
END $$;

RESET ROLE;
DO $$
DECLARE
    v_status text;
    v_error text;
BEGIN
    SELECT status, error_code INTO v_status, v_error FROM discover_rescore_run
    WHERE id = current_setting('rescore_test.dead_run')::uuid;
    IF v_status <> 'FAILED' OR v_error <> 'LEASE_EXPIRED' THEN
        RAISE EXCEPTION 'Dead run not closed as LEASE_EXPIRED: % %', v_status, v_error;
    END IF;
    -- Close the recovery run so later checks start from no open run.
    UPDATE discover_rescore_run SET status = 'SUCCEEDED', finished_at = now()
    WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND status = 'RUNNING';
END $$;

-- 7. A member's manual re-score is explained automatically.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    tenant_b uuid := '20000000-0000-4000-8000-000000000002';
    session_token text := 'synthetic-rescore-session';
BEGIN
    res := public.workspace_discover(session_token, tenant_a, 'revise_signal',
        jsonb_build_object('demandSignalId', current_setting('rescore_test.signal'), 'expectedRevision', 2,
          'title', 'Hotel planter tender 2028', 'summary', 'Second refresh', 'observedAt', '2026-12-01T00:00:00Z'), 'rs-req-4');
    res := public.workspace_discover(session_token, tenant_a, 'record_rescore',
        jsonb_build_object('matchId', current_setting('rescore_test.match'), 'scoringVersion', 0, 'fitScore', 60,
          'feasibilityStatus', 'FEASIBLE', 'capacityState', 'NOT_REQUESTED', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":0.7,"commercialFit":0.5}'::jsonb), 'rs-req-5');
    IF (res->'data'->>'revision')::int <> 3 THEN RAISE EXCEPTION 'Manual re-score failed: %', res; END IF;

    res := public.workspace_rescore(session_token, tenant_a, 'history',
        jsonb_build_object('matchId', current_setting('rescore_test.match')));
    IF jsonb_array_length(res->'data'->'revisions') <> 3
       OR res->'data'->'revisions'->0->>'trigger' <> 'MANUAL'
       OR res->'data'->'revisions'->0->>'actorType' <> 'MEMBER'
       OR res->'data'->'revisions'->0->'changeReasons' <> '["SIGNAL_REVISED"]'::jsonb
       OR (res->'data'->'revisions'->0->>'previousFitScore')::int <> 65
       OR res->'data'->'revisions'->1->>'trigger' <> 'EVENT'
       OR res->'data'->'revisions'->2->>'trigger' <> 'INITIAL' THEN
        RAISE EXCEPTION 'History not explained: %', res;
    END IF;

    res := public.workspace_rescore(session_token, tenant_b, 'history',
        jsonb_build_object('matchId', current_setting('rescore_test.match')));
    IF res->>'code' <> 'MATCH_NOT_FOUND' THEN RAISE EXCEPTION 'History leaked across tenants: %', res; END IF;

    res := public.workspace_rescore(session_token, tenant_a, 'status');
    IF (res->'data'->'policy'->>'enabled')::boolean IS NOT TRUE
       OR (res->'data'->'policy'->>'intervalMinutes')::int <> 1440
       OR jsonb_array_length(res->'data'->'runs') < 2
       OR res->'data'->>'lastSuccessAt' IS NULL
       OR res->'data'->'matches'->0->>'lastEvaluatedAt' IS NULL THEN
        RAISE EXCEPTION 'Status missing fields: %', res;
    END IF;
    res := public.workspace_rescore(session_token, tenant_b, 'status');
    IF jsonb_array_length(res->'data'->'runs') <> 0 OR jsonb_array_length(res->'data'->'matches') <> 0 THEN
        RAISE EXCEPTION 'Status leaked across tenants: %', res;
    END IF;

    res := public.workspace_rescore(session_token, tenant_a, 'set_policy',
        '{"enabled":true,"intervalMinutes":5,"debounceSeconds":60,"maxMatchesPerRun":100}'::jsonb, 'rs-req-6');
    IF res->>'code' <> 'INVALID_RESCORE' THEN RAISE EXCEPTION 'Interval below 15 minutes accepted: %', res; END IF;
    res := public.workspace_rescore(session_token, tenant_a, 'set_policy',
        '{"enabled":true,"intervalMinutes":60,"debounceSeconds":30,"maxMatchesPerRun":100}'::jsonb, NULL);
    IF res->>'code' <> 'INVALID_RESCORE' THEN RAISE EXCEPTION 'Policy change without request id accepted: %', res; END IF;
    res := public.workspace_rescore(session_token, tenant_a, 'set_policy',
        '{"enabled":false,"intervalMinutes":60,"debounceSeconds":30,"maxMatchesPerRun":100}'::jsonb, 'rs-req-7');
    IF (res->'data'->'policy'->>'enabled')::boolean IS NOT FALSE THEN RAISE EXCEPTION 'Policy not saved: %', res; END IF;
    res := public.workspace_rescore(session_token, tenant_a, 'drop_everything', NULL, 'rs-req-8');
    IF res->>'code' <> 'INVALID_RESCORE' THEN RAISE EXCEPTION 'Unknown operation accepted: %', res; END IF;
END $$;

-- 8. A disabled policy stops claims; a request re-enables an immediate EVENT run.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
BEGIN
    res := public.worker_rescore_claim(tenant_a, 'SCHEDULED', 'worker-4', 'job-5', 60);
    IF res->>'code' <> 'RESCORE_DISABLED' THEN RAISE EXCEPTION 'Disabled tenant claimed: %', res; END IF;
    IF EXISTS (SELECT 1 FROM public.worker_rescore_due_tenants(10) d WHERE d.due_tenant_id = tenant_a) THEN
        RAISE EXCEPTION 'Disabled tenant reported due';
    END IF;
END $$;

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.workspace_rescore('synthetic-rescore-session', '20000000-0000-4000-8000-000000000001', 'set_policy',
        '{"enabled":true,"intervalMinutes":60,"debounceSeconds":30,"maxMatchesPerRun":100}'::jsonb, 'rs-req-9');
    res := public.workspace_rescore('synthetic-rescore-session', '20000000-0000-4000-8000-000000000001', 'request',
        NULL, 'rs-req-10');
    IF res->'data'->'policy'->>'requestedAt' IS NULL THEN RAISE EXCEPTION 'Request not recorded: %', res; END IF;
END $$;

RESET ROLE;
-- Move earlier runs outside the debounce window so the request is the deciding input.
UPDATE discover_rescore_run SET started_at = now() - interval '1 hour'
WHERE tenant_id = '20000000-0000-4000-8000-000000000001';
UPDATE discover_rescore_policy SET requested_at = now()
WHERE tenant_id = '20000000-0000-4000-8000-000000000001';

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    due_trigger text;
BEGIN
    SELECT d.due_trigger INTO due_trigger FROM public.worker_rescore_due_tenants(10) d
    WHERE d.due_tenant_id = '20000000-0000-4000-8000-000000000001';
    IF due_trigger IS DISTINCT FROM 'EVENT' THEN RAISE EXCEPTION 'Requested run not due as EVENT: %', due_trigger; END IF;
END $$;

RESET ROLE;
ROLLBACK;
