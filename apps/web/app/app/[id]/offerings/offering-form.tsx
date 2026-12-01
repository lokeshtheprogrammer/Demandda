"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { majorUnits, type Offering } from "./catalog";

export function OfferingForm({
  workspaceId,
  csrf,
  item,
}: {
  workspaceId: string;
  csrf: string;
  item?: Offering;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    await submit(
      item ? "PATCH" : "POST",
      Object.fromEntries(new FormData(form)),
      form,
    );
  }
  async function submit(
    method: "POST" | "PATCH" | "DELETE",
    offering: Record<string, FormDataEntryValue>,
    form?: HTMLFormElement,
  ) {
    if (pending) return;
    setPending(true);
    setNotice("");
    setError("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspaceId}/twin/offerings` +
          (item ? "/" + item.id : ""),
        {
          method,
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify(
            item ? { ...offering, version: item.version } : offering,
          ),
        },
      );
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        const result = await response.json();
        setError(
          result.code === "OFFERING_SKU_TAKEN"
            ? "This SKU already exists."
            : result.code === "OFFERING_UNIT_HAS_CAPACITY"
              ? "This offering has capacity recorded in its current unit."
              : result.code === "OFFERING_VERSION_CONFLICT"
                ? "This offering changed. Refresh and try again."
                : response.status === 422
                  ? "Check the offering fields and the price range."
                  : "The offering could not be saved.",
        );
        return;
      }
      if (method === "POST") form?.reset();
      setNotice(
        method === "DELETE"
          ? "Offering archived."
          : item
            ? "Offering updated."
            : "Offering added.",
      );
      router.refresh();
    } catch {
      setError("The offering could not be saved. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="workspace-form profile-form" onSubmit={create}>
      {!item && <h2>Add an offering</h2>}
      <fieldset disabled={pending}>
        <label>
          SKU
          <input
            name="sku"
            defaultValue={item?.sku}
            readOnly={Boolean(item)}
            required
            maxLength={64}
            pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}"
          />
        </label>
        <label>
          Offering name
          <input
            name="name"
            defaultValue={item?.name}
            required
            minLength={2}
            maxLength={100}
          />
        </label>
        <label>
          Category
          <input
            name="category"
            defaultValue={item?.category}
            required
            maxLength={100}
          />
        </label>
        <label>
          Unit code
          <input
            name="unitCode"
            defaultValue={item?.unitCode}
            required
            maxLength={32}
            pattern="[a-z][a-z0-9_\-]{0,31}"
            placeholder="plant or consultation"
          />
        </label>
        <label>
          Description (optional)
          <textarea
            name="description"
            defaultValue={item?.description ?? ""}
            maxLength={2000}
            rows={3}
          />
        </label>
        <label>
          Currency code
          <input
            name="currency"
            defaultValue={item?.currency}
            required
            pattern="[A-Z]{3}"
            maxLength={3}
            placeholder="INR"
          />
        </label>
        <p>Enter both price bounds or leave both blank.</p>
        <label>
          Minimum unit price
          <input
            name="priceMin"
            defaultValue={
              item?.priceMinMicro == null ? "" : majorUnits(item.priceMinMicro)
            }
            inputMode="decimal"
            maxLength={20}
          />
        </label>
        <label>
          Maximum unit price
          <input
            name="priceMax"
            defaultValue={
              item?.priceMaxMicro == null ? "" : majorUnits(item.priceMaxMicro)
            }
            inputMode="decimal"
            maxLength={20}
          />
        </label>
        <label>
          Minimum order (optional)
          <input
            name="minOrder"
            defaultValue={item?.minOrder ?? ""}
            inputMode="decimal"
            maxLength={25}
          />
        </label>
        <button type="submit" className="button">
          {pending ? "Saving…" : item ? "Save offering" : "Add offering"}
        </button>
        {item && (
          <button
            type="button"
            className="team-remove"
            onClick={() => {
              if (
                window.confirm(
                  "Archive this offering? It will be removed from the active catalog.",
                )
              )
                void submit("DELETE", {});
            }}
          >
            Archive offering
          </button>
        )}
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
