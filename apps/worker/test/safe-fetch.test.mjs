import { test } from "node:test";
import assert from "node:assert/strict";
import { safeFetch, SafeFetchError } from "../dist/safe-fetch.js";

// All transport is faked: no DNS lookup and no socket is ever opened here.
const publicA = "93.184.215.14";
const publicB = "93.184.215.15";

async function* chunks(parts) {
  for (const part of parts) yield Buffer.from(part);
}

function fakeResolve(answers) {
  const calls = [];
  const resolve = async (hostname) => {
    calls.push(hostname);
    const answer = answers[hostname];
    if (!answer) throw new Error("unexpected lookup " + hostname);
    return answer;
  };
  resolve.calls = calls;
  return resolve;
}

function fakeRequest(route) {
  const calls = [];
  const request = async (req) => {
    calls.push(req);
    const { status = 200, headers = {}, body = [] } = route(req);
    return { status, headers, body: chunks(body) };
  };
  request.calls = calls;
  return request;
}

const never = fakeRequest(() => {
  throw new Error("request must not be sent");
});

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SafeFetchError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

test("a metadata IP literal is blocked before any lookup or request", async () => {
  const resolve = fakeResolve({});
  await rejectsWith(
    safeFetch("http://169.254.169.254/latest/meta-data/", {
      resolve,
      request: never,
    }),
    "BLOCKED_ADDRESS",
  );
  assert.equal(resolve.calls.length, 0);
  assert.equal(never.calls.length, 0);
});

test("a DNS answer with a private address is blocked", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": ["10.0.0.5"] }),
      request: never,
    }),
    "BLOCKED_ADDRESS",
  );
});

test("a mixed public and loopback answer is blocked", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA, "127.0.0.1"] }),
      request: never,
    }),
    "BLOCKED_ADDRESS",
  );
});

test("a redirect to the metadata address is re-validated and blocked", async () => {
  const request = fakeRequest(() => ({
    status: 302,
    headers: { location: "http://169.254.169.254/latest/meta-data/" },
  }));
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request,
    }),
    "BLOCKED_ADDRESS",
  );
  assert.equal(request.calls.length, 1);
});

test("a redirect loop stops at TOO_MANY_REDIRECTS", async () => {
  const request = fakeRequest(() => ({
    status: 301,
    headers: { location: "/again" },
  }));
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request,
      maxRedirects: 3,
    }),
    "TOO_MANY_REDIRECTS",
  );
  assert.equal(request.calls.length, 4);
});

test("an oversized streamed body is cut off", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request: fakeRequest(() => ({
        body: ["12345678", "12345678", "12345678"],
      })),
      maxBytes: 10,
    }),
    "RESPONSE_TOO_LARGE",
  );
});

test("a declared content-length over the cap is refused", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request: fakeRequest(() => ({
        headers: { "content-length": "999999" },
        body: ["x"],
      })),
      maxBytes: 10,
    }),
    "RESPONSE_TOO_LARGE",
  );
});

test("a gzip content-encoding is rejected", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request: fakeRequest(() => ({
        headers: { "content-encoding": "gzip" },
        body: ["\x1f\x8b"],
      })),
    }),
    "ENCODING_REJECTED",
  );
});

test("an unsafe port is blocked", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid:8443/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request: never,
    }),
    "BLOCKED_URL",
  );
});

test("a stalled request times out", async () => {
  await rejectsWith(
    safeFetch("https://shop.example.invalid/", {
      resolve: fakeResolve({ "shop.example.invalid": [publicA] }),
      request: () => new Promise(() => {}),
      timeoutMs: 50,
    }),
    "TIMEOUT",
  );
});

test("the happy path returns the body and pins the first vetted address", async () => {
  const resolve = fakeResolve({ "shop.example.invalid": [publicA, publicB] });
  const request = fakeRequest(() => ({
    headers: { "content-type": "text/html; charset=utf-8" },
    body: ["<p>hel", "lo</p>"],
  }));
  const result = await safeFetch("https://shop.example.invalid/catalog?x=1", {
    resolve,
    request,
  });
  assert.equal(result.status, 200);
  assert.equal(result.finalUrl, "https://shop.example.invalid/catalog?x=1");
  assert.equal(result.contentType, "text/html; charset=utf-8");
  assert.equal(result.body.toString("utf8"), "<p>hello</p>");
  assert.deepEqual(resolve.calls, ["shop.example.invalid"]);
  assert.equal(request.calls.length, 1);
  assert.equal(request.calls[0].address, publicA);
  assert.equal(request.calls[0].port, 443);
  assert.equal(request.calls[0].url.hostname, "shop.example.invalid");
  assert.equal(request.calls[0].headers["accept-encoding"], "identity");
});

test("extra headers reach the original host but never follow a cross-host redirect", async () => {
  const resolve = fakeResolve({
    "api.example.com": [publicA],
    "elsewhere.example.net": [publicB],
  });
  const request = fakeRequest((req) =>
    req.url.host === "api.example.com" && req.url.pathname === "/start"
      ? { status: 302, headers: { location: "/next" } }
      : req.url.host === "api.example.com"
        ? {
            status: 302,
            headers: { location: "https://elsewhere.example.net/land" },
          }
        : {
            status: 200,
            headers: { "content-type": "application/json" },
            body: ["{}"],
          },
  );
  await safeFetch("https://api.example.com/start", {
    resolve,
    request,
    extraHeaders: { authorization: "Bearer fixture-only" },
  });
  assert.equal(request.calls[0].headers.authorization, "Bearer fixture-only");
  assert.equal(request.calls[1].headers.authorization, "Bearer fixture-only");
  assert.equal(request.calls[2].headers.authorization, undefined);
  assert.equal(request.calls[2].headers["user-agent"], "demandda-fetcher/1");
});

test("extra headers are dropped on a redirect from HTTPS to HTTP on the same host", async () => {
  const resolve = fakeResolve({ "api.example.com": [publicA] });
  const request = fakeRequest((req) =>
    req.url.protocol === "https:"
      ? { status: 302, headers: { location: "http://api.example.com/plain" } }
      : {
          status: 200,
          headers: { "content-type": "application/json" },
          body: ["{}"],
        },
  );
  await safeFetch("https://api.example.com/start", {
    resolve,
    request,
    extraHeaders: { authorization: "Bearer fixture-only" },
  });
  assert.equal(request.calls[0].headers.authorization, "Bearer fixture-only");
  assert.equal(request.calls[1].headers.authorization, undefined);
});
