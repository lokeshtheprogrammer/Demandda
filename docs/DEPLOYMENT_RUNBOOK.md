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

## Feature flags

P1/S7 and P2/S8 flags stay OFF. Do not enable them until their gates are documented as passed.
