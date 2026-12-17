import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRawEmail,
  composeMessage,
  parseDestination,
  recipientHash,
  renderUnsubscribe,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from "../dist/outreach.js";

const secret = "fixture-secret-not-for-production-0123456789";
const tenant = "20000000-0000-4000-8000-000000000001";

test("destinations carry their channel and normalise the address", () => {
  assert.deepEqual(parseDestination("email: Ravi.K@Example.COM "), {
    ok: true,
    channel: "EMAIL",
    address: "Ravi.K@Example.COM",
    normalized: "ravi.k@example.com",
  });
  assert.deepEqual(parseDestination("whatsapp:+91 98765-43210"), {
    ok: true,
    channel: "WHATSAPP",
    address: "+919876543210",
    normalized: "+919876543210",
  });
  const linkedin = parseDestination(
    "linkedin:https://www.LinkedIn.com/in/ravi-k/",
  );
  assert.equal(linkedin.ok, true);
  assert.equal(linkedin.normalized, "https://www.linkedin.com/in/ravi-k");
});

test("invalid recipients are refused with a reason", () => {
  assert.deepEqual(parseDestination("email:not-an-address"), {
    ok: false,
    reason: "EMAIL_INVALID",
  });
  assert.deepEqual(parseDestination("email:a@b"), {
    ok: false,
    reason: "EMAIL_INVALID",
  });
  assert.deepEqual(parseDestination("whatsapp:98765"), {
    ok: false,
    reason: "PHONE_INVALID",
  });
  assert.deepEqual(parseDestination("whatsapp:+0123456789"), {
    ok: false,
    reason: "PHONE_INVALID",
  });
  assert.deepEqual(parseDestination("linkedin:https://evil.example.com/in/x"), {
    ok: false,
    reason: "LINKEDIN_INVALID",
  });
  assert.deepEqual(parseDestination("fax:123"), {
    ok: false,
    reason: "CHANNEL_UNKNOWN",
  });
  assert.deepEqual(parseDestination("ravi@example.com"), {
    ok: false,
    reason: "CHANNEL_UNKNOWN",
  });
});

test("recipient hashes are stable per channel and normalised address", () => {
  const a = recipientHash("EMAIL", "ravi@example.com");
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, recipientHash("EMAIL", "ravi@example.com"));
  assert.notEqual(a, recipientHash("WHATSAPP", "ravi@example.com"));
});

test("email payloads split into subject and body; other channels are body only", () => {
  assert.deepEqual(
    composeMessage("EMAIL", "Subject: Hello there\n\nLine one\nLine two"),
    {
      subject: "Hello there",
      body: "Line one\nLine two",
    },
  );
  assert.deepEqual(composeMessage("EMAIL", "No subject line"), {
    subject: null,
    body: "No subject line",
  });
  assert.deepEqual(composeMessage("WHATSAPP", "Subject: ignored\n\nHi"), {
    subject: null,
    body: "Subject: ignored\n\nHi",
  });
});

test("unsubscribe tokens verify, expire and resist tampering", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const token = signUnsubscribeToken(
    { tenantId: tenant, channel: "EMAIL", recipientHash: "a".repeat(64) },
    secret,
    now,
  );
  assert.deepEqual(verifyUnsubscribeToken(token, secret, now), {
    ok: true,
    tenantId: tenant,
    channel: "EMAIL",
    recipientHash: "a".repeat(64),
  });
  assert.deepEqual(
    verifyUnsubscribeToken(token, "another-secret-value-0123456789abcdef", now),
    { ok: false, reason: "SIGNATURE_INVALID" },
  );
  const tampered = token.replace(/^./, (c) => (c === "A" ? "B" : "A"));
  assert.equal(verifyUnsubscribeToken(tampered, secret, now).ok, false);
  const later = new Date(now.getTime() + 400 * 86_400_000);
  assert.deepEqual(verifyUnsubscribeToken(token, secret, later), {
    ok: false,
    reason: "EXPIRED",
  });
  assert.deepEqual(verifyUnsubscribeToken("garbage", secret, now), {
    ok: false,
    reason: "MALFORMED",
  });
  assert.throws(
    () =>
      signUnsubscribeToken(
        { tenantId: tenant, channel: "EMAIL", recipientHash: "a".repeat(64) },
        "short",
        now,
      ),
    /secret/,
  );
});

test("the unsubscribe placeholder is replaced, or a footer is added when missing", () => {
  assert.equal(
    renderUnsubscribe(
      "Bye {unsubscribe_link}",
      "https://app.example.com/unsubscribe?t=x",
    ),
    "Bye https://app.example.com/unsubscribe?t=x",
  );
  assert.match(
    renderUnsubscribe("No placeholder", "https://u.example.com"),
    /No placeholder\n\nTo stop receiving these messages: https:\/\/u\.example\.com$/,
  );
});

test("raw emails have safe headers, a one-click unsubscribe and CRLF line endings", () => {
  const raw = buildRawEmail({
    from: "Acme <sales@acme.example>",
    to: "ravi@example.com",
    subject: "Hello\r\nBcc: victim@example.com",
    body: "Line one\nLine two",
    unsubscribeUrl: "https://app.example.com/unsubscribe?t=x",
    messageId: "<abc@acme.example>",
    date: new Date("2026-12-10T00:00:00Z"),
  });
  assert.doesNotMatch(raw, /\r\nBcc:/i);
  assert.match(raw, /^From: Acme <sales@acme.example>\r\n/);
  assert.match(
    raw,
    /\r\nList-Unsubscribe: <https:\/\/app\.example\.com\/unsubscribe\?t=x>\r\n/,
  );
  assert.match(
    raw,
    /\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/,
  );
  assert.match(raw, /\r\n\r\nLine one\r\nLine two$/);
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
});

test("Meta webhook signatures are verified over the raw body", async () => {
  const { verifyMetaSignature } = await import("../dist/outreach.js");
  const { createHmac } = await import("node:crypto");
  const raw = Buffer.from('{"object":"whatsapp_business_account"}');
  const good =
    "sha256=" + createHmac("sha256", "app-secret").update(raw).digest("hex");
  assert.equal(verifyMetaSignature(raw, good, "app-secret"), true);
  assert.equal(verifyMetaSignature(raw, good, "other-secret"), false);
  assert.equal(
    verifyMetaSignature(Buffer.from("{}"), good, "app-secret"),
    false,
  );
  assert.equal(verifyMetaSignature(raw, undefined, "app-secret"), false);
});

test("WhatsApp webhooks yield delivery, read, failure, opt-out and STOP events", async () => {
  const { parseWhatsAppWebhook } = await import("../dist/outreach.js");
  const events = parseWhatsAppWebhook(
    {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "phone-1" },
                statuses: [
                  {
                    id: "wamid.A",
                    status: "sent",
                    timestamp: "1765324800",
                    recipient_id: "919876543210",
                  },
                  {
                    id: "wamid.A",
                    status: "delivered",
                    timestamp: "1765324800",
                    recipient_id: "919876543210",
                  },
                  {
                    id: "wamid.A",
                    status: "read",
                    timestamp: "1765324900",
                    recipient_id: "919876543210",
                  },
                  {
                    id: "wamid.B",
                    status: "failed",
                    timestamp: "1765325000",
                    recipient_id: "919800000000",
                    errors: [{ code: 131050, title: "User stopped marketing" }],
                  },
                ],
                messages: [
                  {
                    id: "wamid.IN1",
                    from: "919876543210",
                    timestamp: "1765326000",
                    type: "text",
                    text: { body: " Stop " },
                  },
                  {
                    id: "wamid.IN2",
                    from: "919876543210",
                    timestamp: "1765326001",
                    type: "text",
                    text: { body: "Tell me more" },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
    new Date("2026-12-10T00:00:00Z"),
  );
  assert.deepEqual(
    events.map((e) => [e.eventId, e.event]),
    [
      ["wamid.A:delivered", "DELIVERED"],
      ["wamid.A:read", "READ"],
      ["wamid.B:failed", "OPTED_OUT"],
      ["wamid.IN1", "OPTED_OUT"],
    ],
  );
  assert.equal(events[0].account, "phone-1");
  assert.equal(events[3].recipient, "+919876543210");
  assert.equal(events[3].reference, null);
  assert.deepEqual(parseWhatsAppWebhook({ object: "page" }, new Date()), []);
});
