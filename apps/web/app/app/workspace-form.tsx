"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export function WorkspaceForm({ csrfToken }: { csrfToken: string }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    const values = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await fetch("/api/v1/workspaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify(values),
      });
      if (result.status === 401) {
        router.replace("/login");
        return;
      }
      if (!result.ok) {
        setError(
          result.status === 409
            ? "That workspace address is taken. Choose another."
            : result.status === 422
              ? "Check the workspace details and try again."
              : "Could not create the workspace. Try again.",
        );
        return;
      }
      const { data } = (await result.json()) as { data: { id: string } };
      router.push(`/app/${data.id}`);
      router.refresh();
    } catch {
      setError(
        "Could not create the workspace. Check your connection and try again.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="workspace-form" onSubmit={create}>
      <h2>Create a workspace</h2>
      <fieldset disabled={pending}>
        <label>
          Workspace name
          <input name="name" required minLength={2} maxLength={100} />
        </label>
        <label>
          Workspace address
          <input
            name="slug"
            required
            minLength={2}
            maxLength={63}
            pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
            aria-describedby="slug-help"
          />
        </label>
        <p id="slug-help">Use lowercase letters, numbers, and hyphens.</p>
        <label>
          Time zone
          <input name="timezone" defaultValue="UTC" maxLength={64} required />
        </label>
        <label>
          Locale
          <input name="locale" defaultValue="en" maxLength={35} required />
        </label>
        <label>
          Reporting currency
          <input
            name="currency"
            defaultValue="INR"
            pattern="[A-Z]{3}"
            maxLength={3}
            required
          />
        </label>
        <button className="button" type="submit">
          {pending ? "Creating workspace…" : "Create workspace"}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
