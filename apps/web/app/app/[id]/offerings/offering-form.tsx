"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export function OfferingForm({
  workspaceId,
  csrf,
}: {
  workspaceId: string;
  csrf: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const offering = Object.fromEntries(new FormData(form));
    setPending(true);
    setNotice("");
    setError("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspaceId}/twin/offerings`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify(offering),
        },
      );
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        const result = await response.json();
        setError(
          result.code === "OFFERING_SKU_TAKEN"
            ? "This SKU already exists."
            : response.status === 422
              ? "Check the offering fields and the price range."
              : "The offering could not be saved.",
        );
        return;
      }
      form.reset();
      setNotice("Offering added.");
      router.refresh();
    } catch {
      setError("The offering could not be saved. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="workspace-form profile-form" onSubmit={create}>
      <h2>Add an offering</h2>
      <fieldset disabled={pending}>
        <label>
          SKU
          <input
            name="sku"
            required
            maxLength={64}
            pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}"
          />
        </label>
        <label>
          Offering name
          <input name="name" required minLength={2} maxLength={100} />
        </label>
        <label>
          Category
          <input name="category" required maxLength={100} />
        </label>
        <label>
          Unit code
          <input
            name="unitCode"
            required
            maxLength={32}
            pattern="[a-z][a-z0-9_\-]{0,31}"
            placeholder="plant or consultation"
          />
        </label>
        <label>
          Description (optional)
          <textarea name="description" maxLength={2000} rows={3} />
        </label>
        <label>
          Currency code
          <input
            name="currency"
            required
            pattern="[A-Z]{3}"
            maxLength={3}
            placeholder="INR"
          />
        </label>
        <p>Enter both price bounds or leave both blank.</p>
        <label>
          Minimum unit price
          <input name="priceMin" inputMode="decimal" maxLength={20} />
        </label>
        <label>
          Maximum unit price
          <input name="priceMax" inputMode="decimal" maxLength={20} />
        </label>
        <label>
          Minimum order (optional)
          <input name="minOrder" inputMode="decimal" maxLength={25} />
        </label>
        <button type="submit" className="button">
          {pending ? "Adding…" : "Add offering"}
        </button>
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
