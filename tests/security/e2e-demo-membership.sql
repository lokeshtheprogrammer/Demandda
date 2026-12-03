-- CI-only fixture for the authenticated browser journey (S6-DEMO, T-25).
-- Run with the migration role after pnpm db:seed:demo and before the
-- authenticated Playwright suite. It pre-creates the browser fixture user
-- (the same issuer/subject pair the local fixture issuer signs, which sign-in
-- upserts with ON CONFLICT DO NOTHING) and gives it the least-privileged
-- ANALYST membership of the synthetic demo-advisory tenant, so the E2E can
-- open a demo_mode workspace without any runtime role gaining new grants.
-- Never run this against a non-disposable database.
INSERT INTO user_account (oidc_issuer, oidc_subject)
VALUES ('http://127.0.0.1:4210', 'browser-fixture-user')
ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING;

INSERT INTO tenant_member (id, tenant_id, user_id, role, status, joined_at)
SELECT '30000000-0000-4000-8000-0000000000e2',
       '20000000-0000-4000-8000-0000000000a1',
       u.id, 'ANALYST', 'ACTIVE', now()
FROM user_account u
WHERE u.oidc_issuer = 'http://127.0.0.1:4210'
  AND u.oidc_subject = 'browser-fixture-user'
ON CONFLICT (id) DO NOTHING;
