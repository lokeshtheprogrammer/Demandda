import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { approvalPayloadHash } from "@demandda/domain/agent-tools";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { parseOffering } from "./offering-routes.js";
import { parseDestination } from "@demandda/domain/outreach";

// AI employee tools for members: the registry with this workspace's switches,
// the artifacts runs produced, and the approval queue. Approving an external
// effect records the decision (bound to the payload hash) and then carries out
// the action as the approving member, through the same guarded functions a
// member would use by hand. Categories with no automated integration are
// recorded as manual actions.

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type Result = { code: string } | { data: unknown };

const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  APPROVAL_NOT_FOUND: 404,
  ARTIFACT_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  APPROVAL_NOT_PENDING: 409,
  APPROVAL_NOT_APPROVED: 409,
  APPROVAL_HASH_MISMATCH: 409,
  AGENT_WRITE_FORBIDDEN: 403,
  OWNER_APPROVAL_REQUIRED: 403,
  INVALID_AGENT: 422,
};

type Decided = {
  id: string;
  status: "APPROVED" | "REJECTED";
  category: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  artifactId: string | null;
};

async function agentCall(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_agent($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

type Execution = {
  outcome: "EXECUTED" | "EXECUTION_FAILED" | "MANUAL_ACTION";
  result: Record<string, unknown>;
};

export type Handoff = { leadId: string; destination: string };

const DRAFT_LIFETIME_MS = 7 * 86_400_000;

/**
 * Turns an approved AI outreach message into an engagement draft for a named
 * lead and destination. The engagement pipeline still requires a different
 * member's review, the lead's consent, a verified channel and no suppression
 * before anything is sent.
 */
async function handOffOutreach(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  decided: Decided,
  handoff: Handoff,
  requestId: string,
): Promise<Execution> {
  const destination = parseDestination(handoff.destination);
  if (!destination.ok)
    return {
      outcome: "EXECUTION_FAILED",
      result: { code: `RECIPIENT_INVALID_${destination.reason}` },
    };
  const subject =
    typeof decided.payload.subject === "string" ? decided.payload.subject : "";
  const body =
    typeof decided.payload.body === "string" ? decided.payload.body : "";
  const cleanSubject = subject.replace(/[\r\n]+/g, " ");
  const text =
    destination.channel === "EMAIL"
      ? `Subject: ${cleanSubject}\n\n${body}`
      : body;
  const currency =
    typeof decided.payload.currency === "string" &&
    /^[A-Z]{3}$/.test(decided.payload.currency)
      ? decided.payload.currency
      : "XXX";
  const prefix = destination.channel.toLowerCase();
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_engagement($1,$2::uuid,$3,$4::jsonb,$5) AS result",
    [
      digest(session),
      workspaceId,
      "create_draft",
      JSON.stringify({
        leadId: handoff.leadId,
        destination: `${prefix}:${destination.address}`,
        payload: text.slice(0, 4000),
        costMicro: "0",
        currency,
        expiresAt: new Date(Date.now() + DRAFT_LIFETIME_MS).toISOString(),
      }),
      requestId,
    ],
  );
  const created = rows[0].result;
  if ("code" in created)
    return { outcome: "EXECUTION_FAILED", result: { code: created.code } };
  return {
    outcome: "EXECUTED",
    result: {
      draftId: (created.data as { id?: string }).id ?? null,
      // The approver chose the recipient at decision time; it is recorded here
      // (and audited), and the draft's own review shows it again.
      leadId: handoff.leadId,
      destination: `${prefix}:${destination.address}`,
      note: "Draft created in Engagement. A different member must review it, then dispatch it from Outreach.",
    },
  };
}

async function publishOffering(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  decided: Decided,
  requestId: string,
): Promise<Execution> {
  const draft = decided.payload.offering;
  if (!draft || typeof draft !== "object") {
    return { outcome: "EXECUTION_FAILED", result: { code: "DRAFT_MISSING" } };
  }
  const fields = draft as Record<string, unknown>;
  const offering = parseOffering({
    sku: fields.sku,
    name: fields.name,
    description: fields.description ?? "",
    category: fields.category,
    unitCode: fields.unitCode,
    currency: fields.currency,
    priceMin: "",
    priceMax: "",
    minOrder: "",
  });
  if (!offering)
    return { outcome: "EXECUTION_FAILED", result: { code: "DRAFT_INVALID" } };
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_offerings($1, $2::uuid, $3::jsonb, $4) AS result",
    [digest(session), workspaceId, JSON.stringify(offering), requestId],
  );
  const created = rows[0].result;
  if ("code" in created)
    return { outcome: "EXECUTION_FAILED", result: { code: created.code } };
  const offeringId = (created.data as { id?: string }).id ?? null;
  return {
    outcome: "EXECUTED",
    result: {
      offeringId,
      note: "Added to the catalogue. Set its price and capacity before quoting.",
    },
  };
}

async function carryOut(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  decided: Decided,
  requestId: string,
  handoff: Handoff | null,
): Promise<Execution> {
  // Integrity: the stored payload must still hash to what was approved.
  if (approvalPayloadHash(decided.payload) !== decided.payloadHash) {
    return {
      outcome: "EXECUTION_FAILED",
      result: { code: "PAYLOAD_INTEGRITY_FAILED" },
    };
  }
  switch (decided.category) {
    case "PUBLISH_OFFERING":
      return publishOffering(store, session, workspaceId, decided, requestId);
    case "SEND_OUTREACH":
      return handoff
        ? handOffOutreach(
            store,
            session,
            workspaceId,
            decided,
            handoff,
            requestId,
          )
        : {
            outcome: "MANUAL_ACTION",
            result: {
              automated: false,
              note: "Approved without a recipient. Choose a lead and send it from Engagement, or send it yourself.",
            },
          };
    default:
      return {
        outcome: "MANUAL_ACTION",
        result: {
          automated: false,
          note: "Approved. Demandda never performs this action automatically; a person must carry it out.",
        },
      };
  }
}

function send(
  reply: { code: (s: number) => { send: (b: unknown) => unknown } },
  result: Result,
  status: number,
) {
  if ("code" in result)
    return reply.code(errors[result.code] ?? 422).send(result);
  return reply.code(status).send(result);
}

export function registerAgent(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/agent";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      try {
        return send(
          reply,
          await agentCall(
            store,
            session,
            request.params.id,
            "overview",
            null,
            null,
          ),
          200,
        );
      } catch {
        return reply.code(503).send({ code: "AGENT_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "POST",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const body = request.body as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply.code(422).send({ code: "INVALID_AGENT" });
      }
      const { operation } = body;
      if (operation !== "decide" && operation !== "discard_artifact") {
        return reply.code(422).send({ code: "INVALID_AGENT" });
      }
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      ) {
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      }
      const workspaceId = request.params.id;
      if (!uuid.test(workspaceId))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      try {
        if (operation === "discard_artifact") {
          if (
            typeof body.artifactId !== "string" ||
            !uuid.test(body.artifactId)
          ) {
            return reply.code(422).send({ code: "INVALID_AGENT" });
          }
          return send(
            reply,
            await agentCall(
              store,
              session,
              workspaceId,
              "discard_artifact",
              { artifactId: body.artifactId },
              request.id,
            ),
            200,
          );
        }
        const { approvalId, decision, expectedHash, reason, handoff } = body;
        let parsedHandoff: Handoff | null = null;
        if (handoff !== undefined) {
          const h = handoff as Record<string, unknown> | null;
          if (
            !h ||
            typeof h !== "object" ||
            typeof h.leadId !== "string" ||
            !uuid.test(h.leadId) ||
            typeof h.destination !== "string" ||
            h.destination.length > 300
          ) {
            return reply.code(422).send({ code: "INVALID_AGENT" });
          }
          parsedHandoff = { leadId: h.leadId, destination: h.destination };
        }
        if (
          typeof approvalId !== "string" ||
          !uuid.test(approvalId) ||
          (decision !== "APPROVE" && decision !== "REJECT") ||
          typeof expectedHash !== "string" ||
          !/^[0-9a-f]{64}$/.test(expectedHash) ||
          (reason !== undefined &&
            (typeof reason !== "string" || reason.length > 500))
        ) {
          return reply.code(422).send({ code: "INVALID_AGENT" });
        }
        const decidedResult = await agentCall(
          store,
          session,
          workspaceId,
          "decide",
          { approvalId, decision, expectedHash, reason },
          request.id,
        );
        if ("code" in decidedResult) return send(reply, decidedResult, 200);
        const decided = decidedResult.data as Decided;
        if (decided.status !== "APPROVED")
          return reply
            .code(200)
            .send({ data: { id: decided.id, status: decided.status } });

        let execution: Execution;
        try {
          execution = await carryOut(
            store,
            session,
            workspaceId,
            decided,
            request.id,
            parsedHandoff,
          );
        } catch {
          execution = {
            outcome: "EXECUTION_FAILED",
            result: { code: "EXECUTION_ERROR" },
          };
        }
        const recorded = await agentCall(
          store,
          session,
          workspaceId,
          "record_execution",
          { approvalId, outcome: execution.outcome, result: execution.result },
          request.id,
        );
        if ("code" in recorded) return send(reply, recorded, 200);
        return reply.code(200).send({
          data: {
            id: decided.id,
            status: execution.outcome,
            result: execution.result,
          },
        });
      } catch {
        return reply.code(503).send({ code: "AGENT_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
