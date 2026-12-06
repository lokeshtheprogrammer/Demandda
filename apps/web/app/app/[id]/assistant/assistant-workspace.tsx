"use client";
import { useEffect, useState, type FormEvent } from "react";

export type AiGoal = {
  id: string;
  title: string;
  objective: string;
  status: "ACTIVE" | "ARCHIVED";
  revision: number;
  updatedAt: string;
};

export type AiRun = {
  id: string;
  goalId: string;
  status: string;
  maxSteps: number;
  reservedMicro: string;
  actualMicro: string | null;
  fenceToken: number;
  createdAt: string;
};

export type AiSchedule = {
  id: string;
  goalId: string;
  cadence: "DAILY" | "WEEKLY";
  nextRunAt: string;
  enabled: boolean;
  fenceToken: number;
};

export type AiTool = {
  key: string;
  riskClass: string;
  description: string;
  enabled: boolean;
};

export type AiData = {
  budget: {
    periodStart: string;
    limitMicro: string | null;
    committedMicro: string;
  };
  goals: AiGoal[];
  runs: AiRun[];
  schedules: AiSchedule[];
  tools: AiTool[];
};

export type AgentTask = {
  id: string;
  runId: string;
  ordinal: number;
  toolKey: string;
  status: "PLANNED" | "RUNNING" | "DONE" | "FAILED";
  output: { reason?: string };
  createdAt: string;
};

export type ChatProposal = {
  id: string;
  kind: "CREATE_GOAL" | "ARCHIVE_GOAL";
  status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED";
  payload: { title?: string; objective?: string; goalId?: string };
  inputTrust: string;
  proposerId: string;
  decidedBy: string | null;
  decidedAt: string | null;
};

export type ChatMessage = {
  id: string;
  inputTrust: string;
  body: string;
  createdAt: string;
  proposals: ChatProposal[];
};

type Props = {
  id: string;
  csrf: string;
  canEdit: boolean;
  canGovern: boolean;
  data: AiData;
};

const errorMessages: Record<string, string> = {
  INVALID_AI: "Check the entries and try again.",
  AI_WRITE_FORBIDDEN: "Your role cannot make this change.",
  GOAL_NOT_FOUND: "That goal was not found.",
  GOAL_ARCHIVED: "That goal is archived.",
  GOAL_HAS_ACTIVE_RUNS: "That goal still has active runs.",
  TOOL_NOT_FOUND: "That tool is not in the registry.",
  TOOL_NOT_AUTHORIZED: "A requested tool is not enabled for this workspace.",
  BUDGET_NOT_CONFIGURED: "Set a monthly budget before running an agent.",
  BUDGET_EXCEEDED:
    "The requested cost is above the remaining monthly budget. The refusal was recorded.",
  SCHEDULE_NOT_FOUND: "That schedule was not found.",
  SCHEDULE_LIMIT_REACHED: "This workspace has reached its schedule limit.",
  AI_CONFLICT:
    "The change conflicted with another update. Refresh and try again.",
  SELF_APPROVAL_FORBIDDEN:
    "You cannot decide a proposal you made. Another owner, admin or reviewer must decide.",
  PROPOSAL_ALREADY_DECIDED: "That proposal was already decided.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
  CSRF_REJECTED: "Your session has changed. Sign in again.",
  AI_SERVICE_UNAVAILABLE: "The AI service is unavailable. Try again shortly.",
  WORKSPACE_SERVICE_UNAVAILABLE: "The workspace service is unavailable.",
};

const runLabels: Record<string, string> = {
  QUEUED: "Queued",
  RUNNING: "Running",
  SUCCEEDED: "Succeeded",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  BUDGET_EXCEEDED: "Refused: over budget",
};

const digits = /^[0-9]{1,16}$/;

// Money is stored in micro units and shown as stored. A missing limit is
// reported as not set, never as zero.
function micro(value: string | null | undefined) {
  if (value === null || value === undefined) return "Not set";
  return `${Number(value).toLocaleString("en-US")} micro-units`;
}

function when(iso: string) {
  return new Date(iso).toLocaleString("en-GB", { timeZone: "UTC" }) + " UTC";
}

export function AiWorkspace({ id, csrf, canEdit, canGovern, data }: Props) {
  const [state, setState] = useState<AiData>(data);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState("Connecting to live updates");
  const [goalTitle, setGoalTitle] = useState("");
  const [goalObjective, setGoalObjective] = useState("");
  const [limit, setLimit] = useState("");
  const [runGoal, setRunGoal] = useState("");
  const [runTools, setRunTools] = useState<string[]>([]);
  const [runSteps, setRunSteps] = useState("5");
  const [runCost, setRunCost] = useState("");
  const [scheduleGoal, setScheduleGoal] = useState("");
  const [cadence, setCadence] = useState<"DAILY" | "WEEKLY">("DAILY");
  const [startAt, setStartAt] = useState("");
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [chatBody, setChatBody] = useState("");
  const [proposeGoal, setProposeGoal] = useState(false);
  const [proposalTitle, setProposalTitle] = useState("");
  const [proposalObjective, setProposalObjective] = useState("");

  const activeGoals = state.goals.filter((goal) => goal.status === "ACTIVE");
  const enabledTools = state.tools.filter((tool) => tool.enabled);
  const committed = Number(state.budget.committedMicro);
  const limitValue = state.budget.limitMicro
    ? Number(state.budget.limitMicro)
    : 0;
  const percent =
    limitValue > 0
      ? Math.min(100, Math.round((committed / limitValue) * 100))
      : 0;

  // Live run and budget updates. The server closes the stream after its bound
  // or on a fault; the page then says so instead of reconnecting silently.
  useEffect(() => {
    if (typeof EventSource === "undefined") {
      setLive("Live updates are not supported in this browser");
      return;
    }
    const source = new EventSource(`/api/v1/workspaces/${id}/ai/stream`);
    const apply = (event: Event) => {
      const payload = JSON.parse(
        (event as MessageEvent).data,
      ) as Partial<AiData>;
      setState((previous) => ({ ...previous, ...payload }));
    };
    source.addEventListener("snapshot", (event) => {
      apply(event);
      setLive("Live updates connected");
    });
    source.addEventListener("runs", (event) => apply(event));
    source.addEventListener("chat", (event) => {
      const payload = JSON.parse((event as MessageEvent).data) as {
        messages: ChatMessage[];
      };
      setChat(payload.messages);
    });
    source.addEventListener("agent_task", (event) => {
      const payload = JSON.parse((event as MessageEvent).data) as {
        tasks: AgentTask[];
      };
      setTasks(payload.tasks);
    });
    source.addEventListener("end", () => {
      source.close();
      setLive("Live updates ended. Refresh the page to resume.");
    });
    source.addEventListener("error", () => {
      if (source.readyState === EventSource.CLOSED) {
        setLive("Live updates stopped. Refresh the page to resume.");
      }
    });
    return () => source.close();
  }, [id]);

  async function refresh() {
    const response = await fetch(`/api/v1/workspaces/${id}/ai`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (response.ok) {
      const body = (await response.json()) as { data: AiData };
      setState(body.data);
    }
  }

  // Loads the transcript once; live `chat` events keep it current after that.
  useEffect(() => {
    let active = true;
    fetch(`/api/v1/workspaces/${id}/ai/chat`, {
      cache: "no-store",
      credentials: "same-origin",
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { data: { messages: ChatMessage[] } } | null) => {
        if (active && body) setChat(body.data.messages);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [id]);

  async function chatRequest(path: string, payload: Record<string, unknown>) {
    const response = await fetch(`/api/v1/workspaces/${id}/ai/chat${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
      credentials: "same-origin",
      body: JSON.stringify(payload),
    });
    const body = (await response.json().catch(() => ({}))) as {
      code?: string;
      data?: Record<string, unknown>;
    };
    if (!response.ok) {
      setError(
        errorMessages[body.code ?? ""] ?? "The message could not be sent.",
      );
      return null;
    }
    return body.data ?? {};
  }

  // Posts a member message and, when asked, a typed goal proposal from it. The
  // proposal stays pending until a second owner, admin or reviewer decides it.
  async function sendChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const posted = await chatRequest("/messages", {
        body: chatBody.trim(),
      });
      if (!posted) return;
      setChatBody("");
      if (proposeGoal) {
        const created = await chatRequest("/proposals", {
          messageId: posted.id,
          kind: "CREATE_GOAL",
          payload: {
            title: proposalTitle.trim(),
            objective: proposalObjective.trim(),
          },
        });
        if (created) {
          setProposeGoal(false);
          setProposalTitle("");
          setProposalObjective("");
          setNotice("Proposal sent for approval.");
        }
      } else {
        setNotice("Message sent.");
      }
    } catch {
      setError(
        "The message could not be sent. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function decide(proposalId: string, decision: "APPROVE" | "REJECT") {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await chatRequest(`/proposals/${proposalId}/decision`, {
        decision,
      });
      if (result) {
        setNotice(
          decision === "APPROVE" ? "Proposal approved." : "Proposal rejected.",
        );
      }
    } catch {
      setError("The decision could not be recorded. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function act(operation: string, payload: Record<string, unknown>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/ai`, {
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
          errorMessages[body.code ?? ""] ?? "The change could not be saved.",
        );
        return null;
      }
      await refresh();
      return body.data ?? {};
    } catch {
      setError(
        "The change could not be saved. Check your connection and try again.",
      );
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createGoal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const created = await act("create_goal", {
      title: goalTitle,
      objective: goalObjective,
    });
    if (created) {
      setGoalTitle("");
      setGoalObjective("");
      setNotice("Goal created.");
    }
  }

  async function archiveGoal(goalId: string) {
    if (await act("archive_goal", { goalId })) setNotice("Goal archived.");
  }

  async function setBudget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!digits.test(limit)) {
      setError("Enter the limit as whole micro-units, digits only.");
      return;
    }
    if (await act("set_budget_policy", { limitMicro: limit })) {
      setLimit("");
      setNotice("Monthly budget saved.");
    }
  }

  async function setTool(toolKey: string, enabled: boolean) {
    if (await act("set_tool_enabled", { toolKey, enabled })) {
      setNotice(`${toolKey} ${enabled ? "enabled" : "disabled"}.`);
    }
  }

  async function admit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!digits.test(runCost)) {
      setError("Enter the maximum cost as whole micro-units, digits only.");
      return;
    }
    const result = await act("admit_run", {
      goalId: runGoal,
      requestedToolKeys: runTools,
      maxSteps: Number(runSteps),
      maxCostMicro: runCost,
    });
    if (result) {
      setRunCost("");
      setNotice(
        `Run queued with ${micro(String(result.reservedMicro ?? "0"))} reserved.`,
      );
    }
  }

  async function createSchedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const at = new Date(startAt);
    if (!startAt || Number.isNaN(at.getTime())) {
      setError("Choose the first run time.");
      return;
    }
    const created = await act("create_schedule", {
      goalId: scheduleGoal,
      cadence,
      nextRunAt: at.toISOString(),
    });
    if (created) {
      setStartAt("");
      setNotice("Schedule created.");
    }
  }

  async function toggleSchedule(scheduleId: string, enabled: boolean) {
    if (await act("set_schedule_enabled", { scheduleId, enabled })) {
      setNotice(enabled ? "Schedule resumed." : "Schedule paused.");
    }
  }

  function toggleRunTool(key: string) {
    setRunTools((current) =>
      current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key],
    );
  }

  const goalName = (goalId: string) =>
    state.goals.find((goal) => goal.id === goalId)?.title ?? "Unknown goal";

  return (
    <div className="assistant-workspace">
      <p className="assistant-live" role="status" aria-live="polite">
        {live}
      </p>
      {error ? (
        <p role="alert" className="assistant-error">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="assistant-notice">
          {notice}
        </p>
      ) : null}

      <section aria-labelledby="chat-heading" className="discover-panel">
        <h2 id="chat-heading">Assistant chat</h2>
        {chat.length === 0 ? (
          <p>No messages yet.</p>
        ) : (
          <ol aria-label="Chat transcript" className="assistant-transcript">
            {chat.map((message) => (
              <li key={message.id}>
                <p>
                  <strong>
                    {message.inputTrust === "TRUSTED_MEMBER"
                      ? "Member"
                      : "External (untrusted)"}
                  </strong>{" "}
                  <time dateTime={message.createdAt}>
                    {when(message.createdAt)}
                  </time>
                </p>
                <p>{message.body}</p>
                {message.proposals.map((proposal) => (
                  <div key={proposal.id} className="assistant-proposal">
                    <p>
                      Proposed goal:{" "}
                      <strong>
                        {proposal.payload.title ??
                          proposal.payload.goalId ??
                          "Unnamed"}
                      </strong>{" "}
                      (
                      {proposal.status === "PENDING_APPROVAL"
                        ? "Pending approval"
                        : proposal.status === "APPROVED"
                          ? "Approved"
                          : "Rejected"}
                      )
                    </p>
                    {proposal.status === "PENDING_APPROVAL" && canGovern ? (
                      <div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => decide(proposal.id, "APPROVE")}
                        >
                          Approve proposal
                        </button>{" "}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => decide(proposal.id, "REJECT")}
                        >
                          Reject proposal
                        </button>
                        <p className="assistant-hint">
                          Another owner, admin or reviewer must decide. Approval
                          records the decision only.
                        </p>
                      </div>
                    ) : null}
                  </div>
                ))}
              </li>
            ))}
          </ol>
        )}
        {canEdit ? (
          <form onSubmit={sendChat} className="workspace-form">
            <label>
              Message
              <textarea
                name="chat-body"
                required
                maxLength={2000}
                rows={3}
                value={chatBody}
                onChange={(event) => setChatBody(event.target.value)}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={proposeGoal}
                onChange={(event) => setProposeGoal(event.target.checked)}
              />{" "}
              Propose a goal from this message
            </label>
            {proposeGoal ? (
              <>
                <label>
                  Proposed goal title
                  <input
                    name="proposal-title"
                    required
                    minLength={3}
                    maxLength={200}
                    value={proposalTitle}
                    onChange={(event) => setProposalTitle(event.target.value)}
                  />
                </label>
                <label>
                  Proposed goal objective
                  <textarea
                    name="proposal-objective"
                    maxLength={2000}
                    rows={2}
                    value={proposalObjective}
                    onChange={(event) =>
                      setProposalObjective(event.target.value)
                    }
                  />
                </label>
              </>
            ) : null}
            <button type="submit" disabled={busy}>
              Send message
            </button>
          </form>
        ) : null}
      </section>

      <section aria-labelledby="budget-heading" className="discover-panel">
        <h2 id="budget-heading">Monthly budget</h2>
        <p>
          Period starting {state.budget.periodStart} (UTC). Committed:{" "}
          {micro(state.budget.committedMicro)}. Limit:{" "}
          {micro(state.budget.limitMicro)}.
        </p>
        {limitValue > 0 ? (
          <>
            <progress
              max={limitValue}
              value={Math.min(committed, limitValue)}
              aria-label="Budget used this month"
            />
            <p>{percent}% of the monthly limit is committed.</p>
          </>
        ) : null}
        {canGovern ? (
          <form onSubmit={setBudget} className="workspace-form">
            <label htmlFor="budget-limit">Monthly limit in micro-units</label>
            <input
              id="budget-limit"
              inputMode="numeric"
              pattern="[0-9]{1,16}"
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
              required
            />
            <button type="submit" disabled={busy}>
              Save monthly budget
            </button>
          </form>
        ) : null}
      </section>

      <section aria-labelledby="goals-heading" className="discover-panel">
        <h2 id="goals-heading">Goals</h2>
        {state.goals.length === 0 ? <p>No goals yet.</p> : null}
        <ul>
          {state.goals.map((goal) => (
            <li key={goal.id}>
              <strong>{goal.title}</strong> ({goal.status.toLowerCase()},
              revision {goal.revision}){" "}
              {canEdit && goal.status === "ACTIVE" ? (
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => archiveGoal(goal.id)}
                  disabled={busy}
                >
                  Archive {goal.title}
                </button>
              ) : null}
              {goal.objective ? <p>{goal.objective}</p> : null}
            </li>
          ))}
        </ul>
        {canEdit ? (
          <form onSubmit={createGoal} className="workspace-form">
            <label htmlFor="goal-title">Goal title</label>
            <input
              id="goal-title"
              value={goalTitle}
              minLength={3}
              maxLength={200}
              onChange={(event) => setGoalTitle(event.target.value)}
              required
            />
            <label htmlFor="goal-objective">Objective</label>
            <input
              id="goal-objective"
              value={goalObjective}
              maxLength={2000}
              onChange={(event) => setGoalObjective(event.target.value)}
            />
            <button type="submit" disabled={busy}>
              Create goal
            </button>
          </form>
        ) : null}
      </section>

      <section aria-labelledby="tools-heading" className="discover-panel">
        <h2 id="tools-heading">Tools</h2>
        <p>Tools stay off until a workspace owner or admin enables them.</p>
        <ul>
          {state.tools.map((tool) => (
            <li key={tool.key}>
              <label>
                <input
                  type="checkbox"
                  checked={tool.enabled}
                  disabled={!canGovern || busy}
                  onChange={(event) => setTool(tool.key, event.target.checked)}
                />{" "}
                {tool.key} ({tool.riskClass.toLowerCase().replace("_", " ")}):{" "}
                {tool.description}
              </label>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="run-heading" className="discover-panel">
        <h2 id="run-heading">Start a bounded run</h2>
        {!canEdit ? (
          <p>Your role cannot start runs.</p>
        ) : activeGoals.length === 0 ? (
          <p>Create an active goal to start a run.</p>
        ) : (
          <form onSubmit={admit} className="workspace-form">
            <label htmlFor="run-goal">Goal</label>
            <select
              id="run-goal"
              value={runGoal}
              onChange={(event) => setRunGoal(event.target.value)}
              required
            >
              <option value="">Choose a goal</option>
              {activeGoals.map((goal) => (
                <option key={goal.id} value={goal.id}>
                  {goal.title}
                </option>
              ))}
            </select>
            <fieldset>
              <legend>Tools this run may use</legend>
              {enabledTools.length === 0 ? (
                <p>No tools are enabled yet.</p>
              ) : (
                enabledTools.map((tool) => (
                  <label key={tool.key}>
                    <input
                      type="checkbox"
                      checked={runTools.includes(tool.key)}
                      onChange={() => toggleRunTool(tool.key)}
                    />{" "}
                    {tool.key}
                  </label>
                ))
              )}
            </fieldset>
            <label htmlFor="run-steps">Maximum steps (1 to 50)</label>
            <input
              id="run-steps"
              type="number"
              min={1}
              max={50}
              value={runSteps}
              onChange={(event) => setRunSteps(event.target.value)}
              required
            />
            <label htmlFor="run-cost">Maximum cost in micro-units</label>
            <input
              id="run-cost"
              inputMode="numeric"
              pattern="[0-9]{1,16}"
              value={runCost}
              onChange={(event) => setRunCost(event.target.value)}
              required
            />
            <button type="submit" disabled={busy || !runGoal}>
              Queue run and reserve budget
            </button>
          </form>
        )}
      </section>

      <section aria-labelledby="runs-heading" className="discover-panel">
        <h2 id="runs-heading">Run timeline</h2>
        {state.runs.length === 0 ? <p>No runs yet.</p> : null}
        <ol>
          {state.runs.map((run) => (
            <li key={run.id}>
              <strong>{runLabels[run.status] ?? run.status}</strong> for{" "}
              {goalName(run.goalId)}, up to {run.maxSteps} steps. Reserved{" "}
              {micro(run.reservedMicro)}
              {run.actualMicro !== null
                ? `, actual ${micro(run.actualMicro)}`
                : ""}
              . Started {when(run.createdAt)}.
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="tasks-heading" className="discover-panel">
        <h2 id="tasks-heading">Task progress</h2>
        {tasks.length === 0 ? <p>No task progress yet.</p> : null}
        <ol>
          {tasks.map((task) => (
            <li key={task.id}>
              <strong>{task.status.toLowerCase()}</strong>: {task.toolKey}, step{" "}
              {task.ordinal}
              {task.output.reason ? ` (${task.output.reason})` : ""}.
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="schedules-heading" className="discover-panel">
        <h2 id="schedules-heading">Schedules</h2>
        {state.schedules.length === 0 ? <p>No schedules yet.</p> : null}
        <ul>
          {state.schedules.map((schedule) => (
            <li key={schedule.id}>
              {goalName(schedule.goalId)}, {schedule.cadence.toLowerCase()},
              next run {when(schedule.nextRunAt)},{" "}
              {schedule.enabled ? "active" : "paused"}.{" "}
              {canEdit ? (
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => toggleSchedule(schedule.id, !schedule.enabled)}
                  disabled={busy}
                >
                  {schedule.enabled ? "Pause" : "Resume"} schedule for{" "}
                  {goalName(schedule.goalId)}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        {canEdit && activeGoals.length > 0 ? (
          <form onSubmit={createSchedule} className="workspace-form">
            <label htmlFor="schedule-goal">Goal</label>
            <select
              id="schedule-goal"
              value={scheduleGoal}
              onChange={(event) => setScheduleGoal(event.target.value)}
              required
            >
              <option value="">Choose a goal</option>
              {activeGoals.map((goal) => (
                <option key={goal.id} value={goal.id}>
                  {goal.title}
                </option>
              ))}
            </select>
            <label htmlFor="schedule-cadence">Repeats</label>
            <select
              id="schedule-cadence"
              value={cadence}
              onChange={(event) =>
                setCadence(event.target.value as "DAILY" | "WEEKLY")
              }
            >
              <option value="DAILY">Daily</option>
              <option value="WEEKLY">Weekly</option>
            </select>
            <label htmlFor="schedule-start">First run (your local time)</label>
            <input
              id="schedule-start"
              type="datetime-local"
              value={startAt}
              onChange={(event) => setStartAt(event.target.value)}
              required
            />
            <button type="submit" disabled={busy || !scheduleGoal}>
              Create schedule
            </button>
          </form>
        ) : null}
      </section>
    </div>
  );
}
