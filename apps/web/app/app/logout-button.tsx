"use client";
import { useState } from "react";

export function LogoutButton({ csrfToken }: { csrfToken: string }) {
  const [state, setState] = useState<"idle" | "pending" | "error">("idle");
  async function logout() {
    setState("pending");
    try {
      const response = await fetch("/api/v1/auth/logout", {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
      });
      if (!response.ok) throw new Error("Logout failed");
      window.location.assign("/login");
    } catch {
      setState("error");
    }
  }
  return (
    <>
      <p>
        <button
          className="button"
          type="button"
          disabled={state === "pending"}
          onClick={logout}
        >
          {state === "pending" ? "Signing out…" : "Sign out"}
        </button>
      </p>
      {state === "error" && (
        <p role="alert">Sign-out failed. Please try again.</p>
      )}
    </>
  );
}
