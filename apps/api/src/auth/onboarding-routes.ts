import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  ONBOARDING_WRITE_FORBIDDEN: 403,
  INVALID_ONBOARDING: 422,
  ONBOARDING_STEP_INCOMPLETE: 409,
  ONBOARDING_COMPLETE: 409,
} as const;

export function registerOnboarding(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/onboarding";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      return run(request, reply, store, "get", null, 200);
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "POST",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const body = request.body as { operation?: unknown } | null;
      if (!body || typeof body !== "object" || body.operation !== "advance")
        return reply.code(422).send({ code: "INVALID_ONBOARDING" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      return run(request, reply, store, "advance", session, 200);
    },
  });
}

// The guarded SQL function derives every step from stored workspace data; the
// route only checks shape, origin and CSRF.
async function run(
  request: {
    id: string;
    params: { id: string };
    headers: { cookie?: string };
  },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  store: IdentityStore | null,
  operation: "get" | "advance",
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
    }>("SELECT workspace_onboarding($1,$2::uuid,$3,$4) AS result", [
      digest(session),
      params.id,
      operation,
      operation === "advance" ? request.id : null,
    ]);
    const result = rows[0].result;
    if ("code" in result) return reply.code(errors[result.code]).send(result);
    return reply.code(successStatus).send(result);
  } catch {
    return reply.code(503).send({ code: "ONBOARDING_SERVICE_UNAVAILABLE" });
  }
}
