"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
export function AcceptInvitationForm({ csrf }: { csrf: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError("");
    const token = String(
      new FormData(e.currentTarget).get("token") ?? "",
    ).trim();
    try {
      const r = await fetch("/api/v1/invitations/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ token }),
      });
      if (!r.ok) {
        setError(
          r.status === 404 || r.status === 422
            ? "Invitation is invalid, expired, or does not match your verified email."
            : "Invitation could not be accepted.",
        );
        return;
      }
      router.replace("/app");
      router.refresh();
    } catch {
      setError("Invitation could not be accepted. Check your connection.");
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="profile-form" onSubmit={submit}>
      <label>
        Invitation token
        <input
          name="token"
          required
          minLength={32}
          maxLength={256}
          autoComplete="one-time-code"
        />
      </label>
      <button className="button" disabled={pending}>
        {pending ? "Accepting…" : "Accept invitation"}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
