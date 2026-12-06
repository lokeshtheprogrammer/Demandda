import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { verifyWebhookSignature } from "@demandda/domain/webhook";
import type { IdentityStore } from "./store.js";

// Server-to-server deliveries. Authentication is the HMAC signature, so there is
// no session cookie and no CSRF token. A connector stays unreachable until its
// per-connector secret is configured in the environment.
const connectors: Record<string, string> = { "nritax-ai": "NRITAX_AI" };
const identifier = /^[A-Za-z0-9_.:-]{1,128}$/;
const maxBodyBytes = 256 * 1024;

const errors: Record<string, number> = {
  CONNECTOR_NOT_FOUND: 404,
  BAD_SIGNATURE: 401,
  STALE_TIMESTAMP: 401,
  ACCOUNT_MISMATCH: 403,
  REPLAYED: 409,
  EVENT_HASH_CONFLICT: 409,
  INVALID_WEBHOOK: 422,
};

// The raw bytes are what the signature covers, so they are kept per request
// before Fastify parses the JSON body.
const rawBodies = new WeakMap<object, Buffer>();

function header(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export function registerWebhooks(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
) {
  const server = adapter.getInstance();

  server.route<{ Params: { connector: string } }>({
    method: "POST",
    url: "/api/v1/connectors/:connector/webhooks",
    preParsing: async (request, _reply, payload) => {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of payload) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > maxBodyBytes) {
          throw Object.assign(new Error("Webhook body too large"), {
            statusCode: 413,
          });
        }
        chunks.push(buffer);
      }
      const raw = Buffer.concat(chunks);
      rawBodies.set(request, raw);
      return Readable.from([raw]);
    },
    async handler(request, reply) {
      const connector = request.params.connector;
      const provider = connectors[connector];
      if (!provider)
        return reply.code(404).send({ code: "CONNECTOR_NOT_FOUND" });

      const secret =
        process.env[
          "DEMANDDA_WEBHOOK_SECRET_" +
            connector.replace(/-/g, "_").toUpperCase()
        ];
      if (!store || !secret)
        return reply.code(503).send({ code: "WEBHOOK_NOT_CONFIGURED" });

      const timestamp = header(request.headers["x-demandda-timestamp"]);
      const signature = header(request.headers["x-demandda-signature"]);
      const account = header(request.headers["x-demandda-account"]);
      const event = header(request.headers["x-demandda-event"]);
      if (
        !account ||
        !identifier.test(account) ||
        !event ||
        !identifier.test(event)
      )
        return reply.code(422).send({ code: "INVALID_WEBHOOK" });

      const raw = rawBodies.get(request) ?? Buffer.alloc(0);
      const verdict = verifyWebhookSignature({
        secret,
        timestamp,
        body: raw,
        signature,
        now: Math.floor(Date.now() / 1000),
      });
      if (!verdict.ok) {
        const code =
          verdict.reason === "STALE_TIMESTAMP"
            ? "STALE_TIMESTAMP"
            : "BAD_SIGNATURE";
        return reply.code(401).send({ code });
      }

      // The guarded function resolves the tenant from the bound account, then
      // records the event id once. Replays and unbound accounts are refused there.
      const payloadSha256 = createHash("sha256").update(raw).digest("hex");
      try {
        const { rows } = await store.pool.query<{
          result: { code: string } | { data: unknown };
        }>("SELECT connector_webhook_accept($1,$2,$3,$4) AS result", [
          provider,
          account,
          event,
          payloadSha256,
        ]);
        const result = rows[0].result;
        if ("code" in result)
          return reply.code(errors[result.code] ?? 422).send(result);
        return reply.code(202).send(result);
      } catch {
        return reply.code(503).send({ code: "WEBHOOK_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
