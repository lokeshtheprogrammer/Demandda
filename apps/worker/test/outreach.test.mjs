import { test } from "node:test";
import assert from "node:assert/strict";
import {
  recipientHash,
  verifyUnsubscribeToken,
} from "@demandda/domain/outreach";
import {
  createGmailSender,
  createGraphSender,
  createSmtpSender,
  createWhatsAppSender,
  runOutreachCycle,
} from "../dist/outreach.js";

// Synthetic identifiers and fixture-only credentials.
const tenant = "11111111-1111-4111-8111-111111111111";
const outbox = "77777777-7777-4777-8777-777777777777";
const secret = "fixture-unsubscribe-secret-0123456789abcdef";
const now = new Date("2026-12-10T00:00:00Z");

const emailMessage = (overrides = {}) => ({
  outboxId: outbox,
  tenantId: tenant,
  provider: "EMAIL_SMTP",
  channel: "EMAIL",
  recipientHash: recipientHash("EMAIL", "ravi@example.com"),
  destination: "email:ravi@example.com",
  payload: "Subject: Hello\n\nHi Ravi\nBye {unsubscribe_link}",
  credentialRef: "ACME_SMTP",
  senderIdentity: "Acme <sales@acme.example>",
  accountRef: null,
  settings: {},
  ...overrides,
});

function fakeDb(claimed, messages) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("engagement_expire_leases")) return { rows: [{}] };
      if (sql.includes("outreach_claim_outbox")) return { rows: claimed };
      if (sql.includes("outreach_message")) {
        const message = messages[params[1]];
        return {
          rows: [
            {
              result: message
                ? { data: message }
                : { code: "OUTBOX_LEASE_LOST" },
            },
          ],
        };
      }
      if (sql.includes("engagement_record_outcome"))
        return { rows: [{ engagement_record_outcome: "SENT" }] };
      throw new Error(`unexpected sql ${sql}`);
    },
  };
}

const env = {
  OUTREACH_CREDENTIAL_OTHER_TENANT: JSON.stringify({
    tenantIds: ["99999999-9999-4999-8999-999999999999"],
    host: "smtp.example.com",
    port: 587,
    user: "u",
    pass: "p",
  }),
  OUTREACH_CREDENTIAL_ACME_SMTP: JSON.stringify({
    tenantIds: [tenant],
    host: "smtp.example.com",
    port: 587,
    secure: false,
    user: "u",
    pass: "fixture-only",
  }),
  UNSUBSCRIBE_SECRET: secret,
  PUBLIC_APP_ORIGIN: "https://app.example.com",
};

const options = (db, senders, extra = {}) => ({
  db,
  worker: "outreach-test",
  batchSize: 10,
  leaseSeconds: 60,
  senders,
  env,
  now: () => now,
  log: () => {},
  ...extra,
});

const outcomeCall = (db) =>
  db.calls.find((call) => call.sql.includes("engagement_record_outcome"));

test("a claimed email is composed with a signed unsubscribe link and its outcome recorded", async () => {
  const sent = [];
  const db = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    { [outbox]: emailMessage() },
  );
  const result = await runOutreachCycle(
    options(db, {
      EMAIL_SMTP: async (message, context) => {
        sent.push({ message, context });
        return { outcome: "SENT", providerReference: "smtp-1" };
      },
    }),
  );
  assert.deepEqual(result, { claimed: 1, sent: 1, notSent: 0, unknown: 0 });
  const { message, context } = sent[0];
  assert.equal(message.to, "ravi@example.com");
  assert.equal(message.subject, "Hello");
  assert.match(
    message.body,
    /^Hi Ravi\nBye https:\/\/app\.example\.com\/unsubscribe\?t=/,
  );
  assert.equal(context.credentials.host, "smtp.example.com");
  assert.match(
    context.oneClickUrl,
    /^https:\/\/app\.example\.com\/api\/v1\/unsubscribe\?t=/,
  );
  const token = new URL(context.unsubscribeUrl).searchParams.get("t");
  assert.deepEqual(verifyUnsubscribeToken(token, secret, now), {
    ok: true,
    tenantId: tenant,
    channel: "EMAIL",
    recipientHash: recipientHash("EMAIL", "ravi@example.com"),
  });
  assert.deepEqual(outcomeCall(db).params, [
    "outreach-test",
    outbox,
    "SENT",
    "smtp-1",
    null,
  ]);
});

test("missing credentials, unsubscribe settings or a tampered recipient are never sent", async () => {
  const never = { EMAIL_SMTP: async () => assert.fail("must not send") };

  const noCredential = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    { [outbox]: emailMessage({ credentialRef: "MISSING" }) },
  );
  await runOutreachCycle(options(noCredential, never));
  assert.deepEqual(outcomeCall(noCredential).params.slice(2), [
    "NOT_SENT",
    null,
    "CREDENTIAL_MISSING",
  ]);

  const foreign = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    { [outbox]: emailMessage({ credentialRef: "OTHER_TENANT" }) },
  );
  await runOutreachCycle(options(foreign, never));
  assert.deepEqual(outcomeCall(foreign).params.slice(2), [
    "NOT_SENT",
    null,
    "CREDENTIAL_MISSING",
  ]);

  const noSecret = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    { [outbox]: emailMessage() },
  );
  await runOutreachCycle(
    options(noSecret, never, {
      env: { ...env, UNSUBSCRIBE_SECRET: undefined },
    }),
  );
  assert.deepEqual(outcomeCall(noSecret).params.slice(2), [
    "NOT_SENT",
    null,
    "UNSUBSCRIBE_NOT_CONFIGURED",
  ]);

  const tampered = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    {
      [outbox]: emailMessage({ recipientHash: "f".repeat(64) }),
    },
  );
  await runOutreachCycle(options(tampered, never));
  assert.deepEqual(outcomeCall(tampered).params.slice(2), [
    "NOT_SENT",
    null,
    "RECIPIENT_MISMATCH",
  ]);

  const noSender = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    { [outbox]: emailMessage() },
  );
  await runOutreachCycle(options(noSender, {}));
  assert.deepEqual(outcomeCall(noSender).params.slice(2), [
    "NOT_SENT",
    null,
    "PROVIDER_NOT_AVAILABLE",
  ]);
});

test("a sender that throws is recorded as UNKNOWN, and a lost lease skips the row", async () => {
  const db = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    { [outbox]: emailMessage() },
  );
  const result = await runOutreachCycle(
    options(db, {
      EMAIL_SMTP: async () => {
        throw new Error("socket closed");
      },
    }),
  );
  assert.equal(result.unknown, 1);
  assert.equal(outcomeCall(db).params[2], "UNKNOWN");

  const lost = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    {},
  );
  const skipped = await runOutreachCycle(
    options(lost, { EMAIL_SMTP: async () => assert.fail("must not send") }),
  );
  assert.equal(skipped.claimed, 1);
  assert.equal(outcomeCall(lost), undefined);
});

test("SMTP classifies refusals as NOT_SENT and ambiguous failures as UNKNOWN", async () => {
  const mails = [];
  const ok = createSmtpSender((config) => ({
    sendMail: async (mail) => {
      mails.push({ config, mail });
      return { messageId: "<m1@acme.example>" };
    },
  }));
  const context = {
    credentials: {
      host: "smtp.example.com",
      port: 587,
      secure: false,
      user: "u",
      pass: "p",
    },
    unsubscribeUrl: "https://u.example/x",
    now,
  };
  const message = {
    to: "ravi@example.com",
    subject: "Hello",
    body: "Hi",
    from: "Acme <sales@acme.example>",
    outboxId: outbox,
    settings: {},
    accountRef: null,
  };
  assert.deepEqual(await ok(message, context), {
    outcome: "SENT",
    providerReference: "<m1@acme.example>",
  });
  assert.equal(
    mails[0].mail.headers["List-Unsubscribe"],
    "<https://u.example/x>",
  );
  assert.equal(
    mails[0].mail.headers["List-Unsubscribe-Post"],
    "List-Unsubscribe=One-Click",
  );
  assert.equal(mails[0].config.auth.user, "u");

  const refused = createSmtpSender(() => ({
    sendMail: async () => {
      throw Object.assign(new Error("auth"), { code: "EAUTH" });
    },
  }));
  assert.equal((await refused(message, context)).outcome, "NOT_SENT");
  const ambiguous = createSmtpSender(() => ({
    sendMail: async () => {
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    },
  }));
  assert.equal((await ambiguous(message, context)).outcome, "UNKNOWN");
  assert.equal(
    (
      await ok(message, {
        ...context,
        credentials: { host: "smtp.example.com" },
      })
    ).outcome,
    "NOT_SENT",
  );
});

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const route = routes(url, init);
    if (route instanceof Error) throw route;
    return { status: route.status ?? 200, json: async () => route.body ?? {} };
  };
  fetch.calls = calls;
  return fetch;
}

const emailContext = (credentials) => ({
  credentials,
  unsubscribeUrl: "https://u.example/x",
  now,
});
const emailToSend = {
  to: "ravi@example.com",
  subject: "Hello",
  body: "Hi",
  from: "sales@acme.example",
  outboxId: outbox,
  settings: {},
  accountRef: null,
};

test("Gmail refreshes a token, sends a raw message with one-click unsubscribe, and classifies errors", async () => {
  const fetch = fakeFetch((url) =>
    url.startsWith("https://oauth2.googleapis.com/token")
      ? { body: { access_token: "fixture-access" } }
      : { body: { id: "gmail-123" } },
  );
  const send = createGmailSender(fetch);
  const outcome = await send(
    emailToSend,
    emailContext({ clientId: "c", clientSecret: "s", refreshToken: "r" }),
  );
  assert.deepEqual(outcome, {
    outcome: "SENT",
    providerReference: "gmail-123",
  });
  const sendCall = fetch.calls[1];
  assert.equal(
    sendCall.url,
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
  );
  assert.equal(sendCall.init.headers.authorization, "Bearer fixture-access");
  const raw = Buffer.from(
    JSON.parse(sendCall.init.body).raw,
    "base64url",
  ).toString("utf8");
  assert.match(raw, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);

  const rejected = createGmailSender(
    fakeFetch(() => ({ status: 400, body: { error: { message: "bad" } } })),
  );
  assert.equal(
    (await rejected(emailToSend, emailContext({ accessToken: "a" }))).outcome,
    "NOT_SENT",
  );
  const serverError = createGmailSender(fakeFetch(() => ({ status: 503 })));
  assert.equal(
    (await serverError(emailToSend, emailContext({ accessToken: "a" })))
      .outcome,
    "UNKNOWN",
  );
  const tokenFails = createGmailSender(fakeFetch(() => ({ status: 401 })));
  assert.equal(
    (
      await tokenFails(
        emailToSend,
        emailContext({ clientId: "c", clientSecret: "s", refreshToken: "r" }),
      )
    ).outcome,
    "NOT_SENT",
  );
});

test("Microsoft Graph uses the client-credentials flow and sends as the configured mailbox", async () => {
  const fetch = fakeFetch((url) =>
    url.includes("login.microsoftonline.com")
      ? { body: { access_token: "graph-token" } }
      : { status: 202 },
  );
  const send = createGraphSender(fetch);
  const outcome = await send(
    emailToSend,
    emailContext({ tenantId: "t1", clientId: "c", clientSecret: "s" }),
  );
  assert.deepEqual(outcome, {
    outcome: "SENT",
    providerReference: `graph-${outbox}`,
  });
  assert.equal(
    fetch.calls[0].url,
    "https://login.microsoftonline.com/t1/oauth2/v2.0/token",
  );
  assert.equal(
    fetch.calls[1].url,
    "https://graph.microsoft.com/v1.0/users/sales%40acme.example/sendMail",
  );
  const body = JSON.parse(fetch.calls[1].init.body);
  assert.equal(
    body.message.toRecipients[0].emailAddress.address,
    "ravi@example.com",
  );
  assert.equal(body.message.body.contentType, "Text");
});

test("WhatsApp sends a template when configured, plain text otherwise, to the bound number", async () => {
  const fetch = fakeFetch(() => ({ body: { messages: [{ id: "wamid.1" }] } }));
  const send = createWhatsAppSender(fetch);
  const message = {
    to: "+919876543210",
    subject: null,
    body: "Hello",
    from: null,
    outboxId: outbox,
    accountRef: "phone-1",
    settings: { templateName: "outreach_v1", templateLanguage: "en" },
  };
  const outcome = await send(message, {
    credentials: { accessToken: "wa-token" },
    unsubscribeUrl: null,
    now,
  });
  assert.deepEqual(outcome, { outcome: "SENT", providerReference: "wamid.1" });
  assert.equal(
    fetch.calls[0].url,
    "https://graph.facebook.com/v21.0/phone-1/messages",
  );
  const body = JSON.parse(fetch.calls[0].init.body);
  assert.equal(body.to, "919876543210");
  assert.equal(body.type, "template");
  assert.equal(body.template.components[0].parameters[0].text, "Hello");

  const plain = createWhatsAppSender(
    fakeFetch(() => ({ body: { messages: [{ id: "wamid.2" }] } })),
  );
  const plainOutcome = await plain(
    { ...message, settings: {} },
    { credentials: { accessToken: "wa-token" }, unsubscribeUrl: null, now },
  );
  assert.equal(plainOutcome.providerReference, "wamid.2");

  const unbound = await send(
    { ...message, accountRef: null },
    { credentials: { accessToken: "wa-token" }, unsubscribeUrl: null, now },
  );
  assert.equal(unbound.outcome, "NOT_SENT");
});

// The message is re-checked under the lease just before send.
test("a claimed message whose recipient was suppressed after the claim is never sent", async () => {
  const db = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    {},
  );
  const original = db.query;
  db.query = async (sql, params) =>
    sql.includes("outreach_message")
      ? { rows: [{ result: { code: "RECIPIENT_SUPPRESSED" } }] }
      : original(sql, params);
  const sent = [];
  const result = await runOutreachCycle(
    options(db, {
      EMAIL_SMTP: async (message) => {
        sent.push(message);
        return { outcome: "SENT", providerReference: "smtp-1" };
      },
    }),
  );
  assert.equal(sent.length, 0);
  assert.deepEqual(result, { claimed: 1, sent: 0, notSent: 1, unknown: 0 });
  // The database already finalised the row, so the worker records nothing more.
  assert.equal(outcomeCall(db), undefined);
});

test("a claimed message is held as NOT_SENT while the kill switch is engaged", async () => {
  const db = fakeDb(
    [{ outbox_id: outbox, tenant_id: tenant, provider: "EMAIL_SMTP" }],
    {},
  );
  const original = db.query;
  db.query = async (sql, params) =>
    sql.includes("outreach_message")
      ? { rows: [{ result: { code: "KILL_SWITCH_ENGAGED" } }] }
      : original(sql, params);
  const sent = [];
  const result = await runOutreachCycle(
    options(db, {
      EMAIL_SMTP: async (message) => {
        sent.push(message);
        return { outcome: "SENT", providerReference: "smtp-1" };
      },
    }),
  );
  assert.equal(sent.length, 0);
  assert.deepEqual(result, { claimed: 1, sent: 0, notSent: 1, unknown: 0 });
  assert.deepEqual(outcomeCall(db).params, [
    "outreach-test",
    outbox,
    "NOT_SENT",
    null,
    "KILL_SWITCH_ENGAGED",
  ]);
});
