import { test } from "node:test";
import assert from "node:assert/strict";
import { UnrecoverableError } from "bullmq";
import { postgresGates, prioritise } from "../dist/gates.js";
import { buildHandlers } from "../dist/handlers.js";

// Synthetic identifiers only.
const tenant = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";

const fakeDb = (result) => {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ result }] };
    },
  };
};

test("the tenant gate maps a refusal code and an allowed decision", async () => {
  const refused = postgresGates(fakeDb({ code: "DISPATCH_PAUSED" }));
  assert.deepEqual(await refused.tenant(tenant), {
    allowed: false,
    code: "DISPATCH_PAUSED",
  });
  const allowed = postgresGates(fakeDb({ data: { allowed: true } }));
  assert.deepEqual(await allowed.tenant(tenant), { allowed: true });
});

test("an unrecognised gate result fails closed instead of allowing work", async () => {
  const gates = postgresGates(fakeDb({ data: { allowed: "yes" } }));
  await assert.rejects(gates.tenant(tenant), /unrecognised decision/);
});

test("the run gate passes the tenant, run and fence to the guarded function", async () => {
  const db = fakeDb({ data: { allowed: true } });
  await postgresGates(db).run(tenant, run, 4);
  assert.match(
    db.calls[0].sql,
    /worker_run_gate\(\$1::uuid, \$2::uuid, \$3::bigint\)/,
  );
  assert.deepEqual(db.calls[0].params, [tenant, run, 4]);
});

test("an occurrence decision is parsed, refusals pass through, and bad shapes fail closed", async () => {
  const created = postgresGates(
    fakeDb({
      data: {
        created: true,
        runId: run,
        fenceToken: 0,
        occurrence: "2026-12-04T00:00:00Z",
        skipped: 0,
      },
    }),
  );
  assert.deepEqual(await created.enqueueOccurrence(tenant, run), {
    allowed: true,
    created: true,
    runId: run,
    fenceToken: 0,
    occurrence: "2026-12-04T00:00:00Z",
  });
  const refused = postgresGates(
    fakeDb({ code: "BUDGET_EXCEEDED", runId: run }),
  );
  assert.deepEqual(await refused.enqueueOccurrence(tenant, run), {
    allowed: false,
    code: "BUDGET_EXCEEDED",
    runId: run,
  });
  const malformed = postgresGates(fakeDb({ data: { created: true } }));
  await assert.rejects(
    malformed.enqueueOccurrence(tenant, run),
    /unrecognised decision/,
  );
});

test("the scheduler order is reconcile, dispatch, agent, discovery, ingestion, maintenance", () => {
  assert.deepEqual(
    prioritise([
      "maintenance",
      "ingestion",
      "dispatch",
      "reconcile",
      "agent",
      "discovery",
    ]),
    ["reconcile", "dispatch", "agent", "discovery", "ingestion", "maintenance"],
  );
  assert.deepEqual(prioritise(["scheduler"]), []);
});

const deps = (decision, runDecision = decision) => {
  const logged = [];
  let outboxRuns = 0;
  return {
    logged,
    get outboxRuns() {
      return outboxRuns;
    },
    handlers: buildHandlers({
      gates: {
        tenant: async () => decision,
        run: async () => runDecision,
      },
      runOutbox: async () => {
        outboxRuns += 1;
      },
      log: (event) => logged.push(event),
    }),
  };
};

const job = (name, payload) => ({ name, payload });

test("a refused tenant gate makes dispatch a logged no-op", async () => {
  const d = deps({ allowed: false, code: "KILL_SWITCH_ENGAGED" });
  await d.handlers.dispatch(job("dispatch", { tenantId: tenant }));
  assert.equal(d.outboxRuns, 0);
  assert.equal(d.logged[0].code, "KILL_SWITCH_ENGAGED");
});

test("an allowed tenant gate lets dispatch and reconcile run one outbox cycle", async () => {
  const d = deps({ allowed: true });
  await d.handlers.dispatch(job("dispatch", { tenantId: tenant }));
  await d.handlers.reconcile(job("reconcile", { tenantId: tenant }));
  assert.equal(d.outboxRuns, 2);
});

const agentDeps = ({ start, finish, stranded } = {}) => {
  const logged = [];
  const finished = [];
  const handlers = buildHandlers({
    gates: {
      tenant: async () => ({ allowed: true }),
      run: async () => ({ allowed: true }),
    },
    runOutbox: async () => {},
    agent: {
      start:
        start ?? (async () => ({ allowed: true, fenceToken: 1, toolCount: 0 })),
      finish:
        finish ??
        (async (t, r, fence, status, actual) => {
          finished.push({ t, r, fence, status, actual });
          return { allowed: true };
        }),
    },
    stranded,
    log: (event) => logged.push(event),
  });
  return { handlers, logged, finished };
};

test("a stale run fence is a logged no-op for agent jobs", async () => {
  const d = agentDeps({
    start: async () => ({ allowed: false, code: "FENCE_REJECTED" }),
  });
  await d.handlers.agent(
    job("agent", { tenantId: tenant, runId: run, fenceToken: 0 }),
  );
  assert.equal(d.logged[0].code, "FENCE_REJECTED");
  assert.equal(d.finished.length, 0);
});

test("a zero-tool queued run starts at its fence and succeeds with no cost", async () => {
  const d = agentDeps();
  await d.handlers.agent(
    job("agent", { tenantId: tenant, runId: run, fenceToken: 0 }),
  );
  assert.deepEqual(d.finished, [
    { t: tenant, r: run, fence: 1, status: "SUCCEEDED", actual: 0 },
  ]);
  assert.equal(d.logged[0].event, "agent_run_settled");
});

test("a run that requested tools fails closed and settles FAILED", async () => {
  const d = agentDeps({
    start: async () => ({ allowed: true, fenceToken: 1, toolCount: 2 }),
  });
  await d.handlers.agent(
    job("agent", { tenantId: tenant, runId: run, fenceToken: 0 }),
  );
  assert.equal(d.finished[0].status, "FAILED");
  assert.equal(d.logged[0].reason, "TOOL_EXECUTOR_NOT_IMPLEMENTED");
});

test("a settlement refused by the database is logged, not retried as success", async () => {
  const d = agentDeps({
    finish: async () => ({ allowed: false, code: "FENCE_REJECTED" }),
  });
  await d.handlers.agent(
    job("agent", { tenantId: tenant, runId: run, fenceToken: 0 }),
  );
  assert.equal(d.logged[0].code, "FENCE_REJECTED");
});

test("the reconciler closes each stranded run the database still confirms", async () => {
  const reconciled = [];
  const d = agentDeps({
    stranded: {
      strandedRuns: async (limit) => {
        assert.equal(limit, 25);
        return [
          { tenantId: tenant, runId: run },
          { tenantId: tenant, runId: "44444444-4444-4444-8444-444444444444" },
        ];
      },
      reconcileRun: async (t, r) => {
        reconciled.push(r);
        return r === run
          ? { allowed: true }
          : { allowed: false, code: "RUN_NOT_STALE" };
      },
    },
  });
  await d.handlers.reconcile(job("reconcile", { tenantId: tenant }));
  assert.deepEqual(reconciled, [run, "44444444-4444-4444-8444-444444444444"]);
  assert.equal(d.logged[0].event, "stranded_run_reconciled");
  assert.equal(d.logged[1].code, "RUN_NOT_STALE");
});

test("an allowed run-bearing job without an implementation fails closed as unrecoverable", async () => {
  const d = deps({ allowed: true });
  await assert.rejects(
    d.handlers.agent(
      job("agent", { tenantId: tenant, runId: run, fenceToken: 1 }),
    ),
    (error) => error instanceof UnrecoverableError,
  );
});

test("a run-bearing job without a fence token is rejected as unrecoverable", async () => {
  const d = deps({ allowed: true });
  await assert.rejects(
    d.handlers.discovery(job("discovery", { tenantId: tenant, runId: run })),
    (error) => error instanceof UnrecoverableError,
  );
});

const schedulerDeps = ({ decision, asked, enqueued, logged }) =>
  buildHandlers({
    gates: {
      tenant: async () => ({ allowed: true }),
      run: async () => ({ allowed: true }),
    },
    runOutbox: async () => {},
    dueSchedules: async (limit) => {
      asked.push(limit);
      return [
        {
          tenantId: tenant,
          scheduleId: run,
          goalId: run,
          cadence: "DAILY",
          nextRunAt: "2026-12-04T00:00:00Z",
          fenceToken: 0,
        },
      ];
    },
    enqueueOccurrence: async () => decision,
    enqueueAgent: async (jobId, data) => enqueued.push({ jobId, data }),
    log: (event) => logged.push(event),
  });

test("the scheduler enqueues each created occurrence with its run and fence", async () => {
  const asked = [];
  const enqueued = [];
  const logged = [];
  const handlers = schedulerDeps({
    decision: {
      allowed: true,
      created: true,
      runId: "33333333-3333-4333-8333-333333333333",
      fenceToken: 0,
      occurrence: "2026-12-04T00:00:00.000Z",
    },
    asked,
    enqueued,
    logged,
  });
  await handlers.scheduler(job("scheduler", { tenantId: tenant }));
  assert.deepEqual(asked, [25]);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].jobId, `schedule:${run}:2026-12-04T00:00:00.000Z`);
  assert.deepEqual(enqueued[0].data, {
    tenantId: tenant,
    targetId: run,
    runId: "33333333-3333-4333-8333-333333333333",
    fenceToken: 0,
    occurrence: "2026-12-04T00:00:00.000Z",
  });
  assert.equal(logged[0].event, "scheduler_occurrence_enqueued");
});

test("a refused occurrence, such as an exhausted budget, enqueues nothing", async () => {
  const enqueued = [];
  const logged = [];
  const handlers = schedulerDeps({
    decision: { allowed: false, code: "BUDGET_EXCEEDED", runId: run },
    asked: [],
    enqueued,
    logged,
  });
  await handlers.scheduler(job("scheduler", { tenantId: tenant }));
  assert.equal(enqueued.length, 0);
  assert.deepEqual(logged, [
    { event: "scheduler_occurrence_refused", code: "BUDGET_EXCEEDED" },
  ]);
});

test("the scheduler is an idle logged no-op without a due-schedule source", async () => {
  const d = deps({ allowed: true });
  await d.handlers.scheduler(job("scheduler", { tenantId: tenant }));
  assert.equal(d.logged[0].reason, "NO_DUE_SOURCE");
});

test("a paused tenant does not run maintenance or scheduling work", async () => {
  const d = deps({ allowed: false, code: "DISPATCH_PAUSED" });
  await d.handlers.maintenance(job("maintenance", { tenantId: tenant }));
  await d.handlers.scheduler(job("scheduler", { tenantId: tenant }));
  assert.equal(d.logged.length, 2);
  assert.ok(d.logged.every((event) => event.event === "worker_gate_refused"));
});
