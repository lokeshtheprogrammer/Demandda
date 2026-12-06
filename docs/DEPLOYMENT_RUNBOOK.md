# Deployment runbook

Local development and disposable CI only. The application's root README documents startup and OIDC configuration. Keep migration and API database credentials separate.

## Container verification

Run `bash infra/compose/smoke.sh` on a Linux Docker host with the expected loopback ports available. The script creates and removes its own test project named `demandda-ci`, including its volumes. It validates Compose configuration, builds and starts containers, applies the migrations, checks Redis and application health, and checks persisted test records after a restart. Its Postgres and Redis fixture data must remain disposable.

For a persistent local workspace, use the README commands. To stop without deleting volumes, run `docker compose --env-file .env -f infra/compose/compose.yaml --profile application down`.

Liveness reports process health. The existing readiness response stays at 503 while release dependencies are incomplete. Hosted CI does not authenticate against the production identity provider.

Production operational ownership, restore verification and rollout approval remain pending.

## Backup and restore drill

CI runs `bash scripts/backup-restore-drill.sh` after migrations and the demo seed. It passed at commit `a32b90f` (run `47104571550`). The script runs `pg_dump`, `pg_restore` and `psql` from the `postgres:16.16` image so the tool version matches the server. It dumps the disposable database in custom format, restores into a new database, compares row counts for the tenant-scoped tables, checks forced row-level security on `data_request` and the guarded function, then drops the copy.

Observed in run `47104571550`: pg_dump 16.16; dump 434847 bytes; rows tenant 2/2, tenant_member 2/2, audit_event 0/0, lead 4/4, consent_record 2/2, engagement_draft 0/0, data_request 0/0; forced_rls_data_request t; guarded function count 1; drill_result=PASS.

A production restore has not been drilled. Before any production restore, take the dump with the migration role, restore it into a new database, run the security SQL against that copy, and only then point the application at it.

## Worker configuration

The worker needs `REDIS_URL` and `ENGAGEMENT_WORKER_DATABASE_URL`. Without the database URL, every tenant, run and lease check fails closed, so agent and discovery jobs are refused and the reconciler stays idle. The engagement worker connects with a login that holds only the `demandda_engagement_worker` role. Its guarded functions are the only surface it can call, and the agent queue starts and settles runs through them. Stranded runs are closed after 15 minutes when `QUEUED` and 10 minutes when `RUNNING`.

CI provisions a disposable login for its live-Postgres check (`tests/security/worker-test-role.sql`). Production credentials are provisioned separately and are not verified by CI.

## External gates

These gates cannot be closed by CI and must be verified before a release decision:

- Live OIDC issuer credentials and redirect registration for production sign-in.
- A live S3 bucket with the approved CORS policy for browser uploads.
- The NRITAX.AI contract and credentials (T-30). The connector stays disabled until both are approved.
- A production database restore drill, run against a copy restored into a new database.
- Pilot customer validation. No pilot evidence has been collected.

## Production cutover checklist

Status as of this revision. Nothing here has been run against production, and no production credential has been provisioned or verified.

Roles and database:

- Three separate PostgreSQL logins: the migration role (`MIGRATION_DATABASE_URL`), the API identity role inheriting only `demandda_identity` (`AUTH_DATABASE_URL`), and the worker role inheriting only `demandda_engagement_worker` (`ENGAGEMENT_WORKER_DATABASE_URL`). Provisioning is not verified.
- Before any production migration, run `CREATE EXTENSION IF NOT EXISTS vector`, `pnpm db:migrate:deploy` and `pnpm test:security` against a disposable copy. Local runs of these need a PostgreSQL 16 server with pgvector, which this host does not have.

Redis and identity:

- `REDIS_URL` must point at managed Redis with `appendonly yes`. Compose sets this for local use only.
- OIDC requires `OIDC_ISSUER` (HTTPS), `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `EMAIL_LOOKUP_HMAC_SECRET`, `AUTH_DATABASE_URL` and `APP_ORIGIN` (HTTPS origin). `readAuthConfig` rejects a non-HTTPS origin or issuer when `NODE_ENV=production`. Set `OIDC_ALLOW_LOCAL_HTTP=false`. Register `${APP_ORIGIN}/api/v1/auth/callback` at the provider. Registration is not verified.

Object storage:

- The bucket must be private and encrypted, with CORS allowing `PUT` from `APP_ORIGIN` only. Required settings: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. Required round trip: presigned `PUT`, server SHA-256 `complete_upload`, `GET`, `DELETE`. Not verified against a real bucket.

Runtime targets:

- `api`, `web` and `worker` each have a Dockerfile target and Compose service (`infra/compose/compose.yaml`, `application` profile). The `worker` service receives `REDIS_URL` and `ENGAGEMENT_WORKER_DATABASE_URL`, and the `api` service receives `REDIS_URL`, `EMAIL_LOOKUP_HMAC_SECRET`, and `TRUST_PROXY`. All three targets built and started in hosted CI Compose smoke at `2c56142` (run `47623116933`).
- `/api/v1/health` returns `200` when the process is up. `/api/v1/ready` returns `503` `WORKSPACE_NOT_CONFIGURED` when OIDC/DB is unconfigured, and executes `SELECT 1` against `AUTH_DATABASE_URL` (`200` `{"status":"ready","service":"demandda-api","database":"ok"}`, or `503` `DATABASE_UNAVAILABLE` on failure) when configured (verified in CI run `47623116933`).
- `TRUST_PROXY=true` enables Fastify `trustProxy` behind an HTTPS reverse proxy (`infra/proxy/Caddyfile` provides a production Caddy template), and the API emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` whenever `APP_ORIGIN` is `https://` (verified in `apps/api/test/foundation.test.mjs`).
- OpenTelemetry collector tracing is not wired; API and worker write structured JSON logs to stdout/stderr.

Verification gates run in hosted CI (`2c56142`, run `47623116933`, all jobs green):

- Passed: `pnpm format:check`, `pnpm lint`, `pnpm db:validate`, `pnpm db:generate`, `pnpm db:migrate:deploy`, `pnpm db:seed:demo`, `bash scripts/backup-restore-drill.sh`, `pnpm test:security`, `Verify OIDC and restricted sessions` (including `/api/v1/ready` `200`), `prisma migrate diff --exit-code`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:e2e`, `Verify the authenticated browser journey`, and `bash infra/compose/smoke.sh`.

Rollback:

- Roll back the application image to the previous tag. The migrations in the repository are not paired with reverse scripts. Before a deploy that applies migrations, take a dump with the migration role. If the new schema must be reverted, restore that dump into a new database and point the application at it after the security SQL passes. This procedure has not been drilled.

## Feature flags

P1/S7 and P2/S8 flags stay OFF. Do not enable them until their gates are documented as passed.
