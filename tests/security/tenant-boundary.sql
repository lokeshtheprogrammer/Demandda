-- Run against a disposable migrated database as its administration role.
BEGIN;

INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000001', 'https://identity.example.invalid', 'synthetic-owner');
INSERT INTO tenant (id, slug, name, timezone, locale, reporting_currency, demo_mode) VALUES
('20000000-0000-4000-8000-000000000001', 'fixture-a', 'Fixture A', 'UTC', 'en', 'INR', true),
('20000000-0000-4000-8000-000000000002', 'fixture-b', 'Fixture B', 'UTC', 'en', 'INR', true);
INSERT INTO tenant_member (id, tenant_id, user_id, role, status) VALUES
('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE'),
('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'OWNER', 'ACTIVE');

SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

DO $$
DECLARE
    failure_constraint text;
BEGIN
    BEGIN
        UPDATE tenant_member SET status = 'REVOKED'
        WHERE id = '30000000-0000-4000-8000-000000000001';
        SET CONSTRAINTS membership_requires_active_owner IMMEDIATE;
        RAISE EXCEPTION 'Revocation of the last owner was accepted';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS failure_constraint = CONSTRAINT_NAME;
        IF failure_constraint <> 'tenant_requires_active_owner' THEN
            RAISE;
        END IF;
    END;

    BEGIN
        INSERT INTO tenant (slug, name, timezone, locale, reporting_currency)
        VALUES ('ownerless-fixture', 'Ownerless fixture', 'UTC', 'en', 'INR');
        SET CONSTRAINTS tenant_requires_active_owner IMMEDIATE;
        RAISE EXCEPTION 'Workspace creation without an owner was accepted';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS failure_constraint = CONSTRAINT_NAME;
        IF failure_constraint <> 'tenant_requires_active_owner' THEN
            RAISE;
        END IF;
    END;
END $$;

SAVEPOINT owner_transfer;
INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000002', 'https://identity.example.invalid', 'synthetic-successor');
UPDATE tenant_member SET role = 'ADMIN'
WHERE id = '30000000-0000-4000-8000-000000000001';
INSERT INTO tenant_member (tenant_id, user_id, role, status)
VALUES ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', 'OWNER', 'ACTIVE');
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK TO SAVEPOINT owner_transfer;

SAVEPOINT context_check;
SET LOCAL ROLE demandda_runtime;
DO $$
BEGIN
    IF EXISTS (SELECT FROM tenant_member) OR EXISTS (SELECT FROM audit_event) THEN
        RAISE EXCEPTION 'Missing context exposed tenant rows';
    END IF;
END $$;
SELECT set_config('app.tenant_id', '20000000-0000-4000-8000-000000000001', true);
DO $$
BEGIN
    IF (SELECT count(*) FROM tenant_member) <> 1 OR
       NOT EXISTS (SELECT FROM tenant_member WHERE id = '30000000-0000-4000-8000-000000000001') THEN
        RAISE EXCEPTION 'Tenant A read boundary failed';
    END IF;

    IF has_schema_privilege(current_user, 'public', 'CREATE')
       OR has_table_privilege(current_user, 'user_account', 'SELECT')
       OR has_table_privilege(current_user, 'tenant', 'SELECT')
       OR has_table_privilege(current_user, 'tenant_member', 'UPDATE')
       OR has_table_privilege(current_user, 'business_fact', 'SELECT')
       OR has_table_privilege(current_user, 'business_fact', 'INSERT')
       OR has_table_privilege(current_user, 'business_fact', 'UPDATE')
       OR has_table_privilege(current_user, 'business_fact', 'DELETE')
       OR has_table_privilege(current_user, 'tenant_invitation', 'SELECT')
       OR has_table_privilege(current_user, 'tenant_invitation', 'INSERT')
       OR has_table_privilege(current_user, 'tenant_invitation', 'UPDATE')
       OR has_table_privilege(current_user, 'tenant_invitation', 'DELETE')
       OR has_table_privilege(current_user, 'tenant_settings', 'SELECT')
       OR has_table_privilege(current_user, 'tenant_settings', 'INSERT')
       OR has_table_privilege(current_user, 'tenant_settings', 'UPDATE')
       OR has_table_privilege(current_user, 'tenant_settings', 'DELETE')
       OR has_table_privilege(current_user, 'audit_event', 'UPDATE')
       OR has_table_privilege(current_user, 'audit_event', 'DELETE')
       OR has_table_privilege(current_user, 'audit_event', 'TRUNCATE') THEN
        RAISE EXCEPTION 'Runtime grants exceed the expected boundary';
    END IF;

    BEGIN
        INSERT INTO audit_event (tenant_id, actor_type, action, object_type, request_id)
        VALUES ('20000000-0000-4000-8000-000000000002', 'SYSTEM', 'TEST', 'tenant', 'cross-tenant');
        RAISE EXCEPTION 'RLS accepted a different tenant';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        INSERT INTO audit_event (tenant_id, actor_type, actor_id, action, object_type, request_id)
        VALUES ('20000000-0000-4000-8000-000000000001', 'MEMBER', '30000000-0000-4000-8000-000000000002', 'TEST', 'tenant', 'cross-member');
        RAISE EXCEPTION 'Composite audit FK accepted a different tenant member';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;

    INSERT INTO audit_event (tenant_id, actor_type, actor_id, action, object_type, request_id)
    VALUES ('20000000-0000-4000-8000-000000000001', 'MEMBER', '30000000-0000-4000-8000-000000000001', 'TEST', 'tenant', 'within-tenant');

    IF (SELECT count(*) FROM audit_event) <> 1 THEN
        RAISE EXCEPTION 'Same-tenant audit insert not visible';
    END IF;
END $$;

SELECT set_config('app.tenant_id', '20000000-0000-4000-8000-000000000002', true);
DO $$
BEGIN
    IF (SELECT count(*) FROM tenant_member) <> 1 OR
       NOT EXISTS (SELECT FROM tenant_member WHERE id = '30000000-0000-4000-8000-000000000002') OR
       EXISTS (SELECT FROM audit_event) THEN
        RAISE EXCEPTION 'Tenant B context retained tenant A data';
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    BEGIN
        UPDATE audit_event SET action = 'TAMPERED' WHERE request_id = 'within-tenant';
        RAISE EXCEPTION 'Audit update was accepted';
    EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
    END;
END $$;

ROLLBACK TO SAVEPOINT context_check;
SET LOCAL ROLE demandda_runtime;
DO $$
BEGIN
    IF EXISTS (SELECT FROM tenant_member) THEN
        RAISE EXCEPTION 'Rolled-back context leaked';
    END IF;
END $$;

SAVEPOINT business_fact_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-fact-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    first_id uuid;
    second_id uuid;
BEGIN
    res := public.workspace_business_facts(
        'synthetic-fact-session',
        '20000000-0000-4000-8000-000000000001',
        jsonb_build_object('key', 'capacity.daily_units', 'value', 100, 'unitCode', 'UNIT', 'sourceKind', 'MANUAL'),
        'fact-req-1'
    );
    first_id := (res->'data'->>'id')::uuid;
    IF first_id IS NULL THEN
        RAISE EXCEPTION 'Expected business_fact id on initial record, got %', res;
    END IF;

    res := public.workspace_business_facts(
        'synthetic-fact-session',
        '20000000-0000-4000-8000-000000000001',
        jsonb_build_object('key', 'capacity.daily_units', 'value', 120, 'unitCode', 'UNIT', 'sourceKind', 'DOCUMENT', 'sourceReference', 'doc-1'),
        'fact-req-2'
    );
    second_id := (res->'data'->>'id')::uuid;
    IF second_id IS NULL OR second_id = first_id THEN
        RAISE EXCEPTION 'Expected new business_fact id on supersede, got %', res;
    END IF;

    res := public.workspace_business_facts('synthetic-fact-session', '20000000-0000-4000-8000-000000000001');
    IF jsonb_array_length(res->'data') <> 1 OR (res->'data'->0->>'id')::uuid <> second_id THEN
        RAISE EXCEPTION 'Expected only active business_fact for tenant A, got %', res;
    END IF;

    res := public.workspace_business_facts('synthetic-fact-session', '20000000-0000-4000-8000-000000000002');
    IF jsonb_array_length(res->'data') <> 0 THEN
        RAISE EXCEPTION 'Tenant B exposed tenant A business_fact: %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT count(*) FROM business_fact WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND superseded_at IS NOT NULL) <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'business_fact.superseded') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'business_fact.recorded') <> 2 THEN
        RAISE EXCEPTION 'Expected superseded fact and audit trail rows';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT business_fact_check;

SAVEPOINT business_economics_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-economics-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    first_id uuid;
    third_id uuid;
BEGIN
    res := public.workspace_business_economics(
        'synthetic-economics-session',
        '20000000-0000-4000-8000-000000000001',
        'record',
        jsonb_build_object('currency', 'INR', 'unitCostMicro', '1500000', 'fixedCostMicro', '250000000', 'targetMarginBps', 2500, 'validFrom', '2027-01-01T00:00:00Z', 'validUntil', '2027-02-01T00:00:00Z'),
        'economics-req-1'
    );
    first_id := (res->'data'->>'id')::uuid;
    IF first_id IS NULL OR res->'data'->>'snapshotHash' !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Expected economics id and snapshot hash on record, got %', res;
    END IF;

    res := public.workspace_business_economics(
        'synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'record',
        jsonb_build_object('currency', 'INR', 'unitCostMicro', '1', 'validFrom', '2027-01-15T00:00:00Z'),
        'economics-req-2');
    IF res->>'code' <> 'ECONOMICS_OVERLAP' THEN
        RAISE EXCEPTION 'Overlapping economics was accepted: %', res;
    END IF;

    res := public.workspace_business_economics(
        'synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'record',
        jsonb_build_object('currency', 'INR', 'unitCostMicro', '1.5', 'validFrom', '2027-03-01T00:00:00Z'),
        'economics-req-3');
    IF res->>'code' <> 'INVALID_ECONOMICS' THEN
        RAISE EXCEPTION 'Fractional micro-unit money was accepted: %', res;
    END IF;

    res := public.workspace_business_economics(
        'synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'record',
        jsonb_build_object('currency', 'INR', 'targetMarginBps', 10001, 'validFrom', '2027-03-01T00:00:00Z'),
        'economics-req-4');
    IF res->>'code' <> 'INVALID_ECONOMICS' THEN
        RAISE EXCEPTION 'Out-of-range basis points were accepted: %', res;
    END IF;

    res := public.workspace_business_economics(
        'synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'record',
        jsonb_build_object('currency', 'INR', 'validFrom', '2027-03-01T00:00:00Z'),
        NULL);
    IF res->>'code' <> 'INVALID_ECONOMICS' THEN
        RAISE EXCEPTION 'Record without an audit request id was accepted: %', res;
    END IF;

    res := public.workspace_business_economics(
        'synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'record',
        jsonb_build_object('currency', 'INR', 'unitCostMicro', '1600000', 'validFrom', '2027-01-15T00:00:00Z', 'validUntil', '2027-03-01T00:00:00Z', 'supersedesId', first_id),
        'economics-req-5');
    third_id := (res->'data'->>'id')::uuid;
    IF third_id IS NULL OR third_id = first_id THEN
        RAISE EXCEPTION 'Expected superseding economics id, got %', res;
    END IF;

    res := public.workspace_business_economics('synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'list');
    IF jsonb_array_length(res->'data') <> 1 OR (res->'data'->0->>'id')::uuid <> third_id THEN
        RAISE EXCEPTION 'Expected only active economics for tenant A, got %', res;
    END IF;

    res := public.workspace_business_economics('synthetic-economics-session', '20000000-0000-4000-8000-000000000002', 'list');
    IF jsonb_array_length(res->'data') <> 0 THEN
        RAISE EXCEPTION 'Tenant B exposed tenant A economics: %', res;
    END IF;

    res := public.workspace_business_economics('synthetic-economics-session', '20000000-0000-4000-8000-000000000001', 'snapshots');
    IF jsonb_array_length(res->'data') <> 2 THEN
        RAISE EXCEPTION 'Expected two snapshots for tenant A, got %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT count(*) FROM business_economics WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND superseded_at IS NOT NULL) <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'business_economics.recorded') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'business_economics.superseded') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'business_state_snapshot.captured') <> 2
       OR (SELECT count(*) FROM business_state_snapshot WHERE tenant_id = '20000000-0000-4000-8000-000000000001') <> 2 THEN
        RAISE EXCEPTION 'Expected economics audit and snapshot rows';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT business_economics_check;

SAVEPOINT capacity_ops_check;
RESET ROLE;
INSERT INTO twin_entity (id, tenant_id, kind, external_key) VALUES
('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'OFFERING', 'capacity-offering'),
('40000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'RESOURCE', 'capacity-labour');
INSERT INTO business_offering (id, tenant_id, entity_id, entity_kind, sku, name, category, unit_code, currency)
VALUES ('50000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', 'OFFERING', 'CAP-1', 'Planter', 'Garden', 'UNIT', 'INR');
INSERT INTO operational_capacity (id, tenant_id, entity_id, resource_code, resource_type, name, unit_code, period_start, period_end, available_qty)
VALUES ('60000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002',
        'labour', 'STAFF_HOURS', 'Labour', 'HOUR', '2031-01-01T00:00:00Z', '2031-02-01T00:00:00Z', 10);
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-capacity-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'link',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","capacityId":"60000000-0000-4000-8000-000000000001","factor":"2"}'::jsonb, 'cap-req-1');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Expected link id, got %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'link',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","capacityId":"60000000-0000-4000-8000-000000000001","factor":"2"}'::jsonb, 'cap-req-2');
    IF res->>'code' <> 'CAPACITY_LINK_EXISTS' THEN RAISE EXCEPTION 'Duplicate link accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"1","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'cap-req-3');
    IF res->>'code' <> 'CAPACITY_NOT_VERIFIED' THEN RAISE EXCEPTION 'Unverified capacity was reserved: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'verify',
        '{"capacityId":"60000000-0000-4000-8000-000000000001"}'::jsonb, 'cap-req-4');
    IF res->'data'->>'verification' <> 'VERIFIED' THEN RAISE EXCEPTION 'Verify failed: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'verify',
        '{"capacityId":"60000000-0000-4000-8000-000000000001"}'::jsonb, 'cap-req-5');
    IF res->>'code' <> 'CAPACITY_ALREADY_VERIFIED' THEN RAISE EXCEPTION 'Repeated verify accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"6","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'cap-req-6');
    IF res->>'code' <> 'CAPACITY_INSUFFICIENT' THEN RAISE EXCEPTION 'Over-reservation accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"4","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'cap-req-7');
    IF res->'data'->>'groupId' IS NULL OR (res->'data'->>'reservations')::int <> 1 THEN RAISE EXCEPTION 'Reservation failed: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"2","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'cap-req-8');
    IF res->>'code' <> 'CAPACITY_INSUFFICIENT' THEN RAISE EXCEPTION 'Remaining capacity over-reserved: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"1","from":"2032-01-05T00:00:00Z","until":"2032-01-06T00:00:00Z"}'::jsonb, 'cap-req-9');
    IF res->>'code' <> 'CAPACITY_UNAVAILABLE' THEN RAISE EXCEPTION 'Out-of-window reservation accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"abc","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'cap-req-10');
    IF res->>'code' <> 'INVALID_CAPACITY' THEN RAISE EXCEPTION 'Malformed units accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'list');
    IF jsonb_array_length(res->'data') <> 1 OR res->'data'->0->>'status' <> 'ACTIVE' OR res->'data'->0->>'quantity' <> '8.000000' THEN
        RAISE EXCEPTION 'Expected one active reservation of 8, got %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT reserved_qty FROM operational_capacity WHERE id = '60000000-0000-4000-8000-000000000001') <> 8 THEN
        RAISE EXCEPTION 'Rejected reservations left partial writes';
    END IF;
END $$;

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    group_text text;
BEGIN
    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'list');
    group_text := res->'data'->0->>'groupId';
    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'release',
        jsonb_build_object('groupId', group_text), 'cap-req-11');
    IF (res->'data'->>'released')::int <> 1 THEN RAISE EXCEPTION 'Release failed: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000001', 'release',
        jsonb_build_object('groupId', group_text), 'cap-req-12');
    IF res->>'code' <> 'RESERVATION_NOT_FOUND' THEN RAISE EXCEPTION 'Double release accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-capacity-session', '20000000-0000-4000-8000-000000000002', 'list');
    IF res->>'code' <> 'WORKSPACE_NOT_FOUND' AND jsonb_array_length(res->'data') <> 0 THEN
        RAISE EXCEPTION 'Tenant B exposed capacity reservations: %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT reserved_qty FROM operational_capacity WHERE id = '60000000-0000-4000-8000-000000000001') <> 0 THEN
        RAISE EXCEPTION 'Release did not restore reserved capacity';
    END IF;
    IF (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'capacity.linked') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'capacity.verified') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'capacity.reserved') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'capacity.released') <> 1 THEN
        RAISE EXCEPTION 'Unexpected capacity audit trail';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT capacity_ops_check;

SAVEPOINT twin_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-twin-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    capability_id text;
BEGIN
    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'capability', 'create',
        '{"name":"Cold chain","category":"Logistics"}'::jsonb, 'twin-req-1');
    capability_id := res->'data'->>'id';
    IF capability_id IS NULL THEN RAISE EXCEPTION 'Expected capability id, got %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'capability', 'create',
        '{"name":"Cold chain"}'::jsonb, 'twin-req-2');
    IF res->>'code' <> 'TWIN_EXISTS' THEN RAISE EXCEPTION 'Duplicate capability accepted: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'capability', 'create',
        '{"name":"a"}'::jsonb, 'twin-req-3');
    IF res->>'code' <> 'INVALID_TWIN' THEN RAISE EXCEPTION 'Short name accepted: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'persona', 'create',
        '{"name":"Procurement lead","channels":["email","phone"]}'::jsonb, 'twin-req-4');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Persona create failed: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'persona', 'create',
        '{"name":"Too many channels","channels":["1","2","3","4","5","6","7","8","9","10","11"]}'::jsonb, 'twin-req-5');
    IF res->>'code' <> 'INVALID_TWIN' THEN RAISE EXCEPTION 'Excess channels accepted: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'evidence', 'create',
        jsonb_build_object('subjectKind', 'CAPABILITY', 'subjectId', capability_id, 'claim', 'Invoice confirms cold storage',
            'sourceKind', 'DOCUMENT', 'sourceReference', 'invoice-42'), 'twin-req-6');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Evidence create failed: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'evidence', 'create',
        '{"subjectKind":"CAPABILITY","subjectId":"90000000-0000-4000-8000-000000000009","claim":"Unknown subject","sourceKind":"MANUAL"}'::jsonb, 'twin-req-7');
    IF res->>'code' <> 'SUBJECT_NOT_FOUND' THEN RAISE EXCEPTION 'Foreign subject accepted: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'evidence', 'create',
        '{"subjectKind":"FACT","subjectId":"90000000-0000-4000-8000-000000000009","claim":"Bad kind","sourceKind":"MANUAL"}'::jsonb, 'twin-req-8');
    IF res->>'code' <> 'INVALID_TWIN' THEN RAISE EXCEPTION 'Invalid subject kind accepted: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'capability', 'archive',
        jsonb_build_object('id', capability_id), 'twin-req-9');
    IF res->'data'->>'archived' <> 'true' THEN RAISE EXCEPTION 'Archive failed: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000001', 'capability', 'list');
    IF jsonb_array_length(res->'data') <> 0 THEN RAISE EXCEPTION 'Archived capability still listed: %', res; END IF;

    res := public.workspace_business_twin('synthetic-twin-session', '20000000-0000-4000-8000-000000000002', 'persona', 'list');
    IF jsonb_array_length(res->'data') <> 0 THEN RAISE EXCEPTION 'Tenant B exposed personas: %', res; END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'capability.declared') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'capability.archived') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'persona.declared') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'evidence.recorded') <> 1 THEN
        RAISE EXCEPTION 'Unexpected twin audit trail';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT twin_check;

SAVEPOINT knowledge_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-knowledge-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    base_id text;
    doc_id text;
    body text := repeat('Cold storage holds 500 pallets per week. ', 60);
BEGIN
    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'create_base',
        '{"name":"Product manuals"}'::jsonb, 'kb-req-1');
    base_id := res->'data'->>'id';
    IF base_id IS NULL THEN RAISE EXCEPTION 'Expected knowledge base id, got %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'create_base',
        '{"name":"Product manuals"}'::jsonb, 'kb-req-2');
    IF res->>'code' <> 'KNOWLEDGE_EXISTS' THEN RAISE EXCEPTION 'Duplicate base accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', base_id, 'title', 'Warehouse handbook', 'bodyText', body), 'kb-req-3');
    doc_id := res->'data'->>'id';
    IF doc_id IS NULL OR (res->'data'->>'chunkCount')::int < 3 THEN RAISE EXCEPTION 'Document ingest failed: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', base_id, 'title', 'Warehouse handbook copy', 'bodyText', body), 'kb-req-4');
    IF res->>'code' <> 'KNOWLEDGE_EXISTS' THEN RAISE EXCEPTION 'Duplicate document accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', '90000000-0000-4000-8000-000000000009', 'title', 'Orphan', 'bodyText', 'Orphan body text'), 'kb-req-5');
    IF res->>'code' <> 'KNOWLEDGE_BASE_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown base accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'search',
        '{"query":"pallets"}'::jsonb);
    IF jsonb_array_length(res->'data') < 1 THEN RAISE EXCEPTION 'Lexical search found nothing: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'search',
        '{"query":"x"}'::jsonb);
    IF res->>'code' <> 'INVALID_KNOWLEDGE' THEN RAISE EXCEPTION 'Short query accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000002', 'search',
        '{"query":"pallets"}'::jsonb);
    IF res->>'code' IS DISTINCT FROM 'WORKSPACE_NOT_FOUND'
       AND coalesce(jsonb_array_length(res->'data'), -1) <> 0 THEN
        RAISE EXCEPTION 'Tenant B searched tenant A knowledge: %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT count(*) FROM knowledge_chunk WHERE document_id = (
          SELECT id FROM knowledge_document WHERE tenant_id = '20000000-0000-4000-8000-000000000001' LIMIT 1)) <>
       (SELECT chunk_count FROM knowledge_document WHERE tenant_id = '20000000-0000-4000-8000-000000000001' LIMIT 1) THEN
        RAISE EXCEPTION 'Stored chunk_count disagrees with chunk rows';
    END IF;
    IF (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'knowledge.base_created') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'knowledge.document_added') <> 1 THEN
        RAISE EXCEPTION 'Unexpected knowledge audit trail';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT knowledge_check;

SAVEPOINT onboarding_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-onboarding-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.workspace_onboarding('synthetic-onboarding-session', '20000000-0000-4000-8000-000000000001', 'get');
    IF (res->'data'->>'step')::int <> 0 OR (res->'data'->>'completed')::boolean THEN
        RAISE EXCEPTION 'Fresh workspace should start at step 0: %', res;
    END IF;
    IF jsonb_array_length(res->'data'->'steps') <> 5 THEN
        RAISE EXCEPTION 'Expected five onboarding steps: %', res;
    END IF;

    res := public.workspace_onboarding('synthetic-onboarding-session', '20000000-0000-4000-8000-000000000001', 'advance', 'onb-req-1');
    IF res->>'code' <> 'ONBOARDING_STEP_INCOMPLETE' THEN
        RAISE EXCEPTION 'Advanced without profile data: %', res;
    END IF;

    res := public.workspace_onboarding('synthetic-onboarding-session', '20000000-0000-4000-8000-000000000001', 'advance');
    IF res->>'code' <> 'INVALID_ONBOARDING' THEN
        RAISE EXCEPTION 'Advance without audit request id accepted: %', res;
    END IF;

    res := public.workspace_onboarding('synthetic-onboarding-session', '90000000-0000-4000-8000-000000000009', 'get');
    IF res->>'code' IS DISTINCT FROM 'WORKSPACE_NOT_FOUND' THEN
        RAISE EXCEPTION 'Non-member workspace onboarding state visible: %', res;
    END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM audit_event WHERE action = 'onboarding.advanced' AND tenant_id = '20000000-0000-4000-8000-000000000001') THEN
        RAISE EXCEPTION 'Onboarding advanced without satisfied requirements';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT onboarding_check;

SAVEPOINT storage_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-storage-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    body text := repeat('Pallet intake checklist for the north dock. ', 40);
    body_sha text;
    body_bytes bigint;
    other_body text := 'Unrelated intake note that does not match the stored object.';
    mismatch_sha text := repeat('b', 64);
    base_id text;
    obj_a text;
    obj_b text;
    obj_c text;
    doc_id text;
    list_before jsonb;
BEGIN
    body_sha := encode(sha256(convert_to(body, 'UTF8')), 'hex');
    body_bytes := octet_length(convert_to(body, 'UTF8'));

    -- Declared-row validation: kind, byte size, content type.
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_upload',
        jsonb_build_object('kind', 'KNOWLEDGE_SOURCE', 'contentType', 'application/x-msdownload', 'byteSize', 10, 'sha256', body_sha), 'st-req-1');
    IF res->>'code' <> 'STORAGE_CONTENT_TYPE_REJECTED' THEN RAISE EXCEPTION 'Disallowed content type accepted: %', res; END IF;
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_upload',
        jsonb_build_object('kind', 'KNOWLEDGE_SOURCE', 'contentType', 'text/plain', 'byteSize', 10485761, 'sha256', body_sha), 'st-req-2');
    IF res->>'code' <> 'STORAGE_TOO_LARGE' THEN RAISE EXCEPTION 'Oversized upload accepted: %', res; END IF;
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_upload',
        jsonb_build_object('kind', 'OTHER', 'contentType', 'text/plain', 'byteSize', 10, 'sha256', body_sha), 'st-req-3');
    IF res->>'code' <> 'INVALID_STORAGE' THEN RAISE EXCEPTION 'Unknown kind accepted: %', res; END IF;

    -- Object A: observed bytes disagree with the declared hash -> QUARANTINED.
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_upload',
        jsonb_build_object('kind', 'KNOWLEDGE_SOURCE', 'contentType', 'text/plain', 'byteSize', body_bytes, 'sha256', body_sha), 'st-req-4');
    obj_a := res->'data'->>'id';
    IF obj_a IS NULL OR res->'data'->>'state' <> 'UPLOADING' THEN RAISE EXCEPTION 'Reservation failed: %', res; END IF;
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'complete_upload',
        jsonb_build_object('id', obj_a, 'sha256', body_sha, 'byteSize', body_bytes, 'observedSha256', mismatch_sha, 'observedByteSize', body_bytes), 'st-req-5');
    IF res->>'code' <> 'STORAGE_VERIFICATION_FAILED' THEN RAISE EXCEPTION 'Hash mismatch accepted: %', res; END IF;

    -- Object B: verified upload -> READY.
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_upload',
        jsonb_build_object('kind', 'KNOWLEDGE_SOURCE', 'contentType', 'text/plain', 'byteSize', body_bytes, 'sha256', body_sha), 'st-req-6');
    obj_b := res->'data'->>'id';
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'complete_upload',
        jsonb_build_object('id', obj_b, 'sha256', body_sha, 'byteSize', body_bytes, 'observedSha256', body_sha, 'observedByteSize', body_bytes), 'st-req-7');
    IF res->'data'->>'state' <> 'READY' THEN RAISE EXCEPTION 'Verified upload not READY: %', res; END IF;
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'complete_upload',
        jsonb_build_object('id', obj_b, 'sha256', body_sha, 'byteSize', body_bytes, 'observedSha256', body_sha, 'observedByteSize', body_bytes), 'st-req-8');
    IF res->>'code' <> 'STORAGE_STATE_CONFLICT' THEN RAISE EXCEPTION 'Completed twice accepted: %', res; END IF;

    list_before := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'list', NULL, NULL);
    IF jsonb_array_length(list_before->'data') <> 2 THEN RAISE EXCEPTION 'Unexpected listing: %', list_before; END IF;

    -- Knowledge link: only READY objects, body must match the stored hash and size.
    res := public.workspace_knowledge('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_base',
        jsonb_build_object('name', 'Storage intake'), 'st-req-9');
    base_id := res->'data'->>'id';
    res := public.workspace_knowledge('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', base_id, 'title', 'Quarantined source', 'bodyText', body, 'storageObjectId', obj_a), 'st-req-10');
    IF res->>'code' <> 'STORAGE_NOT_READY' THEN RAISE EXCEPTION 'Quarantined object linked: %', res; END IF;
    res := public.workspace_knowledge('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', base_id, 'title', 'Mismatched source', 'bodyText', other_body, 'storageObjectId', obj_b), 'st-req-11');
    IF res->>'code' <> 'STORAGE_HASH_MISMATCH' THEN RAISE EXCEPTION 'Mismatched body linked: %', res; END IF;
    res := public.workspace_knowledge('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', base_id, 'title', 'Verified source', 'bodyText', body, 'storageObjectId', obj_b), 'st-req-12');
    doc_id := res->'data'->>'id';
    IF doc_id IS NULL THEN RAISE EXCEPTION 'Verified object not linked: %', res; END IF;

    -- A document-linked object cannot be deleted; an unlinked one can.
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'request_delete',
        jsonb_build_object('id', obj_b), 'st-req-13');
    IF res->>'code' <> 'STORAGE_IN_USE' THEN RAISE EXCEPTION 'Linked object deleted: %', res; END IF;

    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'create_upload',
        jsonb_build_object('kind', 'KNOWLEDGE_SOURCE', 'contentType', 'text/markdown', 'byteSize', 12, 'sha256', body_sha), 'st-req-14');
    obj_c := res->'data'->>'id';
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'request_delete',
        jsonb_build_object('id', obj_c), 'st-req-15');
    IF res->'data'->>'state' <> 'DELETED' THEN RAISE EXCEPTION 'Unlinked object not deleted: %', res; END IF;
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', 'request_delete',
        jsonb_build_object('id', obj_c), 'st-req-16');
    IF res->>'code' <> 'STORAGE_OBJECT_NOT_FOUND' THEN RAISE EXCEPTION 'Deleted object deleted again: %', res; END IF;

    -- Cross-tenant: tenant 2 sees no tenant 1 objects and cannot delete them.
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000002', 'list', NULL, NULL);
    IF res::text LIKE '%' || obj_a || '%' OR res::text LIKE '%' || obj_b || '%' THEN
        RAISE EXCEPTION 'Tenant B listed tenant A storage: %', res;
    END IF;
    res := public.workspace_storage('synthetic-storage-session', '20000000-0000-4000-8000-000000000002', 'request_delete',
        jsonb_build_object('id', obj_b), 'st-req-17');
    IF res->>'code' IS DISTINCT FROM 'WORKSPACE_NOT_FOUND' AND res->>'code' IS DISTINCT FROM 'STORAGE_OBJECT_NOT_FOUND' THEN
        RAISE EXCEPTION 'Tenant B deleted tenant A storage: %', res;
    END IF;

    -- Settings may not write onboarding_step any more.
    res := public.workspace_tenant_settings('synthetic-storage-session', '20000000-0000-4000-8000-000000000001', '{"onboardingStep":5}'::jsonb);
    IF res->>'code' <> 'ONBOARDING_STEP_READ_ONLY' THEN RAISE EXCEPTION 'Client wrote onboarding_step: %', res; END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT count(*) FROM storage_object WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND state = 'QUARANTINED') <> 1 THEN
        RAISE EXCEPTION 'Mismatched upload not quarantined';
    END IF;
    IF (SELECT count(*) FROM storage_object WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND state = 'READY') <> 1 THEN
        RAISE EXCEPTION 'Expected exactly one READY object';
    END IF;
    IF (SELECT count(*) FROM storage_object WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND state = 'DELETED') <> 1 THEN
        RAISE EXCEPTION 'Expected exactly one DELETED object';
    END IF;
    IF (SELECT count(*) FROM knowledge_document WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND storage_object_id IS NOT NULL) <> 1 THEN
        RAISE EXCEPTION 'Expected exactly one linked knowledge document';
    END IF;
    IF (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'storage.upload_started') <> 3
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'storage.upload_quarantined') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'storage.upload_completed') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'storage.delete_requested') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'storage.deleted') <> 1 THEN
        RAISE EXCEPTION 'Unexpected storage audit trail';
    END IF;
    IF EXISTS (SELECT 1 FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000002' AND action LIKE 'storage.%') THEN
        RAISE EXCEPTION 'Storage audit leaked into tenant B';
    END IF;
    IF EXISTS (SELECT 1 FROM tenant_settings WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND onboarding_step <> 0) THEN
        RAISE EXCEPTION 'Client-written onboarding_step persisted';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT storage_check;

SAVEPOINT discover_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-discover-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    offering_id text;
    signal_id text;
    match_id text;
    tenant_a text := '20000000-0000-4000-8000-000000000001';
    tenant_b text := '20000000-0000-4000-8000-000000000002';
    session_token text := 'synthetic-discover-session';
BEGIN
    res := public.workspace_offerings(session_token, tenant_a::uuid,
        '{"sku":"discover-planter","name":"Discover planter","description":"Ceramic planters for hotel lobbies","category":"Plants","unitCode":"plant","currency":"INR","priceMinMicro":"249000000","priceMaxMicro":"250100000","minOrder":"10"}'::jsonb, 'disc-req-0');
    offering_id := res->'data'->>'id';
    IF offering_id IS NULL THEN RAISE EXCEPTION 'Offering fixture failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'create_signal',
        '{"sourceKind":"RFQ","title":"Hotel planter tender","summary":"Hotels need ceramic planters for lobbies","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'disc-req-1');
    signal_id := res->'data'->>'id';
    IF signal_id IS NULL OR (res->'data'->>'revision')::int <> 1 THEN RAISE EXCEPTION 'Signal create failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'create_signal',
        '{"sourceKind":"ALIEN","title":"Bad source","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'disc-req-2');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Unknown source kind accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'revise_signal',
        jsonb_build_object('demandSignalId', signal_id, 'expectedRevision', 1, 'title', 'Hotel planter tender 2026',
          'summary', 'Lobby refresh with ceramic planters', 'observedAt', '2026-12-01T00:00:00Z'), 'disc-req-3');
    IF (res->'data'->>'revision')::int <> 2 THEN RAISE EXCEPTION 'Revision not appended: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'revise_signal',
        jsonb_build_object('demandSignalId', signal_id, 'expectedRevision', 1, 'title', 'Stale edit',
          'summary', '', 'observedAt', '2026-12-01T00:00:00Z'), 'disc-req-4');
    IF res->>'code' <> 'REVISION_CONFLICT' THEN RAISE EXCEPTION 'Stale revision accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'context',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id));
    IF (res->'data'->'scoring'->>'version')::int <> 0 THEN RAISE EXCEPTION 'Default scoring not used: %', res; END IF;

    -- Score bounds and the score-exists-only-when-feasible rule.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 150, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-5');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Score above 100 accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 50, 'feasibilityStatus', 'INFEASIBLE', 'reasons', '["offering.active: blocked"]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-6');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Score accepted for an infeasible match: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', NULL, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-7');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Feasible match without a score accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 50.5, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-8');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Fractional score accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 60, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":2,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-9');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Input outside zero to one accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 72, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[{"key":"offering.active","required":true,"state":"VERIFIED","satisfied":true}]'::jsonb,
          'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-10');
    match_id := res->'data'->>'id';
    IF match_id IS NULL OR (res->'data'->>'fitScore')::int <> 72 THEN RAISE EXCEPTION 'Valid match rejected: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'context',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id));
    IF res->>'code' <> 'MATCH_EXISTS' THEN RAISE EXCEPTION 'Duplicate match context accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 72, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-11');
    IF res->>'code' <> 'DISCOVER_EXISTS' THEN RAISE EXCEPTION 'Duplicate match stored: %', res; END IF;

    -- Decisions: reason and action are checked, and tenant B cannot decide on tenant A matches.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_decision',
        jsonb_build_object('matchId', match_id, 'action', 'MAYBE', 'reason', 'Not an action'), 'disc-req-12');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Unknown decision action accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_decision',
        jsonb_build_object('matchId', match_id, 'action', 'REJECT', 'reason', 'Lobby scale is too small'), 'disc-req-13');
    IF res->'data'->>'action' <> 'REJECT' THEN RAISE EXCEPTION 'Decision not recorded: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_b::uuid, 'record_decision',
        jsonb_build_object('matchId', match_id, 'action', 'ACCEPT', 'reason', 'Cross tenant attempt'), 'disc-req-14');
    IF res->>'code' IS DISTINCT FROM 'MATCH_NOT_FOUND' THEN RAISE EXCEPTION 'Tenant B decided on tenant A match: %', res; END IF;

    -- Cross-tenant invisibility of signals, matches and context.
    res := public.workspace_discover(session_token, tenant_b::uuid, 'list');
    IF jsonb_array_length(res->'data'->'signals') <> 0 THEN RAISE EXCEPTION 'Tenant B listed tenant A signals: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_b::uuid, 'context',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id));
    IF res->>'code' IS DISTINCT FROM 'DEMAND_SIGNAL_NOT_FOUND' THEN RAISE EXCEPTION 'Tenant B read tenant A signal context: %', res; END IF;

    -- Versioned scoring configuration.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'set_scoring_config',
        '{"evidenceBps":5000,"freshnessBps":3000,"commercialBps":2000}'::jsonb, 'disc-req-15');
    IF (res->'data'->>'version')::int <> 1 THEN RAISE EXCEPTION 'Scoring config not versioned: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'set_scoring_config',
        '{"evidenceBps":5000,"freshnessBps":3000,"commercialBps":3000}'::jsonb, 'disc-req-16');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Weights not summing to 10000 accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 70, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'disc-req-17');
    IF res->>'code' <> 'SCORING_CONFIG_STALE' THEN RAISE EXCEPTION 'Stale scoring version accepted: %', res; END IF;
END $$;

RESET ROLE;
DO $$
DECLARE
    tenant_a text := '20000000-0000-4000-8000-000000000001';
    tenant_b text := '20000000-0000-4000-8000-000000000002';
BEGIN
    IF (SELECT count(*) FROM demand_signal_revision WHERE tenant_id = tenant_a::uuid) <> 2 THEN
        RAISE EXCEPTION 'Expected two revision rows for the signal';
    END IF;
    IF (SELECT count(*) FROM opportunity_decision WHERE tenant_id = tenant_a::uuid) <> 1 THEN
        RAISE EXCEPTION 'Expected one decision row';
    END IF;

    -- Append-only: the table owner cannot rewrite or remove history either.
    BEGIN
        UPDATE demand_signal_revision SET title = 'Rewritten' WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Revision history accepted an UPDATE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM demand_signal_revision WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Revision history accepted a DELETE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        UPDATE opportunity_decision SET reason = 'Rewritten reason' WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Decision history accepted an UPDATE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM opportunity_decision WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Decision history accepted a DELETE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- Score bounds hold at the table level too, not only in the function.
    INSERT INTO demand_signal (tenant_id, source_kind, title, observed_at)
    VALUES (tenant_a::uuid, 'OTHER', 'Bound probe', now());
    BEGIN
        INSERT INTO opportunity_match (tenant_id, demand_signal_id, offering_id, scoring_version, score_inputs, fit_score, feasibility_status)
        SELECT tenant_a::uuid, s.id, (SELECT m.offering_id FROM opportunity_match m WHERE m.tenant_id = tenant_a::uuid LIMIT 1),
               0, '{}'::jsonb, 101, 'FEASIBLE'
        FROM demand_signal s WHERE s.tenant_id = tenant_a::uuid AND s.title = 'Bound probe';
        RAISE EXCEPTION 'Table accepted a fit score above 100';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    IF (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'discover.signal_created') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'discover.signal_revised') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'discover.match_recorded') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'discover.decision_recorded') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'discover.scoring_config_set') <> 1 THEN
        RAISE EXCEPTION 'Unexpected discover audit trail';
    END IF;
    IF EXISTS (SELECT 1 FROM audit_event WHERE tenant_id = tenant_b::uuid AND action LIKE 'discover.%') THEN
        RAISE EXCEPTION 'Discover audit leaked into tenant B';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT discover_check;

SAVEPOINT ai_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-ai-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    goal_id text;
    goal2_id text;
    run1 text;
    run2 text;
    run3 text;
    schedule_id text;
    tenant_a text := '20000000-0000-4000-8000-000000000001';
    tenant_b text := '20000000-0000-4000-8000-000000000002';
    tok text := 'synthetic-ai-session';
BEGIN
    res := public.workspace_ai(tok, tenant_a::uuid, 'create_goal', '{"title":"x"}'::jsonb, 'ai-req-1');
    IF res->>'code' <> 'INVALID_AI' THEN RAISE EXCEPTION 'Short goal title accepted: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'create_goal',
        '{"title":"Nursery demand follow-up","objective":"Score inbound RFQs weekly"}'::jsonb, 'ai-req-2');
    goal_id := res->'data'->>'id';
    IF goal_id IS NULL THEN RAISE EXCEPTION 'Goal create failed: %', res; END IF;

    -- Fail closed without a budget policy.
    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', '[]'::jsonb, 'maxSteps', 3, 'maxCostMicro', '100'), 'ai-req-3');
    IF res->>'code' <> 'BUDGET_NOT_CONFIGURED' THEN RAISE EXCEPTION 'Run admitted without a budget policy: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'set_budget_policy', '{"limitMicro":"1000000000000000000"}'::jsonb, 'ai-req-4');
    IF res->>'code' <> 'INVALID_AI' THEN RAISE EXCEPTION 'Oversized budget accepted: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'set_budget_policy', '{"limitMicro":"1000000"}'::jsonb, 'ai-req-5');
    IF (res->'data'->>'version')::int <> 1 THEN RAISE EXCEPTION 'Budget policy not set: %', res; END IF;

    -- Tools are authorized per tenant; disabled by default.
    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', jsonb_build_array('drafts.create'), 'maxSteps', 3, 'maxCostMicro', '100'), 'ai-req-6');
    IF res->>'code' <> 'TOOL_NOT_AUTHORIZED' THEN RAISE EXCEPTION 'Disabled tool admitted: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'set_tool_enabled', '{"toolKey":"knowledge.search","enabled":true}'::jsonb, 'ai-req-7');
    IF (res->'data'->>'enabled')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'Tool not enabled: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'set_tool_enabled', '{"toolKey":"nope.tool","enabled":true}'::jsonb, 'ai-req-8');
    IF res->>'code' <> 'TOOL_NOT_FOUND' THEN RAISE EXCEPTION 'Unregistered tool accepted: %', res; END IF;

    -- Atomic admission: 400000 reserved, 700000 refused, 600000 fits exactly the remainder.
    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', jsonb_build_array('knowledge.search'), 'maxSteps', 5, 'maxCostMicro', '400000'), 'ai-req-9');
    run1 := res->'data'->>'runId';
    IF res->'data'->>'status' <> 'QUEUED' OR res->'data'->>'reservedMicro' <> '400000' THEN
        RAISE EXCEPTION 'First reservation not admitted: %', res;
    END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', jsonb_build_array('knowledge.search'), 'maxSteps', 5, 'maxCostMicro', '700000'), 'ai-req-10');
    run2 := res->>'runId';
    IF res->>'code' <> 'BUDGET_EXCEEDED' OR run2 IS NULL THEN RAISE EXCEPTION 'Over-budget run admitted: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', jsonb_build_array('knowledge.search'), 'maxSteps', 5, 'maxCostMicro', '600000'), 'ai-req-11');
    run3 := res->'data'->>'runId';
    IF res->'data'->>'status' <> 'QUEUED' THEN RAISE EXCEPTION 'Exact-remainder run refused: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', jsonb_build_array('knowledge.search'), 'maxSteps', 5, 'maxCostMicro', '1'), 'ai-req-12');
    IF res->>'code' <> 'BUDGET_EXCEEDED' THEN RAISE EXCEPTION 'Exhausted budget admitted a run: %', res; END IF;

    -- Fence tokens: a stale token is rejected; the run starts with the current token.
    res := public.workspace_ai(tok, tenant_a::uuid, 'start_run',
        jsonb_build_object('runId', run1, 'fenceToken', '1'), 'ai-req-13');
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Stale fence accepted on start: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'start_run',
        jsonb_build_object('runId', run1, 'fenceToken', '0'), 'ai-req-14');
    IF res->'data'->>'status' <> 'RUNNING' OR (res->'data'->>'fenceToken')::bigint <> 1 THEN
        RAISE EXCEPTION 'Run did not start: %', res;
    END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'finish_run',
        jsonb_build_object('runId', run1, 'fenceToken', '0', 'status', 'SUCCEEDED', 'actualMicro', '250000'), 'ai-req-15');
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Stale fence accepted on finish: %', res; END IF;

    -- Reconciliation returns the unused reservation exactly once.
    res := public.workspace_ai(tok, tenant_a::uuid, 'finish_run',
        jsonb_build_object('runId', run1, 'fenceToken', '1', 'status', 'SUCCEEDED', 'actualMicro', '250000'), 'ai-req-16');
    IF res->'data'->>'releasedMicro' <> '150000' THEN RAISE EXCEPTION 'Reconciliation released the wrong amount: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'finish_run',
        jsonb_build_object('runId', run1, 'fenceToken', '2', 'status', 'SUCCEEDED', 'actualMicro', '0'), 'ai-req-17');
    IF res->>'code' <> 'RUN_STATE_INVALID' THEN RAISE EXCEPTION 'Terminal run finished twice: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'start_run',
        jsonb_build_object('runId', run3, 'fenceToken', '0'), 'ai-req-18');
    IF res->'data'->>'status' <> 'RUNNING' THEN RAISE EXCEPTION 'Second run did not start: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'finish_run',
        jsonb_build_object('runId', run3, 'fenceToken', '1', 'status', 'SUCCEEDED', 'actualMicro', '600001'), 'ai-req-19');
    IF res->>'code' <> 'ACTUAL_EXCEEDS_RESERVATION' THEN RAISE EXCEPTION 'Actual cost above reservation accepted: %', res; END IF;

    -- Goals with active runs cannot be archived.
    res := public.workspace_ai(tok, tenant_a::uuid, 'archive_goal',
        jsonb_build_object('goalId', goal_id), 'ai-req-20');
    IF res->>'code' <> 'GOAL_HAS_ACTIVE_RUNS' THEN RAISE EXCEPTION 'Goal with a running run archived: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'finish_run',
        jsonb_build_object('runId', run3, 'fenceToken', '1', 'status', 'CANCELLED', 'actualMicro', '0'), 'ai-req-21');
    IF res->'data'->>'releasedMicro' <> '600000' THEN RAISE EXCEPTION 'Cancellation did not release the reservation: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'archive_goal',
        jsonb_build_object('goalId', goal_id), 'ai-req-22');
    IF res->'data'->>'id' <> goal_id THEN RAISE EXCEPTION 'Idle goal not archived: %', res; END IF;

    res := public.workspace_ai(tok, tenant_a::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', '[]'::jsonb, 'maxSteps', 1, 'maxCostMicro', '0'), 'ai-req-23');
    IF res->>'code' <> 'GOAL_ARCHIVED' THEN RAISE EXCEPTION 'Archived goal admitted a run: %', res; END IF;

    -- Schedules: bounded cadence, future start, and archived goals cannot be re-enabled.
    res := public.workspace_ai(tok, tenant_a::uuid, 'create_goal', '{"title":"Weekly market scan"}'::jsonb, 'ai-req-24');
    goal2_id := res->'data'->>'id';
    res := public.workspace_ai(tok, tenant_a::uuid, 'create_schedule',
        jsonb_build_object('goalId', goal2_id, 'cadence', 'HOURLY', 'nextRunAt', '2030-01-01T00:00:00Z'), 'ai-req-25');
    IF res->>'code' <> 'INVALID_AI' THEN RAISE EXCEPTION 'Unsupported cadence accepted: %', res; END IF;
    res := public.workspace_ai(tok, tenant_a::uuid, 'create_schedule',
        jsonb_build_object('goalId', goal2_id, 'cadence', 'WEEKLY', 'nextRunAt', '2000-01-01T00:00:00Z'), 'ai-req-26');
    IF res->>'code' <> 'INVALID_AI' THEN RAISE EXCEPTION 'Past schedule accepted: %', res; END IF;
    res := public.workspace_ai(tok, tenant_a::uuid, 'create_schedule',
        jsonb_build_object('goalId', goal2_id, 'cadence', 'WEEKLY', 'nextRunAt', '2030-01-01T00:00:00Z'), 'ai-req-27');
    schedule_id := res->'data'->>'id';
    IF schedule_id IS NULL THEN RAISE EXCEPTION 'Schedule create failed: %', res; END IF;
    res := public.workspace_ai(tok, tenant_a::uuid, 'archive_goal',
        jsonb_build_object('goalId', goal2_id), 'ai-req-28');
    res := public.workspace_ai(tok, tenant_a::uuid, 'set_schedule_enabled',
        jsonb_build_object('scheduleId', schedule_id, 'enabled', true), 'ai-req-29');
    IF res->>'code' <> 'GOAL_ARCHIVED' THEN RAISE EXCEPTION 'Schedule re-enabled for archived goal: %', res; END IF;

    -- Listing reflects the reconciled budget: 400000 + 600000 reserved, 150000 + 600000 released.
    res := public.workspace_ai(tok, tenant_a::uuid, 'list', NULL, NULL);
    IF res->'data'->'budget'->>'committedMicro' <> '250000' OR res->'data'->'budget'->>'limitMicro' <> '1000000' THEN
        RAISE EXCEPTION 'Budget listing wrong: %', res;
    END IF;
    -- Four runs: two admitted (both terminal), two refused for budget (recorded, never reserved).
    IF jsonb_array_length(res->'data'->'runs') <> 4 THEN RAISE EXCEPTION 'Run listing wrong: %', res; END IF;

    -- Tenant B cannot see tenant A goals or admit runs against them.
    res := public.workspace_ai(tok, tenant_b::uuid, 'list', NULL, NULL);
    IF res->'data' IS NOT NULL AND jsonb_array_length(res->'data'->'goals') <> 0 THEN
        RAISE EXCEPTION 'Tenant B listed tenant A goals: %', res;
    END IF;
    res := public.workspace_ai(tok, tenant_b::uuid, 'admit_run',
        jsonb_build_object('goalId', goal_id, 'requestedToolKeys', '[]'::jsonb, 'maxSteps', 1, 'maxCostMicro', '0'), 'ai-req-30');
    IF res->'data' IS NOT NULL OR res->>'code' IS NULL THEN RAISE EXCEPTION 'Cross-tenant admission succeeded: %', res; END IF;
END $$;

RESET ROLE;
DO $$
DECLARE
    tenant_a text := '20000000-0000-4000-8000-000000000001';
    tenant_b text := '20000000-0000-4000-8000-000000000002';
    any_goal uuid;
BEGIN
    SELECT id INTO any_goal FROM goal WHERE tenant_id = tenant_a::uuid LIMIT 1;

    IF (SELECT count(*) FROM budget_alert WHERE tenant_id = tenant_a::uuid) <> 3 THEN
        RAISE EXCEPTION 'Expected one alert per threshold at full commitment';
    END IF;
    IF (SELECT coalesce(sum(CASE WHEN entry_kind = 'RESERVE' THEN amount_micro ELSE -amount_micro END), 0)
        FROM budget_ledger WHERE tenant_id = tenant_a::uuid) <> 250000 THEN
        RAISE EXCEPTION 'Ledger does not reconcile to the committed amount';
    END IF;

    -- Budget history is append-only, even for the table owner.
    BEGIN
        UPDATE budget_ledger SET amount_micro = 1 WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Budget ledger accepted an UPDATE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM budget_ledger WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Budget ledger accepted a DELETE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM budget_alert WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Budget alerts accepted a DELETE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- Table-level invariant: terminal runs carry an actual cost, active runs do not.
    BEGIN
        INSERT INTO agent_run (tenant_id, goal_id, status, max_steps, reserved_micro, actual_micro, period_start, requested_by)
        VALUES (tenant_a::uuid, any_goal, 'RUNNING', 1, 0, 5, current_date, '10000000-0000-4000-8000-000000000001');
        RAISE EXCEPTION 'Active run accepted an actual cost';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    IF (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'ai.run_admitted') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'ai.run_budget_exceeded') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'ai.run_finished') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'ai.schedule_created') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'ai.goal_archived') <> 2 THEN
        RAISE EXCEPTION 'Unexpected AI audit trail';
    END IF;
    IF EXISTS (SELECT 1 FROM audit_event WHERE tenant_id = tenant_b::uuid AND action LIKE 'ai.%') THEN
        RAISE EXCEPTION 'AI audit leaked into tenant B';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT ai_check;

ROLLBACK;
