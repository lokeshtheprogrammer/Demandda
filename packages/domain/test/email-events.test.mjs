import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  parseEmailEvents,
  verifyMetaSignature,
} from "@demandda/domain/outreach";

const outbox = "77777777-7777-4777-8777-777777777777";
const valid = {
  id: "evt-1",
  outboxId: outbox,
  event: "BOUNCED",
  detail: "550 no such user",
  occurredAt: "2026-12-10T00:00:00Z",
};

test("a well-formed bounce batch parses into typed events", () => {
  const events = parseEmailEvents({ events: [valid] });
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "BOUNCED");
  assert.equal(events[0].occurredAt.toISOString(), "2026-12-10T00:00:00.000Z");
});

test("a batch with any malformed event is rejected whole", () => {
  assert.equal(
    parseEmailEvents({ events: [valid, { ...valid, id: "" }] }),
    null,
  );
  assert.equal(
    parseEmailEvents({ events: [{ ...valid, outboxId: "not-a-uuid" }] }),
    null,
  );
  assert.equal(
    parseEmailEvents({ events: [{ ...valid, event: "DELIVERED" }] }),
    null,
  );
  assert.equal(
    parseEmailEvents({ events: [{ ...valid, occurredAt: "soon" }] }),
    null,
  );
  assert.equal(
    parseEmailEvents({ events: [{ ...valid, detail: "x".repeat(301) }] }),
    null,
  );
  assert.equal(parseEmailEvents({ events: [] }), null);
  assert.equal(parseEmailEvents(null), null);
});

test("no recipient address is accepted in an event", () => {
  const [event] = parseEmailEvents({
    events: [{ ...valid, recipient: "ravi@example.com" }],
  });
  assert.equal("recipient" in event, false);
});

test("a batch is accepted only with the correct HMAC signature", () => {
  const secret = "fixture-email-events-secret-0123456789";
  const raw = Buffer.from(JSON.stringify({ events: [valid] }));
  const good = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  assert.equal(verifyMetaSignature(raw, good, secret), true);
  assert.equal(
    verifyMetaSignature(raw, good, "another-secret-entirely-0123456789ab"),
    false,
  );
  assert.equal(verifyMetaSignature(raw, undefined, secret), false);
});
