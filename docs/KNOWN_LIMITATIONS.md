# Known limitations

- OIDC and workspace creation, listing and selection are implemented. The production identity provider, team invitations and ownership transfer, complete workspace shell, worker and discovery remain pending. Business profiles can be entered manually. Website URLs are stored without fetching or ingestion.
- PostgreSQL 16 migrations and SQL checks ran in a disposable native cluster. Docker is unavailable on the current Windows host, so local Compose startup is unverified. The hosted Compose application smoke check passed on the first continuation revision. See the test report for the exact commit and run. The optional MinIO profile requires a locally supplied image.
- NRITAX.AI is designated as the first integration. Its live activation requires the approved endpoint contract and credentials.
- Production deployment and commercial activation remain gated.
- Safe engagement: NRITAX.AI is disabled. Drafts can be approved and dispatch is queued, but nothing leaves the system until the connector is authorized (T-30), verified and enabled. The outbox worker loop is covered by unit tests only; CI does not run it against a live database. The revoke decision has no database operation yet.
- Commercial analytics measure outreach cost for dispatched drafts, not revenue. Reconciled means the outbox outcome is SENT; pending, in-flight, unknown-outcome and failed sends are unreconciled.
- DataRequest DELETE sets a 7-day cooling-off, then anonymizes lead names and attribution only. Consent, stage history, drafts and audit rows are kept as an append-only legal record and reported as retained. Filing disables automation, but running agent workers are not fenced against cancellation and have not been tested against a live worker. Cancelling does not re-enable automation.
- The demo banner renders from the workspace layout and the seed sets demo_mode, but no browser test opens a demo workspace.
- Six-width and WCAG 2.2 AA checks cover the pages the authenticated E2E journey visits, not every workspace page.
- The backup and restore drill runs in CI against a disposable database only. A production restore has not been drilled.
