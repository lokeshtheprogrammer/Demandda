import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const proposalKinds = ["CREATE_GOAL", "ARCHIVE_GOAL"];
const decisionValues = ["APPROVE", "REJECT"];
const maxBodyLength = 2000;

// Every code the guarded workspace_chat function can return, mapped to HTTP.
export const chatErrors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  AI_WRITE_FORBIDDEN: 403,
  INVALID_AI: 422,
  MESSAGE_NOT_FOUND: 404,
  GOAL_NOT_FOUND: 404,
  PROPOSAL_NOT_FOUND: 404,
  PROPOSAL_ALREADY_DECIDED: 409,
  SELF_APPROVAL_FORBIDDEN: 403,
  AI_CONFLICT: 409,
};

type ChatResult = { code: string } | { data: unknown };
type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

// Calls the guarded chat function. Tenant, role, state and audit checks all live
// in SQL; this layer only shapes the request.
export async function callChat(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<ChatResult> {
  const { rows } = await store.pool.query<{ result: ChatResult }>(
    "SELECT workspace_chat($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

function respond(reply: Reply, result: ChatResult, status: number) {
  if ("code" in result) {
    return reply.code(chatErrors[result.code] ?? 422).send(result);
  }
  return reply.code(status).send(result);
}

// Chat and proposals are writes except the transcript read. Writes also need the
// same-origin and CSRF checks that the other AI writes use.
function writeAllowed(
  request: { headers: Record<string, unknown> },
  session: string,
  origin: string | undefined,
) {
  return (
    request.headers.origin === origin &&
    validCsrf(session, request.headers["x-csrf-token"])
  );
}

export function registerChat(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const base = "/api/v1/workspaces/:id/ai/chat";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url: base,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      try {
        const result = await callChat(
          store,
          session,
          request.params.id,
          "list_chat",
          null,
          null,
        );
        return respond(reply, result, 200);
      } catch {
        return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{ Params: { id: string }; Body: unknown }>({
    method: "POST",
    url: `${base}/messages`,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!writeAllowed(request, session, origin))
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const body = (request.body as Record<string, unknown> | null)?.body;
      if (typeof body !== "string" || body.length > maxBodyLength)
        return reply.code(422).send({ code: "INVALID_AI" });
      try {
        const result = await callChat(
          store,
          session,
          request.params.id,
          "post_message",
          { body },
          request.id,
        );
        return respond(reply, result, 201);
      } catch {
        return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{ Params: { id: string }; Body: unknown }>({
    method: "POST",
    url: `${base}/proposals`,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!writeAllowed(request, session, origin))
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const input = request.body as Record<string, unknown> | null;
      if (
        !input ||
        typeof input.messageId !== "string" ||
        !uuid.test(input.messageId) ||
        typeof input.kind !== "string" ||
        !proposalKinds.includes(input.kind) ||
        !input.payload ||
        typeof input.payload !== "object" ||
        Array.isArray(input.payload)
      )
        return reply.code(422).send({ code: "INVALID_AI" });
      try {
        const result = await callChat(
          store,
          session,
          request.params.id,
          "propose",
          {
            messageId: input.messageId,
            kind: input.kind,
            payload: input.payload,
          },
          request.id,
        );
        return respond(reply, result, 201);
      } catch {
        return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{
    Params: { id: string; proposalId: string };
    Body: unknown;
  }>({
    method: "POST",
    url: `${base}/proposals/:proposalId/decision`,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!writeAllowed(request, session, origin))
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const decision = (request.body as Record<string, unknown> | null)
        ?.decision;
      if (
        !uuid.test(request.params.proposalId) ||
        typeof decision !== "string" ||
        !decisionValues.includes(decision)
      )
        return reply.code(422).send({ code: "INVALID_AI" });
      try {
        const result = await callChat(
          store,
          session,
          request.params.id,
          "decide",
          { proposalId: request.params.proposalId, decision },
          request.id,
        );
        return respond(reply, result, 200);
      } catch {
        return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
