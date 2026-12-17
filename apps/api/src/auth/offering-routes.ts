import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const currencies = new Set(Intl.supportedValuesOf("currency"));
const maxMicro = 9223372036854775807n;

export function priceMicro(value: unknown): bigint | undefined {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]{0,12})(\.[0-9]{1,6})?$/.test(value)
  )
    return;
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0"));
  return amount <= maxMicro ? amount : undefined;
}

export function parseOffering(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const {
    sku,
    name,
    description,
    category,
    unitCode,
    currency,
    priceMin,
    priceMax,
    minOrder,
    ...extra
  } = body as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof sku !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(sku) ||
    typeof name !== "string" ||
    name.trim().length < 2 ||
    name.trim().length > 100 ||
    typeof description !== "string" ||
    description.trim().length > 2000 ||
    typeof category !== "string" ||
    !category.trim() ||
    category.trim().length > 100 ||
    typeof unitCode !== "string" ||
    !/^[a-z][a-z0-9_-]{0,31}$/.test(unitCode) ||
    typeof currency !== "string" ||
    !currencies.has(currency) ||
    typeof minOrder !== "string" ||
    (minOrder !== "" &&
      (!/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?$/.test(minOrder) ||
        !/[1-9]/.test(minOrder)))
  )
    return;

  const min = priceMicro(priceMin);
  const max = priceMicro(priceMax);
  const unknownPrice = priceMin === "" && priceMax === "";
  if (!unknownPrice && (min === undefined || max === undefined || min > max))
    return;
  return {
    sku: sku.toUpperCase(),
    name: name.trim(),
    description: description.trim() || null,
    category: category.trim(),
    unitCode,
    currency,
    minOrder: minOrder || null,
    priceMinMicro: min?.toString() ?? null,
    priceMaxMicro: max?.toString() ?? null,
  };
}

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  OFFERING_WRITE_FORBIDDEN: 403,
  OFFERING_NOT_FOUND: 404,
  OFFERING_VERSION_CONFLICT: 409,
  OFFERING_SKU_IMMUTABLE: 422,
} as const;

export function registerOfferings(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const base = "/api/v1/workspaces/:id/twin/offerings";
  function register(
    url: string,
    method: ("GET" | "POST" | "PATCH" | "DELETE")[],
  ) {
    adapter
      .getInstance()
      .route<{ Params: { id: string; offeringId?: string } }>({
        method,
        url,
        async handler(request, reply) {
          const session = readSessionCookie(request.headers.cookie);
          if (!store || !session)
            return reply.code(401).send({ code: "UNAUTHENTICATED" });
          if (
            !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(
              request.params.id,
            )
          ) {
            return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
          }
          const creating = request.method === "POST";
          const changing =
            request.method === "PATCH" || request.method === "DELETE";
          const editing = request.method === "PATCH";
          const id = request.params.offeringId;
          if (
            changing &&
            (!id || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))
          ) {
            return reply.code(404).send({ code: "OFFERING_NOT_FOUND" });
          }
          if (
            (creating || changing) &&
            (request.headers.origin !== origin ||
              !validCsrf(session, request.headers["x-csrf-token"]))
          ) {
            return reply.code(403).send({ code: "CSRF_REJECTED" });
          }
          const { version, ...fields } =
            changing &&
            request.body &&
            typeof request.body === "object" &&
            !Array.isArray(request.body)
              ? (request.body as Record<string, unknown>)
              : {};
          if (
            changing &&
            (typeof version !== "string" ||
              !/^[1-9][0-9]{0,18}$/.test(version) ||
              BigInt(version) > maxMicro ||
              (!editing && Object.keys(fields).length > 0))
          ) {
            return reply.code(422).send({ code: "INVALID_OFFERING" });
          }
          const input = creating
            ? parseOffering(request.body)
            : editing
              ? parseOffering(fields)
              : undefined;
          if ((creating || editing) && !input)
            return reply.code(422).send({ code: "INVALID_OFFERING" });

          try {
            const { rows } = await store.pool.query<{
              result: { code: keyof typeof errors } | { data: unknown };
            }>(
              changing
                ? "SELECT change_workspace_offering($1, $2::uuid, $3::uuid, $4::bigint, $5::jsonb, $6) AS result"
                : "SELECT workspace_offerings($1, $2::uuid, $3::jsonb, $4) AS result",
              changing
                ? [
                    digest(session),
                    request.params.id,
                    id,
                    version,
                    input ? JSON.stringify(input) : null,
                    request.id,
                  ]
                : [
                    digest(session),
                    request.params.id,
                    input ? JSON.stringify(input) : null,
                    request.id,
                  ],
            );
            const result = rows[0].result;
            if ("code" in result)
              return reply.code(errors[result.code]).send(result);
            return reply.code(creating ? 201 : 200).send(result);
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              "code" in error &&
              error.code === "23505"
            ) {
              return reply.code(409).send({ code: "OFFERING_SKU_TAKEN" });
            }
            if (
              error &&
              typeof error === "object" &&
              "constraint" in error &&
              error.constraint === "offering_unit_has_capacity"
            ) {
              return reply
                .code(409)
                .send({ code: "OFFERING_UNIT_HAS_CAPACITY" });
            }
            request.log.error(
              { requestId: request.id },
              "Offering request failed",
            );
            return reply
              .code(503)
              .send({ code: "OFFERING_SERVICE_UNAVAILABLE" });
          }
        },
      });
  }
  register(base, ["GET", "POST"]);
  register(base + "/:offeringId", ["PATCH", "DELETE"]);
}
