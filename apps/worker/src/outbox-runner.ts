import { Pool } from "pg";
import { createNritaxAdapter, type NritaxEnv } from "./nritax.js";
import { runOutboxCycle, type OutboxDb } from "./outbox.js";

export type OutboxRunnerOptions = {
  databaseUrl: string;
  env: NritaxEnv;
  intervalMs: number;
  batchSize: number;
  leaseSeconds: number;
  log: (event: Record<string, unknown>) => void;
};

// Runs the outbox cycle on a timer, through the engagement worker role. It opens
// no connection and claims nothing unless the NRITAX.AI connector is enabled.
export function startOutboxRunner(options: OutboxRunnerOptions): {
  stop: () => Promise<void>;
} {
  const adapter = createNritaxAdapter(options.env);
  if (!adapter.enabled) {
    options.log({ event: "outbox_idle", reason: "NRITAX_AI_DISABLED" });
    return { stop: async () => {} };
  }

  const pool = new Pool({ connectionString: options.databaseUrl, max: 2 });
  const db: OutboxDb = {
    query: async <T>(sql: string, params: unknown[]) => {
      const result = await pool.query(sql, params);
      return { rows: result.rows as T[] };
    },
  };
  const worker = `nritax-outbox:${process.pid}`;
  let busy = false;
  let stopped = false;

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const result = await runOutboxCycle({
        db,
        adapter,
        worker,
        batchSize: options.batchSize,
        leaseSeconds: options.leaseSeconds,
      });
      if (result.status === "RAN" && result.claimed > 0) {
        options.log({ event: "outbox_cycle", worker, ...result });
      }
    } catch (error) {
      options.log({
        event: "outbox_cycle_failed",
        worker,
        message:
          error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => void tick(), options.intervalMs);
  options.log({ event: "outbox_started", worker });
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await pool.end();
    },
  };
}
