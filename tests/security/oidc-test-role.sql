-- Disposable test databases only. Runtime production credentials are provisioned separately.
CREATE ROLE demandda_test_auth LOGIN INHERIT PASSWORD 'disposable-auth-ci-only';
GRANT demandda_identity TO demandda_test_auth;
