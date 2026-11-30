# Known limitations

- OIDC and workspace creation, listing and selection are implemented. The production identity provider, team invitations and ownership transfer, complete workspace shell, worker and discovery remain pending. Business profiles can be entered manually. Website URLs are stored without fetching or ingestion.
- PostgreSQL 16 migrations and SQL checks ran in a disposable native cluster. Docker is unavailable on the current Windows host, so local Compose startup is unverified. The hosted Compose application smoke check passed on the first continuation revision. See the test report for the exact commit and run. The optional MinIO profile requires a locally supplied image.
- NRITAX.AI is designated as the first integration. Its live activation requires the approved endpoint contract and credentials.
- Production deployment and commercial activation remain gated.
