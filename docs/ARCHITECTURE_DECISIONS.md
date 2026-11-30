# Architecture decisions

## ADR 001 · Independent workspace

Use pnpm workspaces, Next.js and a NestJS API with the Fastify adapter. The UI and API remain separately runnable. Workspace routes will begin after verified identity and membership are available. There is no hosted deployment or configured provider.

## ADR 002 · Staged PostgreSQL access

Use PostgreSQL 16, Prisma schema and explicit SQL. Runtime tenant tables use forced row-level security with transaction-local context and explicit grants. Runtime receives neither migration credentials nor access to global identity tables. Membership resolution and tenant creation will need narrowly scoped access before exposing workspace APIs.

## ADR 003 · Local dependency boundaries

Compose services bind to loopback. App liveness verifies that the HTTP process responds. Readiness stays unavailable until the workspace dependencies and access path exist. There is no production infrastructure decision yet.

## ADR 004 · Development object storage

Keep the S3-compatible boundary and place MinIO in an optional local Compose profile. The former public Docker Hub image resolved to HTTP 404 during verification. Use a local, pinned source-built image when developing object-storage features. Production provider selection remains open. [MinIO distribution guidance](https://github.com/minio/minio#source-only-distribution)

## ADR 005 · OIDC and PostgreSQL identity sessions

Use openid-client for discovery, authorization code and signed ID token validation. Persist a short-lived, single-use authorization attempt and a revocable hashed session in PostgreSQL. Keep the identity and workspace-guard database roles separate. The web app proxies browser authentication requests to the API so cookies remain same-origin.

The test issuer is a separate signed fixture process. Production issuer selection and MFA verification require the authorized identity provider.
