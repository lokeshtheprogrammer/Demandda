"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export type Candidate = {
  capacityId: string;
  name: string;
  unitCode: string;
  from: string;
  until: string;
  verification: string;
};

const messages: Record<string, string> = {
  CAPACITY_LINK_EXISTS: "That resource is already linked to this offering.",
  CAPACITY_NOT_FOUND: "That resource window was not found.",
  CAPACITY_NOT_VERIFIED:
    "Every linked resource must be verified before reserving.",
  CAPACITY_INSUFFICIENT:
    "One linked resource lacks enough capacity. Nothing was reserved.",
  CAPACITY_UNAVAILABLE: "No linked resource covers that window.",
  CAPACITY_WRITE_FORBIDDEN: "Your role cannot change capacity.",
  OFFERING_NOT_FOUND: "That offering is not active in this workspace.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
  INVALID_CAPACITY: "Check the factor, quantity and dates and try again.",
};

// A factor is a positive decimal with at most six fractional digits, matching
// the guarded SQL. The server still refuses anything outside that rule.
const factorPattern = /^[0-9]{1,14}(\.[0-9]{1,6})?$/;

async function post(
  workspaceId: string,
  csrf: string,
  payload: Record<string, string>,
) {
  return fetch(`/api/v1/workspaces/${workspaceId}/capacity/operations`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify(payload),
  });
}

export function LinkResourceForm({
  workspaceId,
  offeringId,
  candidates,
  csrf,
}: {
  workspaceId: string;
  offeringId: string;
  candidates: Candidate[];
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
    const factor = String(fields.get("factor") ?? "").trim();
    if (!factorPattern.test(factor) || Number(factor) <= 0) {
      setSaved(false);
      setError("Enter a conversion factor greater than zero.");
      return;
    }
    setPending(true);
    setError("");
    setSaved(false);
    try {
      const response = await post(workspaceId, csrf, {
        operation: "link",
        offeringId,
        capacityId: String(fields.get("capacityId")),
        factor,
      });
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        const result = (await response.json().catch(() => ({}))) as {
          code?: string;
        };
        setError(
          messages[result.code ?? ""] ?? "The resource could not be linked.",
        );
        return;
      }
      form.reset();
      setSaved(true);
      router.refresh();
    } catch {
      setError("The resource could not be linked. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="workspace-form profile-form" onSubmit={submit}>
      <h2>Link a resource</h2>
      {candidates.length === 0 ? (
        <p>
          There are no unlinked declared resource windows. Declare one above to
          link it.
        </p>
      ) : (
        <fieldset disabled={pending}>
          <label>
            Resource window
            <select
              name="capacityId"
              required
              defaultValue={candidates[0].capacityId}
            >
              {candidates.map((item) => (
                <option key={item.capacityId} value={item.capacityId}>
                  {item.name} · {item.from.slice(0, 10)} to{" "}
                  {item.until.slice(0, 10)} ·{" "}
                  {item.verification === "VERIFIED" ? "Verified" : "Declared"}
                </option>
              ))}
            </select>
          </label>
          <label>
            Resource units per offering unit
            <input
              name="factor"
              inputMode="decimal"
              defaultValue="1"
              required
              maxLength={21}
            />
          </label>
          <button className="button" type="submit">
            {pending ? "Linking…" : "Link resource"}
          </button>
        </fieldset>
      )}
      {saved && <p role="status">Resource linked.</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function ReserveButton({
  workspaceId,
  offeringId,
  units,
  from,
  until,
  csrf,
}: {
  workspaceId: string;
  offeringId: string;
  units: string;
  from: string;
  until: string;
  csrf: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function reserve() {
    if (pending) return;
    setPending(true);
    setError("");
    setSaved(false);
    try {
      const response = await post(workspaceId, csrf, {
        operation: "reserve",
        offeringId,
        units,
        from,
        until,
      });
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        const result = (await response.json().catch(() => ({}))) as {
          code?: string;
        };
        setError(
          messages[result.code ?? ""] ?? "Capacity could not be reserved.",
        );
        return;
      }
      setSaved(true);
      router.refresh();
    } catch {
      setError("Capacity could not be reserved. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <button
        className="button"
        type="button"
        onClick={reserve}
        disabled={pending}
      >
        {pending ? "Reserving…" : "Reserve across all linked resources"}
      </button>
      {saved && (
        <p role="status">Capacity reserved across every linked resource.</p>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
