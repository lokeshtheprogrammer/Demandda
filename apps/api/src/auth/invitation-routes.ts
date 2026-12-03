import { randomBytes } from "node:crypto";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, emailLookupHmac, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  INVITATION_FORBIDDEN: 403,
  INVITATION_INVALID: 422,
  INVALID_INVITATION: 422,
  RECENT_AUTH_REQUIRED: 403,
  OWNERSHIP_FORBIDDEN: 403,
  TARGET_MEMBER_INVALID: 422,
};
function bodyObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
export function registerInvitations(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
  hmacSecret = process.env.EMAIL_LOOKUP_HMAC_SECRET ?? "",
) {
  const server = adapter.getInstance();
  server.route<{ Params: { id: string } }>({
    method: ["GET", "POST"],
    url: "/api/v1/workspaces/:id/invitations",
    async handler(req, reply) {
      const session = readSessionCookie(req.headers.cookie);
      if (!session || !store)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(req.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      if (
        req.method === "POST" &&
        (req.headers.origin !== origin ||
          !validCsrf(session, req.headers["x-csrf-token"]))
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      let change: Record<string, unknown> | null = null;
      let rawToken = "";
      if (req.method === "POST") {
        const b = bodyObject(req.body);
        if (
          !b ||
          Object.keys(b).some(
            (k) =>
              !(["email", "role", "expiresInHours"] as string[]).includes(k),
          ) ||
          typeof b.email !== "string" ||
          !/^\S+@\S+\.\S+$/.test(b.email.trim()) ||
          typeof b.role !== "string" ||
          !["ADMIN", "REVIEWER", "OPERATOR", "ANALYST"].includes(b.role) ||
          (b.expiresInHours !== undefined &&
            (!Number.isInteger(b.expiresInHours) ||
              Number(b.expiresInHours) < 1 ||
              Number(b.expiresInHours) > 720))
        )
          return reply.code(422).send({ code: "INVALID_INVITATION" });
        rawToken = randomBytes(32).toString("base64url");
        change = {
          emailLookupHmac: emailLookupHmac(hmacSecret, b.email),
          tokenHash: digest(rawToken),
          role: b.role,
          expiresAt: new Date(
            Date.now() + Number(b.expiresInHours ?? 72) * 3600000,
          ).toISOString(),
        };
      }
      try {
        const q = await store.pool.query(
          "SELECT workspace_tenant_invitations($1,$2::uuid,$3,$4::jsonb,$5) result",
          [
            digest(session),
            req.params.id,
            req.method === "GET" ? "list" : "issue",
            change ? JSON.stringify(change) : null,
            req.id,
          ],
        );
        const result = q.rows[0].result;
        if ("code" in result)
          return reply.code(errors[result.code] ?? 422).send(result);
        return reply
          .code(req.method === "POST" ? 201 : 200)
          .send(
            req.method === "POST"
              ? { ...result, data: { ...result.data, token: rawToken } }
              : result,
          );
      } catch {
        return reply.code(503).send({ code: "INVITATION_SERVICE_UNAVAILABLE" });
      }
    },
  });
  server.post<{ Params: { id: string; invitationId: string } }>(
    "/api/v1/workspaces/:id/invitations/:invitationId/revoke",
    async (req, reply) => {
      const s = readSessionCookie(req.headers.cookie);
      if (!s || !store)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(req.params.id) || !uuid.test(req.params.invitationId))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      if (
        req.headers.origin !== origin ||
        !validCsrf(s, req.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      try {
        const q = await store.pool.query(
          "SELECT workspace_tenant_invitations($1,$2::uuid,'revoke',$3::jsonb,$4) result",
          [
            digest(s),
            req.params.id,
            JSON.stringify({ id: req.params.invitationId }),
            req.id,
          ],
        );
        const r = q.rows[0].result;
        return "code" in r
          ? reply.code(errors[r.code] ?? 422).send(r)
          : reply.send(r);
      } catch {
        return reply.code(503).send({ code: "INVITATION_SERVICE_UNAVAILABLE" });
      }
    },
  );
  server.post("/api/v1/invitations/accept", async (req, reply) => {
    const s = readSessionCookie(req.headers.cookie);
    if (!s || !store) return reply.code(401).send({ code: "UNAUTHENTICATED" });
    if (
      req.headers.origin !== origin ||
      !validCsrf(s, req.headers["x-csrf-token"])
    )
      return reply.code(403).send({ code: "CSRF_REJECTED" });
    const b = bodyObject(req.body);
    if (
      !b ||
      Object.keys(b).length !== 1 ||
      typeof b.token !== "string" ||
      b.token.length < 32 ||
      b.token.length > 256
    )
      return reply.code(422).send({ code: "INVITATION_INVALID" });
    try {
      const q = await store.pool.query(
        "SELECT workspace_tenant_invitations($1,NULL::uuid,'accept',$2::jsonb,$3) result",
        [digest(s), JSON.stringify({ tokenHash: digest(b.token) }), req.id],
      );
      const r = q.rows[0].result;
      return "code" in r
        ? reply.code(errors[r.code] ?? 422).send(r)
        : reply.send(r);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "invitation_accept_failed",
          code: (error as { code?: string })?.code,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return reply.code(503).send({ code: "INVITATION_SERVICE_UNAVAILABLE" });
    }
  });
  server.post<{ Params: { id: string } }>(
    "/api/v1/workspaces/:id/ownership-transfer",
    async (req, reply) => {
      const s = readSessionCookie(req.headers.cookie);
      if (!s || !store)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const b = bodyObject(req.body);
      if (
        !uuid.test(req.params.id) ||
        !b ||
        Object.keys(b).length !== 1 ||
        typeof b.memberId !== "string" ||
        !uuid.test(b.memberId)
      )
        return reply.code(422).send({ code: "INVALID_OWNERSHIP_TRANSFER" });
      if (
        req.headers.origin !== origin ||
        !validCsrf(s, req.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      try {
        const q = await store.pool.query(
          "SELECT workspace_transfer_ownership($1,$2::uuid,$3::uuid,$4) result",
          [digest(s), req.params.id, b.memberId, req.id],
        );
        const r = q.rows[0].result;
        return "code" in r
          ? reply.code(errors[r.code] ?? 422).send(r)
          : reply.send(r);
      } catch {
        return reply.code(503).send({ code: "OWNERSHIP_SERVICE_UNAVAILABLE" });
      }
    },
  );
}
