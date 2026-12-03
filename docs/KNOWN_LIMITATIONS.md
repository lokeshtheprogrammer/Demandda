# Known limitations

- OIDC and workspace creation, listing and selection are implemented. The production identity provider, team invitations and ownership transfer, complete workspace shell, worker and discovery remain pending. Business profiles can be entered manually. Website URLs are stored without fetching or ingestion.
- PostgreSQL 16 migrations and SQL checks ran in a disposable native cluster. Docker is unavailable on the current Windows host, so local Compose startup is unverified. The hosted Compose application smoke check passed on the first continuation revision. See the test report for the exact commit and run. The optional MinIO profile requires a locally supplied image.
- NRITAX.AI is designated as the first integration. Its live activation requires the approved endpoint contract and credentials.
- Production deployment and commercial activation remain gated.
- Safe engagement: NRITAX.AI is disabled by default. Drafts can be created and approved, and dispatch is queued, but nothing leaves the system until the connector is authorized (T-30), verified and enabled, and the kill switch is off. The worker runs the outbox only when its database URL is set and the connector is enabled. The revoke decision has no database operation yet; only approve and reject are implemented.
- Commercial analytics: the domain functions exist and are tested, but no analytics page or API is exposed yet. Demo data is not yet loaded; no fixture uses a real person or organization.
- DataRequest EXPORT and DELETE (with RLS, job cancellation, credential revocation and retention reporting) are not implemented.
- WCAG 2.2 AA and responsive QA at 360, 390, 768, 1024, 1440 and 1920 px have not been completed for the S6 surfaces.
