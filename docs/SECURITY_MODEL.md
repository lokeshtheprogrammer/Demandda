# Security model

Local infrastructure binds to loopback. No workspace routes accept client-provided tenant context. Database tenant context is defense in depth and must be derived server-side from verified identity and active membership. The scoped runtime role carries no login, is denied access to identity and tenant roots, and has no mutation grant on memberships or existing audit records. Attach a separately provisioned login only after the request authorization path is ready.

The local build does not perform external provider calls, paid operations or outreach.
