import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { hashedEmbedding, toPgVector } from "@demandda/domain/embedding";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const operations = ["create_base", "add_document", "search"] as const;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  KNOWLEDGE_WRITE_FORBIDDEN: 403,
  INVALID_KNOWLEDGE: 422,
  KNOWLEDGE_EXISTS: 409,
  KNOWLEDGE_BASE_NOT_FOUND: 404,
  STORAGE_NOT_READY: 409,
  STORAGE_HASH_MISMATCH: 422,
} as const;

type Operation = (typeof operations)[number];
type Result = { code: string } | { data: unknown };

// Shape checks only; the guarded SQL function enforces tenant scope, name and
// size rules, duplicate detection, chunking and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, ...payload } = body as Record<string, unknown>;
  if (!operations.includes(operation as Operation)) return;
  return { operation: operation as Operation, payload };
}

export function registerKnowledge(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin?: string,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/knowledge";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      return run(request, reply, store, "list", null, null, 200);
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
      if (!input) return reply.code(422).send({ code: "INVALID_KNOWLEDGE" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (input.operation === "search") {
        const query = input.payload.query;
        if (typeof query !== "string")
          return reply.code(422).send({ code: "INVALID_KNOWLEDGE" });
        const vector = hashedEmbedding(query);
        if (!vector) return reply.code(422).send({ code: "INVALID_KNOWLEDGE" });
        return runHybridSearch(
          request,
          reply,
          store,
          session,
          query,
          toPgVector(vector),
        );
      }
      if (input.operation === "add_document") {
        const body = input.payload.bodyText;
        if (typeof body !== "string")
          return reply.code(422).send({ code: "INVALID_KNOWLEDGE" });
        input.payload = {
          ...input.payload,
          embeddings: splitKnowledgeText(body).map((chunk) => {
            const vector = hashedEmbedding(chunk);
            return vector ? toPgVector(vector) : null;
          }),
        };
      }
      return run(
        request,
        reply,
        store,
        input.operation,
        input.payload,
        session,
        201,
      );
    },
  });
}

function splitKnowledgeText(body: string) {
  const chars = Array.from(body);
  const chunks: string[] = [];
  for (let pos = 0; pos < chars.length; pos += 800) {
    const chunk = chars
      .slice(pos, pos + 800)
      .join("")
      .trim();
    if (chunk) chunks.push(chunk);
  }
  return chunks;
}

async function runHybridSearch(
  request: { params: { id: string } },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  store: IdentityStore | null,
  session: string,
  query: string,
  embedding: string,
) {
  if (!store) return reply.code(401).send({ code: "UNAUTHENTICATED" });
  if (!uuid.test(request.params.id))
    return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
  try {
    const { rows } = await store.pool.query<{ result: Result }>(
      "SELECT workspace_knowledge_hybrid_search($1,$2::uuid,$3,$4::vector) AS result",
      [digest(session), request.params.id, query, embedding],
    );
    const result = rows[0].result;
    if ("code" in result)
      return reply
        .code(errors[result.code as keyof typeof errors] ?? 422)
        .send(result);
    return reply.code(200).send(result);
  } catch {
    return reply.code(503).send({ code: "KNOWLEDGE_SERVICE_UNAVAILABLE" });
  }
}

async function run(
  request: {
    id: string;
    params: { id: string };
    headers: { cookie?: string };
  },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  store: IdentityStore | null,
  operation: Operation | "list",
  payload: unknown,
  verifiedSession: string | null,
  successStatus: number,
) {
  const session = verifiedSession ?? readSessionCookie(request.headers.cookie);
  if (!store || !session)
    return reply.code(401).send({ code: "UNAUTHENTICATED" });
  const params = request.params as { id: string };
  if (!uuid.test(params.id))
    return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
  try {
    const { rows } = await store.pool.query<{
      result: Result;
    }>("SELECT workspace_knowledge($1,$2::uuid,$3,$4::jsonb,$5) AS result", [
      digest(session),
      params.id,
      operation,
      payload ? JSON.stringify(payload) : null,
      request.id,
    ]);
    const result = rows[0].result;
    if ("code" in result)
      return reply
        .code(errors[result.code as keyof typeof errors] ?? 422)
        .send(result);
    if (
      operation === "add_document" &&
      payload &&
      typeof payload === "object"
    ) {
      const documentId = (result.data as { id?: unknown }).id;
      const embeddings = (payload as { embeddings?: unknown }).embeddings;
      if (typeof documentId === "string" && Array.isArray(embeddings)) {
        try {
          // Indexing can be retried independently; the lexical document remains
          // readable if an embedding write is temporarily unavailable.
          await store.pool.query(
            "SELECT workspace_knowledge_set_embeddings($1,$2::uuid,$3::uuid,$4::jsonb) AS result",
            [
              digest(session),
              params.id,
              documentId,
              JSON.stringify(embeddings),
            ],
          );
        } catch {
          // Do not log content or embeddings; lexical retrieval remains usable.
        }
      }
    }
    return reply.code(successStatus).send(result);
  } catch {
    return reply.code(503).send({ code: "KNOWLEDGE_SERVICE_UNAVAILABLE" });
  }
}
