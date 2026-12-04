import { Pool } from "pg";
import { startRuntime, type Handlers } from "./runtime.js";
import { startOutboxRunner } from "./outbox-runner.js";
import { postgresLeaseStore } from "./lease-store.js";

// Handlers for ingestion, discovery, agent, dispatch, reconcile and maintenance
// are wired in later slices. Until then a job that reaches one fails and is
// dead-lettered after its retries, so no work is silently acknowledged.
const notYetWired = async ({ name }: { name: string }) => {
  throw new Error(`handler not wired: ${name}`);
};
const handlers: Handlers = {
  ingestion: notYetWired,
  discovery: notYetWired,
  agent: notYetWired,
  dispatch: notYetWired,
  reconcile: notYetWired,
  scheduler: notYetWired,
  maintenance: notYetWired,
};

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

// Run-bearing jobs are fenced through the engagement worker role, which reads the
// fence token from the guarded worker_current_run function. Without that database
// a run-bearing job fails closed rather than running unfenced.
const leasePool = engagementDatabaseUrl
  ? new Pool({ connectionString: engagementDatabaseUrl, max: 2 })
  : null;
const runtime = startRuntime({
  redisUrl,
  leases: leasePool
    ? postgresLeaseStore({
        query: (sql, params) => leasePool.query(sql, params),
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
  void Promise.all([runtime.close(), outbox.stop(), leasePool?.end()]).then(
    () => process.exit(0),
  );
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
