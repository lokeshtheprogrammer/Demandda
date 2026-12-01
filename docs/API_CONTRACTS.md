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

## Team and business profile

- `GET /api/v1/workspaces/{id}/members` lists active members for owners and administrators.
- `PATCH /api/v1/workspaces/{id}/members/{memberId}` accepts a role and membership version. `DELETE` accepts the membership version. Removal revokes access to this workspace. Owner records are protected, and administrators cannot manage or grant administrator status.
- `GET /api/v1/workspaces/{id}/twin/profile` returns the persisted profile or `data: null` for a valid workspace with no profile.
- `PUT /api/v1/workspaces/{id}/twin/profile` accepts an owner or administrator's industry, optional website, description, region and restriction lists, and expected version as a decimal string. Version `0` creates a profile. Edits use the last returned version.

Mutations require the active session, matching Origin and CSRF token. A stale edit returns 409. Successful writes create tenant-scoped audit events. A website URL is stored without network access.

- `GET /api/v1/workspaces/{id}/twin/offerings` lists up to 100 active catalog entries for an authorized workspace member.
- `POST /api/v1/workspaces/{id}/twin/offerings` allows owners and administrators to add an offering with a SKU, category, unit, currency, optional price range and optional minimum order quantity. Prices enter as decimal strings and return as integer micro-unit strings. Blank price bounds stay unknown. A repeated SKU returns 409.

- `PATCH /api/v1/workspaces/{id}/twin/offerings/{offeringId}` updates an active offering for an owner or administrator. It accepts the offering fields and its expected version. The SKU identifies the offering and stays fixed.
- `DELETE /api/v1/workspaces/{id}/twin/offerings/{offeringId}` accepts the expected version and archives the offering and its Twin entity. Both operations are audited. A stale version returns 409.

- `GET /api/v1/workspaces/{id}/twin/offerings/{offeringId}/capacity` returns the active offering and its linked capacity windows.
- `POST` on the same route declares a window as `from`, `until` and `available`. Dates are UTC midnight, the end date is exclusive, and the optional quantity is an exact decimal string. A blank quantity is unknown. The operation requires an owner or administrator, a matching Origin and CSRF token, and returns 409 for overlap.
- Offering unit changes return 409 once linked capacity exists. Archived offerings cannot receive new declarations.

- `DELETE /api/v1/workspaces/{id}/twin/offerings/{offeringId}/capacity/{windowId}` withdraws an unverified declaration with zero reserved quantity. It requires owner/admin authority and CSRF validation. Withdrawal keeps the historical row, records an audit event, and lets the owner redeclare the same window under a new revision.
