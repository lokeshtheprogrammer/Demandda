import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Outreach channel rules shared by the API (dispatch, unsubscribe, webhooks) and
 * the worker (sending). A draft's destination names its channel, for example
 * "email:ravi@example.com", "whatsapp:+919876543210" or
 * "linkedin:https://www.linkedin.com/in/ravi". The destination and payload are
 * covered by the approval envelope, so the channel and subject are approved too.
 */

export type Channel = "EMAIL" | "WHATSAPP" | "LINKEDIN";

export type Destination =
  | { ok: true; channel: Channel; address: string; normalized: string }
  | { ok: false; reason: string };

const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,63}$/;
const E164 = /^\+[1-9][0-9]{7,14}$/;

export function parseDestination(destination: string): Destination {
  const colon = destination.indexOf(":");
  if (colon < 1) return { ok: false, reason: "CHANNEL_UNKNOWN" };
  const scheme = destination.slice(0, colon).trim().toLowerCase();
  const rest = destination.slice(colon + 1).trim();
  if (scheme === "email") {
    if (rest.length > 254 || !EMAIL.test(rest))
      return { ok: false, reason: "EMAIL_INVALID" };
    return {
      ok: true,
      channel: "EMAIL",
      address: rest,
      normalized: rest.toLowerCase(),
    };
  }
  if (scheme === "whatsapp") {
    const compact = rest.replace(/[\s().-]/g, "");
    if (!E164.test(compact)) return { ok: false, reason: "PHONE_INVALID" };
    return {
      ok: true,
      channel: "WHATSAPP",
      address: compact,
      normalized: compact,
    };
  }
  if (scheme === "linkedin") {
    let url: URL;
    try {
      url = new URL(rest);
    } catch {
      return { ok: false, reason: "LINKEDIN_INVALID" };
    }
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "").toLowerCase();
    if (
      url.protocol !== "https:" ||
      !(host === "linkedin.com" || host.endsWith(".linkedin.com")) ||
      !/^\/(in|company)\/[a-z0-9_%-]{2,100}$/.test(path)
    ) {
      return { ok: false, reason: "LINKEDIN_INVALID" };
    }
    const normalized = `https://${host}${path}`;
    return { ok: true, channel: "LINKEDIN", address: normalized, normalized };
  }
  return { ok: false, reason: "CHANNEL_UNKNOWN" };
}

/** SHA-256 of channel and normalised address: what the suppression list stores. */
export function recipientHash(channel: Channel, normalized: string): string {
  return createHash("sha256").update(`${channel}\n${normalized}`).digest("hex");
}

/** Email drafts begin "Subject: ..." then a blank line; other channels are plain text. */
export function composeMessage(
  channel: Channel,
  payload: string,
): { subject: string | null; body: string } {
  if (channel !== "EMAIL") return { subject: null, body: payload };
  const match = /^Subject:[ \t]*([^\r\n]*)\r?\n\r?\n([\s\S]*)$/.exec(payload);
  return match
    ? { subject: match[1].trim(), body: match[2] }
    : { subject: null, body: payload };
}

// --- Unsubscribe ---------------------------------------------------------------------

const TOKEN_DAYS = 365;
const MIN_SECRET_LENGTH = 32;

const b64 = (value: Buffer | string) =>
  Buffer.from(value).toString("base64url");

function sign(part: string, secret: string) {
  return createHmac("sha256", secret).update(part).digest();
}

export function signUnsubscribeToken(
  subject: { tenantId: string; channel: Channel; recipientHash: string },
  secret: string,
  now: Date,
): string {
  if (secret.length < MIN_SECRET_LENGTH)
    throw new Error("unsubscribe secret is too short");
  const part = b64(
    JSON.stringify({
      t: subject.tenantId,
      c: subject.channel,
      h: subject.recipientHash,
      e: Math.floor(now.getTime() / 1000) + TOKEN_DAYS * 86_400,
    }),
  );
  return `${part}.${b64(sign(part, secret))}`;
}

export function verifyUnsubscribeToken(
  token: string,
  secret: string,
  now: Date,
):
  | { ok: true; tenantId: string; channel: Channel; recipientHash: string }
  | { ok: false; reason: string } {
  const [part, signature, extra] =
    typeof token === "string" ? token.split(".") : [];
  if (!part || !signature || extra !== undefined || token.length > 1000)
    return { ok: false, reason: "MALFORMED" };
  const expected = sign(part, secret);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "SIGNATURE_INVALID" };
  }
  let body: { t?: unknown; c?: unknown; h?: unknown; e?: unknown };
  try {
    body = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "MALFORMED" };
  }
  if (
    typeof body.t !== "string" ||
    !/^[0-9a-f-]{36}$/.test(body.t) ||
    (body.c !== "EMAIL" && body.c !== "WHATSAPP" && body.c !== "LINKEDIN") ||
    typeof body.h !== "string" ||
    !/^[0-9a-f]{64}$/.test(body.h) ||
    typeof body.e !== "number"
  ) {
    return { ok: false, reason: "MALFORMED" };
  }
  if (body.e * 1000 < now.getTime()) return { ok: false, reason: "EXPIRED" };
  return { ok: true, tenantId: body.t, channel: body.c, recipientHash: body.h };
}

/** Puts the personal unsubscribe link into the approved text, or appends it. */
export function renderUnsubscribe(body: string, url: string): string {
  return body.includes("{unsubscribe_link}")
    ? body.split("{unsubscribe_link}").join(url)
    : `${body.trimEnd()}\n\nTo stop receiving these messages: ${url}`;
}

// --- Email ---------------------------------------------------------------------------------

const noBreaks = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

function encodeHeader(value: string) {
  return `=?UTF-8?B?${Buffer.from(noBreaks(value), "utf8").toString("base64")}?=`;
}

/** An RFC 5322 plain-text message with RFC 8058 one-click unsubscribe headers. */
export function buildRawEmail(message: {
  from: string;
  to: string;
  subject: string;
  body: string;
  unsubscribeUrl: string;
  messageId: string;
  date: Date;
}): string {
  const headers = [
    `From: ${noBreaks(message.from)}`,
    `To: ${noBreaks(message.to)}`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${message.date.toUTCString()}`,
    `Message-ID: ${noBreaks(message.messageId)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    `List-Unsubscribe: <${noBreaks(message.unsubscribeUrl)}>`,
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
  ];
  const body = message.body.replace(/\r?\n/g, "\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

// --- WhatsApp webhooks ----------------------------------------------------------------------------

/** Meta signs the raw body: X-Hub-Signature-256: sha256=<hex HMAC with the app secret>. */
export function verifyMetaSignature(
  raw: Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!header || !header.startsWith("sha256=") || appSecret.length === 0)
    return false;
  const given = Buffer.from(header.slice(7), "hex");
  const expected = createHmac("sha256", appSecret).update(raw).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type WhatsAppEvent = {
  account: string;
  eventId: string;
  reference: string | null;
  event: "DELIVERED" | "READ" | "FAILED" | "OPTED_OUT";
  detail: string;
  occurredAt: string;
  recipient: string | null;
};

// Error 131050: the user has stopped marketing messages from this business.
const WHATSAPP_OPT_OUT_ERROR = 131050;
const STOP_WORDS = /^\s*(stop|unsubscribe|opt[\s-]?out|cancel)\s*[.!]?\s*$/i;

function epochIso(value: unknown, fallback: Date): string {
  const seconds =
    typeof value === "string"
      ? Number(value)
      : typeof value === "number"
        ? value
        : NaN;
  return Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000).toISOString()
    : fallback.toISOString();
}

/** Delivery statuses and STOP replies from a WhatsApp Cloud API webhook. */
export function parseWhatsAppWebhook(
  body: unknown,
  now: Date,
): WhatsAppEvent[] {
  const events: WhatsAppEvent[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (
    !isObj(body) ||
    body.object !== "whatsapp_business_account" ||
    !Array.isArray(body.entry)
  )
    return events;
  for (const entry of body.entry) {
    if (!isObj(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isObj(change) || change.field !== "messages" || !isObj(change.value))
        continue;
      const value = change.value;
      const account =
        isObj(value.metadata) &&
        typeof value.metadata.phone_number_id === "string"
          ? value.metadata.phone_number_id
          : null;
      if (!account) continue;
      for (const status of Array.isArray(value.statuses)
        ? value.statuses
        : []) {
        if (
          !isObj(status) ||
          typeof status.id !== "string" ||
          typeof status.status !== "string"
        )
          continue;
        const errors = Array.isArray(status.errors)
          ? status.errors.filter(isObj)
          : [];
        const optedOut = errors.some((e) => e.code === WHATSAPP_OPT_OUT_ERROR);
        const event =
          status.status === "delivered"
            ? "DELIVERED"
            : status.status === "read"
              ? "READ"
              : status.status === "failed"
                ? optedOut
                  ? "OPTED_OUT"
                  : "FAILED"
                : null;
        if (!event) continue;
        const detail = errors
          .map((e) => `${String(e.code ?? "")} ${String(e.title ?? "")}`.trim())
          .join("; ");
        events.push({
          account,
          eventId: `${status.id}:${status.status}`.slice(0, 128),
          reference: status.id.slice(0, 120),
          event,
          detail: detail.slice(0, 300),
          occurredAt: epochIso(status.timestamp, now),
          recipient:
            typeof status.recipient_id === "string"
              ? `+${status.recipient_id.replace(/^\+/, "")}`
              : null,
        });
      }
      for (const message of Array.isArray(value.messages)
        ? value.messages
        : []) {
        if (
          !isObj(message) ||
          typeof message.id !== "string" ||
          typeof message.from !== "string"
        )
          continue;
        const text =
          isObj(message.text) && typeof message.text.body === "string"
            ? message.text.body
            : "";
        if (!STOP_WORDS.test(text)) continue;
        events.push({
          account,
          eventId: message.id.slice(0, 128),
          reference: null,
          event: "OPTED_OUT",
          detail: "Recipient replied STOP",
          occurredAt: epochIso(message.timestamp, now),
          recipient: `+${message.from.replace(/^\+/, "")}`,
        });
      }
    }
  }
  return events;
}

export type EmailEvent = {
  id: string;
  outboxId: string;
  event: "BOUNCED" | "COMPLAINED";
  detail: string;
  occurredAt: Date;
};

const OUTBOX_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EMAIL_EVENTS = 100;

// Parses a signed batch of provider bounce or complaint events. Returns null for
// any malformed batch, so a partly valid batch is never half recorded.
export function parseEmailEvents(body: unknown): EmailEvent[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const events = (body as { events?: unknown }).events;
  if (
    !Array.isArray(events) ||
    events.length < 1 ||
    events.length > MAX_EMAIL_EVENTS
  )
    return null;
  const parsed: EmailEvent[] = [];
  for (const item of events) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    const outboxId = typeof record.outboxId === "string" ? record.outboxId : "";
    const kind = record.event;
    const detail =
      record.detail === undefined
        ? ""
        : typeof record.detail === "string"
          ? record.detail
          : null;
    const occurredAt =
      typeof record.occurredAt === "string"
        ? new Date(record.occurredAt)
        : null;
    if (
      id.length < 1 ||
      id.length > 128 ||
      !OUTBOX_ID_RE.test(outboxId) ||
      (kind !== "BOUNCED" && kind !== "COMPLAINED") ||
      detail === null ||
      detail.length > 300 ||
      occurredAt === null ||
      Number.isNaN(occurredAt.getTime())
    )
      return null;
    parsed.push({ id, outboxId, event: kind, detail, occurredAt });
  }
  return parsed;
}
