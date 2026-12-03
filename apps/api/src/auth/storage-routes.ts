import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { createHash } from "node:crypto";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie, validCsrf } from "./session-cookie.js";
import { presignS3Url, type S3Settings } from "../storage/sigv4.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const maxBytes = 10485760;
const uploadTtlSeconds = 900;
const storageTimeoutMs = 15000;
const operations = [
  "create_upload",
  "complete_upload",
  "request_delete",
] as const;

const errors = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_SUSPENDED: 409,
  STORAGE_WRITE_FORBIDDEN: 403,
  INVALID_STORAGE: 422,
  STORAGE_TOO_LARGE: 422,
  STORAGE_CONTENT_TYPE_REJECTED: 422,
  STORAGE_OBJECT_NOT_FOUND: 404,
  STORAGE_STATE_CONFLICT: 409,
  STORAGE_VERIFICATION_FAILED: 422,
  STORAGE_IN_USE: 409,
  STORAGE_EXISTS: 409,
  STORAGE_OBJECT_MISSING: 409,
  STORAGE_NOT_CONFIGURED: 503,
} as const;

type Operation = (typeof operations)[number];
type ErrorCode = keyof typeof errors;

interface StorageResult {
  code?: ErrorCode;
  data?: unknown;
}

interface Reply {
  code: (status: number) => { send: (body: unknown) => unknown };
}

// Shape checks only. The guarded SQL function owns state transitions, tenant
// scope, size and type allowlists, hash comparison and the audit trail.
function parseOperation(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const record = body as Record<string, unknown>;
  if (!operations.includes(record.operation as Operation)) return;
  return { operation: record.operation as Operation, record };
}

// Same key shape the SQL check constraint enforces on storage_object.
function objectKey(workspaceId: string, objectId: string) {
  return `workspaces/${workspaceId}/storage/${objectId}`;
}

// Reads the stored object with a presigned GET and derives the observed size
// and sha256 on this side. Returns null when the object is absent. Reads are
// bounded by the declared maximum, so an oversized object is reported as a
// size mismatch instead of being buffered.
async function observeObject(settings: S3Settings, key: string) {
  const url = presignS3Url(settings, "GET", key, 300, new Date());
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(storageTimeoutMs),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("STORAGE_READ_FAILED");
  }
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return { sha256: "0".repeat(64), byteSize: declared };
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    return { sha256: "0".repeat(64), byteSize: bytes.byteLength };
  }
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteSize: bytes.byteLength,
  };
}

export function registerStorage(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
  origin: string | undefined,
  settings: S3Settings | null,
) {
  const server = adapter.getInstance();
  const url = "/api/v1/workspaces/:id/storage";

  server.route<{ Params: { id: string } }>({
    method: "GET",
    url,
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const result = await query(
        store,
        session,
        request.params.id,
        "list",
        null,
        request.id,
      );
      return respond(reply, result, 200);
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
      if (!input) return reply.code(422).send({ code: "INVALID_STORAGE" });
      if (
        request.headers.origin !== origin ||
        !validCsrf(session, request.headers["x-csrf-token"])
      )
        return reply.code(403).send({ code: "CSRF_REJECTED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      if (!settings)
        return reply.code(503).send({ code: "STORAGE_NOT_CONFIGURED" });

      const workspaceId = request.params.id;

      if (input.operation === "create_upload") {
        const { kind, contentType, byteSize, sha256 } = input.record;
        const result = await query(
          store,
          session,
          workspaceId,
          "create_upload",
          { kind, contentType, byteSize, sha256 },
          request.id,
        );
        if (!result || result.code || !result.data)
          return respond(reply, result, 201);
        const data = result.data as {
          id: string;
          objectKey: string;
          state: string;
        };
        const uploadUrl = presignS3Url(
          settings,
          "PUT",
          data.objectKey,
          uploadTtlSeconds,
          new Date(),
        );
        return reply.code(201).send({
          data: {
            id: data.id,
            state: data.state,
            uploadUrl,
            uploadExpiresSeconds: uploadTtlSeconds,
          },
        });
      }

      const id = input.record.id;
      if (typeof id !== "string" || !uuid.test(id))
        return reply.code(422).send({ code: "INVALID_STORAGE" });

      if (input.operation === "complete_upload") {
        // Claimed values come from the client; observed values are derived
        // here from the stored bytes. Client-sent observed fields are ignored.
        let observed: Awaited<ReturnType<typeof observeObject>>;
        try {
          observed = await observeObject(settings, objectKey(workspaceId, id));
        } catch {
          return reply.code(503).send({ code: "STORAGE_UNAVAILABLE" });
        }
        if (observed === null)
          return reply.code(409).send({ code: "STORAGE_OBJECT_MISSING" });
        const result = await query(
          store,
          session,
          workspaceId,
          "complete_upload",
          {
            id,
            sha256: input.record.sha256,
            byteSize: input.record.byteSize,
            observedSha256: observed.sha256,
            observedByteSize: observed.byteSize,
          },
          request.id,
        );
        return respond(reply, result, 200);
      }

      // request_delete: the database moves DELETING -> DELETED under the
      // guard; the object is then removed from storage best-effort.
      const result = await query(
        store,
        session,
        workspaceId,
        "request_delete",
        { id },
        request.id,
      );
      if (!result || result.code || !result.data)
        return respond(reply, result, 200);
      let storageRemoved = false;
      try {
        const deleteUrl = presignS3Url(
          settings,
          "DELETE",
          objectKey(workspaceId, id),
          300,
          new Date(),
        );
        const removed = await fetch(deleteUrl, {
          method: "DELETE",
          redirect: "error",
          signal: AbortSignal.timeout(storageTimeoutMs),
        });
        await removed.body?.cancel();
        storageRemoved = removed.status === 204 || removed.status === 404;
      } catch {
        storageRemoved = false;
      }
      return reply.code(200).send({
        data: { ...(result.data as object), storageRemoved },
      });
    },
  });
}

async function query(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: Operation | "list",
  payload: Record<string, unknown> | null,
  requestId: string,
): Promise<StorageResult | null> {
  try {
    const { rows } = await store.pool.query<{ result: StorageResult }>(
      "SELECT workspace_storage($1,$2::uuid,$3,$4::jsonb,$5) AS result",
      [
        digest(session),
        workspaceId,
        operation,
        payload ? JSON.stringify(payload) : null,
        requestId,
      ],
    );
    return rows[0].result;
  } catch {
    return null;
  }
}

function respond(
  reply: Reply,
  result: StorageResult | null,
  successStatus: number,
) {
  if (!result)
    return reply.code(503).send({ code: "STORAGE_SERVICE_UNAVAILABLE" });
  if (result.code) {
    const status = errors[result.code] ?? 422;
    return reply.code(status).send(result);
  }
  return reply.code(successStatus).send(result);
}
