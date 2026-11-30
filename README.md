# Demandda

Demandda is an AI Demand-to-Revenue Intelligence Platform. Find demand. Drive growth.

The development build serves a branded landing page, an API-backed sign-in availability screen and versioned diagnostics. Workspace authentication and the core product workflow are under development. The [implementation status](docs/IMPLEMENTATION_STATUS.md) records the scope of this build.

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

The default Compose command starts PostgreSQL and Redis. For object-storage work, load a pinned MinIO image built from the upstream source, set `MINIO_IMAGE` and the local MinIO credentials in `.env`, then enable the profile. The profile uses a local image because upstream MinIO Community Edition switched to source-only distribution. [MinIO build documentation](https://github.com/minio/minio#source-only-distribution)

```sh
docker compose --env-file .env -f infra/compose/compose.yaml --profile object-storage up -d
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
