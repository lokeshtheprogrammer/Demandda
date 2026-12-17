-- Outreach channel boundary checks. Run against a disposable migrated database
-- as its administration role. Everything is rolled back.
BEGIN;
SET CONSTRAINTS ALL DEFERRED;

INSERT INTO user_account (id, oidc_issuer, oidc_subject) VALUES
('10000000-0000-4000-8000-000000000001', 'https://identity.example.invalid', 'synthetic-owner'),
('10000000-0000-4000-8000-000000000002', 'https://identity.example.invalid', 'synthetic-reviewer');
INSERT INTO tenant (id, slug, name, timezone, locale, reporting_currency, demo_mode) VALUES
('20000000-0000-4000-8000-000000000001', 'outreach-a', 'Outreach A', 'UTC', 'en', 'INR', true),
('20000000-0000-4000-8000-000000000002', 'outreach-b', 'Outreach B', 'UTC', 'en', 'INR', true);
INSERT INTO tenant_member (id, tenant_id, user_id, role, status) VALUES
('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE'),
('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', 'REVIEWER', 'ACTIVE'),
('30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE');
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
('synthetic-outreach-owner', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
('synthetic-outreach-reviewer', '10000000-0000-4000-8000-000000000002', now() + interval '1 hour');

-- 1. An approved, consented email draft; channel readiness gates its dispatch.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    lead text;
    draft text;
    a uuid := '20000000-0000-4000-8000-000000000001';
    owner text := 'synthetic-outreach-owner';
    reviewer text := 'synthetic-outreach-reviewer';
    email_hash text := encode(sha256(convert_to('EMAIL' || chr(10) || 'ravi@example.com', 'UTF8')), 'hex');
BEGIN
    res := public.workspace_engagement(owner, a, 'create_lead', '{"displayName":"Ravi","sourceKind":"OUTBOUND"}'::jsonb, 'or-1');
    lead := res->'data'->>'id';
    res := public.workspace_engagement(owner, a, 'record_consent', jsonb_build_object('leadId', lead, 'status', 'GRANTED', 'source', 'Signed form'), 'or-2');
    res := public.workspace_engagement(owner, a, 'create_draft', jsonb_build_object('leadId', lead,
        'destination', 'email:ravi@example.com', 'payload', E'Subject: Hello\n\nHi Ravi {unsubscribe_link}',
        'costMicro', '0', 'currency', 'INR', 'expiresAt', (now() + interval '7 days')::text), 'or-3');
    draft := res->'data'->>'id';
    res := public.workspace_engagement(reviewer, a, 'review_draft', jsonb_build_object('draftId', draft, 'decision', 'APPROVE'), 'or-4');
    IF res->'data'->>'decision' <> 'APPROVE' THEN RAISE EXCEPTION 'Review failed: %', res; END IF;
    PERFORM set_config('outreach_test.lead', lead, true);
    PERFORM set_config('outreach_test.draft', draft, true);

    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', email_hash), 'or-5');
    IF res->>'code' <> 'CHANNEL_NOT_READY' THEN RAISE EXCEPTION 'Dispatch without a channel accepted: %', res; END IF;

    res := public.workspace_outreach(owner, a, 'set_channel', '{"provider":"EMAIL_SMTP","enabled":true,"senderIdentity":"Acme <sales@acme.example>","hourlyLimit":1,"dailyLimit":10}'::jsonb, 'or-6');
    IF res->>'code' <> 'INVALID_OUTREACH' THEN RAISE EXCEPTION 'Email channel without a credential reference accepted: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'set_channel', '{"provider":"EMAIL_SMTP","enabled":true,"credentialRef":"ACME_SMTP","senderIdentity":"Acme <sales@acme.example>","hourlyLimit":1,"dailyLimit":10}'::jsonb, 'or-7');
    IF res->'data'->>'provider' <> 'EMAIL_SMTP' THEN RAISE EXCEPTION 'Email channel rejected: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'set_channel', '{"provider":"EMAIL_GMAIL","enabled":true,"credentialRef":"ACME_GMAIL","senderIdentity":"sales@acme.example","hourlyLimit":5,"dailyLimit":10}'::jsonb, 'or-8');
    IF res->>'code' <> 'CHANNEL_ALREADY_ENABLED' THEN RAISE EXCEPTION 'Two enabled email providers accepted: %', res; END IF;
    res := public.workspace_outreach(reviewer, a, 'set_channel', '{"provider":"LINKEDIN_MANUAL","enabled":true,"hourlyLimit":5,"dailyLimit":10}'::jsonb, 'or-9');
    IF res->>'code' <> 'OUTREACH_WRITE_FORBIDDEN' THEN RAISE EXCEPTION 'Reviewer configured a channel: %', res; END IF;

    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', email_hash), 'or-10');
    IF res->>'code' <> 'CHANNEL_NOT_READY' THEN RAISE EXCEPTION 'Unverified channel dispatched: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'set_channel_verification', jsonb_build_object('provider', 'EMAIL_SMTP', 'verifiedUntil', (now() + interval '120 days')::text), 'or-11');
    IF res->>'code' <> 'INVALID_OUTREACH' THEN RAISE EXCEPTION 'Verification beyond 90 days accepted: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'set_channel_verification', jsonb_build_object('provider', 'EMAIL_SMTP', 'verifiedUntil', (now() + interval '30 days')::text), 'or-12');

    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'WHATSAPP', 'recipientHash', email_hash), 'or-13');
    IF res->>'code' <> 'CHANNEL_MISMATCH' THEN RAISE EXCEPTION 'Channel mismatch accepted: %', res; END IF;

    res := public.workspace_outreach(reviewer, a, 'suppress', jsonb_build_object('channel', 'EMAIL', 'recipientHash', email_hash, 'reason', 'MANUAL', 'addressHint', 'r***@example.com'), 'or-14');
    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', email_hash), 'or-15');
    IF res->>'code' <> 'RECIPIENT_SUPPRESSED' THEN RAISE EXCEPTION 'Suppressed recipient dispatched: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'overview');
    res := public.workspace_outreach(reviewer, a, 'lift_suppression', jsonb_build_object('suppressionId', res->'data'->'suppressions'->0->>'id', 'reason', 'Re-consented'), 'or-16');
    IF res->>'code' <> 'OUTREACH_WRITE_FORBIDDEN' THEN RAISE EXCEPTION 'Reviewer lifted a suppression: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'overview');
    res := public.workspace_outreach(owner, a, 'lift_suppression', jsonb_build_object('suppressionId', res->'data'->'suppressions'->0->>'id', 'reason', 'Re-consented in writing'), 'or-17');

    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', email_hash), 'or-18');
    IF res->'data'->>'provider' <> 'EMAIL_SMTP' OR res->'data'->>'status' <> 'PENDING' THEN RAISE EXCEPTION 'Valid dispatch refused: %', res; END IF;
    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', email_hash), 'or-19');
    IF res->>'code' <> 'DISPATCH_ALREADY_AUTHORIZED' THEN RAISE EXCEPTION 'Draft dispatched twice: %', res; END IF;

    -- A second draft to the same recipient, queued behind the hourly limit of 1.
    res := public.workspace_engagement(owner, a, 'create_draft', jsonb_build_object('leadId', lead,
        'destination', 'email:ravi@example.com', 'payload', E'Subject: Again\n\nSecond',
        'costMicro', '0', 'currency', 'INR', 'expiresAt', (now() + interval '7 days')::text), 'or-20');
    draft := res->'data'->>'id';
    res := public.workspace_engagement(reviewer, a, 'review_draft', jsonb_build_object('draftId', draft, 'decision', 'APPROVE'), 'or-21');
    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', email_hash), 'or-22');
    IF res->'data'->>'status' <> 'PENDING' THEN RAISE EXCEPTION 'Second dispatch refused: %', res; END IF;
END $$;

-- 2. The worker: the NRITAX claim ignores channel rows; the channel claim honours limits.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    claimed record;
    res jsonb;
    n integer;
    outcome text;
BEGIN
    SELECT count(*) INTO n FROM public.engagement_claim_outbox('nritax-worker', 10, 60);
    IF n <> 0 THEN RAISE EXCEPTION 'NRITAX claim took channel rows'; END IF;

    SELECT * INTO claimed FROM public.outreach_claim_outbox('mail-worker', 10, 60);
    IF claimed.provider IS DISTINCT FROM 'EMAIL_SMTP' THEN RAISE EXCEPTION 'Channel row not claimed: %', claimed; END IF;
    SELECT count(*) INTO n FROM public.outreach_claim_outbox('mail-worker', 10, 60);
    IF n <> 0 THEN RAISE EXCEPTION 'Hourly limit of 1 exceeded at claim'; END IF;

    res := public.outreach_message('other-worker', claimed.outbox_id);
    IF res->>'code' <> 'OUTBOX_LEASE_LOST' THEN RAISE EXCEPTION 'Message read without the lease: %', res; END IF;
    res := public.outreach_message('mail-worker', claimed.outbox_id);
    IF res->'data'->>'destination' <> 'email:ravi@example.com' OR res->'data'->>'credentialRef' <> 'ACME_SMTP'
       OR res->'data'->>'channel' <> 'EMAIL' THEN
        RAISE EXCEPTION 'Message wrong: %', res;
    END IF;
    outcome := public.engagement_record_outcome('mail-worker', claimed.outbox_id, 'SENT', 'smtp-queue-1', NULL);
    IF outcome <> 'SENT' THEN RAISE EXCEPTION 'Outcome not recorded: %', outcome; END IF;

    SELECT count(*) INTO n FROM public.outreach_claim_outbox('mail-worker', 10, 60);
    IF n <> 0 THEN RAISE EXCEPTION 'Second message sent within the hourly limit'; END IF;
    BEGIN
        PERFORM 1 FROM public.outreach_delivery_event LIMIT 1;
        RAISE EXCEPTION 'Worker read delivery events directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

-- 3. Unsubscribing makes the queued second message fail without a send.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    email_hash text := encode(sha256(convert_to('EMAIL' || chr(10) || 'ravi@example.com', 'UTF8')), 'hex');
BEGIN
    res := public.outreach_unsubscribe('20000000-0000-4000-8000-000000000001', 'EMAIL', email_hash);
    IF (res->'data'->>'suppressed')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'Unsubscribe failed: %', res; END IF;
    res := public.outreach_unsubscribe('20000000-0000-4000-8000-000000000001', 'FAX', email_hash);
    IF res->>'code' <> 'INVALID_OUTREACH' THEN RAISE EXCEPTION 'Unknown channel unsubscribed: %', res; END IF;
END $$;
RESET ROLE;
UPDATE outbox_event SET updated_at = now() - interval '2 hours'
WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND status = 'SENT';
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    n integer;
BEGIN
    SELECT count(*) INTO n FROM public.outreach_claim_outbox('mail-worker', 10, 60);
    IF n <> 0 THEN RAISE EXCEPTION 'Message to an unsubscribed recipient was claimed'; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM outbox_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001'
                   AND status = 'FAILED' AND last_error = 'RECIPIENT_SUPPRESSED') THEN
        RAISE EXCEPTION 'Suppressed message not failed';
    END IF;
END $$;

-- 4. WhatsApp delivery receipts are bound to the connector account, deduplicated,
--    and an opt-out suppresses the number. LinkedIn is manual only.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    draft text;
    a uuid := '20000000-0000-4000-8000-000000000001';
    b uuid := '20000000-0000-4000-8000-000000000002';
    owner text := 'synthetic-outreach-owner';
    reviewer text := 'synthetic-outreach-reviewer';
    lead text := current_setting('outreach_test.lead');
    wa_hash text := encode(sha256(convert_to('WHATSAPP' || chr(10) || '+919876543210', 'UTF8')), 'hex');
    li_hash text := encode(sha256(convert_to('LINKEDIN' || chr(10) || 'https://www.linkedin.com/in/ravi', 'UTF8')), 'hex');
    manual uuid;
BEGIN
    res := public.workspace_outreach(owner, a, 'set_channel', '{"provider":"WHATSAPP_CLOUD","enabled":true,"credentialRef":"ACME_WA","accountRef":"phone-number-1","hourlyLimit":5,"dailyLimit":10}'::jsonb, 'or-30');
    res := public.workspace_outreach(owner, a, 'set_channel_verification', jsonb_build_object('provider', 'WHATSAPP_CLOUD', 'verifiedUntil', (now() + interval '30 days')::text), 'or-31');
    res := public.workspace_engagement(owner, a, 'create_draft', jsonb_build_object('leadId', lead,
        'destination', 'whatsapp:+919876543210', 'payload', 'Hello from Acme', 'costMicro', '0', 'currency', 'INR',
        'expiresAt', (now() + interval '7 days')::text), 'or-32');
    draft := res->'data'->>'id';
    res := public.workspace_engagement(reviewer, a, 'review_draft', jsonb_build_object('draftId', draft, 'decision', 'APPROVE'), 'or-33');
    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'WHATSAPP', 'recipientHash', wa_hash), 'or-34');
    IF res->'data'->>'provider' <> 'WHATSAPP_CLOUD' THEN RAISE EXCEPTION 'WhatsApp dispatch refused: %', res; END IF;

    res := public.workspace_outreach(owner, a, 'set_channel', '{"provider":"LINKEDIN_MANUAL","enabled":true,"hourlyLimit":5,"dailyLimit":10}'::jsonb, 'or-35');
    res := public.workspace_engagement(owner, a, 'create_draft', jsonb_build_object('leadId', lead,
        'destination', 'linkedin:https://www.linkedin.com/in/ravi', 'payload', 'Hello on LinkedIn', 'costMicro', '0',
        'currency', 'INR', 'expiresAt', (now() + interval '7 days')::text), 'or-36');
    draft := res->'data'->>'id';
    res := public.workspace_engagement(reviewer, a, 'review_draft', jsonb_build_object('draftId', draft, 'decision', 'APPROVE'), 'or-37');
    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'LINKEDIN', 'recipientHash', li_hash), 'or-38');
    IF res->'data'->>'status' <> 'MANUAL_SEND_REQUIRED' THEN RAISE EXCEPTION 'LinkedIn dispatch not manual: %', res; END IF;

    res := public.workspace_outreach(owner, a, 'overview');
    IF jsonb_array_length(res->'data'->'manualQueue') <> 1 THEN RAISE EXCEPTION 'Manual queue wrong: %', res; END IF;
    manual := (res->'data'->'manualQueue'->0->>'outboxId')::uuid;
    PERFORM set_config('outreach_test.manual', manual::text, true);

    res := public.workspace_outreach(owner, b, 'mark_manual_sent', jsonb_build_object('outboxId', manual), 'or-39');
    IF res->>'code' <> 'OUTBOX_NOT_FOUND' THEN RAISE EXCEPTION 'Manual send marked from another tenant: %', res; END IF;
    res := public.workspace_outreach(owner, b, 'overview');
    IF jsonb_array_length(res->'data'->'recent') <> 0 OR jsonb_array_length(res->'data'->'suppressions') <> 0 THEN
        RAISE EXCEPTION 'Outreach overview leaked across tenants: %', res;
    END IF;
END $$;

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    claimed record;
    outcome text;
BEGIN
    SELECT * INTO claimed FROM public.outreach_claim_outbox('wa-worker', 10, 60);
    IF claimed.provider IS DISTINCT FROM 'WHATSAPP_CLOUD' THEN RAISE EXCEPTION 'WhatsApp row not claimed (or LinkedIn claimed): %', claimed; END IF;
    outcome := public.engagement_record_outcome('wa-worker', claimed.outbox_id, 'SENT', 'wamid.FIXTURE1', NULL);
    IF EXISTS (SELECT 1 FROM public.outreach_claim_outbox('wa-worker', 10, 60)) THEN
        RAISE EXCEPTION 'LinkedIn row was claimed by a worker';
    END IF;
END $$;

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    wa_hash text := encode(sha256(convert_to('WHATSAPP' || chr(10) || '+919876543210', 'UTF8')), 'hex');
BEGIN
    res := public.outreach_record_delivery('WHATSAPP_CLOUD', 'phone-number-1', 'evt-1', repeat('a', 64), 'wamid.FIXTURE1', 'DELIVERED', 'delivered', now(), NULL);
    IF (res->'data'->>'matched')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'Delivery not matched: %', res; END IF;
    res := public.outreach_record_delivery('WHATSAPP_CLOUD', 'phone-number-1', 'evt-1', repeat('a', 64), 'wamid.FIXTURE1', 'DELIVERED', 'delivered', now(), NULL);
    IF res->>'code' <> 'DUPLICATE_EVENT' THEN RAISE EXCEPTION 'Replayed webhook accepted: %', res; END IF;
    res := public.outreach_record_delivery('WHATSAPP_CLOUD', 'unknown-account', 'evt-2', repeat('a', 64), 'wamid.FIXTURE1', 'READ', '', now(), NULL);
    IF res->>'code' <> 'CONNECTOR_NOT_BOUND' THEN RAISE EXCEPTION 'Unbound account accepted: %', res; END IF;
    res := public.outreach_record_delivery('WHATSAPP_CLOUD', 'phone-number-1', 'evt-3', repeat('b', 64), NULL, 'OPTED_OUT', 'STOP', now(), wa_hash);
    IF res ? 'code' THEN RAISE EXCEPTION 'Opt-out not recorded: %', res; END IF;

    res := public.workspace_outreach('synthetic-outreach-reviewer', '20000000-0000-4000-8000-000000000001', 'mark_manual_sent',
        jsonb_build_object('outboxId', current_setting('outreach_test.manual')), 'or-40');
    IF res->'data'->>'status' <> 'SENT' THEN RAISE EXCEPTION 'Manual send not recorded: %', res; END IF;

    res := public.workspace_outreach('synthetic-outreach-owner', '20000000-0000-4000-8000-000000000001', 'overview');
    IF jsonb_array_length(res->'data'->'manualQueue') <> 0
       OR (SELECT count(*) FROM jsonb_array_elements(res->'data'->'suppressions') s WHERE s->>'channel' = 'WHATSAPP' AND s->>'reason' = 'OPTED_OUT') <> 1
       OR (SELECT count(*) FROM jsonb_array_elements(res->'data'->'suppressions') s WHERE s->>'channel' = 'EMAIL' AND s->>'reason' = 'UNSUBSCRIBED') <> 1 THEN
        RAISE EXCEPTION 'Overview after deliveries wrong: %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    BEGIN
        UPDATE outreach_delivery_event SET detail = 'tampered';
        RAISE EXCEPTION 'Delivery event was changed';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

-- 5. A message claimed and then suppressed is never sent, and ends FAILED.
--    The reconciliation sweep runs under the worker role.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    lead text;
    draft text;
    a uuid := '20000000-0000-4000-8000-000000000001';
    owner text := 'synthetic-outreach-owner';
    reviewer text := 'synthetic-outreach-reviewer';
    sam_hash text := encode(sha256(convert_to('EMAIL' || chr(10) || 'sam@example.com', 'UTF8')), 'hex');
BEGIN
    res := public.workspace_engagement(owner, a, 'create_lead', '{"displayName":"Sam","sourceKind":"OUTBOUND"}'::jsonb, 'or-50');
    lead := res->'data'->>'id';
    res := public.workspace_engagement(owner, a, 'record_consent', jsonb_build_object('leadId', lead, 'status', 'GRANTED', 'source', 'Signed form'), 'or-51');
    res := public.workspace_engagement(owner, a, 'create_draft', jsonb_build_object('leadId', lead,
        'destination', 'email:sam@example.com', 'payload', E'Subject: Sam\n\nHi Sam {unsubscribe_link}',
        'costMicro', '0', 'currency', 'INR', 'expiresAt', (now() + interval '7 days')::text), 'or-52');
    draft := res->'data'->>'id';
    res := public.workspace_engagement(reviewer, a, 'review_draft', jsonb_build_object('draftId', draft, 'decision', 'APPROVE'), 'or-53');
    res := public.workspace_outreach(owner, a, 'dispatch', jsonb_build_object('draftId', draft, 'channel', 'EMAIL', 'recipientHash', sam_hash), 'or-54');
    IF res->'data'->>'status' <> 'PENDING' THEN RAISE EXCEPTION 'Dispatch to Sam refused: %', res; END IF;
    PERFORM set_config('outreach_test.sam_hash', sam_hash, true);
END $$;

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    claimed record;
    res jsonb;
BEGIN
    SELECT * INTO claimed FROM public.outreach_claim_outbox('mail-worker', 10, 60);
    IF claimed.provider IS DISTINCT FROM 'EMAIL_SMTP' THEN RAISE EXCEPTION 'Sam not claimed: %', claimed; END IF;
    PERFORM set_config('outreach_test.sam_outbox', claimed.outbox_id::text, true);
END $$;

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    a uuid := '20000000-0000-4000-8000-000000000001';
BEGIN
    res := public.workspace_outreach('synthetic-outreach-owner', a, 'suppress', jsonb_build_object('channel', 'EMAIL',
        'recipientHash', current_setting('outreach_test.sam_hash'), 'reason', 'MANUAL', 'addressHint', 's***@example.com'), 'or-55');
    IF res->>'code' IS NOT NULL THEN RAISE EXCEPTION 'Suppression after claim refused: %', res; END IF;
END $$;

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    sent integer := 0;
BEGIN
    res := public.outreach_message('mail-worker', current_setting('outreach_test.sam_outbox')::uuid);
    IF res->>'code' <> 'RECIPIENT_SUPPRESSED' THEN RAISE EXCEPTION 'Suppressed message still readable for send: %', res; END IF;
    IF res ? 'data' THEN sent := 1; END IF;
    IF sent <> 0 THEN RAISE EXCEPTION 'Message returned with a send payload'; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM outbox_event
                   WHERE id = current_setting('outreach_test.sam_outbox')::uuid
                     AND status = 'FAILED' AND last_error = 'RECIPIENT_SUPPRESSED') THEN
        RAISE EXCEPTION 'Suppressed-after-claim row not finalised as FAILED';
    END IF;
END $$;

-- 6. The reconciliation sweep runs under the worker role and reports a count.
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    moved integer;
BEGIN
    moved := public.worker_reconcile_stranded_approvals(600);
    IF moved IS NULL OR moved < 0 THEN RAISE EXCEPTION 'Reconcile sweep returned %', moved; END IF;
    BEGIN
        PERFORM public.worker_reconcile_stranded_approvals(5);
        RAISE EXCEPTION 'Reconcile accepted an age below one minute';
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM NOT LIKE 'INVALID_AGENT%' THEN RAISE; END IF;
    END;
END $$;
RESET ROLE;

-- 7. Email bounce feed: an authenticated event is recorded once, replays are
--    refused, unknown rows and unknown event kinds are rejected.
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    sam_outbox uuid := current_setting('outreach_test.sam_outbox')::uuid;
BEGIN
    res := public.outreach_record_email_event(sam_outbox, 'mail-evt-1', repeat('c', 64), 'BOUNCED', '550 unknown user', now());
    IF NOT (res ? 'data') THEN RAISE EXCEPTION 'Bounce not recorded: %', res; END IF;
    res := public.outreach_record_email_event(sam_outbox, 'mail-evt-1', repeat('c', 64), 'BOUNCED', '550 unknown user', now());
    IF res->>'code' <> 'DUPLICATE_EVENT' THEN RAISE EXCEPTION 'Replayed bounce accepted: %', res; END IF;
    res := public.outreach_record_email_event(gen_random_uuid(), 'mail-evt-2', repeat('d', 64), 'BOUNCED', '', now());
    IF res->>'code' <> 'OUTBOX_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown outbox row accepted: %', res; END IF;
    res := public.outreach_record_email_event(sam_outbox, 'mail-evt-3', repeat('e', 64), 'DELIVERED', '', now());
    IF res->>'code' <> 'INVALID_OUTREACH' THEN RAISE EXCEPTION 'Non-bounce event accepted: %', res; END IF;
END $$;
RESET ROLE;

ROLLBACK;
