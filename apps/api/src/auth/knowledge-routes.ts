import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const operations = ["create_base", "add_document", "search"] as const;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  KNOWLEDGE_WRITE_FORBIDDEN: 403,
  INVALID_KNOWLEDGE: 422,
  KNOWLEDGE_EXISTS: 409,
  KNOWLEDGE_BASE_NOT_FOUND: 404,
  STORAGE_NOT_READY: 409,
  STORAGE_HASH_MISMATCH: 422,
} as const;

type Operation = (typeof operations)[number];

// Shape checks only; the guarded SQL function enforces tenant scope, name and
// size rules, duplicate detection, chunking and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  return { operation: operation as Operation, payload };
}

export function registerKnowledge(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/knowledge";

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
      if (!input) return reply.code(422).send({ code: "INVALID_KNOWLEDGE" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      return run(
        request,
        reply,
        store,
        input.operation,
        input.payload,
        session,
        input.operation === "search" ? 200 : 201,
      );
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
    }>("SELECT workspace_knowledge($1,$2::uuid,$3,$4::jsonb,$5) AS result", [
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
    return reply.code(503).send({ code: "KNOWLEDGE_SERVICE_UNAVAILABLE" });
  }
}
