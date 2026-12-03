import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const entities = ["capability", "persona", "evidence"] as const;
const operations = ["create", "archive"] as const;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  TWIN_WRITE_FORBIDDEN: 403,
  INVALID_TWIN: 422,
  TWIN_EXISTS: 409,
  SUBJECT_NOT_FOUND: 404,
  TWIN_NOT_FOUND: 404,
} as const;

type Entity = (typeof entities)[number];
type Operation = (typeof operations)[number];

// Shape checks only; the guarded SQL function enforces tenant scope, name and
// subject rules, the channel limit and the archive semantics.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  return { operation: operation as Operation, payload };
}

export function registerTwinRecords(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/twin/records/:entity";

  server.route<{ Params: { id: string; entity: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      if (!entities.includes(request.params.entity as Entity))
        return reply.code(422).send({ code: "INVALID_TWIN" });
      return run(
        request,
        reply,
        store,
        request.params.entity,
        "list",
        null,
        null,
        200,
      );
    },
  });

  server.route<{ Params: { id: string; entity: string } }>({
    method: "POST",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!entities.includes(request.params.entity as Entity))
        return reply.code(422).send({ code: "INVALID_TWIN" });
      const input = parseOperation(request.body);
      if (!input) return reply.code(422).send({ code: "INVALID_TWIN" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      return run(
        request,
        reply,
        store,
        request.params.entity,
        input.operation,
        input.payload,
        session,
        input.operation === "create" ? 201 : 200,
      );
    },
  });
}

async function run(
  request: {
    id: string;
    params: { id: string; entity: string };
    headers: { cookie?: string };
  },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  store: IdentityStore | null,
  entity: string,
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
    }>(
      "SELECT workspace_business_twin($1,$2::uuid,$3,$4,$5::jsonb,$6) AS result",
      [
        digest(session),
        params.id,
        entity,
        operation,
        payload ? JSON.stringify(payload) : null,
        request.id,
      ],
    );
    const result = rows[0].result;
    if ("code" in result) return reply.code(errors[result.code]).send(result);
    return reply.code(successStatus).send(result);
  } catch {
    return reply.code(503).send({ code: "TWIN_SERVICE_UNAVAILABLE" });
  }
}
