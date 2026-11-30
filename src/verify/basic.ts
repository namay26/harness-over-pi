// Plain code checks, no model. The real tools are called directly so that an
// edited package.json script cannot turn a check into a no-op.
import { usesSupabase, requireSupabase, writeSupabaseRuntime } from "../backend/supabase.ts";
import { PUSH_SCHEMA, schemaApplied, usesManagedPostgres } from "../sandbox/database.ts";
import { compose, waitForWeb } from "../sandbox/docker.ts";
import { captureSource } from "../preview/source.ts";
import { executionFor } from "../runs/context.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";

export type CheckResult = { ok: true; url: string; revision?: string } | { ok: false; step: string; output: string };

const TAIL = 4000;
const APP_STEPS = [
  ["npm", "install"],
  PUSH_SCHEMA,
  ["npx", "--no-install", "tsc", "--noEmit"],
  ["npx", "--no-install", "next", "build"],
];

export async function runBasicChecks(dir: string, exec = compose, probe = waitForWeb, options: { mode?: "full" | "visual" } = {}): Promise<CheckResult> {
  const supabase = usesSupabase(dir);
  const managedPostgres = usesManagedPostgres(dir);
  if (supabase) { requireSupabase(dir, "development"); writeSupabaseRuntime(dir); }
  const visual = options.mode === "visual" && existsSync(join(dir, "app", "node_modules"));
  const run = (args: string[]) => exec(dir, args, { timeoutMs: 900_000 });
  /** Docker itself failing is not something the builder can fix. */
  const must = async (args: string[]) => {
    const { code, output } = await run(args);
    if (code !== 0) throw new Error(`docker compose ${args.join(" ")} failed:\n${output.slice(-TAIL)}`);
  };

  if (managedPostgres) await must(["up", "-d", "--wait", "db"]);
  let revision: string | undefined;
  for (const command of APP_STEPS) {
    if (!managedPostgres && command === PUSH_SCHEMA) continue;
    if (visual && (command === PUSH_SCHEMA || command[0] === "npm")) continue;
    if (command.includes("build") && existsSync(join(dir, "app"))) revision = captureSource(join(dir, "app")).revision;
    const { code, output } = await run(["run", "--rm", "shell", ...command]);
    const failed = code !== 0 || (command === PUSH_SCHEMA && !schemaApplied(output));
    if (failed) return { ok: false, step: command.join(" "), output: output.slice(-TAIL) };
    if (revision && captureSource(join(dir, "app")).revision !== revision) return { ok: false, step: "source changed during build", output: "Run the checks again against stable source." };
  }
  await must(["up", "-d", "--force-recreate", "web"]);
  const { url, status } = await probe(executionFor(dir)?.signal);
  if (status >= 200 && status < 400) return { ok: true, url, ...(revision ? { revision } : {}) };
  const { output } = await run(["logs", "--no-color", "--tail", "60", "web"]);
  const step = status === 0 ? "preview did not answer" : `GET / returned ${status}`;
  return { ok: false, step, output: output.slice(-TAIL) };
}
