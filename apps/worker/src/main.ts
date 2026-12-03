import { startRuntime, type Handlers } from "./runtime.js";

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

// No lease store is configured yet: runs cannot be fenced until the Postgres
// adapter lands, so a run-bearing job fails closed rather than running unfenced.
const runtime = startRuntime({
  redisUrl,
  leases: {
    currentRun: async () => {
      throw new Error("lease store not configured");
    },
  },
  handlers,
});

const stop = () => void runtime.close().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
