# Demandda test report

## Business facts and domain safety contracts

Hosted Foundation checks passed on main commit `73499b462abb011fa0b37b1d93adc7152b7e4475`. The run executed `pnpm format:check`, `pnpm lint`, `pnpm db:validate`, `pnpm db:generate`, `pnpm db:migrate:deploy`, `pnpm test:security`, Prisma schema drift detection, `pnpm typecheck`, `pnpm test`, `pnpm build`, the public E2E suite, and the authenticated browser journey. The Compose smoke job also passed. This verifies the Business Facts record/supersede API/UI path, its tenant-boundary assertions, and the packages/domain matching, bounded-run, SHA-256 engagement-envelope, and bigint economics tests. [CI run](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46839674886)

## Stage S0 and initial S1

Executed on Windows using Node.js 24.22.3, pnpm 11.25.0 and a disposable native PostgreSQL 16.16 cluster.

| Command                                            | Result                                                                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                   | Passed                                                                                                                                                                                                        |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck` | Passed                                                                                                                                                                                                        |
| `pnpm dev`                                         | Passed. Local web, API liveness and API-backed login responded on their documented ports.                                                                                                                     |
| `pnpm build`                                       | Passed for the API and web apps                                                                                                                                                                               |
| `pnpm test`                                        | One API test passed. Verified liveness, readiness problem response, generated request ID, sign-in availability and unregistered workspace route.                                                              |
| `pnpm test:e2e`                                    | Two Chromium tests passed. Verified keyboard navigation, API-backed login status, axe checks on both implemented pages and layout at 360, 390, 768, 1024, 1440 and 1920 px.                                   |
| `pnpm db:validate`, `pnpm db:generate`             | Passed                                                                                                                                                                                                        |
| `pnpm db:migrate:deploy`                           | Upgraded the baseline-and-audit database with the owner migration. Applied all three migrations on a separate fresh database.                                                                                 |
| `pnpm test:security`                               | Passed on PostgreSQL. Verified absent and switched tenant context, rollback reset, cross-tenant FK, scoped audit insertion, append-only audit protection, last-owner rejection and atomic ownership transfer. |
| Prisma schema diff                                 | No difference between the migrated database and the Prisma model. Custom SQL protections were exercised separately.                                                                                           |
| `pnpm audit`                                       | Passed with no known vulnerabilities reported after patching the Prisma tooling's transitive `effect` dependency. Initial finding was GHSA-7589-6fvf-x4pw.                                                    |

[Desktop screenshot](evidence/landing-1440.png) · [Mobile screenshot](evidence/landing-390.png)

Docker Compose startup, hosted CI, actual OIDC, authenticated workspace E2E, pooled connections, connector operations, performance and backup/restore have no verification evidence yet. P0 release gates remain open.

## S0 and S1 continuation

The earlier main branch baseline at `19d7d84b69967c4d9f8b94f55d13b1aee198a9eb` passed hosted Foundation checks. The local Windows host still has no Docker Engine or Compose command. [Baseline CI run](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46479180480)

The continuation passed a frozen installation, dependency audit, lint, type checking, Prisma validation and generation, web and API builds, one foundation API test, and three Chromium public-route tests. A disposable PostgreSQL 16.16 cluster applied all five migrations with no Prisma drift. The signed-issuer integration test passed signature, issuer, audience, nonce and token-expiration checks, state replay, session rotation and revocation, CSRF, unauthorized cross-tenant workspace access, restricted database grants, pooled context reset and suspension handling. The SQL tenant-boundary suite also passed.

Hosted checks and Compose both passed at `1d7cb50fef960640f362896cac12de225a1c96da`. The Compose job built and started the web/API containers, migrated the database, verified Redis connectivity and web-to-API health, stopped and restarted the services, and confirmed PostgreSQL and Redis fixture persistence. One authenticated Chromium test verified signed test-provider login, workspace creation and switching, sign-out, and responsive layout. [Continuation CI run](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46485873587)

The follow-up authenticated browser suite checks mobile navigation height and light, dark and system theme behavior. Its desktop and mobile screenshots are uploaded as the workspace-screenshots workflow artifact.

A startup configuration review found that malformed URL input could appear in a native URL parsing exception. Configuration now fails with sanitized messages. The API suite includes two tests, one covering startup health and one covering fail-closed configuration with no credential disclosure.

S0 and S1 remain open for the full stage acceptance criteria. MinIO startup, production OIDC and team administration remain unverified or unimplemented as recorded in the stage status.

## S0 completion

Hosted CI passed at `615c375796f872d86dcb015bb46eec5642ecc107`. The public-route Chromium suite passed after an AA contrast correction. The Compose job built the pinned MinIO source revision, started it with private credentials, wrote and read a signed S3 object, restarted Compose, then verified that object persisted. [S0 completion CI](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46570059673)

## Main integration and workspace continuation

PR #1 was integrated at `fe5c542f9ce378a551d9355ac9e58e7acab7bdf7`. Both the standard checks and the hosted Docker Compose job passed on main. [Integration run](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46489059376)

The next test revision adds business profile persistence, stale-write rejection, team role changes and revocation, role escalation denial, and immediate loss of access after revocation to the signed OIDC/PostgreSQL suite. The authenticated browser journey covers manual profile entry, persistence after reload, and the team directory. Invitations, full onboarding, offerings and evidence ingestion remain open.

Local validation passed formatting, lint, type checks, Prisma validation, the web/API build, seven fresh PostgreSQL migrations, signed issuer and workspace integration, and the authenticated Chromium journey. The first team mutation run found an ownership trigger executing after the scoped role had exited. The team function now validates the deferred membership constraint while the scoped role and tenant context are active. The repeat integration run passed with last-owner enforcement enabled.

Both hosted checks passed for the team and profile commit `ff51aceb4fdff2b4cb8a7d132b7a78a85df1337f`. [Team and profile CI](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46490982174)

The offering revision adds the eighth migration and covers exact price conversion through the PostgreSQL API, unknown prices, duplicate tenant-local SKUs, forbidden cross-tenant reads and invalid ranges. The authenticated browser test adds catalog creation and reload persistence, and checks accessibility on the offering screen.

The offering lifecycle migration passed on a disposable PostgreSQL 16 database. The integration and Chromium tests verified edits, stale-version rejection, SKU identity protection, cross-tenant denial and archiving. Archive preserved the stored offering and marked its Twin entity archived. Prisma reported no drift.

The offering lifecycle commit `9db568d7ac1954ccd7870c3cee31ab3de7cee020` passed both hosted jobs. [Offering lifecycle CI](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46494928757)

Fresh PostgreSQL applied all ten migrations for the capacity revision. The signed-OIDC integration and authenticated Chromium test passed capacity persistence, unknown quantity, overlap rejection, tenant access, and the offering unit guard. The boundary SQL suite passed and Prisma found no schema drift. Earlier local attempts caught a SQL delimiter and a missing HTTP conflict mapping, both corrected before the passing run.

Both hosted jobs passed for the initial capacity commit `63eaf1164463e0eda414aa0b61157fb1602bd04c`. [Capacity CI](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46564283729)

The withdrawal revision passed all eleven fresh migrations locally, the signed OIDC/PostgreSQL suite, the authenticated browser journey, and the tenant-boundary SQL suite. The tests verified withdrawal, safe replacement, revision persistence, denial across tenants, and rejection when capacity has a reservation. Prisma reported no schema drift.
