import assert from "node:assert/strict";
import test from "node:test";
import { signWebhook, verifyWebhookSignature } from "../dist/webhook.js";

const secret = "demo-webhook-secret-example-invalid";
const now = 1_800_000_000;
const timestamp = String(now);
const body = '{"event":"demo","account":"acct-demo"}';
const signature = signWebhook(secret, timestamp, body);

test("T-23: a valid signature is accepted", () => {
  const result = verifyWebhookSignature({
    secret,
    timestamp,
    body,
    signature,
    now,
  });
  assert.deepEqual(result, { ok: true, timestamp: now });
});

test("T-23: a tampered body is rejected", () => {
  const result = verifyWebhookSignature({
    secret,
    timestamp,
    body: body.replace("demo", "evil"),
    signature,
    now,
  });
  assert.deepEqual(result, { ok: false, reason: "BAD_SIGNATURE" });
});

test("T-23: a wrong secret is rejected", () => {
  const result = verifyWebhookSignature({
    secret: "another-secret",
    timestamp,
    body,
    signature,
    now,
  });
  assert.deepEqual(result, { ok: false, reason: "BAD_SIGNATURE" });
});

test("T-23: stale and future timestamps are rejected", () => {
  const old = String(now - 301);
  const stale = verifyWebhookSignature({
    secret,
    timestamp: old,
    body,
    signature: signWebhook(secret, old, body),
    now,
  });
  assert.deepEqual(stale, { ok: false, reason: "STALE_TIMESTAMP" });
  const ahead = String(now + 301);
  const future = verifyWebhookSignature({
    secret,
    timestamp: ahead,
    body,
    signature: signWebhook(secret, ahead, body),
    now,
  });
  assert.deepEqual(future, { ok: false, reason: "STALE_TIMESTAMP" });
  const edge = String(now - 300);
  assert.equal(
    verifyWebhookSignature({
      secret,
      timestamp: edge,
      body,
      signature: signWebhook(secret, edge, body),
      now,
    }).ok,
    true,
  );
});

test("T-23: malformed headers are rejected", () => {
  for (const bad of [
    { timestamp: undefined },
    { timestamp: "12.5" },
    { timestamp: "-1" },
    { signature: undefined },
    { signature: "not-hex" },
    { signature: signature.slice(0, 62) },
    { secret: "" },
  ]) {
    const result = verifyWebhookSignature({
      secret,
      timestamp,
      body,
      signature,
      now,
      ...bad,
    });
    assert.deepEqual(result, { ok: false, reason: "MALFORMED" });
  }
});
