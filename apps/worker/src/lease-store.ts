import type { LeaseRecord, LeaseStore, RunStatus } from "./fence.js";

// The worker's only query surface: a single parameterised call to the guarded
// worker_current_run function. Tenant scoping happens inside the function.
export type LeaseQuery = {
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
};

const runStatuses: ReadonlySet<string> = new Set<RunStatus>([
  "QUEUED",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "BUDGET_EXCEEDED",
]);

// Reads the authoritative fence token for a run through the engagement worker role.
// A missing run returns null, and a read failure propagates so the job fails
// closed rather than running unfenced.
export function postgresLeaseStore(db: LeaseQuery): LeaseStore {
  return {
    async currentRun(tenantId, runId): Promise<LeaseRecord | null> {
      const { rows } = await db.query(
        "SELECT status, fence_token::text AS fence_token FROM public.worker_current_run($1::uuid, $2::uuid)",
        [tenantId, runId],
      );
      const row = rows[0] as
        { status: unknown; fence_token: unknown } | undefined;
      if (!row) return null;
      if (typeof row.status !== "string" || !runStatuses.has(row.status)) {
        throw new Error("lease lookup returned an unknown run status");
      }
      const fenceToken = Number(row.fence_token);
      if (
        typeof row.fence_token !== "string" ||
        !Number.isSafeInteger(fenceToken) ||
        fenceToken < 0
      ) {
        throw new Error("lease lookup returned an invalid fence token");
      }
      return {
        runId,
        tenantId,
        fenceToken,
        status: row.status as RunStatus,
      };
    },
  };
}
