-- AI employee tool execution and approval boundary checks. Run against a
-- disposable migrated database as its administration role. Rolled back.
BEGIN;
SET CONSTRAINTS ALL DEFERRED;

INSERT INTO user_account (id, oidc_issuer, oidc_subject) VALUES
('10000000-0000-4000-8000-000000000001', 'https://identity.example.invalid', 'synthetic-owner'),
('10000000-0000-4000-8000-000000000002', 'https://identity.example.invalid', 'synthetic-admin');
INSERT INTO tenant (id, slug, name, timezone, locale, reporting_currency, demo_mode) VALUES
('20000000-0000-4000-8000-000000000001', 'agent-a', 'Agent A', 'UTC', 'en', 'INR', true),
('20000000-0000-4000-8000-000000000002', 'agent-b', 'Agent B', 'UTC', 'en', 'INR', true);
INSERT INTO tenant_member (id, tenant_id, user_id, role, status) VALUES
('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE'),
('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', 'ADMIN', 'ACTIVE'),
('30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE');
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
('synthetic-agent-owner', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
('synthetic-agent-admin', '10000000-0000-4000-8000-000000000002', now() + interval '1 hour');

-- 1. Registry: every external-effect tool has an approval category, and only those.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM tool_registry WHERE (risk_class = 'EXTERNAL_EFFECT') <> (approval_category IS NOT NULL)) THEN
        RAISE EXCEPTION 'Registry approval categories inconsistent';
    END IF;
    IF (SELECT count(*) FROM tool_registry WHERE key IN ('outreach.send', 'offerings.publish', 'commitments.make',
        'external.update', 'data.share', 'contracts.accept') AND risk_class = 'EXTERNAL_EFFECT') <> 6 THEN
        RAISE EXCEPTION 'External-effect tools missing from the registry';
    END IF;
END $$;

-- 2. A member sets a budget, enables tools and admits a run.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    goal_id text;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    s text := 'synthetic-agent-owner';
    tool_key text;
BEGIN
    res := public.workspace_ai(s, tenant_a, 'create_goal', '{"title":"Grow filing clients","objective":"Find NRI tax demand"}'::jsonb, 'ag-req-1');
    goal_id := res->'data'->>'id';
    IF goal_id IS NULL THEN RAISE EXCEPTION 'Goal fixture failed: %', res; END IF;
    res := public.workspace_ai(s, tenant_a, 'set_budget_policy', '{"limitMicro":"10000000"}'::jsonb, 'ag-req-2');
    FOREACH tool_key IN ARRAY ARRAY['demand.analyze', 'outreach.draft', 'outreach.send', 'contracts.accept', 'opportunities.rescore'] LOOP
        res := public.workspace_ai(s, tenant_a, 'set_tool_enabled', jsonb_build_object('toolKey', tool_key, 'enabled', true), 'ag-req-t-' || tool_key);
        IF res ? 'code' THEN RAISE EXCEPTION 'Enable % failed: %', tool_key, res; END IF;
    END LOOP;

    -- A tool that is registered but not enabled keeps the run out (fail closed).
    res := public.workspace_ai(s, tenant_a, 'admit_run', jsonb_build_object('goalId', goal_id,
        'requestedToolKeys', '["reports.generate"]'::jsonb, 'maxSteps', 5, 'maxCostMicro', '0'), 'ag-req-3');
    IF res->>'code' <> 'TOOL_NOT_AUTHORIZED' THEN RAISE EXCEPTION 'Disabled tool admitted: %', res; END IF;

    res := public.workspace_ai(s, tenant_a, 'admit_run', jsonb_build_object('goalId', goal_id,
        'requestedToolKeys', '["demand.analyze","outreach.draft","outreach.send","contracts.accept","opportunities.rescore"]'::jsonb,
        'maxSteps', 10, 'maxCostMicro', '0'), 'ag-req-4');
    IF res->'data'->>'runId' IS NULL THEN RAISE EXCEPTION 'Run not admitted: %', res; END IF;
    PERFORM set_config('agent_test.run', res->'data'->>'runId', true);
END $$;

-- 3. The worker executes through fences and can never mark an external effect done.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    tenant_b uuid := '20000000-0000-4000-8000-000000000002';
    run uuid := current_setting('agent_test.run')::uuid;
    fence bigint;
    artifact text;
    approval jsonb;
BEGIN
    -- The dispatcher lists the queued run once, at fence 0, only for its tenant.
    IF NOT EXISTS (SELECT 1 FROM public.worker_queued_runs(10) q
                   WHERE q.queued_run_id = run AND q.queued_tenant_id = tenant_a AND q.queued_fence_token = 0) THEN
        RAISE EXCEPTION 'Queued run not dispatched';
    END IF;
    res := public.worker_agent_start(tenant_a, run, 0);
    fence := (res->'data'->>'fenceToken')::bigint;
    IF EXISTS (SELECT 1 FROM public.worker_queued_runs(10) q WHERE q.queued_run_id = run) THEN
        RAISE EXCEPTION 'Started run still listed as queued';
    END IF;
    IF fence IS NULL THEN RAISE EXCEPTION 'Start failed: %', res; END IF;

    res := public.worker_agent_context(tenant_a, run, fence);
    IF jsonb_array_length(res->'data'->'tools') <> 5 OR (res->'data'->'tools'->0->>'enabled')::boolean IS NOT TRUE
       OR res->'data'->'goal'->>'title' <> 'Grow filing clients' OR res->'data'->'workspace'->>'currency' <> 'INR' THEN
        RAISE EXCEPTION 'Context wrong: %', res;
    END IF;
    res := public.worker_agent_context(tenant_b, run, fence);
    IF res ? 'data' THEN RAISE EXCEPTION 'Context read across tenants: %', res; END IF;
    res := public.worker_agent_context(tenant_a, run, fence + 5);
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Stale fence read context: %', res; END IF;

    res := public.worker_agent_record_task(tenant_a, run, fence, 1, 'outreach.draft', 'DONE', '{}', '{}', NULL, NULL, NULL);
    IF res->>'code' <> 'TOOL_NOT_REQUESTED' THEN RAISE EXCEPTION 'Tool recorded at the wrong ordinal: %', res; END IF;

    res := public.worker_agent_record_task(tenant_a, run, fence, 1, 'demand.analyze', 'DONE', '{}',
        '{"total":0}', '{"kind":"ANALYSIS","title":"Demand analysis","content":{"total":0}}'::jsonb, NULL, NULL);
    IF res->'data'->>'artifactId' IS NULL THEN RAISE EXCEPTION 'Analysis not recorded: %', res; END IF;
    res := public.worker_agent_record_task(tenant_a, run, fence, 1, 'demand.analyze', 'DONE', '{}', '{}', NULL, NULL, NULL);
    IF res->>'code' <> 'TASK_EXISTS' THEN RAISE EXCEPTION 'Tool recorded twice: %', res; END IF;

    res := public.worker_agent_record_task(tenant_a, run, fence, 2, 'outreach.draft', 'DONE', '{}', '{}',
        '{"kind":"OUTREACH_DRAFT","title":"Outreach draft","content":{"subject":"Hello","body":"Hi {unsubscribe_link}"}}'::jsonb, NULL, NULL);
    artifact := res->'data'->>'artifactId';
    IF artifact IS NULL THEN RAISE EXCEPTION 'Outreach draft not recorded: %', res; END IF;

    -- An external effect reported as DONE is refused.
    res := public.worker_agent_record_task(tenant_a, run, fence, 3, 'outreach.send', 'DONE', '{}', '{}', NULL, NULL, NULL);
    IF res->>'code' <> 'APPROVAL_REQUIRED' THEN RAISE EXCEPTION 'External effect marked done: %', res; END IF;
    -- The approval category must match the registry.
    approval := jsonb_build_object('category', 'ACCEPT_CONTRACT', 'artifactId', artifact,
        'payload', jsonb_build_object('artifactId', artifact, 'channel', 'EMAIL'), 'payloadHash', repeat('a', 64));
    res := public.worker_agent_record_task(tenant_a, run, fence, 3, 'outreach.send', 'AWAITING_APPROVAL', '{}', '{}', NULL, approval, NULL);
    IF res->>'code' <> 'INVALID_APPROVAL' THEN RAISE EXCEPTION 'Wrong approval category accepted: %', res; END IF;

    approval := jsonb_set(approval, '{category}', '"SEND_OUTREACH"');
    res := public.worker_agent_record_task(tenant_a, run, fence, 3, 'outreach.send', 'AWAITING_APPROVAL', '{}', '{}', NULL, approval, NULL);
    IF res->'data'->>'approvalId' IS NULL THEN RAISE EXCEPTION 'Outreach approval not requested: %', res; END IF;
    PERFORM set_config('agent_test.send', res->'data'->>'approvalId', true);

    res := public.worker_agent_record_task(tenant_a, run, fence, 4, 'contracts.accept', 'AWAITING_APPROVAL', '{}', '{"automated":false}', NULL,
        jsonb_build_object('category', 'ACCEPT_CONTRACT', 'payload', '{"action":"Accept","automated":false}'::jsonb,
          'payloadHash', repeat('b', 64)), NULL);
    PERFORM set_config('agent_test.contract', res->'data'->>'approvalId', true);

    -- Finishing before every tool has an outcome is refused.
    res := public.worker_agent_finish(tenant_a, run, fence, 'SUCCEEDED', 0);
    IF res->>'code' <> 'TOOL_EXECUTION_REQUIRED' THEN RAISE EXCEPTION 'Run finished with a tool outstanding: %', res; END IF;

    res := public.worker_agent_record_task(tenant_a, run, fence, 5, 'opportunities.rescore', 'DONE', '{}', '{"requested":true}', NULL, NULL, 'REQUEST_RESCORE');
    IF res ? 'code' THEN RAISE EXCEPTION 'Re-score effect not recorded: %', res; END IF;

    res := public.worker_agent_finish(tenant_a, run, fence, 'SUCCEEDED', 0);
    IF res->'data'->>'status' <> 'SUCCEEDED' THEN RAISE EXCEPTION 'Run not settled: %', res; END IF;
    res := public.worker_agent_record_task(tenant_a, run, fence, 5, 'opportunities.rescore', 'DONE', '{}', '{}', NULL, NULL, NULL);
    IF NOT res ? 'code' THEN RAISE EXCEPTION 'Task recorded after the run finished: %', res; END IF;

    BEGIN
        PERFORM 1 FROM public.tool_approval_request LIMIT 1;
        RAISE EXCEPTION 'Worker read approvals directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

-- 4. Members decide: hash binding, owner-only categories, tenancy, immutability.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    tenant_b uuid := '20000000-0000-4000-8000-000000000002';
    send uuid := current_setting('agent_test.send')::uuid;
    contract uuid := current_setting('agent_test.contract')::uuid;
BEGIN
    res := public.workspace_agent('synthetic-agent-owner', tenant_a, 'overview');
    IF jsonb_array_length(res->'data'->'approvals') <> 2 OR jsonb_array_length(res->'data'->'artifacts') <> 2 THEN
        RAISE EXCEPTION 'Overview wrong: %', res;
    END IF;
    res := public.workspace_agent('synthetic-agent-owner', tenant_b, 'approval', jsonb_build_object('approvalId', send));
    IF res->>'code' <> 'APPROVAL_NOT_FOUND' THEN RAISE EXCEPTION 'Approval visible across tenants: %', res; END IF;

    res := public.workspace_agent('synthetic-agent-admin', tenant_a, 'decide',
        jsonb_build_object('approvalId', send, 'decision', 'APPROVE', 'expectedHash', repeat('c', 64)), 'ag-req-5');
    IF res->>'code' <> 'APPROVAL_HASH_MISMATCH' THEN RAISE EXCEPTION 'Approval with the wrong hash accepted: %', res; END IF;

    res := public.workspace_agent('synthetic-agent-admin', tenant_a, 'decide',
        jsonb_build_object('approvalId', contract, 'decision', 'APPROVE', 'expectedHash', repeat('b', 64)), 'ag-req-6');
    IF res->>'code' <> 'OWNER_APPROVAL_REQUIRED' THEN RAISE EXCEPTION 'Admin accepted a contract: %', res; END IF;

    res := public.workspace_agent('synthetic-agent-owner', tenant_a, 'record_execution',
        jsonb_build_object('approvalId', send, 'outcome', 'EXECUTED'), 'ag-req-7');
    IF res->>'code' <> 'APPROVAL_NOT_APPROVED' THEN RAISE EXCEPTION 'Execution recorded before approval: %', res; END IF;

    res := public.workspace_agent('synthetic-agent-admin', tenant_a, 'decide',
        jsonb_build_object('approvalId', send, 'decision', 'APPROVE', 'expectedHash', repeat('a', 64), 'reason', 'Reviewed'), 'ag-req-8');
    IF res->'data'->>'status' <> 'APPROVED' THEN RAISE EXCEPTION 'Valid approval refused: %', res; END IF;
    res := public.workspace_agent('synthetic-agent-owner', tenant_a, 'decide',
        jsonb_build_object('approvalId', send, 'decision', 'REJECT', 'expectedHash', repeat('a', 64)), 'ag-req-9');
    IF res->>'code' <> 'APPROVAL_NOT_PENDING' THEN RAISE EXCEPTION 'Decided approval decided again: %', res; END IF;

    res := public.workspace_agent('synthetic-agent-owner', tenant_a, 'record_execution',
        jsonb_build_object('approvalId', send, 'outcome', 'EXECUTED', 'result', '{"draftId":"x"}'::jsonb), 'ag-req-10');
    IF res->'data'->>'status' <> 'EXECUTED' THEN RAISE EXCEPTION 'Execution not recorded: %', res; END IF;

    res := public.workspace_agent('synthetic-agent-owner', tenant_a, 'decide',
        jsonb_build_object('approvalId', contract, 'decision', 'REJECT', 'expectedHash', repeat('b', 64)), 'ag-req-11');
    IF res->'data'->>'status' <> 'REJECTED' THEN RAISE EXCEPTION 'Owner rejection failed: %', res; END IF;
END $$;

RESET ROLE;
DO $$
DECLARE
    v_status text;
    v_requested timestamptz;
BEGIN
    SELECT status INTO v_status FROM agent_artifact
    WHERE id = (SELECT artifact_id FROM tool_approval_request WHERE id = current_setting('agent_test.send')::uuid);
    IF v_status <> 'APPLIED' THEN RAISE EXCEPTION 'Executed draft not marked applied: %', v_status; END IF;

    SELECT requested_at INTO v_requested FROM discover_rescore_policy WHERE tenant_id = '20000000-0000-4000-8000-000000000001';
    IF v_requested IS NULL THEN RAISE EXCEPTION 'Re-score effect did not request a run'; END IF;

    BEGIN
        UPDATE tool_approval_request SET payload = '{"tampered":true}'::jsonb WHERE id = current_setting('agent_test.send')::uuid;
        RAISE EXCEPTION 'Approval payload was changed';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM tool_approval_request WHERE id = current_setting('agent_test.contract')::uuid;
        RAISE EXCEPTION 'Approval was deleted';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    IF (SELECT count(*) FROM audit_event WHERE action IN ('ai.tool_executed', 'ai.approval_requested', 'ai.approval_decided', 'ai.approval_executed')
        AND tenant_id = '20000000-0000-4000-8000-000000000001') < 9 THEN
        RAISE EXCEPTION 'Tool and approval actions not audited';
    END IF;
END $$;

ROLLBACK;
