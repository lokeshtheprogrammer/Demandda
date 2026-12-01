import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

function utcDate(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    value.startsWith("0000")
  )
    return;
  const date = new Date(value + "T00:00:00.000Z");
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value)
    return;
  return date.toISOString();
}

function declaration(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { from, until, available, ...extra } = body as Record<string, unknown>;
  const start = utcDate(from);
  const end = utcDate(until);
  if (
    !start ||
    !end ||
    start >= end ||
    Object.keys(extra).length ||
    typeof available !== "string" ||
    (available !== "" &&
      !/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?$/.test(available))
  )
    return;
  return { from: start, until: end, available: available || null };
}

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  OFFERING_NOT_FOUND: 404,
  OFFERING_WRITE_FORBIDDEN: 403,
  CAPACITY_OVERLAP: 409,
  CAPACITY_WITHDRAWAL_UNAVAILABLE: 409,
} as const;

export function registerCapacity(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const base = "/api/v1/workspaces/:id/twin/offerings/:offeringId/capacity";
  function register(url: string, method: ("GET" | "POST" | "DELETE")[]) {
    adapter
      .getInstance()
      .route<{ Params: { id: string; offeringId: string; windowId?: string } }>(
        {
          method,
          url,
          async handler(request, reply) {
            const session = readSessionCookie(request.headers.cookie);
            if (!store || !session)
              return reply.code(401).send({ code: "UNAUTHENTICATED" });
            const { id, offeringId } = request.params;
            if (
              ![id, offeringId].every((value) =>
                /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value),
              )
            ) {
              return reply.code(404).send({ code: "OFFERING_NOT_FOUND" });
            }
            const creating = request.method === "POST";
            const withdrawing = request.method === "DELETE";
            const withdrawId = request.params.windowId;
            if (
              withdrawing &&
              (!withdrawId ||
                !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(
                  withdrawId,
                ))
            )
              return reply.code(404).send({ code: "CAPACITY_NOT_FOUND" });
            if (
              (creating || withdrawing) &&
              (request.headers.origin !== origin ||
                !validCsrf(session, request.headers["x-csrf-token"]))
            ) {
              return reply.code(403).send({ code: "CSRF_REJECTED" });
            }
            const input = creating
              ? declaration(request.body)
              : withdrawing
                ? { withdrawId }
                : undefined;
            if (creating && !input)
              return reply.code(422).send({ code: "INVALID_CAPACITY" });
            try {
              const { rows } = await store.pool.query<{
                result: { code: keyof typeof errors } | { data: unknown };
              }>(
                "SELECT workspace_offering_capacity($1, $2::uuid, $3::uuid, $4::jsonb, $5) AS result",
                [
                  digest(session),
                  id,
                  offeringId,
                  input ? JSON.stringify(input) : null,
                  request.id,
                ],
              );
              const result = rows[0].result;
              if ("code" in result)
                return reply.code(errors[result.code]).send(result);
              return reply.code(creating ? 201 : 200).send(result);
            } catch {
              request.log.error(
                { requestId: request.id },
                "Offering capacity request failed",
              );
              return reply
                .code(503)
                .send({ code: "CAPACITY_SERVICE_UNAVAILABLE" });
            }
          },
        },
      );
  }
  register(base, ["GET", "POST"]);
  register(base + "/:windowId", ["DELETE"]);
}
