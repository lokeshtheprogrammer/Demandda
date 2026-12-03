import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { admitRun } from "@demandda/domain/ai-runs";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const operations = [
  "create_goal",
  "archive_goal",
  "set_budget_policy",
  "set_tool_enabled",
  "admit_run",
  "start_run",
  "finish_run",
  "create_schedule",
  "set_schedule_enabled",
] as const;
type Operation = (typeof operations)[number];

const successStatus: Record<Operation, number> = {
  create_goal: 201,
  archive_goal: 200,
  set_budget_policy: 201,
  set_tool_enabled: 200,
  admit_run: 201,
  start_run: 200,
  finish_run: 200,
  create_schedule: 201,
  set_schedule_enabled: 200,
};

// Maps every code the guarded workspace_ai function can return to an HTTP status.
export const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  AI_WRITE_FORBIDDEN: 403,
  INVALID_AI: 422,
  GOAL_NOT_FOUND: 404,
  GOAL_ARCHIVED: 409,
  GOAL_HAS_ACTIVE_RUNS: 409,
  TOOL_NOT_FOUND: 404,
  TOOL_NOT_AUTHORIZED: 403,
  BUDGET_NOT_CONFIGURED: 409,
  BUDGET_EXCEEDED: 409,
  RUN_NOT_FOUND: 404,
  FENCE_REJECTED: 409,
  RUN_STATE_INVALID: 409,
  ACTUAL_EXCEEDS_RESERVATION: 422,
  SCHEDULE_NOT_FOUND: 404,
  SCHEDULE_LIMIT_REACHED: 409,
  AI_CONFLICT: 409,
};

export type Result = { code: string } | { data: unknown };
type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

// Budget and tool snapshot read by the guarded `list` operation.
type ListData = {
  budget: { limitMicro: string | null; committedMicro: string };
  tools: { key: string; enabled: boolean }[];
};

// Shape checks only. The guarded SQL function enforces tenant scope, role gates,
// fence tokens, transitions, the atomic budget reservation and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  for (const key of ["goalId", "runId", "scheduleId"]) {
    const value = payload[key];
    if (value !== undefined && (typeof value !== "string" || !uuid.test(value)))
      return;
  }
  return { operation: operation as Operation, payload };
}

// Digits-only strings keep money exact (micro-units can exceed 2^53).
const digits = /^[0-9]{1,16}$/;

export function registerAi(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/ai";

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
      if (!input) return reply.code(422).send({ code: "INVALID_AI" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const workspaceId = request.params.id;
      if (input.operation === "admit_run") {
        return admit(
          reply,
          store,
          session,
          workspaceId,
          input.payload,
          request.id,
        );
      }
      return run(
        reply,
        store,
        session,
        workspaceId,
        input.operation,
        input.payload,
        request.id,
        successStatus[input.operation],
      );
    },
  });
}

export async function call(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_ai($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

function respond(reply: Reply, result: Result, status: number) {
  if ("code" in result) {
    return reply.code(errors[result.code] ?? 422).send(result);
  }
  return reply.code(status).send(result);
}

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
    const result = await call(
      store,
      session,
      workspaceId,
      operation,
      payload,
      requestId,
    );
    return respond(reply, result, status);
  } catch {
    return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
  }
}

// Admission: @demandda/domain decides against the tenant's current budget and
// enabled tools; the guarded SQL then reserves atomically under the tenant lock,
// so a concurrent admission cannot exceed the limit between the two steps.
async function admit(
  reply: Reply,
  store: IdentityStore,
  session: string,
  workspaceId: string,
  payload: Record<string, unknown>,
  requestId: string,
) {
  const requestedToolKeys = payload.requestedToolKeys;
  const maxSteps = payload.maxSteps;
  const maxCostMicro = payload.maxCostMicro;
  if (
    !Array.isArray(requestedToolKeys) ||
    requestedToolKeys.length > 20 ||
    !requestedToolKeys.every((key) => typeof key === "string") ||
    typeof maxSteps !== "number" ||
    !Number.isInteger(maxSteps) ||
    maxSteps < 1 ||
    maxSteps > 50 ||
    typeof maxCostMicro !== "string" ||
    !digits.test(maxCostMicro)
  ) {
    return reply.code(422).send({ code: "INVALID_AI" });
  }
  try {
    const snapshot = await call(
      store,
      session,
      workspaceId,
      "list",
      null,
      null,
    );
    if ("code" in snapshot) return respond(reply, snapshot, 201);
    const data = snapshot.data as ListData;
    if (data.budget.limitMicro === null) {
      return reply.code(409).send({ code: "BUDGET_NOT_CONFIGURED" });
    }
    const decision = admitRun(
      {
        goalId: String(payload.goalId),
        requestedToolIds: requestedToolKeys as string[],
        maxSteps,
        maxCostMicro: BigInt(maxCostMicro),
      },
      {
        remainingMicro:
          BigInt(data.budget.limitMicro) - BigInt(data.budget.committedMicro),
        allowedToolIds: data.tools.filter((t) => t.enabled).map((t) => t.key),
      },
    );
    // Tool refusals stop here (the SQL raises TOOL_NOT_AUTHORIZED without writing a run).
    // Budget refusals fall through so the guarded SQL records the refused run and its
    // ai.run_budget_exceeded audit event, and re-checks the limit under the tenant lock.
    if (!decision.accepted && decision.status !== "BUDGET_EXCEEDED") {
      return reply.code(403).send({
        code: "TOOL_NOT_AUTHORIZED",
        reasons: decision.reasons,
      });
    }
    const result = await call(
      store,
      session,
      workspaceId,
      "admit_run",
      payload,
      requestId,
    );
    return respond(reply, result, 201);
  } catch {
    return reply.code(503).send({ code: "AI_SERVICE_UNAVAILABLE" });
  }
}
