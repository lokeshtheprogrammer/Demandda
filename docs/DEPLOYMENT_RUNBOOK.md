# Deployment runbook

Local environment only. Use the root README to start the web and API and verify liveness. Readiness returns HTTP 503 until authenticated workspace dependencies are implemented.

Before changing a disposable development schema, stop app processes and use migration credentials against the intended development database. Never put migration credentials into the runtime process. To stop local infrastructure while preserving data, run `docker compose --env-file .env -f infra/compose/compose.yaml down`.

Production container builds, operational ownership, restore verification, deployment and rollback approval remain pending.
