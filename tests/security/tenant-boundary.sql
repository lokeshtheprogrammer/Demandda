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
    embedding_text text := '[1,' || array_to_string(array_fill('0'::text, ARRAY[383]), ',') || ']';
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

    res := public.workspace_knowledge_set_embeddings(
      'synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', doc_id::uuid,
      jsonb_build_array(embedding_text, embedding_text, embedding_text, embedding_text));
    IF res->'data'->>'indexed' <> '4' THEN RAISE EXCEPTION 'Vector indexing failed: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', base_id, 'title', 'Warehouse handbook copy', 'bodyText', body), 'kb-req-4');
    IF res->>'code' <> 'KNOWLEDGE_EXISTS' THEN RAISE EXCEPTION 'Duplicate document accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'add_document',
        jsonb_build_object('knowledgeBaseId', '90000000-0000-4000-8000-000000000009', 'title', 'Orphan', 'bodyText', 'Orphan body text'), 'kb-req-5');
    IF res->>'code' <> 'KNOWLEDGE_BASE_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown base accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'search',
        '{"query":"pallets"}'::jsonb);
    IF jsonb_array_length(res->'data') < 1 THEN RAISE EXCEPTION 'Lexical search found nothing: %', res; END IF;

    res := public.workspace_knowledge_hybrid_search(
      'synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001',
      'cold storage pallets', embedding_text::public.vector);
    IF jsonb_array_length(res->'data') < 1 OR res->'data'->0->>'rank' IS NULL THEN
      RAISE EXCEPTION 'Hybrid search returned no ranked matches: %', res;
    END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000001', 'search',
        '{"query":"x"}'::jsonb);
    IF res->>'code' <> 'INVALID_KNOWLEDGE' THEN RAISE EXCEPTION 'Short query accepted: %', res; END IF;

    res := public.workspace_knowledge('synthetic-knowledge-session', '20000000-0000-4000-8000-000000000002', 'search',
        '{"query":"pallets"}'::jsonb);
    IF res->>'code' IS DISTINCT FROM 'WORKSPACE_NOT_FOUND'
       AND coalesce(jsonb_array_length(res->'data'), -1) <> 0 THEN
        RAISE EXCEPTION 'Tenant B searched tenant A knowledge: %', res;
    END IF;
    res := public.workspace_knowledge_hybrid_search(
      'synthetic-knowledge-session', '20000000-0000-4000-8000-000000000002',
      'cold storage pallets', embedding_text::public.vector);
    IF res->>'code' <> 'WORKSPACE_NOT_FOUND' THEN
      RAISE EXCEPTION 'Tenant B accessed hybrid search in tenant A: %', res;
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
    IF (SELECT count(*) FROM knowledge_chunk WHERE document_id = (
          SELECT id FROM knowledge_document WHERE tenant_id = '20000000-0000-4000-8000-000000000001' LIMIT 1)
          AND embedding IS NOT NULL) < 3 THEN
        RAISE EXCEPTION 'Expected vector embeddings on indexed knowledge chunks';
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

-- S3 demand windows, capability-to-offering links and re-scoring. Each re-score
-- appends an immutable revision that records the basis it was scored against.
SAVEPOINT discover_window_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-window-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    offering_id text;
    capability_id text;
    signal_id text;
    link_id text;
    demand_match text;
    capability_match text;
    match_json jsonb;
    tenant_a text := '20000000-0000-4000-8000-000000000001';
    session_token text := 'synthetic-window-session';
    unknown_offering text := '00000000-0000-4000-8000-000000000999';
BEGIN
    res := public.workspace_offerings(session_token, tenant_a::uuid,
        '{"sku":"window-planter","name":"Window planter","description":"Planters for lobby refits","category":"Plants","unitCode":"plant","currency":"INR","priceMinMicro":"249000000","priceMaxMicro":"250100000","minOrder":"10"}'::jsonb, 'win-req-0');
    offering_id := res->'data'->>'id';
    IF offering_id IS NULL THEN RAISE EXCEPTION 'Offering fixture failed: %', res; END IF;

    res := public.workspace_business_twin(session_token, tenant_a::uuid, 'capability', 'create',
        '{"name":"Lobby styling","category":"Design"}'::jsonb, 'win-req-1');
    capability_id := res->'data'->>'id';
    IF capability_id IS NULL THEN RAISE EXCEPTION 'Capability fixture failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'create_signal',
        '{"sourceKind":"RFQ","title":"Lobby refit tender","summary":"Lobby styling and planters for a hotel refit","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'win-req-2');
    signal_id := res->'data'->>'id';
    IF signal_id IS NULL THEN RAISE EXCEPTION 'Signal fixture failed: %', res; END IF;

    -- Demand is a unit count and a window together, or not at all.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', NULL, 'feasibilityStatus', 'INFEASIBLE', 'reasons', '["capacity.window: no capacity"]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb,
          'requestedUnits', '10', 'capacityState', 'NO_CAPACITY'), 'win-req-3');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Units without a window accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', NULL, 'feasibilityStatus', 'INFEASIBLE', 'reasons', '["capacity.window: no capacity"]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb,
          'requestedUnits', '10', 'windowStart', '2026-12-10T00:00:00Z', 'windowEnd', '2026-12-20T00:00:00Z',
          'capacityState', 'NO_CAPACITY'), 'win-req-4');
    demand_match := res->'data'->>'id';
    IF demand_match IS NULL THEN RAISE EXCEPTION 'Demand match rejected: %', res; END IF;

    -- A capacity state without a requested quantity is refused for a capability.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'CAPABILITY', 'targetId', capability_id,
          'scoringVersion', 0, 'fitScore', NULL, 'feasibilityStatus', 'INFEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb,
          'capacityState', 'FEASIBLE'), 'win-req-5');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Capacity state without demand accepted: %', res; END IF;

    -- Stored demand is listed with its UTC window and capacity state.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE m->>'id' = demand_match;
    IF match_json IS NULL
       OR (match_json->'demand'->>'requestedUnits')::numeric <> 10
       OR match_json->>'capacityState' <> 'NO_CAPACITY'
       OR match_json->'demand'->>'windowEnd' IS NULL
       OR match_json->'stale' <> '[]'::jsonb THEN
        RAISE EXCEPTION 'Demand window not stored or listed: %', match_json;
    END IF;

    -- Capability-to-offering links: only active offerings, one active link per pair.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'link_capability',
        jsonb_build_object('capabilityId', capability_id, 'offeringId', unknown_offering), 'win-req-6');
    IF res->>'code' <> 'OFFERING_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown offering linked: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'link_capability',
        jsonb_build_object('capabilityId', capability_id, 'offeringId', offering_id), 'win-req-7');
    link_id := res->'data'->>'id';
    IF link_id IS NULL THEN RAISE EXCEPTION 'Link not recorded: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'link_capability',
        jsonb_build_object('capabilityId', capability_id, 'offeringId', offering_id), 'win-req-8');
    IF res->>'code' <> 'DISCOVER_EXISTS' THEN RAISE EXCEPTION 'Duplicate active link accepted: %', res; END IF;

    -- The capability context carries its linked offerings; they are what verifies it.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'context',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'CAPABILITY', 'targetId', capability_id));
    IF NOT (res->'data'->'linkedOfferings' @> jsonb_build_array(offering_id)) THEN
        RAISE EXCEPTION 'Linked offering missing from capability context: %', res;
    END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'CAPABILITY', 'targetId', capability_id,
          'scoringVersion', 0, 'fitScore', NULL, 'feasibilityStatus', 'INFEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'win-req-9');
    capability_match := res->'data'->>'id';
    IF capability_match IS NULL THEN RAISE EXCEPTION 'Capability match rejected: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'unlink_capability',
        jsonb_build_object('capabilityId', capability_id, 'offeringId', offering_id), 'win-req-10');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Unlink not recorded: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'unlink_capability',
        jsonb_build_object('capabilityId', capability_id, 'offeringId', offering_id), 'win-req-11');
    IF res->>'code' <> 'LINK_NOT_FOUND' THEN RAISE EXCEPTION 'Unlink of an unlinked pair accepted: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'context',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'CAPABILITY', 'targetId', capability_id));
    IF res->'data'->'linkedOfferings' <> '[]'::jsonb THEN RAISE EXCEPTION 'Unlinked offering still verifies the capability: %', res; END IF;

    -- A link can be re-created after it was archived.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'link_capability',
        jsonb_build_object('capabilityId', capability_id, 'offeringId', offering_id), 'win-req-12');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Re-link after unlink refused: %', res; END IF;

    -- Nothing is stale until the basis changes.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE m->>'id' = demand_match;
    IF match_json->'stale' <> '[]'::jsonb OR (match_json->>'rescoreCount')::int <> 0 THEN
        RAISE EXCEPTION 'Fresh match reported stale: %', match_json;
    END IF;

    -- A new scoring version makes both matches stale.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'set_scoring_config',
        '{"evidenceBps":5000,"freshnessBps":3000,"commercialBps":2000}'::jsonb, 'win-req-13');
    IF (res->'data'->>'version')::int <> 1 THEN RAISE EXCEPTION 'Scoring version not created: %', res; END IF;

    -- A revised signal makes both matches stale too.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'revise_signal',
        jsonb_build_object('demandSignalId', signal_id, 'expectedRevision', 1, 'title', 'Lobby refit tender 2',
          'summary', 'Revised lobby scope', 'observedAt', '2026-12-01T00:00:00Z'), 'win-req-14');
    IF (res->'data'->>'revision')::int <> 2 THEN RAISE EXCEPTION 'Signal not revised: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE m->>'id' = demand_match;
    IF NOT (match_json->'stale' @> '["SCORING_CONFIG_CHANGED","SIGNAL_REVISED"]') THEN
        RAISE EXCEPTION 'Changed basis not reported stale: %', match_json;
    END IF;

    -- A re-score against an old scoring version is refused.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_rescore',
        jsonb_build_object('matchId', demand_match, 'scoringVersion', 0, 'feasibilityStatus', 'INFEASIBLE',
          'capacityState', 'NO_CAPACITY', 'fitScore', NULL, 'reasons', '[]'::jsonb, 'requirements', '[]'::jsonb,
          'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'win-req-15');
    IF res->>'code' <> 'SCORING_CONFIG_STALE' THEN RAISE EXCEPTION 'Stale scoring version re-scored: %', res; END IF;

    -- Demand is fixed at recording; a re-score cannot drop it.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_rescore',
        jsonb_build_object('matchId', demand_match, 'scoringVersion', 1, 'feasibilityStatus', 'INFEASIBLE',
          'capacityState', 'NOT_REQUESTED', 'fitScore', NULL, 'reasons', '[]'::jsonb, 'requirements', '[]'::jsonb,
          'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'win-req-16');
    IF res->>'code' <> 'INVALID_DISCOVER' THEN RAISE EXCEPTION 'Re-score dropped the requested demand: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_rescore',
        jsonb_build_object('matchId', demand_match, 'scoringVersion', 1, 'feasibilityStatus', 'INFEASIBLE',
          'capacityState', 'NO_CAPACITY', 'fitScore', NULL, 'reasons', '["capacity.window: no capacity"]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'win-req-17');
    IF (res->'data'->>'revision')::int <> 2 THEN RAISE EXCEPTION 'Current re-score not appended: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_rescore',
        jsonb_build_object('matchId', capability_match, 'scoringVersion', 1, 'feasibilityStatus', 'INFEASIBLE',
          'capacityState', 'NOT_REQUESTED', 'fitScore', NULL, 'reasons', '[]'::jsonb, 'requirements', '[]'::jsonb,
          'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb), 'win-req-18');
    IF (res->'data'->>'revision')::int <> 2 THEN RAISE EXCEPTION 'Capability re-score not appended: %', res; END IF;

    -- The re-scored match is fresh again, with one re-score in its history.
    res := public.workspace_discover(session_token, tenant_a::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE m->>'id' = demand_match;
    IF match_json->'stale' <> '[]'::jsonb OR (match_json->>'rescoreCount')::int <> 1 OR match_json->>'scoredAt' IS NULL THEN
        RAISE EXCEPTION 'Re-scored match still stale or history missing: %', match_json;
    END IF;
END $$;

RESET ROLE;
DO $$
DECLARE
    tenant_a text := '20000000-0000-4000-8000-000000000001';
BEGIN
    -- Score history is append-only, even for the table owner.
    BEGIN
        UPDATE opportunity_score_revision SET reasons = '[]'::jsonb WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Score history accepted an UPDATE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM opportunity_score_revision WHERE tenant_id = tenant_a::uuid;
        RAISE EXCEPTION 'Score history accepted a DELETE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- Two first revisions (one per match) and two re-scores; refused attempts write nothing.
    IF (SELECT count(*) FROM opportunity_score_revision WHERE tenant_id = tenant_a::uuid) <> 4 THEN
        RAISE EXCEPTION 'Expected four score revisions for two matches with two re-scores';
    END IF;
    IF (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'capability.offering_linked') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'capability.offering_unlinked') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = tenant_a::uuid AND action = 'discover.match_rescored') <> 2 THEN
        RAISE EXCEPTION 'Unexpected link or re-score audit trail';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT discover_window_check;

SAVEPOINT discover_inputs_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-inputs-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');
INSERT INTO twin_entity (id, tenant_id, kind, external_key) VALUES
('40000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000001', 'RESOURCE', 'inputs-labour');
INSERT INTO operational_capacity (id, tenant_id, entity_id, resource_code, resource_type, name, unit_code, period_start, period_end, available_qty, verification_state)
VALUES ('60000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000012',
        'inputs-labour', 'STAFF_HOURS', 'Inputs labour', 'HOUR', '2031-01-01T00:00:00Z', '2031-02-01T00:00:00Z', 10, 'VERIFIED');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    offering_id text;
    signal_id text;
    match_id text;
    match_json jsonb;
    tenant_a text := '20000000-0000-4000-8000-000000000001';
    session_token text := 'synthetic-inputs-session';
BEGIN
    res := public.workspace_offerings(session_token, tenant_a::uuid,
        '{"sku":"inputs-planter","name":"Inputs planter","description":"Staleness fixture","category":"Plants","unitCode":"plant","currency":"INR","priceMinMicro":"249000000","priceMaxMicro":"250100000","minOrder":"10"}'::jsonb, 'inputs-req-0');
    offering_id := res->'data'->>'id';
    IF offering_id IS NULL THEN RAISE EXCEPTION 'Offering fixture failed: %', res; END IF;

    res := public.workspace_capacity_ops(session_token, tenant_a::uuid, 'link',
        jsonb_build_object('offeringId', offering_id, 'capacityId', '60000000-0000-4000-8000-000000000012', 'factor', '1'), 'inputs-req-1');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Capacity link failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'create_signal',
        '{"sourceKind":"RFQ","title":"Inputs tender","summary":"Staleness fixture","observedAt":"2026-12-01T00:00:00Z"}'::jsonb, 'inputs-req-2');
    signal_id := res->'data'->>'id';
    IF signal_id IS NULL THEN RAISE EXCEPTION 'Signal fixture failed: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'record_match',
        jsonb_build_object('demandSignalId', signal_id, 'targetKind', 'OFFERING', 'targetId', offering_id,
          'scoringVersion', 0, 'fitScore', 50, 'feasibilityStatus', 'FEASIBLE', 'reasons', '[]'::jsonb,
          'requirements', '[]'::jsonb, 'inputs', '{"evidenceCoverage":0.5,"freshness":1,"commercialFit":0.5}'::jsonb,
          'requestedUnits', '2', 'windowStart', '2031-01-05T00:00:00Z', 'windowEnd', '2031-01-06T00:00:00Z',
          'capacityState', 'FEASIBLE'), 'inputs-req-3');
    match_id := res->'data'->>'id';
    IF match_id IS NULL THEN RAISE EXCEPTION 'Match fixture rejected: %', res; END IF;

    res := public.workspace_discover(session_token, tenant_a::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE m->>'id' = match_id;
    IF match_json->'stale' <> '[]'::jsonb THEN RAISE EXCEPTION 'Fresh match reported stale: %', match_json; END IF;
END $$;

-- Each input changes on its own and is reported as its own reason.
RESET ROLE;
UPDATE operational_capacity SET available_qty = 1 WHERE id = '60000000-0000-4000-8000-000000000012';
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    match_json jsonb;
    match_id text;
BEGIN
    res := public.workspace_discover('synthetic-inputs-session', '20000000-0000-4000-8000-000000000001'::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE (m->'demand'->>'requestedUnits')::numeric = 2;
    IF NOT (match_json->'stale' @> '["CAPACITY_CHANGED"]') THEN
        RAISE EXCEPTION 'Capacity change not reported stale: %', match_json;
    END IF;
END $$;

RESET ROLE;
INSERT INTO business_economics (tenant_id, currency, unit_cost_micro, valid_from)
VALUES ('20000000-0000-4000-8000-000000000001', 'INR', 1000000, now());
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    match_json jsonb;
BEGIN
    res := public.workspace_discover('synthetic-inputs-session', '20000000-0000-4000-8000-000000000001'::uuid, 'list');
    SELECT m INTO match_json FROM jsonb_array_elements(res->'data'->'signals') sg, jsonb_array_elements(sg->'matches') m
    WHERE (m->'demand'->>'requestedUnits')::numeric = 2;
    IF NOT (match_json->'stale' @> '["CAPACITY_CHANGED","ECONOMICS_CHANGED"]') THEN
        RAISE EXCEPTION 'Economics change not reported stale: %', match_json;
    END IF;
END $$;
ROLLBACK TO SAVEPOINT discover_inputs_check;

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

-- S5 safe engagement: lead pipeline, consent gating, drafts, approval, dispatch,
-- kill switch, connector verification, SKIP LOCKED outbox claims, UNKNOWN_OUTCOME
-- reconciliation, cross-tenant isolation and the audit trail.
SAVEPOINT engagement_check;
RESET ROLE;
INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000002', 'https://identity.example.invalid', 'synthetic-reviewer');
INSERT INTO tenant_member (id, tenant_id, user_id, role, status)
VALUES ('30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000002', 'REVIEWER', 'ACTIVE');
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
('synthetic-engagement-owner', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
('synthetic-engagement-reviewer', '10000000-0000-4000-8000-000000000002', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    owner_tok text := 'synthetic-engagement-owner';
    reviewer_tok text := 'synthetic-engagement-reviewer';
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    ws_b uuid := '20000000-0000-4000-8000-000000000002';
    expiry text := (now() + interval '2 days')::text;
    res jsonb;
    v_lead text;
    v_draft text;
    v_edit text;
    v_nolead text;
    v_pending text;
BEGIN
    res := public.workspace_engagement('synthetic-forged', ws_a, 'list', NULL, NULL);
    IF res->>'code' <> 'UNAUTHENTICATED' THEN RAISE EXCEPTION 'Forged session accepted: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'create_lead',
        '{"displayName":"x","sourceKind":"REFERRAL"}'::jsonb, 'eng-req-1');
    IF res->>'code' <> 'INVALID_ENGAGEMENT' THEN RAISE EXCEPTION 'Short lead name accepted: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'create_lead',
        '{"displayName":"Riverbank Nursery","sourceKind":"REFERRAL","attribution":"Partner portal"}'::jsonb, 'eng-req-2');
    v_lead := res->'data'->>'id';
    IF v_lead IS NULL OR res->'data'->>'stage' <> 'NEW' THEN RAISE EXCEPTION 'Lead not created: %', res; END IF;

    -- Lead pipeline: stages move in order and carry a revision.
    res := public.workspace_engagement(owner_tok, ws_a, 'transition_lead',
        jsonb_build_object('leadId', v_lead, 'revision', 1, 'toStage', 'WON'), 'eng-req-3');
    IF res->>'code' <> 'LEAD_TRANSITION_INVALID' THEN RAISE EXCEPTION 'Skipped stage accepted: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'transition_lead',
        jsonb_build_object('leadId', v_lead, 'revision', 7, 'toStage', 'QUALIFYING'), 'eng-req-4');
    IF res->>'code' <> 'AI_CONFLICT' THEN RAISE EXCEPTION 'Stale revision accepted: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'transition_lead',
        jsonb_build_object('leadId', v_lead, 'revision', 1, 'toStage', 'QUALIFYING'), 'eng-req-5');
    IF res->'data'->>'stage' <> 'QUALIFYING' OR (res->'data'->>'revision')::int <> 2 THEN
        RAISE EXCEPTION 'Qualifying transition failed: %', res;
    END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'record_consent',
        jsonb_build_object('leadId', v_lead, 'status', 'GRANTED', 'source', 'Signed web form'), 'eng-req-6');
    IF res->'data'->>'status' <> 'GRANTED' THEN RAISE EXCEPTION 'Consent not recorded: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'create_draft',
        jsonb_build_object('leadId', v_lead, 'destination', 'nritax.ai/outreach', 'payload', 'Synthetic outreach A',
            'costMicro', '1200', 'currency', 'INR', 'policyVersion', 'v1', 'expiresAt', expiry), 'eng-req-7');
    v_draft := res->'data'->>'id';
    IF v_draft IS NULL THEN RAISE EXCEPTION 'Draft not created: %', res; END IF;

    -- Separation of duties: the author cannot approve their own draft.
    res := public.workspace_engagement(owner_tok, ws_a, 'review_draft',
        jsonb_build_object('draftId', v_draft, 'decision', 'APPROVE'), 'eng-req-8');
    IF res->>'code' <> 'SEPARATION_OF_DUTIES' THEN RAISE EXCEPTION 'Author approved own draft: %', res; END IF;

    res := public.workspace_engagement(reviewer_tok, ws_a, 'review_draft',
        jsonb_build_object('draftId', v_draft, 'decision', 'APPROVE', 'reason', 'Checked copy'), 'eng-req-9');
    IF res->'data'->>'decision' <> 'APPROVE' THEN RAISE EXCEPTION 'Reviewer approval failed: %', res; END IF;

    -- Dispatch needs a verified, enabled connector.
    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_draft), 'eng-req-10');
    IF res->>'code' <> 'CONNECTOR_UNVERIFIED' THEN RAISE EXCEPTION 'Dispatch without connector accepted: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'set_connector_verification',
        jsonb_build_object('provider', 'NRITAX_AI', 'verifiedUntil', (now() + interval '30 days')::text), 'eng-req-11');
    IF res->'data'->>'provider' IS NULL THEN RAISE EXCEPTION 'Verification not recorded: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'set_connector',
        jsonb_build_object('provider', 'NRITAX_AI', 'enabled', true), 'eng-req-12');
    IF (res->'data'->>'enabled')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'Connector not enabled: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_draft), 'eng-req-13');
    IF res->'data'->>'status' <> 'PENDING' THEN RAISE EXCEPTION 'Approved draft not dispatched: %', res; END IF;
    v_pending := res->'data'->>'id';

    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_draft), 'eng-req-14');
    IF res->>'code' <> 'DISPATCH_ALREADY_AUTHORIZED' THEN RAISE EXCEPTION 'Second dispatch accepted: %', res; END IF;

    -- An edit is a new draft with a new envelope; the earlier approval does not carry over.
    res := public.workspace_engagement(owner_tok, ws_a, 'create_draft',
        jsonb_build_object('leadId', v_lead, 'destination', 'nritax.ai/outreach', 'payload', 'Synthetic outreach edited',
            'costMicro', '1200', 'currency', 'INR', 'policyVersion', 'v1', 'expiresAt', expiry), 'eng-req-15');
    v_edit := res->'data'->>'id';
    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_edit), 'eng-req-16');
    IF res->>'code' <> 'APPROVAL_REQUIRED' THEN RAISE EXCEPTION 'Unreviewed edit dispatched: %', res; END IF;

    -- A draft without a lead has no consent and cannot dispatch.
    res := public.workspace_engagement(owner_tok, ws_a, 'create_draft',
        jsonb_build_object('destination', 'nritax.ai/outreach', 'payload', 'Synthetic no lead',
            'costMicro', '0', 'currency', 'INR', 'policyVersion', 'v1', 'expiresAt', expiry), 'eng-req-17');
    v_nolead := res->'data'->>'id';
    res := public.workspace_engagement(reviewer_tok, ws_a, 'review_draft',
        jsonb_build_object('draftId', v_nolead, 'decision', 'APPROVE'), 'eng-req-18');
    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_nolead), 'eng-req-19');
    IF res->>'code' <> 'CONSENT_REQUIRED' THEN RAISE EXCEPTION 'Draft without lead dispatched: %', res; END IF;

    -- Withdrawn consent blocks a fresh, approved draft; the latest consent decides.
    res := public.workspace_engagement(owner_tok, ws_a, 'record_consent',
        jsonb_build_object('leadId', v_lead, 'status', 'WITHDRAWN', 'source', 'Opt-out email'), 'eng-req-20');
    res := public.workspace_engagement(owner_tok, ws_a, 'create_draft',
        jsonb_build_object('leadId', v_lead, 'destination', 'nritax.ai/outreach', 'payload', 'Synthetic outreach C',
            'costMicro', '1200', 'currency', 'INR', 'policyVersion', 'v1', 'expiresAt', expiry), 'eng-req-21');
    v_nolead := res->'data'->>'id';
    res := public.workspace_engagement(reviewer_tok, ws_a, 'review_draft',
        jsonb_build_object('draftId', v_nolead, 'decision', 'APPROVE'), 'eng-req-22');
    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_nolead), 'eng-req-23');
    IF res->>'code' <> 'CONSENT_REQUIRED' THEN RAISE EXCEPTION 'Withdrawn consent dispatched: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'record_consent',
        jsonb_build_object('leadId', v_lead, 'status', 'GRANTED', 'source', 'Re-confirmed by phone'), 'eng-req-24');

    -- Kill switch blocks dispatch until disengaged.
    res := public.workspace_engagement(owner_tok, ws_a, 'set_kill_switch',
        jsonb_build_object('engaged', true, 'reason', 'Synthetic incident'), 'eng-req-25');
    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_nolead), 'eng-req-26');
    IF res->>'code' <> 'KILL_SWITCH_ENGAGED' THEN RAISE EXCEPTION 'Kill switch did not block dispatch: %', res; END IF;
    res := public.workspace_engagement(owner_tok, ws_a, 'set_kill_switch',
        jsonb_build_object('engaged', false, 'reason', ''), 'eng-req-27');
    res := public.workspace_engagement(owner_tok, ws_a, 'dispatch_draft',
        jsonb_build_object('draftId', v_nolead), 'eng-req-28');
    IF res->'data'->>'status' <> 'PENDING' THEN RAISE EXCEPTION 'Dispatch after disengage refused: %', res; END IF;

    -- Cross-tenant isolation: workspace B sees nothing from A.
    res := public.workspace_engagement(owner_tok, ws_b, 'list', NULL, NULL);
    IF jsonb_array_length(res->'data'->'leads') <> 0 OR jsonb_array_length(res->'data'->'outbox') <> 0 THEN
        RAISE EXCEPTION 'Tenant B sees tenant A engagement data: %', res;
    END IF;
    res := public.workspace_engagement(owner_tok, ws_b, 'dispatch_draft',
        jsonb_build_object('draftId', v_draft), 'eng-req-29');
    IF res->>'code' <> 'DRAFT_NOT_FOUND' THEN RAISE EXCEPTION 'Tenant B dispatched tenant A draft: %', res; END IF;
    res := public.workspace_engagement(reviewer_tok, ws_b, 'list', NULL, NULL);
    IF res->>'code' <> 'WORKSPACE_NOT_FOUND' THEN RAISE EXCEPTION 'Non-member read tenant B: %', res; END IF;

    res := public.workspace_engagement(owner_tok, ws_a, 'list', NULL, NULL);
    IF jsonb_array_length(res->'data'->'leads') <> 1 OR jsonb_array_length(res->'data'->'outbox') <> 2 THEN
        RAISE EXCEPTION 'Unexpected tenant A snapshot: %', res;
    END IF;
END $$;

-- Worker: claims and outcomes run as the engagement worker role.
RESET ROLE;
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    n integer;
    row_id uuid;
    stuck_id uuid;
    outcome_status text;
BEGIN
    -- Claim both pending rows once, then nothing while they are in flight.
    SELECT count(*) INTO n FROM engagement_claim_outbox('worker-a', 10, 60) WHERE tenant_id = ws_a;
    IF n <> 2 THEN RAISE EXCEPTION 'Expected two claimed rows, got %', n; END IF;
    SELECT count(*) INTO n FROM engagement_claim_outbox('worker-b', 10, 60);
    IF n <> 0 THEN RAISE EXCEPTION 'In-flight rows claimed twice: %', n; END IF;

    SELECT id INTO row_id FROM outbox_event WHERE tenant_id = ws_a AND status = 'IN_FLIGHT' ORDER BY id LIMIT 1;
    IF (SELECT engagement_record_outcome('worker-b', row_id, 'SENT', 'ref-x', NULL)) <> 'OUTBOX_LEASE_LOST' THEN
        RAISE EXCEPTION 'Another worker recorded an outcome';
    END IF;

    -- A definite non-delivery returns the row to PENDING behind backoff.
    outcome_status := engagement_record_outcome('worker-a', row_id, 'NOT_SENT', NULL, 'provider 503');
    IF outcome_status <> 'PENDING' THEN RAISE EXCEPTION 'NOT_SENT did not return to PENDING: %', outcome_status; END IF;
    SELECT count(*) INTO n FROM engagement_claim_outbox('worker-a', 10, 60) WHERE tenant_id = ws_a;
    IF n <> 0 THEN RAISE EXCEPTION 'Backoff ignored: %', n; END IF;

    -- The other row is confirmed sent with its provider reference.
    SELECT id INTO stuck_id FROM outbox_event WHERE tenant_id = ws_a AND status = 'IN_FLIGHT' ORDER BY id LIMIT 1;
    IF engagement_record_outcome('worker-a', stuck_id, 'SENT', 'nritax-ref-1', NULL) <> 'SENT' THEN
        RAISE EXCEPTION 'SENT outcome not recorded';
    END IF;

    -- A lease that expires mid-send is UNKNOWN_OUTCOME and is never retried on its own.
    EXECUTE 'RESET ROLE';
    UPDATE outbox_event SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = row_id;
    EXECUTE 'SET LOCAL ROLE demandda_engagement_worker';
    SELECT count(*) INTO n FROM engagement_claim_outbox('worker-a', 10, 60) WHERE tenant_id = ws_a;
    IF n <> 1 THEN RAISE EXCEPTION 'Retry after backoff not claimed: %', n; END IF;
    EXECUTE 'RESET ROLE';
    UPDATE outbox_event SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = row_id;
    EXECUTE 'SET LOCAL ROLE demandda_engagement_worker';
    IF engagement_expire_leases() <> 1 THEN RAISE EXCEPTION 'Expired lease not expired'; END IF;
    SELECT count(*) INTO n FROM engagement_claim_outbox('worker-a', 10, 60) WHERE tenant_id = ws_a;
    IF n <> 0 THEN RAISE EXCEPTION 'UNKNOWN_OUTCOME row was retried without reconciliation'; END IF;

    -- Reconciliation with the provider's record returns it to PENDING, then SENT.
    IF engagement_reconcile_outbox('worker-a', row_id, 'NOT_SENT', NULL) <> 'PENDING' THEN
        RAISE EXCEPTION 'Reconcile NOT_SENT failed';
    END IF;
    SELECT count(*) INTO n FROM engagement_claim_outbox('worker-a', 10, 60) WHERE tenant_id = ws_a;
    IF n <> 1 THEN RAISE EXCEPTION 'Reconciled row not claimable: %', n; END IF;
    IF engagement_record_outcome('worker-a', row_id, 'SENT', 'nritax-ref-2', NULL) <> 'SENT' THEN
        RAISE EXCEPTION 'Final SENT not recorded';
    END IF;
END $$;

-- Audit trail and append-only history, read as the table owner.
RESET ROLE;
DO $$
DECLARE
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    ws_b uuid := '20000000-0000-4000-8000-000000000002';
    draft_row record;
BEGIN
    IF (SELECT count(*) FROM outbox_event WHERE tenant_id = ws_a AND status = 'SENT') <> 2 THEN
        RAISE EXCEPTION 'Expected two SENT outbox rows';
    END IF;
    IF (SELECT count(*) FROM outbox_event WHERE tenant_id = ws_a AND status NOT IN ('SENT')) <> 0 THEN
        RAISE EXCEPTION 'Outbox rows left unresolved';
    END IF;

    IF (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.lead_created') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.lead_stage_changed') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.consent_recorded') <> 3
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.draft_created') <> 4
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.draft_reviewed') <> 3
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.dispatch_authorized') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.kill_switch_set') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.connector_set') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.outbox_failed') <> 1
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.outbox_sent') <> 2
       OR (SELECT count(*) FROM audit_event WHERE tenant_id = ws_a AND action = 'engagement.outbox_reconciled') <> 1 THEN
        RAISE EXCEPTION 'Unexpected engagement audit trail';
    END IF;
    IF EXISTS (SELECT 1 FROM audit_event WHERE tenant_id = ws_b AND action LIKE 'engagement.%') THEN
        RAISE EXCEPTION 'Engagement audit leaked into tenant B';
    END IF;

    -- The stored envelope is the one recomputed from the draft's own fields.
    FOR draft_row IN SELECT * FROM engagement_draft WHERE tenant_id = ws_a LOOP
        IF draft_row.envelope_sha256 <> engagement_envelope_sha256(ws_a, draft_row.id, draft_row.destination,
            draft_row.payload, draft_row.cost_micro, draft_row.currency, draft_row.policy_version, draft_row.expires_at) THEN
            RAISE EXCEPTION 'Envelope does not match its draft id: %', draft_row.id;
        END IF;
    END LOOP;

    -- Approvals and consent history are append-only, even for the table owner.
    BEGIN
        UPDATE approval_review SET decision = 'REJECT' WHERE tenant_id = ws_a;
        RAISE EXCEPTION 'Approval review accepted an UPDATE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM dispatch_authorization WHERE tenant_id = ws_a;
        RAISE EXCEPTION 'Dispatch authorization accepted a DELETE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        UPDATE consent_record SET status = 'GRANTED' WHERE tenant_id = ws_a;
        RAISE EXCEPTION 'Consent record accepted an UPDATE';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;
ROLLBACK TO SAVEPOINT engagement_check;

-- S6 data requests: owner and admin only, cooling-off before erasure, revocation on
-- filing, cancellation, cross-tenant isolation, RLS and append-only audit.
SAVEPOINT privacy_check;
RESET ROLE;
INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000012', 'https://identity.example.invalid', 'synthetic-privacy-reviewer')
ON CONFLICT DO NOTHING;
INSERT INTO tenant_member (id, tenant_id, user_id, role, status)
VALUES ('30000000-0000-4000-8000-000000000013', '20000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000012', 'REVIEWER', 'ACTIVE')
ON CONFLICT DO NOTHING;
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
('synthetic-privacy-owner', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
('synthetic-privacy-reviewer', '10000000-0000-4000-8000-000000000012', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    owner_tok text := 'synthetic-privacy-owner';
    reviewer_tok text := 'synthetic-privacy-reviewer';
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    ws_b uuid := '20000000-0000-4000-8000-000000000002';
    res jsonb;
    v_req text;
    v_count bigint;
BEGIN
    res := public.workspace_data_requests('synthetic-forged', ws_a, 'list', NULL, NULL);
    IF res->>'code' <> 'UNAUTHENTICATED' THEN RAISE EXCEPTION 'Forged session accepted: %', res; END IF;

    res := public.workspace_data_requests(reviewer_tok, ws_a, 'list', NULL, NULL);
    IF res->>'code' <> 'PRIVACY_FORBIDDEN' THEN RAISE EXCEPTION 'Reviewer read privacy requests: %', res; END IF;

    res := public.workspace_data_requests(reviewer_tok, ws_a, 'request_export', NULL, 'priv-r0');
    IF res->>'code' <> 'PRIVACY_FORBIDDEN' THEN RAISE EXCEPTION 'Reviewer exported data: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'request_export', NULL, NULL);
    IF res->>'code' <> 'INVALID_PRIVACY_REQUEST' THEN RAISE EXCEPTION 'Export without audit id accepted: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'request_export', NULL, 'priv-1');
    IF res->'data'->>'requestId' IS NULL OR NOT (res->'data'->'export' ? 'leads') THEN
        RAISE EXCEPTION 'Export not produced: %', res;
    END IF;

    res := public.workspace_data_requests(reviewer_tok, ws_b, 'list', NULL, NULL);
    IF res->>'code' <> 'WORKSPACE_NOT_FOUND' THEN RAISE EXCEPTION 'Cross-tenant privacy read: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'request_delete', NULL, 'priv-2');
    v_req := res->'data'->>'requestId';
    IF v_req IS NULL OR res->'data'->>'scheduledFor' IS NULL THEN RAISE EXCEPTION 'Deletion not scheduled: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'request_delete', NULL, 'priv-3');
    IF res->>'code' <> 'DELETE_ALREADY_SCHEDULED' THEN RAISE EXCEPTION 'Second deletion scheduled: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'execute_delete',
        jsonb_build_object('requestId', v_req), 'priv-4');
    IF res->>'code' <> 'DELETE_COOLING_OFF' THEN RAISE EXCEPTION 'Deletion ran before cooling-off: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'cancel_request',
        jsonb_build_object('requestId', v_req), 'priv-5');
    IF res->'data'->>'requestId' <> v_req THEN RAISE EXCEPTION 'Cancel failed: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'cancel_request',
        jsonb_build_object('requestId', v_req), 'priv-6');
    IF res->>'code' <> 'DATA_REQUEST_NOT_OPEN' THEN RAISE EXCEPTION 'Cancelled request cancelled again: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'request_delete', NULL, 'priv-7');
    v_req := res->'data'->>'requestId';
    IF v_req IS NULL THEN RAISE EXCEPTION 'Deletion not rescheduled after cancel: %', res; END IF;

    BEGIN
        SELECT count(*) INTO v_count FROM data_request;
        RAISE EXCEPTION 'Identity role read data_request directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        UPDATE data_request SET status = 'COMPLETED' WHERE tenant_id = ws_a;
        RAISE EXCEPTION 'Identity role updated data_request';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        DELETE FROM data_request WHERE tenant_id = ws_a;
        RAISE EXCEPTION 'Identity role deleted data_request';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;
-- Time travel for the test only: the scheduled deletion becomes due.
RESET ROLE;
UPDATE data_request SET scheduled_for = now() - interval '1 minute'
WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND status = 'SCHEDULED';

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    owner_tok text := 'synthetic-privacy-owner';
    reviewer_tok text := 'synthetic-privacy-reviewer';
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    v_req text;
    res jsonb;
BEGIN
    res := public.workspace_data_requests(owner_tok, ws_a, 'list', NULL, NULL);
    SELECT r->>'id' INTO v_req
    FROM jsonb_array_elements(res->'data'->'requests') AS r
    WHERE r->>'kind' = 'DELETE' AND r->>'status' = 'SCHEDULED'
    LIMIT 1;
    IF v_req IS NULL THEN RAISE EXCEPTION 'No scheduled deletion to execute: %', res; END IF;

    res := public.workspace_data_requests(reviewer_tok, ws_a, 'execute_delete',
        jsonb_build_object('requestId', v_req), 'priv-8');
    IF res->>'code' <> 'PRIVACY_FORBIDDEN' THEN RAISE EXCEPTION 'Reviewer executed deletion: %', res; END IF;

    res := public.workspace_data_requests(owner_tok, ws_a, 'execute_delete',
        jsonb_build_object('requestId', v_req), 'priv-9');
    IF res->'data'->'report'->'retained'->>'basis' <> 'APPEND_ONLY_LEGAL_RECORD' THEN
        RAISE EXCEPTION 'Deletion report missing retention basis: %', res;
    END IF;
END $$;
-- Verify the persisted effects of filing and executing deletion.
RESET ROLE;
DO $$
DECLARE
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    v_count bigint;
BEGIN
    SELECT count(*) INTO v_count FROM engagement_kill_switch WHERE tenant_id = ws_a AND engaged;
    IF v_count = 0 THEN RAISE EXCEPTION 'Deletion did not engage the kill switch'; END IF;
    SELECT count(*) INTO v_count FROM connector_config WHERE tenant_id = ws_a AND enabled;
    IF v_count <> 0 THEN RAISE EXCEPTION 'Deletion left a connector enabled'; END IF;
    SELECT count(*) INTO v_count FROM audit_event
    WHERE tenant_id = ws_a AND action LIKE 'privacy.%' AND request_id IN ('priv-1', 'priv-2', 'priv-5', 'priv-7', 'priv-9');
    IF v_count <> 5 THEN RAISE EXCEPTION 'Privacy audit rows missing: %', v_count; END IF;
END $$;
ROLLBACK TO SAVEPOINT privacy_check;

-- S6 commercial analytics: read-only, member-only, no raw personal fields.
SAVEPOINT analytics_check;
RESET ROLE;
INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000012', 'https://identity.example.invalid', 'synthetic-privacy-reviewer')
ON CONFLICT DO NOTHING;
INSERT INTO tenant_member (id, tenant_id, user_id, role, status)
VALUES ('30000000-0000-4000-8000-000000000013', '20000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000012', 'REVIEWER', 'ACTIVE')
ON CONFLICT DO NOTHING;
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
('synthetic-privacy-owner', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
('synthetic-privacy-reviewer', '10000000-0000-4000-8000-000000000012', now() + interval '1 hour');
SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    owner_tok text := 'synthetic-privacy-owner';
    reviewer_tok text := 'synthetic-privacy-reviewer';
    ws_a uuid := '20000000-0000-4000-8000-000000000001';
    ws_b uuid := '20000000-0000-4000-8000-000000000002';
    res jsonb;
BEGIN
    res := public.workspace_analytics('synthetic-forged', ws_a);
    IF res->>'code' <> 'UNAUTHENTICATED' THEN RAISE EXCEPTION 'Forged session read analytics: %', res; END IF;

    res := public.workspace_analytics(reviewer_tok, ws_b);
    IF res->>'code' <> 'WORKSPACE_NOT_FOUND' THEN RAISE EXCEPTION 'Cross-tenant analytics read: %', res; END IF;

    res := public.workspace_analytics(owner_tok, ws_a);
    IF jsonb_typeof(res->'data'->'entries') <> 'array' THEN RAISE EXCEPTION 'Analytics entries missing: %', res; END IF;
    IF res->'data' ? 'leads' OR res::text LIKE '%display_name%' THEN
        RAISE EXCEPTION 'Analytics leaked personal fields: %', res;
    END IF;
END $$;
ROLLBACK TO SAVEPOINT analytics_check;

SAVEPOINT webhook_check;
RESET ROLE;
INSERT INTO connector_config (tenant_id, provider, enabled, updated_by, account_ref)
VALUES ('20000000-0000-4000-8000-000000000001', 'NRITAX_AI', true, '10000000-0000-4000-8000-000000000001', 'acct-fixture-a');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    digest text := repeat('c', 64);
BEGIN
    res := public.connector_webhook_accept('NRITAX_AI', 'acct-fixture-a', 'evt-1', digest);
    IF res->'data'->>'accepted' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Bound delivery rejected: %', res; END IF;

    res := public.connector_webhook_accept('NRITAX_AI', 'acct-fixture-a', 'evt-1', digest);
    IF res->>'code' <> 'REPLAYED' THEN RAISE EXCEPTION 'Replayed event accepted: %', res; END IF;

    res := public.connector_webhook_accept('NRITAX_AI', 'acct-fixture-a', 'evt-1', repeat('d', 64));
    IF res->>'code' <> 'EVENT_HASH_CONFLICT' THEN RAISE EXCEPTION 'Reused event id with a new payload was not flagged: %', res; END IF;

    res := public.connector_webhook_accept('NRITAX_AI', 'acct-unbound', 'evt-2', digest);
    IF res->>'code' <> 'ACCOUNT_MISMATCH' THEN RAISE EXCEPTION 'Unbound account accepted: %', res; END IF;

    res := public.connector_webhook_accept('NRITAX_AI', 'acct-fixture-a', 'evt-3', 'not-a-digest');
    IF res->>'code' <> 'INVALID_WEBHOOK' THEN RAISE EXCEPTION 'Malformed digest accepted: %', res; END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    IF (SELECT count(*) FROM connector_webhook_receipt WHERE tenant_id = '20000000-0000-4000-8000-000000000001') <> 1 THEN
        RAISE EXCEPTION 'Expected exactly one webhook receipt for tenant A';
    END IF;
    IF EXISTS (SELECT 1 FROM connector_webhook_receipt WHERE tenant_id = '20000000-0000-4000-8000-000000000002') THEN
        RAISE EXCEPTION 'Tenant B holds webhook receipts';
    END IF;
    IF (SELECT count(*) FROM audit_event WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND action = 'connector.webhook_hash_conflict' AND reason = 'EVENT_HASH_CONFLICT') <> 1 THEN
        RAISE EXCEPTION 'Expected exactly one hash-conflict alert for tenant A';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT webhook_check;

SAVEPOINT capacity_bundle_check;
RESET ROLE;
INSERT INTO identity_session (token_hash, user_id, expires_at)
VALUES ('synthetic-bundle-session', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');
-- The capacity_ops_check fixtures were rolled back with its savepoint, so this
-- block creates its own offering and resource entities.
INSERT INTO twin_entity (id, tenant_id, kind, external_key) VALUES
('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'OFFERING', 'bundle-offering'),
('40000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'RESOURCE', 'bundle-labour');
INSERT INTO business_offering (id, tenant_id, entity_id, entity_kind, sku, name, category, unit_code, currency)
VALUES ('50000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', 'OFFERING', 'BUNDLE-1', 'Bundle', 'Garden', 'UNIT', 'INR');
INSERT INTO operational_capacity (id, tenant_id, entity_id, resource_code, resource_type, name, unit_code, period_start, period_end, available_qty, verification_state)
VALUES ('60000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002',
        'labour-bundle-a', 'STAFF_HOURS', 'Labour bundle A', 'HOUR', '2031-01-01T00:00:00Z', '2031-02-01T00:00:00Z', 3, 'VERIFIED'),
       ('60000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002',
        'labour-bundle-b', 'STAFF_HOURS', 'Labour bundle B', 'HOUR', '2031-01-01T00:00:00Z', '2031-02-01T00:00:00Z', 1, 'VERIFIED');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    quote jsonb;
BEGIN
    res := public.workspace_capacity_ops('synthetic-bundle-session', '20000000-0000-4000-8000-000000000001', 'link',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","capacityId":"60000000-0000-4000-8000-000000000003","factor":"1"}'::jsonb, 'bundle-req-1');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Expected first bundle link, got %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-bundle-session', '20000000-0000-4000-8000-000000000001', 'link',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","capacityId":"60000000-0000-4000-8000-000000000004","factor":"1"}'::jsonb, 'bundle-req-2');
    IF res->'data'->>'id' IS NULL THEN RAISE EXCEPTION 'Expected second bundle link, got %', res; END IF;

    quote := public.workspace_capacity_plan('synthetic-bundle-session', '20000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001',
        '{"units":"2","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb);
    IF quote->'data'->'quote'->>'state' IS DISTINCT FROM 'INSUFFICIENT' THEN RAISE EXCEPTION 'Bundle quote not judged INSUFFICIENT: %', quote; END IF;

    res := public.workspace_capacity_ops('synthetic-bundle-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"2","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'bundle-req-3');
    IF res->>'code' <> 'CAPACITY_INSUFFICIENT' THEN RAISE EXCEPTION 'Bundle over-reservation accepted: %', res; END IF;

    res := public.workspace_capacity_ops('synthetic-bundle-session', '20000000-0000-4000-8000-000000000001', 'reserve',
        '{"offeringId":"50000000-0000-4000-8000-000000000001","units":"1","from":"2031-01-05T00:00:00Z","until":"2031-01-06T00:00:00Z"}'::jsonb, 'bundle-req-4');
    IF (res->'data'->>'reservations')::int <> 2 THEN RAISE EXCEPTION 'Bundle reservation did not cover both resources: %', res; END IF;
END $$;

RESET ROLE;
DO $$
BEGIN
    -- The failed two-unit reserve must leave neither window changed. Only the
    -- one-unit reservation, one per linked resource, should be counted.
    IF (SELECT reserved_qty FROM operational_capacity WHERE id = '60000000-0000-4000-8000-000000000003') <> 1
       OR (SELECT reserved_qty FROM operational_capacity WHERE id = '60000000-0000-4000-8000-000000000004') <> 1 THEN
        RAISE EXCEPTION 'Multi-resource reserve left a partial reservation';
    END IF;
END $$;
ROLLBACK TO SAVEPOINT capacity_bundle_check;

SAVEPOINT lease_check;
RESET ROLE;
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    lease_rows integer;
BEGIN
    -- An unknown run resolves to no lease, never to another tenant's run.
    SELECT count(*) INTO lease_rows FROM public.worker_current_run(
        '20000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001');
    IF lease_rows <> 0 THEN RAISE EXCEPTION 'Unknown run resolved to a lease'; END IF;

    -- The engagement worker role has no direct table access to agent_run.
    BEGIN
        PERFORM 1 FROM public.agent_run LIMIT 1;
        RAISE EXCEPTION 'Engagement worker read agent_run directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;
ROLLBACK TO SAVEPOINT lease_check;

SAVEPOINT worker_gate_check;
RESET ROLE;
INSERT INTO tenant_settings (tenant_id, dispatch_paused)
VALUES ('20000000-0000-4000-8000-000000000001', false)
ON CONFLICT (tenant_id) DO NOTHING;

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_tenant_gate('20000000-0000-4000-8000-000000000001');
    IF res->'data'->>'allowed' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Active tenant blocked: %', res; END IF;

    res := public.worker_tenant_gate(NULL);
    IF res->>'code' <> 'INVALID_WORKER' THEN RAISE EXCEPTION 'Null tenant accepted: %', res; END IF;

    res := public.worker_tenant_gate('90000000-0000-4000-8000-000000000009');
    IF res->>'code' <> 'TENANT_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown tenant accepted: %', res; END IF;

    res := public.worker_run_gate('20000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001', 0);
    IF res->>'code' <> 'RUN_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown run passed the gate: %', res; END IF;

    BEGIN
        PERFORM 1 FROM public.tenant_settings LIMIT 1;
        RAISE EXCEPTION 'Engagement worker read tenant_settings directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        PERFORM 1 FROM public.data_request LIMIT 1;
        RAISE EXCEPTION 'Engagement worker read data_request directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

RESET ROLE;
UPDATE tenant_settings SET dispatch_paused = true WHERE tenant_id = '20000000-0000-4000-8000-000000000001';
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_tenant_gate('20000000-0000-4000-8000-000000000001');
    IF res->>'code' <> 'DISPATCH_PAUSED' THEN RAISE EXCEPTION 'Paused tenant passed the gate: %', res; END IF;
END $$;

RESET ROLE;
UPDATE tenant_settings SET dispatch_paused = false WHERE tenant_id = '20000000-0000-4000-8000-000000000001';
INSERT INTO engagement_kill_switch (tenant_id, engaged, updated_by)
VALUES ('20000000-0000-4000-8000-000000000001', true, '10000000-0000-4000-8000-000000000001');
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_tenant_gate('20000000-0000-4000-8000-000000000001');
    IF res->>'code' <> 'KILL_SWITCH_ENGAGED' THEN RAISE EXCEPTION 'Engaged kill switch passed the gate: %', res; END IF;
END $$;

RESET ROLE;
UPDATE engagement_kill_switch SET engaged = false WHERE tenant_id = '20000000-0000-4000-8000-000000000001';
INSERT INTO data_request (tenant_id, kind, status, requested_by, scheduled_for)
VALUES ('20000000-0000-4000-8000-000000000001', 'DELETE', 'SCHEDULED', '30000000-0000-4000-8000-000000000001', now() + interval '7 days');
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_tenant_gate('20000000-0000-4000-8000-000000000001');
    IF res->>'code' <> 'DELETE_REQUEST_BLOCKS' THEN RAISE EXCEPTION 'Scheduled erasure passed the gate: %', res; END IF;
END $$;

RESET ROLE;
UPDATE data_request SET status = 'CANCELLED', cancelled_at = now()
WHERE tenant_id = '20000000-0000-4000-8000-000000000001' AND kind = 'DELETE';
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_tenant_gate('20000000-0000-4000-8000-000000000001');
    IF res->'data'->>'allowed' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Cancelled erasure still blocks: %', res; END IF;
END $$;

RESET ROLE;
UPDATE tenant SET status = 'SUSPENDED' WHERE id = '20000000-0000-4000-8000-000000000001';
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_tenant_gate('20000000-0000-4000-8000-000000000001');
    IF res->>'code' <> 'TENANT_NOT_ACTIVE' THEN RAISE EXCEPTION 'Suspended tenant passed the gate: %', res; END IF;
END $$;
ROLLBACK TO SAVEPOINT worker_gate_check;

SAVEPOINT stale_fence_check;
RESET ROLE;
INSERT INTO tenant_settings (tenant_id, dispatch_paused)
VALUES ('20000000-0000-4000-8000-000000000001', false)
ON CONFLICT (tenant_id) DO NOTHING;
INSERT INTO goal (id, tenant_id, title, objective, status, revision, created_by)
VALUES ('80000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'Worker fence fixture', '', 'ACTIVE', 1, '10000000-0000-4000-8000-000000000001');
INSERT INTO agent_run (id, tenant_id, goal_id, status, max_steps, reserved_micro, actual_micro, period_start, requested_by)
VALUES ('70000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'RUNNING', 1, 0, NULL, current_date, '10000000-0000-4000-8000-000000000001');

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    lease_rows integer;
BEGIN
    -- The live run resolves to exactly one lease through the worker function.
    SELECT count(*) INTO lease_rows FROM public.worker_current_run(
        '20000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000002');
    IF lease_rows <> 1 THEN RAISE EXCEPTION 'Live run did not resolve to one lease: %', lease_rows; END IF;

    -- The current fence (0) passes the run gate.
    res := public.worker_run_gate('20000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000002', 0);
    IF res->'data'->>'allowed' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Current fence blocked: %', res; END IF;

    -- A stale fence is refused, so an old worker cannot act on a re-leased run.
    res := public.worker_run_gate('20000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000002', 7);
    IF res->>'code' <> 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Stale fence passed the gate: %', res; END IF;
END $$;
ROLLBACK TO SAVEPOINT stale_fence_check;

SAVEPOINT due_schedule_check;
RESET ROLE;
INSERT INTO tenant_settings (tenant_id, dispatch_paused)
VALUES ('20000000-0000-4000-8000-000000000001', false)
ON CONFLICT (tenant_id) DO NOTHING;
INSERT INTO goal (id, tenant_id, title, objective, status, revision, created_by)
VALUES ('80000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'Schedule fixture', '', 'ACTIVE', 1, '10000000-0000-4000-8000-000000000001');
INSERT INTO recurring_schedule (id, tenant_id, goal_id, cadence, next_run_at, enabled, fence_token, created_by)
VALUES ('81000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'DAILY', now() - interval '1 minute', true, 0, '10000000-0000-4000-8000-000000000001');

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    due_rows integer;
BEGIN
    -- A due schedule for an active tenant is returned once.
    SELECT count(*) INTO due_rows FROM public.worker_due_schedules(10)
    WHERE due_tenant_id = '20000000-0000-4000-8000-000000000001';
    IF due_rows <> 1 THEN RAISE EXCEPTION 'Due schedule missing for active tenant: %', due_rows; END IF;

    -- A zero or oversized limit returns nothing.
    SELECT count(*) INTO due_rows FROM public.worker_due_schedules(0);
    IF due_rows <> 0 THEN RAISE EXCEPTION 'Zero limit returned rows'; END IF;

    -- The worker role still cannot read recurring_schedule directly.
    BEGIN
        PERFORM 1 FROM public.recurring_schedule LIMIT 1;
        RAISE EXCEPTION 'Engagement worker read recurring_schedule directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

RESET ROLE;
UPDATE tenant SET status = 'SUSPENDED' WHERE id = '20000000-0000-4000-8000-000000000001';
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    due_rows integer;
BEGIN
    -- A suspended tenant's due schedule is withheld by the tenant gate.
    SELECT count(*) INTO due_rows FROM public.worker_due_schedules(10)
    WHERE due_tenant_id = '20000000-0000-4000-8000-000000000001';
    IF due_rows <> 0 THEN RAISE EXCEPTION 'Suspended tenant schedule was returned'; END IF;
END $$;
ROLLBACK TO SAVEPOINT due_schedule_check;

SAVEPOINT schedule_occurrence_check;
RESET ROLE;
INSERT INTO tenant_settings (tenant_id, dispatch_paused)
VALUES ('20000000-0000-4000-8000-000000000001', false)
ON CONFLICT (tenant_id) DO NOTHING;
INSERT INTO goal (id, tenant_id, title, objective, status, revision, created_by)
VALUES ('80000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'Occurrence fixture', '', 'ACTIVE', 1, '10000000-0000-4000-8000-000000000001');
INSERT INTO budget_policy (tenant_id, version, limit_micro, created_by)
VALUES ('20000000-0000-4000-8000-000000000001', 1, 1000000, '10000000-0000-4000-8000-000000000001');
-- One due schedule that missed a period, one due schedule for the budget path, one disabled.
INSERT INTO recurring_schedule (id, tenant_id, goal_id, cadence, next_run_at, enabled, fence_token, created_by) VALUES
  ('81000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'DAILY', now() - interval '25 hours', true, 0, '10000000-0000-4000-8000-000000000001'),
  ('81000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'DAILY', now() - interval '1 minute', true, 0, '10000000-0000-4000-8000-000000000001'),
  ('81000000-0000-4000-8000-000000000013', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'DAILY', now() - interval '1 minute', false, 0, '10000000-0000-4000-8000-000000000001');

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    run_rows integer;
BEGIN
    -- A due schedule is enqueued once; the missed period collapses to one occurrence.
    res := public.worker_enqueue_schedule_occurrence('20000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000011');
    IF res->'data'->>'created' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Due schedule not enqueued: %', res; END IF;
    IF res->'data'->>'skipped' IS DISTINCT FROM '1' THEN RAISE EXCEPTION 'Missed period not collapsed: %', res; END IF;

    -- The queued run exists for this tenant with the zero fence the worker will check.
    SELECT count(*) INTO run_rows FROM public.worker_current_run(
        '20000000-0000-4000-8000-000000000001', (res->'data'->>'runId')::uuid)
    WHERE status = 'QUEUED' AND fence_token = 0;
    IF run_rows <> 1 THEN RAISE EXCEPTION 'Enqueued run is not QUEUED at fence 0: %', res; END IF;

    -- A duplicate tick for the same schedule is refused: it is no longer due.
    res := public.worker_enqueue_schedule_occurrence('20000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000011');
    IF res->>'code' IS DISTINCT FROM 'NOT_DUE' THEN RAISE EXCEPTION 'Duplicate tick created another run: %', res; END IF;

    -- A disabled schedule and an unknown schedule are refused.
    res := public.worker_enqueue_schedule_occurrence('20000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000013');
    IF res->>'code' IS DISTINCT FROM 'SCHEDULE_DISABLED' THEN RAISE EXCEPTION 'Disabled schedule enqueued: %', res; END IF;
    res := public.worker_enqueue_schedule_occurrence('20000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000099');
    IF res->>'code' IS DISTINCT FROM 'SCHEDULE_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown schedule enqueued: %', res; END IF;

    -- The worker cannot write or read occurrence history directly.
    BEGIN
        PERFORM 1 FROM public.schedule_occurrence LIMIT 1;
        RAISE EXCEPTION 'Engagement worker read schedule_occurrence directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

RESET ROLE;
-- A newer policy version with no headroom must refuse the next occurrence.
INSERT INTO budget_policy (tenant_id, version, limit_micro, created_by)
VALUES ('20000000-0000-4000-8000-000000000001', 2, 0, '10000000-0000-4000-8000-000000000001');
SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
BEGIN
    res := public.worker_enqueue_schedule_occurrence('20000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000012');
    IF res->>'code' IS DISTINCT FROM 'BUDGET_EXCEEDED' THEN RAISE EXCEPTION 'Exhausted budget still reserved: %', res; END IF;
END $$;
ROLLBACK TO SAVEPOINT schedule_occurrence_check;

SAVEPOINT agent_execution_check;
RESET ROLE;
-- The schedule savepoint above rolls back its goal, so this block owns its goal.
INSERT INTO goal (id, tenant_id, title, objective, status, revision, created_by) VALUES
  ('80000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001', 'Agent execution fixture', '', 'ACTIVE', 1, '10000000-0000-4000-8000-000000000001');
-- Runs in each stranded or live state. Their reservations are real ledger rows so
-- settlement has something to release.
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
  ('synthetic-agent-viewer', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour');
INSERT INTO agent_run (id, tenant_id, goal_id, status, requested_tool_keys, max_steps, reserved_micro, actual_micro, period_start, fence_token, requested_by, updated_at) VALUES
  ('83000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000003', 'QUEUED', '[]', 1, 100000, NULL, date_trunc('month', now())::date, 0, '10000000-0000-4000-8000-000000000001', now()),
  ('83000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000003', 'QUEUED', '["knowledge.search"]', 1, 100000, NULL, date_trunc('month', now())::date, 0, '10000000-0000-4000-8000-000000000001', now()),
  ('83000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000003', 'RUNNING', '[]', 1, 100000, NULL, date_trunc('month', now())::date, 1, '10000000-0000-4000-8000-000000000001', now() - interval '11 minutes'),
  ('83000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000003', 'QUEUED', '[]', 1, 100000, NULL, date_trunc('month', now())::date, 0, '10000000-0000-4000-8000-000000000001', now());
INSERT INTO budget_ledger (tenant_id, period_start, period_end, entry_kind, amount_micro, agent_run_id) VALUES
  ('20000000-0000-4000-8000-000000000001', date_trunc('month', now())::date, (date_trunc('month', now()) + interval '1 month')::date, 'RESERVE', 100000, '83000000-0000-4000-8000-000000000001'),
  ('20000000-0000-4000-8000-000000000001', date_trunc('month', now())::date, (date_trunc('month', now()) + interval '1 month')::date, 'RESERVE', 100000, '83000000-0000-4000-8000-000000000002'),
  ('20000000-0000-4000-8000-000000000001', date_trunc('month', now())::date, (date_trunc('month', now()) + interval '1 month')::date, 'RESERVE', 100000, '83000000-0000-4000-8000-000000000003'),
  ('20000000-0000-4000-8000-000000000001', date_trunc('month', now())::date, (date_trunc('month', now()) + interval '1 month')::date, 'RESERVE', 100000, '83000000-0000-4000-8000-000000000004');

SET LOCAL ROLE demandda_engagement_worker;
DO $$
DECLARE
    res jsonb;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    run_a uuid := '83000000-0000-4000-8000-000000000001';
    run_b uuid := '83000000-0000-4000-8000-000000000002';
    run_c uuid := '83000000-0000-4000-8000-000000000003';
    run_d uuid := '83000000-0000-4000-8000-000000000004';
    stranded_rows integer;
BEGIN
    -- A zero-tool queued run starts once at its enqueued fence; a duplicate job is refused.
    res := public.worker_agent_start(tenant_a, run_a, 0);
    IF res->'data'->>'fenceToken' IS DISTINCT FROM '1' OR res->'data'->>'toolCount' IS DISTINCT FROM '0' THEN
        RAISE EXCEPTION 'Queued run did not start at fence 1: %', res;
    END IF;
    res := public.worker_agent_start(tenant_a, run_a, 0);
    IF res->>'code' IS DISTINCT FROM 'FENCE_REJECTED' THEN RAISE EXCEPTION 'Duplicate start was not fenced out: %', res; END IF;

    -- A zero-tool run settles SUCCEEDED and releases the unused part of its reservation.
    res := public.worker_agent_finish(tenant_a, run_a, 1, 'SUCCEEDED', 40000);
    IF res->'data'->>'releasedMicro' IS DISTINCT FROM '60000' THEN RAISE EXCEPTION 'Settlement did not release the unused reservation: %', res; END IF;
    res := public.worker_agent_finish(tenant_a, run_a, 2, 'SUCCEEDED', 40000);
    IF res->>'code' IS DISTINCT FROM 'RUN_STATE_INVALID' THEN RAISE EXCEPTION 'Settled run settled twice: %', res; END IF;

    -- A run that requested a tool cannot succeed without an executor, and fails with one task per tool.
    res := public.worker_agent_start(tenant_a, run_b, 0);
    IF res->'data'->>'toolCount' IS DISTINCT FROM '1' THEN RAISE EXCEPTION 'Tool-bearing run did not report its tools: %', res; END IF;
    res := public.worker_agent_finish(tenant_a, run_b, 1, 'SUCCEEDED', 0);
    IF res->>'code' IS DISTINCT FROM 'TOOL_EXECUTION_REQUIRED' THEN RAISE EXCEPTION 'Tool-bearing run succeeded without tools: %', res; END IF;
    res := public.worker_agent_finish(tenant_a, run_b, 1, 'FAILED', 0);
    IF res->'data'->>'failedTasks' IS DISTINCT FROM '1' OR res->'data'->>'releasedMicro' IS DISTINCT FROM '100000' THEN
        RAISE EXCEPTION 'Failed tool run did not record and release: %', res;
    END IF;

    -- A RUNNING run that has not moved for 11 minutes is stranded. A fresh queued run is not.
    res := public.worker_agent_start(tenant_a, run_c, 1);
    IF res->>'code' IS DISTINCT FROM 'RUN_NOT_QUEUED' THEN RAISE EXCEPTION 'Running run restarted: %', res; END IF;
    SELECT count(*) INTO stranded_rows FROM public.worker_stranded_runs(50)
    WHERE stranded_run_id = run_c AND stranded_status = 'RUNNING';
    IF stranded_rows <> 1 THEN RAISE EXCEPTION 'Stale running run not listed as stranded'; END IF;
    SELECT count(*) INTO stranded_rows FROM public.worker_stranded_runs(50) WHERE stranded_run_id = run_d;
    IF stranded_rows <> 0 THEN RAISE EXCEPTION 'Fresh queued run listed as stranded'; END IF;
    res := public.worker_reconcile_run(tenant_a, run_d);
    IF res->>'code' IS DISTINCT FROM 'RUN_NOT_STALE' THEN RAISE EXCEPTION 'Fresh queued run reconciled: %', res; END IF;
    res := public.worker_reconcile_run(tenant_a, run_c);
    IF res->'data'->>'status' IS DISTINCT FROM 'FAILED' OR res->'data'->>'releasedMicro' IS DISTINCT FROM '100000' THEN
        RAISE EXCEPTION 'Stranded running run not failed with release: %', res;
    END IF;
    res := public.worker_reconcile_run(tenant_a, run_c);
    IF res->>'code' IS DISTINCT FROM 'RUN_NOT_STALE' THEN RAISE EXCEPTION 'Reconciled run reconciled twice: %', res; END IF;

    -- Another tenant cannot start or settle this tenant's run.
    res := public.worker_agent_start('90000000-0000-4000-8000-000000000009', run_d, 0);
    IF res ? 'data' THEN RAISE EXCEPTION 'Cross-tenant start succeeded: %', res; END IF;

    -- The worker role cannot read agent_task directly.
    BEGIN
        PERFORM 1 FROM public.agent_task LIMIT 1;
        RAISE EXCEPTION 'Engagement worker read agent_task directly';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

RESET ROLE;
DO $$
DECLARE
    tasks jsonb;
    failed_tasks integer;
    audit_rows integer;
BEGIN
    SELECT count(*) INTO failed_tasks FROM agent_task
    WHERE agent_run_id = '83000000-0000-4000-8000-000000000002' AND status = 'FAILED'
      AND output->>'reason' = 'TOOL_EXECUTOR_NOT_IMPLEMENTED';
    IF failed_tasks <> 1 THEN RAISE EXCEPTION 'Failed tool run has no FAILED task row'; END IF;

    SELECT count(*) INTO audit_rows FROM audit_event
    WHERE object_id = '83000000-0000-4000-8000-000000000003' AND action = 'ai.run_reconciled' AND actor_type = 'SYSTEM';
    IF audit_rows <> 1 THEN RAISE EXCEPTION 'Reconciliation not audited once'; END IF;

    -- Each run's ledger nets to what it actually keeps: 40000, 100000 and 100000 released.
    IF (SELECT coalesce(sum(CASE WHEN entry_kind = 'RESERVE' THEN amount_micro ELSE -amount_micro END), 0)
        FROM budget_ledger WHERE agent_run_id = '83000000-0000-4000-8000-000000000001') <> 40000 THEN
        RAISE EXCEPTION 'Succeeded run ledger does not net to its actual cost';
    END IF;
    IF (SELECT coalesce(sum(CASE WHEN entry_kind = 'RESERVE' THEN amount_micro ELSE -amount_micro END), 0)
        FROM budget_ledger WHERE agent_run_id = '83000000-0000-4000-8000-000000000003') <> 0 THEN
        RAISE EXCEPTION 'Reconciled run reservation was not released exactly once';
    END IF;

    -- The viewer's read of tasks is tenant-bound and returns the failed task.
    EXECUTE 'SET LOCAL ROLE demandda_identity';
    tasks := public.workspace_ai_tasks('synthetic-agent-viewer', '20000000-0000-4000-8000-000000000001');
    IF tasks->'data'->'tasks' IS NULL OR jsonb_array_length(tasks->'data'->'tasks') < 1 THEN
        RAISE EXCEPTION 'Task progress not visible to a member: %', tasks;
    END IF;
    tasks := public.workspace_ai_tasks('synthetic-agent-viewer', '90000000-0000-4000-8000-000000000009');
    IF tasks->>'code' IS DISTINCT FROM 'WORKSPACE_NOT_FOUND' THEN RAISE EXCEPTION 'Task progress leaked across tenants: %', tasks; END IF;
    tasks := public.workspace_ai_tasks('synthetic-unknown-session', '20000000-0000-4000-8000-000000000001');
    IF tasks->>'code' IS DISTINCT FROM 'UNAUTHENTICATED' THEN RAISE EXCEPTION 'Unknown session read task progress: %', tasks; END IF;
    EXECUTE 'RESET ROLE';
END $$;
ROLLBACK TO SAVEPOINT agent_execution_check;

SAVEPOINT chat_check;
RESET ROLE;
-- The owner_transfer savepoint rolls back the second user, so this block creates it.
INSERT INTO user_account (id, oidc_issuer, oidc_subject)
VALUES ('10000000-0000-4000-8000-000000000002', 'https://identity.example.invalid', 'synthetic-chat-reviewer');
INSERT INTO tenant_member (tenant_id, user_id, role, status)
VALUES ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', 'OWNER', 'ACTIVE');
INSERT INTO identity_session (token_hash, user_id, expires_at) VALUES
  ('synthetic-chat-proposer', '10000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('synthetic-chat-reviewer', '10000000-0000-4000-8000-000000000002', now() + interval '1 hour');

SET LOCAL ROLE demandda_identity;
DO $$
DECLARE
    res jsonb;
    msg_id text;
    proposal_id text;
    tenant_a uuid := '20000000-0000-4000-8000-000000000001';
    proposer text := 'synthetic-chat-proposer';
    reviewer text := 'synthetic-chat-reviewer';
BEGIN
    -- An empty message is refused; a real one is stored as a trusted member message.
    res := public.workspace_chat(proposer, tenant_a, 'post_message', '{"body":"   "}'::jsonb, 'chat-req-1');
    IF res->>'code' <> 'INVALID_AI' THEN RAISE EXCEPTION 'Empty chat message accepted: %', res; END IF;
    res := public.workspace_chat(proposer, tenant_a, 'post_message', '{"body":"Find nursery RFQs this week"}'::jsonb, 'chat-req-2');
    msg_id := res->'data'->>'id';
    IF msg_id IS NULL THEN RAISE EXCEPTION 'Chat message not stored: %', res; END IF;

    -- A typed proposal is created pending approval, never executed.
    res := public.workspace_chat(proposer, tenant_a, 'propose',
        jsonb_build_object('messageId', msg_id, 'kind', 'CREATE_GOAL',
          'payload', '{"title":"Nursery RFQ follow-up","objective":"Score inbound RFQs"}'::jsonb), 'chat-req-3');
    proposal_id := res->'data'->>'id';
    IF res->'data'->>'status' IS DISTINCT FROM 'PENDING_APPROVAL' THEN RAISE EXCEPTION 'Proposal not pending: %', res; END IF;

    -- The proposer cannot approve their own proposal.
    res := public.workspace_chat(proposer, tenant_a, 'decide',
        jsonb_build_object('proposalId', proposal_id, 'decision', 'APPROVE'), 'chat-req-4');
    IF res->>'code' IS DISTINCT FROM 'SELF_APPROVAL_FORBIDDEN' THEN RAISE EXCEPTION 'Self-approval accepted: %', res; END IF;

    -- A different owner approves once; a second decision is refused.
    res := public.workspace_chat(reviewer, tenant_a, 'decide',
        jsonb_build_object('proposalId', proposal_id, 'decision', 'APPROVE'), 'chat-req-5');
    IF res->'data'->>'status' IS DISTINCT FROM 'APPROVED' THEN RAISE EXCEPTION 'Reviewer approval failed: %', res; END IF;
    res := public.workspace_chat(reviewer, tenant_a, 'decide',
        jsonb_build_object('proposalId', proposal_id, 'decision', 'REJECT'), 'chat-req-6');
    IF res->>'code' IS DISTINCT FROM 'PROPOSAL_ALREADY_DECIDED' THEN RAISE EXCEPTION 'Decided proposal re-decided: %', res; END IF;

    -- Malformed or unknown inputs are refused without writes.
    res := public.workspace_chat(proposer, tenant_a, 'propose',
        jsonb_build_object('messageId', msg_id, 'kind', 'CREATE_GOAL',
          'payload', '{"title":"x"}'::jsonb), 'chat-req-7');
    IF res->>'code' IS DISTINCT FROM 'INVALID_AI' THEN RAISE EXCEPTION 'Short proposal title accepted: %', res; END IF;
    res := public.workspace_chat(proposer, tenant_a, 'propose',
        jsonb_build_object('messageId', '90000000-0000-4000-8000-000000000009', 'kind', 'CREATE_GOAL',
          'payload', '{"title":"Unknown message"}'::jsonb), 'chat-req-8');
    IF res->>'code' IS DISTINCT FROM 'MESSAGE_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown message proposed: %', res; END IF;
    res := public.workspace_chat(proposer, tenant_a, 'propose',
        jsonb_build_object('messageId', msg_id, 'kind', 'ARCHIVE_GOAL',
          'payload', '{"goalId":"90000000-0000-4000-8000-000000000009"}'::jsonb), 'chat-req-9');
    IF res->>'code' IS DISTINCT FROM 'GOAL_NOT_FOUND' THEN RAISE EXCEPTION 'Unknown goal archive proposed: %', res; END IF;

    -- The transcript shows the message with its decided proposal.
    res := public.workspace_chat(proposer, tenant_a, 'list_chat', null, null);
    IF jsonb_array_length(res->'data'->'messages') < 1 THEN RAISE EXCEPTION 'Transcript empty: %', res; END IF;
END $$;

-- The table itself refuses a second transition, even for the table owner.
RESET ROLE;
DO $$
BEGIN
    UPDATE public.agent_proposal SET status = 'REJECTED', decided_by = NULL, decided_at = NULL
    WHERE status = 'APPROVED' AND tenant_id = '20000000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'Approved proposal transitioned again';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
ROLLBACK TO SAVEPOINT chat_check;

ROLLBACK;
