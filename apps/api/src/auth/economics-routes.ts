import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { validateEconomicsVersion } from "@demandda/domain/business-economics";

// Enforces the shared domain rules (currency, non-negative money, margin range,
// window order) before the guarded SQL function runs. Overlap stays in SQL.
function domainRejection(input: {
  currency: string;
  unitCostMicro: string | null;
  fixedCostMicro: string | null;
  targetMarginBps: number | null;
  validFrom: string;
  validUntil: string | null;
}): string | null {
  const money = (micro: string | null) => ({
    currency: input.currency,
    micro: micro === null ? null : BigInt(micro),
  });
  const result = validateEconomicsVersion({
    id: "candidate",
    currency: input.currency,
    unitCost: money(input.unitCostMicro),
    fixedCost: money(input.fixedCostMicro),
    targetMarginBps: input.targetMarginBps,
    effectiveFrom: input.validFrom,
    effectiveTo: input.validUntil,
  });
  return result.ok ? null : result.code;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const micro = /^(0|[1-9][0-9]{0,17})$/;
const isoInstant =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  ECONOMICS_WRITE_FORBIDDEN: 403,
  INVALID_ECONOMICS: 422,
  ECONOMICS_OVERLAP: 409,
} as const;

const allowedKeys = new Set([
  "currency",
  "unitCostMicro",
  "fixedCostMicro",
  "targetMarginBps",
  "validFrom",
  "validUntil",
  "supersedesId",
]);

const isInstant = (value: unknown): value is string =>
  typeof value === "string" &&
  isoInstant.test(value) &&
  !Number.isNaN(Date.parse(value));

// Early shape checks only. The guarded SQL function remains the authority for
// tenant scope, suspension, overlap and the exact money and window rules.
function parseEconomics(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) return;
  const {
    currency,
    unitCostMicro = null,
    fixedCostMicro = null,
    targetMarginBps = null,
    validFrom,
    validUntil = null,
    supersedesId = null,
  } = input;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return;
  for (const amount of [unitCostMicro, fixedCostMicro]) {
    if (amount !== null && (typeof amount !== "string" || !micro.test(amount)))
      return;
  }
  if (
    targetMarginBps !== null &&
    (!Number.isInteger(targetMarginBps) ||
      (targetMarginBps as number) < 0 ||
      (targetMarginBps as number) > 10000)
  )
    return;
  if (!isInstant(validFrom)) return;
  if (validUntil !== null && !isInstant(validUntil)) return;
  if (
    supersedesId !== null &&
    (typeof supersedesId !== "string" || !uuid.test(supersedesId))
  )
    return;
  return {
    currency,
    unitCostMicro,
    fixedCostMicro,
    targetMarginBps,
    validFrom,
    validUntil,
    supersedesId,
  };
}

type Operation = "list" | "snapshots" | "record";

export function registerEconomics(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const base = "/api/v1/workspaces/:id/economics";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url: base,
    async handler(request, reply) {
      return run(request, reply, store, "list", null, null);
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url: base + "/snapshots",
    async handler(request, reply) {
      return run(request, reply, store, "snapshots", null, null);
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "POST",
    url: base,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const input = parseEconomics(request.body);
      if (!input) return reply.code(422).send({ code: "INVALID_ECONOMICS" });
      // parseEconomics has already validated these shapes.
      const rejection = domainRejection(
        input as Parameters<typeof domainRejection>[0],
      );
      if (rejection)
        return reply
          .code(422)
          .send({ code: "INVALID_ECONOMICS", reason: rejection });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      return run(request, reply, store, "record", input, session);
    },
  });
}

async function run(
  request: {
    id: string;
    params: { id: string };
    headers: { cookie?: string };
  },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  store: IdentityStore | null,
  operation: Operation,
  change: unknown,
  verifiedSession: string | null,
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
    }>(
      "SELECT workspace_business_economics($1,$2::uuid,$3,$4::jsonb,$5) AS result",
      [
        digest(session),
        params.id,
        operation,
        change ? JSON.stringify(change) : null,
        request.id,
      ],
    );
    const result = rows[0].result;
    if ("code" in result) return reply.code(errors[result.code]).send(result);
    return reply.code(operation === "record" ? 201 : 200).send(result);
  } catch {
    return reply.code(503).send({ code: "ECONOMICS_SERVICE_UNAVAILABLE" });
  }
}
