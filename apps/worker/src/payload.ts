import { UnrecoverableError } from "bullmq";
import type { QueueName } from "./queues.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export type JobPayload = {
  tenantId: string;
  runId?: string;
  fenceToken?: number;
  occurrence?: string;
};

// Every job carries its tenant. Malformed payloads are not retried: a retry
// cannot make them valid, so they go straight to the dead-letter list.
export function parsePayload(queue: QueueName, data: unknown): JobPayload {
  if (!data || typeof data !== "object") {
    throw new UnrecoverableError(`${queue}: payload must be an object`);
  }
  const { tenantId, runId, fenceToken, occurrence } = data as Record<
    string,
    unknown
  >;
  if (typeof tenantId !== "string" || !uuid.test(tenantId)) {
    throw new UnrecoverableError(`${queue}: tenantId is required`);
  }
  if (runId !== undefined && (typeof runId !== "string" || !uuid.test(runId))) {
    throw new UnrecoverableError(`${queue}: runId is invalid`);
  }
  if (
    fenceToken !== undefined &&
    (typeof fenceToken !== "number" ||
      !Number.isSafeInteger(fenceToken) ||
      fenceToken < 0)
  ) {
    throw new UnrecoverableError(`${queue}: fenceToken is invalid`);
  }
  if (occurrence !== undefined && typeof occurrence !== "string") {
    throw new UnrecoverableError(`${queue}: occurrence is invalid`);
  }
  return {
    tenantId,
    runId: runId as string | undefined,
    fenceToken: fenceToken as number | undefined,
    occurrence: occurrence as string | undefined,
  };
}
