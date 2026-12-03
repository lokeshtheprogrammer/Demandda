import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { type Result } from "./ai-routes.js";

// Routes for data requests (EXPORT and DELETE). Every call reaches the guarded
// workspace_data_requests function, which restricts privacy operations to owners
// and admins. The API only admits, maps codes and forwards.

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

const writeOperations = [
  "request_export",
  "request_delete",
  "cancel_request",
  "execute_delete",
] as const;
type WriteOperation = (typeof writeOperations)[number];

const successStatus: Record<WriteOperation, number> = {
  request_export: 200,
  request_delete: 201,
  cancel_request: 200,
  execute_delete: 200,
};

// Maps every code the guarded workspace_data_requests function can return.
export const privacyErrors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  PRIVACY_FORBIDDEN: 403,
  INVALID_PRIVACY_REQUEST: 422,
  DELETE_ALREADY_SCHEDULED: 409,
  DATA_REQUEST_NOT_FOUND: 404,
  DATA_REQUEST_NOT_OPEN: 409,
  DELETE_COOLING_OFF: 409,
};

function parseOperation(
  body: unknown,
): { operation: WriteOperation; payload: unknown } | null {
  if (typeof body !== "object" || body === null) return null;
  const { operation, requestId } = body as Record<string, unknown>;
  if (typeof operation !== "string") return null;
  if (!(writeOperations as readonly string[]).includes(operation)) return null;
  const op = operation as WriteOperation;
  if (op === "cancel_request" || op === "execute_delete") {
    if (typeof requestId !== "string" || !uuid.test(requestId)) return null;
    return { operation: op, payload: { requestId } };
  }
  return { operation: op, payload: null };
}

export async function callPrivacy(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_data_requests($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

async function run(
  reply: Reply,
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
  status: number,
) {
  try {
    const result = await callPrivacy(
      store,
      session,
      workspaceId,
      operation,
      payload,
      requestId,
    );
    if ("code" in result) {
      return reply.code(privacyErrors[result.code] ?? 422).send(result);
    }
    return reply.code(status).send(result);
  } catch {
    return reply.code(503).send({ code: "PRIVACY_SERVICE_UNAVAILABLE" });
  }
}

export function registerPrivacy(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/privacy";

  // Lists data requests and their reports. Owners and admins only.
  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      return run(
        reply,
        store,
        session,
        request.params.id,
        "list",
        null,
        null,
        200,
      );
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
      if (!input)
        return reply.code(422).send({ code: "INVALID_PRIVACY_REQUEST" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      return run(
        reply,
        store,
        session,
        request.params.id,
        input.operation,
        input.payload,
        request.id,
        successStatus[input.operation],
      );
    },
  });
}
