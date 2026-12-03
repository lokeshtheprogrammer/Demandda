"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export type KnowledgeBase = {
  id: string;
  name: string;
  documents: number;
  chunks: number;
};

export type SearchResult = {
  chunkId: string;
  documentId: string;
  title: string;
  ordinal: number;
  excerpt: string;
  rank: number;
};

type Props = {
  id: string;
  csrf: string;
  canEdit: boolean;
  bases: KnowledgeBase[];
};

export function KnowledgeWorkspace(props: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [results, setResults] = useState<SearchResult[] | null>(null);

  async function send(
    body: Record<string, unknown>,
  ): Promise<{ data?: unknown } | null> {
    if (pending) return null;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${props.id}/knowledge`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": props.csrf,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        setError(
          response.status === 409
            ? "That name or document already exists."
            : response.status === 404
              ? "That knowledge base was not found."
              : response.status === 422
                ? "Check the entries and try again."
                : "The change could not be saved.",
        );
        return null;
      }
      return (await response.json()) as { data?: unknown };
    } catch {
      setError("The change could not be saved.");
      return null;
    } finally {
      setPending(false);
    }
  }

  async function onBase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const result = await send({
      operation: "create_base",
      name: String(fields.name ?? ""),
    });
    if (result) {
      form.reset();
      setNotice("Knowledge base saved.");
      router.refresh();
    }
  }

  async function onDocument(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const result = await send({
      operation: "add_document",
      knowledgeBaseId: String(fields.knowledgeBaseId ?? ""),
      title: String(fields.title ?? ""),
      bodyText: String(fields.bodyText ?? ""),
    });
    if (result) {
      const data = result.data as { chunkCount?: number } | undefined;
      form.reset();
      setNotice(`Document saved in ${data?.chunkCount ?? 0} passages.`);
      router.refresh();
    }
  }

  async function onSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const result = await send({
      operation: "search",
      query: String(fields.query ?? ""),
    });
    if (result) setResults((result.data as SearchResult[]) ?? []);
  }

  return (
    <>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      <section aria-labelledby="bases-heading">
        <h2 id="bases-heading">Knowledge bases</h2>
        {props.bases.length === 0 ? (
          <p>No knowledge bases yet.</p>
        ) : (
          <ul className="workspace-list">
            {props.bases.map((x) => (
              <li key={x.id}>
                <h3>{x.name}</h3>
                <p>
                  {x.documents} documents · {x.chunks} passages
                </p>
              </li>
            ))}
          </ul>
        )}
        {props.canEdit && (
          <form className="workspace-form profile-form" onSubmit={onBase}>
            <h3>Create a knowledge base</h3>
            <fieldset disabled={pending}>
              <label>
                Knowledge base name
                <input name="name" required minLength={2} maxLength={100} />
              </label>
              <button className="button">Save knowledge base</button>
            </fieldset>
          </form>
        )}
        {props.canEdit && props.bases.length > 0 && (
          <form className="workspace-form profile-form" onSubmit={onDocument}>
            <h3>Add a document</h3>
            <fieldset disabled={pending}>
              <label>
                Knowledge base
                <select name="knowledgeBaseId" required defaultValue="">
                  <option value="" disabled>
                    Choose a knowledge base
                  </option>
                  {props.bases.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Document title
                <input name="title" required minLength={2} maxLength={200} />
              </label>
              <label>
                Document text
                <textarea
                  name="bodyText"
                  required
                  minLength={3}
                  maxLength={200000}
                />
              </label>
              <button className="button">Save document</button>
            </fieldset>
          </form>
        )}
      </section>

      <section aria-labelledby="search-heading">
        <h2 id="search-heading">Search passages</h2>
        <form className="workspace-form profile-form" onSubmit={onSearch}>
          <fieldset disabled={pending}>
            <label>
              Search text
              <input name="query" required minLength={2} maxLength={200} />
            </label>
            <button className="button">Search</button>
          </fieldset>
        </form>
        {results !== null &&
          (results.length === 0 ? (
            <p>No matching passages.</p>
          ) : (
            <ul className="workspace-list">
              {results.map((x) => (
                <li key={x.chunkId}>
                  <h3>{x.title}</h3>
                  <p>Passage {x.ordinal + 1}</p>
                  <p>{x.excerpt}</p>
                </li>
              ))}
            </ul>
          ))}
      </section>
    </>
  );
}
