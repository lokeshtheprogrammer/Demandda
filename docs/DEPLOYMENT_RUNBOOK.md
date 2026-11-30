# Deployment runbook

Local development and disposable CI only. The application's root README documents startup and OIDC configuration. Keep migration and API database credentials separate.

## Container verification

Run `bash infra/compose/smoke.sh` on a Linux Docker host with the expected loopback ports available. The script creates and removes its own test project named `demandda-ci`, including its volumes. It validates Compose configuration, builds and starts containers, applies the migrations, checks Redis and application health, and checks persisted test records after a restart. Its Postgres and Redis fixture data must remain disposable.

For a persistent local workspace, use the README commands. To stop without deleting volumes, run `docker compose --env-file .env -f infra/compose/compose.yaml --profile application down`.

Liveness reports process health. The existing readiness response stays at 503 while release dependencies are incomplete. Hosted CI does not authenticate against the production identity provider.

Production operational ownership, restore verification and rollout approval remain pending.
