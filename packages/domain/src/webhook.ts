// Inbound connector webhook signature verification (T-23). The signature is
// HMAC-SHA256 over "<timestamp>.<body>" with the per-connector secret, sent as
// lowercase hex. Timestamps outside the tolerance window are rejected in both
// directions so captured deliveries cannot be replayed later. Replay of a
// fresh delivery is stopped separately by the event-id receipt in SQL.

import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookRejection =
  "MALFORMED" | "STALE_TIMESTAMP" | "BAD_SIGNATURE";

export type WebhookVerification =
  { ok: true; timestamp: number } | { ok: false; reason: WebhookRejection };

export interface WebhookVerificationInput {
  secret: string;
  /** Unix seconds as sent in X-Demandda-Timestamp. */
  timestamp: string | null | undefined;
  /** Raw request body exactly as received. */
  body: string | Uint8Array;
  /** Lowercase hex HMAC as sent in X-Demandda-Signature. */
  signature: string | null | undefined;
  /** Current time in Unix seconds. */
  now: number;
  toleranceSeconds?: number;
}

const TIMESTAMP = /^[0-9]{1,12}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

export function signWebhook(
  secret: string,
  timestamp: string,
  body: string | Uint8Array,
): string {
  const mac = createHmac("sha256", secret);
  mac.update(`${timestamp}.`);
  mac.update(body);
  return mac.digest("hex");
}

export function verifyWebhookSignature(
  input: WebhookVerificationInput,
): WebhookVerification {
  const { secret, timestamp, body, signature, now } = input;
  const tolerance = input.toleranceSeconds ?? 300;
  if (
    typeof secret !== "string" ||
    secret.length === 0 ||
    typeof timestamp !== "string" ||
    !TIMESTAMP.test(timestamp) ||
    typeof signature !== "string" ||
    !Number.isFinite(now) ||
    !Number.isFinite(tolerance) ||
    tolerance < 0
  ) {
    return { ok: false, reason: "MALFORMED" };
  }
  const normalized = signature.trim().toLowerCase();
  if (!HEX_SHA256.test(normalized)) {
    return { ok: false, reason: "MALFORMED" };
  }
  const sent = Number(timestamp);
  if (Math.abs(now - sent) > tolerance) {
    return { ok: false, reason: "STALE_TIMESTAMP" };
  }
  const expected = Buffer.from(signWebhook(secret, timestamp, body), "hex");
  const received = Buffer.from(normalized, "hex");
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  ) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }
  return { ok: true, timestamp: sent };
}
