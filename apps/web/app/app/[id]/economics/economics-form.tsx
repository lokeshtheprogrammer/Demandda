"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

const micro = /^(0|[1-9][0-9]{0,17})$/;

export function EconomicsForm({
  id,
  csrf,
  active,
}: {
  id: string;
  csrf: string;
  active: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const unitCostMicro = String(fields.unitCostMicro ?? "").trim();
    const fixedCostMicro = String(fields.fixedCostMicro ?? "").trim();
    const marginText = String(fields.targetMarginBps ?? "").trim();
    if (
      (unitCostMicro && !micro.test(unitCostMicro)) ||
      (fixedCostMicro && !micro.test(fixedCostMicro))
    ) {
      setError("Enter amounts as whole micro-units with no decimals.");
      return;
    }
    const validFrom = new Date(String(fields.validFrom ?? ""));
    if (Number.isNaN(validFrom.valueOf())) {
      setError("Enter a valid start date.");
      return;
    }
    const localUntil = String(fields.validUntil ?? "");
    const validUntil = localUntil ? new Date(localUntil) : null;
    if (validUntil && Number.isNaN(validUntil.valueOf())) {
      setError("Enter a valid end date.");
      return;
    }
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/economics`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({
          currency: String(fields.currency ?? "")
            .trim()
            .toUpperCase(),
          unitCostMicro: unitCostMicro || null,
          fixedCostMicro: fixedCostMicro || null,
          targetMarginBps: marginText ? Number(marginText) : null,
          validFrom: validFrom.toISOString(),
          validUntil: validUntil?.toISOString() ?? null,
          supersedesId: String(fields.supersedesId ?? "") || null,
        }),
      });
      if (response.status === 409) {
        setError(
          "This period overlaps an active record. Supersede it or choose another period.",
        );
        return;
      }
      if (response.status === 422) {
        setError("Check the amounts, margin and dates, then try again.");
        return;
      }
      if (!response.ok) {
        setError("The economics could not be saved.");
        return;
      }
      form.reset();
      router.refresh();
    } catch {
      setError("The economics could not be saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="workspace-form profile-form" onSubmit={submit}>
      <h2>Record or supersede economics</h2>
      <fieldset disabled={pending}>
        <label>
          Currency (ISO code, for example INR)
          <input name="currency" required maxLength={3} pattern="[A-Za-z]{3}" />
        </label>
        <label>
          Unit cost in micro-units (1 unit = 1,000,000)
          <input name="unitCostMicro" inputMode="numeric" pattern="[0-9]*" />
        </label>
        <label>
          Fixed cost in micro-units
          <input name="fixedCostMicro" inputMode="numeric" pattern="[0-9]*" />
        </label>
        <label>
          Target margin in basis points (0 to 10000)
          <input
            name="targetMarginBps"
            type="number"
            min={0}
            max={10000}
            step={1}
          />
        </label>
        <label>
          Valid from
          <input name="validFrom" type="datetime-local" required />
        </label>
        <label>
          Valid until (leave blank if open-ended)
          <input name="validUntil" type="datetime-local" />
        </label>
        <label>
          Supersedes an active record (optional)
          <select name="supersedesId" defaultValue="">
            <option value="">None</option>
            {active.map((x) => (
              <option key={x.id} value={x.id}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        <button className="button">
          {pending ? "Saving…" : "Save economics"}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
