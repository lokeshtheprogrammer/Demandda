import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const operations = ["link", "verify", "reserve", "release"] as const;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  CAPACITY_WRITE_FORBIDDEN: 403,
  INVALID_CAPACITY: 422,
  OFFERING_NOT_FOUND: 404,
  CAPACITY_NOT_FOUND: 404,
  RESERVATION_NOT_FOUND: 404,
  CAPACITY_LINK_EXISTS: 409,
  CAPACITY_ALREADY_VERIFIED: 409,
  CAPACITY_NOT_VERIFIED: 409,
  CAPACITY_INSUFFICIENT: 409,
  CAPACITY_UNAVAILABLE: 409,
} as const;

type Operation = (typeof operations)[number];

// Shape checks only; the guarded SQL function is the authority for tenant scope,
// verification state, capacity arithmetic and window containment.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  if (
    Object.values(payload).some(
      (value) => value !== null && typeof value === "object",
    )
  )
    return;
  return { operation: operation as Operation, payload };
}

export function registerCapacityOperations(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/capacity/operations";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      return run(request, reply, store, "list", null, null, 200);
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "POST",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const input = parseOperation(request.body);
      if (!input) return reply.code(422).send({ code: "INVALID_CAPACITY" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      const status =
        input.operation === "link" || input.operation === "reserve" ? 201 : 200;
      return run(
        request,
        reply,
        store,
        input.operation,
        input.payload,
        session,
        status,
      );
    },
  });

  server.route<{
    Params: { id: string };
    Querystring: Record<string, string | undefined>;
  }>({
    method: "GET",
    url: "/api/v1/workspaces/:id/capacity/plan",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const { offeringId, units, from, until } = request.query ?? {};
      if (typeof offeringId !== "string" || !uuid.test(offeringId))
        return reply.code(404).send({ code: "OFFERING_NOT_FOUND" });
      const quote =
        units !== undefined || from !== undefined || until !== undefined
          ? JSON.stringify({ units, from, until })
          : null;
      try {
        const { rows } = await store.pool.query<{
          result: { code: keyof typeof errors } | { data: unknown };
        }>(
          "SELECT workspace_capacity_plan($1,$2::uuid,$3::uuid,$4::jsonb) AS result",
          [digest(session), request.params.id, offeringId, quote],
        );
        const result = rows[0].result;
        if ("code" in result)
          return reply.code(errors[result.code] ?? 422).send(result);
        return reply.code(200).send(result);
      } catch {
        return reply.code(503).send({ code: "CAPACITY_SERVICE_UNAVAILABLE" });
      }
    },
  });
}

async function run(
  request: {
    id: string;
    params: { id: string };
    headers: { cookie?: string };
  },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  store: IdentityStore | null,
  operation: Operation | "list",
  payload: unknown,
  verifiedSession: string | null,
  successStatus: number,
) {
  const session = verifiedSession ?? readSessionCookie(request.headers.cookie);
  if (!store || !session)
    return reply.code(401).send({ code: "UNAUTHENTICATED" });
  const params = request.params as { id: string };
  if (!uuid.test(params.id))
    return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
  try {
    const { rows } = await store.pool.query<{
      result: { code: keyof typeof errors } | { data: unknown };
    }>("SELECT workspace_capacity_ops($1,$2::uuid,$3,$4::jsonb,$5) AS result", [
      digest(session),
      params.id,
      operation,
      payload ? JSON.stringify(payload) : null,
      request.id,
    ]);
    const result = rows[0].result;
    if ("code" in result) return reply.code(errors[result.code]).send(result);
    return reply.code(successStatus).send(result);
  } catch {
    return reply.code(503).send({ code: "CAPACITY_SERVICE_UNAVAILABLE" });
  }
}
