import { test } from "node:test";
import assert from "node:assert/strict";
import { UnrecoverableError } from "bullmq";
import { parsePayload } from "../dist/payload.js";
import { verifyLease } from "../dist/fence.js";
import {
  dueLocalOccurrence,
  dueOccurrence,
  occurrenceKey,
} from "../dist/scheduler.js";
import { isTerminal } from "../dist/runtime.js";
import {
  QUEUE_NAMES,
  queueConcurrency,
  deadLetterKey,
} from "../dist/queues.js";

const tenant = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";
const schedule = "33333333-3333-4333-8333-333333333333";
const day = 24 * 60 * 60 * 1000;
const anchor = new Date("2030-01-01T00:00:00Z");

test("seven bounded queues with fixed concurrency and a dead-letter key each", () => {
  assert.deepEqual(QUEUE_NAMES, [
    "ingestion",
    "discovery",
    "agent",
    "dispatch",
    "reconcile",
    "scheduler",
    "maintenance",
  ]);
  for (const name of QUEUE_NAMES) {
    assert.ok(queueConcurrency[name] >= 1 && queueConcurrency[name] <= 4);
    assert.equal(deadLetterKey(name), `demandda:dlq:${name}`);
  }
});

test("every job must name a valid tenant; bad payloads are unrecoverable", () => {
  assert.deepEqual(
    parsePayload("agent", { tenantId: tenant, runId: run, fenceToken: 0 }),
    { tenantId: tenant, runId: run, fenceToken: 0, occurrence: undefined },
  );
  for (const bad of [
    null,
    "x",
    {},
    { tenantId: "not-a-uuid" },
    { tenantId: tenant, runId: "nope" },
    { tenantId: tenant, fenceToken: -1 },
    { tenantId: tenant, fenceToken: 1.5 },
    { tenantId: tenant, fenceToken: "1" },
  ]) {
    assert.throws(() => parsePayload("agent", bad), UnrecoverableError);
  }
});

test("only the current fence holder may act, and only while RUNNING", async () => {
  const store = (record) => ({ currentRun: async () => record });
  const payload = { tenantId: tenant, runId: run, fenceToken: 2 };
  assert.deepEqual(
    await verifyLease(
      store({ runId: run, tenantId: tenant, fenceToken: 2, status: "RUNNING" }),
      payload,
    ),
    { owned: true },
  );
  assert.deepEqual(
    await verifyLease(
      store({ runId: run, tenantId: tenant, fenceToken: 3, status: "RUNNING" }),
      payload,
    ),
    { owned: false, reason: "FENCE_REJECTED" },
  );
  assert.deepEqual(
    await verifyLease(
      store({
        runId: run,
        tenantId: tenant,
        fenceToken: 2,
        status: "CANCELLED",
      }),
      payload,
    ),
    { owned: false, reason: "RUN_NOT_RUNNING" },
  );
  assert.deepEqual(await verifyLease(store(null), payload), {
    owned: false,
    reason: "NO_RUN",
  });
  // Jobs without a run are not fenced.
  assert.deepEqual(await verifyLease(store(null), { tenantId: tenant }), {
    owned: true,
  });
});

test("a lease lookup failure propagates instead of granting ownership", async () => {
  const failing = {
    currentRun: async () => {
      throw new Error("db down");
    },
  };
  await assert.rejects(
    verifyLease(failing, { tenantId: tenant, runId: run, fenceToken: 0 }),
    /db down/,
  );
});

test("occurrences are anchored, UTC, and deduplicated by key", () => {
  const first = dueOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchor,
    lastDispatchedAt: null,
    now: new Date(anchor.getTime()),
  });
  assert.equal(first.dispatch.at.toISOString(), "2030-01-01T00:00:00.000Z");
  assert.equal(first.dispatch.key, occurrenceKey(schedule, first.dispatch.at));
  assert.equal(first.skipped, 0);

  const notYet = dueOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchor,
    lastDispatchedAt: anchor,
    now: new Date(anchor.getTime() + day - 1),
  });
  assert.equal(notYet.dispatch, null);
});

test("misfires collapse to the latest due occurrence and report the skipped ones", () => {
  const now = new Date(anchor.getTime() + 5 * day + 3600_000);
  const result = dueOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchor,
    lastDispatchedAt: anchor,
    now,
  });
  assert.equal(result.dispatch.at.toISOString(), "2030-01-06T00:00:00.000Z");
  assert.equal(result.skipped, 4);
});

test("weekly cadence steps seven days and unknown cadence is rejected", () => {
  const now = new Date(anchor.getTime() + 7 * day);
  const result = dueOccurrence({
    scheduleId: schedule,
    cadence: "WEEKLY",
    anchor,
    lastDispatchedAt: null,
    now,
  });
  assert.equal(result.dispatch.at.toISOString(), "2030-01-08T00:00:00.000Z");
  assert.throws(
    () =>
      dueOccurrence({
        scheduleId: schedule,
        cadence: "HOURLY",
        anchor,
        lastDispatchedAt: null,
        now,
      }),
    /unsupported cadence/,
  );
});

test("local schedules keep wall time across DST and resolve gaps and folds deterministically", () => {
  const spring = dueLocalOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchorLocal: "2030-03-09T09:00",
    timeZone: "America/New_York",
    lastDispatchedAt: new Date("2030-03-09T14:00:00.000Z"),
    now: new Date("2030-03-10T14:30:00.000Z"),
  });
  assert.equal(spring.dispatch.at.toISOString(), "2030-03-10T13:00:00.000Z");
  assert.equal(spring.skipped, 0);

  const gap = dueLocalOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchorLocal: "2030-03-10T02:30",
    timeZone: "America/New_York",
    lastDispatchedAt: null,
    now: new Date("2030-03-10T08:00:00.000Z"),
  });
  assert.equal(gap.dispatch.at.toISOString(), "2030-03-10T07:00:00.000Z");

  const fold = dueLocalOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchorLocal: "2030-11-03T01:30",
    timeZone: "America/New_York",
    lastDispatchedAt: null,
    now: new Date("2030-11-03T08:00:00.000Z"),
  });
  assert.equal(fold.dispatch.at.toISOString(), "2030-11-03T05:30:00.000Z");
});

test("local schedule misfires count skipped calendar occurrences without a prior dispatch", () => {
  const result = dueLocalOccurrence({
    scheduleId: schedule,
    cadence: "DAILY",
    anchorLocal: "2030-03-09T09:00",
    timeZone: "America/New_York",
    lastDispatchedAt: null,
    now: new Date("2030-03-12T14:30:00.000Z"),
  });
  assert.equal(result.dispatch.at.toISOString(), "2030-03-12T13:00:00.000Z");
  assert.equal(result.skipped, 3);
});

test("retries are spent or unrecoverable failures are terminal", () => {
  const error = new Error("boom");
  assert.equal(
    isTerminal({ attemptsMade: 1, opts: { attempts: 5 } }, error),
    false,
  );
  assert.equal(
    isTerminal({ attemptsMade: 5, opts: { attempts: 5 } }, error),
    true,
  );
  assert.equal(
    isTerminal(
      { attemptsMade: 1, opts: { attempts: 5 } },
      new UnrecoverableError("bad"),
    ),
    true,
  );
});
