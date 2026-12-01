export type RunStatus =
  | "QUEUED"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED"
  | "BUDGET_EXCEEDED";

export type RunRequest = {
  goalId: string;
  requestedToolIds: readonly string[];
  maxSteps: number;
  maxCostMicro: bigint;
};

export type Budget = {
  remainingMicro: bigint;
  allowedToolIds: readonly string[];
};

export type RunDecision =
  | { accepted: true; reservedMicro: bigint }
  | {
      accepted: false;
      status: "BUDGET_EXCEEDED" | "POLICY_BLOCKED";
      reasons: string[];
    };

/** Pure, fail-closed admission control; persistence must reserve the returned amount atomically. */
export function admitRun(request: RunRequest, budget: Budget): RunDecision {
  if (
    !request.goalId ||
    request.maxSteps < 1 ||
    request.maxSteps > 50 ||
    request.maxCostMicro < 0n
  ) {
    return {
      accepted: false,
      status: "POLICY_BLOCKED",
      reasons: ["Invalid bounded run request"],
    };
  }
  const denied = request.requestedToolIds.filter(
    (id) => !budget.allowedToolIds.includes(id),
  );
  if (denied.length)
    return {
      accepted: false,
      status: "POLICY_BLOCKED",
      reasons: denied.map((id) => `Tool is not authorized: ${id}`),
    };
  if (request.maxCostMicro > budget.remainingMicro)
    return {
      accepted: false,
      status: "BUDGET_EXCEEDED",
      reasons: ["Requested budget exceeds remaining workspace budget"],
    };
  return { accepted: true, reservedMicro: request.maxCostMicro };
}

export function mayTransitionRun(from: RunStatus, to: RunStatus): boolean {
  const transitions: Record<RunStatus, readonly RunStatus[]> = {
    QUEUED: ["RUNNING", "CANCELLED", "BUDGET_EXCEEDED"],
    RUNNING: ["SUCCEEDED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"],
    SUCCEEDED: [],
    FAILED: [],
    CANCELLED: [],
    BUDGET_EXCEEDED: [],
  };
  return transitions[from].includes(to);
}
