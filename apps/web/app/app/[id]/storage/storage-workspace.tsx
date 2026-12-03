"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export type StorageObject = {
  id: string;
  kind: string;
  contentType: string;
  byteSize: number | string;
  sha256: string;
  state: string;
};

type Props = {
  id: string;
  csrf: string;
  canEdit: boolean;
  objects: StorageObject[];
};

type Reply = { ok: boolean; status: number; json: Record<string, unknown> };

const allowedTypes = ["text/plain", "text/markdown"];
const maxBytes = 10485760;

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await file.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function StorageWorkspace(props: Props) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function post(body: Record<string, unknown>): Promise<Reply> {
    const response = await fetch(`/api/v1/workspaces/${props.id}/storage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": props.csrf,
      },
      body: JSON.stringify(body),
    });
    const json = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return { ok: response.ok, status: response.status, json };
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = form.elements.namedItem("file") as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) {
      setMessage("Choose a file to upload.");
      return;
    }
    if (
      !allowedTypes.includes(file.type) ||
      file.size < 1 ||
      file.size > maxBytes
    ) {
      setMessage(
        "Only plain text or Markdown files up to 10 MB can be uploaded.",
      );
      return;
    }
    setBusy(true);
    setMessage("Uploading…");
    try {
      const sha256 = await sha256Hex(file);
      const reserved = await post({
        operation: "create_upload",
        kind: "KNOWLEDGE_SOURCE",
        contentType: file.type,
        byteSize: file.size,
        sha256,
      });
      if (!reserved.ok) {
        setMessage(
          `Upload was refused (${String(reserved.json.code ?? reserved.status)}).`,
        );
        return;
      }
      const data = reserved.json.data as { id: string; uploadUrl: string };
      const stored = await fetch(data.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: file,
      });
      if (!stored.ok) {
        setMessage("The file could not be stored. Try again.");
        return;
      }
      const completed = await post({
        operation: "complete_upload",
        id: data.id,
        sha256,
        byteSize: file.size,
      });
      if (!completed.ok) {
        setMessage(
          `Verification did not pass (${String(completed.json.code ?? completed.status)}). The file was not made ready.`,
        );
        router.refresh();
        return;
      }
      setMessage("File stored and ready.");
      form.reset();
      router.refresh();
    } catch {
      setMessage("The upload did not complete. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(objectId: string) {
    setBusy(true);
    try {
      const response = await post({
        operation: "request_delete",
        id: objectId,
      });
      setMessage(
        response.ok
          ? "File deleted."
          : `Delete refused (${String(response.json.code ?? response.status)}).`,
      );
      if (response.ok) router.refresh();
    } catch {
      setMessage("The delete did not complete. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="storage-heading">
      <h2 id="storage-heading">Source files</h2>
      {props.canEdit ? (
        <form onSubmit={upload}>
          <label htmlFor="storage-file">
            Plain text or Markdown file (up to 10 MB)
          </label>{" "}
          <input
            id="storage-file"
            name="file"
            type="file"
            accept="text/plain,text/markdown"
            required
          />{" "}
          <button type="submit" disabled={busy}>
            Upload
          </button>
        </form>
      ) : (
        <p>Only owners and admins can upload files.</p>
      )}
      <p role="status">{message}</p>
      {props.objects.length === 0 ? (
        <p>No files yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Object</th>
              <th scope="col">Type</th>
              <th scope="col">Size</th>
              <th scope="col">State</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {props.objects.map((object) => (
              <tr key={object.id}>
                <td>
                  <code>{object.id}</code>
                </td>
                <td>{object.contentType}</td>
                <td>{String(object.byteSize)} bytes</td>
                <td>{object.state}</td>
                <td>
                  {props.canEdit && object.state !== "DELETED" ? (
                    <button
                      type="button"
                      onClick={() => remove(object.id)}
                      disabled={busy}
                    >
                      Delete {object.id}
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
