import { test } from "node:test";
import assert from "node:assert/strict";
import { Redis } from "ioredis";
import { createQueues, deadLetterKey, QUEUE_NAMES } from "../dist/queues.js";
import { startRuntime } from "../dist/runtime.js";

// Runs against a real Redis when DEMANDDA_TEST_REDIS_URL is set (CI provides it).
// Without it the suite is skipped with a visible reason, never silently passed.
const redisUrl = process.env.DEMANDDA_TEST_REDIS_URL;
const skip = redisUrl ? false : "DEMANDDA_TEST_REDIS_URL not set";

const tenant = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return true;
    await wait(100);
  }
  return false;
}

test(
  "jobs run with tenant scope, fenced-out jobs do nothing, bad payloads are dead-lettered",
  { skip },
  async () => {
    const url = new URL(redisUrl);
    const connection = { host: url.hostname, port: Number(url.port || 6379) };
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queues = createQueues(connection);
    const seen = [];
    const handler = async ({ name, payload }) => {
      seen.push({ name, tenantId: payload.tenantId });
    };
    const handlers = Object.fromEntries(QUEUE_NAMES.map((q) => [q, handler]));
    // The run is at fence 2 and RUNNING; a job holding fence 1 is stale.
    const leases = {
      currentRun: async (tenantId, runId) =>
        tenantId === tenant && runId === run
          ? { runId, tenantId, fenceToken: 2, status: "RUNNING" }
          : null,
    };
    // Disposable test Redis only: clear previous runs of this suite.
    await Promise.all([
      redis.del(deadLetterKey("agent")),
      ...Object.values(queues).map((queue) =>
        queue.obliterate({ force: true }),
      ),
    ]);
    const runtime = startRuntime({ redisUrl, leases, handlers });
    try {
      await queues.ingestion.add("ingest", { tenantId: tenant });
      await queues.agent.add("step", {
        tenantId: tenant,
        runId: run,
        fenceToken: 2,
      });
      await queues.agent.add("stale", {
        tenantId: tenant,
        runId: run,
        fenceToken: 1,
      });
      await queues.agent.add("broken", { tenantId: "not-a-uuid" });

      assert.equal(
        await until(
          async () =>
            seen.some((s) => s.name === "ingest") &&
            seen.some((s) => s.name === "step"),
        ),
        true,
      );
      assert.equal(
        await until(
          async () =>
            (await redis.lrange(deadLetterKey("agent"), 0, -1)).length >= 1,
        ),
        true,
      );
      // The stale job was fenced out and the broken one never reached a handler.
      assert.equal(
        seen.some((s) => s.name === "stale" || s.name === "broken"),
        false,
      );
      const dead = (await redis.lrange(deadLetterKey("agent"), 0, -1)).map(
        (e) => JSON.parse(e),
      );
      assert.ok(
        dead.some(
          (entry) => entry.name === "broken" && /tenantId/.test(entry.error),
        ),
      );
    } finally {
      await runtime.close();
      await Promise.all(Object.values(queues).map((queue) => queue.close()));
      await redis.quit();
    }
  },
);
