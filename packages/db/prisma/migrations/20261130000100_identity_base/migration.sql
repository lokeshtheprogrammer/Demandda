BEGIN;

CREATE TYPE account_status AS ENUM ('ACTIVE', 'DISABLED');
CREATE TYPE tenant_status AS ENUM ('ACTIVE', 'SUSPENDED', 'DELETING', 'DELETED');
CREATE TYPE member_role AS ENUM ('OWNER', 'ADMIN', 'REVIEWER', 'OPERATOR', 'ANALYST');
CREATE TYPE member_status AS ENUM ('ACTIVE', 'INVITED', 'REVOKED');
CREATE TYPE audit_actor_type AS ENUM ('MEMBER', 'SYSTEM');

CREATE TABLE user_account (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    oidc_issuer text NOT NULL,
    oidc_subject text NOT NULL,
    display_name text,
    email_encrypted bytea,
    status account_status NOT NULL DEFAULT 'ACTIVE',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (oidc_issuer, oidc_subject)
);

CREATE TABLE tenant (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug varchar(63) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name varchar(100) NOT NULL CHECK (char_length(trim(name)) >= 2),
    status tenant_status NOT NULL DEFAULT 'ACTIVE',
    timezone text NOT NULL,
    locale text NOT NULL,
    reporting_currency char(3) NOT NULL CHECK (reporting_currency ~ '^[A-Z]{3}$'),
    demo_mode boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0)
);

CREATE TABLE tenant_member (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
    role member_role NOT NULL,
    status member_status NOT NULL,
    permissions_json jsonb NOT NULL DEFAULT '{}'
        CHECK (jsonb_typeof(permissions_json) = 'object' AND octet_length(permissions_json::text) <= 8192),
    joined_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, user_id)
);
CREATE INDEX tenant_member_user_id_status_idx ON tenant_member (user_id, status);

CREATE TABLE audit_event (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE RESTRICT,
    actor_type audit_actor_type NOT NULL,
    actor_id uuid,
    action varchar(100) NOT NULL,
    object_type varchar(100) NOT NULL,
    object_id uuid,
    request_id varchar(128) NOT NULL,
    reason varchar(100),
    redacted_metadata jsonb NOT NULL DEFAULT '{}'
        CHECK (jsonb_typeof(redacted_metadata) = 'object' AND octet_length(redacted_metadata::text) <= 8192),
    occurred_at timestamptz NOT NULL DEFAULT now(),
    integrity_digest text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, actor_id) REFERENCES tenant_member(tenant_id, id) ON DELETE RESTRICT,
    CHECK ((actor_type = 'MEMBER') = (actor_id IS NOT NULL))
);
CREATE INDEX audit_event_tenant_id_actor_id_idx ON audit_event (tenant_id, actor_id);
CREATE INDEX audit_event_tenant_id_occurred_at_idx ON audit_event (tenant_id, occurred_at);

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'demandda_runtime') THEN
        CREATE ROLE demandda_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    ELSIF EXISTS (
        SELECT FROM pg_roles WHERE rolname = 'demandda_runtime'
        AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication)
    ) THEN
        RAISE EXCEPTION 'demandda_runtime must be a restricted group role';
    END IF;
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON user_account, tenant, tenant_member, audit_event FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO demandda_runtime;
GRANT SELECT ON tenant_member TO demandda_runtime;
GRANT SELECT, INSERT ON audit_event TO demandda_runtime;

ALTER TABLE tenant_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_member FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_event FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_member_runtime_read ON tenant_member FOR SELECT TO demandda_runtime
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY audit_event_runtime_read ON audit_event FOR SELECT TO demandda_runtime
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY audit_event_runtime_append ON audit_event FOR INSERT TO demandda_runtime
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
