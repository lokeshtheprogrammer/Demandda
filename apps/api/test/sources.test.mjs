import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../dist/app.js";
import { parseNewSource } from "../dist/auth/sources-routes.js";

const base = { name: "Tax news", termsConfirmed: true };

test("a source needs confirmed terms, a public HTTPS URL and a matching category", () => {
  assert.equal(
    parseNewSource({
      ...base,
      kind: "RSS",
      category: "NEWS",
      config: { url: "https://news.example.com/rss" },
      termsConfirmed: false,
    }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "RSS",
      category: "NEWS",
      config: { url: "http://news.example.com/rss" },
    }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "RSS",
      category: "NEWS",
      config: { url: "https://127.0.0.1/rss" },
    }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "RSS",
      category: "NEWS",
      config: { url: "https://169.254.169.254/latest" },
    }),
    null,
  );
  assert.equal(
    parseNewSource({ ...base, kind: "CSV_IMPORT", category: "NEWS" }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "WEB_SCRAPE",
      category: "NEWS",
      config: { url: "https://a.example.com" },
    }),
    null,
  );

  const rss = parseNewSource({
    ...base,
    kind: "RSS",
    category: "NEWS",
    config: { url: "https://news.example.com/rss", extra: "dropped" },
  });
  assert.deepEqual(rss.config, { url: "https://news.example.com/rss" });
  assert.equal(rss.termsConfirmed, true);

  const csv = parseNewSource({
    ...base,
    kind: "CSV_IMPORT",
    category: "CRM_IMPORT",
  });
  assert.deepEqual(csv.config, {});
});

test("a licensed JSON source needs a field map and only an environment credential reference", () => {
  const ok = parseNewSource({
    ...base,
    kind: "HTTP_JSON",
    category: "MARKET_INTELLIGENCE",
    credentialRef: "MARKET_API",
    config: {
      url: "https://api.example.com/search",
      authHeader: "x-api-key",
      fields: { itemsPath: "data.hits", title: "headline", url: "link" },
    },
  });
  assert.equal(ok.credentialRef, "MARKET_API");
  assert.deepEqual(ok.config.fields, {
    itemsPath: "data.hits",
    title: "headline",
    url: "link",
  });

  assert.equal(
    parseNewSource({
      ...base,
      kind: "HTTP_JSON",
      category: "SEARCH_API",
      config: { url: "https://api.example.com" },
    }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "HTTP_JSON",
      category: "SEARCH_API",
      credentialRef: "sk-live-123",
      config: {
        url: "https://api.example.com",
        fields: { title: "t", url: "u" },
      },
    }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "RSS",
      category: "NEWS",
      credentialRef: "FEED_KEY",
      config: { url: "https://news.example.com/rss" },
    }),
    null,
  );
  assert.equal(
    parseNewSource({
      ...base,
      kind: "HTTP_JSON",
      category: "SEARCH_API",
      config: {
        url: "https://api.example.com",
        fields: { title: "t;drop", url: "u" },
      },
    }),
    null,
  );
});

test("discovery routes fail closed without a session", async (t) => {
  const app = await createApp();
  t.after(() => app.close());
  await app.init();
  const workspace = "20000000-0000-4000-8000-000000000001";
  for (const url of [
    `/api/v1/workspaces/${workspace}/sources`,
    `/api/v1/workspaces/${workspace}/sources/feed`,
  ]) {
    const response = await app.inject({ url });
    assert.equal(response.statusCode, 401);
  }
  const post = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${workspace}/sources`,
    payload: { operation: "dismiss", discoveredId: workspace },
  });
  assert.equal(post.statusCode, 401);
});

test("AI employee tool routes fail closed without a session", async (t) => {
  const app = await createApp();
  t.after(() => app.close());
  await app.init();
  const workspace = "20000000-0000-4000-8000-000000000001";
  const overview = await app.inject({
    url: `/api/v1/workspaces/${workspace}/agent`,
  });
  assert.equal(overview.statusCode, 401);
  const decide = await app.inject({
    method: "POST",
    url: `/api/v1/workspaces/${workspace}/agent`,
    payload: {
      operation: "decide",
      approvalId: workspace,
      decision: "APPROVE",
      expectedHash: "a".repeat(64),
    },
  });
  assert.equal(decide.statusCode, 401);
});

test("an AI offering draft passes the catalogue's own validation when published", async () => {
  const { executeTool } = await import("@demandda/domain/agent-tools");
  const { parseOffering } = await import("../dist/auth/offering-routes.js");
  const draft = executeTool(
    "offerings.draft",
    {
      goal: { title: "g", objective: "" },
      workspace: { name: "Acme", currency: "INR" },
      offerings: [],
      economics: null,
      opportunities: [],
      discovered: [
        {
          id: "d1",
          title: "Ceramic planter tender for hotel lobbies, Mumbai!",
          excerpt: "Bids invited",
          url: "https://t.example.gov/1",
          publishedAt: null,
          demandCategory: "TENDER",
          industry: "HOSPITALITY",
          geography: ["IN"],
          confidenceBps: 7000,
          matches: [],
        },
      ],
    },
    {},
    new Date("2026-12-10T00:00:00Z"),
  );
  const offering = draft.artifact.content.offering;
  const parsed = parseOffering({
    ...offering,
    priceMin: "",
    priceMax: "",
    minOrder: "",
  });
  assert.ok(parsed, "draft rejected by catalogue validation");
  assert.equal(parsed.currency, "INR");
});

test("outreach routes fail closed, and channel settings accept only non-secret keys", async (t) => {
  const { parseChannel, addressHint } =
    await import("../dist/auth/outreach-routes.js");
  assert.equal(
    parseChannel({
      provider: "EMAIL_SMTP",
      enabled: true,
      hourlyLimit: 5,
      dailyLimit: 10,
      settings: { password: "x" },
    }),
    null,
  );
  assert.equal(
    parseChannel({
      provider: "EMAIL_SMTP",
      enabled: true,
      hourlyLimit: 5,
      dailyLimit: 10,
      senderIdentity: "Acme <not-an-email>",
    }),
    null,
  );
  assert.equal(
    parseChannel({
      provider: "EMAIL_SMTP",
      enabled: true,
      hourlyLimit: 5,
      dailyLimit: 10,
      senderIdentity: "Acme\r\nBcc: x@y.z <a@b.co>",
    }),
    null,
  );
  assert.ok(
    parseChannel({
      provider: "WHATSAPP_CLOUD",
      enabled: true,
      hourlyLimit: 5,
      dailyLimit: 10,
      credentialRef: "ACME_WA",
      accountRef: "123456",
      settings: { templateName: "outreach_v1", templateLanguage: "en_US" },
    }),
  );
  assert.equal(addressHint("EMAIL", "ravi@example.com"), "r***@example.com");
  assert.equal(addressHint("WHATSAPP", "+919876543210"), "+919…210");

  const app = await createApp();
  t.after(() => app.close());
  await app.init();
  const workspace = "20000000-0000-4000-8000-000000000001";
  assert.equal(
    (await app.inject({ url: `/api/v1/workspaces/${workspace}/outreach` }))
      .statusCode,
    401,
  );
  const previous = process.env.UNSUBSCRIBE_SECRET;
  delete process.env.UNSUBSCRIBE_SECRET;
  assert.equal(
    (await app.inject({ url: "/api/v1/unsubscribe?t=abc" })).statusCode,
    503,
  );
  process.env.UNSUBSCRIBE_SECRET =
    "fixture-unsubscribe-secret-0123456789abcdef";
  assert.equal(
    (await app.inject({ url: "/api/v1/unsubscribe?t=abc" })).statusCode,
    400,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/unsubscribe",
        payload: { t: "abc" },
      })
    ).statusCode,
    400,
  );
  if (previous === undefined) delete process.env.UNSUBSCRIBE_SECRET;
  else process.env.UNSUBSCRIBE_SECRET = previous;
  assert.equal(
    (
      await app.inject({
        url: "/api/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1",
      })
    ).statusCode,
    403,
  );
  const webhook = await app.inject({
    method: "POST",
    url: "/api/v1/webhooks/whatsapp",
    payload: { object: "whatsapp_business_account" },
  });
  assert.equal(webhook.statusCode, 503);
});

test("a WhatsApp phone number ID binds only when the operator allow-lists it for the tenant", async () => {
  const { whatsappAccountAllowed } =
    await import("../dist/auth/outreach-routes.js");
  const tenant = "20000000-0000-4000-8000-000000000001";
  assert.equal(whatsappAccountAllowed(tenant, "123456", undefined), false);
  assert.equal(
    whatsappAccountAllowed(tenant, "123456", `${tenant}:999,${tenant}:123456`),
    true,
  );
  assert.equal(
    whatsappAccountAllowed(
      tenant,
      "123456",
      "20000000-0000-4000-8000-000000000002:123456",
    ),
    false,
  );
});

test("the email event webhook fails closed without a configured store and secret", async (t) => {
  const app = await createApp();
  t.after(() => app.close());
  await app.init();
  const previous = process.env.EMAIL_EVENTS_SECRET;
  delete process.env.EMAIL_EVENTS_SECRET;
  const body = JSON.stringify({
    events: [
      {
        id: "evt-1",
        outboxId: "77777777-7777-4777-8777-777777777777",
        event: "BOUNCED",
      },
    ],
  });
  const unconfigured = await app.inject({
    method: "POST",
    url: "/api/v1/webhooks/email-events",
    headers: { "content-type": "application/json" },
    payload: body,
  });
  assert.equal(unconfigured.statusCode, 503);
  process.env.EMAIL_EVENTS_SECRET = "short";
  const shortSecret = await app.inject({
    method: "POST",
    url: "/api/v1/webhooks/email-events",
    headers: { "content-type": "application/json" },
    payload: body,
  });
  assert.equal(shortSecret.statusCode, 503);
  if (previous === undefined) delete process.env.EMAIL_EVENTS_SECRET;
  else process.env.EMAIL_EVENTS_SECRET = previous;
});
