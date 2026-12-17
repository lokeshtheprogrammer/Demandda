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
import {
  enqueueDueRescores,
  postgresRescoreStore,
  runRescore,
  type RescoreTrigger,
} from "./rescore.js";
import {
  enqueueQueuedRuns,
  executeAgentRun,
  postgresAgentToolStore,
} from "./agent-executor.js";
import { defaultSenders, runOutreachCycle } from "./outreach.js";
import {
  defaultSourceFetch,
  enqueueDueSources,
  HostThrottle,
  pollSource,
  postgresSourceStore,
} from "./sources.js";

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

// A short, single-line description of an unexpected error for the logs.
function describeError(error: unknown) {
  if (!(error instanceof Error)) return { error: "UnknownError" };
  return {
    error: error.name,
    message: error.message.replace(/\s+/g, " ").slice(0, 200),
  };
}

// Background re-scoring settings. Out-of-range values fall back to defaults and
// are logged, so a typo cannot disable or flood the sweep.
function boundedInt(key: string, fallback: number, min: number, max: number) {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min && value <= max) return value;
  log({ event: "worker_config_invalid", key, fallback });
  return fallback;
}
const rescoreSweepMs = boundedInt(
  "RESCORE_SWEEP_INTERVAL_MS",
  60_000,
  10_000,
  3_600_000,
);
// An APPROVED approval with no recorded execution for this long is stranded.
const STRANDED_APPROVAL_SECONDS = boundedInt(
  "STRANDED_APPROVAL_SECONDS",
  600,
  60,
  86400,
);
const rescoreLeaseSeconds = boundedInt("RESCORE_LEASE_SECONDS", 120, 30, 3600);
const rescoreStore = workerDb ? postgresRescoreStore(workerDb) : null;
const discoveryQueue =
  redisUrl && rescoreStore
    ? new Queue("discovery", {
        connection: new Redis(redisUrl, { maxRetriesPerRequest: null }),
        defaultJobOptions,
      })
    : null;

// Discovery source polling: one throttle per process spaces requests to a host.
const sourceStore = workerDb ? postgresSourceStore(workerDb) : null;
const sourceThrottle = new HostThrottle(
  boundedInt("SOURCE_MIN_HOST_INTERVAL_MS", 1_000, 250, 60_000),
);
const ingestionQueue =
  redisUrl && sourceStore
    ? new Queue("ingestion", {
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
  rescore: rescoreStore
    ? async (payload: JobPayload) => {
        const trigger = (payload.expectedHashOrVersion ??
          "SCHEDULED") as RescoreTrigger;
        await runRescore({
          store: rescoreStore,
          tenantId: payload.tenantId,
          trigger,
          worker: `rescore:${process.pid}`,
          jobKey: `${trigger}:${Date.now()}`,
          leaseSeconds: rescoreLeaseSeconds,
          now: () => new Date(),
          log,
        });
      }
    : undefined,
  executeTools: workerDb
    ? (tenantId: string, runId: string, fenceToken: number) =>
        executeAgentRun({
          store: postgresAgentToolStore(workerDb),
          tenantId,
          runId,
          fenceToken,
          now: () => new Date(),
          log,
        })
    : undefined,
  pollSource: sourceStore
    ? async (payload: JobPayload) => {
        await pollSource({
          store: sourceStore,
          tenantId: payload.tenantId,
          sourceId: payload.targetId as string,
          worker: `poll:${process.pid}`,
          leaseSeconds: rescoreLeaseSeconds,
          now: () => new Date(),
          fetch: defaultSourceFetch,
          env: process.env,
          throttle: sourceThrottle,
          log,
        });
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

// The re-score sweep asks the database which tenants are due and enqueues one
// deduplicated discovery job per tenant. It never overlaps itself.
let sweeping = false;
const sweep =
  rescoreStore && discoveryQueue
    ? setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        void enqueueDueRescores({
          store: rescoreStore,
          limit: 25,
          now: () => new Date(),
          enqueue: async (jobId, data) => {
            await discoveryQueue.add("rescore", data, { jobId });
          },
        })
          .then((count) => {
            if (count > 0) log({ event: "rescore_sweep_enqueued", count });
          })
          .catch((error: unknown) =>
            log({
              event: "rescore_sweep_failed",
              ...describeError(error),
            }),
          )
          .finally(() => {
            sweeping = false;
          });
      }, rescoreSweepMs)
    : null;
if (!sweep) {
  log({
    event: "rescore_sweep_idle",
    reason: "ENGAGEMENT_WORKER_DATABASE_URL_MISSING",
  });
}

// The discovery sweep enqueues one deduplicated ingestion job per due source.
let polling = false;
const sourceSweep =
  sourceStore && ingestionQueue
    ? setInterval(() => {
        if (polling) return;
        polling = true;
        void enqueueDueSources({
          store: sourceStore,
          limit: 25,
          now: () => new Date(),
          enqueue: async (jobId, data) => {
            await ingestionQueue.add("poll_source", data, { jobId });
          },
        })
          .then((count) => {
            if (count > 0) log({ event: "source_sweep_enqueued", count });
          })
          .catch((error: unknown) =>
            log({
              event: "source_sweep_failed",
              ...describeError(error),
            }),
          )
          .finally(() => {
            polling = false;
          });
      }, rescoreSweepMs)
    : null;

// The run dispatcher enqueues member-admitted runs that are still QUEUED.
let dispatching = false;
const runSweep =
  workerPool && agentQueue
    ? setInterval(() => {
        if (dispatching) return;
        dispatching = true;
        void enqueueQueuedRuns({
          queued: async (limit) => {
            const result = await workerPool.query(
              "SELECT queued_tenant_id::text AS tenant_id, queued_run_id::text AS run_id, queued_fence_token::text AS fence FROM public.worker_queued_runs($1::integer)",
              [limit],
            );
            return result.rows.map((row) => ({
              tenantId: row.tenant_id as string,
              runId: row.run_id as string,
              fenceToken: Number(row.fence),
            }));
          },
          limit: 25,
          enqueue: async (jobId, data) => {
            await agentQueue.add("agent", data, { jobId });
          },
        })
          .then((count) => {
            if (count > 0) log({ event: "agent_runs_enqueued", count });
          })
          .catch((error: unknown) =>
            log({ event: "agent_dispatch_failed", ...describeError(error) }),
          )
          .finally(() => {
            dispatching = false;
          });
      }, rescoreSweepMs)
    : null;

// Approvals left APPROVED after a crash between decide and record_execution are
// moved to MANUAL_ACTION for a person to reconcile. Never executed again here.
let reconciling = false;
const reconcileSweep = workerPool
  ? setInterval(() => {
      if (reconciling) return;
      reconciling = true;
      void workerPool
        .query(
          "SELECT public.worker_reconcile_stranded_approvals($1::integer) AS moved",
          [STRANDED_APPROVAL_SECONDS],
        )
        .then((result) => {
          const moved = Number(result.rows[0]?.moved ?? 0);
          if (moved > 0) log({ event: "approvals_reconciled", count: moved });
        })
        .catch((error: unknown) =>
          log({ event: "approval_reconcile_failed", ...describeError(error) }),
        )
        .finally(() => {
          reconciling = false;
        });
    }, 60_000)
  : null;

// Live outreach: claims channel rows (suppression, kill switch, verification
// and rate limits are applied in the database) and sends them. It never
// overlaps itself.
const outreachSenders = defaultSenders();
let reaching = false;
const outreachLoop = workerDb
  ? setInterval(
      () => {
        if (reaching) return;
        reaching = true;
        void runOutreachCycle({
          db: workerDb,
          worker: `outreach:${process.pid}`,
          batchSize: 10,
          leaseSeconds: 120,
          senders: outreachSenders,
          env: process.env,
          now: () => new Date(),
          log,
        })
          .catch((error: unknown) =>
            log({ event: "outreach_cycle_failed", ...describeError(error) }),
          )
          .finally(() => {
            reaching = false;
          });
      },
      boundedInt("OUTREACH_INTERVAL_MS", 10_000, 2_000, 600_000),
    )
  : null;

const stop = () => {
  if (outreachLoop) clearInterval(outreachLoop);
  if (runSweep) clearInterval(runSweep);
  if (reconcileSweep) clearInterval(reconcileSweep);
  if (sweep) clearInterval(sweep);
  if (sourceSweep) clearInterval(sourceSweep);
  void Promise.all([
    runtime.close(),
    outbox.stop(),
    workerPool?.end(),
    agentQueue?.close(),
    discoveryQueue?.close(),
    ingestionQueue?.close(),
  ]).then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
