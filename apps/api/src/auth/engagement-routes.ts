import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { type Result } from "./ai-routes.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const digits = /^[0-9]{1,16}$/;

const operations = [
  "create_lead",
  "transition_lead",
  "record_consent",
  "create_draft",
  "review_draft",
  "dispatch_draft",
  "set_kill_switch",
  "set_connector",
  "set_connector_verification",
] as const;
type Operation = (typeof operations)[number];

const successStatus: Record<Operation, number> = {
  create_lead: 201,
  transition_lead: 200,
  record_consent: 201,
  create_draft: 201,
  review_draft: 201,
  dispatch_draft: 201,
  set_kill_switch: 200,
  set_connector: 200,
  set_connector_verification: 200,
};

// Maps every code the guarded workspace_engagement function can return.
export const engagementErrors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  ENGAGEMENT_WRITE_FORBIDDEN: 403,
  INVALID_ENGAGEMENT: 422,
  LEAD_NOT_FOUND: 404,
  LEAD_TRANSITION_INVALID: 409,
  AI_CONFLICT: 409,
  DRAFT_NOT_FOUND: 404,
  SEPARATION_OF_DUTIES: 403,
  DRAFT_EXPIRED: 409,
  APPROVAL_REQUIRED: 409,
  DISPATCH_ALREADY_AUTHORIZED: 409,
  KILL_SWITCH_ENGAGED: 409,
  CONNECTOR_UNVERIFIED: 409,
  CONSENT_REQUIRED: 409,
};

// Shape checks only. The SQL function enforces tenant scope, role gates,
// the envelope hash, consent, the kill switch and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  for (const key of ["leadId", "draftId"]) {
    const value = payload[key];
    if (value !== undefined && (typeof value !== "string" || !uuid.test(value)))
      return;
  }
  if (
    payload.costMicro !== undefined &&
    (typeof payload.costMicro !== "string" || !digits.test(payload.costMicro))
  )
    return;
  return { operation: operation as Operation, payload };
}

export async function callEngagement(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_engagement($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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
    const result = await callEngagement(
      store,
      session,
      workspaceId,
      operation,
      payload,
      requestId,
    );
    if ("code" in result) {
      return reply.code(engagementErrors[result.code] ?? 422).send(result);
    }
    return reply.code(status).send(result);
  } catch {
    return reply.code(503).send({ code: "ENGAGEMENT_SERVICE_UNAVAILABLE" });
  }
}

export function registerEngagement(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/engagement";

  // Snapshot of leads, drafts, consent, outbox, kill switch and connectors.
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
      if (!input) return reply.code(422).send({ code: "INVALID_ENGAGEMENT" });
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
