import { UnrecoverableError } from "bullmq";
import type { Handlers, Handler } from "./runtime.js";
import type { GateDecision, OccurrenceDecision } from "./gates.js";
import type { JobPayload } from "./payload.js";
import { occurrenceKey } from "./scheduler.js";

export type HandlerDeps = {
  gates: {
    tenant(tenantId: string): Promise<GateDecision>;
    run(
      tenantId: string,
      runId: string,
      fenceToken: number,
    ): Promise<GateDecision>;
  };
  // One outbox claim and reconcile cycle through the engagement worker role.
  runOutbox: () => Promise<void>;
  // Due recurring schedules, already filtered through the tenant gate by the
  // guarded worker_due_schedules function. Absent when the worker DB is not set.
  dueSchedules?: (limit: number) => Promise<DueSchedule[]>;
  // Reserves one occurrence in the database and returns the run to enqueue.
  enqueueOccurrence?: (
    tenantId: string,
    scheduleId: string,
  ) => Promise<OccurrenceDecision>;
  // Puts one agent job on the agent queue, keyed so BullMQ dedupes it.
  enqueueAgent?: (jobId: string, data: JobPayload) => Promise<void>;
  log: (event: Record<string, unknown>) => void;
};

export type DueSchedule = {
  tenantId: string;
  scheduleId: string;
  goalId: string;
  cadence: string;
  nextRunAt: string;
  fenceToken: number;
};

// Each queue checks the tenant gate before any work, and run-bearing jobs also
// check their run gate. A refusal is a successful no-op: the job did nothing on
// purpose, and the refusal is logged. Work that is not implemented yet fails
// closed as unrecoverable, so it is dead-lettered and never acknowledged.
export function buildHandlers(deps: HandlerDeps): Handlers {
  const refusedBy = async (
    queue: string,
    payload: JobPayload,
  ): Promise<boolean> => {
    const decision = await deps.gates.tenant(payload.tenantId);
    if (decision.allowed) return false;
    deps.log({ event: "worker_gate_refused", queue, code: decision.code });
    return true;
  };

  const runBearing =
    (queue: "agent" | "discovery" | "ingestion"): Handler =>
    async ({ name, payload }) => {
      if (payload.runId !== undefined) {
        if (payload.fenceToken === undefined) {
          throw new UnrecoverableError(`${queue}: run jobs need a fenceToken`);
        }
        const decision = await deps.gates.run(
          payload.tenantId,
          payload.runId,
          payload.fenceToken,
        );
        if (!decision.allowed) {
          deps.log({
            event: "worker_gate_refused",
            queue,
            code: decision.code,
          });
          return;
        }
      } else if (await refusedBy(queue, payload)) {
        return;
      }
      throw new UnrecoverableError(`${queue} handler not implemented: ${name}`);
    };

  const outbox: Handler = async ({ payload }) => {
    if (await refusedBy("dispatch", payload)) return;
    await deps.runOutbox();
  };

  return {
    dispatch: outbox,
    reconcile: outbox,
    agent: runBearing("agent"),
    discovery: runBearing("discovery"),
    ingestion: runBearing("ingestion"),
    scheduler: async ({ payload }) => {
      if (await refusedBy("scheduler", payload)) return;
      if (!deps.dueSchedules || !deps.enqueueOccurrence || !deps.enqueueAgent) {
        deps.log({ event: "scheduler_tick_idle", reason: "NO_DUE_SOURCE" });
        return;
      }
      const due = await deps.dueSchedules(25);
      for (const schedule of due) {
        const decision = await deps.enqueueOccurrence(
          schedule.tenantId,
          schedule.scheduleId,
        );
        if (!decision.allowed) {
          deps.log({
            event: "scheduler_occurrence_refused",
            code: decision.code,
          });
          continue;
        }
        await deps.enqueueAgent(
          occurrenceKey(schedule.scheduleId, new Date(decision.occurrence)),
          {
            tenantId: schedule.tenantId,
            targetId: schedule.goalId,
            runId: decision.runId,
            fenceToken: decision.fenceToken,
            occurrence: decision.occurrence,
          },
        );
        deps.log({
          event: "scheduler_occurrence_enqueued",
          created: decision.created,
        });
      }
    },
    maintenance: async ({ payload }) => {
      if (await refusedBy("maintenance", payload)) return;
      deps.log({ event: "maintenance_idle", reason: "NOT_DEFINED" });
    },
  };
}
