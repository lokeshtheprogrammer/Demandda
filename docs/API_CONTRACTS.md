# API contracts

| Route                   | Success or problem response             |
| ----------------------- | --------------------------------------- |
| GET /api/v1/health      | 200, process liveness with service name |
| GET /api/v1/ready       | 503, `WORKSPACE_NOT_CONFIGURED`         |
| GET /api/v1/auth/status | 200, `{"signInAvailable":false}`        |

Workspace and provider APIs have no registered routes in this build. The full OpenAPI contract remains pending.
