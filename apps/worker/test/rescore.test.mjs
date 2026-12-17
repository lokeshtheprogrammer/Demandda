import { test } from "node:test";
import assert from "node:assert/strict";
import { UnrecoverableError } from "bullmq";
import {
  enqueueDueRescores,
  postgresRescoreStore,
  rescoreJobKey,
  runRescore,
} from "../dist/rescore.js";
import { buildHandlers } from "../dist/handlers.js";

// Synthetic identifiers only.
const tenant = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";
const matchA = "33333333-3333-4333-8333-333333333331";
const matchB = "33333333-3333-4333-8333-333333333332";
const now = new Date("2026-12-10T00:00:00Z");

const context = (title = "Hotel planter tender") => ({
  signal: {
    title,
    summary: "Hotels need ceramic planters",
    observedAt: "2026-12-05T00:00:00Z",
  },
  target: {
    kind: "OFFERING",
    name: "Ceramic planter",
    category: "Plants",
    description: "Ceramic planters for hotels",
    isActive: true,
  },
  evidenceCount: 0,
  scoring: {
    version: 0,
    evidenceBps: 4500,
    freshnessBps: 2000,
    commercialBps: 3500,
  },
});

// Builds a candidate whose previous assessment equals what the shared module
// computes now, so it is unchanged unless the test says otherwise.
async function unchangedCandidate(matchId, stale = []) {
  const { assessOpportunity } =
    await import("@demandda/domain/opportunity-scoring");
  const ctx = context();
  const assessed = assessOpportunity(ctx, null, now);
  return {
    matchId,
    stale,
    capacityState: "NOT_REQUESTED",
    previous: {
      revision: 1,
      fitScore: assessed.fitScore,
      feasibilityStatus: assessed.feasibility.status,
      capacityState: "NOT_REQUESTED",
      inputs: assessed.inputs,
    },
    context: ctx,
  };
}

function fakeStore(overrides = {}) {
  const calls = [];
  const store = {
    calls,
    dueTenants: async (limit) => {
      calls.push(["dueTenants", limit]);
      return [];
    },
    claim: async (...args) => {
      calls.push(["claim", ...args]);
      return { ok: true, runId: run, fenceToken: 1, maxMatches: 50 };
    },
    candidates: async (...args) => {
      calls.push(["candidates", ...args]);
      return { ok: true, scoringVersion: 0, matches: [] };
    },
    record: async (...args) => {
      calls.push(["record", ...args]);
      return { ok: true, revision: 2 };
    },
    touch: async (...args) => {
      calls.push(["touch", ...args]);
      return { ok: true, touched: args[3].length };
    },
    finish: async (...args) => {
      calls.push(["finish", ...args]);
      return { ok: true };
    },
    ...overrides,
  };
  return store;
}

const baseOptions = (store, logs = []) => ({
  store,
  tenantId: tenant,
  trigger: "EVENT",
  worker: "worker-test",
  jobKey: "job-test",
  leaseSeconds: 120,
  now: () => now,
  log: (event) => logs.push(event),
});

test("a stale match is re-scored with its reasons, an unchanged one is only touched", async () => {
  const stale = await unchangedCandidate(matchA, ["SIGNAL_REVISED"]);
  const fresh = await unchangedCandidate(matchB);
  const store = fakeStore({
    candidates: async (...args) => {
      store.calls.push(["candidates", ...args]);
      return { ok: true, scoringVersion: 0, matches: [stale, fresh] };
    },
  });
  const summary = await runRescore(baseOptions(store));

  assert.deepEqual(summary, {
    status: "SUCCEEDED",
    examined: 2,
    rescored: 1,
    unchanged: 1,
    conflicts: 0,
    failed: 0,
  });
  const record = store.calls.find((call) => call[0] === "record");
  assert.equal(record[4], matchA);
  assert.equal(record[5].expectedRevision, 1);
  assert.deepEqual(record[5].changeReasons, ["SIGNAL_REVISED"]);
  assert.equal(record[5].scoringVersion, 0);
  assert.equal(record[5].capacityState, "NOT_REQUESTED");
  const touch = store.calls.find((call) => call[0] === "touch");
  assert.deepEqual(touch[4], [matchB]);
  const finish = store.calls.find((call) => call[0] === "finish");
  assert.deepEqual(finish.slice(1), [
    tenant,
    run,
    1,
    "SUCCEEDED",
    2,
    1,
    0,
    null,
  ]);
});

test("time-based freshness decay records a revision explained as FRESHNESS_DECAY", async () => {
  const candidate = await unchangedCandidate(matchA);
  candidate.previous = {
    ...candidate.previous,
    inputs: { ...candidate.previous.inputs, freshness: 0.5 },
  };
  const store = fakeStore({
    candidates: async () => ({
      ok: true,
      scoringVersion: 0,
      matches: [candidate],
    }),
  });
  await runRescore(baseOptions(store));
  const record = store.calls.find((call) => call[0] === "record");
  assert.deepEqual(record[5].changeReasons, ["FRESHNESS_DECAY"]);
});

test("capacity is passed to scoring and a requested window can block feasibility", async () => {
  const candidate = await unchangedCandidate(matchA, ["CAPACITY_CHANGED"]);
  candidate.capacityState = "INSUFFICIENT";
  const store = fakeStore({
    candidates: async () => ({
      ok: true,
      scoringVersion: 0,
      matches: [candidate],
    }),
  });
  await runRescore(baseOptions(store));
  const record = store.calls.find((call) => call[0] === "record");
  assert.equal(record[5].feasibilityStatus, "INFEASIBLE");
  assert.equal(record[5].fitScore, null);
  assert.equal(record[5].capacityState, "INSUFFICIENT");
});

test("a refused claim does no work and is reported as skipped", async () => {
  const logs = [];
  const store = fakeStore({
    claim: async () => ({ ok: false, code: "RUN_IN_PROGRESS" }),
  });
  const summary = await runRescore(baseOptions(store, logs));
  assert.equal(summary.status, "SKIPPED");
  assert.equal(summary.code, "RUN_IN_PROGRESS");
  assert.equal(store.calls.length, 0);
  assert.equal(logs[0].event, "rescore_claim_refused");
});

test("a member's concurrent re-score is a conflict, not a failure", async () => {
  const stale = await unchangedCandidate(matchA, ["SIGNAL_REVISED"]);
  const store = fakeStore({
    candidates: async () => ({ ok: true, scoringVersion: 0, matches: [stale] }),
    record: async () => ({ ok: false, code: "REVISION_CONFLICT" }),
  });
  const summary = await runRescore(baseOptions(store));
  assert.equal(summary.status, "SUCCEEDED");
  assert.equal(summary.conflicts, 1);
  assert.equal(summary.rescored, 0);
});

test("a single bad match makes the run PARTIAL and the rest still complete", async () => {
  const broken = await unchangedCandidate(matchA, ["SIGNAL_REVISED"]);
  broken.context = { ...broken.context, signal: null };
  const good = await unchangedCandidate(matchB, ["SIGNAL_REVISED"]);
  const store = fakeStore({
    candidates: async () => ({
      ok: true,
      scoringVersion: 0,
      matches: [broken, good],
    }),
  });
  const summary = await runRescore(baseOptions(store));
  assert.equal(summary.status, "PARTIAL");
  assert.equal(summary.failed, 1);
  assert.equal(summary.rescored, 1);
  const finish = store.calls.find((call) => call[0] === "finish");
  assert.equal(finish[4], "PARTIAL");
  assert.equal(finish[8], "MATCH_FAILURES");
});

test("a lost lease abandons the run without writing further", async () => {
  const logs = [];
  const stale = await unchangedCandidate(matchA, ["SIGNAL_REVISED"]);
  const other = await unchangedCandidate(matchB, ["SIGNAL_REVISED"]);
  let records = 0;
  const store = fakeStore({
    candidates: async () => ({
      ok: true,
      scoringVersion: 0,
      matches: [stale, other],
    }),
    record: async () => {
      records += 1;
      return { ok: false, code: "LEASE_EXPIRED" };
    },
  });
  const summary = await runRescore(baseOptions(store, logs));
  assert.equal(summary.status, "ABANDONED");
  assert.equal(summary.code, "LEASE_EXPIRED");
  assert.equal(records, 1);
  assert.equal(
    store.calls.some((call) => call[0] === "finish"),
    false,
  );
});

test("an infrastructure error closes the run as FAILED and is rethrown for retry", async () => {
  const stale = await unchangedCandidate(matchA, ["SIGNAL_REVISED"]);
  const store = fakeStore({
    candidates: async () => ({ ok: true, scoringVersion: 0, matches: [stale] }),
    record: async () => {
      throw new Error("connection reset");
    },
  });
  await assert.rejects(runRescore(baseOptions(store)), /connection reset/);
  const finish = store.calls.find((call) => call[0] === "finish");
  assert.equal(finish[4], "FAILED");
  assert.equal(finish[8], "WORKER_ERROR");
});

test("the Postgres store passes typed parameters and fails closed on odd shapes", async () => {
  const calls = [];
  const db = (result) => ({
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ result }] };
    },
  });

  const claimed = await postgresRescoreStore(
    db({
      data: { runId: run, fenceToken: 1, maxMatches: 200, recoveredFrom: null },
    }),
  ).claim(tenant, "EVENT", "w", "k", 120);
  assert.deepEqual(claimed, {
    ok: true,
    runId: run,
    fenceToken: 1,
    maxMatches: 200,
  });
  assert.match(
    calls[0].sql,
    /worker_rescore_claim\(\$1::uuid, \$2, \$3, \$4, \$5::integer\)/,
  );

  const refused = await postgresRescoreStore(
    db({ code: "RESCORE_DISABLED" }),
  ).claim(tenant, "EVENT", "w", "k", 120);
  assert.deepEqual(refused, { ok: false, code: "RESCORE_DISABLED" });

  await assert.rejects(
    postgresRescoreStore(db({ data: { runId: 7 } })).claim(
      tenant,
      "EVENT",
      "w",
      "k",
      120,
    ),
    /unrecognised/,
  );
  await assert.rejects(
    postgresRescoreStore(db({ data: { matches: "nope" } })).candidates(
      tenant,
      run,
      1,
      10,
    ),
    /unrecognised/,
  );

  const due = await postgresRescoreStore({
    query: async () => ({
      rows: [{ tenant_id: tenant, due_trigger: "SCHEDULED" }],
    }),
  }).dueTenants(10);
  assert.deepEqual(due, [{ tenantId: tenant, trigger: "SCHEDULED" }]);
});

test("due tenants are enqueued once per minute bucket with a dedupe key", async () => {
  const enqueued = [];
  const store = fakeStore({
    dueTenants: async () => [
      { tenantId: tenant, trigger: "EVENT" },
      { tenantId: tenant, trigger: "EVENT" },
    ],
  });
  const count = await enqueueDueRescores({
    store,
    limit: 25,
    now: () => now,
    enqueue: async (jobId, data) => {
      enqueued.push({ jobId, data });
    },
  });
  assert.equal(count, 2);
  assert.equal(enqueued[0].jobId, rescoreJobKey(tenant, "EVENT", now));
  assert.equal(enqueued[0].jobId, enqueued[1].jobId);
  assert.deepEqual(enqueued[0].data, {
    tenantId: tenant,
    expectedHashOrVersion: "EVENT",
  });
  assert.doesNotMatch(enqueued[0].jobId, /:/);
  assert.match(enqueued[0].jobId, /^rescore-[0-9a-f-]{36}-EVENT-\d+$/);
});

const allowGate = {
  tenant: async () => ({ allowed: true }),
  run: async () => ({ allowed: true }),
};
const baseDeps = (extra = {}) => ({
  gates: allowGate,
  runOutbox: async () => {},
  log: () => {},
  ...extra,
});

test("the discovery queue runs rescore jobs after the tenant gate", async () => {
  const seen = [];
  const handlers = buildHandlers(
    baseDeps({
      rescore: async (payload) => {
        seen.push(payload);
      },
    }),
  );
  await handlers.discovery({
    name: "rescore",
    payload: { tenantId: tenant, expectedHashOrVersion: "SCHEDULED" },
  });
  assert.deepEqual(seen, [
    { tenantId: tenant, expectedHashOrVersion: "SCHEDULED" },
  ]);

  const refused = buildHandlers(
    baseDeps({
      gates: {
        ...allowGate,
        tenant: async () => ({ allowed: false, code: "KILL_SWITCH_ENGAGED" }),
      },
      rescore: async () => {
        throw new Error("must not run");
      },
    }),
  );
  await refused.discovery({ name: "rescore", payload: { tenantId: tenant } });
});

test("rescore jobs fail closed without a worker database or with a bad trigger", async () => {
  const handlers = buildHandlers(baseDeps());
  await assert.rejects(
    handlers.discovery({ name: "rescore", payload: { tenantId: tenant } }),
    UnrecoverableError,
  );
  const configured = buildHandlers(baseDeps({ rescore: async () => {} }));
  await assert.rejects(
    configured.discovery({
      name: "rescore",
      payload: { tenantId: tenant, expectedHashOrVersion: "HOURLY" },
    }),
    UnrecoverableError,
  );
  await assert.rejects(
    configured.discovery({ name: "crawl", payload: { tenantId: tenant } }),
    UnrecoverableError,
  );
});
