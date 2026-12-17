import type { CapacityState, Feasibility } from "@demandda/domain/matching";
import {
  assessOpportunity,
  explainRescore,
  type ScoreInputs,
  type ScoringContext,
} from "@demandda/domain/opportunity-scoring";

// Background re-scoring. The worker re-evaluates a tenant's opportunity matches
// through guarded SQL functions, computes scores with the same shared module the
// API uses, and appends a revision only when the result moved or the basis went
// stale. Every write carries the run's fence; a lost lease stops the run.

export type RescoreTrigger = "SCHEDULED" | "EVENT";
export const rescoreTriggers: readonly RescoreTrigger[] = [
  "SCHEDULED",
  "EVENT",
];

export type Refusal = { ok: false; code: string };

export type Claim = {
  ok: true;
  runId: string;
  fenceToken: number;
  maxMatches: number;
};

export type Candidate = {
  matchId: string;
  stale: string[];
  capacityState: CapacityState;
  previous: {
    revision: number;
    fitScore: number | null;
    feasibilityStatus: Feasibility;
    capacityState: CapacityState;
    inputs: Partial<ScoreInputs>;
  };
  context: ScoringContext;
};

export type RescorePayload = {
  scoringVersion: number;
  expectedRevision: number;
  fitScore: number | null;
  feasibilityStatus: Feasibility;
  capacityState: CapacityState;
  reasons: string[];
  requirements: unknown[];
  inputs: ScoreInputs;
  changeReasons: string[];
};

export type RunStatus = "SUCCEEDED" | "PARTIAL" | "FAILED";

export type RescoreStore = {
  dueTenants(
    limit: number,
  ): Promise<{ tenantId: string; trigger: RescoreTrigger }[]>;
  claim(
    tenantId: string,
    trigger: RescoreTrigger,
    worker: string,
    jobKey: string,
    leaseSeconds: number,
  ): Promise<Claim | Refusal>;
  candidates(
    tenantId: string,
    runId: string,
    fence: number,
    limit: number,
  ): Promise<
    { ok: true; scoringVersion: number; matches: Candidate[] } | Refusal
  >;
  record(
    tenantId: string,
    runId: string,
    fence: number,
    matchId: string,
    payload: RescorePayload,
  ): Promise<{ ok: true; revision: number } | Refusal>;
  touch(
    tenantId: string,
    runId: string,
    fence: number,
    matchIds: string[],
  ): Promise<{ ok: true; touched: number } | Refusal>;
  finish(
    tenantId: string,
    runId: string,
    fence: number,
    status: RunStatus,
    examined: number,
    rescored: number,
    failed: number,
    errorCode: string | null,
  ): Promise<{ ok: true } | Refusal>;
};

export type QueryDb = {
  query<T>(sql: string, params: unknown[]): Promise<{ rows: T[] }>;
};

type Result = { code?: unknown; data?: unknown };

const unrecognised = (fn: string) =>
  new Error(`${fn}: unrecognised result from guarded function`);

function refusal(result: Result): Refusal | null {
  return typeof result.code === "string"
    ? { ok: false, code: result.code }
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function callJson(
  db: QueryDb,
  fn: string,
  sql: string,
  params: unknown[],
): Promise<Result> {
  const { rows } = await db.query<{ result: unknown }>(sql, params);
  const result = rows[0]?.result;
  if (!isRecord(result)) throw unrecognised(fn);
  return result;
}

/** Wraps the guarded worker functions. Any shape it does not expect fails closed. */
export function postgresRescoreStore(db: QueryDb): RescoreStore {
  return {
    async dueTenants(limit) {
      const { rows } = await db.query<{
        tenant_id: string;
        due_trigger: string;
      }>(
        "SELECT due_tenant_id::text AS tenant_id, due_trigger FROM public.worker_rescore_due_tenants($1::integer)",
        [limit],
      );
      return rows.map((row) => {
        if (!rescoreTriggers.includes(row.due_trigger as RescoreTrigger)) {
          throw unrecognised("worker_rescore_due_tenants");
        }
        return {
          tenantId: row.tenant_id,
          trigger: row.due_trigger as RescoreTrigger,
        };
      });
    },

    async claim(tenantId, trigger, worker, jobKey, leaseSeconds) {
      const fn = "worker_rescore_claim";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_rescore_claim($1::uuid, $2, $3, $4, $5::integer) AS result",
        [tenantId, trigger, worker, jobKey, leaseSeconds],
      );
      const refused = refusal(result);
      if (refused) return refused;
      const data = result.data;
      if (
        !isRecord(data) ||
        typeof data.runId !== "string" ||
        typeof data.fenceToken !== "number" ||
        typeof data.maxMatches !== "number"
      ) {
        throw unrecognised(fn);
      }
      return {
        ok: true,
        runId: data.runId,
        fenceToken: data.fenceToken,
        maxMatches: data.maxMatches,
      };
    },

    async candidates(tenantId, runId, fence, limit) {
      const fn = "worker_rescore_candidates";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_rescore_candidates($1::uuid, $2::uuid, $3::bigint, $4::integer) AS result",
        [tenantId, runId, fence, limit],
      );
      const refused = refusal(result);
      if (refused) return refused;
      const data = result.data;
      if (
        !isRecord(data) ||
        typeof data.scoringVersion !== "number" ||
        !Array.isArray(data.matches)
      ) {
        throw unrecognised(fn);
      }
      return {
        ok: true,
        scoringVersion: data.scoringVersion,
        matches: data.matches as Candidate[],
      };
    },

    async record(tenantId, runId, fence, matchId, payload) {
      const fn = "worker_rescore_record";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_rescore_record($1::uuid, $2::uuid, $3::bigint, $4::uuid, $5::jsonb) AS result",
        [tenantId, runId, fence, matchId, JSON.stringify(payload)],
      );
      const refused = refusal(result);
      if (refused) return refused;
      if (!isRecord(result.data) || typeof result.data.revision !== "number") {
        throw unrecognised(fn);
      }
      return { ok: true, revision: result.data.revision };
    },

    async touch(tenantId, runId, fence, matchIds) {
      const fn = "worker_rescore_touch";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_rescore_touch($1::uuid, $2::uuid, $3::bigint, $4::uuid[]) AS result",
        [tenantId, runId, fence, matchIds],
      );
      const refused = refusal(result);
      if (refused) return refused;
      if (!isRecord(result.data) || typeof result.data.touched !== "number") {
        throw unrecognised(fn);
      }
      return { ok: true, touched: result.data.touched };
    },

    async finish(
      tenantId,
      runId,
      fence,
      status,
      examined,
      rescored,
      failed,
      errorCode,
    ) {
      const fn = "worker_rescore_finish";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_rescore_finish($1::uuid, $2::uuid, $3::bigint, $4, $5::integer, $6::integer, $7::integer, $8) AS result",
        [tenantId, runId, fence, status, examined, rescored, failed, errorCode],
      );
      const refused = refusal(result);
      if (refused) return refused;
      if (!isRecord(result.data)) throw unrecognised(fn);
      return { ok: true };
    },
  };
}

export type RescoreSummary =
  | {
      status: RunStatus;
      examined: number;
      rescored: number;
      unchanged: number;
      conflicts: number;
      failed: number;
    }
  | { status: "SKIPPED" | "ABANDONED"; code: string };

export type RunRescoreOptions = {
  store: RescoreStore;
  tenantId: string;
  trigger: RescoreTrigger;
  worker: string;
  jobKey: string;
  leaseSeconds: number;
  now: () => Date;
  log: (event: Record<string, unknown>) => void;
};

// Refusals that mean this worker no longer owns the run. Nothing more may be
// written; the next claim recovers the run once its lease lapses.
const OWNERSHIP_LOST = new Set([
  "LEASE_EXPIRED",
  "FENCE_REJECTED",
  "RUN_NOT_RUNNING",
  "RUN_NOT_FOUND",
]);
const TOUCH_BATCH = 500;

class OwnershipLost extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function evaluate(candidate: Candidate, scoringVersion: number, now: Date) {
  const capacity =
    candidate.capacityState === "NOT_REQUESTED"
      ? null
      : candidate.capacityState;
  const assessed = assessOpportunity(candidate.context, capacity, now);
  const next = {
    fitScore: assessed.fitScore,
    feasibilityStatus: assessed.feasibility.status,
    capacityState: candidate.capacityState,
    inputs: assessed.inputs,
  };
  const outcome = explainRescore(candidate.previous, next, candidate.stale);
  const payload: RescorePayload = {
    scoringVersion,
    expectedRevision: candidate.previous.revision,
    fitScore: assessed.fitScore,
    feasibilityStatus: assessed.feasibility.status,
    capacityState: candidate.capacityState,
    reasons: assessed.feasibility.reasons,
    requirements: assessed.requirements,
    inputs: assessed.inputs,
    changeReasons: outcome.reasons,
  };
  return { changed: outcome.changed, payload };
}

/** Runs one tenant's background re-score from claim to finish. */
export async function runRescore(
  options: RunRescoreOptions,
): Promise<RescoreSummary> {
  const { store, tenantId, log } = options;
  const claim = await store.claim(
    tenantId,
    options.trigger,
    options.worker,
    options.jobKey,
    options.leaseSeconds,
  );
  if (!claim.ok) {
    log({ event: "rescore_claim_refused", code: claim.code });
    return { status: "SKIPPED", code: claim.code };
  }
  const { runId, fenceToken } = claim;
  const counts = {
    examined: 0,
    rescored: 0,
    unchanged: 0,
    conflicts: 0,
    failed: 0,
  };

  try {
    const listed = await store.candidates(
      tenantId,
      runId,
      fenceToken,
      claim.maxMatches,
    );
    if (!listed.ok) throw new OwnershipLost(listed.code);

    const unchanged: string[] = [];
    const now = options.now();
    for (const candidate of listed.matches) {
      counts.examined += 1;
      let evaluated: ReturnType<typeof evaluate>;
      try {
        evaluated = evaluate(candidate, listed.scoringVersion, now);
      } catch (error) {
        counts.failed += 1;
        log({
          event: "rescore_match_failed",
          runId,
          matchId: candidate.matchId,
          error: error instanceof Error ? error.name : "UnknownError",
        });
        continue;
      }
      if (!evaluated.changed) {
        unchanged.push(candidate.matchId);
        continue;
      }
      const recorded = await store.record(
        tenantId,
        runId,
        fenceToken,
        candidate.matchId,
        evaluated.payload,
      );
      if (recorded.ok) {
        counts.rescored += 1;
      } else if (OWNERSHIP_LOST.has(recorded.code)) {
        throw new OwnershipLost(recorded.code);
      } else if (
        recorded.code === "REVISION_CONFLICT" ||
        recorded.code === "SCORING_CONFIG_STALE"
      ) {
        // A member re-scored or changed weights meanwhile; the next run picks it up.
        counts.conflicts += 1;
      } else {
        counts.failed += 1;
        log({
          event: "rescore_match_refused",
          runId,
          matchId: candidate.matchId,
          code: recorded.code,
        });
      }
    }

    for (let start = 0; start < unchanged.length; start += TOUCH_BATCH) {
      const touched = await store.touch(
        tenantId,
        runId,
        fenceToken,
        unchanged.slice(start, start + TOUCH_BATCH),
      );
      if (!touched.ok) throw new OwnershipLost(touched.code);
    }
    counts.unchanged = unchanged.length;

    const status: RunStatus =
      counts.failed === 0
        ? "SUCCEEDED"
        : counts.failed < counts.examined
          ? "PARTIAL"
          : "FAILED";
    const finished = await store.finish(
      tenantId,
      runId,
      fenceToken,
      status,
      counts.examined,
      counts.rescored,
      counts.failed,
      counts.failed > 0 ? "MATCH_FAILURES" : null,
    );
    if (!finished.ok) throw new OwnershipLost(finished.code);
    log({ event: "rescore_run_finished", runId, status, ...counts });
    return { status, ...counts };
  } catch (error) {
    if (error instanceof OwnershipLost) {
      log({ event: "rescore_run_abandoned", runId, code: error.code });
      return { status: "ABANDONED", code: error.code };
    }
    // Infrastructure failure: close the run so its history is honest, then let
    // the queue retry. If closing also fails, the lease lapses and the next
    // claim recovers the run.
    await store
      .finish(
        tenantId,
        runId,
        fenceToken,
        "FAILED",
        counts.examined,
        counts.rescored,
        counts.failed,
        "WORKER_ERROR",
      )
      .catch(() => undefined);
    log({ event: "rescore_run_failed", runId, error: "WORKER_ERROR" });
    throw error;
  }
}

const BUCKET_MS = 60_000;

/**
 * One job per tenant and trigger per minute; BullMQ drops duplicates by id.
 * BullMQ rejects custom ids containing ":", so parts are joined with "-".
 */
export function rescoreJobKey(
  tenantId: string,
  trigger: RescoreTrigger,
  now: Date,
) {
  return `rescore-${tenantId}-${trigger}-${Math.floor(now.getTime() / BUCKET_MS)}`;
}

export async function enqueueDueRescores(options: {
  store: Pick<RescoreStore, "dueTenants">;
  limit: number;
  now: () => Date;
  enqueue: (
    jobId: string,
    data: { tenantId: string; expectedHashOrVersion: RescoreTrigger },
  ) => Promise<void>;
}): Promise<number> {
  const due = await options.store.dueTenants(options.limit);
  const now = options.now();
  for (const { tenantId, trigger } of due) {
    await options.enqueue(rescoreJobKey(tenantId, trigger, now), {
      tenantId,
      expectedHashOrVersion: trigger,
    });
  }
  return due.length;
}
