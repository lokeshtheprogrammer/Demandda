import { test } from "node:test";
import assert from "node:assert/strict";
import { UnrecoverableError } from "bullmq";
import {
  SourceError,
  buildSourceRequest,
  enqueueDueSources,
  pollSource,
  postgresSourceStore,
} from "../dist/sources.js";
import { buildHandlers } from "../dist/handlers.js";

// Synthetic identifiers only.
const tenant = "11111111-1111-4111-8111-111111111111";
const source = "44444444-4444-4444-8444-444444444444";
const run = "55555555-5555-4555-8555-555555555555";
const now = new Date("2026-12-10T00:00:00Z");

const twin = {
  targets: [
    {
      kind: "OFFERING",
      id: "66666666-6666-4666-8666-666666666666",
      name: "NRI tax filing",
      category: "tax",
      description: "Capital gains and NRI tax returns",
      isActive: true,
      evidenceCount: 1,
    },
  ],
  scoring: { evidenceBps: 4500, freshnessBps: 2000, commercialBps: 3500 },
};

const rss = `<rss><channel>
  <item><title>NRI tax returns demand rises in Dubai</title><link>https://news.example.com/1</link>
    <guid>n-1</guid><pubDate>Tue, 08 Dec 2026 00:00:00 GMT</pubDate>
    <description>Advisers report a surge in capital gains filing. Call +91 98765 43210.</description></item>
  <item><title>Second story</title><link>https://news.example.com/2</link></item>
  <item><title>Bad link</title><link>ftp://news.example.com/3</link></item>
</channel></rss>`;

function claimFor(kind, config, extra = {}) {
  return {
    ok: true,
    runId: run,
    fenceToken: 1,
    source: {
      id: source,
      kind,
      category: kind === "PROCUREMENT_OCDS" ? "PUBLIC_PROCUREMENT" : "NEWS",
      name: "Fixture",
      config,
      credentialRef: null,
      maxItems: 50,
      ...extra,
    },
    twin,
  };
}

function fakeStore(claim, overrides = {}) {
  const calls = [];
  return {
    calls,
    due: async () => [],
    claim: async (...args) => {
      calls.push(["claim", ...args]);
      return claim;
    },
    store: async (...args) => {
      calls.push(["store", ...args]);
      return { ok: true, stored: args[3].length, duplicates: 0 };
    },
    finish: async (...args) => {
      calls.push(["finish", ...args]);
      return { ok: true };
    },
    ...overrides,
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    const route = routes(url);
    if (route instanceof Error) throw route;
    return {
      status: 200,
      finalUrl: url,
      contentType: route.contentType ?? "application/xml",
      body: Buffer.from(route.body ?? ""),
    };
  };
  fetch.calls = calls;
  return fetch;
}

const options = (store, fetch, extra = {}) => ({
  store,
  tenantId: tenant,
  sourceId: source,
  worker: "worker-test",
  leaseSeconds: 120,
  now: () => now,
  fetch,
  env: {},
  log: () => {},
  ...extra,
});

test("an RSS poll stores classified, matched, scrubbed items and skips unusable ones", async () => {
  const store = fakeStore(
    claimFor("RSS", { url: "https://news.example.com/rss" }),
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? { body: "User-agent: *\nAllow: /\n", contentType: "text/plain" }
      : { body: rss },
  );
  const summary = await pollSource(options(store, fetch));

  assert.deepEqual(summary, {
    status: "SUCCEEDED",
    fetched: 3,
    stored: 2,
    duplicates: 0,
    skipped: 1,
  });
  const stored = store.calls.find((call) => call[0] === "store")[4];
  assert.equal(stored.length, 2);
  const first = stored[0];
  assert.match(first.dedupeKey, /^[0-9a-f]{64}$/);
  assert.equal(first.url, "https://news.example.com/1");
  assert.equal(first.industry, "FINANCE_TAX");
  assert.deepEqual(first.geography, ["AE"]);
  assert.equal(first.demandCategory, "DEMAND_TREND");
  assert.doesNotMatch(first.excerpt, /98765/);
  assert.equal(first.matches[0].name, "NRI tax filing");
  assert.equal(Object.hasOwn(first.matches[0], "inputs"), false);
  const finish = store.calls.find((call) => call[0] === "finish");
  assert.deepEqual(finish.slice(1), [
    tenant,
    run,
    1,
    "SUCCEEDED",
    3,
    2,
    0,
    1,
    null,
  ]);
});

test("robots.txt disallowing the feed fails the poll without fetching it", async () => {
  const store = fakeStore(
    claimFor("RSS", { url: "https://news.example.com/private/rss" }),
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? {
          body: "User-agent: *\nDisallow: /private\n",
          contentType: "text/plain",
        }
      : { body: rss },
  );
  const summary = await pollSource(options(store, fetch));
  assert.equal(summary.status, "FAILED");
  assert.equal(summary.code, "ROBOTS_DISALLOWED");
  assert.equal(fetch.calls.length, 1);
  const finish = store.calls.find((call) => call[0] === "finish");
  assert.equal(finish[4], "FAILED");
  assert.equal(finish[9], "ROBOTS_DISALLOWED");
});

test("a missing robots.txt allows the fetch", async () => {
  const store = fakeStore(
    claimFor("RSS", { url: "https://news.example.com/rss" }),
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt") ? new Error("HTTP_ERROR 404") : { body: rss },
  );
  const summary = await pollSource(options(store, fetch));
  assert.equal(summary.status, "SUCCEEDED");
});

test("a fetch failure is recorded with its code and the poll is not retried", async () => {
  const store = fakeStore(
    claimFor("RSS", { url: "https://news.example.com/rss" }),
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? { body: "", contentType: "text/plain" }
      : Object.assign(new Error("boom"), { code: "TIMEOUT" }),
  );
  const summary = await pollSource(options(store, fetch));
  assert.deepEqual(summary, { status: "FAILED", code: "FETCH_TIMEOUT" });
});

test("a licensed JSON provider gets its credential from the worker environment", () => {
  const request = buildSourceRequest(
    {
      kind: "HTTP_JSON",
      config: {
        url: "https://api.example.com/search?q=nri",
        authHeader: "x-api-key",
        fields: { itemsPath: "hits", title: "t", url: "u" },
      },
      credentialRef: "MARKET_API",
      maxItems: 20,
    },
    {
      SOURCE_CREDENTIAL_MARKET_API: JSON.stringify({
        tenantIds: [tenant],
        allowedHosts: ["api.example.com"],
        apiKey: "fixture-only",
      }),
    },
    tenant,
  );
  assert.equal(request.url, "https://api.example.com/search?q=nri");
  assert.deepEqual(request.headers, { "x-api-key": "fixture-only" });
  assert.equal(request.checkRobots, false);

  assert.throws(
    () =>
      buildSourceRequest(
        {
          kind: "HTTP_JSON",
          config: { url: "https://api.example.com" },
          credentialRef: "MISSING",
          maxItems: 20,
        },
        {},
        tenant,
      ),
    (error) =>
      error instanceof SourceError && error.code === "CREDENTIAL_MISSING",
  );
});

test("a CKAN portal is queried through package_search with the row limit", () => {
  const request = buildSourceRequest(
    {
      kind: "OPEN_DATA_CKAN",
      config: { url: "https://data.example.gov/", query: "tax returns" },
      credentialRef: null,
      maxItems: 25,
    },
    {},
    tenant,
  );
  assert.equal(
    request.url,
    "https://data.example.gov/api/3/action/package_search?q=tax+returns&rows=25&sort=metadata_modified+desc",
  );
  assert.equal(request.checkRobots, true);
});

test("an OCDS poll parses releases into procurement items", async () => {
  const store = fakeStore(
    claimFor("PROCUREMENT_OCDS", {
      url: "https://tenders.example.gov/releases.json",
    }),
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? { body: "", contentType: "text/plain" }
      : {
          contentType: "application/json",
          body: JSON.stringify({
            releases: [
              {
                ocid: "ocds-1",
                date: "2026-12-05T00:00:00Z",
                buyer: { name: "Revenue Department" },
                tender: {
                  title: "NRI tax return filing services tender",
                  description: "Bids invited",
                },
              },
            ],
          }),
        },
  );
  const summary = await pollSource(options(store, fetch));
  assert.equal(summary.stored, 1);
  const [item] = store.calls.find((call) => call[0] === "store")[4];
  assert.equal(item.demandCategory, "TENDER");
});

test("malformed JSON fails the poll as PARSE_FAILED", async () => {
  const store = fakeStore(
    claimFor("PROCUREMENT_OCDS", { url: "https://tenders.example.gov/r" }),
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? { body: "", contentType: "text/plain" }
      : { body: "{not json", contentType: "application/json" },
  );
  const summary = await pollSource(options(store, fetch));
  assert.deepEqual(summary, { status: "FAILED", code: "PARSE_FAILED" });
});

test("a refused claim does nothing; a lost fence abandons without finishing", async () => {
  const refused = fakeStore({ ok: false, code: "POLL_IN_PROGRESS" });
  const skipped = await pollSource(
    options(
      refused,
      fakeFetch(() => ({ body: "" })),
    ),
  );
  assert.deepEqual(skipped, { status: "SKIPPED", code: "POLL_IN_PROGRESS" });

  const store = fakeStore(
    claimFor("RSS", { url: "https://news.example.com/rss" }),
    {
      store: async () => ({ ok: false, code: "LEASE_EXPIRED" }),
    },
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? { body: "", contentType: "text/plain" }
      : { body: rss },
  );
  const abandoned = await pollSource(options(store, fetch));
  assert.deepEqual(abandoned, { status: "ABANDONED", code: "LEASE_EXPIRED" });
  assert.equal(
    store.calls.some((call) => call[0] === "finish"),
    false,
  );
});

test("a database error during storage closes the poll and is rethrown for retry", async () => {
  const store = fakeStore(
    claimFor("RSS", { url: "https://news.example.com/rss" }),
    {
      store: async () => {
        throw new Error("connection reset");
      },
    },
  );
  const fetch = fakeFetch((url) =>
    url.endsWith("/robots.txt")
      ? { body: "", contentType: "text/plain" }
      : { body: rss },
  );
  await assert.rejects(pollSource(options(store, fetch)), /connection reset/);
});

test("the Postgres source store passes typed parameters and fails closed", async () => {
  const calls = [];
  const db = (result) => ({
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ result }] };
    },
  });
  const claim = await postgresSourceStore(
    db({
      data: {
        runId: run,
        fenceToken: 1,
        source: {
          id: source,
          kind: "RSS",
          category: "NEWS",
          name: "n",
          config: {},
          credentialRef: null,
          maxItems: 5,
        },
        twin,
      },
    }),
  ).claim(tenant, source, "w", 60);
  assert.equal(claim.ok, true);
  assert.match(
    calls[0].sql,
    /worker_source_claim\(\$1::uuid, \$2::uuid, \$3, \$4::integer\)/,
  );
  await assert.rejects(
    postgresSourceStore(db({ data: { runId: run } })).claim(
      tenant,
      source,
      "w",
      60,
    ),
    /unrecognised/,
  );
  const due = await postgresSourceStore({
    query: async () => ({ rows: [{ tenant_id: tenant, source_id: source }] }),
  }).due(5);
  assert.deepEqual(due, [{ tenantId: tenant, sourceId: source }]);
});

test("due sources are enqueued once per bucket as ingestion jobs", async () => {
  const enqueued = [];
  await enqueueDueSources({
    store: { due: async () => [{ tenantId: tenant, sourceId: source }] },
    limit: 10,
    now: () => now,
    enqueue: async (jobId, data) => enqueued.push({ jobId, data }),
  });
  assert.deepEqual(enqueued[0].data, { tenantId: tenant, targetId: source });
  assert.match(enqueued[0].jobId, /^poll-[0-9a-f-]{36}-\d+$/);
});

const allowGate = {
  tenant: async () => ({ allowed: true }),
  run: async () => ({ allowed: true }),
};

test("the ingestion queue runs poll_source jobs after the tenant gate, failing closed otherwise", async () => {
  const seen = [];
  const handlers = buildHandlers({
    gates: allowGate,
    runOutbox: async () => {},
    log: () => {},
    pollSource: async (payload) => seen.push(payload),
  });
  await handlers.ingestion({
    name: "poll_source",
    payload: { tenantId: tenant, targetId: source },
  });
  assert.deepEqual(seen, [{ tenantId: tenant, targetId: source }]);
  await assert.rejects(
    handlers.ingestion({ name: "poll_source", payload: { tenantId: tenant } }),
    UnrecoverableError,
  );
  const unconfigured = buildHandlers({
    gates: allowGate,
    runOutbox: async () => {},
    log: () => {},
  });
  await assert.rejects(
    unconfigured.ingestion({
      name: "poll_source",
      payload: { tenantId: tenant, targetId: source },
    }),
    UnrecoverableError,
  );
});

test("a licensed key is refused for another tenant or an unlisted host", () => {
  const credential = JSON.stringify({
    tenantIds: [tenant],
    allowedHosts: ["api.example.com"],
    apiKey: "fixture-only",
  });
  const source = (url) => ({
    kind: "HTTP_JSON",
    config: { url, fields: { title: "t", url: "u" } },
    credentialRef: "MARKET_API",
    maxItems: 5,
  });
  const env = { SOURCE_CREDENTIAL_MARKET_API: credential };
  assert.throws(
    () =>
      buildSourceRequest(
        source("https://api.example.com/x"),
        env,
        "99999999-9999-4999-8999-999999999999",
      ),
    (e) => e instanceof SourceError && e.code === "CREDENTIAL_NOT_BOUND",
  );
  assert.throws(
    () => buildSourceRequest(source("https://attacker.example/x"), env, tenant),
    (e) => e instanceof SourceError && e.code === "CREDENTIAL_HOST_NOT_ALLOWED",
  );
  assert.throws(
    () =>
      buildSourceRequest(
        source("https://api.example.com/x"),
        { SOURCE_CREDENTIAL_MARKET_API: "plain-key" },
        tenant,
      ),
    (e) => e instanceof SourceError && e.code === "CREDENTIAL_INVALID",
  );
});
