import { defineConfig } from "@playwright/test";

const databaseUrl = process.env.DEMANDDA_TEST_AUTH_DATABASE_URL;
if (!databaseUrl)
  throw new Error(
    "Authenticate the browser fixture with a disposable database role",
  );

export default defineConfig({
  testDir: "./test/authenticated",
  use: {
    baseURL: "http://localhost:3110",
    launchOptions: { executablePath: process.env.DEMANDDA_TEST_CHROMIUM },
  },
  webServer: [
    {
      command: "node ../api/test/fixtures/browser-issuer.mjs",
      url: "http://127.0.0.1:4210/.well-known/openid-configuration",
    },
    {
      command: "pnpm --filter @demandda/api start",
      url: "http://127.0.0.1:4110/api/v1/health",
      env: {
        PORT: "4110",
        NODE_ENV: "test",
        APP_ORIGIN: "http://localhost:3110",
        OIDC_ALLOW_LOCAL_HTTP: "true",
        OIDC_ISSUER: "http://127.0.0.1:4210",
        OIDC_CLIENT_ID: "browser-fixture",
        OIDC_CLIENT_SECRET: "browser-fixture-only",
        EMAIL_LOOKUP_HMAC_SECRET: "browser-fixture-email-lookup-secret",
        AUTH_DATABASE_URL: databaseUrl,
      },
    },
    {
      command: "pnpm start --hostname 127.0.0.1 --port 3110",
      url: "http://127.0.0.1:3110",
      env: { API_BASE_URL: "http://127.0.0.1:4110" },
    },
  ],
});
