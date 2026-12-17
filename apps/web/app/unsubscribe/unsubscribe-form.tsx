"use client";
import { useState } from "react";

// The recipient confirms with a button, so automated link scanners that only
// fetch the page never unsubscribe anyone.
export function UnsubscribeForm({ token }: { token: string }) {
  const [state, setState] = useState<"idle" | "pending" | "done" | "error">(
    "idle",
  );

  async function confirm() {
    setState("pending");
    try {
      const response = await fetch(
        `/api/v1/unsubscribe?t=${encodeURIComponent(token)}`,
        { method: "POST" },
      );
      setState(response.ok ? "done" : "error");
    } catch {
      setState("error");
    }
  }

  if (state === "done") {
    return (
      <p role="status">
        You have been unsubscribed. You will not receive further messages from
        this sender.
      </p>
    );
  }
  return (
    <>
      <p>Stop receiving outreach messages from this sender.</p>
      <button
        type="button"
        onClick={() => void confirm()}
        disabled={state === "pending"}
      >
        Unsubscribe
      </button>
      {state === "error" && (
        <p role="alert">
          This link is invalid or has expired. Reply to the message and ask the
          sender to stop.
        </p>
      )}
    </>
  );
}
