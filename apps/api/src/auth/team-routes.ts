import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const assignable = new Set(["ADMIN", "REVIEWER", "OPERATOR", "ANALYST"]);
const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  TEAM_FORBIDDEN: 403,
  MEMBER_NOT_FOUND: 404,
  MEMBER_VERSION_CONFLICT: 409,
  INVALID_TEAM_REQUEST: 422,
} as const;

export function registerTeam(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();

  function register(
    method: "GET" | "PATCH" | "DELETE",
    operation: "list" | "change_role" | "revoke",
  ) {
    server.route<{ Params: { id: string; memberId?: string } }>({
      method,
      url:
        "/api/v1/workspaces/:id/members" +
        (operation === "list" ? "" : "/:memberId"),
      async handler(request, reply) {
        const session = readSessionCookie(request.headers.cookie);
        if (!store || !session)
          return reply.code(401).send({ code: "UNAUTHENTICATED" });
        const { id, memberId } = request.params;
        if (!idPattern.test(id) || (memberId && !idPattern.test(memberId))) {
          return reply.code(404).send({ code: "MEMBER_NOT_FOUND" });
        }
        let role: string | null = null;
        let version: string | null = null;
        if (operation !== "list") {
          if (
            request.headers.origin !== origin ||
            !validCsrf(session, request.headers["x-csrf-token"])
          ) {
            return reply.code(403).send({ code: "CSRF_REJECTED" });
          }
          const body = request.body;
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return reply.code(422).send({ code: "INVALID_TEAM_REQUEST" });
          }
          const {
            role: wanted,
            version: expected,
            ...extra
          } = body as Record<string, unknown>;
          if (
            Object.keys(extra).length ||
            typeof expected !== "string" ||
            !/^[1-9][0-9]{0,18}$/.test(expected) ||
            BigInt(expected) > 9223372036854775807n ||
            (operation === "change_role" &&
              (typeof wanted !== "string" || !assignable.has(wanted))) ||
            (operation === "revoke" && wanted !== undefined)
          ) {
            return reply.code(422).send({ code: "INVALID_TEAM_REQUEST" });
          }
          version = expected;
          role = operation === "change_role" ? (wanted as string) : null;
        }
        try {
          const { rows } = await store.pool.query<{
            result: { code: keyof typeof errors } | { data: unknown };
          }>(
            "SELECT workspace_team($1, $2::uuid, $3, $4::uuid, $5::member_role, $6::bigint, $7) AS result",
            [
              digest(session),
              id,
              operation,
              memberId ?? null,
              role,
              version,
              request.id,
            ],
          );
          const result = rows[0].result;
          if ("code" in result)
            return reply.code(errors[result.code]).send(result);
          return result;
        } catch {
          request.log.error(
            { requestId: request.id },
            "Workspace team request failed",
          );
          return reply.code(503).send({ code: "TEAM_SERVICE_UNAVAILABLE" });
        }
      },
    });
  }

  register("GET", "list");
  register("PATCH", "change_role");
  register("DELETE", "revoke");
}
