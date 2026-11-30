import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../dist/app.js";

test("foundation API reports liveness and keeps workspace readiness disabled", async (t) => {
  const app = await createApp();
  t.after(() => app.close());
  await app.init();

  const health = await app.inject({
    url: "/api/v1/health",
    headers: { "x-request-id": "client-supplied" },
  });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: "ok", service: "demandda-api" });
  assert.match(health.headers["x-request-id"], /^[0-9a-f-]{36}$/i);
  assert.equal(health.headers["cache-control"], "no-store");

  const ready = await app.inject({ url: "/api/v1/ready" });
  assert.equal(ready.statusCode, 503);
  assert.match(ready.headers["content-type"], /^application\/problem\+json/);
  assert.equal(ready.json().code, "WORKSPACE_NOT_CONFIGURED");
  assert.equal(ready.json().requestId, ready.headers["x-request-id"]);

  const auth = await app.inject({ url: "/api/v1/auth/status" });
  assert.equal(auth.statusCode, 200);
  assert.deepEqual(auth.json(), { signInAvailable: false });

  const workspace = await app.inject({ url: "/api/v1/workspaces" });
  assert.equal(workspace.statusCode, 404);
});
