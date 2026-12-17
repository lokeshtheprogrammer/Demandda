"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export type RescorePolicy = {
  enabled: boolean;
  intervalMinutes: number;
  debounceSeconds: number;
  maxMatchesPerRun: number;
  requestedAt: string | null;
  updatedAt: string | null;
};

export type RescoreRun = {
  id: string;
  trigger: "SCHEDULED" | "EVENT";
  status: "RUNNING" | "SUCCEEDED" | "PARTIAL" | "FAILED";
  examined: number;
  rescored: number;
  failed: number;
  errorCode: string | null;
  recoveredFrom: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type RescoreStatus = {
  policy: RescorePolicy;
  runs: RescoreRun[];
  lastSuccessAt: string | null;
  matches: { id: string; lastEvaluatedAt: string | null; stale: string[] }[];
};

type HistoryEntry = {
  revision: number;
  createdAt: string;
  actorType: "MEMBER" | "SYSTEM";
  trigger: "INITIAL" | "MANUAL" | "SCHEDULED" | "EVENT";
  fitScore: number | null;
  previousFitScore: number | null;
  feasibilityStatus: string;
  capacityState: string;
  changeReasons: string[];
};

type Props = {
  id: string;
  csrf: string;
  canRequest: boolean;
  canConfigure: boolean;
  status: RescoreStatus;
  matchLabels: Record<string, string>;
};

export const changeReasonLabels: Record<string, string> = {
  SIGNAL_REVISED: "the demand signal was revised",
  SCORING_CONFIG_CHANGED: "the scoring weights changed",
  EVIDENCE_CHANGED: "the evidence changed",
  TARGET_CHANGED: "the offering or capability changed",
  CAPACITY_CHANGED: "capacity changed",
  ECONOMICS_CHANGED: "the economics changed",
  FACT_CHANGED: "the business facts changed",
  FRESHNESS_DECAY: "the signal aged, so freshness fell",
  INPUTS_CHANGED: "the scoring inputs changed",
  FEASIBILITY_CHANGED: "feasibility changed",
  SCORE_CHANGED: "the computed score changed",
};

const triggerLabels: Record<HistoryEntry["trigger"], string> = {
  INITIAL: "First assessment",
  MANUAL: "Re-scored by a member",
  SCHEDULED: "Scheduled background re-score",
  EVENT: "Background re-score after a change",
};

const runStatusLabels: Record<RescoreRun["status"], string> = {
  RUNNING: "Running",
  SUCCEEDED: "Succeeded",
  PARTIAL: "Partly failed",
  FAILED: "Failed",
};

const intervalOptions = [
  { minutes: 60, label: "Every hour" },
  { minutes: 360, label: "Every 6 hours" },
  { minutes: 1440, label: "Daily" },
  { minutes: 10080, label: "Weekly" },
];

const errorMessages: Record<string, string> = {
  RESCORE_WRITE_FORBIDDEN: "Your role cannot change background re-scoring.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
  INVALID_RESCORE: "Check the values and try again.",
  CSRF_REJECTED: "Your session expired. Refresh the page and try again.",
};

function formatTime(value: string | null) {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function describeReasons(reasons: string[]) {
  if (reasons.length === 0) return "No change recorded";
  return reasons
    .map((reason) => changeReasonLabels[reason] ?? reason)
    .join("; ");
}

function describeScore(entry: HistoryEntry) {
  const after = entry.fitScore === null ? "no score" : `${entry.fitScore}/100`;
  if (entry.trigger === "INITIAL") return after;
  const before =
    entry.previousFitScore === null
      ? "no score"
      : `${entry.previousFitScore}/100`;
  return `${before} to ${after}`;
}

export function RescorePanel({
  id,
  csrf,
  canRequest,
  canConfigure,
  status,
  matchLabels,
}: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [historyError, setHistoryError] = useState("");

  const { policy, runs, lastSuccessAt, matches } = status;
  const latest = runs[0] ?? null;
  const staleCount = matches.filter((match) => match.stale.length > 0).length;

  async function send(body: Record<string, unknown>, success: string) {
    if (pending) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${id}/discover/rescore`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        const failure = (await response.json().catch(() => ({}))) as {
          code?: string;
        };
        setError(
          (failure.code && errorMessages[failure.code]) ??
            "The change could not be saved.",
        );
        return;
      }
      setNotice(success);
      router.refresh();
    } catch {
      setError("The change could not be saved.");
    } finally {
      setPending(false);
    }
  }

  function handlePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void send(
      {
        operation: "set_policy",
        enabled: fields.get("enabled") === "on",
        intervalMinutes: Number(fields.get("intervalMinutes")),
        debounceSeconds: Number(fields.get("debounceSeconds")),
        maxMatchesPerRun: Number(fields.get("maxMatchesPerRun")),
      },
      "Background re-scoring settings saved.",
    );
  }

  async function handleHistory(matchId: string) {
    if (historyFor === matchId) {
      setHistoryFor(null);
      setHistory(null);
      return;
    }
    setHistoryFor(matchId);
    setHistory(null);
    setHistoryError("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${id}/discover/rescore/history/${matchId}`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        setHistoryError("The score history could not be loaded.");
        return;
      }
      const payload = (await response.json()) as {
        data: { revisions: HistoryEntry[] };
      };
      setHistory(payload.data.revisions);
    } catch {
      setHistoryError("The score history could not be loaded.");
    }
  }

  const intervalLabel =
    intervalOptions.find((option) => option.minutes === policy.intervalMinutes)
      ?.label ?? `Every ${policy.intervalMinutes} minutes`;

  return (
    <section
      className="discover-panel rescore-panel"
      aria-labelledby="rescore-heading"
    >
      <h2 id="rescore-heading">Background re-scoring</h2>
      <dl className="discover-meta rescore-summary">
        <div>
          <dt>Status</dt>
          <dd>
            {policy.enabled ? `On, ${intervalLabel.toLowerCase()}` : "Off"}
          </dd>
        </div>
        <div>
          <dt>Last completed run</dt>
          <dd>{formatTime(lastSuccessAt)}</dd>
        </div>
        <div>
          <dt>Latest run</dt>
          <dd>
            {latest
              ? `${runStatusLabels[latest.status]}: ${latest.rescored} re-scored of ${latest.examined} checked`
              : "No runs yet"}
          </dd>
        </div>
        <div>
          <dt>Waiting for re-score</dt>
          <dd>
            {staleCount === 0
              ? "None"
              : `${staleCount} ${staleCount === 1 ? "match" : "matches"}`}
          </dd>
        </div>
      </dl>
      <p className="discover-note">
        Matches are re-checked when a signal, offering, capability, capacity,
        economics, facts or scoring weights change, and on the schedule above so
        ageing signals lose freshness. A new revision is saved only when the
        result changes, with the reason.
      </p>

      {canRequest && (
        <button
          type="button"
          disabled={pending || !policy.enabled}
          onClick={() =>
            void send(
              { operation: "request" },
              "A background re-score was requested. It starts within a minute or two.",
            )
          }
        >
          Re-score in the background now
        </button>
      )}
      {!policy.enabled && canRequest && (
        <p className="discover-note">
          Turn background re-scoring on to request a run.
        </p>
      )}

      {error && (
        <p className="discover-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="discover-status" role="status">
          {notice}
        </p>
      )}

      {canConfigure && (
        <form
          className="discover-form rescore-settings"
          onSubmit={handlePolicy}
        >
          <h3>Settings</h3>
          <label className="rescore-toggle">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={policy.enabled}
            />
            Re-score in the background
          </label>
          <label>
            Scheduled check
            <select
              name="intervalMinutes"
              defaultValue={policy.intervalMinutes}
            >
              {intervalOptions.map((option) => (
                <option key={option.minutes} value={option.minutes}>
                  {option.label}
                </option>
              ))}
              {!intervalOptions.some(
                (o) => o.minutes === policy.intervalMinutes,
              ) && (
                <option value={policy.intervalMinutes}>{intervalLabel}</option>
              )}
            </select>
          </label>
          <label>
            Wait after a change (seconds)
            <input
              type="number"
              name="debounceSeconds"
              min={30}
              max={3600}
              defaultValue={policy.debounceSeconds}
              required
            />
          </label>
          <label>
            Matches per run
            <input
              type="number"
              name="maxMatchesPerRun"
              min={1}
              max={1000}
              defaultValue={policy.maxMatchesPerRun}
              required
            />
          </label>
          <button type="submit" disabled={pending}>
            Save settings
          </button>
        </form>
      )}

      {runs.length > 0 && (
        <>
          <h3>Recent runs</h3>
          <div className="rescore-table-wrap">
            <table className="rescore-runs">
              <thead>
                <tr>
                  <th scope="col">Started</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Result</th>
                  <th scope="col">Checked</th>
                  <th scope="col">Re-scored</th>
                  <th scope="col">Failed</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td>{formatTime(run.startedAt)}</td>
                    <td>
                      {run.trigger === "EVENT" ? "After a change" : "Scheduled"}
                    </td>
                    <td>
                      {runStatusLabels[run.status]}
                      {run.errorCode === "LEASE_EXPIRED" &&
                        " (worker stopped; recovered)"}
                      {run.recoveredFrom && " (recovery run)"}
                    </td>
                    <td>{run.examined}</td>
                    <td>{run.rescored}</td>
                    <td>{run.failed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {matches.length > 0 && (
        <>
          <h3>Last evaluated</h3>
          <ul className="discover-list rescore-matches">
            {matches.map((match) => (
              <li key={match.id}>
                <div className="rescore-match-row">
                  <span>{matchLabels[match.id] ?? "Opportunity match"}</span>
                  <span className="rescore-when">
                    {match.stale.length > 0
                      ? `Waiting: ${describeReasons(match.stale)}`
                      : `Checked ${formatTime(match.lastEvaluatedAt)}`}
                  </span>
                  <button
                    type="button"
                    aria-expanded={historyFor === match.id}
                    onClick={() => void handleHistory(match.id)}
                  >
                    {historyFor === match.id ? "Hide history" : "Score history"}
                  </button>
                </div>
                {historyFor === match.id && (
                  <div className="rescore-history" aria-live="polite">
                    {historyError && <p role="alert">{historyError}</p>}
                    {!history && !historyError && <p>Loading history…</p>}
                    {history && (
                      <ol>
                        {history.map((entry) => (
                          <li key={entry.revision}>
                            <strong>
                              Revision {entry.revision}: {describeScore(entry)}
                            </strong>
                            <span>
                              {triggerLabels[entry.trigger]},{" "}
                              {formatTime(entry.createdAt)}
                            </span>
                            {entry.trigger !== "INITIAL" && (
                              <span>
                                Why: {describeReasons(entry.changeReasons)}
                              </span>
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
