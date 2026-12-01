"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
export function FactForm({ id, csrf }: { id: string; csrf: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    let value: unknown = fields.value;
    try {
      value = JSON.parse(String(value));
    } catch {
      /* plain text is a JSON string */
    }
    const local = String(fields.validUntil ?? "");
    const validUntil = local ? new Date(local) : null;
    if (validUntil && Number.isNaN(validUntil.valueOf())) {
      setError("Enter a valid expiry date.");
      setPending(false);
      return;
    }
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/twin/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({
          ...fields,
          value,
          validUntil: validUntil?.toISOString() ?? "",
        }),
      });
      if (!response.ok) {
        setError("The fact could not be saved.");
        return;
      }
      form.reset();
      router.refresh();
    } catch {
      setError("The fact could not be saved.");
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="workspace-form profile-form" onSubmit={submit}>
      <h2>Record or supersede a fact</h2>
      <fieldset disabled={pending}>
        <label>
          Key
          <input name="key" required />
        </label>
        <label>
          Value (JSON allowed)
          <textarea name="value" required />
        </label>
        <label>
          Unit code
          <input name="unitCode" />
        </label>
        <label>
          Source kind
          <select name="sourceKind">
            <option>MANUAL</option>
            <option>DOCUMENT</option>
            <option>WEBSITE</option>
            <option>CONNECTOR</option>
          </select>
        </label>
        <label>
          Source reference
          <input name="sourceReference" />
        </label>
        <label>
          Valid until
          <input name="validUntil" type="datetime-local" />
        </label>
        <button className="button">{pending ? "Saving…" : "Save fact"}</button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
