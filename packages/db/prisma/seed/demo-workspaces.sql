-- Synthetic demo workspaces for the two PRD section 16 pilots: an advisory practice
-- inspired by NRITAX.AI and a commercial plant nursery. Every identity uses the
-- example.invalid domain and every name is synthetic. The workspaces are flagged
-- demo_mode and their kill switch is engaged, so no external send is possible.
-- Idempotent: rows use fixed identifiers and ON CONFLICT DO NOTHING. Run it as the
-- administration role against a migrated database; it is never run by the API.
BEGIN;

INSERT INTO user_account (id, oidc_issuer, oidc_subject) VALUES
('10000000-0000-4000-8000-0000000000a1', 'https://identity.example.invalid', 'demo-advisory-owner'),
('10000000-0000-4000-8000-0000000000a2', 'https://identity.example.invalid', 'demo-nursery-owner')
ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING;

INSERT INTO tenant (id, slug, name, timezone, locale, reporting_currency, demo_mode) VALUES
('20000000-0000-4000-8000-0000000000a1', 'demo-advisory', 'Demo advisory practice (synthetic)', 'Asia/Kolkata', 'en-IN', 'INR', true),
('20000000-0000-4000-8000-0000000000a2', 'demo-nursery', 'Demo plant nursery (synthetic)', 'Europe/Dublin', 'en-GB', 'EUR', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO tenant_member (id, tenant_id, user_id, role, status, joined_at) VALUES
('30000000-0000-4000-8000-0000000000a1', '20000000-0000-4000-8000-0000000000a1', '10000000-0000-4000-8000-0000000000a1', 'OWNER', 'ACTIVE', now()),
('30000000-0000-4000-8000-0000000000a2', '20000000-0000-4000-8000-0000000000a2', '10000000-0000-4000-8000-0000000000a2', 'OWNER', 'ACTIVE', now())
ON CONFLICT (id) DO NOTHING;

INSERT INTO engagement_kill_switch (tenant_id, engaged, reason, updated_by) VALUES
('20000000-0000-4000-8000-0000000000a1', true, 'Synthetic demo workspace: external sends disabled', '30000000-0000-4000-8000-0000000000a1'),
('20000000-0000-4000-8000-0000000000a2', true, 'Synthetic demo workspace: external sends disabled', '30000000-0000-4000-8000-0000000000a2')
ON CONFLICT (tenant_id) DO NOTHING;

INSERT INTO lead (id, tenant_id, display_name, source_kind, attribution, stage, created_by) VALUES
('40000000-0000-4000-8000-0000000000a1', '20000000-0000-4000-8000-0000000000a1', 'Synthetic Lead Alpha', 'REFERRAL', 'example.invalid referral', 'QUALIFIED', '30000000-0000-4000-8000-0000000000a1'),
('40000000-0000-4000-8000-0000000000a2', '20000000-0000-4000-8000-0000000000a1', 'Synthetic Lead Beta', 'WEBSITE', 'example.invalid newsletter', 'NEW', '30000000-0000-4000-8000-0000000000a1'),
('40000000-0000-4000-8000-0000000000a3', '20000000-0000-4000-8000-0000000000a2', 'Synthetic Garden Centre', 'PARTNER', 'example.invalid trade show', 'QUOTED', '30000000-0000-4000-8000-0000000000a2'),
('40000000-0000-4000-8000-0000000000a4', '20000000-0000-4000-8000-0000000000a2', 'Synthetic Landscaper', 'OUTBOUND', '', 'NEW', '30000000-0000-4000-8000-0000000000a2')
ON CONFLICT (id) DO NOTHING;

INSERT INTO consent_record (id, tenant_id, lead_id, status, source, recorded_by) VALUES
('50000000-0000-4000-8000-0000000000a1', '20000000-0000-4000-8000-0000000000a1', '40000000-0000-4000-8000-0000000000a1', 'GRANTED', 'Synthetic demo consent record', '30000000-0000-4000-8000-0000000000a1'),
('50000000-0000-4000-8000-0000000000a3', '20000000-0000-4000-8000-0000000000a2', '40000000-0000-4000-8000-0000000000a3', 'GRANTED', 'Synthetic demo consent record', '30000000-0000-4000-8000-0000000000a2')
ON CONFLICT (id) DO NOTHING;

COMMIT;
