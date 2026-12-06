# Demandda test report

## S1 secure tenancy verification

Hosted Foundation run [47049351731](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47049351731) passed on main commit `3f776ca`, with the `checks` and `compose` jobs both green. The checks job ran `pnpm format:check`, `pnpm lint`, `pnpm db:validate`, `pnpm db:generate`, `pnpm db:migrate:deploy` on a fresh PostgreSQL 16.16 service, `pnpm test:security`, the OIDC integration suite (`apps/api/test/oidc.integration.mjs`), `prisma migrate diff --exit-code` for schema drift, `pnpm typecheck`, `pnpm test`, `pnpm build`, the public Chromium E2E suite and the authenticated browser journey.

The OIDC suite now asserts the invitation behavior that S1 requires: issuing an invitation, rejecting an accept for a different verified email, accepting a matching invitation, rejecting replay of the accepted token, rejecting an expired pending invitation, and revoking. It also asserts recent-auth denial for ownership transfer, last-owner protection, suspension handling, the initial settings body, and that access is removed after revocation.

Commits that were needed to reach green, in order:

| Commit    | Run                                                                                     | Result                                                                                                                                                                                                                        |
| --------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1d35869` | [46869463286](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/46869463286) | Failed at the settings route: membership was hidden by RLS (404).                                                                                                                                                             |
| `c356f65` | —                                                                                       | Set `app.workspace_user_id` before the settings membership lookup.                                                                                                                                                            |
| `0b87353` | [47040991997](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47040991997) | Failed at `format:check` on the new domain test file.                                                                                                                                                                         |
| `f9b8eb4` | [47042648060](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47042648060) | Formatting fixed. OIDC failed: invitation accept returned 503.                                                                                                                                                                |
| `076dc37` | [47043453067](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47043453067) | Sanitized accept diagnostics exposed SQLSTATE `42501` on `user_account`.                                                                                                                                                      |
| `421ecf2` | [47043933290](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47043933290) | Added the column grant. OIDC then returned 422 for a valid invitation: the invitation routes used an unset env secret for the email HMAC.                                                                                     |
| `a97829c` | [47046856854](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47046856854) | Fixed the HMAC key, the accept insert policy, the deferred owner-constraint context, and the Prisma drift. OIDC and all checks passed; the browser journey failed at sign-in because the fixture token had no verified email. |
| `c3d6974` | [47047538401](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47047538401) | Added the fixture email claims (with a duplicate pair that was removed later). Sign-in passed; the settings page crashed for a workspace without a settings row.                                                              |
| `e85ee69` | [47048722152](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47048722152) | Settings defaults returned for a workspace without a row. All checks passed.                                                                                                                                                  |
| `3f776ca` | [47049351731](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47049351731) | Added invitation replay and expiry assertions. All checks passed.                                                                                                                                                             |

Local reproduction before pushing used a native PostgreSQL 16 cluster on Windows with the CI credentials, Node v26.13.0 (the pinned Node is 24.22.x, which only produces a pnpm engine warning) and pnpm 11.25.0. Each fix was rerun on a freshly dropped database: all migrations, `test:security`, `oidc-test-role.sql`, the OIDC integration suite, `prisma migrate diff --exit-code` (exit 0), and the authenticated Playwright journey (1 passed). The public E2E suite and Compose were verified in hosted CI only.

Known gaps: the production OIDC check requires live identity credentials and redirect registration; invitation expiry is asserted for pending invitations but not for the scheduled `EXPIRED` status.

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

## S2 Slice 1 economics verification

Hosted CI passed at `ef288fc` (run `47052704948`): format, lint, database validation and generation, migration deploy, security SQL, the OIDC integration suite, the Prisma drift check, typecheck, unit tests, build, public E2E, the authenticated browser journey and the Compose smoke test.

| Evidence                                         | Coverage                                                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/security/tenant-boundary.sql`             | Economics record, overlap rejection, fractional-money and out-of-range basis-point rejection, missing audit request id, supersede, tenant isolation of list and snapshots, and audit and snapshot row counts. |
| `apps/api/test/oidc.integration.mjs`             | Unauthenticated 401, CSRF 403, invalid body 422, record 201 with a 64-character hash, overlap 409, list and snapshot reads, audit action counts, and revoked-member 404.                                      |
| `apps/web/test/authenticated/workspaces.spec.ts` | Record through the browser, exact micro-unit display, snapshot entry, and visible overlap alert.                                                                                                              |

Known gap: the API does not import `packages/domain`, so the economics rules are enforced in SQL and in the route's shape checks rather than through the shared TypeScript validator.

## S2 knowledge base verification

Hosted CI passed at `9509963` (run `47058953523`).

| Evidence                                         | Coverage                                                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/security/tenant-boundary.sql`             | Duplicate base and document rejection, unknown base, short query rejection, chunk count against stored rows, tenant B search isolation, and knowledge audit counts.        |
| `apps/api/test/oidc.integration.mjs`             | Unauthenticated 401, empty list, CSRF 403, duplicate 409, unknown base 404, multi-passage ingest, search 200, invalid operation 422, revoked-member 404, and audit counts. |
| `apps/web/test/authenticated/workspaces.spec.ts` | Create base, ingest document, and search result through the browser.                                                                                                       |

Known limits: chunking is fixed-width (800 characters), search uses the `simple` configuration without stemming, and vector retrieval is deferred.

## S2 onboarding and domain wiring verification

Hosted CI passed at `295d3eb` (run `47062256367`), after a CI fix that builds `@demandda/domain` before the OIDC API build (run `47061616344` had failed on that module resolution).

| Evidence                                         | Coverage                                                                                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/security/tenant-boundary.sql`             | Fresh workspace starts at step 0 with five steps; advance without data is rejected; advance without audit request id is rejected; non-member workspace is not found. |
| `apps/api/test/oidc.integration.mjs`             | Stored step is capped by data and reported as satisfied; forged CSRF 403; valid advance to step 4 with one audit row; revoked member 404.                            |
| `apps/web/test/authenticated/workspaces.spec.ts` | Wizard shows zero of five, confirms step 1 through the UI, and shows one of five.                                                                                    |
| `packages/domain` via `apps/api`                 | Economics route rejects domain-invalid versions (currency, negative money, margin range, window order) before SQL runs.                                              |

Known gap: the settings endpoint can still write `onboarding_step`; the wizard ignores any value the data does not support, but the stored value itself is not yet restricted.

## S2 storage verification

Hosted CI passed at `d5f5e8b` (run `47066538818`): format, lint, database validation and generation, migration deploy, security SQL, the OIDC integration suite, the Prisma drift check, typecheck, unit tests, build, public E2E, the authenticated browser journey, and the Compose smoke test.

| Evidence                                         | Coverage                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/security/tenant-boundary.sql`             | Disallowed content type, oversize and unknown kind rejection; hash mismatch quarantine; READY transition; double-complete conflict; READY-only and hash-matched document linking; delete refused while linked; cross-tenant list and delete isolation; storage audit counts; settings `onboardingStep` rejection. |
| `apps/api/test/storage-sigv4.test.mjs`           | SigV4 signing key and presigned GET match the AWS documented vectors; PUT differs; path-style encoding; secret never in URL; expiry and key validation; environment loading.                                                                                                                                      |
| `apps/api/test/oidc.integration.mjs`             | Settings `onboardingStep` write 403; storage list 200; cross-origin write 403; write without S3 503 `STORAGE_NOT_CONFIGURED`; wizard advances from stored step 0 to 1.                                                                                                                                            |
| `apps/web/test/authenticated/workspaces.spec.ts` | Storage page reachable from the workspace; upload is refused with `STORAGE_NOT_CONFIGURED` and no file is listed.                                                                                                                                                                                                 |

Not verified: a live S3 or MinIO round trip (CI has no object-store service), browser PUT CORS against a real bucket, and enforcement of the byte size at PUT time (oversize objects are quarantined at verification, not rejected at upload).

## S3 demand intelligence verification

Hosted CI passed at `c90bbb4` (run [47072781970](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47072781970)): the `checks` and `compose` jobs both succeeded.

| Evidence                                         | Coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/security/tenant-boundary.sql`             | Signal create and revise, `REVISION_CONFLICT`, default scoring version 0, score bounds (out-of-range and non-integer inputs rejected), infeasible match without a score, valid match, `MATCH_EXISTS` and `DISCOVER_EXISTS` duplicates, invalid decision action, REJECT decision recorded, cross-tenant decision and list and context isolation, scoring version 1 with bad sums rejected, `SCORING_CONFIG_STALE`, append-only revision and decision rejection (`insufficient_privilege`), and CHECK constraint enforcement on `fit_score`. |
| `apps/api/test/oidc.integration.mjs`             | Unauthenticated 401, empty signal list, forged CSRF 403, `create_signal` 201, offering create and `create_match` 201 with a FEASIBLE status and integer fit score, duplicate match 409, list reflects the stored score, DEFER decision 201, revoked member 404 on GET and POST, and audit rows for signal, match and decision.                                                                                                                                                                                                             |
| `packages/domain` tests                          | Default weights reproduce the original score; tenant weights (10000/0/0 and 0/10000/0) produce the expected score; negative weights and sums other than 10000 throw; infeasible targets return null.                                                                                                                                                                                                                                                                                                                                       |
| `apps/web/test/authenticated/workspaces.spec.ts` | Create an offering, create a signal, score the match (`NN/100 fit` and Unknown economics), open the detail drawer, move between tabs with the arrow keys, record a Reject decision with a reason, close with Escape, confirm no horizontal scroll at 360px, and run axe on the discover page with no violations.                                                                                                                                                                                                                           |

Local gates were run on the final tree before the push: format, lint, `db:validate`, `db:generate`, `db:migrate:deploy`, the Prisma drift check (no difference), `test:security`, the domain build, the API build, the OIDC suite, typecheck, unit tests, the web build, `test:e2e` and the authenticated Playwright journey. The `oidc-role.sql` bootstrap was not rerun because the role already existed locally.

Known limits: the signal-revision and scoring-config UIs are not built; a match's score is a snapshot taken when the match is created; capability targets use only the `isActive` requirement; capacity-window gating is not implemented; `pnpm audit` ran in CI only.

## S4 AI employee data layer verification

Hosted CI passed at `24facd5` (run [47074984538](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47074984538)): all checks and the compose smoke test succeeded.

| Evidence                             | Coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/security/tenant-boundary.sql` | Short goal title rejected; admission refused without a budget policy; oversized budget rejected; disabled tool refused; unregistered tool refused; reservation of 400000 admitted, 700000 refused, exact remainder admitted, exhausted budget refused; threshold alerts at 80/95/100%; stale fence rejected on start and finish; reconciliation releases 150000 and 600000 exactly once; terminal runs cannot finish again; actual cost above the reservation rejected; goals with active runs not archivable; archived goals refuse admission and re-enabled schedules; unsupported cadence and past start rejected; cross-tenant list and admission isolated; budget ledger and alerts append-only; table check on actual cost; audit trail counts and no tenant B leakage. |

Known limits: the monthly boundary is the UTC month of the statement time and is not tested at a month rollover; `admitRun` runs in SQL, not yet through `@demandda/domain` in the API; no worker, SSE or UI tests yet.

## S4 AI employee API verification

Hosted CI passed at `9816612` (run [47078008371](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47078008371)): all checks, the OIDC suite, the authenticated browser journey and the compose smoke test succeeded.

Local gates at the same commit: format check, lint, `db:validate`, `db:generate`, `db:migrate:deploy` (no pending), domain build, `test:security`, `prisma migrate diff` (no drift), typecheck, unit tests (10 passing), production build, public Playwright e2e (3 passing), authenticated Playwright journey (1 passing) and the OIDC integration suite (1 passing, covering the S4 block).

| Evidence                               | Coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/oidc.integration.mjs` (S4 block) | Unauthenticated GET 401; forged CSRF 403; unknown operation 422; goal creation; admission fails closed without a budget policy (409); disabled tool refused (403); over-budget request recorded as a `BUDGET_EXCEEDED` run (409); malformed cost and step values 422; admitted run is QUEUED with 400000 reserved; stale fence rejected (409); start and finish with fence 1 settle to 250000 with 150000 released; schedule create and pause; revoked member 404 on read and write; `ai.*` audit counts exact. |

Known limits: the API refuses tool-disabled requests in `@demandda/domain` before SQL and budget refusals are re-decided by the guarded SQL under the tenant lock, so a race cannot overspend; no concurrent-reservation test yet. The monthly boundary is the UTC month of the statement time and is not tested at a month rollover. No `apps/worker`, SSE or UI tests yet, so S4 remains IN_PROGRESS.

## S4 worker, stream and workspace verification

Hosted CI passed at `15d84dc` (run [47080370829](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47080370829)) for `apps/worker`, and at `7f5f371` (run [47083034089](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47083034089)) for the stream, proxies and workspace page.

| Evidence                                 | Coverage                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/worker/test/worker.test.mjs`       | Seven queues with fixed concurrency and dead-letter keys; invalid tenant, run, fence and occurrence payloads are unrecoverable; only the current fence holder may act, and only while RUNNING; lease lookup failure propagates; UTC occurrences anchored to the schedule; misfires collapse to the latest occurrence; weekly step; unknown cadence rejected; terminal failure rules. |
| `apps/worker/test/runtime.test.mjs` (CI) | Real Redis 8.2.5: a tenant job runs, a stale-fence job is a no-op, a malformed payload is dead-lettered with its reason.                                                                                                                                                                                                                                                             |
| `test/oidc.integration.mjs` (stream)     | Unauthenticated stream 401; cross-site Origin 403; revoked member 404; bounds 0 and 21 rejected 422; a bounded stream emits a `snapshot` with budget and runs, then `end` with `bounded`.                                                                                                                                                                                            |
| `test/authenticated/workspaces.spec.ts`  | AI employee journey: goal created; run before budget refused with the stated reason; budget saved; tool enabled; run queued with 400,000 reserved; run over budget refused and recorded; live status connected; page title says AI employee with the Demandda suffix; axe and 360px width checks. The discover step now waits for its title before axe.                              |

Known limits: the worker's handlers do not yet write to the database and no Postgres lease store is wired, so a run-bearing job fails closed in production; live updates are polled every two seconds and are not event-pushed; the chat and task streams are not built; the stream is not exercised for live changes in a browser test, only its snapshot and boundaries.

The S3 continuation below supersedes the earlier statement that no capacity-window gate exists. Persisted demand windows are verified in the S3 windows section below; re-scoring after changed inputs remains pending.

## S5 and S6 verification

Each passing commit is the first one that passed hosted CI for that slice after the failures listed. Failed runs remain in the history.

| Slice                          | Passing commit | Passing run   | Earlier failed commit                                                       |
| ------------------------------ | -------------- | ------------- | --------------------------------------------------------------------------- |
| S5 engagement                  | `565cb11`      | `47092778261` | none                                                                        |
| S6 commercial analytics domain | `c510fe7`      | `47093705508` | none                                                                        |
| S6 DataRequest                 | `594bf89`      | `47097385505` | `017aae8` (permission denied reading data_request directly)                 |
| S6 analytics API and UI        | `4dcc860`      | `47099928121` | `85165a6` (reviewer identity rolled back by an earlier savepoint)           |
| S6 demo workspaces             | `c712b81`      | `47102408365` | `b0e1275` (duplicate identifier in the OIDC suite)                          |
| S6 six-width QA and drill      | `a32b90f`      | `47104571550` | `6c53cf6` (apt package not found), `61e7379` (client newer than the server) |

Evidence by area:

- Engagement: OIDC suite (401, forged CSRF 403, invalid operation 422, lead and draft creation, dispatch gated 409) and security SQL for the pipeline, consent gating, separation of duties, approval gate, connector verification, kill switch, outbox claims, backoff, unknown outcomes and reconciliation.
- Data requests: security SQL covers a forged session, reviewer refusal, cross-tenant refusal, export, duplicate deletion refusal, cooling-off refusal, cancel, direct table access refusal for the identity role, execution after the cooling-off period, and five privacy audit rows. OIDC suite covers 401, forged CSRF 403, invalid request 422, export 200, scheduling 201, duplicate 409, early execution 409 and cancel 200.
- Commercial analytics: 12 domain unit tests cover known and unknown sources in exact micro-units, the currency filter, reconciliation state and formula-safe CSV. Security SQL refuses forged sessions and cross-tenant reads and checks that no personal field is returned. OIDC suite covers 401, invalid currency 422, the JSON summary and CSV headers.
- Demo workspaces: the seed runs in CI and is idempotent. The OIDC suite asserts demo_mode false for a real workspace. The banner is asserted in the authenticated Playwright journey (`workspaces.spec.ts`), which passed in hosted CI at `f0c52f8` (run `47607390323`).
- Responsive and accessibility: the authenticated E2E checks the pages its journey visits at 360, 390, 768, 1024, 1440 and 1920 px, with no horizontal page scroll and no axe violations tagged wcag2a, wcag2aa, wcag21aa or wcag22aa.
- Backup and restore: see the runbook for the observed drill values.

Local gates were run for the code: format check, lint, db:validate, db:generate, typecheck, build and unit tests. The security SQL and OIDC suite need PostgreSQL and ran only in CI.

Known limits: no pilot evidence is collected; the outbox worker loop is not run against a live database in CI; the six-width check covers only the pages in the E2E journey. The demo banner is browser-tested in the authenticated journey (run `47607390323` at `f0c52f8`).

## S2 T-13 website ingestion continuation

`apps/worker/test/safe-fetch.test.mjs` covers internal/private address rejection, DNS rebinding defenses, unsafe redirects, redirect limits, response-size limits, content encoding and timeout behavior. The API integration test exercises a reserved `.invalid` profile URL and expects an honest `FAILED` ingestion state. Website content is bounded, active HTML elements are removed, and persistence uses the guarded tenant knowledge functions. Hosted CI run `47171746767` passed PostgreSQL 16 migration deploy, security SQL, OIDC integration, Prisma drift check, unit tests, build, E2E, authenticated browser journey and Compose smoke. The migration installs pgvector, adds `vector(384)` embeddings and a cosine HNSW index, and hybrid search combines vector and lexical rankings.

Local checks run for this increment: `pnpm format:check`, `pnpm lint`, `pnpm db:validate`, `pnpm db:generate`, `pnpm typecheck`, `pnpm test`, and `pnpm build` passed. One Redis integration test was skipped locally because `DEMANDDA_TEST_REDIS_URL` was unset. PostgreSQL-dependent checks and authenticated Playwright passed in hosted CI run `47171746767`; Docker and PostgreSQL URLs remain unavailable locally.

## S3 capacity gate continuation

The API obtains a tenant-scoped capacity quote when a match request includes units and a complete UTC window. It carries the capacity requirement into deterministic feasibility, and the UI receives the capacity state. Hosted CI run `47171746767` passed the OIDC integration assertion for `NO_CAPACITY -> UNKNOWN` and verified that no fit score is fabricated; the authenticated browser journey and full tenant-security SQL also passed. Local API typecheck passed. Automatic re-scoring when signal or Twin inputs change remains unimplemented.

## Hybrid migration and security regression

Run `47170135650` failed because the wrapper expression lost pgvector's dimension typmod (`column does not have dimensions`), so migration deployment aborted and the subsequent security test was skipped. Commit `fd080d5` restored an explicit `vector(384)` cast at the indexed and ordered expressions. Hosted run `47171746767` passed `db:migrate:deploy`, `test:security`, and `prisma migrate diff --exit-code`, confirming both the HNSW index and Prisma schema remain consistent.

## S3 demand windows and capability links verification

Hosted CI run `47284698020` passed at `89afab2`. The first push (`cb6d5d8`, run `47280663526`) was green for the S2 code but its Prisma drift check failed on the new `opportunity_score_revision` table, which had no model; `89afab2` added the model and the run passed.

Covered: persisted requested units and a UTC window on each match, with check constraints for positive units, `window_end` after `window_start`, and a span of at most 366 days; a `capacity_state` recorded per match; capability-to-offering links with a partial unique index on active links; append-only `opportunity_score_revision` history protected by triggers; `link_capability`, `unlink_capability` and `record_rescore` operations, each writing audit rows. The security SQL block `discover_window_check`, the OIDC block and the authenticated Playwright test (the "Capability capacity links" heading) all passed in that run.

Not built or not verified: automatic re-scoring from Twin, offering, fact, capacity or economics changes. Staleness is computed on read for `SIGNAL_REVISED`, `SCORING_CONFIG_CHANGED`, `EVIDENCE_CHANGED` and `TARGET_CHANGED`. `CAPACITY_CHANGED` is never produced. Matches scored before revision history existed have no basis and are never reported stale. The partial unique index is not represented in Prisma.

## S4 T-23 webhook hash-conflict verification

A connector event ID reused with a different payload is refused as `EVENT_HASH_CONFLICT` (409) and recorded as the `connector.webhook_hash_conflict` audit alert. An identical redelivery is still refused as `REPLAYED`. The OIDC suite also covers a forged signature (401 `BAD_SIGNATURE`), a stale timestamp (401 `STALE_TIMESTAMP`), and a disabled connector binding (403 `ACCOUNT_MISMATCH`).

Hosted CI run `47606964832` at `f88ee1c` failed in `pnpm test:security`: the guard role had no audit insert policy for the new alert action. Migration `20261213000300_connector_webhook_alert_policy` added one narrow policy, and run `47607390323` passed at `f0c52f8`.

Not verified: provider-specific delivery and reconciliation, so T-23 stays IN_PROGRESS.

## P0 slices S2 to S4 completion

Commits on main and their hosted Foundation runs, in order:

| Commit    | Run                                                                                     | Result                                                                                                                        |
| --------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `889ff32` | [47614804222](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47614804222) | S2 multi-resource capacity links, quotes and reservations. Green.                                                             |
| `b3c8b28` | [47615555272](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47615555272) | S3 stale reasons for capacity, economics and facts. Green.                                                                    |
| `41e8877` | [47617809348](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47617809348) | S4 worker execution. Failed at `test:security`: a SET-clause function dropped the tenant setting after its gate.              |
| `53bd507` | [47618100390](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47618100390) | Re-set the tenant after each gate. Failed in OIDC: stream membership read was hidden by RLS (404).                            |
| `2d24faf` | [47618537839](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47618537839) | Scoped the task read to the signed-in user. Failed in OIDC: an `agent_task` regex assumed key order that jsonb does not keep. |
| `48234eb` | [47618869213](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47618869213) | Matched task fields independently. Green.                                                                                     |
| `38b9ac4` | [47619226914](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47619226914) | Status matrix formatted. Green.                                                                                               |
| `ab19dd0` | [47620120182](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47620120182) | S3 browser staleness check, S4 task-progress browser check and live-Postgres worker check. Green.                             |
| `82cccd2` | [47620437230](https://github.com/lokeshtheprogrammer/Demandda/actions/runs/47620437230) | Status matrix for S3 and S4. Green.                                                                                           |

What the green runs cover:

- Tenant-boundary SQL for multi-resource capacity, schedule occurrences, agent start and settlement, the stranded-run reconciler and task progress for the signed-in user.
- OIDC integration for the capacity routes and the AI stream, including `agent_task` events and cross-tenant refusal.
- Worker unit tests for the agent handler (zero-tool success, tool-bearing failure, fenced-out start and refused settlement) and the reconciler.
- The worker's lease store, tenant gate, stranded-run read and due-schedule read against live Postgres as the engagement worker role. The test skips locally without a database and ran in CI.
- The authenticated browser journey: the discover card shows "the economics changed" after a new economics version, and "Re-score all stale" clears it; the assistant page shows the empty task-progress state.

Known gaps for these slices are in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md): re-scoring is user-triggered, zero-tool runs are the only runs that succeed, and the scheduler loop has not run end to end against live Redis and Postgres.

## Production readiness check (local host, unverified against production)

Run on the local Windows host with Node 26.13.0 and pnpm 11.25.0. Docker and PostgreSQL are unavailable here, so the database and container gates were not run.

- Passed: `pnpm format:check`, `pnpm lint`, `pnpm db:validate`, `pnpm db:generate`, `pnpm typecheck`, `pnpm test`, `pnpm build` (exit 0).
- Not run here: `pnpm db:migrate:deploy`, `pnpm test:security`, the OIDC integration suite, `scripts/backup-restore-drill.sh`, `infra/compose/smoke.sh`. These run in hosted CI and need a disposable PostgreSQL 16 with pgvector and Docker.
- Added: a `worker` Dockerfile target that runs `apps/worker/dist/main.js`. It is not built by CI or Compose yet.
- Production credentials, OIDC registration, the S3 bucket, NRITAX.AI and the pilot gates were not verified. See the cutover checklist in `docs/DEPLOYMENT_RUNBOOK.md`.
