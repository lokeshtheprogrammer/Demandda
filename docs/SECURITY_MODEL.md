# Security model

Local infrastructure binds to loopback. No workspace routes accept client-provided tenant context. Database tenant context is defense in depth and must be derived server-side from verified identity and active membership. The scoped runtime role carries no login, is denied access to identity and tenant roots, and has no mutation grant on memberships or existing audit records. Attach a separately provisioned login only after the request authorization path is ready.

The build contacts the configured identity provider only when OIDC is enabled. No commercial provider or outreach integration is active.

## OIDC and workspace boundaries

Authorization uses PKCE with a single-use state, nonce and browser binding. ID tokens are signature-checked with the configured issuer's keys. The API persists only hashed session credentials and derives workspace authority from the active identity session. Session cookies are Secure, HttpOnly, SameSite=Lax, and scoped to the application host. Sign-out revokes the local session. The provider may retain its own sign-in session.

Mutating browser requests require the configured Origin and a session-bound CSRF token. The current rate window keys on the transport peer for login and callback. Behind the web proxy, this produces a shared budget until authenticated ingress metadata can be verified.

The API identity role has no direct access to tenant and membership tables. Workspace operations execute narrow database functions owned by a separate non-login role. They establish transaction-local identity or tenant context and send tenant-scoped audit events. Direct runtime reads, cross-tenant selection, context reset and suspended access are covered by PostgreSQL tests. Team permissions, invitation tokens and production MFA verification remain pending.

Business profile and team writes use the verified session and CSRF controls. The workspace lock serializes edits, role changes and revocations. A team administrator cannot promote another administrator, edit an owner or remove their own access. Revocation preserves audit history and immediately invalidates workspace access while preserving the user's other memberships.
