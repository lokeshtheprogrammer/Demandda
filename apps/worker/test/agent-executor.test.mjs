import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalPayloadHash } from "@demandda/domain/agent-tools";
import {
  executeAgentRun,
  postgresAgentToolStore,
} from "../dist/agent-executor.js";
import { buildHandlers } from "../dist/handlers.js";

// Synthetic identifiers only.
const tenant = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";
const now = new Date("2026-12-10T00:00:00Z");

const baseContext = (tools) => ({
  goal: { title: "Grow filing clients", objective: "Find NRI tax demand" },
  workspace: { name: "Acme Advisors", currency: "INR" },
  tools,
  offerings: [
    {
      id: "o1",
      name: "NRI tax filing",
      category: "tax",
      description: "",
      isActive: true,
      priceMinMicro: null,
      priceMaxMicro: null,
      currency: "INR",
    },
  ],
  economics: null,
  discovered: [],
  opportunities: [
    {
      matchId: "m1",
      signalTitle: "Hotel group needs NRI tax returns",
      targetKind: "OFFERING",
      targetId: "o1",
      targetName: "NRI tax filing",
      fitScore: 60,
      feasibility: "FEASIBLE",
      observedAt: "2026-12-08T00:00:00.000Z",
      lastDecision: null,
    },
  ],
});

const tool = (ordinal, key, enabled = true) => ({ ordinal, key, enabled });

function fakeStore(context, overrides = {}) {
  const calls = [];
  let artifactCount = 0;
  return {
    calls,
    context: async (...args) => {
      calls.push(["context", ...args]);
      return { ok: true, context };
    },
    record: async (tenantId, runId, fence, ordinal, key, result) => {
      calls.push(["record", ordinal, key, result]);
      return {
        ok: true,
        artifactId: result.artifact ? `artifact-${++artifactCount}` : null,
      };
    },
    ...overrides,
  };
}

const options = (store) => ({
  store,
  tenantId: tenant,
  runId: run,
  fenceToken: 1,
  now: () => now,
  log: () => {},
});

test("tools run in order, later tools see earlier artifacts, and external effects become approvals", async () => {
  const store = fakeStore(
    baseContext([
      tool(1, "demand.analyze"),
      tool(2, "outreach.draft"),
      tool(3, "outreach.send"),
      tool(4, "opportunities.rescore"),
    ]),
  );
  const outcome = await executeAgentRun(options(store));
  assert.deepEqual(outcome, {
    status: "SUCCEEDED",
    recorded: 4,
    awaitingApproval: 1,
  });

  const records = store.calls.filter((call) => call[0] === "record");
  assert.deepEqual(
    records.map((call) => [call[1], call[2], call[3].status]),
    [
      [1, "demand.analyze", "DONE"],
      [2, "outreach.draft", "DONE"],
      [3, "outreach.send", "AWAITING_APPROVAL"],
      [4, "opportunities.rescore", "DONE"],
    ],
  );
  const send = records[2][3];
  assert.equal(send.approval.payload.artifactId, "artifact-2");
  assert.equal(
    send.approval.payloadHash,
    approvalPayloadHash(send.approval.payload),
  );
  assert.equal(send.approval.artifactId, "artifact-2");
  assert.equal(records[3][3].effect, "REQUEST_RESCORE");
});

test("a disabled tool stops the run, which settles as FAILED", async () => {
  const store = fakeStore(
    baseContext([
      tool(1, "demand.analyze"),
      tool(2, "reports.generate", false),
    ]),
  );
  const outcome = await executeAgentRun(options(store));
  assert.equal(outcome.status, "FAILED");
  assert.equal(outcome.code, "TOOL_NOT_AUTHORIZED");
  assert.equal(store.calls.filter((call) => call[0] === "record").length, 1);
});

test("a refused record ends the run: lost fences abandon, other refusals fail", async () => {
  const fenced = fakeStore(baseContext([tool(1, "demand.analyze")]), {
    record: async () => ({ ok: false, code: "FENCE_REJECTED" }),
  });
  assert.deepEqual(await executeAgentRun(options(fenced)), {
    status: "ABANDONED",
    code: "FENCE_REJECTED",
  });

  const refused = fakeStore(baseContext([tool(1, "demand.analyze")]), {
    record: async () => ({ ok: false, code: "TOOL_NOT_AUTHORIZED" }),
  });
  assert.deepEqual(await executeAgentRun(options(refused)), {
    status: "FAILED",
    code: "TOOL_NOT_AUTHORIZED",
    recorded: 0,
  });
});

test("a context refusal abandons the run before any tool runs", async () => {
  const store = fakeStore(null, {
    context: async () => ({ ok: false, code: "RUN_NOT_RUNNING" }),
  });
  assert.deepEqual(await executeAgentRun(options(store)), {
    status: "ABANDONED",
    code: "RUN_NOT_RUNNING",
  });
});

test("the Postgres store passes typed parameters and fails closed on odd shapes", async () => {
  const calls = [];
  const db = (result) => ({
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ result }] };
    },
  });
  const ok = await postgresAgentToolStore(
    db({ data: { taskId: "t", artifactId: null, approvalId: null } }),
  ).record(tenant, run, 1, 1, "demand.analyze", { status: "DONE", output: {} });
  assert.deepEqual(ok, { ok: true, artifactId: null });
  assert.match(
    calls[0].sql,
    /worker_agent_record_task\(\$1::uuid, \$2::uuid, \$3::bigint, \$4::integer, \$5, \$6, \$7::jsonb, \$8::jsonb, \$9::jsonb, \$10::jsonb, \$11\)/,
  );
  await assert.rejects(
    postgresAgentToolStore(db({ data: { goal: null } })).context(
      tenant,
      run,
      1,
    ),
    /unrecognised/,
  );
});

const allowGate = {
  tenant: async () => ({ allowed: true }),
  run: async () => ({ allowed: true }),
};

test("the agent handler executes tool-bearing runs and settles with the outcome", async () => {
  const settled = [];
  const handlers = buildHandlers({
    gates: allowGate,
    runOutbox: async () => {},
    log: () => {},
    agent: {
      start: async () => ({ allowed: true, fenceToken: 1, toolCount: 1 }),
      finish: async (...args) => {
        settled.push(args);
        return { allowed: true };
      },
    },
    executeTools: async () => ({
      status: "SUCCEEDED",
      recorded: 1,
      awaitingApproval: 0,
    }),
  });
  await handlers.agent({
    name: "agent",
    payload: { tenantId: tenant, runId: run, fenceToken: 0 },
  });
  assert.deepEqual(settled[0], [tenant, run, 1, "SUCCEEDED", 0]);
});

test("an abandoned execution does not settle the run", async () => {
  const settled = [];
  const handlers = buildHandlers({
    gates: allowGate,
    runOutbox: async () => {},
    log: () => {},
    agent: {
      start: async () => ({ allowed: true, fenceToken: 1, toolCount: 1 }),
      finish: async (...args) => {
        settled.push(args);
        return { allowed: true };
      },
    },
    executeTools: async () => ({ status: "ABANDONED", code: "FENCE_REJECTED" }),
  });
  await handlers.agent({
    name: "agent",
    payload: { tenantId: tenant, runId: run, fenceToken: 0 },
  });
  assert.equal(settled.length, 0);
});

test("queued runs are enqueued once, keyed by run id without colons", async () => {
  const { enqueueQueuedRuns } = await import("../dist/agent-executor.js");
  const enqueued = [];
  const count = await enqueueQueuedRuns({
    queued: async () => [{ tenantId: tenant, runId: run, fenceToken: 0 }],
    limit: 10,
    enqueue: async (jobId, data) => enqueued.push({ jobId, data }),
  });
  assert.equal(count, 1);
  assert.equal(enqueued[0].jobId, `agent-run-${run}`);
  assert.doesNotMatch(enqueued[0].jobId, /:/);
  assert.deepEqual(enqueued[0].data, {
    tenantId: tenant,
    runId: run,
    fenceToken: 0,
  });
});
