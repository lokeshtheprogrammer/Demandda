import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { assessUrl } from "@demandda/domain/url-safety";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { ingestProfileWebsite } from "./website-ingestion.js";

const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function textList(value: unknown, max: number) {
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    !value.every(
      (item) =>
        typeof item === "string" && item.trim() && item.trim().length <= max,
    )
  )
    return;
  return [...new Set(value.map((item: string) => item.trim()))];
}

function parseProfile(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const {
    industry,
    websiteUrl,
    description,
    regions,
    restrictions,
    version,
    ...extra
  } = value as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof industry !== "string" ||
    industry.trim().length < 2 ||
    industry.trim().length > 100 ||
    typeof description !== "string" ||
    description.trim().length > 2000 ||
    typeof websiteUrl !== "string" ||
    websiteUrl.trim().length > 2048 ||
    typeof version !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(version) ||
    BigInt(version) > 9223372036854775807n
  )
    return;

  const normalizedRegions = textList(regions, 80);
  const normalizedRestrictions = textList(restrictions, 200);
  if (!normalizedRegions || !normalizedRestrictions) return;
  const website = websiteUrl.trim() ? URL.parse(websiteUrl.trim()) : null;
  if (
    websiteUrl.trim() &&
    (!website ||
      !["https:", "http:"].includes(website.protocol) ||
      website.username ||
      website.password ||
      website.hash ||
      website.href.length > 2048)
  )
    return;
  if (!website && description.trim().length < 10) return;

  return {
    version,
    changes: {
      industry: industry.trim(),
      websiteUrl: website?.href ?? null,
      description: description.trim() || null,
      regions: normalizedRegions,
      restrictions: normalizedRestrictions,
    },
  };
}

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  PROFILE_WRITE_FORBIDDEN: 403,
  PROFILE_VERSION_CONFLICT: 409,
} as const;

export function registerBusinessProfile(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  server.route<{ Params: { id: string } }>({
    method: ["GET", "PUT"],
    url: "/api/v1/workspaces/:id/twin/profile",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!idPattern.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const editing = request.method === "PUT";
      if (
        editing &&
        (request.headers.origin !== origin ||
          !validCsrf(session, request.headers["x-csrf-token"]))
      ) {
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      }
      const input = editing ? parseProfile(request.body) : undefined;
      if (editing && !input)
        return reply.code(422).send({ code: "INVALID_BUSINESS_PROFILE" });
      // T-13: the twin fetcher will crawl this URL, so refuse anything that
      // points at loopback, private, link-local or metadata space up front.
      const website = input?.changes.websiteUrl;
      if (website && !assessUrl(website).ok)
        return reply.code(422).send({ code: "UNSAFE_WEBSITE_URL" });
      try {
        const { rows } = await store.pool.query<{
          result: { code: keyof typeof errors } | { data: unknown };
        }>(
          "SELECT workspace_business_profile($1, $2::uuid, $3::jsonb, $4::bigint, $5) AS result",
          [
            digest(session),
            request.params.id,
            input ? JSON.stringify(input.changes) : null,
            input?.version ?? null,
            request.id,
          ],
        );
        const result = rows[0].result;
        if ("code" in result)
          return reply.code(errors[result.code]).send(result);
        if (editing && website) {
          try {
            const websiteIngestion = await ingestProfileWebsite({
              store,
              session,
              workspaceId: request.params.id,
              websiteUrl: website,
              requestId: request.id,
            });
            return { ...result, websiteIngestion };
          } catch (error) {
            request.log.warn(
              {
                requestId: request.id,
                code: (error as { code?: string })?.code ?? "INGESTION_FAILED",
              },
              "Business profile website ingestion failed",
            );
            return { ...result, websiteIngestion: { state: "FAILED" } };
          }
        }
        return result;
      } catch {
        request.log.error(
          { requestId: request.id },
          "Business profile request failed",
        );
        return reply.code(503).send({ code: "BUSINESS_PROFILE_UNAVAILABLE" });
      }
    },
  });
}
