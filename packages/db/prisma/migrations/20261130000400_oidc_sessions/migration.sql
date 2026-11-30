BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'demandda_identity') THEN
    CREATE ROLE demandda_identity NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'demandda_identity'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'demandda_identity must be a restricted group role';
  END IF;
END $$;

CREATE TABLE oidc_login_attempt (
  binding_hash text PRIMARY KEY,
  state text NOT NULL,
  nonce text NOT NULL,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX oidc_login_attempt_expires_at_idx ON oidc_login_attempt (expires_at);

CREATE TABLE identity_session (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL
);
CREATE INDEX identity_session_user_id_idx ON identity_session (user_id);
CREATE INDEX identity_session_expires_at_idx ON identity_session (expires_at);

CREATE TABLE identity_rate_window (
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  hits integer NOT NULL CHECK (hits > 0),
  PRIMARY KEY (key, window_start)
);
CREATE INDEX identity_rate_window_window_start_idx ON identity_rate_window (window_start);

REVOKE ALL ON oidc_login_attempt, identity_session, identity_rate_window FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO demandda_identity;
GRANT SELECT, INSERT, DELETE ON oidc_login_attempt, identity_session TO demandda_identity;
GRANT SELECT, INSERT, UPDATE, DELETE ON identity_rate_window TO demandda_identity;
GRANT SELECT (id, oidc_issuer, oidc_subject, status), INSERT (oidc_issuer, oidc_subject)
  ON user_account TO demandda_identity;

COMMIT;
