import { test } from "node:test";
import assert from "node:assert/strict";
import { postgresLeaseStore } from "../dist/lease-store.js";

// Synthetic identifiers only. The store issues exactly one parameterised call to
// the guarded worker_current_run function and maps its row into a LeaseRecord.
const tenant = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";

const store = (rows) => {
  const calls = [];
  const lease = postgresLeaseStore({
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows };
    },
  });
  return { lease, calls };
};

test("reads status and fence through the guarded function with tenant and run", async () => {
  const { lease, calls } = store([{ status: "RUNNING", fence_token: "7" }]);
  const record = await lease.currentRun(tenant, run);
  assert.deepEqual(record, {
    runId: run,
    tenantId: tenant,
    fenceToken: 7,
    status: "RUNNING",
  });
  assert.equal(calls.length, 1);
  assert.match(
    calls[0].sql,
    /public\.worker_current_run\(\$1::uuid, \$2::uuid\)/,
  );
  assert.deepEqual(calls[0].params, [tenant, run]);
});

test("a run that does not exist for the tenant is null", async () => {
  const { lease } = store([]);
  assert.equal(await lease.currentRun(tenant, run), null);
});

test("an unknown status is rejected rather than trusted", async () => {
  const { lease } = store([{ status: "PWNED", fence_token: "1" }]);
  await assert.rejects(lease.currentRun(tenant, run), /unknown run status/);
});

test("a fence token that is not a safe non-negative integer string is rejected", async () => {
  for (const bad of [
    { status: "RUNNING", fence_token: 7 },
    { status: "RUNNING", fence_token: "-1" },
    { status: "RUNNING", fence_token: "9007199254740993" },
    { status: "RUNNING", fence_token: "1.5" },
  ]) {
    const { lease } = store([bad]);
    await assert.rejects(lease.currentRun(tenant, run), /invalid fence token/);
  }
});

test("a failed lookup propagates so the job fails closed", async () => {
  const lease = postgresLeaseStore({
    query: async () => {
      throw new Error("connection reset");
    },
  });
  await assert.rejects(lease.currentRun(tenant, run), /connection reset/);
});
