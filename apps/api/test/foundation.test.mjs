import { priceMicro } from "../dist/auth/offering-routes.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../dist/app.js";
import { readAuthConfig } from "../dist/auth/config.js";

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
  assert.equal(workspace.statusCode, 401);
});

test("invalid identity configuration fails closed without exposing credentials", () => {
  const complete = {
    NODE_ENV: "production",
    OIDC_ISSUER: "https://fixture.example.invalid",
    OIDC_CLIENT_ID: "fixture",
    OIDC_CLIENT_SECRET: "fixture-only",
    EMAIL_LOOKUP_HMAC_SECRET: "fixture-email-lookup-secret",
    APP_ORIGIN: "https://app.example.invalid",
    AUTH_DATABASE_URL: "postgresql://identity:fixture@127.0.0.1/db",
  };
  assert.equal(readAuthConfig({}), null);
  assert.throws(
    () => readAuthConfig({ OIDC_CLIENT_ID: "fixture" }),
    /OIDC requires/,
  );
  assert.throws(
    () =>
      readAuthConfig({
        ...complete,
        AUTH_DATABASE_URL: "invalid postgres secret-marker",
      }),
    (error) =>
      error.message === "AUTH_DATABASE_URL must be a PostgreSQL URL" &&
      !("input" in error),
  );
  assert.throws(
    () => readAuthConfig({ ...complete, APP_ORIGIN: "http://localhost:3000" }),
    /HTTPS/,
  );
  assert.throws(
    () =>
      readAuthConfig({
        ...complete,
        OIDC_ISSUER: "http://localhost:8080",
        OIDC_ALLOW_LOCAL_HTTP: "true",
      }),
    /HTTPS/,
  );
});

test("offering prices preserve integer micro precision", () => {
  assert.equal(priceMicro("0.000001"), 1n);
  assert.equal(priceMicro("250.10"), 250100000n);
  assert.equal(priceMicro("9223372036854.775807"), 9223372036854775807n);
  for (const invalid of ["9223372036854.775808", "0.0000001", "1e2", "-1", 1]) {
    assert.equal(priceMicro(invalid), undefined);
  }
});

test("API emits HSTS when APP_ORIGIN is HTTPS and respects TRUST_PROXY", async (t) => {
  const app = await createApp({
    NODE_ENV: "production",
    OIDC_ISSUER: "https://fixture.example.invalid",
    OIDC_CLIENT_ID: "fixture",
    OIDC_CLIENT_SECRET: "fixture-only",
    EMAIL_LOOKUP_HMAC_SECRET: "fixture-email-lookup-secret",
    APP_ORIGIN: "https://app.example.invalid",
    AUTH_DATABASE_URL: "postgresql://identity:fixture@127.0.0.1:1/db",
    TRUST_PROXY: "true",
  });
  t.after(() => app.close());
  await app.init();

  const health = await app.inject({ url: "/api/v1/health" });
  assert.equal(health.statusCode, 200);
  assert.equal(
    health.headers["strict-transport-security"],
    "max-age=31536000; includeSubDomains",
  );

  const ready = await app.inject({ url: "/api/v1/ready" });
  assert.equal(ready.statusCode, 503);
  assert.equal(ready.json().code, "DATABASE_UNAVAILABLE");
});

test("background re-scoring routes fail closed without a session", async (t) => {
  const app = await createApp();
  t.after(() => app.close());
  await app.init();
  const workspace = "20000000-0000-4000-8000-000000000001";
  const match = "30000000-0000-4000-8000-000000000001";

  const status = await app.inject({
    url: `/api/v1/workspaces/${workspace}/discover/rescore`,
  });
  assert.equal(status.statusCode, 401);

  const history = await app.inject({
    url: `/api/v1/workspaces/${workspace}/discover/rescore/history/${match}`,
  });
  assert.equal(history.statusCode, 401);

  const request = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${workspace}/discover/rescore`,
    payload: { operation: "request" },
  });
  assert.equal(request.statusCode, 401);
});
