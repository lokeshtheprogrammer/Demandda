import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { postgresLeaseStore } from "../dist/lease-store.js";
import { postgresGates } from "../dist/gates.js";
import { postgresRescoreStore } from "../dist/rescore.js";

// Runs against live PostgreSQL as the engagement worker role when
// DEMANDDA_TEST_WORKER_DATABASE_URL is set (CI provides it). It proves the lease
// store, gates and scheduler read path work through the real guarded functions.
const workerUrl = process.env.DEMANDDA_TEST_WORKER_DATABASE_URL;
const skip = workerUrl ? false : "DEMANDDA_TEST_WORKER_DATABASE_URL not set";

// Synthetic identifiers that no fixture uses.
const unknownTenant = "99999999-9999-4999-8999-999999999999";
const unknownRun = "98888888-8888-4888-8888-888888888888";

test(
  "the lease store, gates and scheduler read path run against live Postgres",
  { skip },
  async () => {
    const pool = new Pool({ connectionString: workerUrl, max: 1 });
    try {
      const query = (sql, params) => pool.query(sql, params);

      // The lease store reads no run for an unknown tenant and never leaks another tenant's run.
      const store = postgresLeaseStore({ query });
      assert.equal(await store.currentRun(unknownTenant, unknownRun), null);

      // The tenant gate refuses an unknown tenant, and the refusal is a decision, not an error.
      const gates = postgresGates({ query });
      assert.deepEqual(await gates.tenant(unknownTenant), {
        allowed: false,
        code: "TENANT_NOT_FOUND",
      });

      // Stranded-run and due-schedule reads run under forced RLS and return rows, or none.
      assert.ok(Array.isArray(await gates.strandedRuns(10)));
      const due = await query(
        "SELECT due_tenant_id FROM public.worker_due_schedules($1::integer)",
        [10],
      );
      assert.ok(Array.isArray(due.rows));

      // Background re-scoring reads due tenants across forced RLS, and refuses
      // to claim or read runs for a tenant that does not exist.
      const rescore = postgresRescoreStore({ query });
      assert.ok(Array.isArray(await rescore.dueTenants(10)));
      assert.deepEqual(
        await rescore.claim(
          unknownTenant,
          "EVENT",
          "live-test",
          "live-test",
          60,
        ),
        { ok: false, code: "TENANT_NOT_FOUND" },
      );
      assert.deepEqual(
        await rescore.candidates(unknownTenant, unknownRun, 1, 10),
        { ok: false, code: "TENANT_NOT_FOUND" },
      );
      await assert.rejects(
        query("SELECT id FROM public.discover_rescore_run LIMIT 1", []),
        { code: "42501" },
      );

      // The worker role has no direct table access to agent runs.
      await assert.rejects(
        query("SELECT id FROM public.agent_run LIMIT 1", []),
        {
          code: "42501",
        },
      );
    } finally {
      await pool.end();
    }
  },
);
