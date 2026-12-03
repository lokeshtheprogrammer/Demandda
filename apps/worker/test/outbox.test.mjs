import { test } from "node:test";
import assert from "node:assert/strict";
import { createNritaxAdapter } from "../dist/nritax.js";
import { runOutboxCycle } from "../dist/outbox.js";

const tenant = "11111111-1111-4111-8111-111111111111";
const auth = "44444444-4444-4444-8444-444444444444";
const outbox = "55555555-5555-4555-8555-555555555555";

const enabledEnv = {
  NRITAX_AI_ENABLED: "true",
  NRITAX_AI_BASE_URL: "https://nritax.example.invalid",
  NRITAX_AI_TOKEN: "synthetic-token",
};

// A fake database that answers the outbox statements in order.
function fakeDb(claimRows) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("engagement_claim_outbox")) return { rows: claimRows };
      if (sql.includes("FROM dispatch_authorization a")) {
        return {
          rows: [{ destination: "nritax.ai/outreach", payload: "hello" }],
        };
      }
      return { rows: [] };
    },
  };
}

const claim = [
  {
    outbox_id: outbox,
    tenant_id: tenant,
    dispatch_authorization_id: auth,
    attempts: 1,
  },
];

const options = (db, adapter) => ({
  db,
  adapter,
  worker: "w1",
  batchSize: 10,
  leaseSeconds: 60,
});

test("connector is DISABLED without the flag, base URL and token", () => {
  assert.equal(createNritaxAdapter({}).enabled, false);
  assert.equal(
    createNritaxAdapter({ ...enabledEnv, NRITAX_AI_ENABLED: "false" }).enabled,
    false,
  );
  assert.equal(
    createNritaxAdapter({ ...enabledEnv, NRITAX_AI_TOKEN: "" }).enabled,
    false,
  );
  assert.equal(createNritaxAdapter(enabledEnv).enabled, true);
});

test("a disabled connector sends nothing and claims nothing", async () => {
  const db = fakeDb(claim);
  const result = await runOutboxCycle(options(db, createNritaxAdapter({})));
  assert.deepEqual(result, { status: "DISABLED", claimed: 0 });
  assert.equal(db.calls.length, 0);
});

test("a SENT response records the provider reference", async () => {
  const db = fakeDb(claim);
  const adapter = createNritaxAdapter(enabledEnv, async () => ({
    status: 201,
    json: async () => ({ id: "ref-1" }),
  }));
  const result = await runOutboxCycle(options(db, adapter));
  assert.deepEqual(result, {
    status: "RAN",
    claimed: 1,
    sent: 1,
    failed: 0,
    unknown: 0,
  });
  const record = db.calls.at(-1);
  assert.match(record.sql, /engagement_record_outcome/);
  assert.deepEqual(record.params, ["w1", outbox, "SENT", "ref-1", null]);
});

test("a definite provider rejection is NOT_SENT, not UNKNOWN", async () => {
  const db = fakeDb(claim);
  const adapter = createNritaxAdapter(enabledEnv, async () => ({
    status: 400,
    json: async () => ({}),
  }));
  const result = await runOutboxCycle(options(db, adapter));
  assert.equal(result.failed, 1);
  assert.equal(db.calls.at(-1).params[2], "NOT_SENT");
});

test("server errors and transport failures are UNKNOWN_OUTCOME", async () => {
  const failures = [
    async () => ({ status: 503, json: async () => ({}) }),
    async () => {
      throw new Error("socket hang up");
    },
  ];
  for (const fetchImpl of failures) {
    const db = fakeDb(claim);
    const result = await runOutboxCycle(
      options(db, createNritaxAdapter(enabledEnv, fetchImpl)),
    );
    assert.equal(result.unknown, 1);
    assert.equal(db.calls.at(-1).params[2], "UNKNOWN");
  }
});

test("a 2xx response without a provider reference is UNKNOWN", async () => {
  const db = fakeDb(claim);
  const adapter = createNritaxAdapter(enabledEnv, async () => ({
    status: 200,
    json: async () => ({}),
  }));
  const result = await runOutboxCycle(options(db, adapter));
  assert.equal(result.unknown, 1);
});

test("a row whose authorization cannot be read is recorded NOT_SENT", async () => {
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("engagement_claim_outbox")) return { rows: claim };
      return { rows: [] };
    },
  };
  const adapter = createNritaxAdapter(enabledEnv, async () => {
    throw new Error("must not send");
  });
  const result = await runOutboxCycle(options(db, adapter));
  assert.equal(result.failed, 1);
  assert.equal(calls.at(-1).params[2], "NOT_SENT");
});
