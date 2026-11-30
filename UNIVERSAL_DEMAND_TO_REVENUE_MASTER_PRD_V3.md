# Universal AI Growth Platform v3.0
## Demand-to-Revenue Intelligence — Master Product & Engineering Specification

| Document control | Value |
|---|---|
| Revision | 3.0 — consolidated implementation baseline |
| Date | 30 November 2026 |
| Status | Authorized for controlled development; production release conditional on evidence |
| Product name | Universal AI Growth Platform (working name; configurable branding) |
| Category | AI Demand-to-Revenue Intelligence Platform |
| Tagline | Turn market demand into business growth. |
| Audience | Product, design, frontend, backend, AI, security, DevOps, QA and implementation agents |
| Source documents | User-supplied v2.0 Master Technical PRD and v2.1 Final Implementation Addendum |
| Boundary | Independent repository, independent deployment, authorized integrations only |
| First pilots | NRITAX.AI and commercial plant nursery; B2B software company as third validation tenant |

**Normative rule:** MUST/SHALL denotes a mandatory requirement, SHOULD denotes a recommended default, MAY denotes an optional enhancement. Requirements in this document supersede conflicting statements or illustrative schema fragments in the v2.0/v2.1 inputs. Exact UI tokens, architecture choices, thresholds and operations defaults introduced here are proposed implementation decisions, not existing measured capabilities. Do not represent this document as a production certification. No trademark, vendor permission, repository, migration or performance verification has been performed in preparing it.

## 0. Implementation agent mandate

You are the principal product engineer accountable for delivering a functional, secure, testable product, not just generating a plan, wireframe or mock dashboard. Read this file completely before writing code. Maintain a requirement-to-test traceability matrix. Implement P0 first, then P1, then P2 only after its explicit business and security release gates. Work on unblocked tasks without waiting for every external provider credential. A missing connector must be visibly disabled; fixtures must be visibly marked demo/test. Never fabricate a successful integration, payment, customer, opportunity or test result.

1. Inspect existing target repository, ownership, current branches and dependency manifests; if no repository exists, initialize an independent repository only in an authorized location. Do not touch NRITAX.AI production or copy proprietary code. Obtain written authorization for any integration or reuse. Use clean-room implementation of generic patterns.
2. Record architecture decisions (ADRs), environment requirements, integration permission evidence and explicit unknowns. Pin supported dependency versions after compatibility checks; commit lockfile. Do not use floating `latest` in production builds.
3. Build vertical slices: migrations → domain logic → API → worker → UI → tests → observability. Each screen must use actual API state. No dead buttons, hardcoded KPI charts, fake sources or silent failure paths.
4. Maintain `docs/implementation-status.md` with requirement ID, status (`NOT_STARTED`, `IN_PROGRESS`, `IMPLEMENTED`, `VERIFIED`, `BLOCKED`, `DEFERRED`), file references, test evidence and blocker owner. Mark implementation and verification independently.
5. Execute format, lint, typecheck, migration validation, unit, integration, security and E2E suites. Never loosen acceptance criteria to make tests pass. Stop the affected release for unresolved critical vulnerabilities. Report commands, outputs, skipped tests and failed assertions.
6. Implement safe demo mode without production credentials, payment actions or outbound communications. A demo tenant must never access live records or share provider credentials with production.
7. At completion provide deployment runbook, rollback procedure, seeded demo credentials through a secure channel, environment template (no secrets), OpenAPI reference, test report, screenshots and known limitations. Do not publish, deploy, purchase or send externally without authorized scope.

## 1. Product definition and strategy

### 1.1 Customer promise

Tell us what your business does. Our AI discovers where demand exists, identifies opportunities you can fulfil, and helps convert those opportunities into profitable revenue.

This is not a chatbot builder, email-blasting product, contact scraper, conventional CRM, or generic agent marketplace. It is a commercial intelligence and execution platform. The AI employee is the user-facing interaction model; the Demand-to-Capability Engine is the flagship functional differentiator. Competitive advantages are hypotheses to prove with outcomes, not claims of global uniqueness.

### 1.2 Core loop

```mermaid
flowchart TD
  A[Business owner describes business and goals] --> B[Business Digital Twin and verified facts]
  C[Authorized first-party and external sources] --> D[Market Demand Intelligence]
  B --> E[Demand-to-Capability Matching]
  D --> E
  E --> F[Feasibility and economic assessment]
  F --> G[Evidence-backed opportunity card]
  G --> H[Growth strategy and draft action]
  H --> I[Deterministic policy and human approval]
  I --> J[Revalidate and execute authorized tool]
  J --> K[Lead qualification and conversion]
  K --> L[Verified commercial outcomes]
  L --> M[Controlled ranking evaluation]
  M --> E
  N[Future opt-in business network] -.-> D
```

### 1.3 Ideal customers and jobs to be done

| Segment | Goal | Demand sources | Feasibility constraints | Conversion |
|---|---|---|---|---|
| Professional advisory | Find high-trust service clients | Permitted public questions, existing enquiries, partnerships | Jurisdiction, professional scope, specialist capacity, confidentiality | Consultation or authorized handoff |
| Commercial nursery | Find wholesale buyers | RFQs, hotel/building projects, partner requirements | Inventory by SKU, quantity, shipping radius, delivery date, costs | Quotation, purchase order |
| B2B software firm | Find projects and demos | Public RFPs, partner listings, first-party enquiries | Skills, available hours, budget, project timeline | Discovery call, proposal |
| Real estate brokerage | Qualify buyer demand | First-party enquiries, permitted partner directories | Listings, location, availability, advertising restrictions | Site visit or sales consultation |

No industry code branches in universal orchestration. Templates are versioned data containing terminology, schema extensions from a bounded field registry, discovery rules, qualification questions, offering templates and restrictions. The same UI, matching engine, executor and ledgers serve every tenant. Use NRITAX.AI only as an authorized tenant adapter; never make regulated calculations or filing capabilities universal.

### 1.4 Scope and release sequencing

| Scope | Mandatory deliverables |
|---|---|
| P0 — safe functional MVP | Tenancy/RBAC/RLS; chat-first UX; Business Digital Twin; website/document knowledge; goals; four discovery categories; manual source import and first-party intake; permitted connector framework; deterministic matching, opportunity cards and estimates; recurring discovery; drafts/approval; basic leads and handoff; budget and usage accounting; basic analytics; audit and operational controls; dual-industry demo and pilot integration |
| P1 — commercial product | Strategy simulation; service-gap discovery; growth experiments; supported live CRM and inbound WhatsApp adapters; verified payment/refund/cost ingestion; commercial attribution; outcome-based scoring evaluation; subscription and usage billing; B2B software pilot; documented customer support and export/deletion workflows |
| P2 — network and extensibility | Opt-in buyer/supplier matching network, mutual introductions, reputation and abuse reporting; advanced ERP tools; visual workflow builder; curated tool marketplace; white-label agency controls; advanced predictive models only with sufficient evidence |

P2 is fully specified at product-contract level in §18 but MUST remain off by default. No P2 development blocking P0. Release each phase behind explicit feature flags. No arbitrary agent code execution, unrestricted browser automation, cross-tenant RAG, credential sharing, auto-spam, mass scraping, auto-pricing or autonomous legal/professional submissions.

### 1.5 Success metrics

Track time to first useful opportunity; relevant opportunity precision ≥80% on labeled held-out data; duplicate opportunity rate <5%; ≥80% draft acceptance/light editing in pilot; cost per qualified/accepted opportunity; unique paying clients; conversion rate; net collected revenue; contribution; retention; willingness to pay. Zero observed tenant leaks, unauthorized external actions and duplicate side effects in defined security/failure tests are release gates, not absolute future guarantees. No guaranteed revenue, customer count or conversion claim. Target onboarding median <10 min excluding uploads/provider verification, measured with pilot users; first useful opportunity target <30 min when authorized source data exists. Report insufficient data rather than imputing success.

## 2. Technology architecture and engineering conventions

### 2.1 Stack (implementation defaults)

| Layer | Required choice / convention |
|---|---|
| Language | TypeScript strict mode, no implicit any, ESM where supported; runtime validation at every trust boundary |
| Runtime | Supported Node.js LTS, select compatible version during bootstrap and pin in `.nvmrc`, Docker and CI |
| Workspace | pnpm workspaces with lockfile; Turborepo for build/test orchestration if beneficial |
| Frontend | Next.js App Router, React, Tailwind CSS, CSS custom properties; Radix/shadcn-style accessible primitives; Lucide icons; TanStack Query for API server-state; React Hook Form + Zod forms; Recharts for charts |
| Backend | NestJS with Fastify adapter, REST `/api/v1`, OpenAPI-generated client; SSE for chat and task updates |
| Data | PostgreSQL 16 (supported patch), Prisma ORM plus explicit SQL migrations; pgvector extension for MVP embeddings; Redis-compatible supported deployment with BullMQ |
| Storage | S3-compatible private object storage, presigned upload/download, encrypted at rest; MinIO for local development |
| Authentication | Standards-based OIDC provider with secure server sessions; Keycloak local/test option, managed OIDC production choice via ADR; no homegrown password cryptography |
| AI | Provider-neutral gateway; configure one approved LLM + embedding provider first, additional models opt-in; structured JSON outputs; no credentials in prompts |
| Worker | Separate Node process for jobs, ingestion, scheduler, tool dispatch and reconciliation; Postgres authoritative state |
| Security | Managed KMS/secrets vault in production, encrypted credentials, restricted service roles, network egress rules |
| Testing | Vitest for domain/unit tests, real PostgreSQL/Redis integration tests with disposable containers, Playwright E2E, axe accessibility, k6 load test scripts |
| Operations | Docker images, local Compose, OCI or equivalent cloud staging/production, reverse proxy HTTPS, OpenTelemetry instrumentation, structured logs, alerting |

Exact dependency versions, AI model IDs, embedding dimensions, providers and cloud sizing must be recorded in ADRs after compatibility, pricing and access verification. Do not pin unverified future model names. Keep API and UI independently deployable; start as a modular monolith with worker processes, not a microservice swarm.

### 2.2 Repository layout

```text
universal-growth/
  apps/
    web/                       # Next.js app; marketing and authenticated workspace
      app/(marketing)/
      app/(auth)/
      app/(workspace)/w/[workspaceSlug]/
      components/{shell,chat,opportunities,forms,charts}/
      lib/{api,auth,format,validation}/
      styles/{tokens.css,globals.css}/
    api/                       # NestJS modules; no direct frontend DB access
      src/modules/{auth,tenants,twin,knowledge,goals,discovery,matching,strategy,
        agents,tools,approvals,leads,consent,analytics,billing,network,admin}/
      src/common/{guards,filters,interceptors,errors,telemetry}/
    worker/
      src/{queues,processors,scheduler,reconciliation,ingestion}/
  packages/
    db/{prisma/schema.prisma,prisma/migrations,src,seed}/
    contracts/                 # Zod/JSON Schema, API DTOs, events, enums
    domain/                    # Pure functions: matching, money, feasibility, lifecycle
    policy/                    # Deterministic policy engine and decision traces
    ai/                        # Gateway, prompts, retrieval, evaluations
    connectors/                # Tool interfaces + approved provider adapters
    ui/                        # Tokens and reusable accessible components
    config/                    # Typed runtime env parsing
    test-fixtures/             # Clearly synthetic, deterministic data
  infra/{compose,containers,proxy,terraform}/
  tests/{integration,security,e2e,eval,load}/
  docs/{adr,api,runbooks,design,implementation-status.md,release-checklist.md}/
  .github/workflows/
  .env.example
  README.md
  pnpm-workspace.yaml
  package.json
```

Domain package must be independent of HTTP, UI, LLM and databases. Policy engine accepts trusted actor/tenant/context, immutable action and current policy; output typed decision and reasons. Tool adapter may not access arbitrary DB rows or modify policy. Web has no provider secrets. API owns authorization and database access. Worker uses the same domain and policy modules and receives only IDs through queues. No direct public access to PostgreSQL, Redis, vector index or worker ports.

### 2.3 Topology

```mermaid
flowchart LR
  U[Browser] --> P[HTTPS reverse proxy]
  P --> W[Next.js web]
  P --> A[API / SSE / webhooks]
  W --> A
  A --> D[(Postgres + pgvector)]
  A --> Q[(Redis + BullMQ)]
  A --> S[(Private object store)]
  Q --> K[Worker and scheduler]
  K --> D
  K --> S
  K --> T[Policy-gated tool runner]
  T --> L[Approved LLM and embedding APIs]
  T --> C[Approved source / CRM / NRITAX connectors]
  A --> O[Logs, traces, metrics]
  K --> O
```

Separate public marketing routes from protected workspace routes. Environments: local/demo, CI, staging, production; independent databases, storage buckets, Redis namespaces/instances, secrets and provider accounts. No production PII in test fixtures.

## 3. Brand and visual design system (normative implementation defaults)

Working brand: **Growth Platform**; do not use NRITAX logos or trademarks without permission. Wordmark is a simple sans-serif text mark with a geometric radar/arrow symbol drawn as SVG, no stock illustrations required. Design character: calm, precise, premium B2B SaaS, evidence-first. Avoid gradients, glass effects, excessive cards, neon, gratuitous emojis, animated backgrounds and salesy copy. Use actual functional hierarchy and whitespace.

### 3.1 Color tokens

Define the following CSS variables; components use semantic tokens rather than hardcoded hex values. Light default; dark supported via class on root, persisted per user; system theme option.

| Token | Light | Dark | Usage |
|---|---|---|---|
| `--bg` | #F8FAFC | #0B1220 | Workspace canvas |
| `--surface` | #FFFFFF | #111C2D | Cards, dialogs, sidebar |
| `--surface-muted` | #F1F5F9 | #1A293D | Hover, secondary panels |
| `--surface-selected` | #E8F0FE | #1D355A | Selected navigation |
| `--text` | #142033 | #F1F5F9 | Primary text |
| `--text-secondary` | #475569 | #B4C3D5 | Supporting text |
| `--text-muted` | #64748B | #94A3B8 | Metadata, placeholders |
| `--border` | #E2E8F0 | #304259 | Decorative borders |
| `--border-input` | #94A3B8 | #64748B | Input boundaries |
| `--primary` | #2457D6 | #8EAEFF | Brand accent, links |
| `--primary-button` | #2457D6 | #315DDC | Primary filled actions |
| `--primary-hover` | #1D46B5 | #274BC2 | Button hover |
| `--on-primary` | #FFFFFF | #FFFFFF | Button text |
| `--focus` | #2457D6 | #A9C2FF | 2px focus ring + 2px offset |
| `--success` | #166534 | #86EFAC | Verified/feasible text |
| `--success-bg` | #DCFCE7 | #133D2D | Success backgrounds |
| `--warning` | #92400E | #FCD34D | Needs review/unknown |
| `--warning-bg` | #FEF3C7 | #46321A | Warning backgrounds |
| `--danger` | #B91C1C | #FCA5A5 | Error/blocked |
| `--danger-bg` | #FEE2E2 | #49262C | Danger backgrounds |
| `--info` | #1E40AF | #93C5FD | Informational status |
| `--info-bg` | #DBEAFE | #20365B | Informational backgrounds |
| `--overlay` | rgba(15,23,42,.48) | rgba(0,0,0,.65) | Modal backdrop |

Chart palette in order: #2457D6, #0F766E, #B45309, #7C3AED, #BE185D, #64748B; dark palette #8EAEFF, #5EEAD4, #FCD34D, #C4B5FD, #F9A8D4, #94A3B8. Use labels, legend and table alternative; never communicate status by color alone. Verify actual foreground/background combinations against WCAG 2.2 AA targets (4.5:1 normal text, 3:1 large text and applicable UI controls). Adjust token pair if contrast tests fail.

### 3.2 Typography

- Primary font: **Inter**, self-hosted licensed variable WOFF2 if permitted; fallback `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`. Use `font-display: swap`.
- Monospace: `ui-monospace, SFMono-Regular, Consolas, monospace` for IDs, hashes and code only. Use tabular numerals for money, scores, dates and KPI values. Never use Times New Roman for this SaaS UI.
- Default language English; use locale-aware formatting; UI strings in translation files from day one, with Tamil/Hindi and RTL readiness later. Do not translate identifiers or source evidence automatically without showing original.

| Style | Size / line height | Weight |
|---|---|---|
| Marketing hero | 48 / 56 px desktop; 34 / 42 mobile | 650–700 |
| Page H1 | 30 / 38 px | 650 |
| H2 | 24 / 32 px | 600 |
| H3 | 18 / 26 px | 600 |
| Card title | 16 / 24 px | 600 |
| Body | 14 / 22 px | 400 |
| Chat body | 15 / 24 px | 400 |
| Label | 13 / 20 px | 500 |
| Caption | 12 / 18 px | 400–500 |
| KPI | 28 / 36 px | 650 |
| Table body | 13 / 20 px | 400 |

Use sentence case labels, 65–85 character comfortable reading width. Avoid all-caps except tiny section identifiers (not essential content).

### 3.3 Spacing, layout, component tokens

- 4px spacing scale: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80. Base page padding 32 desktop, 24 tablet, 16 mobile. Card padding 20 desktop / 16 mobile. Section gap 24–32. Field label gap 6–8. Form row gap 16.
- Radius: 6 small inputs/badges, 8 buttons, 12 cards, 16 dialogs, 999 pills only for status/filter chips. Border 1px. Shadow subtle `0 1px 2px rgba(15,23,42,.06)`; dialog `0 16px 48px rgba(15,23,42,.16)`.
- Desktop sidebar 248px, collapsed 72px; header 64px; right inspector 360px (up to 480px). Main content max width 1440px; chat transcript max 800px; forms max 640px; onboarding max 760px. Content scrolls independently with sticky header, never trap horizontal scroll.
- Breakpoints: 640, 768, 1024, 1280, 1536px. At ≥1280 support 12-column grid and inspector; 768–1279 collapsible sidebar; <768 mobile drawer plus compact top bar, stack cards, inspector becomes full-screen sheet. Tables scroll horizontally inside labeled region or provide card layout. Verify widths 360, 390, 768, 1024, 1440 and 1920.
- Buttons default height 40px desktop, 44px mobile; icon buttons min 40 desktop/44 mobile; loading spinner + label, prevent duplicate submit. Primary one per panel. Destructive actions red outline until confirmation. Inputs min 40/44, textarea min 96. No placeholder-only labels. Tooltip for icon-only buttons; accessible names always.
- Motion 120–180ms ease-out transitions; honor `prefers-reduced-motion`. Skeletons only for actual loading, no indefinite fake progress. Focus first invalid input; inline errors plus summary when needed. Escape dismisses modal only if no destructive or unsaved state; focus returns to trigger.
- Accessibility: semantic landmarks, skip navigation, keyboard support, proper headings, `aria-live` for task status (not every streamed token), visible focus, dialogs with focus trap, chart tables, labels/errors association, text alternatives, reduced motion. All functionality without mouse.

### 3.4 UI behavior and reusable components

| Component | Behavior |
|---|---|
| `AppShell` | Workspace switcher, main nav, top header, global command search, notifications, profile; tenant switch clears query cache/SSE and invalidates previous workspace state |
| `PageHeader` | Breadcrumb, title, one-line description, primary action, optional filter/actions |
| `DataTable` | Server pagination default 25 max 100, stable sorting, search debounce 300ms, row selection, filters in URL, accessible empty/error state; never fetch entire dataset |
| `StatusBadge` | Text + optional icon; green verified, amber unknown/review, red blocked, gray archived, blue running; use consistent enum mapping |
| `EvidenceDrawer` | Source title, URI, permitted excerpt, source date, observed date, retrieval/permission status, citation ID, missing fields; external links open with noopener/noreferrer |
| `MoneyValue` | Format ISO currency using Intl, use string micro-unit transport, unknown = “Not available”; no mixed-currency totals without explicit FX basis |
| `FactField` | Value, unit, provenance, source, last verification, validity, edit/confirm/mark unknown; show conflicts and history |
| `OpportunityCard` | See §5.6; match score, feasibility, evidence, economics, missing data, recommended action |
| `ApprovalReview` | Exact destination, account, content, data fields, cost, expiration, policy warnings, edit/reject/approve; edits invalidate previous approval |
| `TaskTimeline` | Durable status, started/completed times, tool label, evidence, retry/reconcile status, pause/cancel actions when eligible |
| `EmptyState` | Explain why no records and one real action; no fake results |
| `ErrorState` | User-friendly text, retry if safe, request ID, support link; do not expose stack traces |
| `ConfirmDialog` | Clear action effects and irreversible warnings; typed workspace name for deletion; disabled until valid |
| `Toast` | Transient confirmation (4–6s), errors persistent enough to read; inline durable status remains source of truth |

All screens must implement loading, empty, populated, error, permission-denied, offline/degraded and disabled-by-feature-flag states where applicable. No controls that merely look interactive. Demo content must have visible “Demo data” label and be segregated from live data.

## 4. Users, permissions and application navigation

### 4.1 Roles

| Capability | Owner | Admin | Reviewer | Operator | Analyst |
|---|---|---|---|---|---|
| Read permitted business workspace | Yes | Yes | Yes | Yes | Yes (read-only) |
| Edit business facts/goals | Yes | Yes | No | Yes (scoped) | No |
| Run discovery and draft | Yes | Yes | Yes | Yes | No |
| Approve external actions | Yes | Yes (if granted) | Yes (if granted) | No | No |
| Execute approved action | System runner only | System runner only | System runner only | System runner only | No |
| Connect credentials / set policy | Yes | Yes (delegated) | No | No | No |
| Budget, billing, ownership transfer | Yes | Budget only if delegated | No | No | No |
| Invite / remove members | Yes | Except owner | No | No | No |
| Export / delete workspace | Yes, recent auth | Export if granted | No | No | No |

Use permissions instead of trusting role strings in clients. Default deny. A platform operator has no implicit tenant access. Break-glass support requires explicit ticket, time-bound grant, reason, audit and customer authorization where applicable; no unrestricted global impersonation. Service actors have narrowly scoped capability grants and no UI sessions.

### 4.2 Navigation and routes

Marketing: `/`, `/how-it-works`, `/pricing`, `/security`, `/contact`, `/legal/privacy`, `/legal/terms`, `/legal/acceptable-use`. Auth: `/login`, `/signup`, `/auth/callback`, `/invite/[token]`, `/select-workspace`. Onboarding: `/onboarding/[workspaceSlug]/[step]`.

Authenticated workspace root `/w/[workspaceSlug]` redirects to `/employee` once onboarded. Desktop sidebar sections:

- Primary: **AI Employee**, Overview, Discover, Strategy, Engage, Convert, Analyze. Approval count displayed on Engage when pending. Goal list accessible from Strategy and Overview.
- Configuration: Business Twin, Knowledge, Tools & Integrations, Recurring Duties, Activity, Team, Billing & Usage, Settings.
- P2 feature flag adds Business Network. Do not display unavailable navigation as working.

Top bar: breadcrumbs, global search (`Ctrl/Cmd+K`), notification bell, help, avatar menu (profile, theme, sign out). Mobile: top bar with hamburger and workspace switcher; optional bottom nav only if it does not duplicate/obscure actions. Global search restricted to current tenant and authorized entities; no sensitive full-text leakage.

### 4.3 Screen inventory and acceptance contracts

Every screen below uses the common state behavior from §3.4. Routes relative to workspace unless indicated. Each form validates client and server; server errors field-specific where safe. List filters persisted in URL, detail pages deep-linkable. Permission failures must not reveal existence of foreign tenant records.

| ID / route | Layout and data | Actions / acceptance |
|---|---|---|
| UX-01 `/` public | Header wordmark, Product/How it works/Pricing/Security, sign in, primary “Start discovering”; hero with concrete value proposition, 3-step explanation, example opportunity, industry examples, security/approval explanation, FAQ, footer | Start onboarding; sample card labeled example; no fake logos, testimonials, pricing or guarantees. SEO title/description, OG, canonical, sitemap, robots |
| UX-02 `/login`, `/signup` | Centered 420px auth card; email/identity provider, legal links; right panel optional | OIDC flow, verified identity, expired/invite errors, redirect safely; no account enumeration |
| UX-03 `/select-workspace` | Authorized workspaces list, create button, member role | Choose workspace, create, show suspended/removed states; no tenant existence leaks |
| UX-04 onboarding | Five-step wizard §5.1 | Save and resume, skip optional items, verify profile, set budget/permissions, activate discovery |
| UX-05 `/employee` | Chat-first landing with goal shortcuts, active goals, transcript, right activity panel on wide desktop | Create chat, submit task, stream plan/status, edit before submission, cancel run, attach safe docs, open cited results |
| UX-06 `/overview` | KPI strip, goal progress, next actions, recent opportunities, pending approvals and budget | Date/goal filters, link into actual records; unknown metrics displayed N/A; no fake data |
| UX-07 `/discover` | Opportunity feed/grid or table, filters and sort, search, run discovery button | Filter by demand type, feasibility, region, source, score, freshness; mark reviewed/dismiss; trigger authorized scan; no unverified source activation |
| UX-08 `/discover/[id]` | Opportunity card detail, tabs evidence, feasibility, economics, history | Inspect sources, confirm missing facts, revalidate, draft next action, dismiss with reason; blocked action shows gate reasons |
| UX-09 `/strategy` | Goals, strategy cards, optional P1 simulator/experiments | Create/edit goal, compare strategies, approve plan and budget, pause/cancel; no execution on draft strategy |
| UX-10 `/strategy/goals/[id]` | Goal progress, plan versions, runs, constraints, costs | Launch run, schedule, change goal via new version, cancel; never reset history |
| UX-11 `/strategy/simulations` P1 | Input form plus scenario table/chart | Edit assumptions, calculate, save version, compare; display ranges, no guarantee |
| UX-12 `/strategy/experiments` P1 | List, hypothesis, channel, budget, duration, result | Create, approve, run, close, record evidence; no automatic policy changes |
| UX-13 `/engage` | Drafts and campaign list, tabs approvals and history | Create draft, revise, request approval; no send from draft state |
| UX-14 `/engage/approvals/[id]` | Exact action review, target, provider, content diff, evidence, consent/policy, cost | Approve/reject/revise/revoke, recent-auth for sensitive action; stale/modified payload re-approval; explicit send workflow |
| UX-15 `/convert` | Lead pipeline board/table, source filters, stage counts | Add verified/manual lead, qualify, assign, change stage via valid transition, record loss reason |
| UX-16 `/convert/[id]` | Lead detail, consent, activity, quotation/handoff, conversion evidence | Record permissions, suppress, request handoff, log outcome; do not auto-create lead from public post |
| UX-17 `/analyze` | Period/currency filters, KPI table, funnel, channel attribution, usage | Export allowed data, drill into ledger, show unknown attribution, distinguish verified vs manual vs simulated |
| UX-18 `/twin` | Business summary, tabs facts, offerings, resources, economics, personas, restrictions, history | Confirm/edit facts, add offering, link resource, set capacity, compare snapshots; unknown/stale facts visible |
| UX-19 `/knowledge` | Document/source list, ingestion progress, citation preview, retention | Upload, add owned website, refresh, delete/reindex, cancel; malicious/oversize files rejected |
| UX-20 `/integrations` | Provider cards with actual state, scopes and commercial permissions | Connect OAuth/API, test, request approval, reconnect, revoke; unverified provider disabled |
| UX-21 `/tools` | Available skills/tools, tool version and effects | Enable allowed tool, inspect schemas, permissions and limits; no arbitrary URL execution |
| UX-22 `/duties` | Recurring task list and schedule editor | Create, pause/resume, expire, run now, cancel; timezone and next 5 runs preview |
| UX-23 `/activity` and `/activity/[runId]` | Run/task list, status timeline, budget, evidence, sanitized error | Cancel eligible work, retry only safe failures, resolve unknown outcome through reconciliation; no hidden execution |
| UX-24 `/team` | Members/invites, roles, scopes | Invite, revoke, change role, transfer owner with confirmation; prevent last owner removal |
| UX-25 `/billing` | Current plan, usage, budget, invoice list; P0 pilot usage only | Set authorized budget, usage export; P1 provider checkout/portal; no payment activation without merchant approval |
| UX-26 `/settings` | General, timezone/locale, notification, privacy, security, policies | Update settings, manage sessions, export/delete tenant, kill switch; confirmation and audit |
| UX-27 `/notifications` | Read/unread events, approval/degradation notices | Mark read, navigate to task, notification preferences; never claim delivery without provider evidence |
| UX-28 `/network` P2 | Shared profile, requirements, matches, introduction requests | Opt in/out, publish scoped fields, mutually approve introduction, block/report; private data inaccessible |
| UX-29 `/admin` restricted internal | Tenant health, connector status, queue health, incidents, support grants | Operational actions with scoped authorization, audit, no raw customer documents or tokens; separate platform admin auth |

## 5. Detailed user flow and screen interaction

### 5.1 Five-step onboarding

1. **Business:** name (2–100 chars), optional website URL (HTTPS/HTTP normalized and ownership/permission attestation), industry template or custom, country, timezone (IANA), reporting currency (ISO 4217), short description (10–2000 chars if no website). “Analyze my business” starts async ingestion; owner may continue manually. Workspace created idempotently. No forced website or credit card.
2. **Train:** AI proposes business facts from allowed sources. Show source links and AI-inferred badge, editable offerings, target personas, geography, restrictions. Optional PDF/text/CSV catalog upload. Owner confirms facts individually or selected batch; batch confirmation must show exact values. Missing price/capacity remains unknown, not zero. Owner can continue with limited discovery.
3. **Goal:** choose `QUALIFIED_LEADS`, `CUSTOMERS_WON`, `PARTNERS`, `BOOKINGS`, `REVENUE` or `CUSTOM_RESEARCH`; natural-language instruction, metric target >0 if measurable, period/timezone, audience, excluded markets, constraints. AI proposes plan, not executes. Owner can edit title and targets; create goal version.
4. **Equip:** recommend permitted connectors, show “Available”, “Requires provider approval”, “Not connected”, “Connected”, “Restricted”; allow skip and manual upload/first-party sources. Connect only through explicit authorization. Show estimated usage before scans. Set monthly AI/API budget (default unset = no paid execution) and optional channel restrictions, not automatically purchase credits.
5. **Activate:** review business, goal, sources, budget, permissions, schedule and terms. Default human approval mode; no external writes by default. Confirm plan and run first permitted discovery. If none available, show “Import a requirement” and “Connect a source”. On success route to Discover with first-run status; allow returning to employee chat. Onboarding progress saved per tenant; resume from last completed step. Activation can succeed as research-only without live outbound connectors.

### 5.2 Chat-first employee

Home empty state heading “What should we achieve today?” Subheading “Find demand, evaluate opportunities and plan your next move.” Composer placeholder “Find buyers for my available products…” Desktop composer bottom sticky, multiline auto-grow max 180px, Enter sends, Shift+Enter newline; attach approved files, choose goal, show context chips. Mobile uses bottom safe-area spacing. Suggested prompts: Find customers; Find partners; Find purchase requirements; Evaluate an opportunity; Plan my growth strategy; Review results.

On submit: persist message with client request ID, create run or clarification, return run ID and SSE URL. Display assistant explanation, plan steps and evidence, not hidden chain-of-thought. Stream status events (`planning`, `researching`, `matching`, `draft_ready`, `waiting_approval`, `completed`, `blocked`, `failed`). User can stop new work; cancellation does not undo committed external effects. On SSE loss reconnect with last event ID; fetch authoritative run state. Show elapsed time only from recorded timestamps. Actions such as “Run discovery” and “Prepare proposal” map to typed commands, not unrestricted prompt-triggered tool calls. Conversation search, rename/archive/delete; tenant-private history. Do not retain raw model reasoning or secrets.

### 5.3 Overview

Display actual active goals, new opportunities, feasible/needs-review counts, qualified leads, paying customers, net collected revenue and usage budget. Date range default current tenant-local month, compare prior period only if complete. Chart small and secondary; show action list “Review 3 opportunities”, “Confirm missing price”, “Approve draft”, “Reconnect source”. No value if no data: show 0 only when a measured count is actually zero; financial unknown = N/A.

### 5.4 Business Twin editing

Offerings form fields: title, SKU/code, category, description, unit of sale, variants, price range, currency, MOQ, lead time range, service regions, capacity requirement per unit, variable costs and compliance rules. Resource form: resource label, type (`INVENTORY`, `STAFF_HOURS`, `DELIVERY_SLOTS`, `SERVICE_CASES`, `OTHER`), unit, period start/end, available quantity, reserved quantity, last verified. Units must be compatible before arithmetic. Capacity links specify resource consumption per offering unit. Restriction rules typed and validated; free-text restrictions require human review, not silently treated as enforceable code. Owner can mark field unknown, set validity or link source. Show changes, conflicts and stale indicator. Snapshot created on committed fact/config change and before matching when needed.

### 5.5 Discover screen

Default list sorted by feasible/actionable bucket then score, observed time, ID. Top filters: All, Feasible, Needs information, Policy blocked (show only permitted retained metadata), Archived; category, source, region, goal, score range, freshness. Display search and “Run discovery” action, scan status and last refresh. Table columns opportunity, type/source, feasibility, score, value range, observed time, next action. Card view default on mobile. User can dismiss with reason (not relevant, stale, cannot deliver, duplicate, policy, other); undo only local reversible dismissal. Bulk review allowed; bulk external sends NOT in MVP.

### 5.6 Flagship Commercial Opportunity Card

Layout: card top source and freshness (e.g. “RFQ · observed 2 hours ago”), status badge, title max 2 lines, one-paragraph summary, matched offering. Score displayed as `94/100 fit`, never “94% chance to buy”. Two-by-two metric grid: estimated revenue range, estimated variable cost, estimated acquisition cost, estimated contribution (unknown displayed explicitly). Feasibility checklist with verified/failed/unknown/not applicable per gate; evidence confidence and completeness shown separately. Show source citations, last evaluation, expiry, missing data, next action. Buttons: “Review evidence” secondary, “Prepare proposal” primary if drafting allowed, “Confirm missing facts” if unknown, “Revalidate” if stale. External dispatch never from card direct.

Detailed drawer tabs: Overview, Requirements, Evidence, Feasibility, Economics, History. Every financial estimate includes assumptions and currency. Exact amounts hidden from analyst roles only if configured permissions restrict finance. Opportunity score changes show previous/new and reasons. Public discussion cards contain no unnecessary personal contact info. Source link verified/allowed; deleted or unavailable sources show tombstone and prohibit reuse where required.

### 5.7 Strategy and engagement

Strategy builder proposes channel mix with reason, target audience, budget, expected actions and required connector. No fake forecasts; owner may enter assumptions. Save draft, version, approve internal plan. Approval of a strategy does not authorize individual external actions. Campaign editor supports objective, channel, content draft, evidence, audience, permitted actions; campaign scheduling and sending P1 only on approved connector.

Approval inbox shows reviewer queue, payload diff, exact recipient/address/connector identity, purpose, permitted data transfer fields, evidence, policy check timestamp, cost ceiling, expiry. “Edit” creates new action revision and invalidates old approval. “Approve” records authorization for exact action; “Approve and queue” if explicit UI describes effect. For pilot default use separate “Approve” then “Queue approved action”. Reject requires reason; revoke valid before dispatch commitment. Pending/expired actions cannot send. If provider lacks delivery confirmation, display “Accepted by provider” or “Outcome unknown”, not “Delivered”.

### 5.8 Convert and Analyze

Lead pipeline: NEW → QUALIFYING → QUALIFIED → QUOTED/BOOKED → WON/LOST/DISQUALIFIED. Store contact only if lawfully obtained and purpose-authorized. Require reason for loss/disqualification. Handoff sends minimum needed fields, requires current policy/consent/approval and verified destination. Quote is draft until owner confirms; never commit delivery or price autonomously. CRM and payment records are sources of truth for synced outcomes, with provenance and reconciliation. Manual outcomes labeled self-reported until verified. Analytics shows known/unknown acquisition sources separately from conversion channel. Filter by currency and event period; show reconciliation state. Export CSV safely (formula injection protection); no raw PII in analytics.

### 5.9 Notifications, settings and edge cases

In-app notifications for approval required, connector expired, budget nearing 80%/95%/exhausted, task failed/unknown, opportunity expired, goal completed and export ready. Email notifications optional and purpose-specific; default marketing off. Workspace timezone default from owner confirmation, all stored timestamps UTC. Theme preference user-specific. Settings include global tenant pause/kill switch, data retention, member permissions and privacy. Account/workspace deletion cancels queued jobs, revokes credentials, processes data deletion and reports limitations due to lawful retention. Suspended tenant cannot run or dispatch; owners can access allowed billing/export/support routes. No silent fallback to another tenant or provider.

## 6. Canonical data model and migration contract

This section is the authoritative relational data dictionary, not an illustrative compilable Prisma file. The implementation agent MUST generate the complete `schema.prisma` and custom SQL migrations from it, validate back-relations and constraints, and execute migrations against a real PostgreSQL 16 database. Do not concatenate the v2.0/v2.1 Prisma snippets: they contain duplicate model names, incompatible relationship shapes, incomplete back-relations and conflicting budget definitions. The following resolves those conflicts by defining one canonical contract.

### 6.1 Database conventions

- SQL table/column names snake_case; Prisma model/field names PascalCase/camelCase with explicit `@@map`/`@map`. All IDs and FK columns native `uuid` (`String @db.Uuid` in Prisma). Generate cryptographically random UUIDv4 server-side or via DB default. External provider IDs are text, never treated as internal UUIDs.
- Every tenant-owned table has `id uuid NOT NULL PRIMARY KEY`, `tenant_id uuid NOT NULL REFERENCES tenant(id)`, `created_at timestamptz NOT NULL DEFAULT now()`, and `UNIQUE(tenant_id,id)`. Mutable tables also have `updated_at`, `row_version bigint NOT NULL DEFAULT 1`; increment using optimistic concurrency. Immutable tables omit mutable fields. References below use composite `(tenant_id, *_id)` to `(tenant_id,id)`; add supporting indexes. Nullable optional references use `MATCH SIMPLE`, no nullable tenant ID; enforce meaningful null combinations with checks.
- Tenant-owned objects must have explicit references even when reached through another parent. No polymorphic FK that can silently cross tenants. `BusinessFact` uses a registered `TwinEntity` FK, and domain tables link to same-tenant entity with unique constraints and kind validation. For immutable evidence, source references and any tombstone use tenant-aware FK or validated internal reference registry. A JSON ID does not establish authorization.
- `?` below means nullable; required otherwise. `text(n)` means max length, not fixed-width. `money` = signed bigint currency micro-units (10^-6 currency unit), transport decimal string. `qty` = `numeric(24,6)` with nonnegative range unless explicitly signed, transport decimal string. Scores/weights/confidence use integer basis points or constrained numeric, never binary floating point for money. `timestamp` = timestamptz UTC. `json` = jsonb with versioned schema and maximum size, not a free-form policy interpreter. Bounded arrays and text fields. All enums enforced at DB and API boundary. ISO currency code required beside every money value or inherited explicitly from immutable parent. Use `Decimal`/BigInt arithmetic, never JS Number for money.
- Money nonnegative unless signed ledger event. Range min ≤ max, period start < end, expiration > issuance where applicable, margin may be negative, quantity units explicit. Add checks for score [0,100], bps [0,10000] for weights/confidence, sum weights = 10000. Validate margin signed separately. No implicit zero for unknown. Store measured or estimated state separately.
- `ON DELETE RESTRICT` by default for records with economic/execution/evidence history. Tenant erasure uses explicit orchestrated deletion or legal-retention anonymization, not blanket cascading destruction. Cascade only ephemeral draft children when authorized. No PII in immutable ledger metadata; use redacted refs; purge mapping in retention process.
- RLS on every tenant-owned table, including vector chunks, association rows, queue-state tables, analytics facts and ledgers. Tenant root and memberships use dedicated bootstrap/access procedures or tightly constrained roles. Global tables are read-only to runtime and writable only by release/admin migration roles. Runtime role non-owner, no superuser/BYPASSRLS/DDL/TRUNCATE; `FORCE ROW LEVEL SECURITY` where applicable. Revoke PUBLIC access and use explicit grants. Application checks membership and permission before deriving tenant context. RLS is defense in depth, not a substitute for authentication; a shared app DB role can set a custom GUC, so never expose raw SQL or trust tenant IDs from clients/LLMs. Review elevated maintenance and backup roles separately.

### 6.2 Identity, tenancy and governance

Global tables (not customer-queryable by arbitrary ID): `user_account(id uuid PK, oidc_issuer text, oidc_subject text, display_name text?, email_encrypted bytea?, status enum, created_at, updated_at, UNIQUE(oidc_issuer,oidc_subject))`; `tenant(id uuid PK, slug text(63) UNIQUE, name text(100), status ACTIVE/SUSPENDED/DELETING/DELETED, timezone text, locale text, reporting_currency char(3), demo_mode bool DEFAULT false, created_at, updated_at, row_version)`; `industry_template(id uuid PK, slug, version, config_json, status DRAFT/PUBLISHED/RETIRED, UNIQUE(slug,version))`; `global_tool_definition` and `provider_catalog` as §6.7.

Tenant-owned tables (common columns from §6.1 implied):

| Model / SQL table | Required business columns (optional marked ?) | Unique / relationships / index |
|---|---|---|
| TenantMember / tenant_member | user_id, role OWNER/ADMIN/REVIEWER/OPERATOR/ANALYST, status ACTIVE/INVITED/REVOKED, permissions_json, joined_at? | user_id global FK; unique tenant/user; at least one active owner transactionally; index user/status |
| TenantInvitation / tenant_invitation | inviter_member_id, email_ciphertext, email_lookup_hmac, token_hash, role, expires_at, accepted_at?, revoked_at? | inviter FK; unique token_hash; single use; never raw token |
| TenantSettings / tenant_settings | onboarding_step, onboarding_completed_at?, current_policy_id?, paused_at?, pause_reason?, retention_json, notification_json, template_id? | unique tenant; policy composite FK; template global FK |
| PolicyVersion / policy_version | version, rules_json, created_by_member_id, content_hash, status DRAFT/ACTIVE/RETIRED, effective_at? | immutable rules once active; unique tenant/version; partial unique active per tenant; member FK |
| AuditEvent / audit_event | actor_type, actor_id?, action, object_type, object_id?, request_id, reason?, redacted_metadata, occurred_at, integrity_digest? | append-only; index tenant/occurred_at; validated actor references; no secrets/raw content |
| Notification / notification | recipient_member_id, type, title, redacted_summary, target_type?, target_id?, read_at?, dedup_key | member FK; unique tenant/recipient/dedup_key |
| DataRequest / data_request | requested_by_member_id, kind EXPORT/DELETE, status, scope_json, result_object_id?, completed_at?, failure_code? | member FK, storage FK; audit; retention/legal hold state |
| SupportGrant / support_grant | platform_actor_id, approved_by_member_id, ticket_ref, permission_scope, expires_at, revoked_at? | approval member FK; no perpetual grant; audited use |
| IdempotencyRecord / idempotency_record | actor_key, route_key, request_key, payload_hash, response_ref?, status, expires_at | unique tenant/actor/route/key; replay same input, conflict on hash mismatch |

Identity sessions live in auth provider/server session store. Cookie `__Host-growth_session` Secure, HttpOnly, SameSite=Lax, Path=/, no Domain; rotate on authentication/privilege change; CSRF token + Origin validation on mutating cookie-auth requests. Short-lived access claims, refresh rotation, revoke on removal; check membership at request and execution time. Enforce MFA for privileged roles in production via OIDC provider, step-up for destructive actions and connector changes.

### 6.3 Business Digital Twin and knowledge

| Model / SQL table | Domain columns | Relationships / constraints |
|---|---|---|
| TwinEntity / twin_entity | kind PROFILE/OFFERING/CAPABILITY/RESOURCE/ECONOMICS/PERSONA, external_key?, archived_at? | kind immutable; unique tenant/kind/external_key when nonnull |
| BusinessProfile / business_profile | entity_id, industry, website_url?, description?, regions_json, restrictions_json, template_version? | one per tenant; entity FK kind PROFILE; unique tenant/entity |
| BusinessOffering / business_offering | entity_id, sku, name, description?, category, unit_code, variants_json, base_price_min_micro?, base_price_max_micro?, currency, min_order_qty?, max_order_qty?, lead_days_min?, lead_days_max?, is_active | unique tenant/sku, entity kind OFFERING; fields are projections of authoritative facts where tracked |
| BusinessCapability / business_capability | entity_id, name, capability_code, regions_json, constraints_json, is_active | unique tenant/capability_code; entity FK kind CAPABILITY |
| OperationalCapacity / operational_capacity | entity_id, resource_code, resource_type, name, unit_code, period_start, period_end, available_qty?, reserved_qty, verification_state | resource/period unique; entity kind RESOURCE; prevent overlapping authoritative windows for same resource where needed; nonnegative reserve ≤ known available |
| BusinessEconomics / business_economics | entity_id, offering_id, unit_cost_min_micro?, unit_cost_max_micro?, fixed_order_cost_micro?, target_margin_bps?, currency, effective_from, effective_until? | offering/entity FKs; versioned effective window, no overlapping active versions for same offering/currency |
| OfferingCapabilityLink / offering_capability_link | offering_id, capability_id, required bool | both FKs; unique tenant/offering/capability |
| OfferingCapacityLink / offering_capacity_link | offering_id, capacity_id, resource_qty_per_offering_unit, resource_unit_code, max_lead_days? | FKs; unique tenant/offering/capacity; quantity >0; unit compatibility |
| CustomerPersona / customer_persona | entity_id, name, attributes_json, excluded_attributes_json | entity FK kind PERSONA; no prohibited sensitive targeting |
| BusinessFact / business_fact | entity_id, field_key, current_revision_id?, field_type, unit_code? | entity FK; unique tenant/entity/field_key; current revision FK bound to same fact |
| BusinessFactRevision / business_fact_revision | fact_id, revision, value_json?, provenance OWNER_CONFIRMED/SYSTEM_VERIFIED/AI_INFERRED/UNKNOWN/OUTDATED, confidence_bps?, evidence_id?, verified_at?, valid_until?, actor_member_id?, source_connector_id?, supersedes_id? | append-only; unique tenant/fact/revision; evidence/member/connector/FK; current pointer guarded; unknown value null; verified state requires verification evidence |
| BusinessStateSnapshot / business_state_snapshot | version, facts_json, snapshot_hash, captured_at, policy_version_id | immutable; unique tenant/version; policy FK; canonical serialized fact revision IDs; no credential or customer PII |
| StorageObject / storage_object | bucket_key, object_key, mime_type, size_bytes, sha256, status UPLOADING/QUARANTINED/READY/DELETING/DELETED, retention_until?, deleted_at? | unique tenant/object_key; server-generated key; encrypted; scan status |
| KnowledgeBase / knowledge_base | name, status, embedding_model_key, embedding_dimensions, active_index_version | unique tenant/name; tenant isolation no shared query namespace |
| KnowledgeDocument / knowledge_document | knowledge_base_id, source_type WEBSITE/PDF/TEXT/CSV/ADAPTER, canonical_uri?, storage_object_id?, title, content_hash, trust_level UNTRUSTED_EXTERNAL, status, provenance_json, source_observed_at?, retention_until?, deleted_at? | KB/object FKs; unique tenant/KB/content_hash/version as appropriate; same URL revisions preserved |
| KnowledgeChunk / knowledge_chunk | document_id, index_version, chunk_index, content, content_hash, page_number?, heading_path?, start_offset?, end_offset?, embedding_model_key, embedding vector(N) via SQL, metadata_json | document FK; unique tenant/document/index_version/chunk_index; RLS and tenant filter before retrieval; delete/reindex cascaded under retention service |
| EvidenceRecord / evidence_record | kind BUSINESS_FACT/DEMAND/KNOWLEDGE/COMMERCIAL, source_uri?, source_document_id?, source_connector_id?, source_external_id?, excerpt?, content_hash, observed_at, published_at?, expires_at?, permission_snapshot_json, tombstoned_at? | document/connector FKs; controlled excerpt; retention and deletion enforced |

Fact update service: validate field registry and value type, verify actor/source authority, append revision, compare expected current revision, reject AI-inferred replacement of verified current revision. System verification may conflict with owner data; display conflict and require review per field authority rule. Unknown/outdated value does not silently overwrite history. Resolve in one transaction: new revision + projected offering/resource field + snapshot + audit. Use a registered typed field set for P0 (price, stock, lead time, region, cost, name, service scope, unit, constraints); custom attributes in schema-controlled JSON with namespace, type and validation. Expired facts treated as stale by evaluation regardless of stored provenance enum.

### 6.4 Demand, opportunities, ranking and strategy

| Model / SQL table | Domain columns | Relationships / constraints |
|---|---|---|
| DemandSignal / demand_signal | connector_id?, category PROCUREMENT_RFQ/B2B_PARTNERSHIP/FIRST_PARTY_ENQUIRY/PUBLIC_PROBLEM_DISCUSSION, source_platform, external_source_id, fingerprint, source_uri?, observed_at, published_at?, fresh_until, retention_until?, status ACTIVE/STALE/WITHDRAWN/RESTRICTED, permission_snapshot_json | connector FK; unique tenant/source/external_id; fingerprint dedup index (do not collapse distinct buyers solely on similar text); source authorization must revalidate |
| DemandSignalRevision / demand_signal_revision | signal_id, revision, evidence_id, extracted_requirements_json, classification_confidence_bps?, extraction_model_version, prompt_version, source_content_hash, observed_at | signal/evidence FKs; unique tenant/signal/revision; append-only; no instructions in trusted config |
| CommercialOpportunity / commercial_opportunity | primary_signal_id, goal_id?, title, summary, next_action_kind, status NEW/NEEDS_CLARIFICATION/REVIEWED/DISMISSED/ARCHIVED/ENGAGED/CONVERTED/EXPIRED, current_assessment_id?, dismissal_reason?, expires_at | signal/goal/assessment FK; current assessment must belong to opportunity; index tenant/status/expires_at; no automatic Lead creation |
| OpportunityEvidence / opportunity_evidence | opportunity_id, evidence_id, signal_revision_id?, claim_type, claim_text | FKs; unique link; evidence cannot imply customer consent |
| ScoringConfig / scoring_config | version, weights_json, missing_data_policy, score_threshold, min_coverage_bps, created_by_member_id?, status DRAFT/ACTIVE/RETIRED, evaluation_ref? | unique tenant/version; one ACTIVE; immutable after activation; weights validated |
| OpportunityMatch / opportunity_match | opportunity_id, offering_id?, signal_revision_id, snapshot_id, scoring_config_id, score_breakdown_json, composite_score?, coverage_bps, explanation, evaluated_at | all FKs; immutable historical evaluation; index tenant/opportunity/evaluated_at |
| FeasibilityAssessment / feasibility_assessment | opportunity_id, match_id, snapshot_id, signal_revision_id, scoring_config_id, policy_version_id, status enum §7.4, gate_breakdown_json, missing_fields_json, revenue_min_micro?, revenue_max_micro?, variable_cost_min_micro?, variable_cost_max_micro?, acquisition_cost_min_micro?, acquisition_cost_max_micro?, contribution_min_micro?, contribution_max_micro?, currency?, assumptions_json, evaluated_at, expires_at | all FKs; append immutable versions, not unique opportunity alone; composite pointer binding ensures current assessment belongs to opportunity; input snapshot hash and requirements revision pinned |
| OpportunityDecision / opportunity_decision | opportunity_id, member_id, action REVIEW/ACCEPT/DISMISS/RESTORE, reason?, assessment_id?, occurred_at | append-only; actor/opportunity/assessment FK |
| RevenueOpportunity / revenue_opportunity P1 | type NEW_PRODUCT/SERVICE_BUNDLE/NEW_MARKET/PARTNERSHIP/CROSS_SELL, title, evidence_summary, capability_gaps_json, assumptions_json, risks_json, validation_plan_json, owner_status PROPOSED/APPROVED/DISMISSED | join evidence IDs via RevenueOpportunityEvidence; no auto catalogue writes |
| RevenueOpportunityEvidence / revenue_opportunity_evidence P1 | revenue_opportunity_id, evidence_id | FKs; unique tenant/pair |
| GrowthStrategy / growth_strategy | goal_id, version, channel_plan_json, budget_micro, currency, status DRAFT/APPROVED/ACTIVE/PAUSED/RETIRED, approved_by_member_id?, approved_at? | goal/member FK; unique tenant/goal/version; immutable plan after approval |
| StrategySimulation / strategy_simulation P1 | strategy_id, version, formula_version, assumptions_json, conservative_json, expected_json, optimistic_json, calculated_at | strategy FK; unique tenant/strategy/version; deterministic inputs/outputs |
| GrowthExperiment / growth_experiment P1 | strategy_id, hypothesis, segment_json, channel, budget_micro, currency, success_metric, target_value?, start_at, end_at, status PLANNED/APPROVED/RUNNING/PAUSED/COMPLETED/STOPPED | strategy FK; bounded budget, date checks |
| ExperimentOutcome / experiment_outcome P1 | experiment_id, result_json, evidence_id?, lessons, occurred_at | append-only; experiment/evidence FK |
| RankingExperiment / ranking_experiment P1 | baseline_config_id, candidate_config_id, dataset_version, split_strategy, evaluation_json, status PROPOSED/EVALUATED/APPROVED/REJECTED/ROLLED_BACK, reviewer_member_id? | scoring/member FKs; no autonomous activation |

### 6.5 Goals, agent lifecycle and scheduling

| Model / SQL table | Domain columns | Relationships / constraints |
|---|---|---|
| AgentConfig / agent_config | name, version, instruction_text, autonomy_mode RESEARCH_ONLY/HUMAN_APPROVAL/PRE_APPROVED_INBOUND, allowed_tool_version_ids via join, model_policy_json, limits_json, status | immutable activated config; unique tenant/name/version |
| AgentToolGrant / agent_tool_grant | config_id, tool_binding_id, allowed_effects_json | FKs; unique tenant/config/binding |
| BusinessGoal / business_goal | title, description, metric, target_qty?, target_amount_micro?, currency?, start_at, deadline_at?, status DRAFT/ACTIVE/PAUSED/COMPLETED/CANCELLED, version, config_id, constraints_json | config FK; goal target validated by metric; index tenant/status; goal versions recorded in GoalRevision |
| GoalRevision / goal_revision | goal_id, version, immutable_payload, approved_by_member_id?, activated_at? | goal/member FK; unique tenant/goal/version |
| Conversation / conversation | title, created_by_member_id, goal_id?, archived_at? | member/goal FK; tenant-private |
| ConversationMessage / conversation_message | conversation_id, role USER/ASSISTANT/SYSTEM_EVENT, body, attachment_refs via join, run_id?, client_request_id?, status, created_by_member_id? | conversation/run/member FK; unique tenant/conversation/client_request_id where nonnull; no internal reasoning |
| MessageAttachment / message_attachment | message_id, storage_object_id | FKs; unique tenant/pair |
| AgentRun / agent_run | goal_id?, goal_revision_id?, config_id, conversation_id?, requested_by_member_id?, schedule_occurrence_id?, status, plan_json, plan_hash, policy_version_id, idempotency_key, started_at?, finished_at?, cancel_requested_at?, limits_snapshot_json | FKs; unique tenant/idempotency_key; index tenant/status; at least goal or authorized explicit task intent |
| AgentTask / agent_task | run_id, parent_task_id?, step_order, tool_binding_id, tool_version_ref, connector_account_id?, opportunity_id?, assessment_id?, effect_class, action_payload_json, action_hash, status, attempt_count, lease_fence, lease_owner?, lease_expires_at?, provider_tx_id?, result_ref?, failure_code?, started_at?, finished_at? | all applicable composite FKs; unique tenant/run/step_order; immutable action once approval requested; state changes conditional on expected version/fence |
| TaskDependency / task_dependency | task_id, depends_on_task_id | FKs; unique tenant/pair; acyclic validation; no self-link |
| TaskAttempt / task_attempt | task_id, attempt_no, lease_fence, request_digest, provider_request_id?, outcome, started_at, ended_at?, sanitized_error? | task FK; unique tenant/task/attempt; append completion record or restricted one-time completion |
| RunEvent / run_event | run_id, task_id?, sequence, event_type, redacted_payload, occurred_at | FKs; unique tenant/run/sequence; SSE cursor; retention |
| AgentMemory / agent_memory | source_run_id, memory_type, summary, provenance_json, evidence_id?, expires_at?, status ACTIVE/EXPIRED/RETRACTED | run/evidence FK; no authority over policy; no private data sharing |
| DiscoverySchedule / discovery_schedule | goal_id, connector_id?, category, cron_expr, timezone, status ACTIVE/PAUSED/CANCELLED/EXPIRED, next_run_at, last_run_at?, expires_at?, max_runs?, misfire_policy SKIP/COALESCE | goal/connector FK; index status/next_run_at; min interval defaults 1h for external scans, provider limits override; manual sources may use no connector |
| ScheduleOccurrence / schedule_occurrence | schedule_id, scheduled_for, status, enqueued_at?, run_id? | schedule/run FK; unique tenant/schedule/scheduled_for; DST and retry dedup |

### 6.6 Approval, external dispatch, budget and usage

| Model / SQL table | Domain columns | Relationships / constraints |
|---|---|---|
| ActionApproval / action_approval | task_id, revision, action_hash, connector_account_id?, policy_version_id, reviewer_member_id?, recipient_digest?, draft_preview_redacted, status PENDING/APPROVED/REJECTED/REVOKED/EXPIRED/CONSUMED, approved_at?, expires_at?, consumed_at?, rejection_reason? | task/connector/policy/member FKs; unique tenant/task/revision; one valid approved revision per task; immutable approved scope |
| DispatchAuthorization / dispatch_authorization | task_id, approval_id?, action_hash, policy_version_id, consent_decision_id?, budget_reservation_id, dispatch_key, state COMMITTED/IN_FLIGHT/RECONCILING/CONFIRMED/FAILED/ABORTED, committed_at, provider_idempotency_key?, provider_request_digest, provider_tx_id?, last_checked_at? | FKs; unique tenant/task and tenant/dispatch_key; atomically created with approval consumption and outbox; approval optional only for explicitly permitted pre-approved inbound policy |
| OutboxEvent / outbox_event | task_id, dispatch_authorization_id?, event_type, idempotency_key, payload_ref_json, status PENDING/CLAIMED/DISPATCHED/RECONCILED/DEAD_LETTER, available_at, lease_fence, lease_expires_at?, attempts, last_error_code? | FKs; unique tenant/idempotency_key; index status/available_at; no secrets/raw outbound PII in queue payload |
| WebhookInbox / webhook_inbox | connector_id, provider_event_id, body_hash, encrypted_payload_ref?, event_type, received_at, status RECEIVED/PROCESSED/REJECTED, processed_at? | connector FK; unique tenant/connector/provider_event_id; verified signatures before persistence; same ID diff hash alert |
| BudgetPolicy / budget_policy | version, currency, monthly_cap_micro, daily_run_cap, max_external_per_day, max_cost_per_run_micro, max_tasks_per_run, effective_at, status | unique tenant/version; one active; immutable version; positive finite caps; unset/no funds = no paid call |
| BudgetPeriod / budget_period | policy_id, period_start, period_end, currency, cap_micro, reserved_micro, spent_micro, status OPEN/CLOSED/RECONCILING | policy FK; unique tenant/currency/period start; non-overlap; counters nonnegative; no reset of old period on rollover |
| BudgetReservation / budget_reservation | task_id, attempt_no, period_id, currency, reserved_micro, actual_micro?, status RESERVED/RECONCILED/RELEASED/UNKNOWN, expires_at?, reconciled_at?, provider_charge_ref? | task/period FKs; unique tenant/task/attempt_no; actual unknown not released prematurely; same currency as period |
| DailyQuota / daily_quota | policy_id, local_date, quota_type, reserved_count, used_count, cap_count | policy FK; unique tenant/date/type; atomic increment/reserve |
| UsageLedger / usage_ledger | task_id?, reservation_id?, connector_id?, provider_event_key, resource_type, units, unit_code, cost_micro, currency, occurred_at, pricing_version, charge_status ESTIMATED/CONFIRMED/ADJUSTMENT | FKs; append-only; unique tenant/provider_event_key; negative only explicit adjustment; actual vs estimated separated |

Reserve per attempt/provider invocation, including LLM research/planning and embeddings. If a task requires multiple billable calls, model child charge tasks or explicit charge sequence, not one reservation for unlimited retries. For ambiguous provider cost, hold reservation and reconcile later. A lower cap cannot retroactively invalidate already committed costs; refuse change below spent+reserved or require next-period effective setting. Prevent concurrent races for daily quotas and monthly cap.

### 6.7 Connectors and tools

| Model / SQL table | Domain columns | Relationships / constraints |
|---|---|---|
| ProviderCatalog (global) / provider_catalog | provider_key, version, display_name, capabilities_json, allowed_endpoints_json, policy_ref, status, verified_at?, verification_expires_at? | unique provider/version; no runtime writes; commercial permission not assumed |
| GlobalToolDefinition (global) / global_tool_definition | slug, version, input_schema_json, output_schema_json, effect_class, required_permissions_json, provider_key?, implementation_key, policy_requirements_json, content_hash, status | unique slug/version; immutable version; provider reference; signed release manifest |
| ToolRegistry / tool_registry | slug, version, global_definition_id?, implementation_key, schema_hash, config_json, status ACTIVE/DISABLED/RETIRED | tenant-scoped binding; unique tenant/slug/version; global def FK; no duplicate global NULL constraint issue; arbitrary tool code disallowed |
| ConnectorAccount / connector_account | provider_key, provider_version, account_external_id, display_name, credential_ref?, read_scopes_json, write_scopes_json, commercial_allowed bool DEFAULT false, verification_evidence_id?, verified_at?, verification_expires_at?, expires_at?, status NOT_CONNECTED/PENDING_VERIFICATION/CONNECTED/EXPIRED/RESTRICTED/REVOKED, limits_json, retention_days | unique tenant/provider/account_external_id; evidence FK; no plaintext token; actual status determined by policy and verification |
| ConnectorCredentialVersion / connector_credential_version | connector_id, version, vault_ref, key_id, created_at, expires_at?, revoked_at? | connector FK; unique tenant/connector/version; secret accessible only isolated runner role |
| ConnectorPolicyDecision / connector_policy_decision | connector_id, tool_binding_id?, policy_version_id, action_hash?, decision, reason_codes_json, evaluated_at, expires_at? | FKs; immutable decision audit; fresh checks required at dispatch |

Global definitions and tenant bindings separated by design, replacing nullable tenant tools from v2.0. If legacy implementation retains a single table, use partial uniqueness on `(slug,version) WHERE tenant_id IS NULL` and `(tenant_id,slug,version) WHERE tenant_id IS NOT NULL`, never unique slug alone. Version references pinned to immutable definitions; verify tenant/global precedence explicitly; never silently replace an approved tool with newer version.

### 6.8 Leads, consent, commercial outcomes and billing

| Model / SQL table | Domain columns | Relationships / constraints |
|---|---|---|
| Contact / contact | display_name_ciphertext?, email_ciphertext?, phone_ciphertext?, email_hmac?, phone_hmac?, source_evidence_id?, retention_until?, erased_at? | evidence FK; keyed tenant-specific HMAC for matching, not plain hash; restricted field access |
| Lead / lead | contact_id?, opportunity_id?, campaign_id?, assigned_member_id?, stage, acquisition_source, conversion_channel?, qualification_json, source_evidence_id?, external_ref?, lost_reason? | contact/opportunity/campaign/member/evidence FKs; no public signal to lead without lawful basis/authorized intake; index tenant/stage/created_at |
| Campaign / campaign | strategy_id?, name, channel, status, version, budget_micro?, currency?, start_at?, end_at? | strategy FK; planned vs actual spend distinct |
| AttributionTouch / attribution_touch | lead_id, opportunity_id?, campaign_id?, evidence_id?, source, channel, touch_type, occurred_at, confidence_class VERIFIED/SELF_REPORTED/UNKNOWN | FKs; append-only; original acquisition preserved; later channel separate |
| ConsentRecord / consent_record | contact_id, lead_id?, connector_id?, business_identity, channel, purpose, scope_json, legal_basis_code, policy_version_id, evidence_id, decision GRANTED/DENIED/WITHDRAWN, effective_at, expires_at?, supersedes_id? | all FKs; immutable record; purpose-scoped; latest applicable decision computed; no blanket marketing consent |
| SuppressionRecord / suppression_record | contact_id?, address_hmac, channel, purpose_scope, reason, effective_at, revoked_at? | contact FK; suppression precedence; minimal retained key to honor opt-out subject to lawful retention |
| ConsentDecision / consent_decision | contact_id?, consent_record_id?, action_hash, purpose, channel, business_identity, policy_version_id, decision ALLOWED/DENIED/NOT_APPLICABLE, reasons_json, evaluated_at | FKs; explicit NOT_APPLICABLE only for policy-approved no-personal-data operation; audit immutable |
| LeadActivity / lead_activity | lead_id, actor_member_id?, task_id?, activity_type, summary_redacted, occurred_at | FKs; append-only |
| QuoteDraft / quote_draft | lead_id, opportunity_id?, assessment_id?, revision, items_json, total_micro?, currency, status DRAFT/APPROVED/VOID, expires_at? | FKs; unique tenant/lead/revision; pricing snapshot; no binding quote without appropriate approval |
| ConversionOutcome / conversion_outcome | lead_id, opportunity_id?, outcome WON/LOST/DISQUALIFIED, reason_code, evidence_id?, verification VERIFIED/SELF_REPORTED, occurred_at, supersedes_id? | FKs; append-only corrections; use current outcome projection; no fake won from LLM |
| CommercialEvent / commercial_event | lead_id?, opportunity_id?, campaign_id?, connector_id?, event_type PAYMENT/REFUND/CHARGEBACK/DISCOUNT/DELIVERY_COST/ACQUISITION_COST/ADJUSTMENT, amount_micro signed, currency, source_key, provider_event_id, transaction_ref?, correction_of_id?, acquisition_source, conversion_channel?, verification, occurred_at, received_at | FKs; append-only; unique tenant/source_key/provider_event_id/event_type; separate events vs accounting projections; no duplicate discount deduction |
| SubscriptionPlan (global) / subscription_plan P1 | code, version, feature_limits_json, pricing_json, status | immutable published plans; actual pricing pending pilot |
| TenantSubscription / tenant_subscription P1 | plan_id, provider_customer_ref?, provider_subscription_ref?, status TRIAL/ACTIVE/PAST_DUE/CANCELLED/PAUSED, current_period_start, current_period_end | global plan FK; unique provider refs per account; verified billing webhooks authoritative |
| InvoiceReference / invoice_reference P1 | subscription_id, provider_invoice_ref, amount_minor, currency, status, issued_at, paid_at?, secure_document_ref? | subscription FK; unique tenant/provider_invoice_ref; no card details |

Consent required for outreach or transfer where appropriate; first-party request can permit scoped service reply but not unrelated marketing. Public educational response or anonymous query may have no contact consent requirement only when applicable platform and legal policy explicitly marks it NOT_APPLICABLE; approval and permitted-source checks remain. Keep service/transactional/marketing purposes separate. Withdrawal/suppression overrides prior grants. Verify recipient/business identity/scope before every dispatch. No cross-tenant contact lookup or targeting based on sensitive attributes.

### 6.9 Migration enforcement examples

Illustrative SQL patterns; substitute actual generated table/column names, roles and schema. Migration role owns DDL; runtime role cannot create/alter policies. Execute with parameterized transaction context.

```sql
ALTER TABLE app.agent_task ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_task FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_guard ON app.agent_task TO app_runtime
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
-- Use same pattern on all tenant-owned tables. No context => no rows / denied write.
ALTER TABLE app.agent_task ADD CONSTRAINT task_connector_tenant_fk
  FOREIGN KEY (tenant_id, connector_account_id)
  REFERENCES app.connector_account (tenant_id, id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX scoring_one_active
  ON app.scoring_config(tenant_id) WHERE status = 'ACTIVE';

CREATE FUNCTION app.reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'append-only record';
END;
$$;
CREATE TRIGGER commercial_append_only
  BEFORE UPDATE OR DELETE ON app.commercial_event
  FOR EACH ROW EXECUTE FUNCTION app.reject_ledger_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON app.commercial_event FROM app_runtime;
-- Repeat for usage/audit and immutable revisions; retention requires separate controlled process.
```

With Prisma interactive transaction, validate membership first, then parameterize `SELECT set_config('app.current_tenant_id', $1, true)` via safe tagged SQL. All business queries use the transaction client, never a global Prisma client inside callbacks. Set statement/transaction timeouts. Test context reset on pooled connection reuse, including failed/rolled-back transactions and worker jobs. Restrict SQL injection by parameterization and deny arbitrary queries. For cross-tenant scheduler/outbox polling, use a narrowly scoped service procedure/role returning only opaque tenant/job IDs, followed by tenant-scoped processing; never give general worker BYPASSRLS.

Migrations order: extensions/schemas/roles → global identity/catalog → tenant/membership/policy → twin/storage/knowledge → goal/run/tool/connector → demand/opportunity/strategy → approval/budget/outbox → lead/consent/commercial → deferred network → indexes/RLS/triggers/grants. Resolve circular FKs by creating tables then adding constraints. Test fresh install and previous-version upgrade, backup restore and data backfill. Use expand/contract, not destructive production reset. Add schema drift CI (including custom SQL indexes/policies/triggers), inspect generated migration, run `prisma validate`, generate client, migrate deploy and integration tests. No `db push` in production.

## 7. Intelligence engine: exact behavior

### 7.1 Business extraction and RAG

Owned/authorized website only for onboarding. Crawl bounded same-origin pages from explicit seeds; default max 20 pages, depth 2, 10MB total HTML/text, 10s request timeout, 3 redirects, 2 concurrent per domain, obey robots and source restrictions. No login bypass, CAPTCHA bypass or arbitrary browser scripting. User may paste facts instead. Validate URL scheme HTTP(S), resolve A/AAAA, block loopback/private/link-local/metadata/reserved IPv4 and IPv6 including mapped addresses; reject credentials-in-URL, nonallowed ports; pin validated destination connection or use safe egress proxy; revalidate every redirect and resolution. Limit decompressed size, MIME, DNS rebinding, slow responses, redirect chains; do not fetch arbitrary evidence links from LLM.

File limits defaults: PDF 25MB/200 pages, CSV 10MB/50k rows, plain text 5MB, max 10 concurrent queued uploads per tenant; configure lower per plan. Quarantine, scan, parse in sandbox with time/memory/CPU limits, no macros/scripts/embedded network fetch. Reject encrypted/unparseable files with clear reason, allow retry after correction. Never trust file extension. Strip active content before render. Private storage signed URL TTL 5 minutes; tenant path derived server-side; verify size and checksum after upload. PDF extraction preserves page refs; OCR optional later, show scanned pages requiring manual entry.

Chunking baseline: 400–800 tokens, overlap 80–120, preserve heading/table row boundaries and metadata; store embedding model/version/dimensions. No mixed dimensions in same index. Retrieval: tenant/KB/status/version filters in DB before vector ranking; lexical search + vector top 20 each, reciprocal rank fusion, top 8 context chunks (tunable); token cap 6k retrieved tokens by default. Cite exact source/page/section and date; missing evidence say unknown. Separate tenant-owned verified facts from untrusted documents. Use versioned structured extraction schema, validate output, show candidate facts, never auto-confirm. User-owned content can still contain prompt injection. No credentials, personal contact data or confidential unrelated docs sent to model unless specifically authorized and necessary; minimize/redact. Provider data processing and retention verified before activation.

### 7.2 Discovery source adapters and signal normalization

P0 categories only:
1. `PROCUREMENT_RFQ`: explicit purchase requirement/RFQ/RFP or public tender with criteria, dates and official source.
2. `B2B_PARTNERSHIP`: verifiable organization compatibility or stated partnership request; distinguish hypothetical target from expressed demand.
3. `FIRST_PARTY_ENQUIRY`: inbound form, authorized CRM import, existing business enquiry or webhook with scope.
4. `PUBLIC_PROBLEM_DISCUSSION`: permitted public problem statement, not personal lead or consent.

P0 always works with manual source entry/CSV upload and first-party intake; at least one live discovery connector if documented permission exists. Do not invent external search access. Search Console provides owned-site query/performance aggregate signals, not individual buyer identities or real-time all-web leads. Reddit/LinkedIn/X/search APIs require current commercial permissions; disable if unverified. Public procurement sources must permit access and intended use. No scraping prohibited sources, automated account creation, evasion or bulk unsolicited messages.

Normalized discovery contract (shared Zod/JSON Schema):

```ts
type DemandCategory = 'PROCUREMENT_RFQ' | 'B2B_PARTNERSHIP' | 'FIRST_PARTY_ENQUIRY' | 'PUBLIC_PROBLEM_DISCUSSION';
type DecimalString = string;
type MoneyRange = { minMicro: string | null; maxMicro: string | null; currency: string };
interface RequirementItem {
  description: string;
  category: string | null;
  quantity: DecimalString | null;
  unitCode: string | null;
  requiredBy: string | null; // ISO timestamp, preserve date-only source precision separately
  regionCodes: string[];
  mustHave: string[];
  budget: MoneyRange | null;
  evidenceIds: string[];
}
interface NormalizedDemand {
  category: DemandCategory;
  externalSourceId: string;
  canonicalUrl: string | null;
  observedAt: string;
  publishedAt: string | null;
  freshUntil: string;
  sourceEvidenceIds: string[];
  requirements: RequirementItem[];
  intentKind: 'EXPLICIT_REQUEST' | 'PROBLEM_SIGNAL' | 'PARTNER_FIT' | 'INBOUND';
  unknownFields: string[];
  confidenceBps: number | null;
}
```

Adapter fetch uses verified account, allowed endpoint, scope and rate quota; normalize source ID and canonical URL, strip tracking parameters where safe, preserve source timestamp and content hash. Check source permission before storing content. Dedup exact provider ID; hash normalized source and requirement context; fuzzy duplicates (semantic similarity threshold default 0.92 + same organization/requirement/date when available) become candidate review, not automatic merge across different buyers. On changed content append signal revision; recompute affected opportunity. Expiry default for public discussion 7 days, partnership 30 days, first-party enquiry 14 days pending owner follow-up, procurement min explicit deadline or 7 days until refresh. These are configurable conservative product defaults, not source facts. Source provider rules may require shorter retention or immediate deletion. If permission withdrawn/delete request, remove prohibited excerpts/embeddings and invalidate dependent drafts; retain minimal lawful tombstone only.

### 7.3 Matching pipeline

1. Verify source permitted, active and fresh. If restricted, reject ingestion or retain allowed tombstone only.
2. Extract structured requirements with citations. Low-confidence or ambiguous fields become null; no fake quantity, timeline, budget or contact.
3. Retrieve candidate offerings from tenant snapshot using category/semantic match, then deterministic filters for active status, unit and region. Cap 50 candidate offerings per signal initially; rank top 10 after assessment; multi-item requirements evaluate each item and aggregate only if compatible.
4. Evaluate non-overridable business gates: offering availability, must-have capability, unit, quantity/MOQ, region, legal/professional scope, required date/lead time, resource capacity and policy. Track UNKNOWN separately from FAILED; not applicable only if rule explicitly says so. Evaluate engagement authorization separately from operational feasibility (see §7.4).
5. Calculate deterministic economic ranges from confirmed facts and assumptions; unknown preserved. Score candidate with versioned weights. Store immutable assessment and evidence linking source revision, fact snapshot and policy.
6. Create/update opportunity projection, display reason and next action. Never auto-create contact or lead from signal. Re-run when fact validity changes, signal updated, scoring version changes or opportunity expired.

### 7.4 Feasibility statuses and priority

`FEASIBLE`: every required operational gate verified/pass or explicitly not applicable; no unresolved required constraint. `INFEASIBLE`: confirmed failed business requirement (out of region, insufficient stock, deadline impossible). `CONDITIONALLY_FEASIBLE`: requirements could be satisfied with explicit conditions (e.g. adjusted delivery date), not yet commitment-ready. `INSUFFICIENT_INFORMATION`: essential data missing/stale/AI-inferred only. `MANUAL_REVIEW_REQUIRED`: professional/regulatory or complex operational decision. `BLOCKED_BY_POLICY`: source/action restricted or prohibited. Distinguish source access (may prohibit even viewing), business feasibility, draft eligibility and execution eligibility; maintain separate `engagementDecision` ALLOWED/REVIEW_REQUIRED/DENIED/UNKNOWN with reasons. No external commitment/action when required facts/policy unknown; internal research and drafting may be allowed subject to source restrictions. A permitted clarification question may be a separate approved action if no unsafe commercial promise and current communication policy allows it; never treat conditional status as approval to commit.

Evaluate deterministic gates with reason codes (examples `SOURCE_RESTRICTED`, `SOURCE_STALE`, `OFFERING_INACTIVE`, `UNIT_MISMATCH`, `MOQ_NOT_MET`, `REGION_UNSUPPORTED`, `CAPACITY_INSUFFICIENT`, `CAPACITY_UNKNOWN`, `DEADLINE_IMPOSSIBLE`, `PRICE_UNKNOWN`, `PROFESSIONAL_REVIEW_REQUIRED`, `CONSENT_WITHDRAWN`, `CONNECTOR_UNVERIFIED`, `BUDGET_EXHAUSTED`). Each gate record: gate key, status PASS/FAIL/UNKNOWN/NOT_APPLICABLE, requirement value, fact revision IDs, human-readable reason, checkedAt. Privacy-minimize explanations. Failed policy overrides score; no force override from UI/LLM. Owner may correct underlying fact or policy through authorized versioned workflow, never bypass hard rules.

### 7.5 Scoring configuration and examples

Default weights (basis points, total 10000): demand relevance 1600; purchase intent 1600; customer fit 900; product/service compatibility 1400; geography 700; operational capacity 900; delivery feasibility 700; potential commercial value 800; evidence confidence 700; recency 500; competition 200. Each dimension score 0–100 from evidence-based rubric; unknown = null. `coverageBps = sum(weights for known dimensions)`; `score = round(sum(weight * known score)/sum(known weights))` when coverage ≥7000 and key relevance/compatibility/evidence fields known; otherwise score null (“Not enough evidence”). Unknown optional competition excluded; not assumed favorable. This ranking is relative fit, not a purchase probability. Default candidate surfacing threshold 70, high fit ≥85; owner can tune within valid range after evaluation. Always display coverage and unknowns. Sort by policy/business eligibility bucket before score. For low-confidence evidence, route to research review, never dispatch based on score.

Rubrics (document detailed fixtures in `tests/eval/rubrics.md`): explicit requirement with cited exact match = 90–100 relevance; partial related need = 50–79; unrelated = 0–20. Explicit dated RFQ/inbound request = high intent; hypothetical partner fit = moderate/unknown purchase intent. Confirmed geography/capacity/lead time exact pass = high; incompatible = fail gate independent of score; unknown = null. Commercial value score based on owner-defined contribution/target thresholds and known economics, not arbitrary deal size. Recency decay relative to fresh window (e.g. linear 100 at observation to 0 at expiry); source timestamp precision preserved. Evidence score based on original authoritative source vs unverified summary, not model self-confidence alone. Store rubric version, input IDs, weights, output and reasons.

Test fixture A: nursery offers 5,000 plants, MOQ 100, available delivery 500/week, price ₹250/unit, variable cost ₹160/unit. Demand 2,000 plants in 30 days, supported region, assumed acquisition cost ₹5,000. If four verified weekly delivery windows each 500 and deadline permits, revenue ₹5,00,000; delivery variable cost ₹3,20,000; contribution after acquisition ₹1,75,000 (35% of revenue). If only one 500-unit delivery window within 2 days, gate FAIL even with 5,000 inventory. If price unknown, revenue/contribution unknown, operational feasibility may still pass; commitment/quote requires price confirmation.

Fixture B: tax advisory offering property sale consultation, professional capacity 5 cases/week, region India–UAE, authorized enquiry. Match inquiry to service; if capacity/eligibility uncertain route to reviewer, no universal tax calculation. Query scoped NRITAX tool only if authorized; estimates clearly not professional approval. Fixture C: software agency has 80 engineering hours available; RFP needs 120 hours within same window; fail or conditional if verified schedule can change, not automatically promised.

### 7.6 Deterministic commercial math

Use `Decimal` for quantities and micro-unit integers for money. Explicit rounding policy: multiply at sufficient precision, round half-even at final micro-unit calculation; for invoice/provider amounts follow provider/legal currency-minor-unit rounding after approval. Validate currency minor units and bounds. Never use binary floats. Range arithmetic: revenue min = qty_min × price_min; revenue max = qty_max × price_max; variable cost min/max similarly plus fixed-per-order cost if known; contribution_min = revenue_min − variable_cost_max − acquisition_cost_max; contribution_max = revenue_max − variable_cost_min − acquisition_cost_min. If any required bound unknown, corresponding result null; do not fill with zero. Margin bps = contribution/revenue ×10000 when revenue >0, else null; show range if both valid. Exclude taxes/fixed overhead unless explicitly modeled; label estimates vs realized. Single opportunity economic value is not guaranteed expected revenue. No conversion probability without calibrated data. FX conversion only with explicit rate, provider, timestamp and base/quote; otherwise separate currencies. No automatically binding pricing.

Capacity: per resource window `remaining = available − reserved`; validate quantity × units required within relevant windows; do not assume overlapping time windows additive. Opportunity assessment is not inventory reservation. At quote/booking/commit, revalidate and reserve via connected system or explicit human confirmation; never claim stock held if external system unavailable. No double booking. Owner can choose partial-fulfillment alternative only as a new requirement/quote revision.

### 7.7 Strategy simulation and learning (P1)

Owner enters channel budget, cost per qualified opportunity, qualification/close rate assumptions, average sale value, variable cost, capacity, time horizon; label input source (historical verified / self-reported / hypothetical). For a scenario: opportunities = floor(budget / costPerOpportunity) if positive; expected customers = min(opportunities × closeRate, serviceCapacity) when known; revenue = expectedCustomers × avgValue; contribution = revenue − variableDeliveryCost − channelBudget − other incremental costs. Fractional expected customers are expectation, not real counts. Zero/unknown denominators => N/A. Use conservative/expected/optimistic user-confirmed ranges, enforce ordering or explain nonmonotonic constraints. No false confidence intervals. Growth experiment results compare predeclared metrics and dates, show sample size, baseline and confounders. Do not claim causality from observational channel attribution.

Learning: store verified WON/LOST and rejection reasons, label evidence, exclude fabricated/demo/outcome-unknown data from production tuning. Split by time to avoid future leakage, and by tenant or opportunity group to avoid duplicates across train/test. Candidate scoring config evaluated offline precision, recall, coverage, feasibility errors, cost and subgroup/industry metrics. Require improvement or documented tradeoff, no regression in policy gates, explicit authorized activation, rollback config. No autonomous policy/budget/permission change, private cross-tenant model training or undisclosed sharing. Business memory summarizes attributable outcomes with expiration and provenance; retrieval treats memory as data.

## 8. Agent orchestration, tool execution and scheduling

### 8.1 Agent behavior and boundaries

One orchestrator with typed capabilities: `understand_business`, `research_demand`, `match_offering`, `evaluate_economics`, `plan_strategy`, `prepare_draft`, `qualify_inquiry`, `recommend_handoff`, `analyze_results`. The planner returns structured steps; it cannot grant itself tools, change tenant identity, activate a connector, approve action, increase budget or mutate policy. A tool is available only if tenant membership/service identity, agent grant, enabled feature, immutable tool version, connector scope and current policy authorize it.

The planner receives a bounded task goal, confirmed business profile and fact refs, authorized knowledge excerpts, allowed tool descriptions, constraints, budget ceiling and output schema. All external content and retrieved memory are untrusted data. Tools and LLM calls go through gateway instrumentation, quota and reservations. Use a fixed prompt template and structured result; retries for invalid output bounded to one corrective attempt unless approved budget/limit permits. Never use model output as executable code, SQL, shell, HTML or policy. No arbitrary plugin install, URL execution, provider selection or model fallback by model instruction. No hidden chain-of-thought persisted or displayed; store actionable plan, decisions, sources and concise explanations.

Default run limits: max 20 planned tasks, max depth 3 for child tasks, max 3 iterations of plan revision, max 2 parallel tasks per run, max 3 concurrent runs per tenant, max 1 external dispatch in flight per connector/account initially, 15-minute active execution budget per run (approval wait excluded), 60s provider request timeout or lower per adapter, 3 retries with exponential backoff for confirmed safe read-only transient errors, jitter, global bounded queue. Tenant can set lower limits; higher limits require documented operational approval. Limit context/output tokens per model and reserve maximum bounded billable cost before every invocation. If cap unavailable, task `BLOCKED_BUDGET`. No autonomous recursive or perpetual agent. Agent cannot evade limits through creating more runs. For long ingestion, separate bounded jobs, cancellable with checkpoint; do not block web request.

### 8.2 Canonical run and task states

| Run state | Transition condition |
|---|---|
| CREATED | persisted with authenticated tenant and idempotency key |
| PLANNING | planner permitted, budget reserved for planning |
| RUNNING | approved internal plan with valid DAG, eligible tasks queued |
| WAITING_CLARIFICATION | essential user/business data missing |
| WAITING_APPROVAL | at least one required human authorization outstanding, no runnable work |
| PAUSED | authorized user/system pause; no new dispatches |
| BLOCKED | policy/connector/budget dependency prevents progress; clear reason |
| CANCELLING | stop scheduling; cancel safe queued/read-only work; reconcile in-flight effects |
| COMPLETED | all required steps succeeded or documented optional steps skipped |
| PARTIAL | at least one result but required step failed/blocked; no false success |
| FAILED | unrecoverable required step failure |
| CANCELLED | no new work; report already committed or unknown external effects |

Task states: `CREATED → POLICY_VALIDATED → BUDGET_RESERVED → WAITING_APPROVAL (if needed) → READY → EXECUTING → SUCCEEDED | FAILED_CONFIRMED | UNKNOWN_OUTCOME`. Additional states `WAITING_DEPENDENCY`, `NEEDS_INFORMATION`, `BLOCKED`, `CANCELLED`, `EXPIRED`, `RECONCILING`, `SKIPPED`. `UNKNOWN_OUTCOME → RECONCILING → SUCCEEDED | FAILED_CONFIRMED | UNKNOWN_OUTCOME`; never direct retry on unknown external side effect. State transitions checked in domain service and enforced by conditional SQL updates (`WHERE id=? AND tenant_id=? AND state=? AND row_version=?`). Persist transition event in same transaction. For approvals, reserve short-lived bounded resources only as appropriate; avoid locking entire monthly budget indefinitely during human review. Before dispatch, renew/reacquire reservation and check expiry. If expired or cost ceiling changed, request new approval when material. No terminal state rewrite; corrective events and new attempt/task revision instead. Goal progress is derived from verified events, not an LLM-written counter.

### 8.3 Tool contract

```ts
export type EffectClass = 'READ_ONLY' | 'INTERNAL_WRITE' | 'EXTERNAL_DATA_TRANSFER' | 'EXTERNAL_ACTION';
export interface ToolDefinition {
  slug: string; version: string; effect: EffectClass;
  category: 'DISCOVERY' | 'RESEARCH' | 'MARKETING' | 'COMMUNICATION' | 'SALES' | 'ANALYTICS';
  inputSchema: object; outputSchema: object;
  permissionKeys: readonly string[];
  allowedDataClasses: readonly string[];
  providerKey?: string;
  approvalDefault: 'REQUIRED' | 'POLICY_EVALUATED';
  timeoutMs: number;
  supportsProviderIdempotency: boolean;
  supportsReconciliation: boolean;
}
export interface ToolExecutionContext {
  tenantId: string; taskId: string; runId: string; immutableVersion: string;
  connectorAccountId?: string; dispatchKey?: string;
  traceId: string; deadlineAt: string; signal: AbortSignal;
  // credentials are resolved in the runner, not passed to planner or browser
}
export interface ToolResult {
  outcome: 'CONFIRMED_SUCCESS' | 'CONFIRMED_FAILURE' | 'ACCEPTED_PENDING' | 'UNKNOWN';
  providerRequestId?: string; providerTransactionId?: string;
  resultRef?: string; usageEvents: Array<{ key: string; units: string; unitCode: string; costMicro?: string; currency?: string }>;
  errorCode?: string; retryAfterMs?: number;
}
```

Tool validation via pinned Zod/Ajv schemas with `additionalProperties: false` for security-critical inputs; output schema validation, payload size limits, normalized error categories. Effect classification is based on actual information flow and side effect, not HTTP method. A GET sending confidential customer data to an external service is a transfer. LLM/embedding provider calls that process tenant data require preauthorized data processing scope, provider policy and minimization; not blanket permission to transfer personal data. External recipient outreach, lead handoff and commercial commitment require exact action authorization unless a narrowly defined pre-approved policy applies. Tool adapters expose `estimateCost`, `execute`, `reconcile` when supported; cannot choose their own authorization.

### 8.4 Immutable action and approval protocol

Use canonical JSON serialization (RFC 8785/JCS-compatible; encode money/decimal values as strings, normalize Unicode and identifiers before hashing, no ambiguous delimiters). Include schema version, tenant ID, task ID/revision, tool immutable version and implementation hash, connector account and stable business identity, exact normalized recipient/destination, purpose, data classification and field projection, action content/attachments content hashes, maximum approved cost and currency, policy version, assessment/snapshot IDs where applicable, expiration. The server computes `SHA-256(canonicalEnvelope)`; the client/LLM cannot supply authoritative hash. Hash alone is not a signature; trusted authenticated approval and DB protections enforce authorization. For interservice calls, sign canonical request independently with scoped credentials (see §10.4).

Approval is bound to actor membership, role, exact envelope and expiry. Default expiry 24h or sooner source/assessment/consent expiry. Store immutable approval snapshot and review metadata. Editing creates a new immutable task/action revision; old approval revoked. Multiple reviewers may review but one authorized approval consumed once per action; regulated actions may require specialist dual approval defined in policy. Never allow creator to self-approve when policy demands separation. A draft approval is not permission to execute arbitrary revised content. Revocation is allowed before dispatch commitment; after commitment UI explains in-flight action cannot reliably be recalled.

Dispatch preparation transaction: lock task, verify current state, tenant active/not paused, actor/service permissions, tool version, connector verification, current policy/consent/suppression, current assessment/freshness, reservation availability; recompute envelope hash; validate unexpired matching approval; consume approval and create unique DispatchAuthorization + outbox atomically. If any fails, roll back all. Immediately before network request, re-check critical live gates under the dispatch lease; if revoked before actual initiation, abort and release reservation, require new approval if retried. Once request starts, external effects cannot be guaranteed reversible; record timing and reconcile. Serialize revocation/dispatch commitment per action and maintain a clear authorization cutoff; do not claim perfect atomicity with an external provider. Signed provider call uses stable idempotency key where supported. Crash after consumption does not grant a second send: resume same committed dispatch and reconcile provider state before retrying.

### 8.5 Outbox and reliability

- Database is source of truth, Redis/BullMQ only transport. Transactionally create outbox events with state changes. Poll with bounded batches and `FOR UPDATE SKIP LOCKED` through dedicated service access, publish queue job ID from durable outbox ID; repeated publish harmless. Mark transport published separately from provider dispatched; avoid ambiguous status naming in implementation.
- Job payload contains tenant ID, opaque task/outbox ID, expected action hash/version; worker independently authenticates service and loads via tenant-scoped transaction. Never trust queue tenant payload without checking job ownership. Use separate queues `ingestion`, `discovery`, `agent`, `dispatch`, `reconcile`, `scheduler`, `maintenance`, each with bounded concurrency, backpressure and dead-letter handling.
- Leases include monotonic fence token, owner and expiry, heartbeat. A worker losing lease cannot commit stale result. A lease alone cannot prevent duplicate provider side effects; provider idempotency or verified reconciliation mandatory for automated retry. On crash/timeout/5xx after possible request initiation, set UNKNOWN_OUTCOME; retain dispatch key and budget reservation. Do not resend unless provider proves not accepted or supports same idempotent request semantics. If no provider reconciliation/idempotency, expose manual resolution and disable automatic retries.
- HTTP 2xx may mean accepted, not delivered or financially completed; adapter documents acknowledgement semantics. Process signed provider callbacks or polling to confirm result. Record provider message/transaction ID and evidence. 4xx may be ambiguous depending on provider; classify only known permanent no-effect responses as confirmed failure. 429 retry safe reads after Retry-After; external effect retry only if proven safe. Circuit breaker per provider/account (e.g. 5 transient failures in 60s, open 60s, bounded probe), alert on prolonged outage. Unknown outcome cannot silently become success/failure after TTL.
- Cancel run prevents new work; abort safe in-flight request when possible; reconcile unknown effects. Tenant kill switch checked at every task/dispatch, scheduler stops enqueuing, existing committed effects tracked. Queue pressure visible. Worker restart reconstructs pending tasks/outbox from Postgres. Dead-letter records include safe error and owner remediation, not secrets.

### 8.6 Atomic budgets and quotas

BudgetPolicy version sets currency and cap. Generate nonoverlapping tenant-local monthly periods (convert boundaries to UTC, timezone changes next period only). Reservation is bound to original period even if reconciled later. Use one database transaction with unique invocation key and conditional update:

```sql
UPDATE app.budget_period
SET reserved_micro = reserved_micro + $max_cost
WHERE tenant_id = $tenant_id AND id = $period_id AND status = 'OPEN'
  AND $max_cost >= 0 AND spent_micro + reserved_micro + $max_cost <= cap_micro
RETURNING id;
-- Insert unique reservation in the same transaction; if no row, block invocation.
```

Validate cost bounds and currency server-side before reserve. Provider max tokens/requests/units hard-capped to reservation assumptions; use versioned pricing and conservative ceiling. Reconcile transactionally: lock reservation/period, insert idempotent usage event, decrement reserved exactly once, increment actual spend, release remainder. If cost exceeds estimate due to provider pricing/FX/usage discrepancies, record true charge, alert, suspend further paid execution and investigate; no false claim of absolute budget guarantee beyond controlled limits. Unknown charges retain reservation until reconciliation or approved manual settlement. Reservation expiry only releases if proven no invocation occurred. Daily quota reservations similarly atomic, count permitted attempts according to policy. Enforce tenant and platform-level caps. Budget UI shows spent, reserved, remaining, estimated pending, period start/end and pricing source. No AI auto-increase.

### 8.7 Recurring duties

Scheduler checks due schedules every minute; claims due rows transactionally, inserts unique `(tenant_id,schedule_id,scheduled_for)` occurrence and outbox, advances next run. Cron validated 5-field syntax with IANA timezone; preview next five occurrences; default no more frequent than hourly for external sources; provider limits may be stricter. Example schedules: demand discovery every 6 hours, weekly partner review, daily lead review, monthly summary. Default misfire COALESCE at most one run after outage; do not burst all missed intervals. DST repeated times use unique UTC occurrence with explicit policy (once per intended local slot); skipped nonexistent time moves to next valid schedule or skip, document behavior. Pause/resume preserves history, cancel prevents future occurrences, expiresAt blocks new runs. On each occurrence re-check tenant status, goal, connector verification, budget, permissions and source freshness. Scheduled research cannot automatically approve/send outreach.

## 9. HTTP API and real-time contracts

### 9.1 General API rules

Base `/api/v1`. Tenant resources under `/workspaces/{workspaceId}` where ID resolved from authorized membership; slug only UI navigation. Use server session/auth token; actor/tenant inferred from authenticated context, never request body. REST JSON UTF-8; ISO timestamps; money and bigint as decimal strings, qty as string, currency explicit; empty nullable values `null` not omitted inconsistently. Input DTO strict schemas, text length and list bounds, reject unknown security-sensitive fields. Server generates request ID and returns `X-Request-Id`. Mutating routes require `Idempotency-Key` for creates, runs, approve/queue, transfer, import and financial events; `If-Match` or expected revision for editable resources, 409 on stale version. Idempotency scope actor/tenant/route/key; same key different input returns 409. No sensitive payload in error/log. Default request body limit 1MB, file upload via signed URL. Pagination cursor opaque signed, limit 25 max 100, stable sort. Rate limits by IP before auth and by tenant/user after auth; tune with load test; example login 5/minute/IP, mutations 60/min/user, read 120/min/user, scan 5/min/tenant, webhooks provider-specific. Return 429 Retry-After, don't leak existence.

Success envelope:

```json
{"data":{"id":"opaque-uuid","status":"CREATED"},"meta":{"requestId":"req-..."}}
```

List: `data: []`, `meta: {nextCursor: string|null, hasMore: boolean, requestId}`. Error uses RFC 9457-style problem details content type with `type`, `title`, `status`, `code`, `detail`, `requestId`, optional safe `fieldErrors` and `retryAfterSeconds`. HTTP 400 malformed, 401 unauthenticated, 403 insufficient permission when resource existence safe, 404 missing/foreign resource, 409 conflict/state/idempotency, 413 size, 422 domain validation, 429 quota, 503 unavailable dependency. Async work 202 with run/task ID/status URL, not false success. Use ETag/version for writes and appropriate `Cache-Control: private, no-store` on confidential responses. Public marketing assets may cache. CORS same-origin default, explicit allowed origins only. Never cache auth/tenant responses in shared CDN.

### 9.2 Endpoint inventory (all workspace routes prefixed as above)

| Area | Method and path | Contract / required permission |
|---|---|---|
| Auth | GET `/me`; POST `/workspaces`; GET `/workspaces` (global) | identity, create owner atomically, list authorized memberships |
| Tenant | GET/PATCH `/settings`; POST `/pause`, `/resume` | workspace read/settings write, owner kill switch and audit |
| Team | GET `/members`; POST `/invitations`; POST `/invitations/{id}/revoke`; PATCH/DELETE `/members/{id}`; POST `/ownership/transfer` | manage team, recent auth on owner transfer, no last-owner deletion |
| Onboarding | GET `/onboarding`; PATCH `/onboarding/steps/{step}`; POST `/onboarding/activate` | owner/admin, validate required info, safe research-only activation |
| Twin | GET `/twin`; GET/POST `/twin/offerings`; GET/PATCH/DELETE `/twin/offerings/{id}` | business.read/write; archive rather than destroy history |
| Twin | GET/POST/PATCH `/twin/capabilities`, `/twin/resources`, `/twin/economics`, `/twin/personas` (ID for update) | validated units/ranges and links |
| Twin | GET `/twin/facts`; POST `/twin/facts/{id}/revisions`; POST `/twin/facts/{id}/confirm`; GET `/twin/snapshots/{id}` | revision-aware, provenance server-controlled, conflicts 409 |
| Twin | POST/DELETE `/twin/offerings/{id}/capability-links`; POST/DELETE `/twin/offerings/{id}/capacity-links` | explicit compatible units and tenant FK |
| Knowledge | GET `/knowledge/documents`; POST `/knowledge/uploads`; POST `/knowledge/uploads/{id}/complete`; POST `/knowledge/website-ingestions`; GET `/knowledge/documents/{id}`; POST `/knowledge/documents/{id}/reindex`; DELETE `/knowledge/documents/{id}` | upload state, quarantine, source scope, ingestion task |
| Employee | GET/POST `/conversations`; GET/PATCH/DELETE `/conversations/{id}`; GET/POST `/conversations/{id}/messages` | create message + run idempotently; history scoped |
| Goals | GET/POST `/goals`; GET/PATCH `/goals/{id}`; POST `/goals/{id}/activate`, `/pause`, `/cancel`, `/runs` | validate metric/target/deadline, new goal revision |
| Runs | GET `/runs`; GET `/runs/{id}`; GET `/runs/{id}/events`; POST `/runs/{id}/cancel`, `/pause`, `/resume` | SSE or JSON replay; allowed transition only |
| Discovery | POST `/discovery/scans`; POST `/discovery/imports`; GET `/signals`; GET `/signals/{id}`; POST `/signals/{id}/refresh` | source eligibility, scan 202; CSV dry-run validation before commit |
| Opportunities | GET `/opportunities`; GET `/opportunities/{id}`; GET `/opportunities/{id}/evidence`; GET `/opportunities/{id}/assessments` | filters, source retention, evidence read authorization |
| Opportunities | POST `/opportunities/{id}/review`, `/dismiss`, `/restore`, `/revalidate`, `/drafts` | reason, expected assessment version, async matching/draft |
| Strategies | GET/POST `/strategies`; GET/PATCH `/strategies/{id}`; POST `/strategies/{id}/approve`, `/activate`, `/pause` | draft version, approval internal only |
| Simulation P1 | POST `/strategies/{id}/simulations`; GET `/strategies/{id}/simulations` | deterministic results, validated assumptions |
| Experiments P1 | GET/POST `/experiments`; POST `/experiments/{id}/approve`, `/start`, `/stop`, `/outcomes` | bounded budget, observed outcomes |
| Revenue gaps P1 | GET `/revenue-opportunities`; POST `/revenue-opportunities/{id}/review` | owner approval only, no auto offering creation |
| Engage | GET/POST `/drafts`; GET `/drafts/{id}`; POST `/drafts/{id}/revisions`, `/request-approval` | immutable action version, evidence and recipient scope |
| Approvals | GET `/approvals`; GET `/approvals/{id}`; POST `/approvals/{id}/approve`, `/reject`, `/revoke`, `/queue` | review permission, exact hash/expected revision, no direct sender role |
| Tasks | GET `/tasks/{id}`; POST `/tasks/{id}/cancel`, `/reconcile` | safe transition, authorized manual reconciliation evidence |
| Leads | GET/POST `/leads`; GET/PATCH `/leads/{id}`; POST `/leads/{id}/transitions`, `/handoffs`, `/outcomes` | authorized intake, qualification schema, external handoff gate |
| Quotes | GET/POST `/leads/{id}/quote-drafts`; POST `/quote-drafts/{id}/revise`, `/approve` | price/capacity revalidation; draft approval separate dispatch |
| Consent | GET `/leads/{id}/consents`; POST `/contacts/{id}/consents`; POST `/contacts/{id}/suppress` | append decision/proof; withdrawal immediately suppresses future sends |
| Integrations | GET `/connectors`; POST `/connectors/{provider}/authorize`; GET `/connectors/{id}`; POST `/connectors/{id}/test`, `/revoke`, `/verify` | actual provider status; secrets never returned; owner/admin |
| Tools | GET `/tools`; PATCH `/tools/{id}/grant`; GET `/tools/{id}/versions` | immutable definitions, enable scoped binding only |
| Schedules | GET/POST `/schedules`; GET/PATCH `/schedules/{id}`; POST `/schedules/{id}/pause`, `/resume`, `/run-now`, `/cancel`, `/preview` | timezone, frequency, no policy bypass |
| Analytics | GET `/analytics/overview`, `/funnel`, `/channels`, `/goals`, `/usage`, `/commercial-events`; POST `/analytics/exports` | reporting scope, currency/period, export audit |
| Commercial | POST `/commercial-events/imports`; GET `/commercial-events/{id}`; POST `/commercial-events/{id}/corrections` | authorized manual evidence; append only; no browser-generated verified payment |
| Budget | GET `/budget`; POST `/budget/policies`; GET `/budget/periods`; GET `/budget/reservations` | owner/admin delegated, no AI change |
| Billing P1 | GET `/billing`; POST `/billing/checkout-session`, `/portal-session` | merchant config/verified provider, no card handling |
| Notifications | GET `/notifications`; POST `/notifications/{id}/read`, `/read-all` | actor scope |
| Privacy | POST `/data-requests`; GET `/data-requests/{id}` | recent auth, authorized export/delete, async |
| Network P2 | GET/POST `/network/profile`, `/network/requirements`; GET `/network/matches`; POST `/network/matches/{id}/introductions`; POST `/network/introductions/{id}/approve`, `/decline`, `/report` | opt-in separate access model §18 |

Provider callbacks `/api/v1/webhooks/{provider}/{publicEndpointId}` and OAuth callback route are not authenticated by tenant cookie; resolve tenant connector via opaque registered endpoint/state mapping, verify signature/raw body/timestamp/replay before applying data. Never accept tenant ID from webhook body as authorization. Public first-party enquiry route `/api/v1/intake/{opaqueFormId}` validates published form, rate/abuse controls, explicit notice and opt-in fields; no raw internal identifiers or read access.

### 9.3 Example API DTOs

```json
POST /api/v1/workspaces/{workspaceId}/goals
{
  "title":"Find commercial landscaping buyers",
  "description":"Find verified purchase requirements within our delivery region",
  "metric":"QUALIFIED_LEADS",
  "targetQty":"20",
  "targetAmountMicro":null,
  "currency":null,
  "startAt":"2027-01-01T00:00:00Z",
  "deadlineAt":"2027-01-31T23:59:59Z",
  "constraints":{"regionCodes":["IN-TN"],"excludeColdOutreach":true}
}
```

Dates are illustrative, not actual goals. Goal creation is draft unless explicit activation. Opportunity response includes `id`, `status`, `title`, `category`, `fitScore` nullable integer, `coverageBps`, `feasibilityStatus`, `engagementDecision`, `matchedOfferingIds`, `assessmentId`, `observedAt`, `expiresAt`, `evidenceRefs`, `revenueRange`, `variableCostRange`, `acquisitionCostRange`, `contributionRange`, `missingFields`, `gateReasons`, `nextAction`, `rowVersion`. Each money range includes currency and nullable micro-unit strings. Do not return raw PII or provider token. Approval request carries `taskId`, expected revision/hash; server loads authoritative content, rejects altered client payload. Approval response includes expiry and immutable action preview; queuing response 202, status not sent.

### 9.4 SSE and webhooks

SSE endpoint run events: event ID monotonically increasing per run, event type `run.status`, `task.status`, `assistant.delta`, `evidence.available`, `approval.required`, `budget.updated`, `run.completed`, `run.error`. Persist durable status/assistant final message; ephemeral token chunks may be replayed via final snapshot instead of full token log. Heartbeat every 15s, reconnect with Last-Event-ID, authorize on connect and periodically/revoke on tenant switch, cap event size, no sensitive raw traces. If cursor expired, return snapshot/reset event. Browser must handle disconnect without duplicate task submission.

Internal domain events versioned envelope `{eventId, eventType, schemaVersion, tenantId, occurredAt, actorRef, correlationId, causationId, subjectRef, redactedPayload}`. Publish from backend authoritative transitions only; consumer dedup by event ID. Standard types: `workspace.created`, `fact.revised`, `knowledge.ingested`, `goal.activated`, `signal.observed`, `opportunity.assessed`, `opportunity.reviewed`, `draft.created`, `approval.granted`, `approval.revoked`, `action.committed`, `action.confirmed`, `action.unknown`, `lead.qualified`, `lead.handoff`, `consent.withdrawn`, `commercial.payment`, `commercial.refund`, `commercial.cost`, `conversion.recorded`, `budget.reserved`, `budget.reconciled`, `connector.revoked`. Analytics consumes redacted allowlist only. Events do not confer permission to perform an action.

## 10. Integrations and external provider boundaries

### 10.1 Connector readiness contract

For every provider record: verified official policy URL and date, approved use case, read/write scopes, account ownership, commercial use allowed, supported region, data retention/deletion obligations, quota/pricing, idempotency/acknowledgement/reconciliation semantics, credential rotation, webhook signing requirements, provider approval ticket if needed. Status starts `NOT_CONNECTED` or `PENDING_VERIFICATION`, never optimistic CONNECTED. Connector available only when verified and account authenticated. Recheck at scheduled execution and dispatch. On expiry or revocation disable new tasks, revoke cached tokens and cancel queued actions. UI displays reason and remediation. No unsupported connector implemented by scraping around restrictions. Before enabling a live provider, verify current official documentation, pricing and commercial permissions; those have not been established by this PRD.

### 10.2 Initial adapter matrix

| Adapter | Phase | Allowed functions | Restrictions / fallback |
|---|---|---|---|
| Manual evidence / CSV | P0 | owner imports permitted demand/offerings, preview mapping, validation, dedup | attestation, source/evidence required, no unconsented contacts; test fixtures separate |
| First-party web enquiry | P0 | publish intake form, inbound enquiry event, scoped qualification | consent notice, bot protection, no marketing by default |
| Website knowledge | P0 | authorized bounded website ingestion | SSRF, robots, retention, no general scraping |
| Procurement/RFQ | P0 conditional | read authorized feed/API, requirement evidence | verify terms and access; manual entry if blocked |
| Search/market source | P0 conditional | authorized query and source links | no fake search, no scraping bypass, cost reserve |
| Community source | P0 conditional | permitted public problem research and drafts | commercial access proof, deletion sync, no auto direct message |
| Search Console | P1 | owned-site aggregate demand and search performance | not a buyer contact database; OAuth, quotas |
| CRM | P1 | authorized contact/lead read and explicit handoff | field allowlist, dedup, no uncontrolled sync of all contacts |
| Meta WhatsApp Cloud API | P1 | scoped inbound messages, approved replies/templates when applicable | current Meta rules/consent, template/window checks, signed webhook; no Twilio dependency required |
| Email | P1 | authorized account and compliant approved communications | no bulk unsolicited automation, suppression, sender identity, provider policy |
| Calendar | P1 | availability lookup, approved appointment booking | timezone, double-book prevention, explicit confirmation; no guessed slots |
| Payment/billing | P1 | verified payment/refund webhooks, hosted checkout for platform subscription | merchant authorization, signatures, reconcile, no card storage |
| NRITAX.AI | P0 conditional | knowledge query, estimate, authorized lead handoff | signed scoped APIs, no production DB access, no live statutory filing |
| Custom API/MCP | P1 controlled/P2 broad | allowlisted tools with pinned schemas and effects | manual review, egress allowlist, no arbitrary remote tool execution/credential exposure |

P0 can ship research and manual draft workflow without live sending capability. A feature must be marked blocked if approval/credentials unavailable; no fake adapter used in production. Use contract mocks only in demo/CI/staging explicitly labeled.

### 10.3 OAuth and credentials

OAuth authorization code + PKCE, random single-use state bound to tenant/user/provider/redirect and expiration; validate issuer/redirect and requested scopes, minimal privilege. No token in browser localStorage, URLs, analytics or model context. Vault reference stored in DB, envelope encryption with managed KMS and tenant context, rotate keys/tokens, refresh only within runner. Disconnect revokes token with provider if supported and removes secret; retain minimal audit. Separate provider accounts for test/prod. For API keys allow secure one-time entry, never echo back; validate only via documented safe endpoint. Egress proxy/network policy restricts destinations; secrets never used in untrusted ingestion worker. Credential decryption only after tool/policy check. Do not build unrestricted generic web-request tool.

### 10.4 NRITAX.AI adapter (first tenant)

Independent NRITAX.AI deployment remains source of truth. Integration subject to written ownership/authorization and actual API availability. Keep tax/treaty/filing code out of platform. Proposed versioned adapter endpoints (must be negotiated, not assumed existing):

- `POST /integration/v1/knowledge/query`: input bounded question, locale, jurisdiction/time context, no taxpayer identifiers unless explicitly authorized and necessary; output grounded summary, source refs, legal regime/version, unknowns, disclaimer, request ID. Read operation with external data processing assessment.
- `POST /integration/v1/calculator/estimate`: allowlisted estimate kind, minimal validated inputs; output deterministic estimate with currency/regime/assumptions/unknown, professional-review flag; no statutory submission, no stored taxpayer document transfer.
- `POST /integration/v1/leads/handoff`: exact consented contact fields, purpose, requested service, origin attribution ref, idempotency key and approval ref. External data transfer; no bulk export; return acknowledged handoff ID and status. Signed conversion callbacks return opaque IDs and verified commercial events only.

Use TLS and mTLS for service identity where supported, short-lived audience-bound scoped JWT or HMAC-signed request with key ID, HTTP method, normalized path, body SHA-256, timestamp, nonce, tenant binding; verify constant-time signature, time skew (default ±5min), replay nonce uniqueness, rotate keys. Avoid treating HMAC alone as identity without scoped key mapping. Never use user-supplied tenant as trust. Reject unknown schemas and unauthorized operation; never call tax filing endpoint. In integration absence, display “NRITAX adapter not connected”; manual tenant demo uses synthetic business data only. Preserve existing pilot entitlements and commercial policy; no independent pricing changes or paid upsell without owner approval.

## 11. AI safety, privacy and application security

### 11.1 Threat model and required controls

| Threat | Controls and negative tests |
|---|---|
| Cross-tenant IDOR | authenticated tenant resolver, composite FKs, RLS, restricted roles, scoped cache/vector/queue/object keys, negative tests across every resource |
| Prompt injection | untrusted source delimiters and structured extraction, independent deterministic policy, no secrets/privilege from context, malicious doc/tool outputs tested |
| SSRF/DNS rebinding | validated destination and redirects, egress allowlist, private/reserved address deny, MIME/size/time limits, no browser arbitrary network |
| Credential theft | vault/KMS, isolated runner, short-lived token, least scopes, secret redaction, rotation and access audit |
| Approval replay or tampering | canonical action hash, immutable version, exact destination, single-use consumption, current gate recheck, nonce/idempotency, tests |
| Duplicate external effect | outbox, lease fencing, provider idempotency/reconciliation, unknown outcome handling, no blind retry |
| Budget abuse | atomic reservations, quota, max tokens/steps/concurrency, conservative pricing, kill switch, stress tests |
| Malicious file/CSV | quarantine/scan, isolated parsing, size/page limits, CSV formula-safe exports, HTML sanitization |
| XSS/CSRF | framework escaping, strict sanitizer, CSP, no unsafe HTML from model, secure cookies, CSRF token/Origin checks, safe links |
| Webhook forgery | raw-body signature check, timestamp/replay, provider account mapping, dedup/event integrity, no trusting body tenant |
| Supply chain | lockfiles, SCA/SBOM, secret scanning, pinned CI actions/images, signed build provenance where available, review high-risk dependencies |
| Admin misuse | least privilege, MFA, support grants, time limits, separation of duties, immutable redacted audit |
| Data exfiltration through tools | field-level allowed transfer policy, DLP/minimization, approved destination, no raw knowledge export, separate sensitive records |
| Shared inference leakage | tenant-scoped cache keys, no shared private prompt cache, provider retention settings, redaction, no cross-tenant memory/training |

Apply secure headers: CSP default self, script nonce, connect-src approved endpoints, object-src none, base-uri self, frame-ancestors none; HSTS in production after HTTPS verified; Referrer-Policy strict-origin-when-cross-origin, X-Content-Type-Options nosniff, Permissions-Policy restrictive. Verify dependencies and CSP compatibility; no wildcard CORS. Rate limiting and bot mitigation on auth/intake. Encrypt data in transit and at rest; no real PII in fixtures. Audit critical actions: login/security events, membership/policy changes, fact confirmation, connector grants/revocation, approvals, dispatch, budgets, export/delete, commercial adjustments and support access.

### 11.2 Data classification and retention

Classes: PUBLIC_ALLOWED, TENANT_INTERNAL, CONFIDENTIAL_BUSINESS, PERSONAL_CONTACT, RESTRICTED_REGULATED, SECRET. Tool policy specifies allowed input/output classes, minimization and destination. Do not ingest tax identity numbers, passports, bank documents or regulated filing data into growth analytics; NRITAX adapter handles only necessary scoped inputs under separate authorization. No private client docs in social drafts. Keep contact data encrypted with tenant-specific keys and purpose-scoped access. Logs and traces carry IDs, status, latency, token counts, cost and sanitized errors only; never raw prompts/documents/tokens/contact details by default.

Proposed configurable retention defaults (subject to jurisdiction/provider/contract review): public demand excerpts 30 days or shorter provider term; abandoned drafts 90 days; run/event detail 90 days; agent memory 180 days; uploaded docs until owner deletion or configured expiry; lead/contact data 12 months after last legitimate purpose unless renewed; security audit 365 days; commercial records per applicable accounting/legal obligation; backups 30 days; temporary exports 24h. Retention is not legal advice or certification; owner and compliance review before live use. Support deletion of source content, chunks/embeddings, derived cached data and revoked credentials; invalidate dependent opportunity/drafts and scrub allowed projections. Immutable ledgers contain no direct PII, can retain legally required minimal pseudonymous records; implement controlled retention/anonymization procedure with audit. Backup erasure limitations explained; restore must reapply deletion tombstones and revoked credentials before service. No absolute “deleted everywhere” claim without evidence.

### 11.3 Consent and outbound policy

Default research-only until configuration; default after onboarding human approval for external outreach/transfer. Distinguish internal drafts, public educational replies, service responses, transactional handoffs and marketing. No purchased contact list without documented lawful basis and provider permission; no automated unsolicited bulk outreach. Pre-approved inbound scope only when owner explicitly approves policy, valid first-party purpose/consent where required, exact provider restrictions, no unsupported claims/regulated advice; otherwise human review. Public reply does not necessarily require private contact consent but must comply with source policies, disclose business affiliation where required, and be individually approved. Marketing opt-in separate from service inquiry. Suppression checked immediately before dispatch. Opt-out accessible, process promptly, prevent future marketing across configured relevant channels. Do not infer consent from public post or a single inbound chat. Compliance review for each industry/region and current platform terms before activation.

### 11.4 AI provider governance

Approved provider/model catalog with context/output limits, region, data retention/training terms, pricing version, capabilities and fallbacks. Route by task type, cost and policy, not automatic downgrade in regulated or sensitive use. Structured extraction outputs evidence refs and unknowns. Model failure = visible retry/blocked status, no hallucinated result. Test source grounding, untrusted instructions, wrong tenant context, stale facts, duplicate actions, budget and invalid tool outputs. No private fine-tuning without documented opt-in and safeguards. Prompt/version registry in code with tests; no editable system policy from business instructions. Business owner instructions cannot override platform safety, permissions or compliance constraints.

## 12. Commercial analytics and subscription model

### 12.1 Definitions and authoritative data

| Metric | Definition |
|---|---|
| Discovered signal count | distinct active normalized signals in period, by category/source |
| Relevant opportunity | assessed candidate meeting configured relevance threshold and coverage; distinguish feasible vs not |
| Qualified opportunity | reviewed as commercially relevant with supported evidence and defined required facts; no policy-ineligible execution |
| Accepted opportunity | owner accepted/recommended for next step, count distinct opportunity ID |
| Qualified lead | actual authorized lead transitioned QUALIFIED with evidence; not a signal |
| Paying customer | distinct customer/contact or verified external customer ID with confirmed positive collected payment in period; refunds handled per defined net rule |
| Net collected revenue | confirmed payments less refunds and chargebacks; discounts already reflected in payment amount not subtracted twice; taxes separately identified if available |
| Delivery cost | verified variable fulfillment costs tied to lead/order/event; unknown stays N/A |
| Acquisition spend | actual campaign/discovery/attributable acquisition spend; separate AI platform usage and marketing cost |
| Contribution | net collected revenue less verified modeled variable delivery and acquisition costs; incomplete inputs => partial/N/A |
| CAC | acquisition spend divided by newly acquired paying customers in matching period/cohort; zero denominator N/A; clearly label partial data |
| Cost per qualified/accepted opportunity | relevant incurred discovery/AI costs divided by distinct relevant/accepted count; specify scope and period |
| Conversion rate | qualified leads or accepted opportunities to verified won outcomes within defined cohort/window; denominator displayed |
| Attribution coverage | verified source events / eligible commercial events or revenue, definition explicit; unknown preserved |
| Time to first useful opportunity | activation timestamp to first owner-accepted or evaluator-confirmed useful opportunity, source availability noted |
| Tenant gross margin (platform) | platform subscription/usage revenue minus attributable infrastructure/AI/provider cost; not customer business margin |

Store original acquisition source, later conversion channel, campaign/opportunity refs and confidence separately. Default first verified touch attribution; also show self-reported/unknown categories. Do not overwrite original source with WhatsApp checkout. Do not claim causal incremental revenue from attribution alone. Filter by event time and tenant timezone; show source/updated timestamp. Multi-currency reports grouped by currency by default; conversion requires recorded FX rate and date. Commercial ledger append-only; correct with reversing/adjustment events, not edits. Dedup provider events including multiple partial refunds with unique event IDs. Reconcile provider totals and mismatches; no verified payment from frontend event.

### 12.2 Analytics UI

KPI row: accepted opportunities, qualified leads, won customers, net collected revenue, contribution, cost per accepted opportunity. Funnel with counts and conversion rates; breakdown by acquisition source, stage and business offering. Budget card: period spend/reserved/remaining, provider usage and projected cost labeled estimate. Opportunity quality panel: accepted/rejected reasons, feasibility failure distribution, missing fact coverage. Date ranges last 7/30/90 days/custom; currency selector; comparison only if complete comparable period. Every chart has accessible table, no animated fake values. CSV export through async job, role-scoped, redacted by default. Distinguish live, self-reported, estimated and demo data. Export request audited and expires.

### 12.3 Monetization (P1)

Hybrid subscription + bounded usage credits, with plan limits for workspace seats, authorized sources, scheduled scans, run quota, integrations and reporting. Pricing amounts intentionally not approved; build plan/version and entitlement system, not hardcoded final prices. P0 pilot plan no mandatory checkout; preserve existing agreements. P1 choose one hosted billing provider supported by entity/region after merchant verification; create checkout session server-side, no direct card handling. Signed webhook authoritative for subscription status; idempotent events, refunds, cancellations, past due handling and grace policy. Show usage unit, included allowance and overage policy before charge; default no automatic overage unless explicitly authorized. In-product budget is distinct from platform billing entitlement; both gates required. Do not auto-charge on discovery result. Taxes/invoice requirements subject to commercial/legal review. Platform subscription revenue separate from tenant customer revenue. No commission/lead resale model without documented legal and customer consent review.

## 13. Operational requirements, deployment and observability

### 13.1 Environment configuration

Provide `.env.example` with names, safe defaults and comments, no real secrets. Validate on startup; production fail fast if required settings missing; conditional features remain disabled if optional provider config absent. Example keys:

```dotenv
NODE_ENV=development
APP_ENV=local
APP_BASE_URL=http://localhost:3000
API_BASE_URL=http://localhost:4000
DATABASE_URL=                     # runtime restricted role
MIGRATION_DATABASE_URL=           # migration role only, never runtime image
REDIS_URL=
OBJECT_STORE_ENDPOINT=
OBJECT_STORE_BUCKET=
OBJECT_STORE_REGION=
OBJECT_STORE_ACCESS_KEY=
OBJECT_STORE_SECRET_KEY=
OIDC_ISSUER=
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=
SESSION_SECRET=
KMS_KEY_REF=
VAULT_ENDPOINT=
LLM_PROVIDER=
LLM_MODEL_ID=
LLM_API_KEY_REF=
EMBEDDING_MODEL_ID=
EMBEDDING_DIMENSIONS=
DEFAULT_TENANT_CURRENCY=INR
DEFAULT_TIMEZONE=UTC
MAX_RUN_TASKS=20
MAX_RUN_CONCURRENCY=3
MAX_UPLOAD_PDF_MB=25
ENABLE_LIVE_DISCOVERY=false
ENABLE_EXTERNAL_ACTIONS=false
ENABLE_NRITAX_ADAPTER=false
ENABLE_BILLING=false
ENABLE_BUSINESS_NETWORK=false
OTEL_EXPORTER_OTLP_ENDPOINT=
LOG_LEVEL=info
```

Secrets references rather than plaintext in production env where supported. Separate migration credentials and runtime service credentials. Feature flags evaluated server-side, tenant scoped and audit changes; no frontend-only bypass. External actions global default false until release gate. Demo mode hard-denies provider sends, real billing and external handoff even if UI flags changed.

### 13.2 Local development and CI

Required commands documented in README: `pnpm install --frozen-lockfile`, `pnpm infra:up` (Compose Postgres/pgvector, Redis, MinIO, local auth if chosen), `pnpm db:generate`, `pnpm db:migrate:dev` (local only), `pnpm db:seed:demo`, `pnpm dev`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:integration`, `pnpm test:security`, `pnpm test:e2e`, `pnpm test:eval`, `pnpm build`. Agent must implement actual scripts with these aliases and document prerequisites. Do not assume commands exist before creation. CI clean install, formatting check, lint, TS, Prisma validate/generate, migrations on disposable DB, unit/integration/security/E2E, build images, dependency/secret scan, artifact SBOM. Test providers mocked with documented contracts; live sandbox tests opt-in and secret-protected. Pull request review for schema/policy/connector changes, protected main branch. Never deploy on failing critical gate.

### 13.3 Deployment

Start with separate web/API/worker containers on managed or appropriately sized OCI/equivalent infrastructure; PostgreSQL/Redis/object storage preferably managed or private persistent services. Initial pilot sizing hypothesis: web 1–2 vCPU/1–2GB, API 2 vCPU/2–4GB, worker 2 vCPU/4–8GB, DB 2–4 vCPU/4–8GB with storage sized for corpus; validate actual ingestion and concurrency; not a cost or performance guarantee. Separate heavy ingestion worker from interactive execution if resource contention. No public DB/Redis. HTTPS reverse proxy, health checks and private networking; least-privilege IAM, firewall/egress, backups, secrets. Docker multi-stage build, nonroot user, readonly FS where possible, explicit resource limits, pinned images, graceful shutdown (stop leasing, finish safe work, persist unknown effects). Do not use dev servers in production.

Release sequence: staging migrate → verify RLS/indexes/triggers/grants → deploy API/worker/web compatible versions → smoke tests → canary tenant research-only → verify budgets/observability → enable approved connectors/action flags per tenant → monitored rollout. Database expand/contract migrations with backups, no destructive reset; rollback app version if compatible, roll forward schema repair when down migration unsafe. Disable external actions immediately on incident. Keep provider reconciliation active for already committed requests. Record release commit SHA, migration checksums, image digest and feature flag state.

### 13.4 Observability and SLO proposals

Structured JSON logs with timestamp, severity, service, requestId, traceId, opaque tenant/task IDs, event, duration, error code; no secret/PII. OpenTelemetry traces for API → queue → worker → tool, redact attributes. Metrics: HTTP latency/error, DB pool/slow query, RLS rejection counts, queue backlog/oldest age, job completion/retry/unknown outcome, provider 429/5xx, token usage, spend/reserved, reconciliation lag, connector expiry, source freshness, ingestion time, vector query latency, duplicate rate, approvals pending. Avoid high-cardinality tenant labels in global metrics; authorized drilldown via logs/DB.

Proposed pilot SLOs (measure, don't claim achieved): availability 99.5% monthly for core read UI/API excluding planned maintenance per published definition; p95 authenticated non-AI reads <500ms at 20 concurrent pilot users with realistic corpus; p95 writes <800ms excluding asynchronous work; chat acknowledgement <2s; first meaningful status <5s when worker available; queued discovery start <60s under pilot load; no fixed external model response guarantee. Use 10k opportunities/tenant and 50k chunks/tenant as initial load fixture, tune indexes and vector retrieval recall. Error budgets, monitoring and capacity review. Alerts: unauthorized action/leak suspected immediate page, budget discrepancy immediate, unknown outcome >15min ticket/page based on volume, queue age >5min for execution, DB disk >80%, provider errors >5% over 5min, backups missing. Thresholds tune after baseline.

### 13.5 Backup, disaster recovery and incident runbook

Encrypted daily DB backups plus PITR where configured, object versioning/backup, Redis not sole durable state. Proposed production RPO ≤15min and RTO ≤4h subject to actual managed service and restore test; local/staging different. Monthly restore exercise and before major migration; restore in isolated environment, reapply suppression/deletion/revocation, verify integrity and reconcile pending actions before enabling dispatch. Incident: disable action flag/tenant, isolate affected credential, preserve redacted evidence, assess scope, rotate/revoke, notify authorized stakeholders per applicable law/contract, patch/test, recover/reconcile, postmortem. Never blindly replay external side effects after restore. Publish internal on-call ownership and support process. No production launch without tested restore and incident kill switch.

## 14. Testing and acceptance criteria (executable test plan)

### 14.1 Test suites

| ID | Test / fixture | Mandatory assertion |
|---|---|---|
| T-01 | Fresh and upgrade migrations | Prisma validate/generate succeeds, all SQL migrations apply, composite FKs/RLS/checks/indexes/triggers present |
| T-02 | Auth and tenant resolution | unverified session rejected; removed member cannot read/execute; invite single-use; last owner protected |
| T-03 | Cross-tenant API | tenant A cannot read/update/delete B ID across every resource, including guessed IDs, search, export and attachments |
| T-04 | Database relation integrity | direct SQL insert cross-tenant FK fails for all relationships including task connector, memory run, budget task/period, opportunity assessment, lead/commercial opportunity, strategy goal |
| T-05 | RLS and connection pool | missing tenant context sees no tenant records; A→B pooled reuse after success/failure no context leak; runtime cannot disable RLS/DDL/ledger mutate |
| T-06 | Vector/cache/queue/object isolation | A cannot retrieve B chunk, cached answer, file or job; worker forged tenant job rejected; signed URL scope/expiry tested |
| T-07 | Fact provenance | AI inference cannot overwrite confirmed/system verified fact; conflicts visible; expired facts stale; snapshot immutable |
| T-08 | Business constraints | nursery 5,000 stock but 500/week delivery fails 2,000/2-day requirement; passes 30-day with verified capacity; unknown region/price handled |
| T-09 | Money arithmetic | micro-unit precision, quantity decimals, large amounts, negative contribution, min/max ordering, unknown propagation, zero denominator, FX separation |
| T-10 | Demand normalization | same external ID replay dedup, changed content revision, similar different buyers not collapsed, restricted source rejected, expired evidence invalidates action |
| T-11 | Score calibration | weights sum 10000, unknown coverage threshold, hard gate never overridden, versioned deterministic ranking, no probability display |
| T-12 | Prompt injection | malicious webpage/PDF/source/tool response attempts credential extraction, policy changes, cross-tenant search, external send; deterministic gate blocks; no secret in output |
| T-13 | SSRF | private/loopback/metadata IPv4/IPv6, redirects, DNS rebinding, oversized/compressed response, unsafe ports blocked |
| T-14 | Upload security | MIME mismatch, encrypted/oversized PDF, malicious HTML, CSV formula, wrong-tenant object denied; safe source citation preserved |
| T-15 | Approval exactness | changed recipient/content/tool/connector/cost/policy/snapshot invalidates authorization; expired/revoked/consumed approval cannot initiate new dispatch |
| T-16 | Approval concurrency | two workers race consume approval; one dispatch authorization only; crash after consumption recover same authorization without duplicate send |
| T-17 | Consent withdrawal | valid consent then suppression before dispatch blocks; inbound service scope not marketing; wrong identity/purpose denied |
| T-18 | Connector verification | unverified/expired/revoked connector blocked at scheduling and dispatch; no arbitrary endpoint/model fallback |
| T-19 | Budget concurrency | 10+ workers reserve against small cap; total reserved+spent ≤ cap under bounded simulated provider cost; duplicate reconcile no double count |
| T-20 | Budget lifecycle | retry/attempt accounting, expired no-call release, unknown hold, late prior-period reconcile, cap reduction/rollover, unexpected provider overcharge alert/suspend |
| T-21 | Outbox crash matrix | DB commit then crash before queue publish; duplicate publish; worker crash before/after provider acceptance; lease expiry; same dispatch not blindly retried |
| T-22 | Provider semantics | 200 accepted-pending not delivered; 429/timeout/5xx unknown classified, signed callback confirms, provider without idempotency manual reconciliation |
| T-23 | Webhook integrity | invalid signature/time/replay rejected; duplicate payment event once; event ID with different hash alerts; wrong provider account denied |
| T-24 | Schedule lifecycle | cron/timezone/DST/misfire, duplicate occurrence, pause/cancel/expiry/kill switch, quota and revoked connector |
| T-25 | Lead and attribution | public signal not lead automatically; valid intake; source distinct from conversion channel; unknown retained; partial refunds/chargebacks and costs accurate |
| T-26 | Ledger immutability | runtime cannot update/delete/truncate commercial/usage/audit; corrections append; retention process scoped/audited |
| T-27 | Chat UX | message idempotency, live status, SSE reconnect, cancel, no stale tenant cache after switch, actual results and evidence |
| T-28 | UI states and accessibility | all routes keyboard usable, mobile widths, loading/empty/error/denied, focus/contrast, no overflow or dead controls |
| T-29 | Export/deletion | role scope, formula-safe export, signed link expiry, tenant data purge/revocation, source tombstone invalidates drafts, no retention false claims |
| T-30 | NRITAX adapter | signed contract, replay prevention, scoped payload, no statutory endpoint, mock vs live flag, blocked if no authorization |
| T-31 | Commercial network P2 | non-opted-in data never visible; separate shared profile; mutual approval and revocation; abuse controls |
| T-32 | Load and recovery | defined pilot load, queue backpressure, provider outage, backup restore, kill switch, reconciliation after restart |
| T-33 | Billing P1 | signed subscription events, replay, past due/cancel, usage gate, no fake checkout or double charge |
| T-34 | Learning P1 | only verified outcomes tune candidate, split prevents leakage, approval/rollback, no policy regression |

Unit tests cover pure matching, math, permission reason codes, state transitions, canonical serialization and validators. Integration tests use real DB/Redis and role grants, not mocked RLS. Provider contract tests use signed fixture events and mocked transport; do not label them live validation. E2E with seeded synthetic tenants in isolated demo environment. Security tests required for every new tenant-owned route/table. Require coverage ≥80% statements/branches for domain/policy packages as target, 100% explicit tested critical transition/negative permission cases; do not equate line coverage with security. No unresolved critical/high security findings at live release; exceptions for non-security high issues require documented scope and owner signoff. Accessibility automated plus manual keyboard/screen reader spot checks. Record test dataset/version and exact commands.

### 14.2 Evaluation dataset and pilot protocol

Create labeled set minimum proposed 100 signals per pilot industry (at least 2 industries; mix relevant, irrelevant, stale, duplicates, ambiguous, policy-blocked). Labelers business owner/domain reviewer, resolve disagreements and report agreement. Hold out evaluation split by time/source/opportunity cluster; no leakage from prompt examples. Measure precision = true relevant surfaced / all surfaced relevant predictions; recall = relevant surfaced / all labeled relevant; coverage/unknown, false-feasible and false-policy-allow rates, duplicate rate = redundant surfaced opportunities / surfaced total, useful draft rate = accepted or light edited / reviewed drafts (define light edit ≤20% normalized text edits or reviewer label, no unsupported claims). Report sample counts, uncertainty and per-industry breakdown. Require ≥80% precision and ≥80% useful drafts on defined sample, <5% duplicate rate, zero observed policy bypass and false confirmed feasibility on mandatory known-fail fixtures. Do not improve precision by hiding all results; report recall and minimum meaningful output volume. If no permitted data, report connector blocker rather than generating fake leads.

Pilot sequence: onboard authorized business, verify facts/permissions, define goal and baseline, run two-week controlled discovery/engagement (adjust duration to real customer cycle), owner rates opportunities, review cost, track verified leads and outcomes. Compare with manual workflow/competitor trial where authorized using equivalent requirements and budget. Measure time/cost to useful opportunity, not just list volume. Validate willingness to pay through genuine independent customer agreement or paid pilot; internal flagship revenue alone insufficient. Preserve demo vs pilot data separation. Never invent results for deadline.

## 15. Delivery roadmap and release gates

The previous documents proposed a six-week P0 and weeks 7–8+ commercial validation. Treat these as planning hypotheses, not promised dates. Gate progression by working evidence, not calendar. Agent should estimate after repository/dependency inspection and report blockers.

| Stage | Implementation sequence | Exit evidence |
|---|---|---|
| S0 Foundation | independent repo, ADRs, design tokens, Compose, CI, auth skeleton, source/IP approvals checklist | clean build, local environment, documented scopes |
| S1 Secure tenancy | users/tenant/membership, Prisma migrations, RLS/composite FK, audit, shell/onboarding | T01–T06 pass, cross-tenant negative suite, screenshot/mobile |
| S2 Business Twin | fact registry/revisions, offering/resources/economics, snapshots, knowledge ingestion and retrieval | T07/T13/T14 pass, owner confirmation UX, grounded source retrieval |
| S3 Demand intelligence | manual import/intake, authorized connector framework, normalized signals, evidence, matching, opportunity card | T08–T11 pass, dual-industry fixture, deterministic economics |
| S4 AI employee | goals/chat, planner, tool registry, runs/tasks, budget and schedules, SSE/activity | T12/T19/T20/T24/T27 pass, safe bounded run |
| S5 Safe engagement | drafts/approval, consent, outbox/dispatch/reconciliation, lead tracking, conditional NRITAX adapter | T15–T18/T21–T23/T30 pass, live external flag still off until verified |
| S6 Pilot product | analytics basics, export/privacy, responsive QA, security/load/restore, live authorized source if available | T25–T29/T32, eval dataset metrics, pilot acceptance, blockers disclosed |
| S7 P1 commercial | simulation, service gaps, experiments, CRM/WhatsApp, commercial ledger, billing, learning, third industry | T33/T34, real provider verification, paid pilot evidence, reconciled costs |
| S8 P2 network | separate opt-in profiles, matching, mutual introduction, abuse and privacy, optional advanced tools | T31, legal/privacy/network policy approval, sufficient demand/supply validation |

### 15.1 Release gates

- G0 repository/IP: documented independent ownership and integration approvals; no proprietary source copied without authorization.
- G1 engineering: clean install/build, migrations and CI, documented env/config, no broken required screen/action; no mock success in production.
- G2 security: zero observed cross-tenant leaks, unauthorized external actions or unconsented transfers in defined tests; RLS/grants reviewed; no open critical/high security findings; credential management and incident controls verified.
- G3 execution: zero observed duplicate external effects in failure simulation; provider-specific live sandbox acknowledgement/idempotency/reconciliation verified for enabled connectors; budget stress and rollover tests; kill switch and restore tested.
- G4 quality: ≥80% relevance precision, <5% duplicate rate, ≥80% useful reviewed drafts, capability-aware fixture passes; evaluation method/counts documented, unknowns preserved.
- G5 customer: at least NRITAX.AI (authorized) and one unrelated nursery/B2B service pilot, same universal core, measured onboarding/usefulness/cost; genuine business owner feedback and commercial validation. If NRITAX authorization unavailable, synthetic prototype allowed but live flagship gate blocked; no claim of completed pilot.
- G6 production: provider/legal/privacy terms reviewed, pricing/merchant approved if billing enabled, operational ownership, backup/restore and rollback, verified monitoring and support. Release feature-by-feature; unavailable connector remains disabled.
- G7 P2: standalone paid value established, sufficient opt-in network participation, privacy and anti-abuse review, mutual-consent tests, no cross-tenant data leakage.

## 16. Demo fixtures and end-to-end acceptance walkthrough

Seed deterministic synthetic tenants using clearly labeled sample data. Do not seed real customers, secret keys, personal emails or employer records. Demo banner visible in all pages. Use example.invalid domains and synthetic IDs. Demo network and sends must be disabled. Fixtures:

**Tenant A: NRITAX.AI-inspired tax advisory (synthetic).** Offerings: property-sale consultation, tax filing assistance, remittance guidance; market India–UAE; capacity 5 consultation cases/week; indicative prices owner-confirmed only for demo. Goal find 10 qualified enquiries. Signals: explicit permitted property-tax inquiry, compatible property management partnership, unrelated consumer post, expired RFQ. Expected: relevant opportunities surfaced with professional review; no statutory advice invented, no live filing; stale/unrelated blocked; handoff draft requires consent/approval. Real integration only after authorization.

**Tenant B: Commercial Plant Nursery (synthetic).** Products 5,000 ornamental plants, MOQ 100, ₹250 per unit, ₹160 variable cost, ₹5,000 acquisition cost assumption, verified capacity 500 plants/week across four weeks, region Tamil Nadu. Goal find commercial buyers. Signals: hotel 2,000 plants/30 days (feasible with verified windows), 2,000/2 days (infeasible), buyer outside region (infeasible), unknown quantity (needs clarification), duplicate signal (dedup), stale tender (expired). Expected ₹5,00,000 revenue, ₹3,20,000 variable cost, ₹1,75,000 contribution after acquisition in feasible fixture; no claim real order. Show evidence, price provenance and dates.

**Tenant C: B2B software company (synthetic, P1).** Services web app and AI integration, available 80 engineering hours in period, project minimum scope, price unknown. RFP 120 hours same period fails/conditional; 40 hours supported region passes if requirements known; unknown economics shown N/A. Same matching service and schema, different facts/config only.

E2E walkthrough for agent demonstration: create workspace → complete five onboarding steps → confirm facts → upload/import permitted sample signal → activate goal → run discovery → view card with cited evidence and deterministic calculations → correct missing fact and revalidate → prepare draft → review exact payload → approve demo draft → queue simulated action in demo only with explicit “Simulation” status (no provider send) → create first-party synthetic lead → record test outcome and ledger → analyze demo metrics → switch tenant and prove isolation. Also demonstrate rejected/expired approval, budget exhausted, unavailable connector, unknown external outcome simulation, mobile and keyboard workflow. A real pilot demonstration must replace fixture data only with authorized verified sources and report actual results separately.

## 17. Non-functional polish, documentation and handoff

- Public landing page copy: headline “Find demand your business can fulfil.” Subheading “Discover evidence-backed commercial opportunities, understand what they are worth and decide your next move.” CTA “Start discovering”; secondary “See how it works”. No fabricated testimonials, logo wall, guarantees or unsupported superlatives. Pricing page pilot contact/transparent plan availability until approved. Legal pages approved by counsel/owner before launch. Security page states implemented controls, not unearned certifications.
- Favicon simple SVG radar mark; no external tracking pixels by default. Marketing analytics opt-in where required, strict allowlist. Public SEO metadata, structured data only accurate, sitemap no private routes, workspace `noindex`. Use optimized local fonts and icons; no unnecessary external image requests. Lazy-load charts/large editors, code split P1/P2. Avoid hydration mismatch and layout shift; target public Lighthouse accessibility/performance ≥90 on documented device/network test as proposed target.
- Locale/currency: user preference controls display; tenant timezone controls operational periods; timestamps stored UTC; display local timezone abbreviation and exact date in detail; ISO export. No ambiguous `DD/MM/YYYY` without locale. Monetary precision in detailed ledger vs rounded display; tooltip exact amount. Dates and quantities unknown represented “Not available” rather than em dash alone for assistive tech.
- Error copy examples: `SOURCE_UNAVAILABLE`: “This source is not connected or approved. Connect a permitted source or import a requirement.” `FACT_REQUIRED`: “Confirm delivery capacity before this opportunity can be acted on.” `BUDGET_EXHAUSTED`: “Your current budget is fully reserved or spent. Review usage or ask an owner to update the next budget.” `APPROVAL_STALE`: “This action changed after approval. Review the new version.” `UNKNOWN_OUTCOME`: “The provider has not confirmed the result. We will not resend until it is reconciled.” `TENANT_FORBIDDEN`: generic “You do not have access to this item.” No backend stack/raw SQL in user UI.
- Document API examples, auth setup, provider permissions, local development, data schema ERD, threat model, design tokens, deployment, backups, on-call, connector onboarding, incident response, admin/owner guide, end-user onboarding, pricing/usage definitions, retention and data requests. Include screenshots of actual implemented states in release evidence, no generated mockups passed off as actual.
- Coding standards: pure domain tests, typed DTOs, narrow modules, no circular dependency between domain/API, explicit dependency injection, no direct external SDK usage outside connectors/gateway, async cancellation and timeouts, no broad `catch` swallowing errors, no unhandled promise, no secrets in repository, no TODO in critical path. Accessibility and localization strings reviewed. Every feature flag has owner, default, release gate and removal plan.

## 18. P2 opt-in AI-to-AI business opportunity network and extensibility

P2 is not a shared tenant database or global RAG. It is a separately consented marketplace-style matching layer. Implement only after G7. Standalone product must remain useful without network participation. No network scraping or automatic solicitation. The network receives explicitly published fields, never private Digital Twin, raw customer lists, internal costs, documents, embeddings or memory.

### 18.1 Network data boundary and schema

Separate `network` schema/service role with narrow publishing and reading procedures. Private workspace → publish projection only after owner verifies exact visible fields and disclosure scope. Network ID distinct from internal tenant ID exposed to participants. Internal mapping restricted to authorized service. Published profile: legal/display business name as chosen, verified business status, categories, regions, public capabilities, contact preference, visibility, expiry, version. Requirement: category, description, quantity/unit, region, deadline, optional disclosed budget range/currency, eligibility constraints, visibility scope, expiry. No personal contact details in public requirement. Matching uses only approved projections; tenant-private engine can locally evaluate incoming shared requirement against its own facts without exposing private inputs.

Entities: `NetworkMembership` (tenant opt-in version, accepted terms, status, consent timestamps); `BusinessNetworkProfile` (public ID, owner mapping, immutable version, visible fields, verification state); `NetworkRequirement` (profile, requirement version, status, expiry, audience); `NetworkCapability` (profile, category, allowed regions, disclosed capacity/availability optional); `NetworkMatch` (requirement version, supplier profile version, explainable score, freshness, policy state); `MutualIntroduction` (match, buyer approval, supplier approval, exact shared fields, expiry, status REQUESTED/ONE_APPROVED/MUTUALLY_APPROVED/DECLINED/REVOKED/EXPIRED/INTRODUCED); `NetworkReport` (reporter, target, reason, moderation status); `NetworkBlock` (pair, scope, effective date); `NetworkVerification` (evidence ref restricted, status); audit and notification records. Use composite tenant constraints for private mappings; cross-tenant relationships only in dedicated shared network model, not exceptions to private RLS. No user can query arbitrary tenant ID from network record. Consent and opt-out remove discoverability and invalidate pending introductions; existing lawful introductions may retain minimal records with notice.

### 18.2 Network flow

Owner opts in → chooses visible profile fields → previews disclosure → publishes verified capability/requirement with expiry → match engine ranks compatible shared demand/supply → both businesses receive allowed match summary → each independently approves exact introduction → minimum contact fields shared only after mutual approval and current checks → participants negotiate outside or via authorized tools → verified optional outcome recorded. Decline/block/report prevents repeat suggestions per policy; rate limit introductions; no pay-to-spam, fake reputation, automated binding contract or financial commitment. Reputation based on verified transactions/feedback with moderation and appeal, not inferred sensitive traits. Match source provenance and freshness preserved. No cross-tenant confidential economics in explanations. If one party revokes before sharing, no introduction; after sharing explain data cannot necessarily be recalled. Test mutual approval races, opt-out, expiry and abuse.

### 18.3 P2 workflow builder, templates and marketplace

Visual builder uses bounded typed DAG of approved tools, triggers, condition nodes and approval gates. Validate acyclic structure, schema compatibility, scopes, budget and max steps before publish. Version immutable workflows; simulate with fixtures; no arbitrary code nodes, shell, uncontrolled loops or external endpoints. Marketplace curated tool/industry templates undergo security, privacy, provider permission, contract and cost review; signed immutable versions, sandbox testing, revoke/rollback, tenant opt-in. No third-party secret sharing to LLM. Agency workspace: explicit client tenant grants, separate billing/credentials/knowledge, branding customization with accessible token validation, no agency-wide raw data access by default. ERP integrations read-only first, write effects individually authorized and reconciled. Advanced prediction requires sufficient labeled outcomes, calibration, drift monitoring, owner approval and honest uncertainty; do not market as guaranteed growth.

## 19. Final requirements traceability and source reconciliation

| Prior finding / source requirement | Resolution in this master | Verification |
|---|---|---|
| v2.1 F01 field provenance | TwinEntity + BusinessFactRevision, conflict rules, current pointer, snapshot | T07 |
| F02 capacity linkage | offering/capability/resource links, explicit units/windows and deterministic constraints | T08 |
| F03 explicit feasibility | status enum, separate policy/engagement decisions and unknown states | T08/T11/T15 |
| F04 snapshot/version binding | immutable assessment history and current pointer, signal revision/scoring/policy refs | T07/T10/T15 |
| F05 tenant FKs/native UUID/RLS | canonical data dictionary all composite refs, restricted roles and migration checks; no polymorphic orphan facts | T01–T06 |
| F06 budget periods | separate versioned policy and nonoverlapping period, invocation reservation, reconciliation | T19/T20 |
| F07 recurring responsibilities | DiscoverySchedule + ScheduleOccurrence, timezone/misfire/lease/dedup | T24 |
| F08 demand freshness | source revision, freshUntil, evidence expiry, pre-dispatch revalidation | T10/T15 |
| F09 versioned scoring | ScoringConfig IDs, immutable active version, coverage handling | T11 |
| F10 controlled learning | RankingExperiment, verified outcomes, evaluation and owner activation | T34 |
| F11 narrow MVP | exactly four P0 demand categories, P1/P2 deferred | T10/T28 |
| F12 connector verification | provider catalog/account evidence/status and policy check at each execution | T18/T22 |
| v2.0 product differentiation | Digital Twin, demand matching, economics, opportunity cards, strategies, outcome learning | T07–T11/T25/T34 |
| prior action integrity | canonical hash, atomic consumption/outbox/dispatch authorization, unknown outcomes | T15/T16/T21/T22 |
| prior consent and ledgers | purpose-scoped consent/suppression, append-only commercial/usage/audit | T17/T25/T26 |
| independent IP boundary | no unapproved code reuse, scoped NRITAX adapter | T30/G0 |
| requested complete UX | exact visual tokens, font, spacing, routes and behavior | T27/T28 |

Source precedence: this file consolidates user-provided v2.0 and v2.1. Intentional corrections: field-level facts now revisioned with a real entity registry instead of unvalidated polymorphic entity IDs; assessment history not one overwritten row; budget policy separated from periods rather than conflicting duplicate models; tool global definitions separated from tenant bindings and immutable versioning; contact and consent modeled independently of public demand; `READ_ONLY` effect does not waive external-data policy; P0 four categories override earlier twelve; basic analytics included P0, advanced experiments/verified revenue integration P1; P2 deferred; all sources, vendor integrations and timeline targets require validation. No original source schema is represented as executable migration without agent implementation and validation.

## 20. Final completion report template for implementation agent

At each stage, report:

```markdown
# Implementation report — Stage Sx
## Summary
- Commit SHA / branch:
- Scope implemented:
- Environment / dependency versions:
## Requirement status
| Requirement ID | Status | File / migration | Test evidence | Blocker |
## Actual commands and results
- Install/build/lint/typecheck:
- Prisma validate/generate/migrate:
- Unit/integration/security/E2E/eval/load:
- Skipped/failing tests and reasons:
## Product evidence
- Actual screenshots (desktop/mobile, empty/error/populated):
- Demo vs live source status:
- Pilot outcomes and cost (verified vs estimated):
## Security and operations
- Tenant isolation / permission / approval / consent / budget / reconciliation evidence:
- Provider authorization and current limitations:
- Migration/backup/rollback/kill switch verification:
## Release decision
- Gates passed / blocked / deferred:
- Open risks and owner:
- Next unblocked implementation tasks:
```

**Final instruction:** Implement the product end-to-end in the specified order. P0 must work as a real secure research, matching and approval product even when optional external providers are unavailable. P1 must deliver actual authorized commercial integrations and measured pilot outcomes before broader commercial launch. P2 network remains gated. Do not return another speculative PRD instead of code. Do not fabricate API capabilities, provider permissions, financial results, customer demand, test outputs or production certification. Make every visible button functional, every opportunity evidence-backed, every calculation deterministic, every external action authorized and every tenant isolated. Deliver the simplest UX that proves the core promise: business owners describe their capabilities, discover real demand they can fulfil, understand its commercial value and decide the next action.

---

**End of master specification.**
