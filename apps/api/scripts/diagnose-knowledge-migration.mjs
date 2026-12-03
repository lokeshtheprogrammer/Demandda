import { readFile } from "node:fs/promises";
import { Pool } from "pg";

const file =
  "../../../packages/db/prisma/migrations/20261210000100_knowledge_hybrid_search/migration.sql";
const sql = await readFile(new URL(file, import.meta.url), "utf8");
const pool = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL });
try {
  await pool.query(sql);
  console.log("Knowledge hybrid-search migration replay succeeded.");
} catch (error) {
  console.error(
    JSON.stringify({
      event: "knowledge_migration_diagnostic",
      code: error?.code,
      message: error instanceof Error ? error.message : String(error),
      detail: error?.detail,
      hint: error?.hint,
      position: error?.position,
      where: error?.where,
    }),
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
