# Demand platform: implementation report

This report covers four capabilities built on the existing Business Digital Twin, discover, AI employee and engagement foundations. Each phase was tested before the next began. External set-up is listed in [external dependencies](EXTERNAL_DEPENDENCIES.md).

## Phase 1: background re-scoring

Opportunity matches are re-evaluated by the worker instead of waiting for a member to click re-score.

- **Triggers.** A tenant is due when a match goes stale (signal, offering or capability, evidence, economics, facts, capacity or scoring weights changed), when a member asks for a run, or when its last successful run is older than the scheduled interval, so ageing signals lose freshness.
- **Scheduling and debounce.** Per-workspace policy: on or off, scheduled interval (hourly to weekly), wait after a change, and matches per run. Set on the Discover page.
- **Retries, deduplication, recovery.** BullMQ retries with backoff and drops duplicate jobs by id. At most one open run per tenant is enforced by the database. Each run holds a lease and a fence token; a run whose worker died is closed as `LEASE_EXPIRED` by the next claim, and the dead worker can no longer write.
- **History that explains itself.** Every revision records who or what made it (member or system), the trigger, the change reasons and the previous score. A revision is written only when the result moved or the basis went stale. Manual re-scores are explained the same way.
- **Status.** The Discover page shows each match's last evaluation, what is waiting, recent runs, and a per-match score history ("Revision 2: 29/100 to 36/100. Why: the demand signal was revised").
- **One scoring implementation.** The scoring formulas moved from the API into `@demandda/domain/opportunity-scoring`, used by both the API and the worker.

## Phase 2: automatic demand discovery

- **Connectors.** RSS and Atom (news, company announcements), CKAN (government open data), OCDS (public procurement), mapped JSON (search APIs and licensed providers), and CSV import (authorised CRM exports).
- **Responsible collection.** A member must confirm each source may be used under its terms. The worker fetches only the configured HTTPS endpoint through the SSRF-safe fetcher, honours `robots.txt`, spaces requests per host, caps response size and items per poll, and backs off on failure (ten failures in a row switch a source off). Licensed API keys stay on the worker and are only sent to the provider's own host.
- **Structured metadata only.** Source URL, title, a short excerpt (at most 500 characters, email addresses and phone numbers removed), publication date, industry, geography, demand category, confidence and evidence. Full articles are never stored. Items are deduplicated per source.
- **Matching against the Twin.** Each discovered item is scored against every active offering and capability with the shared scoring module and keeps its top five matches.
- **Human in the loop.** The Demand sources page lists discovered demand by confidence with the evidence behind it. "Add to pipeline" creates the demand signal and the chosen matches as the member; "Dismiss" removes it from the feed.

## Phase 3: tool-using AI employee

- **Central registry.** Fifteen tools, each with a risk class (read, internal write, external effect). Every external-effect tool carries one of six approval categories: publish an offering, send outreach, financial commitment, change an external system, share confidential information, accept a contract.
- **Permission policies.** Every tool is off until an owner or admin turns it on. Runs are admitted only with enabled tools, and the worker re-checks each tool at each step.
- **Autonomous work.** Research discovered demand, analyse demand, prioritise opportunities, request a re-score, draft an offering for uncovered demand, recommend a price from recorded economics, draft a proposal, draft an outreach message and generate a report.
- **Approval workflow.** External-effect tools never act. They become approval requests bound to a SHA-256 hash of the exact payload, decided by an owner or admin (financial commitments and contracts need the owner). Approval content cannot be changed or deleted. Approving "publish offering" adds it to the catalogue through the normal offering checks. Approving outreach with a lead creates an engagement draft, which still needs a different member's review. Other categories are recorded for a person to carry out.
- **Execution log.** Every tool call is an `agent_task` with its outcome; drafts and reports are reviewable artifacts; every step is audited.
- **Dispatch.** Member-started runs are now enqueued by the worker (previously they waited until the stranded-run reconciler failed them).

## Phase 4: live outreach

- **Channels.** Email through SMTP, Google Workspace (Gmail API) or Microsoft 365 (Graph); WhatsApp through the Meta Cloud API (templates for business-initiated messages); LinkedIn as a manual queue a person works through.
- **Tenant-specific connectors.** Each workspace configures its own provider, sender, limits and a credential name; the credential itself lives only on the worker. NRITAX.AI is not hard-coded into any of this and its existing connector is unchanged.
- **Human approval for every message.** The existing engagement rules still apply: a different member approves the exact message (the envelope hash covers the channel, recipient and subject), the lead must have current consent, and the kill switch must be off. Dispatch then also checks the channel is on and verified and the recipient is not suppressed.
- **Preview and recipient verification.** The Outreach page shows each approved message before dispatch. Addresses are validated per channel, and the worker re-checks the recipient against the hash fixed at dispatch.
- **Consent, unsubscribe and suppression.** Every email carries a signed, expiring unsubscribe link and RFC 8058 one-click headers. The public page confirms with a button so link scanners cannot unsubscribe anyone. WhatsApp STOP replies and opt-out errors, unsubscribes, bounces and complaints are suppressed automatically; only an address hash is stored. Lifting a suppression needs the owner and a reason.
- **Rate limits.** Hourly and daily limits per channel are applied when the worker claims messages, so waiting messages spend no retry attempts.
- **Delivery tracking.** Sends, failures and ambiguous outcomes are recorded; an outcome that may have reached the provider is never retried automatically. WhatsApp delivered, read and failed statuses arrive through a signed, replay-protected webhook. Members record email bounces and LinkedIn manual sends.

## Test results

| Suite                                           | Result                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Domain unit tests                               | 74 passed                                                                                                                                 |
| Worker unit tests                               | 94 passed, 2 skipped (live database tests need `DEMANDDA_TEST_WORKER_DATABASE_URL`; they passed when run against the local test database) |
| API tests                                       | 19 passed                                                                                                                                 |
| Database security suites (`pnpm test:security`) | tenant-boundary, rescore-boundary, discovery-boundary, agent-tools-boundary and outreach-boundary all passed                              |
| Prisma schema drift                             | No difference                                                                                                                             |
| Format, lint, typecheck                         | Passed                                                                                                                                    |
| Production build (`pnpm build`)                 | Passed for every workspace, including the new pages                                                                                       |

Verified live in the app (local test workspace): CSV import with personal data removed, classification and Twin matching, promotion into the pipeline, a scheduled background run, an event-driven re-score after a signal revision with its explained history, an eight-tool AI employee run producing drafts and two approval requests, rejecting and approving those requests, and adding a suppression.

## Defects found in existing code and fixed

- Revising a signal from the Discover page always failed: the form did not send the observed date the database requires.
- Member-started AI employee runs were never executed: nothing enqueued them.
- A failed AI run used to stamp every tool "executor not implemented"; it now marks only the tools that did not run.

Found but not changed: the scheduler's `occurrenceKey` job id contains ":", which BullMQ rejects. It is not reached today because nothing produces scheduler ticks.

## Security review

An independent review of the four phases found no critical issues. Fixed after the review:

- Worker credentials (discovery API keys and outreach accounts) are now bound to named workspaces, and discovery keys to allowed hosts. Before, an owner or admin could reference another tenant's credential by name, or send a key to a server of their choosing.
- Credential headers are dropped on any redirect that leaves the original HTTPS origin.
- Binding a WhatsApp phone number ID requires the operator's allow-list, so one workspace cannot capture another's delivery receipts and opt-outs.
- The recipient chosen when approving AI outreach is recorded in the audited result.

Accepted for now (low risk, documented): suppression and the kill switch are not re-checked between claim and send (a lease window of up to two minutes); concurrent workers can briefly exceed a channel's rate limit; overview pages show message text and recipients to every member role; an approval whose execution crashes stays APPROVED and is not retried.

## Remaining blockers

- Live credentials for every outreach provider and any licensed discovery provider (see [external dependencies](EXTERNAL_DEPENDENCIES.md)). No connector has been exercised against a real provider.
- A decision on whether, and which, language model may process workspace data. Drafts are template-based until then.
- Email bounce and complaint feeds from SMTP, Gmail and Microsoft are not automated.
- Legal review of consent and messaging rules per market before live outreach.
- The authenticated browser end-to-end suite has not been extended to the new pages.
