import { safeFetch } from "@demandda/worker/safe-fetch";
import { digest, type IdentityStore } from "./store.js";

type DbResult = { code: string } | { data: unknown };

function readableText(contentType: string | null, input: Buffer) {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    type !== "text/html" &&
    type !== "application/xhtml+xml" &&
    type !== "text/plain"
  )
    throw new Error("UNSUPPORTED_CONTENT_TYPE");
  const source = input.toString("utf8");
  const plain =
    type === "text/plain"
      ? source
      : source
          .replace(/<!--[\s\S]*?-->/g, " ")
          .replace(
            /<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
            " ",
          )
          .replace(/<[^>]*>/g, " ")
          .replace(/&nbsp;|&#160;/gi, " ")
          .replace(/&amp;/gi, "&")
          .replace(/&lt;/gi, "<")
          .replace(/&gt;/gi, ">")
          .replace(/&quot;/gi, '"')
          .replace(/&#39;|&apos;/gi, "'");
  const text = plain.replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, 200_000).join("");
}

async function query(
  store: IdentityStore,
  session: string,
  workspaceId: string,
  operation: string,
  payload: unknown,
  requestId: string,
) {
  const { rows } = await store.pool.query<{ result: DbResult }>(
    "SELECT workspace_knowledge($1,$2::uuid,$3,$4::jsonb,$5) AS result",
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

/** Fetch and index one profile website, using the same SSRF-safe transport as worker ingestion. */
export async function ingestProfileWebsite(input: {
  store: IdentityStore;
  session: string;
  workspaceId: string;
  websiteUrl: string;
  requestId: string;
}) {
  const fetched = await safeFetch(input.websiteUrl, {
    maxBytes: 2_000_000,
    maxRedirects: 3,
    timeoutMs: 10_000,
  });
  const bodyText = readableText(fetched.contentType, fetched.body);
  if (bodyText.length < 3) throw new Error("EMPTY_PAGE");
  const host = new URL(fetched.finalUrl).hostname;
  const created = await query(
    input.store,
    input.session,
    input.workspaceId,
    "create_base",
    { name: "Website sources" },
    input.requestId,
  );
  let baseId =
    "data" in created ? (created.data as { id?: string }).id : undefined;
  if (!baseId && "code" in created && created.code === "KNOWLEDGE_EXISTS") {
    const listed = await query(
      input.store,
      input.session,
      input.workspaceId,
      "list",
      null,
      input.requestId,
    );
    if ("data" in listed && Array.isArray(listed.data)) {
      const base = listed.data.find(
        (item: { id?: string; name?: string }) =>
          item.name === "Website sources",
      );
      baseId = base?.id;
    }
  }
  if (!baseId) throw new Error("KNOWLEDGE_BASE_UNAVAILABLE");
  const added = await query(
    input.store,
    input.session,
    input.workspaceId,
    "add_document",
    { knowledgeBaseId: baseId, title: `Website ${host}`, bodyText },
    input.requestId,
  );
  if ("code" in added) throw new Error(added.code);
  return {
    state: "INDEXED" as const,
    documentId: (added.data as { id: string }).id,
  };
}
