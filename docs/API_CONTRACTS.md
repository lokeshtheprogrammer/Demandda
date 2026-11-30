# API contracts

| Route                       | Behavior                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET /api/v1/health          | 200 process liveness with service name                                                                                                                                                                                                |
| GET /api/v1/ready           | 503 `WORKSPACE_NOT_CONFIGURED` until product dependencies are ready                                                                                                                                                                   |
| GET /api/v1/auth/status     | 200 reports whether an OIDC configuration is present                                                                                                                                                                                  |
| GET /api/v1/auth/login      | Starts authorization code with PKCE and redirects to the configured provider                                                                                                                                                          |
| GET /api/v1/auth/callback   | Consumes the browser-bound attempt, validates the ID token and redirects to `/app` on success                                                                                                                                         |
| GET /api/v1/auth/session    | Returns the active account ID and its session-bound CSRF token, or 401                                                                                                                                                                |
| POST /api/v1/auth/logout    | Requires matching Origin and CSRF header. Revokes the current session and clears its cookie.                                                                                                                                          |
| GET /api/v1/workspaces      | Returns active memberships with role and workspace status. An empty list is valid.                                                                                                                                                    |
| GET /api/v1/workspaces/{id} | Returns the authorized active workspace, 404 for foreign or missing IDs, or 409 for a suspended authorized workspace                                                                                                                  |
| POST /api/v1/workspaces     | Creates a workspace with an active owner and audit event in one transaction. Requires an active session, matching Origin and CSRF header. Returns 201 with the workspace ID, 422 for invalid details, or 409 for a duplicate address. |

Workspace creation accepts `name`, `slug`, `timezone`, `locale` and `currency`. The server determines tenant ID, owner identity, role and audit actor. Team and workspace administration APIs are pending.

The web app proxies browser sign-in, callback, logout and workspace creation on the same origin. The server reads the session for protected pages. The full OpenAPI contract remains pending.
