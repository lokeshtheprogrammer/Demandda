import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/e2e",
  use: {
    baseURL: "http://127.0.0.1:3100",
    launchOptions: { executablePath: process.env.DEMANDDA_TEST_CHROMIUM },
  },
  webServer: [
    {
      command: "pnpm --filter @demandda/api start",
      url: "http://127.0.0.1:4100/api/v1/health",
      env: { PORT: "4100" },
    },
    {
      command: "pnpm start --hostname 127.0.0.1 --port 3100",
      url: "http://127.0.0.1:3100",
      env: {
        API_BASE_URL: "http://127.0.0.1:4100",
        NEXT_DIST_DIR: process.env.NEXT_DIST_DIR ?? ".next",
      },
    },
  ],
});
