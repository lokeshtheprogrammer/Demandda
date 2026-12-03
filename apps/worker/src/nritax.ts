// NRITAX.AI connector. It is inert unless the operator enables it AND supplies a
// base URL and token. Without that it is visibly DISABLED: `enabled` is false,
// `send` throws, and the outbox loop claims nothing. T-30 stays BLOCKED until the
// provider authorizes the integration; nothing here sends anything by default.

export type SendOutcome =
  | { outcome: "SENT"; providerReference: string }
  | { outcome: "NOT_SENT"; error: string }
  | { outcome: "UNKNOWN"; error: string };

export type OutboundMessage = {
  outboxId: string;
  tenantId: string;
  dispatchAuthorizationId: string;
  destination: string;
  payload: string;
};

export interface ConnectorAdapter {
  readonly provider: "NRITAX_AI";
  readonly enabled: boolean;
  send(message: OutboundMessage): Promise<SendOutcome>;
}

export class ConnectorDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorDisabledError";
  }
}

export type NritaxEnv = {
  NRITAX_AI_ENABLED?: string;
  NRITAX_AI_BASE_URL?: string;
  NRITAX_AI_TOKEN?: string;
};

export type Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

export function createNritaxAdapter(
  env: NritaxEnv,
  fetchImpl: Fetch = fetch as unknown as Fetch,
  timeoutMs = 10_000,
): ConnectorAdapter {
  const baseUrl = env.NRITAX_AI_BASE_URL ?? "";
  const token = env.NRITAX_AI_TOKEN ?? "";
  const enabled =
    env.NRITAX_AI_ENABLED === "true" && baseUrl !== "" && token !== "";

  return {
    provider: "NRITAX_AI",
    enabled,
    async send(message) {
      if (!enabled) {
        throw new ConnectorDisabledError(
          "NRITAX.AI connector is disabled: authorization or credentials are missing",
        );
      }
      // Once the request leaves, a failure we cannot classify is UNKNOWN_OUTCOME.
      let response: Awaited<ReturnType<Fetch>>;
      try {
        response = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/v1/outbox`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            "idempotency-key": message.outboxId,
          },
          body: JSON.stringify({
            tenantId: message.tenantId,
            dispatchAuthorizationId: message.dispatchAuthorizationId,
            destination: message.destination,
            payload: message.payload,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        return {
          outcome: "UNKNOWN",
          error:
            error instanceof Error
              ? error.message.slice(0, 300)
              : "transport failure",
        };
      }
      if (response.status >= 200 && response.status < 300) {
        const body = (await response.json().catch(() => ({}))) as {
          id?: unknown;
        };
        const reference =
          typeof body.id === "string" ? body.id.slice(0, 120) : "";
        if (reference === "") {
          return {
            outcome: "UNKNOWN",
            error: "accepted without a provider reference",
          };
        }
        return { outcome: "SENT", providerReference: reference };
      }
      // Throttling and server errors may still have been processed: unknown.
      if (
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        return {
          outcome: "UNKNOWN",
          error: `provider status ${response.status}`,
        };
      }
      // Any other rejection means the provider definitely did not send it.
      return {
        outcome: "NOT_SENT",
        error: `provider rejected with ${response.status}`,
      };
    },
  };
}
