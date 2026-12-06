import { UnrecoverableError, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import {
  deadLetterCap,
  deadLetterKey,
  QUEUE_NAMES,
  queueConcurrency,
  type QueueName,
} from "./queues.js";
import { parsePayload, type JobPayload } from "./payload.js";
import { verifyLease, type LeaseStore } from "./fence.js";

export type Handler = (job: {
  name: string;
  payload: JobPayload;
}) => Promise<void>;
export type Handlers = Record<QueueName, Handler>;

export type RuntimeOptions = {
  redisUrl: string;
  leases: LeaseStore;
  handlers: Handlers;
};

export type DeadLetter = {
  jobId: string | undefined;
  name: string;
  attempts: number;
  failedAt: string;
  error: string;
  data: unknown;
};

// A job that exhausts its retries (or is unrecoverable) is written to a capped
// per-queue list. Operators inspect it with LRANGE; nothing is silently dropped.
export async function recordDeadLetter(
  redis: Redis,
  queue: QueueName,
  job: Pick<Job, "id" | "name" | "data" | "attemptsMade">,
  error: Error,
): Promise<void> {
  const entry: DeadLetter = {
    jobId: job.id,
    name: job.name,
    attempts: job.attemptsMade,
    failedAt: new Date().toISOString(),
    error: error.message.slice(0, 500),
    data: job.data,
  };
  await redis
    .multi()
    .lpush(deadLetterKey(queue), JSON.stringify(entry))
    .ltrim(deadLetterKey(queue), 0, deadLetterCap - 1)
    .exec();
}

export function isTerminal(
  job: Pick<Job, "attemptsMade" | "opts">,
  error: Error,
) {
  return (
    error instanceof UnrecoverableError ||
    job.attemptsMade >= (job.opts.attempts ?? 1)
  );
}

export function startRuntime(options: RuntimeOptions) {
  const connection = new Redis(options.redisUrl, {
    maxRetriesPerRequest: null,
  });
  const workers = QUEUE_NAMES.map((queue) => {
    const worker = new Worker(
      queue,
      async (job) => {
        const payload = parsePayload(queue, job.data);
        if (payload.runId !== undefined) {
          const lease = await verifyLease(options.leases, payload, {
            allowQueued: queue === "agent",
          });
          // A fenced-out job is a successful no-op: it must not write run state.
          if (!lease.owned) return { fenced: lease.reason };
        }
        await options.handlers[queue]({ name: job.name, payload });
        return { fenced: null };
      },
      { connection, concurrency: queueConcurrency[queue] },
    );
    worker.on("failed", (job, error) => {
      if (!job || !isTerminal(job, error)) return;
      void recordDeadLetter(connection, queue, job, error).catch(
        () => undefined,
      );
    });
    return worker;
  });
  return {
    workers,
    async close() {
      await Promise.all(workers.map((worker) => worker.close()));
      await connection.quit();
    },
  };
}
