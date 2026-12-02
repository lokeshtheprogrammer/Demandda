"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
type Settings = {
  onboardingStep: number;
  retentionDays: number | null;
  notifications: Record<string, boolean>;
  dispatchPaused: boolean;
};
export function SettingsForm({
  id,
  csrf,
  initial,
}: {
  id: string;
  csrf: string;
  initial: Settings;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError("");
    const d = new FormData(e.currentTarget);
    const retention = String(d.get("retentionDays") ?? "");
    const body = {
      onboardingStep: Number(d.get("onboardingStep")),
      retentionDays: retention ? Number(retention) : null,
      notifications: {
        productUpdates: d.get("productUpdates") === "on",
        security: d.get("security") === "on",
      },
      dispatchPaused: d.get("dispatchPaused") === "on",
    };
    try {
      const r = await fetch(`/api/v1/workspaces/${id}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        setError("Settings could not be saved.");
        return;
      }
      setNotice("Settings saved.");
      router.refresh();
    } catch {
      setError("Settings could not be saved. Check your connection.");
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="profile-form" onSubmit={save}>
      <label>
        Onboarding step
        <select name="onboardingStep" defaultValue={initial.onboardingStep}>
          {[0, 1, 2, 3, 4, 5].map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
      </label>
      <label>
        Retention days
        <input
          name="retentionDays"
          type="number"
          min="1"
          max="3650"
          defaultValue={initial.retentionDays ?? ""}
        />
      </label>
      <label>
        <input
          name="productUpdates"
          type="checkbox"
          defaultChecked={initial.notifications.productUpdates}
        />{" "}
        Product updates
      </label>
      <label>
        <input
          name="security"
          type="checkbox"
          defaultChecked={initial.notifications.security}
        />{" "}
        Security notifications
      </label>
      <label>
        <input
          name="dispatchPaused"
          type="checkbox"
          defaultChecked={initial.dispatchPaused}
        />{" "}
        Pause outbound dispatch (kill switch)
      </label>
      <button className="button" disabled={pending}>
        {pending ? "Saving…" : "Save settings"}
      </button>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
