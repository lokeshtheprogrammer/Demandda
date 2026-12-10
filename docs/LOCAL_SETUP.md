# Local setup

This guide sets up Demandda on a Windows machine from a fresh clone. It uses placeholder values only. Replace them with your own local values and never commit `.env`.

## Prerequisites

- Git
- Node.js 24.22.3 (`.nvmrc` pins this version)
- pnpm 11.25.0 (`packageManager` in `package.json` pins this version)
- Docker Desktop, running and answering `docker version`. Required for PostgreSQL and Redis.

## 1. Clone the repository

```powershell
git clone https://github.com/lokeshtheprogrammer/Demandda.git
```

```powershell
cd Demandda
```

## 2. Check Node and install pnpm

```powershell
node -v
```

`node -v` must print `v24.22.3`.

```powershell
npm install -g pnpm@11.25.0
```

```powershell
pnpm -v
```

`pnpm -v` must print `11.25.0`.

## 3. Install dependencies

```powershell
pnpm install --frozen-lockfile
```

## 4. Create the `.env` file

```powershell
Copy-Item .env.example .env
```

Open `.env` and set these values:

```dotenv
# Local PostgreSQL password, used by Docker Compose for the local database
POSTGRES_PASSWORD=<choose-a-local-password>

# Migration admin URL. The password must match POSTGRES_PASSWORD.
# URL-encode any special characters in the password.
MIGRATION_DATABASE_URL=postgresql://demandda_admin:<choose-a-local-password>@127.0.0.1:5432/demandda

# Leave blank until OIDC is configured. Sign-in stays disabled while these are empty.
DATABASE_URL=
OIDC_ISSUER=
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=
EMAIL_LOOKUP_HMAC_SECRET=
AUTH_DATABASE_URL=
APP_ORIGIN=
OIDC_ALLOW_LOCAL_HTTP=false

# Optional: only for the MinIO object-storage profile
MINIO_ROOT_USER=
MINIO_ROOT_PASSWORD=
```

`.env` is listed in `.gitignore`. Keep it out of commits.

## 5. Start PostgreSQL and Redis

Docker Desktop must be running.

```powershell
pnpm infra:up
```

Check that the containers are healthy:

```powershell
docker compose --env-file .env -f infra/compose/compose.yaml ps
```

## 6. Set up the database

```powershell
pnpm db:validate
```

```powershell
pnpm db:generate
```

```powershell
pnpm db:migrate:deploy
```

If a command reports that `MIGRATION_DATABASE_URL` is missing, set it for the current shell and run the command again:

```powershell
$env:MIGRATION_DATABASE_URL = "postgresql://demandda_admin:<choose-a-local-password>@127.0.0.1:5432/demandda"
```

Optional demo data:

```powershell
pnpm db:seed:demo
```

## 7. Start the app

```powershell
pnpm dev
```

Open these in a browser:

- Web app: http://127.0.0.1:3000
- API health: http://127.0.0.1:4000/api/v1/health

The health endpoint returns `{"status":"ok", ...}`. Sign-in shows as unavailable until the OIDC values are set. See the README section "Configure OIDC".

## 8. Run the checks

Run these from the repository root:

```powershell
pnpm format:check
```

```powershell
pnpm lint
```

```powershell
pnpm typecheck
```

```powershell
pnpm test
```

```powershell
pnpm build
```

Optional, after the database is migrated:

```powershell
pnpm test:security
```

Browser tests need Chromium first:

```powershell
pnpm --filter @demandda/web exec playwright install chromium
```

```powershell
pnpm test:e2e
```

## 9. Stop the services

Stop the dev server with `Ctrl+C`. Stop the containers without deleting data:

```powershell
docker compose --env-file .env -f infra/compose/compose.yaml down
```

## Troubleshooting

- **`docker version` hangs or fails**: Docker Desktop is not running. Start it, or run `Start-Service com.docker.service` in an administrator PowerShell.
- **Port 5432, 6379, 3000 or 4000 is in use**: stop the other program using that port, then retry.
- **Migration authentication error**: `POSTGRES_PASSWORD` must match the password inside `MIGRATION_DATABASE_URL`.
- **Sign-in is unavailable**: expected until OIDC is configured. See the README.
