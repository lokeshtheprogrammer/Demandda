import { registerCapacity } from "./capacity-routes.js";
import { registerCapacityOperations } from "./capacity-ops-routes.js";
import { registerTwinRecords } from "./twin-record-routes.js";
import { registerKnowledge } from "./knowledge-routes.js";
import { registerAi } from "./ai-routes.js";
import { registerAiStream } from "./ai-stream-routes.js";
import { registerChat } from "./chat-routes.js";
import { registerEngagement } from "./engagement-routes.js";
import { registerPrivacy } from "./privacy-routes.js";
import { registerAnalytics } from "./analytics-routes.js";
import { registerDiscover } from "./discover-routes.js";
import { registerRescore } from "./rescore-routes.js";
import { registerSources } from "./sources-routes.js";
import { registerAgent } from "./agent-routes.js";
import { registerOutreach } from "./outreach-routes.js";
import { registerStorage } from "./storage-routes.js";
import { loadS3Settings } from "../storage/sigv4.js";
import { registerOnboarding } from "./onboarding-routes.js";
import { registerEconomics } from "./economics-routes.js";
import { registerFacts } from "./fact-routes.js";
import { registerOfferings } from "./offering-routes.js";
import { registerTeam } from "./team-routes.js";
import { registerBusinessProfile } from "./business-profile-routes.js";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import * as oidc from "openid-client";
import {
  csrfToken,
  readCookie,
  sessionCookie,
  validCsrf,
} from "./session-cookie.js";
import { registerWorkspaces } from "./workspace-routes.js";
import { registerSettings } from "./settings-routes.js";
import { registerInvitations } from "./invitation-routes.js";
import { registerWebhooks } from "./webhook-routes.js";
import type { AuthConfig } from "./config.js";
import {
  attemptSeconds,
  emailLookupHmac,
  IdentityStore,
  sessionSeconds,
  token,
} from "./store.js";

const bindingCookie = "__Host-growth_oidc";
const prefix = "/api/v1/auth";

const cookie = (name: string, value: string, seconds: number) =>
  `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;

export function registerAuth(
  adapter: FastifyAdapter,
  config: AuthConfig | null,
) {
  const server = adapter.getInstance();
  const store = config ? new IdentityStore(config.databaseUrl) : null;
  registerWorkspaces(adapter, store, config?.appOrigin);
  registerBusinessProfile(adapter, store, config?.appOrigin);
  registerTeam(adapter, store, config?.appOrigin);
  registerOfferings(adapter, store, config?.appOrigin);
  registerCapacity(adapter, store, config?.appOrigin);
  registerFacts(adapter, store, config?.appOrigin);
  registerEconomics(adapter, store, config?.appOrigin);
  registerCapacityOperations(adapter, store, config?.appOrigin);
  registerTwinRecords(adapter, store, config?.appOrigin);
  registerKnowledge(adapter, store, config?.appOrigin);
  registerDiscover(adapter, store, config?.appOrigin);
  registerRescore(adapter, store, config?.appOrigin);
  registerSources(adapter, store, config?.appOrigin);
  registerAgent(adapter, store, config?.appOrigin);
  registerOutreach(adapter, store, config?.appOrigin);
  registerAi(adapter, store, config?.appOrigin);
  registerAiStream(adapter, store, config?.appOrigin);
  registerChat(adapter, store, config?.appOrigin);
  registerEngagement(adapter, store, config?.appOrigin);
  registerPrivacy(adapter, store, config?.appOrigin);
  registerAnalytics(adapter, store);
  registerStorage(
    adapter,
    store,
    config?.appOrigin,
    loadS3Settings(process.env),
  );
  registerOnboarding(adapter, store, config?.appOrigin);
  registerWebhooks(adapter, store);
  registerSettings(adapter, store, config?.appOrigin);
  registerInvitations(
    adapter,
    store,
    config?.appOrigin,
    config?.emailLookupHmacSecret ?? "",
  );
  let provider: Promise<oidc.Configuration> | undefined;
  const discover = () =>
    (provider ??= oidc
      .discovery(
        config!.issuer,
        config!.clientId,
        config!.clientSecret,
        undefined,
        {
          timeout: 5,
          execute: [
            ...(config!.allowInsecureLocalIssuer
              ? [oidc.allowInsecureRequests]
              : []),
            oidc.enableNonRepudiationChecks,
          ],
        },
      )
      .catch((error: unknown) => {
        provider = undefined;
        throw error;
      }));

  if (store) {
    const cleanup = setInterval(() => {
      void store
        .prune()
        .catch(() => server.log.warn("Identity cleanup failed"));
    }, 60_000).unref();
    server.addHook("onClose", async () => {
      clearInterval(cleanup);
      await store.pool.end();
    });
  }

  server.get(prefix + "/status", async () => ({
    signInAvailable: Boolean(config),
  }));

  server.get(prefix + "/login", async (request, reply) => {
    if (!config || !store)
      return reply.code(503).send({ code: "SIGN_IN_UNAVAILABLE" });
    try {
      if (!(await store.withinRateLimit("login:" + request.ip))) {
        return reply
          .header("Retry-After", "60")
          .code(429)
          .send({ code: "SIGN_IN_RATE_LIMITED" });
      }
      const client = await discover();
      const binding = token();
      const attempt = {
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        verifier: oidc.randomPKCECodeVerifier(),
      };
      const location = oidc.buildAuthorizationUrl(client, {
        response_type: "code",
        scope: "openid email",
        redirect_uri: config.appOrigin + prefix + "/callback",
        code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
        code_challenge_method: "S256",
        state: attempt.state,
        nonce: attempt.nonce,
      });
      await store.begin(binding, attempt);
      return reply
        .header("Set-Cookie", cookie(bindingCookie, binding, attemptSeconds))
        .redirect(location.href);
    } catch {
      return reply.redirect(config.appOrigin + "/login?error=sign-in");
    }
  });

  server.get(prefix + "/callback", async (request, reply) => {
    if (!config || !store)
      return reply.code(503).send({ code: "SIGN_IN_UNAVAILABLE" });
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Set-Cookie", cookie(bindingCookie, "", 0));
    const fail = () =>
      reply.redirect(config.appOrigin + "/login?error=sign-in");

    const binding = readCookie(request.headers.cookie, bindingCookie);
    const queryStart = request.url.indexOf("?");
    if (!binding || queryStart < 0 || request.url.length > 4096) return fail();
    const callback = new URL(config.appOrigin + prefix + "/callback");
    callback.search = request.url.slice(queryStart);
    const states = callback.searchParams.getAll("state");
    if (states.length !== 1 || !states[0] || states[0].length > 256)
      return fail();

    try {
      if (!(await store.withinRateLimit("callback:" + request.ip))) {
        return reply
          .header("Retry-After", "60")
          .code(429)
          .send({ code: "SIGN_IN_RATE_LIMITED" });
      }
      const attempt = await store.consume(binding, states[0]);
      if (!attempt) {
        console.error(
          JSON.stringify({
            event: "oidc_callback_guard_failed",
            guard: "attempt",
          }),
        );
        return fail();
      }
      const response = await oidc.authorizationCodeGrant(
        await discover(),
        callback,
        {
          pkceCodeVerifier: attempt.verifier,
          expectedState: attempt.state,
          expectedNonce: attempt.nonce,
          idTokenExpected: true,
        },
      );
      const claims = response.claims();
      if (
        !claims ||
        typeof claims.sub !== "string" ||
        !claims.sub ||
        claims.sub.length > 255 ||
        typeof claims.email !== "string" ||
        !claims.email.trim() ||
        claims.email_verified !== true
      ) {
        console.error(
          JSON.stringify({
            event: "oidc_callback_guard_failed",
            guard: "claims",
          }),
        );
        return fail();
      }
      const session = await store.issue(
        claims.iss,
        claims.sub,
        emailLookupHmac(config.emailLookupHmacSecret, claims.email),
        readCookie(request.headers.cookie, sessionCookie),
      );
      if (!session) {
        console.error(
          JSON.stringify({
            event: "oidc_callback_guard_failed",
            guard: "session",
          }),
        );
        return fail();
      }
      return reply
        .header("Set-Cookie", cookie(sessionCookie, session, sessionSeconds))
        .redirect(config.appOrigin + "/app");
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "oidc_callback_failed",
          code: (error as { code?: string })?.code,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return fail();
    }
  });

  server.get(prefix + "/session", async (request, reply) => {
    const session = readCookie(request.headers.cookie, sessionCookie);
    try {
      const user = store && session ? await store.user(session) : undefined;
      if (!user || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      return { userId: user.id, csrfToken: csrfToken(session) };
    } catch {
      return reply.code(503).send({ code: "AUTH_SERVICE_UNAVAILABLE" });
    }
  });

  server.post(prefix + "/logout", async (request, reply) => {
    const session = readCookie(request.headers.cookie, sessionCookie);
    if (!config || !store || !session)
      return reply.code(401).send({ code: "UNAUTHENTICATED" });
    if (
      request.headers.origin !== config.appOrigin ||
      !validCsrf(session, request.headers["x-csrf-token"])
    ) {
      return reply.code(403).send({ code: "CSRF_REJECTED" });
    }
    try {
      await store.revoke(session);
      return reply
        .header("Set-Cookie", cookie(sessionCookie, "", 0))
        .code(204)
        .send();
    } catch {
      return reply.code(503).send({ code: "AUTH_SERVICE_UNAVAILABLE" });
    }
  });
}
