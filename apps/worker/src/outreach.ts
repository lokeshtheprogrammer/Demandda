import nodemailer from "nodemailer";
import {
  buildRawEmail,
  composeMessage,
  parseDestination,
  recipientHash,
  renderUnsubscribe,
  signUnsubscribeToken,
  type Channel,
} from "@demandda/domain/outreach";
import type { SendOutcome } from "./nritax.js";
import type { QueryDb } from "./rescore.js";

// Live outreach channels. The worker claims channel rows through
// outreach_claim_outbox (which already applied suppression, kill switch,
// connector verification and rate limits), reads each message through its
// lease, re-checks the recipient against the hash fixed at dispatch, adds the
// recipient's signed unsubscribe link, sends through the tenant's provider and
// records the outcome. Credentials come only from OUTREACH_CREDENTIAL_<ref>
// environment variables on the worker. An outcome that may have reached the
// provider is recorded as UNKNOWN and never retried automatically.

export type OutreachProvider =
  "EMAIL_SMTP" | "EMAIL_GMAIL" | "EMAIL_MICROSOFT" | "WHATSAPP_CLOUD";

export type ChannelMessage = {
  to: string;
  subject: string | null;
  body: string;
  from: string | null;
  outboxId: string;
  accountRef: string | null;
  settings: Record<string, unknown>;
};

export type SendContext = {
  credentials: Record<string, unknown>;
  /** The page a person opens from the message body to confirm. */
  unsubscribeUrl: string | null;
  /** The RFC 8058 one-click endpoint mail clients POST to (List-Unsubscribe header). */
  oneClickUrl?: string | null;
  now: Date;
};

export type ChannelSender = (
  message: ChannelMessage,
  context: SendContext,
) => Promise<SendOutcome>;

export type HttpFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

const TIMEOUT_MS = 15_000;
const notSent = (error: string): SendOutcome => ({
  outcome: "NOT_SENT",
  error,
});
const unknown = (error: string): SendOutcome => ({
  outcome: "UNKNOWN",
  error: error.slice(0, 300),
});
const str = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value : null;

function mailbox(from: string | null): string | null {
  if (!from) return null;
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  const address = angle ? angle[1] : from.trim();
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : null;
}

// --- SMTP ------------------------------------------------------------------------------

type Transport = {
  sendMail: (mail: Record<string, unknown>) => Promise<{ messageId?: string }>;
};
export type TransportFactory = (config: Record<string, unknown>) => Transport;

const defaultTransport: TransportFactory = (config) =>
  nodemailer.createTransport(config) as unknown as Transport;

// Failures before the message was handed over: the message was not sent.
const SMTP_NOT_SENT = new Set([
  "EAUTH",
  "EENVELOPE",
  "EDNS",
  "ECONNECTION",
  "ETLS",
  "EREQUIRETLS",
]);

export function createSmtpSender(
  factory: TransportFactory = defaultTransport,
): ChannelSender {
  return async (message, context) => {
    const { host, port, secure, user, pass } = context.credentials;
    if (!str(host) || typeof port !== "number" || !str(user) || !str(pass))
      return notSent("CREDENTIAL_INVALID");
    if (!message.from) return notSent("SENDER_NOT_CONFIGURED");
    const transport = factory({
      host,
      port,
      secure: secure === true,
      auth: { user, pass },
      connectionTimeout: TIMEOUT_MS,
      greetingTimeout: TIMEOUT_MS,
      socketTimeout: TIMEOUT_MS,
    });
    const headers: Record<string, string> = {};
    const oneClick = context.oneClickUrl ?? context.unsubscribeUrl;
    if (oneClick) {
      headers["List-Unsubscribe"] = `<${oneClick}>`;
      headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
    try {
      const info = await transport.sendMail({
        from: message.from,
        to: message.to,
        subject: message.subject ?? "",
        text: message.body,
        headers,
      });
      return {
        outcome: "SENT",
        providerReference: (info.messageId ?? `smtp-${message.outboxId}`).slice(
          0,
          120,
        ),
      };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === "string" && SMTP_NOT_SENT.has(code))
        return notSent(`SMTP_${code}`);
      return unknown(
        error instanceof Error ? error.message : "SMTP send failed",
      );
    }
  };
}

// --- OAuth helpers ------------------------------------------------------------------------

async function postForm(
  fetch: HttpFetch,
  url: string,
  form: Record<string, string>,
) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function token(
  fetch: HttpFetch,
  credentials: Record<string, unknown>,
  request: () => Promise<{
    status: number;
    json: () => Promise<unknown>;
  }> | null,
): Promise<string | null> {
  const direct = str(credentials.accessToken);
  if (direct) return direct;
  const call = request();
  if (!call) return null;
  try {
    const response = await call;
    if (response.status !== 200) return null;
    const body = (await response.json()) as { access_token?: unknown };
    return str(body.access_token);
  } catch {
    return null;
  }
}

async function sendJson(
  fetch: HttpFetch,
  url: string,
  accessToken: string,
  body: unknown,
) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** 2xx sent; 4xx refused before sending; 5xx or no answer may have been sent. */
function classify(status: number): "OK" | "REFUSED" | "AMBIGUOUS" {
  if (status >= 200 && status < 300) return "OK";
  if (status >= 400 && status < 500) return "REFUSED";
  return "AMBIGUOUS";
}

// --- Gmail ------------------------------------------------------------------------------------

export function createGmailSender(
  fetch: HttpFetch = globalThis.fetch as unknown as HttpFetch,
): ChannelSender {
  return async (message, context) => {
    const { clientId, clientSecret, refreshToken } = context.credentials;
    const accessToken = await token(fetch, context.credentials, () =>
      str(clientId) && str(clientSecret) && str(refreshToken)
        ? postForm(fetch, "https://oauth2.googleapis.com/token", {
            client_id: clientId as string,
            client_secret: clientSecret as string,
            refresh_token: refreshToken as string,
            grant_type: "refresh_token",
          })
        : null,
    );
    if (!accessToken) return notSent("TOKEN_UNAVAILABLE");
    const from = message.from ?? "";
    const domain = mailbox(from)?.split("@")[1] ?? "demandda.invalid";
    const raw = buildRawEmail({
      from,
      to: message.to,
      subject: message.subject ?? "",
      body: message.body,
      unsubscribeUrl: context.oneClickUrl ?? context.unsubscribeUrl ?? "",
      messageId: `<${message.outboxId}@${domain}>`,
      date: context.now,
    });
    let response;
    try {
      response = await sendJson(
        fetch,
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        accessToken,
        {
          raw: Buffer.from(raw, "utf8").toString("base64url"),
        },
      );
    } catch (error) {
      return unknown(
        error instanceof Error ? error.message : "Gmail request failed",
      );
    }
    const verdict = classify(response.status);
    if (verdict === "REFUSED") return notSent(`GMAIL_HTTP_${response.status}`);
    if (verdict === "AMBIGUOUS")
      return unknown(`GMAIL_HTTP_${response.status}`);
    const body = (await response.json().catch(() => ({}))) as { id?: unknown };
    return {
      outcome: "SENT",
      providerReference: (str(body.id) ?? `gmail-${message.outboxId}`).slice(
        0,
        120,
      ),
    };
  };
}

// --- Microsoft 365 (Graph) ------------------------------------------------------------------------

export function createGraphSender(
  fetch: HttpFetch = globalThis.fetch as unknown as HttpFetch,
): ChannelSender {
  return async (message, context) => {
    const { tenantId, clientId, clientSecret } = context.credentials;
    const accessToken = await token(fetch, context.credentials, () =>
      str(tenantId) &&
      str(clientId) &&
      str(clientSecret) &&
      /^[A-Za-z0-9.-]{1,64}$/.test(tenantId as string)
        ? postForm(
            fetch,
            `https://login.microsoftonline.com/${tenantId as string}/oauth2/v2.0/token`,
            {
              client_id: clientId as string,
              client_secret: clientSecret as string,
              scope: "https://graph.microsoft.com/.default",
              grant_type: "client_credentials",
            },
          )
        : null,
    );
    if (!accessToken) return notSent("TOKEN_UNAVAILABLE");
    const sender = mailbox(message.from);
    if (!sender) return notSent("SENDER_NOT_CONFIGURED");
    let response;
    try {
      response = await sendJson(
        fetch,
        `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`,
        accessToken,
        {
          message: {
            subject: message.subject ?? "",
            body: { contentType: "Text", content: message.body },
            toRecipients: [{ emailAddress: { address: message.to } }],
          },
          saveToSentItems: true,
        },
      );
    } catch (error) {
      return unknown(
        error instanceof Error ? error.message : "Graph request failed",
      );
    }
    const verdict = classify(response.status);
    if (verdict === "REFUSED") return notSent(`GRAPH_HTTP_${response.status}`);
    if (verdict === "AMBIGUOUS")
      return unknown(`GRAPH_HTTP_${response.status}`);
    // Graph returns 202 with no message id; the outbox id is the reference.
    return { outcome: "SENT", providerReference: `graph-${message.outboxId}` };
  };
}

// --- WhatsApp Cloud API ---------------------------------------------------------------------------

export function createWhatsAppSender(
  fetch: HttpFetch = globalThis.fetch as unknown as HttpFetch,
): ChannelSender {
  return async (message, context) => {
    const accessToken = str(context.credentials.accessToken);
    if (!accessToken) return notSent("TOKEN_UNAVAILABLE");
    if (
      !message.accountRef ||
      !/^[0-9A-Za-z_-]{1,64}$/.test(message.accountRef)
    )
      return notSent("ACCOUNT_NOT_BOUND");
    const to = message.to.replace(/^\+/, "");
    const templateName = str(message.settings.templateName);
    // Business-initiated conversations need an approved template; free text is
    // only accepted inside the 24-hour customer service window.
    const body = templateName
      ? {
          messaging_product: "whatsapp",
          to,
          type: "template",
          template: {
            name: templateName,
            language: { code: str(message.settings.templateLanguage) ?? "en" },
            components: [
              {
                type: "body",
                parameters: [
                  { type: "text", text: message.body.slice(0, 1024) },
                ],
              },
            ],
          },
        }
      : {
          messaging_product: "whatsapp",
          to,
          type: "text",
          text: { body: message.body.slice(0, 4096), preview_url: false },
        };
    let response;
    try {
      response = await sendJson(
        fetch,
        `https://graph.facebook.com/v21.0/${message.accountRef}/messages`,
        accessToken,
        body,
      );
    } catch (error) {
      return unknown(
        error instanceof Error ? error.message : "WhatsApp request failed",
      );
    }
    const verdict = classify(response.status);
    if (verdict === "REFUSED")
      return notSent(`WHATSAPP_HTTP_${response.status}`);
    if (verdict === "AMBIGUOUS")
      return unknown(`WHATSAPP_HTTP_${response.status}`);
    const result = (await response.json().catch(() => ({}))) as {
      messages?: { id?: unknown }[];
    };
    const id = str(result.messages?.[0]?.id);
    return id
      ? { outcome: "SENT", providerReference: id.slice(0, 120) }
      : unknown("WHATSAPP_NO_MESSAGE_ID");
  };
}

export function defaultSenders(): Partial<
  Record<OutreachProvider, ChannelSender>
> {
  return {
    EMAIL_SMTP: createSmtpSender(),
    EMAIL_GMAIL: createGmailSender(),
    EMAIL_MICROSOFT: createGraphSender(),
    WHATSAPP_CLOUD: createWhatsAppSender(),
  };
}

// --- The cycle ---------------------------------------------------------------------------------------

type ClaimedRow = { outbox_id: string; tenant_id: string; provider: string };
type StoredMessage = {
  outboxId: string;
  tenantId: string;
  provider: OutreachProvider;
  channel: Channel;
  recipientHash: string;
  destination: string;
  payload: string;
  credentialRef: string | null;
  senderIdentity: string | null;
  accountRef: string | null;
  settings: Record<string, unknown>;
};

// outreach_message returns these codes when a claimed message must not be sent.
// A suppressed recipient is finalised by the database; a kill switch returns the
// row to the queue through a NOT_SENT outcome.
const BLOCKED_AFTER_CLAIM = new Set([
  "RECIPIENT_SUPPRESSED",
  "KILL_SWITCH_ENGAGED",
]);

const CREDENTIAL_PREFIX = "OUTREACH_CREDENTIAL_";
const MIN_SECRET_LENGTH = 32;

// OUTREACH_CREDENTIAL_<ref> must list the tenants allowed to use it in
// "tenantIds", so a tenant cannot send through another tenant's account.
function credentialsFor(
  ref: string | null,
  env: Record<string, string | undefined>,
  tenantId: string,
): Record<string, unknown> | null {
  if (!ref) return null;
  const raw = env[CREDENTIAL_PREFIX + ref];
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    const record = parsed as Record<string, unknown>;
    const tenants = Array.isArray(record.tenantIds) ? record.tenantIds : [];
    return tenants.includes(tenantId) ? record : null;
  } catch {
    return null;
  }
}

function unsubscribeLinks(
  message: StoredMessage,
  env: Record<string, string | undefined>,
  now: Date,
): { page: string; oneClick: string } | null {
  const secret = env.UNSUBSCRIBE_SECRET;
  const origin = env.PUBLIC_APP_ORIGIN;
  if (
    !secret ||
    secret.length < MIN_SECRET_LENGTH ||
    !origin ||
    !/^https?:\/\/[^\s/]+$/.test(origin)
  )
    return null;
  const tokenValue = signUnsubscribeToken(
    {
      tenantId: message.tenantId,
      channel: message.channel,
      recipientHash: message.recipientHash,
    },
    secret,
    now,
  );
  const query = `t=${encodeURIComponent(tokenValue)}`;
  return {
    page: `${origin}/unsubscribe?${query}`,
    oneClick: `${origin}/api/v1/unsubscribe?${query}`,
  };
}

async function deliver(
  message: StoredMessage,
  senders: Partial<Record<OutreachProvider, ChannelSender>>,
  env: Record<string, string | undefined>,
  now: Date,
): Promise<SendOutcome> {
  const destination = parseDestination(message.destination);
  if (!destination.ok)
    return notSent(`RECIPIENT_INVALID_${destination.reason}`);
  if (
    destination.channel !== message.channel ||
    recipientHash(destination.channel, destination.normalized) !==
      message.recipientHash
  ) {
    return notSent("RECIPIENT_MISMATCH");
  }
  const sender = senders[message.provider];
  if (!sender) return notSent("PROVIDER_NOT_AVAILABLE");
  const credentials = credentialsFor(
    message.credentialRef,
    env,
    message.tenantId,
  );
  if (!credentials) return notSent("CREDENTIAL_MISSING");
  const links = unsubscribeLinks(message, env, now);
  const link = links?.page ?? null;
  if (!link && message.channel === "EMAIL")
    return notSent("UNSUBSCRIBE_NOT_CONFIGURED");

  const composed = composeMessage(message.channel, message.payload);
  const body = link
    ? renderUnsubscribe(composed.body, link)
    : composed.body.includes("{unsubscribe_link}")
      ? composed.body.split("{unsubscribe_link}").join("reply STOP")
      : `${composed.body.trimEnd()}\n\nReply STOP to opt out.`;
  try {
    return await sender(
      {
        to: destination.address,
        subject:
          composed.subject ??
          (message.channel === "EMAIL" ? "A message for you" : null),
        body,
        from: message.senderIdentity,
        outboxId: message.outboxId,
        accountRef: message.accountRef,
        settings: message.settings ?? {},
      },
      {
        credentials,
        unsubscribeUrl: link,
        oneClickUrl: links?.oneClick ?? null,
        now,
      },
    );
  } catch (error) {
    return unknown(error instanceof Error ? error.message : "send failed");
  }
}

export type OutreachCycleResult = {
  claimed: number;
  sent: number;
  notSent: number;
  unknown: number;
};

export async function runOutreachCycle(options: {
  db: QueryDb;
  worker: string;
  batchSize: number;
  leaseSeconds: number;
  senders: Partial<Record<OutreachProvider, ChannelSender>>;
  env: Record<string, string | undefined>;
  now: () => Date;
  log: (event: Record<string, unknown>) => void;
}): Promise<OutreachCycleResult> {
  const { db, worker, log } = options;
  await db.query("SELECT engagement_expire_leases()", []);
  const { rows } = await db.query<ClaimedRow>(
    "SELECT outbox_id::text, tenant_id::text, provider FROM outreach_claim_outbox($1, $2, $3)",
    [worker, options.batchSize, options.leaseSeconds],
  );
  const result: OutreachCycleResult = {
    claimed: rows.length,
    sent: 0,
    notSent: 0,
    unknown: 0,
  };
  for (const row of rows) {
    const read = await db.query<{
      result: { code?: string; data?: StoredMessage };
    }>("SELECT public.outreach_message($1, $2::uuid) AS result", [
      worker,
      row.outbox_id,
    ]);
    const reply = read.rows[0]?.result ?? {};
    if (reply.code === "RECIPIENT_SUPPRESSED") {
      // The database has already finalised this row as FAILED.
      result.notSent += 1;
      log({
        event: "outreach_attempt",
        outboxId: row.outbox_id,
        provider: row.provider,
        outcome: "NOT_SENT",
        error: reply.code,
      });
      continue;
    }
    const stored = reply.data;
    if (!stored && !BLOCKED_AFTER_CLAIM.has(reply.code ?? "")) {
      log({ event: "outreach_lease_lost", outboxId: row.outbox_id });
      continue;
    }
    const outcome = stored
      ? await deliver(stored, options.senders, options.env, options.now())
      : notSent(reply.code ?? "BLOCKED");
    await db.query("SELECT engagement_record_outcome($1, $2, $3, $4, $5)", [
      worker,
      row.outbox_id,
      outcome.outcome,
      outcome.outcome === "SENT" ? outcome.providerReference : null,
      outcome.outcome === "SENT" ? null : outcome.error,
    ]);
    if (outcome.outcome === "SENT") result.sent += 1;
    else if (outcome.outcome === "UNKNOWN") result.unknown += 1;
    else result.notSent += 1;
    log({
      event: "outreach_attempt",
      outboxId: row.outbox_id,
      provider: row.provider,
      outcome: outcome.outcome,
      error: outcome.outcome === "SENT" ? undefined : outcome.error,
    });
  }
  return result;
}
