# Demandda #nritaxai  creating to find lead and improve business leads for nritax

Demandda is an AI Demand-to-Revenue Intelligence Platform. Find demand. Drive growth.

The development build serves a branded landing page, an API-backed sign-in availability screen and versioned diagnostics. Configure OIDC to sign in, create a workspace, and switch between workspaces you belong to. Owners and administrators can maintain the business profile, add catalog offerings and manage existing workspace members. Invitations, full onboarding and the core demand workflow are under development. The [implementation status](docs/IMPLEMENTATION_STATUS.md) records the scope of this build.

## Run locally

Use Node.js 24.22.3 and pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open [the web app](http://127.0.0.1:3000) and [API liveness](http://127.0.0.1:4000/api/v1/health). The API listens on loopback by default. If the API port changes, set `API_BASE_URL` in the web process.

## Development database

Copy `.env.example` to `.env` and supply local credentials. Set `MIGRATION_DATABASE_URL` to the development admin URL for the dedicated `demandda` database. URL-encode special characters in the password.

```sh
pnpm infra:up
pnpm db:validate
pnpm db:generate
pnpm db:migrate:deploy
```

Use `pnpm db:migrate:dev` to author migrations against a disposable development database. The development admin must be able to create the database runtime group and, for migration development, a shadow database. These credentials are for migrations and disposable test fixtures only.

The default Compose command starts PostgreSQL and Redis. The optional object-storage profile builds the pinned MinIO source revision declared in `infra/compose/minio/Dockerfile`, then starts it with local credentials. The profile uses a source build because upstream MinIO Community Edition switched to source-only distribution. [MinIO build documentation](https://github.com/minio/minio#source-only-distribution)

```sh
docker compose --env-file .env -f infra/compose/compose.yaml --profile object-storage up -d
```

## Configure OIDC

Use a registered OIDC client with the exact redirect URI `<APP_ORIGIN>/api/v1/auth/callback`. Apply the database migrations with a migration administrator, then provision a dedicated PostgreSQL login that inherits `demandda_identity`. Keep its credentials in `AUTH_DATABASE_URL`; do not use the migration administrator at runtime.

Export `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `AUTH_DATABASE_URL` and `APP_ORIGIN` into the API environment. For production use HTTPS for both the issuer and application origin. A non-production API can use `OIDC_ALLOW_LOCAL_HTTP=true` with a loopback HTTP test issuer. Sign-in is disabled when the settings are absent.

The [disposable OIDC test role](tests/security/oidc-test-role.sql) and signed browser fixture are for test databases only. Once migrated and provisioned, set `DEMANDDA_TEST_AUTH_DATABASE_URL` and run the tests against a built API and web app.

```sh
pnpm --filter @demandda/api exec node --test test/oidc.integration.mjs
pnpm --filter @demandda/web exec playwright test --config playwright.authenticated.config.ts
```

To build and start the development application containers, enable the `application` Compose profile. The web and API bind to loopback on ports 3000 and 4000. Use the [deployment runbook](docs/DEPLOYMENT_RUNBOOK.md) for migration and restart checks.

```sh
docker compose --env-file .env -f infra/compose/compose.yaml --profile application up -d --build --wait
```

## Verification

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Run the database boundary checks against the migrated, disposable database with `pnpm test:security`. Run the browser checks on the production build with these commands.

```sh
pnpm --filter @demandda/web exec playwright install chromium
pnpm test:e2e
```

See the [test report](docs/TEST_REPORT.md), [security model](docs/SECURITY_MODEL.md) and [connector registry](docs/CONNECTOR_REGISTRY.md).

See the [product overview](docs/PRODUCT_OVERVIEW.md) for the vision and scope.
