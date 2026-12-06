import type { QueueName } from "./queues.js";
import type { LeaseQuery } from "./lease-store.js";

export type GateDecision = { allowed: true } | { allowed: false; code: string };

// Calls the two guarded worker gates. Each returns either {"code": ...} for a
// refusal or {"data": {"allowed": true}}. Anything else is a failed check and
// throws, so the job fails closed instead of proceeding.
export function postgresGates(db: LeaseQuery) {
  const decide = (result: unknown): GateDecision => {
    const body = result as Record<string, unknown> | null;
    if (body && typeof body.code === "string") {
      return { allowed: false, code: body.code };
    }
    const data = body?.data as Record<string, unknown> | undefined;
    if (data?.allowed === true) return { allowed: true };
    throw new Error("gate returned an unrecognised decision");
  };
  return {
    async tenant(tenantId: string): Promise<GateDecision> {
      const { rows } = await db.query(
        "SELECT public.worker_tenant_gate($1::uuid) AS result",
        [tenantId],
      );
      return decide((rows[0] as { result: unknown } | undefined)?.result);
    },
    async run(
      tenantId: string,
      runId: string,
      fenceToken: number,
    ): Promise<GateDecision> {
      const { rows } = await db.query(
        "SELECT public.worker_run_gate($1::uuid, $2::uuid, $3::bigint) AS result",
        [tenantId, runId, fenceToken],
      );
      return decide((rows[0] as { result: unknown } | undefined)?.result);
    },
    // Reserves and records one due occurrence, atomically in the database. A
    // refusal such as BUDGET_EXCEEDED or NOT_DUE is returned, not thrown.
    async enqueueOccurrence(
      tenantId: string,
      scheduleId: string,
    ): Promise<OccurrenceDecision> {
      const { rows } = await db.query(
        "SELECT public.worker_enqueue_schedule_occurrence($1::uuid, $2::uuid) AS result",
        [tenantId, scheduleId],
      );
      return decideOccurrence(
        (rows[0] as { result: unknown } | undefined)?.result,
      );
    },
    // Starts a QUEUED run at the fence the job carries. The reply carries the new
    // fence and how many tools the run requested, so the handler knows what to do.
    async startAgentRun(
      tenantId: string,
      runId: string,
      fenceToken: number,
    ): Promise<AgentStart> {
      const { rows } = await db.query(
        "SELECT public.worker_agent_start($1::uuid, $2::uuid, $3::bigint) AS result",
        [tenantId, runId, fenceToken],
      );
      return decideAgentStart(
        (rows[0] as { result: unknown } | undefined)?.result,
      );
    },
    // Settles a RUNNING run at its current fence and releases the unused reservation.
    async finishAgentRun(
      tenantId: string,
      runId: string,
      fenceToken: number,
      status: "SUCCEEDED" | "FAILED",
      actualMicro: number,
    ): Promise<GateDecision> {
      const { rows } = await db.query(
        "SELECT public.worker_agent_finish($1::uuid, $2::uuid, $3::bigint, $4::text, $5::bigint) AS result",
        [tenantId, runId, fenceToken, status, actualMicro],
      );
      return decideSettled(
        (rows[0] as { result: unknown } | undefined)?.result,
      );
    },
    // Runs a dead worker left behind, across tenants whose gate passes.
    async strandedRuns(limit: number): Promise<StrandedRun[]> {
      const { rows } = await db.query(
        "SELECT stranded_tenant_id::text AS tenant_id, stranded_run_id::text AS run_id FROM public.worker_stranded_runs($1::integer)",
        [limit],
      );
      return rows.map((row) => {
        const record = row as { tenant_id: unknown; run_id: unknown };
        if (
          typeof record.tenant_id !== "string" ||
          typeof record.run_id !== "string"
        ) {
          throw new Error("stranded run lookup returned an unrecognised row");
        }
        return { tenantId: record.tenant_id, runId: record.run_id };
      });
    },
    // Closes one stranded run after re-checking its staleness under lock. A run
    // that is no longer stranded is a refusal, not an error.
    async reconcileRun(tenantId: string, runId: string): Promise<GateDecision> {
      const { rows } = await db.query(
        "SELECT public.worker_reconcile_run($1::uuid, $2::uuid) AS result",
        [tenantId, runId],
      );
      return decideSettled(
        (rows[0] as { result: unknown } | undefined)?.result,
      );
    },
  };
}

export type StrandedRun = { tenantId: string; runId: string };

export type AgentStart =
  | { allowed: true; fenceToken: number; toolCount: number }
  | { allowed: false; code: string };

function decideAgentStart(result: unknown): AgentStart {
  const body = result as Record<string, unknown> | null;
  if (body && typeof body.code === "string") {
    return { allowed: false, code: body.code };
  }
  const data = body?.data as Record<string, unknown> | undefined;
  if (
    data &&
    typeof data.fenceToken === "number" &&
    Number.isSafeInteger(data.fenceToken) &&
    typeof data.toolCount === "number" &&
    Number.isSafeInteger(data.toolCount) &&
    data.toolCount >= 0
  ) {
    return {
      allowed: true,
      fenceToken: data.fenceToken,
      toolCount: data.toolCount,
    };
  }
  throw new Error("agent start returned an unrecognised decision");
}

// A reply is refused with {"code": ...} or allowed with {"data": ...}. A missing
// or unknown reply is never read as allowed.
function decideSettled(result: unknown): GateDecision {
  const body = result as Record<string, unknown> | null;
  if (body && typeof body.code === "string") {
    return { allowed: false, code: body.code };
  }
  if (body && body.data !== undefined && body.data !== null) {
    return { allowed: true };
  }
  throw new Error("worker call returned an unrecognised decision");
}

export type OccurrenceDecision =
  | {
      allowed: true;
      created: boolean;
      runId: string;
      fenceToken: number;
      occurrence: string;
    }
  | { allowed: false; code: string; runId?: string };

const uuidText =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decideOccurrence(result: unknown): OccurrenceDecision {
  const body = result as Record<string, unknown> | null;
  if (body && typeof body.code === "string") {
    return {
      allowed: false,
      code: body.code,
      ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
    };
  }
  const data = body?.data as Record<string, unknown> | undefined;
  if (
    data &&
    typeof data.runId === "string" &&
    uuidText.test(data.runId) &&
    typeof data.fenceToken === "number" &&
    Number.isSafeInteger(data.fenceToken) &&
    typeof data.occurrence === "string" &&
    typeof data.created === "boolean"
  ) {
    return {
      allowed: true,
      created: data.created,
      runId: data.runId,
      fenceToken: data.fenceToken,
      occurrence: data.occurrence,
    };
  }
  throw new Error("occurrence returned an unrecognised decision");
}

// PRD §8.5 deterministic priority: reconciliation and replies first, then
// dispatch, agent work, discovery, ingestion and maintenance. No LLM decides this.
export const priorityOrder: readonly QueueName[] = [
  "reconcile",
  "dispatch",
  "agent",
  "discovery",
  "ingestion",
  "maintenance",
];

// The scheduler queue is not part of the priority order; it only enqueues.
export function prioritise(queues: readonly QueueName[]): QueueName[] {
  const rank = new Map(priorityOrder.map((queue, index) => [queue, index]));
  return [...queues]
    .filter((queue) => rank.has(queue))
    .sort((a, b) => rank.get(a)! - rank.get(b)!);
}
