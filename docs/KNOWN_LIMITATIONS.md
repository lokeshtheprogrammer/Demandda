# Known limitations

- The web app exposes the landing page and API-backed sign-in availability. OIDC, authenticated workspaces, the worker and discovery are pending.
- PostgreSQL 16 migrations and SQL checks ran in a disposable native cluster. Docker is unavailable on the current Windows host, so Compose startup remains unverified. The optional MinIO profile requires a locally supplied image.
- NRITAX.AI is designated as the first integration. Its live activation requires the approved endpoint contract and credentials.
- Production deployment and commercial activation remain gated.
