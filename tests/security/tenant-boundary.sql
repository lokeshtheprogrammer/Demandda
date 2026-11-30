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

ROLLBACK;
