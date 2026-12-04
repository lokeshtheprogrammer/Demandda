import { UnrecoverableError } from "bullmq";
import type { QueueName } from "./queues.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
// Expected action hash or version: an opaque token, never free text or a secret.
const expectedToken = /^[A-Za-z0-9._:-]{1,128}$/;

// PRD §8.5: the job carries the tenant ID, an opaque task or outbox ID, and the
// expected action hash or version. The worker never trusts the tenant in the
// payload alone; it re-verifies ownership in a tenant-scoped transaction.
export type JobPayload = {
  tenantId: string;
  targetId?: string;
  runId?: string;
  fenceToken?: number;
  expectedHashOrVersion?: string;
  occurrence?: string;
};

// Every job carries its tenant. Malformed payloads are not retried: a retry
// cannot make them valid, so they go straight to the dead-letter list.
export function parsePayload(queue: QueueName, data: unknown): JobPayload {
  if (!data || typeof data !== "object") {
    throw new UnrecoverableError(`${queue}: payload must be an object`);
  }
  const {
    tenantId,
    targetId,
    runId,
    fenceToken,
    expectedHashOrVersion,
    occurrence,
  } = data as Record<string, unknown>;
  if (typeof tenantId !== "string" || !uuid.test(tenantId)) {
    throw new UnrecoverableError(`${queue}: tenantId is required`);
  }
  if (
    targetId !== undefined &&
    (typeof targetId !== "string" || !uuid.test(targetId))
  ) {
    throw new UnrecoverableError(`${queue}: targetId is invalid`);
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
  if (
    expectedHashOrVersion !== undefined &&
    (typeof expectedHashOrVersion !== "string" ||
      !expectedToken.test(expectedHashOrVersion))
  ) {
    throw new UnrecoverableError(`${queue}: expectedHashOrVersion is invalid`);
  }
  if (occurrence !== undefined && typeof occurrence !== "string") {
    throw new UnrecoverableError(`${queue}: occurrence is invalid`);
  }
  // The original four keys keep their shape; the PRD §8.5 fields appear only
  // when the producer sent them.
  const payload: JobPayload = {
    tenantId,
    runId: runId as string | undefined,
    fenceToken: fenceToken as number | undefined,
    occurrence: occurrence as string | undefined,
  };
  if (targetId !== undefined) payload.targetId = targetId as string;
  if (expectedHashOrVersion !== undefined) {
    payload.expectedHashOrVersion = expectedHashOrVersion as string;
  }
  return payload;
}
