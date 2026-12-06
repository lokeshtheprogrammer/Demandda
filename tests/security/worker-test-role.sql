-- Disposable test databases only. Runtime production credentials are provisioned separately.
CREATE ROLE demandda_test_worker LOGIN INHERIT PASSWORD 'disposable-worker-ci-only';
GRANT demandda_engagement_worker TO demandda_test_worker;
