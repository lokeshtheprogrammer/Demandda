import { UnrecoverableError } from "bullmq";
import type { Handlers, Handler } from "./runtime.js";
import type {
  AgentStart,
  GateDecision,
  OccurrenceDecision,
  StrandedRun,
} from "./gates.js";
import type { JobPayload } from "./payload.js";
import { occurrenceKey } from "./scheduler.js";

// Starts and settles one agent run through the guarded worker functions.
export type AgentExecutor = {
  start(
    tenantId: string,
    runId: string,
    fenceToken: number,
  ): Promise<AgentStart>;
  finish(
    tenantId: string,
    runId: string,
    fenceToken: number,
    status: "SUCCEEDED" | "FAILED",
    actualMicro: number,
  ): Promise<GateDecision>;
};

// Finds and closes runs a dead worker left QUEUED or RUNNING.
export type StrandedReconciler = {
  strandedRuns(limit: number): Promise<StrandedRun[]>;
  reconcileRun(tenantId: string, runId: string): Promise<GateDecision>;
};

export type HandlerDeps = {
  gates: {
    tenant(tenantId: string): Promise<GateDecision>;
    run(
      tenantId: string,
      runId: string,
      fenceToken: number,
    ): Promise<GateDecision>;
  };
  // Absent when the worker DB is not set: an agent job then fails closed.
  agent?: AgentExecutor;
  // Absent when the worker DB is not set: the reconciler then stays idle.
  stranded?: StrandedReconciler;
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
    (queue: "discovery" | "ingestion"): Handler =>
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

  // Starts the run at the fence it was enqueued with, executes it, and settles it.
  // Zero-tool runs succeed. A run that asks for tools fails closed, because no tool
  // executor exists yet, and the failure is recorded per tool in the database.
  const agent: Handler = async ({ name, payload }) => {
    if (payload.runId === undefined || payload.fenceToken === undefined) {
      throw new UnrecoverableError(
        "agent: run jobs need a runId and fenceToken",
      );
    }
    if (await refusedBy("agent", payload)) return;
    if (!deps.agent) {
      throw new UnrecoverableError(`agent handler not implemented: ${name}`);
    }
    const tenant = payload.tenantId;
    const started = await deps.agent.start(
      tenant,
      payload.runId,
      payload.fenceToken,
    );
    if (!started.allowed) {
      deps.log({
        event: "worker_gate_refused",
        queue: "agent",
        code: started.code,
      });
      return;
    }
    const failed = started.toolCount > 0;
    const settled = await deps.agent.finish(
      tenant,
      payload.runId,
      started.fenceToken,
      failed ? "FAILED" : "SUCCEEDED",
      0,
    );
    if (!settled.allowed) {
      deps.log({
        event: "worker_gate_refused",
        queue: "agent",
        code: settled.code,
      });
      return;
    }
    deps.log({
      event: "agent_run_settled",
      status: failed ? "FAILED" : "SUCCEEDED",
      reason: failed ? "TOOL_EXECUTOR_NOT_IMPLEMENTED" : undefined,
      toolCount: started.toolCount,
    });
  };

  // Dispatches the outbox, then closes stranded runs. A run is only closed when the
  // database confirms it is still stranded under lock.
  const reconcile: Handler = async ({ payload }) => {
    if (await refusedBy("reconcile", payload)) return;
    await deps.runOutbox();
    if (!deps.stranded) {
      deps.log({
        event: "stranded_reconcile_idle",
        reason: "NO_WORKER_DATABASE",
      });
      return;
    }
    const stranded = await deps.stranded.strandedRuns(25);
    for (const run of stranded) {
      const decision = await deps.stranded.reconcileRun(
        run.tenantId,
        run.runId,
      );
      deps.log(
        decision.allowed
          ? { event: "stranded_run_reconciled", runId: run.runId }
          : {
              event: "stranded_run_skipped",
              runId: run.runId,
              code: decision.code,
            },
      );
    }
  };

  return {
    dispatch: outbox,
    reconcile,
    agent,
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
