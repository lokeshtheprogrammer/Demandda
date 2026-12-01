import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  FACT_WRITE_FORBIDDEN: 403,
  INVALID_FACT: 422,
} as const;
function parse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const {
    key,
    value,
    unitCode = "",
    sourceKind,
    sourceReference = "",
    validUntil = "",
    ...extra
  } = body as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof key !== "string" ||
    !/^[a-z][a-z0-9_.-]{0,99}$/.test(key) ||
    value === undefined ||
    typeof unitCode !== "string" ||
    !/^[a-z0-9_-]{0,32}$/i.test(unitCode) ||
    !["MANUAL", "DOCUMENT", "WEBSITE", "CONNECTOR"].includes(
      String(sourceKind),
    ) ||
    typeof sourceReference !== "string" ||
    sourceReference.length > 2048 ||
    typeof validUntil !== "string"
  )
    return;
  const date = validUntil ? new Date(validUntil) : null;
  if (
    validUntil &&
    (Number.isNaN(date?.valueOf()) || date?.toISOString() !== validUntil)
  )
    return;
  return { key, value, unitCode, sourceKind, sourceReference, validUntil };
}
export function registerFacts(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  adapter.getInstance().route<{ Params: { id: string } }>({
    method: ["GET", "POST"],
    url: "/api/v1/workspaces/:id/twin/facts",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const input = request.method === "POST" ? parse(request.body) : undefined;
      if (
        request.method === "POST" &&
        (!input ||
          request.headers.origin !== origin ||
          !validCsrf(session, request.headers["x-csrf-token"]))
      )
        return reply
          .code(input ? 403 : 422)
          .send({ code: input ? "CSRF_REJECTED" : "INVALID_FACT" });
      try {
        const { rows } = await store.pool.query<{
          result: { code: keyof typeof errors } | { data: unknown };
        }>(
          "SELECT workspace_business_facts($1,$2::uuid,$3::jsonb,$4) AS result",
          [
            digest(session),
            request.params.id,
            input ? JSON.stringify(input) : null,
            request.id,
          ],
        );
        const result = rows[0].result;
        if ("code" in result)
          return reply.code(errors[result.code]).send(result);
        return reply.code(input ? 201 : 200).send(result);
      } catch {
        return reply.code(503).send({ code: "FACT_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
