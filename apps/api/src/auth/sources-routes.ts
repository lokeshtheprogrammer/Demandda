import type { FastifyAdapter } from "@nestjs/platform-fastify";
import {
  classifySignal,
  dedupeKey,
  matchAgainstTwin,
  parseCsv,
  rowsToItems,
  sourceCategories,
  toCandidate,
  type SourceCategory,
  type TwinVocabulary,
} from "@demandda/domain/demand-discovery";
import { assessUrl } from "@demandda/domain/url-safety";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { discoverCall, recordNewMatch } from "./discover-routes.js";

// Automatic demand discovery for members: configure sources, review the
// discovered feed, import an authorised CRM export, and promote a discovered
// signal into the demand pipeline (with its suggested matches). The guarded SQL
// function enforces roles, tenancy, item limits and the audit trail.

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const kinds = [
  "RSS",
  "OPEN_DATA_CKAN",
  "PROCUREMENT_OCDS",
  "HTTP_JSON",
  "CSV_IMPORT",
] as const;
type Kind = (typeof kinds)[number];
const operations = [
  "create_source",
  "update_source",
  "archive_source",
  "dismiss",
  "import_csv",
  "promote",
] as const;
type Operation = (typeof operations)[number];
type Result = { code: string } | { data: unknown };
type Reply = { code: (status: number) => { send: (body: unknown) => unknown } };

const CSV_MAX_BYTES = 1_000_000;
const CSV_MAX_ROWS = 500;
const MATCHES_PER_ITEM = 5;

const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  SOURCE_NOT_FOUND: 404,
  DISCOVERED_NOT_FOUND: 404,
  DEMAND_SIGNAL_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  SOURCES_WRITE_FORBIDDEN: 403,
  DISCOVER_WRITE_FORBIDDEN: 403,
  TERMS_NOT_CONFIRMED: 422,
  SOURCE_NOT_IMPORTABLE: 422,
  INVALID_SOURCES: 422,
  INVALID_ITEM: 422,
  CSV_INVALID: 422,
  CSV_TOO_LARGE: 413,
};

// Promoted signals keep the closest existing demand source kind.
const signalKind: Record<SourceCategory, string> = {
  PUBLIC_PROCUREMENT: "RFQ",
  CRM_IMPORT: "CUSTOMER_REQUEST",
  SEARCH_API: "SEARCH_TREND",
  NEWS: "MARKET_REPORT",
  GOVERNMENT_OPEN_DATA: "MARKET_REPORT",
  INDUSTRY_REPORT: "MARKET_REPORT",
  COMPANY_ANNOUNCEMENT: "MARKET_REPORT",
  MARKET_INTELLIGENCE: "MARKET_REPORT",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const shortText = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

function publicHttps(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  const judged = assessUrl(value);
  if (!judged.ok || !judged.href.startsWith("https://")) return null;
  return judged.href;
}

/** Validates a new source per kind. Returns the payload for the guarded function. */
export function parseNewSource(
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  const {
    kind,
    category,
    name,
    config,
    credentialRef,
    pollIntervalMinutes,
    maxItemsPerPoll,
    termsConfirmed,
  } = body;
  if (
    !kinds.includes(kind as Kind) ||
    !sourceCategories.includes(category as SourceCategory)
  )
    return null;
  if (!shortText(name, 120)) return null;
  if (termsConfirmed !== true) return null;
  if ((kind === "CSV_IMPORT") !== (category === "CRM_IMPORT")) return null;
  for (const value of [pollIntervalMinutes, maxItemsPerPoll]) {
    if (value !== undefined && !Number.isInteger(value)) return null;
  }
  if (
    credentialRef !== undefined &&
    (typeof credentialRef !== "string" ||
      !/^[A-Z][A-Z0-9_]{1,47}$/.test(credentialRef))
  ) {
    return null;
  }
  const source = isRecord(config) ? config : {};
  const clean: Record<string, unknown> = {};
  if (kind !== "CSV_IMPORT") {
    const url = publicHttps(source.url);
    if (!url) return null;
    clean.url = url;
  }
  if (kind === "OPEN_DATA_CKAN" && source.query !== undefined) {
    if (typeof source.query !== "string" || source.query.length > 200)
      return null;
    clean.query = source.query;
  }
  if (kind === "HTTP_JSON") {
    const fields = source.fields;
    if (
      !isRecord(fields) ||
      !shortText(fields.title, 100) ||
      !shortText(fields.url, 100)
    )
      return null;
    const map: Record<string, string> = {};
    for (const key of [
      "itemsPath",
      "title",
      "url",
      "summary",
      "publishedAt",
      "id",
    ]) {
      const value = fields[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || !/^[A-Za-z0-9_.]{1,100}$/.test(value))
        return null;
      map[key] = value;
    }
    clean.fields = map;
    if (source.authHeader !== undefined) {
      if (
        typeof source.authHeader !== "string" ||
        !/^[A-Za-z0-9-]{1,64}$/.test(source.authHeader)
      )
        return null;
      clean.authHeader = source.authHeader;
    }
    if (source.authScheme !== undefined) {
      if (
        typeof source.authScheme !== "string" ||
        !/^[A-Za-z]{1,20}$/.test(source.authScheme)
      )
        return null;
      clean.authScheme = source.authScheme;
    }
  } else if (credentialRef !== undefined) {
    return null;
  }
  return {
    kind,
    category,
    name: (name as string).trim(),
    config: clean,
    credentialRef,
    pollIntervalMinutes,
    maxItemsPerPoll,
    termsConfirmed: true,
  };
}

async function sourcesCall(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string | null,
): Promise<Result> {
  const { rows } = await store.pool.query<{ result: Result }>(
    "SELECT workspace_sources($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

function send(reply: Reply, result: Result, status: number) {
  if ("code" in result)
    return reply.code(errors[result.code] ?? 422).send(result);
  return reply.code(status).send(result);
}

/** Classifies an authorised CSV export with the same rules the worker uses. */
async function importCsv(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  body: Record<string, unknown>,
  requestId: string,
): Promise<{ status: number; body: unknown }> {
  const { sourceId, csv, mapping } = body;
  if (
    typeof sourceId !== "string" ||
    !uuid.test(sourceId) ||
    typeof csv !== "string" ||
    !isRecord(mapping)
  ) {
    return { status: 422, body: { code: "INVALID_SOURCES" } };
  }
  if (Buffer.byteLength(csv, "utf8") > CSV_MAX_BYTES)
    return { status: 413, body: { code: "CSV_TOO_LARGE" } };
  const map = {
    title: mapping.title,
    url: mapping.url,
    summary: mapping.summary,
    publishedAt: mapping.publishedAt,
    id: mapping.id,
  };
  for (const [key, value] of Object.entries(map)) {
    if (value === undefined && key !== "title" && key !== "url") continue;
    if (!shortText(value, 100))
      return { status: 422, body: { code: "CSV_INVALID" } };
  }

  let raw;
  try {
    const rows = parseCsv(csv);
    if (rows.length - 1 > CSV_MAX_ROWS)
      return { status: 413, body: { code: "CSV_TOO_LARGE" } };
    raw = rowsToItems(rows, map as Parameters<typeof rowsToItems>[1]);
  } catch {
    return { status: 422, body: { code: "CSV_INVALID" } };
  }

  const twinResult = await sourcesCall(
    store,
    session,
    workspaceId,
    "twin",
    null,
    null,
  );
  if ("code" in twinResult)
    return { status: errors[twinResult.code] ?? 422, body: twinResult };
  const twin = twinResult.data as TwinVocabulary;

  const now = new Date();
  const items = [];
  let skipped = 0;
  for (const entry of raw) {
    const candidate = toCandidate(entry, now);
    if (!candidate) {
      skipped += 1;
      continue;
    }
    const classification = classifySignal(candidate, twin, "CRM_IMPORT", now);
    items.push({
      dedupeKey: dedupeKey(sourceId, candidate),
      url: candidate.url,
      title: candidate.title,
      excerpt: candidate.excerpt,
      publishedAt: candidate.publishedAt,
      industry: classification.industry,
      geography: classification.geography,
      demandCategory: classification.demandCategory,
      confidenceBps: classification.confidenceBps,
      evidence: classification.evidence,
      matches: matchAgainstTwin(candidate, twin, now, MATCHES_PER_ITEM).map(
        ({ targetKind, targetId, name, fitScore }) => ({
          targetKind,
          targetId,
          name,
          fitScore,
        }),
      ),
    });
  }
  if (items.length === 0)
    return { status: 422, body: { code: "CSV_INVALID", skipped } };

  const result = await sourcesCall(
    store,
    session,
    workspaceId,
    "import_items",
    { sourceId, items },
    requestId,
  );
  if ("code" in result)
    return { status: errors[result.code] ?? 422, body: result };
  return {
    status: 200,
    body: { data: { ...(result.data as object), skipped } },
  };
}

type Discovered = {
  id: string;
  url: string;
  title: string;
  excerpt: string;
  publishedAt: string | null;
  status: string;
  sourceCategory: SourceCategory;
  matches: {
    targetKind: "OFFERING" | "CAPABILITY";
    targetId: string;
    name: string;
    fitScore: number;
  }[];
};

/** Turns a discovered item into a demand signal and records the chosen matches. */
async function promote(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  body: Record<string, unknown>,
  requestId: string,
): Promise<{ status: number; body: unknown }> {
  const { discoveredId, targetIds } = body;
  if (typeof discoveredId !== "string" || !uuid.test(discoveredId)) {
    return { status: 422, body: { code: "INVALID_SOURCES" } };
  }
  const chosen = targetIds === undefined ? [] : targetIds;
  if (
    !Array.isArray(chosen) ||
    chosen.length > 5 ||
    !chosen.every((id) => typeof id === "string" && uuid.test(id))
  ) {
    return { status: 422, body: { code: "INVALID_SOURCES" } };
  }

  const found = await sourcesCall(
    store,
    session,
    workspaceId,
    "get",
    { discoveredId },
    null,
  );
  if ("code" in found)
    return { status: errors[found.code] ?? 422, body: found };
  const item = found.data as Discovered;
  if (item.status !== "NEW")
    return { status: 404, body: { code: "DISCOVERED_NOT_FOUND" } };
  const targets = item.matches.filter((match) =>
    chosen.includes(match.targetId),
  );
  if (targets.length !== chosen.length)
    return { status: 422, body: { code: "INVALID_SOURCES" } };

  const created = await discoverCall(
    store,
    session,
    workspaceId,
    "create_signal",
    {
      sourceKind: signalKind[item.sourceCategory] ?? "OTHER",
      title: item.title.length >= 3 ? item.title : `${item.title} (discovered)`,
      summary: item.excerpt,
      observedAt: item.publishedAt ?? new Date().toISOString(),
      sourceReference: item.url,
    },
    requestId,
  );
  if ("code" in created)
    return { status: errors[created.code] ?? 422, body: created };
  const signalId = (created.data as { id: string }).id;

  const marked = await sourcesCall(
    store,
    session,
    workspaceId,
    "mark_promoted",
    { discoveredId, demandSignalId: signalId },
    requestId,
  );
  if ("code" in marked)
    return { status: errors[marked.code] ?? 422, body: marked };

  const matches = [];
  for (const target of targets) {
    const recorded = await recordNewMatch(
      store,
      session,
      workspaceId,
      {
        demandSignalId: signalId,
        targetKind: target.targetKind,
        targetId: target.targetId,
      },
      requestId,
    );
    matches.push({ targetId: target.targetId, status: recorded.status });
  }
  return { status: 201, body: { data: { demandSignalId: signalId, matches } } };
}

export function registerSources(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/sources";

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
          await sourcesCall(
            store,
            session,
            request.params.id,
            "list",
            null,
            null,
          ),
          200,
        );
      } catch {
        return reply.code(503).send({ code: "SOURCES_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{
    Params: { id: string };
    Querystring: { status?: string; minConfidenceBps?: string };
  }>({
    method: "GET",
    url: url + "/feed",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const { status, minConfidenceBps } = request.query ?? {};
      const payload: Record<string, unknown> = {};
      if (status !== undefined) payload.status = status;
      if (minConfidenceBps !== undefined)
        payload.minConfidenceBps = minConfidenceBps;
      try {
        return send(
          reply,
          await sourcesCall(
            store,
            session,
            request.params.id,
            "feed",
            payload,
            null,
          ),
          200,
        );
      } catch {
        return reply.code(503).send({ code: "SOURCES_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{ Params: { id: string } }>({
    method: "POST",
    url,
    // CSV imports can be up to 1 MB of text.
    bodyLimit: 1_200_000,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      const body = request.body;
      if (
        !isRecord(body) ||
        !operations.includes(body.operation as Operation)
      ) {
        return reply.code(422).send({ code: "INVALID_SOURCES" });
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
      const { operation, ...payload } = body as Record<string, unknown> & {
        operation: Operation;
      };
      try {
        if (operation === "import_csv") {
          const outcome = await importCsv(
            store,
            session,
            workspaceId,
            payload,
            request.id,
          );
          return reply.code(outcome.status).send(outcome.body);
        }
        if (operation === "promote") {
          const outcome = await promote(
            store,
            session,
            workspaceId,
            payload,
            request.id,
          );
          return reply.code(outcome.status).send(outcome.body);
        }
        if (operation === "create_source") {
          const parsed = parseNewSource(payload);
          if (!parsed) return reply.code(422).send({ code: "INVALID_SOURCES" });
          return send(
            reply,
            await sourcesCall(
              store,
              session,
              workspaceId,
              operation,
              parsed,
              request.id,
            ),
            201,
          );
        }
        return send(
          reply,
          await sourcesCall(
            store,
            session,
            workspaceId,
            operation,
            payload,
            request.id,
          ),
          200,
        );
      } catch {
        return reply.code(503).send({ code: "SOURCES_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
