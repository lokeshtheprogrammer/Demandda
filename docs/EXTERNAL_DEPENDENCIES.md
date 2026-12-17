# External dependencies

The four demand-platform capabilities (background re-scoring, automatic demand discovery, the tool-using AI employee and live outreach) are implemented and tested with mocked providers. This page lists what must exist outside the codebase before each part does real work. Nothing on this list is required for local development.

## Credentials are bound to tenants

Every credential lives on the worker as an environment variable and names the workspaces allowed to use it. A workspace that references a credential not bound to it is refused, so one tenant can never use another tenant's account or key.

- Discovery: `SOURCE_CREDENTIAL_<NAME>={"tenantIds":["<workspace id>"],"allowedHosts":["api.provider.example"],"apiKey":"..."}`. The key is sent only to the listed hosts, over HTTPS.
- Outreach: `OUTREACH_CREDENTIAL_<NAME>` is JSON that always includes `"tenantIds":["<workspace id>"]` plus the provider fields below.
- WhatsApp phone number IDs route receipts and opt-outs to one workspace, so the API only accepts one listed in `WHATSAPP_ACCOUNT_BINDINGS="<workspace id>:<phone number id>,..."`.

## Worker database role

The worker reaches every guarded function through a login that inherits `demandda_engagement_worker`. Set `ENGAGEMENT_WORKER_DATABASE_URL`. Without it the worker logs `rescore_sweep_idle` and runs no background jobs.

## Background re-scoring

No external service. Optional worker settings:

| Variable                    | Default | Range            |
| --------------------------- | ------- | ---------------- |
| `RESCORE_SWEEP_INTERVAL_MS` | 60000   | 10000 to 3600000 |
| `RESCORE_LEASE_SECONDS`     | 120     | 30 to 3600       |

Per-workspace policy (on or off, scheduled interval, wait after a change, matches per run) is set on the Discover page.

## Automatic demand discovery

| Source type                                         | What is needed                                                                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| News, company announcements (RSS/Atom)              | A public HTTPS feed the workspace may use. The worker honours `robots.txt`.                                                         |
| Government open data (CKAN)                         | The portal's HTTPS address. Most national portals run CKAN.                                                                         |
| Public procurement (OCDS)                           | An HTTPS endpoint that returns OCDS releases.                                                                                       |
| Search APIs and licensed market intelligence (JSON) | A contract with the provider, its API key set on the worker as `SOURCE_CREDENTIAL_<NAME>`, and the field map entered on the source. |
| CRM exports (CSV)                                   | An export the workspace is authorised to use. Uploaded by an owner or admin.                                                        |

A member must confirm the workspace may use each source under its terms before it is saved. `SOURCE_MIN_HOST_INTERVAL_MS` (default 1000) spaces requests to one host.

Not yet verified against a live provider: every connector is tested with recorded payloads only.

## AI employee tools

No external service is required. Drafts (proposals, outreach, offerings, reports) are produced from templates using workspace data.

Decision needed before connecting a language model: sending workspace and customer data to a third-party model provider is a data-processing decision for the workspace owner. Until a provider is chosen, configured and approved, no data leaves the workspace and `knowledge.search` is skipped (it needs a query planner).

Financial commitments, external system changes, confidential data sharing and contract acceptance are never automated. Approving them records the decision for a person to carry out.

## Live outreach

| Channel                   | Provider setup                                                                                                                                                                                    | Worker credential (`OUTREACH_CREDENTIAL_<NAME>`, JSON)            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Email (SMTP)              | An SMTP account allowed to send as the sender address; SPF, DKIM and DMARC on the sending domain.                                                                                                 | `{"host","port","secure","user","pass"}`                          |
| Email (Google Workspace)  | A Google Cloud OAuth client with the Gmail API enabled and the `gmail.send` scope; a refresh token for the sending mailbox.                                                                       | `{"clientId","clientSecret","refreshToken"}` or `{"accessToken"}` |
| Email (Microsoft 365)     | An Entra ID app registration with the `Mail.Send` application permission, admin consent, and an application access policy limiting it to the sending mailbox.                                     | `{"tenantId","clientId","clientSecret"}` or `{"accessToken"}`     |
| WhatsApp (Meta Cloud API) | A WhatsApp Business account, a registered phone number (its ID is the channel's account), an approved message template for business-initiated messages, and a webhook subscription to `messages`. | `{"accessToken"}`                                                 |
| LinkedIn                  | None. LinkedIn's messaging API is not open to this use, so messages wait in a manual queue and a person sends them.                                                                               | Not used                                                          |

Shared settings:

| Variable                    | Where                                      | Purpose                                                             |
| --------------------------- | ------------------------------------------ | ------------------------------------------------------------------- |
| `UNSUBSCRIBE_SECRET`        | Worker and API, same value, 32+ characters | Signs and verifies unsubscribe links. Email is not sent without it. |
| `PUBLIC_APP_ORIGIN`         | Worker                                     | Origin used in unsubscribe links.                                   |
| `WHATSAPP_APP_SECRET`       | API                                        | Verifies `X-Hub-Signature-256` on WhatsApp webhooks.                |
| `WHATSAPP_VERIFY_TOKEN`     | API                                        | Answers Meta's webhook verification.                                |
| `WHATSAPP_ACCOUNT_BINDINGS` | API                                        | Operator allow-list of `<workspace id>:<phone number id>` pairs.    |
| `OUTREACH_INTERVAL_MS`      | Worker                                     | Outreach cycle interval (default 10000).                            |

Register the WhatsApp webhook URL as `<API origin>/api/v1/webhooks/whatsapp`.

Before a channel sends, an owner or admin turns it on and records a verification (valid up to 90 days) after a test send. Email bounces and complaints from SMTP, Gmail and Microsoft are not received automatically (no provider webhook is configured); members record them from the Outreach page.

Not yet verified against a live provider: SMTP, Gmail, Microsoft Graph and WhatsApp senders are tested with mocked transports only.

## Legal and compliance

Before live outreach to real recipients, confirm with counsel the consent basis and content rules for each market (for example CAN-SPAM, GDPR and PECR, India's DPDP Act, and WhatsApp's business messaging policy). The platform enforces recorded consent, approval, suppression, unsubscribe and rate limits; it does not decide whether a message is lawful.
