import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  SETTINGS_FORBIDDEN: 403,
  ONBOARDING_STEP_READ_ONLY: 403,
} as const;
export function registerSettings(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  adapter.getInstance().route<{ Params: { id: string } }>({
    method: ["GET", "PATCH"],
    url: "/api/v1/workspaces/:id/settings",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      if (
        request.method === "PATCH" &&
        (request.headers.origin !== origin ||
          !validCsrf(session, request.headers["x-csrf-token"]) ||
          !request.body ||
          typeof request.body !== "object" ||
          Array.isArray(request.body))
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      try {
        const { rows } = await store.pool.query(
          "SELECT workspace_tenant_settings($1,$2::uuid,$3::jsonb) AS result",
          [
            digest(session),
            request.params.id,
            request.method === "PATCH" ? JSON.stringify(request.body) : null,
          ],
        );
        const result = rows[0].result;
        if ("code" in result)
          return reply
            .code(errors[result.code as keyof typeof errors])
            .send(result);
        return reply.send(result);
      } catch {
        return reply.code(503).send({ code: "SETTINGS_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
