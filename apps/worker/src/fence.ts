import type { JobPayload } from "./payload.js";

export type RunStatus =
  | "QUEUED"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED"
  | "BUDGET_EXCEEDED";

export type LeaseRecord = {
  runId: string;
  tenantId: string;
  fenceToken: number;
  status: RunStatus;
};

// Reads the authoritative run row for one tenant. Implementations must scope
// the read to the tenant (RLS via app.tenant_id), never a global lookup.
export interface LeaseStore {
  currentRun(tenantId: string, runId: string): Promise<LeaseRecord | null>;
}

export type LeaseDecision =
  | { owned: true }
  | { owned: false; reason: "NO_RUN" | "FENCE_REJECTED" | "RUN_NOT_RUNNING" };

// A job may act only while it holds the run's current fence token and the run
// is still RUNNING. A stale worker (lost lease, restarted job) is fenced out.
// The agent queue may also see a QUEUED run at the fence the scheduler enqueued:
// the handler starts it, and that start is the fenced transition to RUNNING.
export async function verifyLease(
  store: LeaseStore,
  payload: JobPayload,
  options: { allowQueued?: boolean } = {},
): Promise<LeaseDecision> {
  if (!payload.runId || payload.fenceToken === undefined) {
    return { owned: true };
  }
  const run = await store.currentRun(payload.tenantId, payload.runId);
  if (!run) return { owned: false, reason: "NO_RUN" };
  if (run.fenceToken !== payload.fenceToken) {
    return { owned: false, reason: "FENCE_REJECTED" };
  }
  const runnable =
    run.status === "RUNNING" ||
    (options.allowQueued === true && run.status === "QUEUED");
  if (!runnable) {
    return { owned: false, reason: "RUN_NOT_RUNNING" };
  }
  return { owned: true };
}
