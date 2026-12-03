import type { ConnectorAdapter, SendOutcome } from "./nritax.js";
import { ConnectorDisabledError } from "./nritax.js";

// Minimal query surface. The runtime passes a pooled client; tests pass a fake.
// Every statement here is a guarded worker function from the S5 migration, or a
// read the worker role is granted on the dispatched draft.
export type OutboxDb = {
  query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[],
  ): Promise<{ rows: T[] }>;
};

export type CycleResult =
  | { status: "DISABLED"; claimed: 0 }
  | {
      status: "RAN";
      claimed: number;
      sent: number;
      failed: number;
      unknown: number;
    };

type Claimed = {
  outbox_id: string;
  tenant_id: string;
  dispatch_authorization_id: string;
  attempts: number;
};

type Message = { destination: string; payload: string };

// One pass of the outbox loop. Nothing is claimed while the connector is
// disabled, so a disabled deployment cannot advance any row. Each claimed row is
// sent once, and the outcome is recorded against the lease that claimed it.
export async function runOutboxCycle(options: {
  db: OutboxDb;
  adapter: ConnectorAdapter;
  worker: string;
  batchSize: number;
  leaseSeconds: number;
}): Promise<CycleResult> {
  const { db, adapter, worker, batchSize, leaseSeconds } = options;
  if (!adapter.enabled) return { status: "DISABLED", claimed: 0 };

  // Leases whose holder vanished become UNKNOWN_OUTCOME, never a silent retry.
  await db.query("SELECT engagement_expire_leases()", []);
  const { rows } = await db.query<Claimed>(
    "SELECT outbox_id, tenant_id, dispatch_authorization_id, attempts FROM engagement_claim_outbox($1,$2,$3)",
    [worker, batchSize, leaseSeconds],
  );

  let sent = 0;
  let failed = 0;
  let unknown = 0;
  for (const row of rows) {
    const { rows: messages } = await db.query<Message>(
      "SELECT d.destination, d.payload FROM dispatch_authorization a JOIN engagement_draft d ON d.id = a.draft_id AND d.tenant_id = a.tenant_id WHERE a.id = $1 AND a.tenant_id = $2",
      [row.dispatch_authorization_id, row.tenant_id],
    );
    let outcome: SendOutcome;
    if (messages.length !== 1) {
      outcome = {
        outcome: "NOT_SENT",
        error: "dispatch authorization not found",
      };
    } else {
      try {
        outcome = await adapter.send({
          outboxId: row.outbox_id,
          tenantId: row.tenant_id,
          dispatchAuthorizationId: row.dispatch_authorization_id,
          destination: messages[0].destination,
          payload: messages[0].payload,
        });
      } catch (error) {
        // A disabled adapter sends nothing. Anything else may have reached the
        // provider, so it is recorded as UNKNOWN_OUTCOME.
        outcome =
          error instanceof ConnectorDisabledError
            ? { outcome: "NOT_SENT", error: error.message }
            : {
                outcome: "UNKNOWN",
                error:
                  error instanceof Error
                    ? error.message.slice(0, 300)
                    : "send failed",
              };
      }
    }

    const reference =
      outcome.outcome === "SENT" ? outcome.providerReference : null;
    const detail = outcome.outcome === "SENT" ? null : outcome.error;
    await db.query("SELECT engagement_record_outcome($1,$2,$3,$4,$5)", [
      worker,
      row.outbox_id,
      outcome.outcome,
      reference,
      detail,
    ]);
    if (outcome.outcome === "SENT") sent += 1;
    else if (outcome.outcome === "UNKNOWN") unknown += 1;
    else failed += 1;
  }
  return { status: "RAN", claimed: rows.length, sent, failed, unknown };
}
