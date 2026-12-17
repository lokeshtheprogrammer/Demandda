import {
  approvalPayloadHash,
  executeTool,
  type AgentContext,
  type Produced,
  type ToolResult,
} from "@demandda/domain/agent-tools";
import type { QueryDb, Refusal } from "./rescore.js";

// Executes a tool-bearing AI employee run. Tools run in the order the member
// requested them; each outcome is recorded through a fenced, guarded function
// that re-checks the tool is requested at that position and enabled for the
// tenant. External-effect tools only ever produce approval requests.

export type RunTool = { ordinal: number; key: string; enabled: boolean };
export type RunContext = AgentContext & { tools: RunTool[] };

export type RecordedResult = ToolResult & {
  approval?: ToolResult["approval"] & {
    payloadHash: string;
    artifactId?: string;
  };
};

export type AgentToolStore = {
  context(
    tenantId: string,
    runId: string,
    fence: number,
  ): Promise<{ ok: true; context: RunContext } | Refusal>;
  record(
    tenantId: string,
    runId: string,
    fence: number,
    ordinal: number,
    key: string,
    result: RecordedResult,
  ): Promise<{ ok: true; artifactId: string | null } | Refusal>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const unrecognised = (fn: string) =>
  new Error(`${fn}: unrecognised result from guarded function`);

export function postgresAgentToolStore(db: QueryDb): AgentToolStore {
  return {
    async context(tenantId, runId, fence) {
      const { rows } = await db.query<{ result: unknown }>(
        "SELECT public.worker_agent_context($1::uuid, $2::uuid, $3::bigint) AS result",
        [tenantId, runId, fence],
      );
      const result = rows[0]?.result;
      if (!isRecord(result)) throw unrecognised("worker_agent_context");
      if (typeof result.code === "string")
        return { ok: false, code: result.code };
      const data = result.data;
      if (
        !isRecord(data) ||
        !isRecord(data.goal) ||
        !isRecord(data.workspace) ||
        !Array.isArray(data.tools) ||
        !Array.isArray(data.offerings) ||
        !Array.isArray(data.discovered) ||
        !Array.isArray(data.opportunities)
      ) {
        throw unrecognised("worker_agent_context");
      }
      return { ok: true, context: data as unknown as RunContext };
    },
    async record(tenantId, runId, fence, ordinal, key, result) {
      const { rows } = await db.query<{ result: unknown }>(
        "SELECT public.worker_agent_record_task($1::uuid, $2::uuid, $3::bigint, $4::integer, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11) AS result",
        [
          tenantId,
          runId,
          fence,
          ordinal,
          key,
          result.status,
          JSON.stringify({ tool: key }),
          JSON.stringify(result.output),
          result.artifact ? JSON.stringify(result.artifact) : null,
          result.approval ? JSON.stringify(result.approval) : null,
          result.effect ?? null,
        ],
      );
      const body = rows[0]?.result;
      if (!isRecord(body)) throw unrecognised("worker_agent_record_task");
      if (typeof body.code === "string") return { ok: false, code: body.code };
      if (!isRecord(body.data)) throw unrecognised("worker_agent_record_task");
      const artifactId = body.data.artifactId;
      return {
        ok: true,
        artifactId: typeof artifactId === "string" ? artifactId : null,
      };
    },
  };
}

export type ExecutionOutcome =
  | { status: "SUCCEEDED"; recorded: number; awaitingApproval: number }
  | { status: "FAILED"; code: string; recorded: number }
  | { status: "ABANDONED"; code: string };

const OWNERSHIP_LOST = new Set([
  "FENCE_REJECTED",
  "RUN_NOT_RUNNING",
  "RUN_NOT_FOUND",
]);

/** Runs every requested tool once, in order, stopping at the first refusal. */
export async function executeAgentRun(options: {
  store: AgentToolStore;
  tenantId: string;
  runId: string;
  fenceToken: number;
  now: () => Date;
  log: (event: Record<string, unknown>) => void;
}): Promise<ExecutionOutcome> {
  const { store, tenantId, runId, fenceToken, log } = options;
  const loaded = await store.context(tenantId, runId, fenceToken);
  if (!loaded.ok) {
    if (OWNERSHIP_LOST.has(loaded.code))
      return { status: "ABANDONED", code: loaded.code };
    return { status: "FAILED", code: loaded.code, recorded: 0 };
  }
  const { context } = loaded;
  const now = options.now();
  const produced: Produced = {};
  let recorded = 0;
  let awaitingApproval = 0;

  for (const step of [...context.tools].sort((a, b) => a.ordinal - b.ordinal)) {
    if (!step.enabled) {
      log({
        event: "agent_tool_refused",
        runId,
        tool: step.key,
        code: "TOOL_NOT_AUTHORIZED",
      });
      return { status: "FAILED", code: "TOOL_NOT_AUTHORIZED", recorded };
    }
    const executed = executeTool(step.key, context, produced, now);
    const { approval, ...rest } = executed;
    const result: RecordedResult = approval
      ? {
          ...rest,
          approval: {
            ...approval,
            payloadHash: approvalPayloadHash(approval.payload),
            ...(typeof approval.payload.artifactId === "string"
              ? { artifactId: approval.payload.artifactId }
              : {}),
          },
        }
      : rest;
    const saved = await store.record(
      tenantId,
      runId,
      fenceToken,
      step.ordinal,
      step.key,
      result,
    );
    if (!saved.ok) {
      log({
        event: "agent_tool_record_refused",
        runId,
        tool: step.key,
        code: saved.code,
      });
      if (OWNERSHIP_LOST.has(saved.code))
        return { status: "ABANDONED", code: saved.code };
      return { status: "FAILED", code: saved.code, recorded };
    }
    recorded += 1;
    if (result.artifact && saved.artifactId) {
      produced[result.artifact.kind] = {
        artifactId: saved.artifactId,
        content: result.artifact.content,
      };
    }
    if (result.status === "AWAITING_APPROVAL") awaitingApproval += 1;
    log({
      event: "agent_tool_executed",
      runId,
      tool: step.key,
      status: result.status,
    });
    if (result.status === "FAILED") {
      return {
        status: "FAILED",
        code: String(result.output.reason ?? "TOOL_FAILED"),
        recorded,
      };
    }
  }
  return { status: "SUCCEEDED", recorded, awaitingApproval };
}

/** One agent job per queued run; the run id is the job id, so duplicates drop. */
export async function enqueueQueuedRuns(options: {
  queued: (
    limit: number,
  ) => Promise<{ tenantId: string; runId: string; fenceToken: number }[]>;
  limit: number;
  enqueue: (
    jobId: string,
    data: { tenantId: string; runId: string; fenceToken: number },
  ) => Promise<void>;
}): Promise<number> {
  const runs = await options.queued(options.limit);
  for (const run of runs) {
    await options.enqueue(`agent-run-${run.runId}`, run);
  }
  return runs.length;
}
