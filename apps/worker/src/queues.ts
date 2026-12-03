import { Queue, type JobsOptions } from "bullmq";

// Seven bounded queues. Each has a fixed concurrency and retry policy so one
// tenant's backlog cannot starve another queue.
export const QUEUE_NAMES = [
  "ingestion",
  "discovery",
  "agent",
  "dispatch",
  "reconcile",
  "scheduler",
  "maintenance",
] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];

export const queueConcurrency: Record<QueueName, number> = {
  ingestion: 2,
  discovery: 2,
  agent: 1,
  dispatch: 1,
  reconcile: 1,
  scheduler: 1,
  maintenance: 1,
};

export const defaultJobOptions: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 2000 },
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
};

export const deadLetterKey = (queue: QueueName) => `demandda:dlq:${queue}`;
export const deadLetterCap = 1000;

export function createQueues(connection: { host: string; port: number }) {
  return Object.fromEntries(
    QUEUE_NAMES.map((name) => [
      name,
      new Queue(name, { connection, defaultJobOptions }),
    ]),
  ) as Record<QueueName, Queue>;
}
