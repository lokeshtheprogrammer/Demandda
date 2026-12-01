"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";

export function WithdrawCapacity({
  path,
  csrf,
}: {
  path: string;
  csrf: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function withdraw() {
    if (
      pending ||
      !window.confirm(
        "Withdraw this declaration? Its history will be preserved.",
      )
    )
      return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(path, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: "{}",
      });
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        setError(
          response.status === 409
            ? "This declaration is no longer available to withdraw."
            : "Capacity could not be withdrawn.",
        );
        return;
      }
      router.refresh();
    } catch {
      setError("Capacity could not be withdrawn. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="team-remove"
        disabled={pending}
        onClick={withdraw}
      >
        {pending ? "Withdrawing…" : "Withdraw window"}
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
