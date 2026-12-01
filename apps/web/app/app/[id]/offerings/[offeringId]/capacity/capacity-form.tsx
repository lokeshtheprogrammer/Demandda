"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export function CapacityForm({
  workspaceId,
  offeringId,
  unit,
  csrf,
}: {
  workspaceId: string;
  offeringId: string;
  unit: string;
  csrf: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    if (String(fields.get("from")) >= String(fields.get("until"))) {
      setSaved(false);
      setError("Choose an end date after the start date.");
      return;
    }
    setPending(true);
    setError("");
    setSaved(false);
    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspaceId}/twin/offerings/${offeringId}/capacity`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify(Object.fromEntries(fields)),
        },
      );
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        const result = await response.json();
        setError(
          result.code === "CAPACITY_OVERLAP"
            ? "This window overlaps an existing declaration."
            : response.status === 422
              ? "Check the dates and quantity."
              : "Capacity could not be saved.",
        );
        return;
      }
      form.reset();
      setSaved(true);
      router.refresh();
    } catch {
      setError("Capacity could not be saved. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="workspace-form profile-form" onSubmit={submit}>
      <h2>Declare capacity</h2>
      <fieldset disabled={pending}>
        <label>
          Start date
          <input type="date" required name="from" />
        </label>
        <label>
          End date (excluded)
          <input type="date" required name="until" />
        </label>
        <label>
          Available quantity in {unit}
          <input name="available" inputMode="decimal" maxLength={25} />
        </label>
        <p>Leave the quantity blank when it is unknown.</p>
        <button className="button" type="submit">
          {pending ? "Saving…" : "Save window"}
        </button>
      </fieldset>
      {saved && <p role="status">Capacity window saved.</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
