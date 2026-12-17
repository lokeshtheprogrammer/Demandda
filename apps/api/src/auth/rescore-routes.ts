import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

// Background re-scoring for members: the status of a workspace's runs, the
// explained score history of one match, the policy, and an on-demand request.
// The guarded SQL function enforces membership, roles, tenancy and audit.

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const writeOperations = ["set_policy", "request"] as const;
type WriteOperation = (typeof writeOperations)[number];
type Result = { code: string } | { data: unknown };

const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  MATCH_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  RESCORE_WRITE_FORBIDDEN: 403,
  INVALID_RESCORE: 422,
};

type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

function parseWrite(
  body: unknown,
): { operation: WriteOperation; payload: Record<string, unknown> } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!writeOperations.includes(operation as WriteOperation)) return null;
  if (operation === "set_policy") {
    const { enabled, intervalMinutes, debounceSeconds, maxMatchesPerRun } =
      payload;
    const isInt = (value: unknown) => Number.isInteger(value);
    if (
      typeof enabled !== "boolean" ||
      !isInt(intervalMinutes) ||
      !isInt(debounceSeconds) ||
      !isInt(maxMatchesPerRun)
    ) {
      return null;
    }
    return {
      operation,
      payload: { enabled, intervalMinutes, debounceSeconds, maxMatchesPerRun },
    };
  }
  return { operation: operation as WriteOperation, payload: {} };
}

async function call(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_rescore($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

async function respond(
  reply: Reply,
  run: () => Promise<Result>,
  status: number,
) {
  try {
    const result = await run();
    if ("code" in result) {
      return reply.code(errors[result.code] ?? 422).send(result);
    }
    return reply.code(status).send(result);
  } catch {
    return reply.code(503).send({ code: "RESCORE_SERVICE_UNAVAILABLE" });
  }
}

export function registerRescore(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/discover/rescore";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      return respond(
        reply,
        () => call(store, session, request.params.id, "status", null, null),
        200,
      );
    },
  });

  server.route<{ Params: { id: string; matchId: string } }>({
    method: "GET",
    url: url + "/history/:matchId",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      if (!uuid.test(request.params.matchId))
        return reply.code(404).send({ code: "MATCH_NOT_FOUND" });
      return respond(
        reply,
        () =>
          call(
            store,
            session,
            request.params.id,
            "history",
            { matchId: request.params.matchId },
            null,
          ),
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
      const input = parseWrite(request.body);
      if (!input) return reply.code(422).send({ code: "INVALID_RESCORE" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      return respond(
        reply,
        () =>
          call(
            store,
            session,
            request.params.id,
            input.operation,
            input.payload,
            request.id,
          ),
        200,
      );
    },
  });
}
