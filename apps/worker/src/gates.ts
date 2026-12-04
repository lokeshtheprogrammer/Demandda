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
  };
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
