import type { FastifyAdapter } from "@nestjs/platform-fastify";
import {
  capacityRequirement,
  capacityStates,
  evaluateFeasibility,
  scoreOpportunity,
  type Requirement,
} from "@demandda/domain/matching";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const operations = [
  "create_signal",
  "revise_signal",
  "create_match",
  "record_decision",
  "set_scoring_config",
] as const;
const successStatus: Record<(typeof operations)[number], number> = {
  create_signal: 201,
  revise_signal: 200,
  create_match: 201,
  record_decision: 201,
  set_scoring_config: 201,
};

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  DISCOVER_WRITE_FORBIDDEN: 403,
  INVALID_DISCOVER: 422,
  DEMAND_SIGNAL_NOT_FOUND: 404,
  OPPORTUNITY_TARGET_NOT_FOUND: 404,
  MATCH_NOT_FOUND: 404,
  MATCH_EXISTS: 409,
  DISCOVER_EXISTS: 409,
  REVISION_CONFLICT: 409,
  SCORING_CONFIG_STALE: 409,
  OFFERING_NOT_FOUND: 404,
  INVALID_CAPACITY: 422,
} as const;

type Operation = (typeof operations)[number];
type Result = { code: string } | { data: unknown };

// Context returned by the guarded function for a proposed match. Only the
// fields this route needs are typed here.
type MatchContext = {
  signal: {
    id: string;
    title: string;
    summary: string;
    observedAt: string;
  };
  target: {
    kind: "OFFERING" | "CAPABILITY";
    id: string;
    name: string;
    category: string;
    description: string;
    isActive: boolean;
  };
  evidenceCount: number;
  scoring: {
    version: number;
    evidenceBps: number;
    freshnessBps: number;
    commercialBps: number;
  };
};

// Shape checks only; the guarded SQL function enforces tenant scope, field
// rules, score bounds, duplicate detection and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  for (const key of ["demandSignalId", "targetId", "matchId"]) {
    const value = payload[key];
    if (value !== undefined && (typeof value !== "string" || !uuid.test(value)))
      return;
  }
  return { operation: operation as Operation, payload };
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

// Freshness: full credit within 30 days, none after a year, linear between.
function freshnessScore(observedAt: string, now: Date) {
  const ageDays = (now.getTime() - Date.parse(observedAt)) / 86_400_000;
  if (!Number.isFinite(ageDays)) return 0;
  if (ageDays <= 30) return 1;
  if (ageDays >= 365) return 0;
  return clamp01(1 - (ageDays - 30) / 335);
}

// Commercial fit: share of distinct signal words (four or more letters or
// digits) that also appear in the offering or capability text.
function commercialFit(signalText: string, targetText: string) {
  const words = (text: string) =>
    new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  const signal = words(signalText);
  if (signal.size === 0) return 0;
  const target = words(targetText);
  let shared = 0;
  for (const word of signal) if (target.has(word)) shared++;
  return shared / signal.size;
}

export function registerDiscover(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/discover";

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
      if (!input) return reply.code(422).send({ code: "INVALID_DISCOVER" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const workspaceId = request.params.id;
      if (input.operation === "create_match") {
        return createMatch(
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

type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

async function call(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_discover($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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
    const code = result.code as keyof typeof errors;
    return reply.code(errors[code] ?? 422).send(result);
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
    if (operation === "list" && "data" in result) {
      const data = result.data as {
        signals?: {
          matches?: { feasibility?: { requirements?: Requirement[] } | null }[];
        }[];
      };
      for (const signal of data.signals ?? []) {
        for (const match of signal.matches ?? []) {
          const capacity = match.feasibility?.requirements?.find(
            (item) => item.key === "capacity.window",
          );
          const capacityState = !capacity
            ? "NOT_REQUESTED"
            : capacity.state === "DECLARED"
              ? "UNVERIFIED"
              : capacity.state === "UNKNOWN"
                ? "NO_CAPACITY"
                : capacity.satisfied
                  ? "FEASIBLE"
                  : "INSUFFICIENT";
          Object.assign(match, { capacityState });
        }
      }
    }
    return respond(reply, result, status);
  } catch {
    return reply.code(503).send({ code: "DISCOVER_SERVICE_UNAVAILABLE" });
  }
}

// The API is the only producer of fit scores and feasibility: it reads the
// facts the match depends on, calls @demandda/domain, and stores the result.
async function createMatch(
  reply: Reply,
  store: IdentityStore,
  session: string,
  workspaceId: string,
  payload: Record<string, unknown>,
  requestId: string,
) {
  try {
    const context = await call(
      store,
      session,
      workspaceId,
      "context",
      payload,
      null,
    );
    if ("code" in context) return respond(reply, context, 201);
    const found = context.data as MatchContext;
    const now = new Date();
    const requestedUnits = payload.requestedUnits;
    const windowStart = payload.windowStart;
    const windowEnd = payload.windowEnd;
    const hasCapacityInput =
      requestedUnits !== undefined ||
      windowStart !== undefined ||
      windowEnd !== undefined;
    if (
      hasCapacityInput &&
      (typeof requestedUnits !== "string" ||
        !/^(0|[1-9][0-9]{0,13})(\.[0-9]{1,6})?$/.test(requestedUnits) ||
        Number(requestedUnits) <= 0 ||
        typeof windowStart !== "string" ||
        typeof windowEnd !== "string" ||
        Number.isNaN(Date.parse(windowStart)) ||
        Number.isNaN(Date.parse(windowEnd)) ||
        Date.parse(windowEnd) <= Date.parse(windowStart) ||
        Date.parse(windowEnd) - Date.parse(windowStart) > 366 * 86_400_000)
    ) {
      return reply.code(422).send({ code: "INVALID_CAPACITY" });
    }

    let capacityState: (typeof capacityStates)[number] = "NOT_REQUESTED";
    if (hasCapacityInput) {
      if (found.target.kind === "OFFERING") {
        const { rows } = await store.pool.query<{ result: Result }>(
          "SELECT workspace_capacity_plan($1,$2::uuid,$3::uuid,$4::jsonb) AS result",
          [
            digest(session),
            workspaceId,
            found.target.id,
            JSON.stringify({
              units: requestedUnits,
              from: windowStart,
              until: windowEnd,
            }),
          ],
        );
        const plan = rows[0].result;
        if ("code" in plan) return respond(reply, plan, 201);
        const quote = (plan.data as { quote?: { state?: string } }).quote;
        if (
          !quote?.state ||
          !capacityStates.includes(
            quote.state as (typeof capacityStates)[number],
          )
        ) {
          return reply.code(503).send({ code: "CAPACITY_SERVICE_UNAVAILABLE" });
        }
        capacityState = quote.state as (typeof capacityStates)[number];
      } else {
        // A capability without linked offering windows cannot be treated as
        // capacity-verified for a requested quantity and date range.
        capacityState = "NO_CAPACITY";
      }
    }

    const requirements: Requirement[] = [
      {
        key:
          found.target.kind === "OFFERING"
            ? "offering.active"
            : "capability.active",
        required: true,
        state: "VERIFIED",
        satisfied: found.target.isActive,
      },
    ];
    if (hasCapacityInput) requirements.push(capacityRequirement(capacityState));
    const feasibility = evaluateFeasibility(requirements);
    const inputs = {
      evidenceCoverage: clamp01(found.evidenceCount / 3),
      freshness: freshnessScore(found.signal.observedAt, now),
      commercialFit: commercialFit(
        `${found.signal.title} ${found.signal.summary}`,
        `${found.target.name} ${found.target.category} ${found.target.description}`,
      ),
      capacityState,
    };
    const fitScore = scoreOpportunity({
      ...inputs,
      feasibility: feasibility.status,
      weights: {
        evidence: found.scoring.evidenceBps,
        freshness: found.scoring.freshnessBps,
        commercial: found.scoring.commercialBps,
      },
    });

    const recorded = await call(
      store,
      session,
      workspaceId,
      "record_match",
      {
        demandSignalId: found.signal.id,
        targetKind: found.target.kind,
        targetId: found.target.id,
        scoringVersion: found.scoring.version,
        fitScore,
        feasibilityStatus: feasibility.status,
        reasons: feasibility.reasons,
        requirements,
        inputs,
      },
      requestId,
    );
    if (
      "data" in recorded &&
      recorded.data &&
      typeof recorded.data === "object"
    ) {
      return respond(reply, { data: { ...recorded.data, capacityState } }, 201);
    }
    return respond(reply, recorded, 201);
  } catch {
    return reply.code(503).send({ code: "DISCOVER_SERVICE_UNAVAILABLE" });
  }
}
