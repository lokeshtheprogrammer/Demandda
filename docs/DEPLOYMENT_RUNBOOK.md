# Deployment runbook

Local development and disposable CI only. The application's root README documents startup and OIDC configuration. Keep migration and API database credentials separate.

## Container verification

Run `bash infra/compose/smoke.sh` on a Linux Docker host with the expected loopback ports available. The script creates and removes its own test project named `demandda-ci`, including its volumes. It validates Compose configuration, builds and starts containers, applies the migrations, checks Redis and application health, and checks persisted test records after a restart. Its Postgres and Redis fixture data must remain disposable.

For a persistent local workspace, use the README commands. To stop without deleting volumes, run `docker compose --env-file .env -f infra/compose/compose.yaml --profile application down`.

Liveness reports process health. The existing readiness response stays at 503 while release dependencies are incomplete. Hosted CI does not authenticate against the production identity provider.

Production operational ownership, restore verification and rollout approval remain pending.

## Backup and restore (pilot, not yet verified)

Take a logical dump of the application database with `pg_dump --format=custom`, using the migration role, and store it outside the repository. Restore into a disposable database first with `pg_restore --clean --if-exists`, then run `pnpm db:migrate:deploy` and the security SQL before pointing the application at it. Restore has not been exercised against a real backup yet; record the first drill in the test report.

## Feature flags

P1/S7 and P2/S8 flags stay OFF. Do not enable them until their gates are documented as passed.
