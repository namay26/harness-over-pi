import { captureSource, writeSource } from "../preview/source.ts";
import { assertExecution } from "../runs/context.ts";
import { usesSupabase, requireSupabase, writeSupabaseRuntime, resetSupabaseTest } from "../backend/supabase.ts";
import { compose } from "./docker.ts";
import { PUSH_SCHEMA, schemaApplied, usesManagedPostgres } from "./database.ts";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export const TEST_DB = "app_test";
export const TEST_SERVICE = "web-test";

// Reset only the isolated test upload directory, never preview uploads.
function emptyTestUploads(dir: string): void {
  const path = join(dir, ".builder", "test-uploads");
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error("Test upload directory must not be a symlink.");
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Gives browser tests an empty database and their own server, leaving the preview's data alone. */
export async function resetTestApp(dir: string, exec = compose): Promise<void> {
  if (usesSupabase(dir)) {
    requireSupabase(dir, "test");
    writeSupabaseRuntime(dir);
    await resetSupabaseTest(dir);
    const source = captureSource(join(dir, "app"));
    const testApp = join(dir, ".builder", "supabase-test", "app");
    assertExecution(dir);
    writeSource(testApp, source);
    const build = await exec(dir, ["run", "--rm", "-T", "supabase-test-build"], { timeoutMs: 900_000 });
    if (build.code !== 0) throw new Error("Could not build the isolated Supabase test app. Check test runtime configuration.");
    if (captureSource(testApp).revision !== source.revision) throw new Error("Supabase test source changed during build; verify stable source again.");
    const result = await exec(dir, ["up", "-d", "--wait", "--force-recreate", TEST_SERVICE], { timeoutMs: 600_000 });
    if (result.code !== 0) throw new Error("Could not prepare the Supabase test application.");
    return;
  }
  if (!usesManagedPostgres(dir)) {
    emptyTestUploads(dir);
    const result = await exec(dir, ["up", "-d", "--wait", "--force-recreate", TEST_SERVICE], { timeoutMs: 600_000 });
    if (result.code !== 0) throw new Error(`Could not prepare the custom test application:\n${result.output.slice(-2000)}`);
    return;
  }
  const run = async (args: string[], ok = (_output: string) => true) => {
    const { code, output } = await exec(dir, args, { timeoutMs: 600_000 });
    if (code !== 0 || !ok(output)) throw new Error(`Could not prepare the test app:\n${output.slice(-2000)}`);
  };
  const psql = (database: string, ...statements: string[]) => run(["exec", "-T", "db",
    "psql", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", database, ...statements.flatMap((s) => ["-c", s])]);

  await run(["up", "-d", "--wait", "db"]);
  await psql("app", `DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`, `CREATE DATABASE ${TEST_DB}`);
  await psql(TEST_DB, "GRANT USAGE ON SCHEMA public TO reader",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO reader");
  if (usesManagedPostgres(dir)) {
    await run(["run", "--rm", "-T", "-e", `DATABASE_URL=postgres://app:app@db:5432/${TEST_DB}`, "shell", ...PUSH_SCHEMA],
      schemaApplied);
  }
  emptyTestUploads(dir);
  await run(["up", "-d", "--wait", "--force-recreate", TEST_SERVICE]);
}

const EMPTY_TABLES = `DO $$ DECLARE t text; BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('TRUNCATE TABLE %I RESTART IDENTITY CASCADE', t);
  END LOOP;
END $$`;

export async function emptyTestTables(dir: string, exec = compose): Promise<void> {
  if (usesSupabase(dir)) { await resetSupabaseTest(dir); return; }
  if (!usesManagedPostgres(dir)) { emptyTestUploads(dir); return; }
  const { code, output } = await exec(dir,
    ["exec", "-T", "db", "psql", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", TEST_DB, "-c", EMPTY_TABLES]);
  if (code !== 0) throw new Error(`Could not empty the test database:\n${output.slice(-2000)}`);
  emptyTestUploads(dir);
}
