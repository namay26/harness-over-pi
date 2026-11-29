import { usesSupabase } from "../backend/supabase.ts";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compose } from "../sandbox/docker.ts";
import { TEST_DB } from "../sandbox/testApp.ts";

// Query the isolated test database with read-only transactions and server-side limits.
export async function queryDatabase(dir: string, sql: string, exec = compose, signal?: AbortSignal): Promise<string> {
  if (usesSupabase(dir)) throw new Error("Supabase SQL inspection is unavailable in this MVP. Inspect app/supabase SQL and browser evidence; local Postgres is not this application backend.");
  if (!sql.trim() || sql.length > 12_000) throw new Error("SQL must contain between 1 and 12000 characters.");
  if (sql.includes("\\")) throw new Error("SQL only: backslashes are not allowed.");
  const { code, output } = await exec(dir, ["exec", "-T", "-e", "PGPASSWORD=reader", "-e",
    "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000", "db",
    "psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", "reader", "-d", TEST_DB, "-c", sql],
  { timeoutMs: 10_000, signal });
  if (code !== 0) throw new Error(`Database inspection failed:\n${output.slice(-6000)}`);
  return output.slice(-6000);
}

// Expose read-only SQL and schema inspection against the verifier's database.
export function createDatabaseTools(dir: string, exec = compose) {
  return [
    defineTool({
      name: "db_query", label: "Database query", description: "Run bounded read-only SQL against the isolated test database.",
      parameters: Type.Object({ sql: Type.String({ minLength: 1, maxLength: 12_000 }) }),
      async execute(_id, { sql }, signal) {
        return { content: [{ type: "text" as const, text: await queryDatabase(dir, sql, exec, signal) }], details: {} };
      },
    }),
    defineTool({
      name: "db_schema", label: "Database schema", description: "Inspect public table names, columns and types in the isolated test database.",
      parameters: Type.Object({}),
      async execute(_id, _params, signal) {
        const sql = "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns "
          + "WHERE table_schema = 'public' ORDER BY table_name, ordinal_position LIMIT 200";
        return { content: [{ type: "text" as const, text: await queryDatabase(dir, sql, exec, signal) }], details: {} };
      },
    }),
  ];
}
