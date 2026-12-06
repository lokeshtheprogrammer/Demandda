import { Pool } from "pg";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { defaultJobOptions } from "./queues.js";
import type { JobPayload } from "./payload.js";
import { startRuntime } from "./runtime.js";
import { startOutboxRunner } from "./outbox-runner.js";
import { postgresLeaseStore } from "./lease-store.js";
import { postgresGates, type GateDecision } from "./gates.js";
import { buildHandlers } from "./handlers.js";
import { createNritaxAdapter } from "./nritax.js";
import { runOutboxCycle, type OutboxDb } from "./outbox.js";

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) {
  console.error(
    JSON.stringify({ event: "worker_config_missing", key: "REDIS_URL" }),
  );
  process.exit(1);
}

const log = (event: Record<string, unknown>) =>
  console.log(JSON.stringify(event));
const engagementDatabaseUrl = process.env.ENGAGEMENT_WORKER_DATABASE_URL;

// Every gate, lease and outbox call goes through the engagement worker role. When
// that database is not configured, each call throws, so the job fails closed.
const workerPool = engagementDatabaseUrl
  ? new Pool({ connectionString: engagementDatabaseUrl, max: 2 })
  : null;
const workerDb: OutboxDb | null = workerPool
  ? {
      query: async <T>(sql: string, params: unknown[]) => {
        const result = await workerPool.query(sql, params);
        return { rows: result.rows as T[] };
      },
    }
  : null;
const unconfigured = async (): Promise<never> => {
  throw new Error("worker database not configured");
};
const pgGates = workerDb ? postgresGates(workerDb) : null;
const gates = pgGates ?? { tenant: unconfigured, run: unconfigured };

// Producer for the agent queue. Scheduler jobs use it to hand off occurrences.
const agentQueue = redisUrl
  ? new Queue("agent", {
      connection: new Redis(redisUrl, { maxRetriesPerRequest: null }),
      defaultJobOptions,
    })
  : null;

const adapter = createNritaxAdapter(process.env);
const worker = `dispatch:${process.pid}`;
const handlers = buildHandlers({
  gates: gates as {
    tenant(tenantId: string): Promise<GateDecision>;
    run(
      tenantId: string,
      runId: string,
      fenceToken: number,
    ): Promise<GateDecision>;
  },
  dueSchedules: workerPool
    ? async (limit: number) => {
        const result = await workerPool.query(
          "SELECT due_tenant_id::text AS tenant_id, due_schedule_id::text AS schedule_id, due_goal_id::text AS goal_id, due_cadence AS cadence, due_next_run_at::text AS next_run_at, due_fence_token::text AS fence_token FROM public.worker_due_schedules($1::integer)",
          [limit],
        );
        return result.rows.map((row) => ({
          tenantId: row.tenant_id as string,
          scheduleId: row.schedule_id as string,
          goalId: row.goal_id as string,
          cadence: row.cadence as string,
          nextRunAt: row.next_run_at as string,
          fenceToken: Number(row.fence_token),
        }));
      }
    : undefined,
  enqueueOccurrence: pgGates
    ? (tenantId: string, scheduleId: string) =>
        pgGates.enqueueOccurrence(tenantId, scheduleId)
    : undefined,
  enqueueAgent: agentQueue
    ? async (jobId: string, data: JobPayload) => {
        await agentQueue.add("agent", data, { jobId });
      }
    : undefined,
  agent: pgGates
    ? {
        start: (tenantId, runId, fenceToken) =>
          pgGates.startAgentRun(tenantId, runId, fenceToken),
        finish: (tenantId, runId, fenceToken, status, actualMicro) =>
          pgGates.finishAgentRun(
            tenantId,
            runId,
            fenceToken,
            status,
            actualMicro,
          ),
      }
    : undefined,
  stranded: pgGates
    ? {
        strandedRuns: (limit) => pgGates.strandedRuns(limit),
        reconcileRun: (tenantId, runId) =>
          pgGates.reconcileRun(tenantId, runId),
      }
    : undefined,
  runOutbox: async () => {
    if (!workerDb || !adapter.enabled) return;
    await runOutboxCycle({
      db: workerDb,
      adapter,
      worker,
      batchSize: 10,
      leaseSeconds: 120,
    });
  },
  log,
});

const runtime = startRuntime({
  redisUrl,
  leases: workerDb
    ? postgresLeaseStore({
        query: (sql, params) => workerPool!.query(sql, params),
      })
    : {
        currentRun: async () => {
          throw new Error("lease store not configured");
        },
      },
  handlers,
});

// The NRITAX.AI outbox runs only when the engagement worker database is configured
// AND the connector is enabled. Otherwise it stays idle and claims nothing.
let outbox: { stop: () => Promise<void> } = { stop: async () => {} };
if (engagementDatabaseUrl) {
  outbox = startOutboxRunner({
    databaseUrl: engagementDatabaseUrl,
    env: process.env,
    intervalMs: 5000,
    batchSize: 10,
    leaseSeconds: 120,
    log,
  });
} else {
  log({
    event: "outbox_idle",
    reason: "ENGAGEMENT_WORKER_DATABASE_URL_MISSING",
  });
}

const stop = () =>
  void Promise.all([
    runtime.close(),
    outbox.stop(),
    workerPool?.end(),
    agentQueue?.close(),
  ]).then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
