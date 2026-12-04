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

test("a stale run fence is a logged no-op for run-bearing jobs", async () => {
  const d = deps({ allowed: true }, { allowed: false, code: "FENCE_REJECTED" });
  await d.handlers.agent(
    job("agent", { tenantId: tenant, runId: run, fenceToken: 1 }),
  );
  assert.equal(d.logged[0].code, "FENCE_REJECTED");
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

test("the scheduler reports due schedules and asks for at most 25 per tick", async () => {
  const logged = [];
  const asked = [];
  const handlers = buildHandlers({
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
          goalId: run,
          cadence: "DAILY",
          nextRunAt: "2026-12-04T00:00:00Z",
          fenceToken: 1,
        },
      ];
    },
    log: (event) => logged.push(event),
  });
  await handlers.scheduler(job("scheduler", { tenantId: tenant }));
  assert.deepEqual(asked, [25]);
  assert.deepEqual(logged, [{ event: "scheduler_due_found", count: 1 }]);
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
