import { createHash, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import {
  parseDestination,
  parseWhatsAppWebhook,
  parseEmailEvents,
  recipientHash,
  verifyMetaSignature,
  verifyUnsubscribeToken,
  type Channel,
} from "@demandda/domain/outreach";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

// Live outreach for members (channels, dispatch, suppression, manual sends,
// bounces), the public one-click unsubscribe, and the WhatsApp delivery webhook.
// Recipient hashes are computed here with the same domain rules the worker
// uses; the guarded SQL functions enforce roles, tenancy and every send gate.

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const providers = [
  "EMAIL_SMTP",
  "EMAIL_GMAIL",
  "EMAIL_MICROSOFT",
  "WHATSAPP_CLOUD",
  "LINKEDIN_MANUAL",
] as const;
const operations = [
  "set_channel",
  "set_channel_verification",
  "dispatch",
  "suppress",
  "lift_suppression",
  "mark_manual_sent",
  "cancel_manual",
  "record_bounce",
] as const;
type Result = { code: string } | { data: unknown };
type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  DRAFT_NOT_FOUND: 404,
  OUTBOX_NOT_FOUND: 404,
  SUPPRESSION_NOT_FOUND: 404,
  CHANNEL_NOT_CONFIGURED: 404,
  WORKSPACE_SUSPENDED: 409,
  DISPATCH_ALREADY_AUTHORIZED: 409,
  CHANNEL_ALREADY_ENABLED: 409,
  NOT_IN_MANUAL_QUEUE: 409,
  OUTREACH_WRITE_FORBIDDEN: 403,
  APPROVAL_REQUIRED: 409,
  CONSENT_REQUIRED: 409,
  RECIPIENT_SUPPRESSED: 409,
  CHANNEL_NOT_READY: 409,
  CHANNEL_MISMATCH: 422,
  KILL_SWITCH_ENGAGED: 409,
  DRAFT_EXPIRED: 409,
  INVALID_OUTREACH: 422,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function outreachCall(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_outreach($1,$2::uuid,$3,$4::jsonb,$5) AS result",
    [
      digest(session),
      workspaceId,
      operation,
      payload ? JSON.stringify(payload) : null,
      requestId,
    ],
  );
  return rows[0].result;
}

function send(reply: Reply, result: Result, status: number) {
  if ("code" in result)
    return reply.code(errors[result.code] ?? 422).send(result);
  return reply.code(status).send(result);
}

/** A masked hint people can recognise without the full address being shown. */
export function addressHint(channel: Channel, address: string): string {
  if (channel === "EMAIL") {
    const [local, domain] = address.split("@");
    return `${local.slice(0, 1)}***@${domain}`.slice(0, 80);
  }
  if (channel === "WHATSAPP")
    return `${address.slice(0, 4)}…${address.slice(-3)}`;
  return address.replace(/^https:\/\/(www\.)?/, "").slice(0, 80);
}

/** Validates a channel connector change. Settings are an allow-list of non-secret keys. */
export function parseChannel(
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  const {
    provider,
    enabled,
    credentialRef,
    senderIdentity,
    accountRef,
    hourlyLimit,
    dailyLimit,
    settings,
  } = body;
  if (
    !providers.includes(provider as (typeof providers)[number]) ||
    typeof enabled !== "boolean"
  )
    return null;
  if (!Number.isInteger(hourlyLimit) || !Number.isInteger(dailyLimit))
    return null;
  if (
    credentialRef !== undefined &&
    (typeof credentialRef !== "string" ||
      !/^[A-Z][A-Z0-9_]{1,47}$/.test(credentialRef))
  )
    return null;
  if (
    accountRef !== undefined &&
    (typeof accountRef !== "string" ||
      !/^[0-9A-Za-z_-]{1,64}$/.test(accountRef))
  )
    return null;
  if (senderIdentity !== undefined) {
    if (
      typeof senderIdentity !== "string" ||
      senderIdentity.length > 200 ||
      /[\r\n]/.test(senderIdentity)
    )
      return null;
    if (String(provider).startsWith("EMAIL_")) {
      const address =
        /<([^<>\s]+)>/.exec(senderIdentity)?.[1] ?? senderIdentity.trim();
      if (!parseDestination(`email:${address}`).ok) return null;
    }
  }
  const cleanSettings: Record<string, string> = {};
  if (settings !== undefined) {
    if (!isRecord(settings)) return null;
    for (const [key, value] of Object.entries(settings)) {
      if (
        key === "templateName" &&
        typeof value === "string" &&
        /^[a-z0-9_]{1,512}$/.test(value)
      )
        cleanSettings[key] = value;
      else if (
        key === "templateLanguage" &&
        typeof value === "string" &&
        /^[a-z]{2,3}(_[A-Z]{2})?$/.test(value)
      )
        cleanSettings[key] = value;
      else return null;
    }
  }
  return {
    provider,
    enabled,
    credentialRef,
    senderIdentity,
    accountRef,
    hourlyLimit,
    dailyLimit,
    settings: cleanSettings,
  };
}

/**
 * A WhatsApp phone number ID routes delivery receipts and opt-outs to one
 * tenant, so binding it needs the operator's allow-list:
 * WHATSAPP_ACCOUNT_BINDINGS="<tenant id>:<phone number id>,...".
 */
export function whatsappAccountAllowed(
  tenantId: string,
  accountRef: string,
  bindings: string | undefined,
): boolean {
  if (!bindings) return false;
  return bindings
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) => entry === `${tenantId.toLowerCase()}:${accountRef}`);
}

const rawBodies = new WeakMap<object, Buffer>();
const MAX_WEBHOOK_BYTES = 256 * 1024;
const MIN_EVENTS_SECRET_LENGTH = 32;

// Reads a webhook body once, keeps the exact bytes for signature checks, and
// hands the parser an equivalent stream.
async function captureRawBody(
  request: object,
  payload: AsyncIterable<unknown>,
): Promise<Readable> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > MAX_WEBHOOK_BYTES) {
      throw Object.assign(new Error("Webhook body too large"), {
        statusCode: 413,
      });
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks);
  rawBodies.set(request, raw);
  return Readable.from([raw]);
}

function sameSecret(given: string, expected: string) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerOutreach(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/outreach";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      try {
        return send(
          reply,
          await outreachCall(
            store,
            session,
            request.params.id,
            "overview",
            null,
            null,
          ),
          200,
        );
      } catch {
        return reply.code(503).send({ code: "OUTREACH_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "POST",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const body = request.body;
      if (
        !isRecord(body) ||
        !operations.includes(body.operation as (typeof operations)[number])
      ) {
        return reply.code(422).send({ code: "INVALID_OUTREACH" });
      }
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      ) {
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      }
      const workspaceId = request.params.id;
      if (!uuid.test(workspaceId))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const { operation, ...payload } = body as Record<string, unknown> & {
        operation: string;
      };
      const invalid = () => reply.code(422).send({ code: "INVALID_OUTREACH" });
      try {
        if (operation === "set_channel") {
          const parsed = parseChannel(payload);
          if (!parsed) return invalid();
          if (
            parsed.provider === "WHATSAPP_CLOUD" &&
            parsed.enabled === true &&
            !whatsappAccountAllowed(
              workspaceId,
              String(parsed.accountRef ?? ""),
              process.env.WHATSAPP_ACCOUNT_BINDINGS,
            )
          ) {
            return reply.code(403).send({ code: "ACCOUNT_NOT_PROVISIONED" });
          }
          return send(
            reply,
            await outreachCall(
              store,
              session,
              workspaceId,
              operation,
              parsed,
              request.id,
            ),
            200,
          );
        }
        if (operation === "dispatch") {
          if (
            typeof payload.draftId !== "string" ||
            !uuid.test(payload.draftId)
          )
            return invalid();
          const overview = await outreachCall(
            store,
            session,
            workspaceId,
            "overview",
            null,
            null,
          );
          if ("code" in overview) return send(reply, overview, 200);
          const ready = (
            overview.data as {
              readyToDispatch: { draftId: string; destination: string }[];
            }
          ).readyToDispatch;
          const draft = ready.find((item) => item.draftId === payload.draftId);
          if (!draft)
            return reply.code(409).send({ code: "APPROVAL_REQUIRED" });
          const destination = parseDestination(draft.destination);
          if (!destination.ok)
            return reply
              .code(422)
              .send({ code: "RECIPIENT_INVALID", reason: destination.reason });
          return send(
            reply,
            await outreachCall(
              store,
              session,
              workspaceId,
              "dispatch",
              {
                draftId: draft.draftId,
                channel: destination.channel,
                recipientHash: recipientHash(
                  destination.channel,
                  destination.normalized,
                ),
              },
              request.id,
            ),
            201,
          );
        }
        if (operation === "suppress") {
          const { channel, address, reason } = payload;
          if (
            typeof channel !== "string" ||
            typeof address !== "string" ||
            address.length > 300
          )
            return invalid();
          const destination = parseDestination(
            `${channel.toLowerCase()}:${address}`,
          );
          if (!destination.ok)
            return reply
              .code(422)
              .send({ code: "RECIPIENT_INVALID", reason: destination.reason });
          return send(
            reply,
            await outreachCall(
              store,
              session,
              workspaceId,
              "suppress",
              {
                channel: destination.channel,
                recipientHash: recipientHash(
                  destination.channel,
                  destination.normalized,
                ),
                addressHint: addressHint(
                  destination.channel,
                  destination.address,
                ),
                reason: reason ?? "MANUAL",
              },
              request.id,
            ),
            201,
          );
        }
        for (const key of ["suppressionId", "outboxId"]) {
          const value = payload[key];
          if (
            value !== undefined &&
            (typeof value !== "string" || !uuid.test(value))
          )
            return invalid();
        }
        return send(
          reply,
          await outreachCall(
            store,
            session,
            workspaceId,
            operation,
            payload,
            request.id,
          ),
          200,
        );
      } catch {
        return reply.code(503).send({ code: "OUTREACH_SERVICE_UNAVAILABLE" });
      }
    },
  });

  // --- Public one-click unsubscribe -------------------------------------------------------------
  // GET only checks the token, so link scanners cannot unsubscribe anyone; the
  // recipient confirms with POST (RFC 8058 one-click clients POST directly).
  const verify = (token: unknown) => {
    const secret = process.env.UNSUBSCRIBE_SECRET;
    if (!secret || secret.length < 32)
      return { ok: false as const, reason: "NOT_CONFIGURED" };
    if (typeof token !== "string")
      return { ok: false as const, reason: "MALFORMED" };
    return verifyUnsubscribeToken(token, secret, new Date());
  };

  server.route<{ Querystring: { t?: string } }>({
    method: "GET",
    url: "/api/v1/unsubscribe",
    async handler(request, reply) {
      const checked = verify(request.query?.t);
      if (!checked.ok)
        return reply
          .code(checked.reason === "NOT_CONFIGURED" ? 503 : 400)
          .send({ code: checked.reason });
      return reply.code(200).send({ data: { channel: checked.channel } });
    },
  });

  server.route<{ Querystring: { t?: string }; Body: unknown }>({
    method: "POST",
    url: "/api/v1/unsubscribe",
    async handler(request, reply) {
      const bodyToken = isRecord(request.body) ? request.body.t : undefined;
      const checked = verify(bodyToken ?? request.query?.t);
      if (!checked.ok)
        return reply
          .code(checked.reason === "NOT_CONFIGURED" ? 503 : 400)
          .send({ code: checked.reason });
      if (!store)
        return reply.code(503).send({ code: "OUTREACH_SERVICE_UNAVAILABLE" });
      try {
        const { rows } = await store.pool.query<{ result: Result }>(
          "SELECT outreach_unsubscribe($1::uuid, $2, $3) AS result",
          [checked.tenantId, checked.channel, checked.recipientHash],
        );
        const result = rows[0].result;
        if ("code" in result) return reply.code(400).send(result);
        return reply.code(200).send({ data: { unsubscribed: true } });
      } catch {
        return reply.code(503).send({ code: "OUTREACH_SERVICE_UNAVAILABLE" });
      }
    },
  });

  // --- WhatsApp Cloud API webhook -----------------------------------------------------------------
  server.route<{ Querystring: Record<string, string | undefined> }>({
    method: "GET",
    url: "/api/v1/webhooks/whatsapp",
    async handler(request, reply) {
      const expected = process.env.WHATSAPP_VERIFY_TOKEN;
      const query = request.query ?? {};
      if (
        !expected ||
        query["hub.mode"] !== "subscribe" ||
        typeof query["hub.verify_token"] !== "string" ||
        !sameSecret(query["hub.verify_token"], expected) ||
        typeof query["hub.challenge"] !== "string" ||
        !/^[0-9A-Za-z_-]{1,200}$/.test(query["hub.challenge"])
      ) {
        return reply.code(403).send({ code: "VERIFICATION_FAILED" });
      }
      return reply
        .code(200)
        .header("content-type", "text/plain")
        .send(query["hub.challenge"]);
    },
  });

  server.route({
    method: "POST",
    url: "/api/v1/webhooks/whatsapp",
    preParsing: (request, _reply, payload) => captureRawBody(request, payload),
    async handler(request, reply) {
      const appSecret = process.env.WHATSAPP_APP_SECRET;
      if (!store || !appSecret)
        return reply.code(503).send({ code: "WEBHOOK_NOT_CONFIGURED" });
      const raw = rawBodies.get(request) ?? Buffer.alloc(0);
      const signature = request.headers["x-hub-signature-256"];
      if (
        !verifyMetaSignature(
          raw,
          Array.isArray(signature) ? signature[0] : signature,
          appSecret,
        )
      ) {
        return reply.code(401).send({ code: "BAD_SIGNATURE" });
      }
      const payloadSha = createHash("sha256").update(raw).digest("hex");
      const events = parseWhatsAppWebhook(request.body, new Date());
      let recorded = 0;
      try {
        for (const event of events) {
          const destination = event.recipient
            ? parseDestination(`whatsapp:${event.recipient}`)
            : null;
          const hash = destination?.ok
            ? recipientHash("WHATSAPP", destination.normalized)
            : null;
          const { rows } = await store.pool.query<{ result: Result }>(
            "SELECT outreach_record_delivery($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9) AS result",
            [
              "WHATSAPP_CLOUD",
              event.account,
              event.eventId,
              payloadSha,
              event.reference,
              event.event,
              event.detail,
              event.occurredAt,
              hash,
            ],
          );
          if ("data" in rows[0].result) recorded += 1;
        }
      } catch {
        // Meta retries on non-2xx; a transient database error should be retried.
        return reply.code(503).send({ code: "OUTREACH_SERVICE_UNAVAILABLE" });
      }
      return reply
        .code(200)
        .send({ data: { received: events.length, recorded } });
    },
  });

  // Bounce and complaint events from the email provider integration. Each batch
  // is signed with EMAIL_EVENTS_SECRET; the outbox row named by each event gives
  // the tenant, so no recipient address is accepted.
  server.route({
    method: "POST",
    url: "/api/v1/webhooks/email-events",
    preParsing: (request, _reply, payload) => captureRawBody(request, payload),
    async handler(request, reply) {
      const secret = process.env.EMAIL_EVENTS_SECRET;
      if (!store || !secret || secret.length < MIN_EVENTS_SECRET_LENGTH)
        return reply.code(503).send({ code: "WEBHOOK_NOT_CONFIGURED" });
      const raw = rawBodies.get(request) ?? Buffer.alloc(0);
      const signature = request.headers["x-demandda-signature"];
      if (
        !verifyMetaSignature(
          raw,
          Array.isArray(signature) ? signature[0] : signature,
          secret,
        )
      ) {
        return reply.code(401).send({ code: "BAD_SIGNATURE" });
      }
      const events = parseEmailEvents(request.body);
      if (!events) return reply.code(422).send({ code: "INVALID_OUTREACH" });
      const payloadSha = createHash("sha256").update(raw).digest("hex");
      let recorded = 0;
      try {
        for (const event of events) {
          const { rows } = await store.pool.query<{ result: Result }>(
            "SELECT outreach_record_email_event($1, $2, $3, $4, $5, $6::timestamptz) AS result",
            [
              event.outboxId,
              event.id,
              payloadSha,
              event.event,
              event.detail,
              event.occurredAt.toISOString(),
            ],
          );
          if ("data" in rows[0].result) recorded += 1;
        }
      } catch {
        // A transient database error is retried by the sender; replays are
        // deduplicated by event id, so a retried batch is safe.
        return reply.code(503).send({ code: "OUTREACH_SERVICE_UNAVAILABLE" });
      }
      return reply
        .code(200)
        .send({ data: { received: events.length, recorded } });
    },
  });
}
