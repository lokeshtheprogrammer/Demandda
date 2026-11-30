import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

type Workspace = {
  id: string;
  slug: string;
  name: string;
  status: "ACTIVE" | "SUSPENDED";
  role: string;
};
type WorkspaceInput = {
  name: string;
  slug: string;
  timezone: string;
  locale: string;
  currency: string;
};
const workspaceId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const currencies = new Set(Intl.supportedValuesOf("currency"));

function parseWorkspace(value: unknown): WorkspaceInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { name, slug, timezone, locale, currency, ...extra } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(extra).length ||
    typeof name !== "string" ||
    name.trim().length < 2 ||
    name.trim().length > 100 ||
    typeof slug !== "string" ||
    slug.length < 2 ||
    slug.length > 63 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
    typeof timezone !== "string" ||
    timezone.length > 64 ||
    typeof locale !== "string" ||
    locale.length > 35 ||
    typeof currency !== "string" ||
    !currencies.has(currency)
  )
    return;
  try {
    const normalizedLocale = new Intl.Locale(locale).toString();
    const normalizedTimezone = new Intl.DateTimeFormat("en", {
      timeZone: timezone,
    }).resolvedOptions().timeZone;
    return {
      name: name.trim(),
      slug,
      timezone: normalizedTimezone,
      locale: normalizedLocale,
      currency,
    };
  } catch {
    return;
  }
}

export function registerWorkspaces(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces";

  server.get<{ Params: { id?: string } }>(
    url + "/:id?",
    async (request, reply) => {
      const session = readSessionCookie(request.headers.cookie);
      if (!session || !store)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      try {
        if (!(await store.user(session)))
          return reply.code(401).send({ code: "UNAUTHENTICATED" });
        const id = request.params.id;
        if (id && !workspaceId.test(id))
          return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
        const result = await store.pool.query<Workspace>(
          "SELECT * FROM authorized_workspaces($1, $2::uuid)",
          [digest(session), id ?? null],
        );
        if (!id) return { data: result.rows };
        const workspace = result.rows[0];
        if (!workspace)
          return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
        if (workspace.status === "SUSPENDED")
          return reply.code(409).send({ code: "WORKSPACE_SUSPENDED" });
        return { data: workspace };
      } catch {
        request.log.error({ requestId: request.id }, "Workspace lookup failed");
        return reply.code(503).send({ code: "WORKSPACE_SERVICE_UNAVAILABLE" });
      }
    },
  );

  server.post(url, async (request, reply) => {
    const session = readSessionCookie(request.headers.cookie);
    if (!session || !store)
      return reply.code(401).send({ code: "UNAUTHENTICATED" });
    if (
      request.headers.origin !== origin ||
      !validCsrf(session, request.headers["x-csrf-token"])
    ) {
      return reply.code(403).send({ code: "CSRF_REJECTED" });
    }
    const details = parseWorkspace(request.body);
    if (!details) return reply.code(422).send({ code: "INVALID_WORKSPACE" });

    try {
      if (!(await store.user(session)))
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!(await store.withinRateLimit("workspace:" + session))) {
        return reply
          .header("Retry-After", "60")
          .code(429)
          .send({ code: "WORKSPACE_RATE_LIMITED" });
      }
      const result = await store.pool.query<{ id: string | null }>(
        "SELECT bootstrap_workspace($1, $2, $3, $4, $5, $6, $7) AS id",
        [
          digest(session),
          details.slug,
          details.name,
          details.timezone,
          details.locale,
          details.currency,
          request.id,
        ],
      );
      const id = result.rows[0].id;
      if (!id) return reply.code(401).send({ code: "UNAUTHENTICATED" });
      return reply.code(201).send({ data: { id } });
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "23505" &&
        "constraint" in error &&
        error.constraint === "tenant_slug_key"
      ) {
        return reply.code(409).send({ code: "WORKSPACE_SLUG_TAKEN" });
      }
      request.log.error({ requestId: request.id }, "Workspace creation failed");
      return reply.code(503).send({ code: "WORKSPACE_SERVICE_UNAVAILABLE" });
    }
  });
}
