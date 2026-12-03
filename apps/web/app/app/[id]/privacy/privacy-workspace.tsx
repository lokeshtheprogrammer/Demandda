"use client";
import { useState, type FormEvent } from "react";

export type PrivacyRequest = {
  id: string;
  kind: "EXPORT" | "DELETE";
  status: "SCHEDULED" | "COMPLETED" | "CANCELLED";
  scheduledFor: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  report: Record<string, unknown>;
  createdAt: string;
};

type Props = {
  id: string;
  csrf: string;
  canManage: boolean;
  initial: PrivacyRequest[];
};

const errorMessages: Record<string, string> = {
  UNAUTHENTICATED: "Sign in again to continue.",
  WORKSPACE_NOT_FOUND: "That workspace was not found.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
  PRIVACY_FORBIDDEN: "Only owners and admins can make data requests.",
  INVALID_PRIVACY_REQUEST: "That request could not be understood.",
  DELETE_ALREADY_SCHEDULED:
    "A deletion is already scheduled for this workspace.",
  DATA_REQUEST_NOT_FOUND: "That request was not found.",
  DATA_REQUEST_NOT_OPEN: "That request is no longer open.",
  DELETE_COOLING_OFF: "This deletion has not reached its scheduled time yet.",
  CSRF_REJECTED: "Your session has changed. Sign in again.",
  PRIVACY_SERVICE_UNAVAILABLE:
    "The privacy service is unavailable. Try again shortly.",
  WORKSPACE_SERVICE_UNAVAILABLE: "The workspace service is unavailable.",
};

function when(iso: string | null) {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-GB", { timeZone: "UTC" }) + " UTC";
}

function statusLabel(request: PrivacyRequest) {
  if (request.status === "SCHEDULED") return "Scheduled";
  if (request.status === "CANCELLED") return "Cancelled";
  return "Completed";
}

export function PrivacyWorkspace({ id, csrf, canManage, initial }: Props) {
  const [requests, setRequests] = useState<PrivacyRequest[]>(initial);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  const scheduled = requests.find(
    (r) => r.kind === "DELETE" && r.status === "SCHEDULED",
  );

  async function refresh() {
    const response = await fetch(`/api/v1/workspaces/${id}/privacy`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (response.ok) {
      const body = (await response.json()) as {
        data: { requests: PrivacyRequest[] };
      };
      setRequests(body.data.requests);
    }
  }

  async function act(operation: string, payload: Record<string, unknown> = {}) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/privacy`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ operation, ...payload }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        code?: string;
        data?: Record<string, unknown>;
      };
      if (!response.ok) {
        setError(
          errorMessages[body.code ?? ""] ??
            "The request could not be completed.",
        );
        return null;
      }
      await refresh();
      return body.data ?? {};
    } catch {
      setError(
        "The request could not be completed. Check your connection and try again.",
      );
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function exportData() {
    const result = await act("request_export");
    if (!result) return;
    const blob = new Blob([JSON.stringify(result.export ?? {}, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "workspace-export.json";
    link.click();
    URL.revokeObjectURL(url);
    setNotice(
      "Export created and downloaded. It is recorded in the request history.",
    );
  }

  async function requestDelete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirmText !== "DELETE") {
      setError("Type DELETE to confirm.");
      return;
    }
    if (await act("request_delete")) {
      setConfirmText("");
      setNotice(
        "Deletion scheduled for seven days from now. Automation and the connector are stopped.",
      );
    }
  }

  async function cancel(requestId: string) {
    if (await act("cancel_request", { requestId })) {
      setNotice(
        "Deletion cancelled. Automation and the connector stay stopped until re-enabled.",
      );
    }
  }

  async function execute(requestId: string) {
    if (await act("execute_delete", { requestId })) {
      setNotice(
        "Deletion completed. Lead names and attribution are erased; retained records are listed in the report.",
      );
    }
  }

  const due = scheduled?.scheduledFor
    ? new Date(scheduled.scheduledFor).getTime() <= Date.now()
    : false;

  return (
    <div className="privacy-workspace">
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p role="alert" className="assistant-error">
          {error}
        </p>
      )}

      {!canManage && (
        <p>
          Only owners and admins can export or delete workspace data. You can
          view the request history.
        </p>
      )}

      <section aria-labelledby="export-heading">
        <h2 id="export-heading">Export</h2>
        <p>
          The export includes up to 1,000 leads, consent records and stage
          changes.
        </p>
        {canManage && (
          <button type="button" disabled={busy} onClick={exportData}>
            Export workspace data
          </button>
        )}
      </section>

      <section aria-labelledby="delete-heading">
        <h2 id="delete-heading">Delete</h2>
        {scheduled ? (
          <div>
            <p>
              Deletion scheduled for{" "}
              <strong>{when(scheduled.scheduledFor)}</strong>. Automation and
              the connector are stopped until you re-enable them.
            </p>
            {canManage && (
              <div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => cancel(scheduled.id)}
                >
                  Cancel deletion
                </button>{" "}
                <button
                  type="button"
                  disabled={busy || !due}
                  onClick={() => execute(scheduled.id)}
                >
                  Run deletion now
                </button>
                {!due && (
                  <p>
                    Running the deletion is available after the scheduled time.
                  </p>
                )}
              </div>
            )}
          </div>
        ) : (
          canManage && (
            <form
              onSubmit={requestDelete}
              aria-labelledby="delete-form-heading"
            >
              <h3 id="delete-form-heading">Request deletion</h3>
              <p>
                Deletion waits seven days. Until then, outreach is stopped, the
                connector is disabled, the kill switch is on, and queued agent
                runs and recurring schedules are cancelled. Lead names and
                attribution are then erased. Consent, stage and draft history is
                append-only and is kept as a legal record.
              </p>
              <label htmlFor="delete-confirm">Type DELETE to confirm</label>
              <input
                id="delete-confirm"
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
                autoComplete="off"
              />
              <button type="submit" disabled={busy}>
                Request deletion
              </button>
            </form>
          )
        )}
      </section>

      <section aria-labelledby="history-heading">
        <h2 id="history-heading">Request history</h2>
        {requests.length === 0 ? (
          <p>No data requests yet.</p>
        ) : (
          <ul>
            {requests.map((request) => (
              <li key={request.id}>
                <strong>
                  {request.kind === "EXPORT" ? "Export" : "Deletion"}
                </strong>{" "}
                · {statusLabel(request)} · requested {when(request.createdAt)}
                {request.completedAt
                  ? ` · completed ${when(request.completedAt)}`
                  : ""}
                {request.cancelledAt
                  ? ` · cancelled ${when(request.cancelledAt)}`
                  : ""}
                <pre
                  style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                >
                  {JSON.stringify(request.report, null, 2)}
                </pre>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
