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
  "link_capability",
  "unlink_capability",
  "rescore",
] as const;
const successStatus: Record<(typeof operations)[number], number> = {
  create_signal: 201,
  revise_signal: 200,
  create_match: 201,
  record_decision: 201,
  set_scoring_config: 201,
  link_capability: 201,
  unlink_capability: 200,
  rescore: 200,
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
  LINK_NOT_FOUND: 404,
  INVALID_CAPACITY: 422,
} as const;

// Ranks the capacity states a linked offering can report. A capability is
// verified through its best linked offering.
const capacityRank: Record<(typeof capacityStates)[number], number> = {
  FEASIBLE: 5,
  UNVERIFIED: 4,
  UNKNOWN_QUANTITY: 3,
  INSUFFICIENT: 2,
  NO_CAPACITY: 1,
  NOT_REQUESTED: 0,
};

type Operation = (typeof operations)[number];
type Result = { code: string } | { data: unknown };
type CapacityState = (typeof capacityStates)[number];
type Demand = { units: string; from: string; until: string };

// Context returned by the guarded function for a proposed match or a re-score.
// Only the fields this route needs are typed here.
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
  linkedOfferings: string[];
  scoring: {
    version: number;
    evidenceBps: number;
    freshnessBps: number;
    commercialBps: number;
  };
};

// A current match as the list operation reports it, with the reasons it is stale.
type ListedMatch = {
  id: string;
  targetKind: "OFFERING" | "CAPABILITY";
  target: { id: string };
  demand: {
    requestedUnits: string;
    windowStart: string;
    windowEnd: string;
  } | null;
  stale: string[];
};

// Shape checks only; the guarded SQL function enforces tenant scope, field
// rules, score bounds, duplicate detection and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  for (const key of [
    "demandSignalId",
    "targetId",
    "matchId",
    "capabilityId",
    "offeringId",
  ]) {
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
      if (input.operation === "rescore") {
        const matchId = input.payload.matchId;
        return rescoreMatches(
          reply,
          store,
          session,
          workspaceId,
          typeof matchId === "string" ? matchId : undefined,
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
    // The stored capacityState is authoritative; the list is not re-derived.
    return respond(reply, result, status);
  } catch {
    return reply.code(503).send({ code: "DISCOVER_SERVICE_UNAVAILABLE" });
  }
}

// Verified capacity for one offering over a requested quantity and UTC window.
// The capacity plan function is the only source of these states.
async function offeringCapacityState(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  offeringId: string,
  demand: Demand,
): Promise<{ ok: true; state: CapacityState } | { ok: false; code: string }> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_capacity_plan($1,$2::uuid,$3::uuid,$4::jsonb) AS result",
    [
      digest(session),
      workspaceId,
      offeringId,
      JSON.stringify({
        units: demand.units,
        from: demand.from,
        until: demand.until,
      }),
    ],
  );
  const plan = rows[0].result;
  if ("code" in plan) return { ok: false, code: plan.code };
  const quote = (plan.data as { quote?: { state?: string } }).quote;
  if (!quote?.state || !capacityStates.includes(quote.state as CapacityState)) {
    return { ok: false, code: "CAPACITY_SERVICE_UNAVAILABLE" };
  }
  return { ok: true, state: quote.state as CapacityState };
}

// An offering is checked directly. A capability is verified only through its
// active linked offerings, taking the best state; with none, it has no capacity.
async function targetCapacityState(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  found: MatchContext,
  demand: Demand,
): Promise<{ ok: true; state: CapacityState } | { ok: false; code: string }> {
  const offeringIds =
    found.target.kind === "OFFERING"
      ? [found.target.id]
      : found.linkedOfferings;
  let state: CapacityState = "NO_CAPACITY";
  for (const offeringId of offeringIds) {
    const outcome = await offeringCapacityState(
      store,
      session,
      workspaceId,
      offeringId,
      demand,
    );
    if (!outcome.ok) return outcome;
    if (capacityRank[outcome.state] > capacityRank[state])
      state = outcome.state;
  }
  return { ok: true, state };
}

function capacityFailure(reply: Reply, code: string, status: number) {
  return code === "CAPACITY_SERVICE_UNAVAILABLE"
    ? reply.code(503).send({ code })
    : respond(reply, { code }, status);
}

// Requested quantity and window are optional together. Returns null when no
// demand was requested, or "INVALID" when only part of it or out of range.
function parseDemand(
  payload: Record<string, unknown>,
): Demand | null | "INVALID" {
  const { requestedUnits, windowStart, windowEnd } = payload;
  if (
    requestedUnits === undefined &&
    windowStart === undefined &&
    windowEnd === undefined
  ) {
    return null;
  }
  if (
    typeof requestedUnits !== "string" ||
    !/^(0|[1-9][0-9]{0,13})(\.[0-9]{1,6})?$/.test(requestedUnits) ||
    Number(requestedUnits) <= 0 ||
    typeof windowStart !== "string" ||
    typeof windowEnd !== "string" ||
    Number.isNaN(Date.parse(windowStart)) ||
    Number.isNaN(Date.parse(windowEnd)) ||
    Date.parse(windowEnd) <= Date.parse(windowStart) ||
    Date.parse(windowEnd) - Date.parse(windowStart) > 366 * 86_400_000
  ) {
    return "INVALID";
  }
  return { units: requestedUnits, from: windowStart, until: windowEnd };
}

// Feasibility and fit are computed here once, for both a new match and a
// re-score, from the facts the guarded context returned.
function scoreMatch(
  found: MatchContext,
  capacityState: CapacityState | null,
  now: Date,
) {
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
  if (capacityState !== null) {
    requirements.push(capacityRequirement(capacityState));
  }
  const feasibility = evaluateFeasibility(requirements);
  const inputs = {
    evidenceCoverage: clamp01(found.evidenceCount / 3),
    freshness: freshnessScore(found.signal.observedAt, now),
    commercialFit: commercialFit(
      `${found.signal.title} ${found.signal.summary}`,
      `${found.target.name} ${found.target.category} ${found.target.description}`,
    ),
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
  return { requirements, feasibility, inputs, fitScore };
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
    const demand = parseDemand(payload);
    if (demand === "INVALID") {
      return reply.code(422).send({ code: "INVALID_CAPACITY" });
    }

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

    let capacityState: CapacityState | null = null;
    if (demand) {
      const capacity = await targetCapacityState(
        store,
        session,
        workspaceId,
        found,
        demand,
      );
      if (!capacity.ok) return capacityFailure(reply, capacity.code, 201);
      capacityState = capacity.state;
    }

    const scored = scoreMatch(found, capacityState, new Date());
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
        fitScore: scored.fitScore,
        feasibilityStatus: scored.feasibility.status,
        reasons: scored.feasibility.reasons,
        requirements: scored.requirements,
        inputs: scored.inputs,
        // Stored only when a quantity and window were requested; a JSON
        // undefined is dropped, so the function sees NULL.
        requestedUnits: demand?.units,
        windowStart: demand?.from,
        windowEnd: demand?.until,
        capacityState: capacityState ?? undefined,
      },
      requestId,
    );
    if (
      "data" in recorded &&
      recorded.data &&
      typeof recorded.data === "object"
    ) {
      return respond(
        reply,
        {
          data: {
            ...recorded.data,
            capacityState: capacityState ?? "NOT_REQUESTED",
          },
        },
        201,
      );
    }
    return respond(reply, recorded, 201);
  } catch {
    return reply.code(503).send({ code: "DISCOVER_SERVICE_UNAVAILABLE" });
  }
}

// Re-scores every current match whose basis is stale (or only the named match).
// Each re-score appends an immutable revision; the guarded function rejects a
// stale scoring version and any change to the match's requested demand.
async function rescoreMatches(
  reply: Reply,
  store: IdentityStore,
  session: string,
  workspaceId: string,
  matchId: string | undefined,
  requestId: string,
) {
  try {
    const listed = await call(store, session, workspaceId, "list", null, null);
    if (!("data" in listed)) return respond(reply, listed, 200);
    const signals = (
      listed.data as {
        signals: { id: string; matches: ListedMatch[] }[];
      }
    ).signals;
    const stale = signals.flatMap((signal) =>
      signal.matches
        .filter(
          (match) =>
            match.stale.length > 0 && (!matchId || match.id === matchId),
        )
        .map((match) => ({ signalId: signal.id, match })),
    );

    let rescored = 0;
    for (const { signalId, match } of stale) {
      const context = await call(
        store,
        session,
        workspaceId,
        "context",
        {
          demandSignalId: signalId,
          targetId: match.target.id,
          targetKind: match.targetKind,
          forRescore: true,
        },
        null,
      );
      if ("code" in context) return respond(reply, context, 200);
      const found = context.data as MatchContext;

      let capacityState: CapacityState | null = null;
      if (match.demand) {
        const capacity = await targetCapacityState(
          store,
          session,
          workspaceId,
          found,
          {
            units: match.demand.requestedUnits,
            from: match.demand.windowStart,
            until: match.demand.windowEnd,
          },
        );
        if (!capacity.ok) return capacityFailure(reply, capacity.code, 200);
        capacityState = capacity.state;
      }

      const scored = scoreMatch(found, capacityState, new Date());
      const recorded = await call(
        store,
        session,
        workspaceId,
        "record_rescore",
        {
          matchId: match.id,
          scoringVersion: found.scoring.version,
          fitScore: scored.fitScore,
          feasibilityStatus: scored.feasibility.status,
          capacityState: capacityState ?? "NOT_REQUESTED",
          reasons: scored.feasibility.reasons,
          requirements: scored.requirements,
          inputs: scored.inputs,
        },
        requestId,
      );
      if ("code" in recorded) return respond(reply, recorded, 200);
      rescored += 1;
    }
    return reply.code(200).send({ data: { rescored } });
  } catch {
    return reply.code(503).send({ code: "DISCOVER_SERVICE_UNAVAILABLE" });
  }
}
