import { captureSource } from "../preview/source.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { usesSupabase, requireSupabase, writeSupabaseRuntime } from "../backend/supabase.ts";
import { compose } from "../sandbox/docker.ts";
import { usesManagedPostgres, PUSH_SCHEMA, schemaApplied } from "../sandbox/database.ts";
import { missingTests, runTests } from "../verify/runner.ts";
import { CheckFailure, classifyFailure } from "../orchestration/failures.ts";
import type { PlanStep, Spec } from "../types.ts";
import type { CheckpointReport } from "./types.ts";

export interface CheckpointInput {
  spec: Spec;
  steps: PlanStep[];
  changedFiles: string[];
  signal?: AbortSignal;
  revision?: string;
}

// Run host-selected checks for the completed prefix without trusting builder test claims.
export async function runCheckpointChecks(dir: string, input: CheckpointInput, exec = compose): Promise<CheckpointReport> {
  const initial = captureSource(join(dir, "app"));
  if (input.revision && initial.revision !== input.revision) throw new Error("Source changed before checkpoint checks; retry against stable source.");
  const execute: typeof compose = (project, args, options = {}) => exec(project, args, { ...options,
    signal: input.signal && options.signal ? AbortSignal.any([input.signal, options.signal]) : input.signal ?? options.signal });
  const checks: CheckpointReport["checks"] = [];
  const report: CheckpointReport = { checks };
  const run = async (name: string, args: string[], accept = (_output: string) => true) => {
    input.signal?.throwIfAborted();
    const { code, output } = await execute(dir, args, { timeoutMs: 600_000, signal: input.signal });
    const ok = code === 0 && accept(output);
    checks.push({ name, status: ok ? "pass" : "fail", evidence: output.slice(-4000), ...(!ok ? {
      detail: { operation: name, expected: "Command succeeds and its output passes the host check", observed: `Exit ${code}: ${output.slice(-2000)}` },
    } : {}) });
    if (!ok) report.failureKind = /Container [^\n]+ (?:Creating|Starting)\s*$/.test(output.trim())
      ? "environment" : classifyFailure(output).kind;
    return ok;
  };
  const shell = (command: string[]) => ["run", "--rm", "-T", "shell", ...command];
  const dependencyChange = input.changedFiles.some(file => /^(package(?:-lock)?\.json|npm-shrinkwrap\.json)$/.test(file));
  if (dependencyChange || !existsSync(join(dir, "app", "node_modules"))) {
    if (!await run("dependencies", shell(["npm", "install"]))) return report;
  }
  const prepared = captureSource(join(dir, "app"));
  const changed = [...new Set([...initial.files.keys(), ...prepared.files.keys()])].filter(name => {
    const old = initial.files.get(name);
    const current = prepared.files.get(name);
    return !old || !current || !old.equals(current);
  });
  if (changed.some(name => name !== "package-lock.json")) {
    checks.push({ name: "setup source stability", status: "fail", evidence: "Source changed during dependency setup; retry against stable source." });
    return report;
  }
  report.revision = prepared.revision;
  if (usesSupabase(dir)) { requireSupabase(dir, "development"); writeSupabaseRuntime(dir); }
  if (!await run("typecheck", shell(["npx", "--no-install", "tsc", "--noEmit"]))) return report;
  const schemaChange = input.changedFiles.some(file => /^(src\/db\/|drizzle\.|supabase\/)/.test(file));
  if (schemaChange || input.steps.some(step => step.check === "schema")) {
    if (usesManagedPostgres(dir)) {
      if (!await run("database readiness", ["up", "-d", "--wait", "db"])) return report;
      if (!await run("schema", shell(PUSH_SCHEMA), schemaApplied)) return report;
    } else {
      checks.push({ name: "schema runtime", status: "untested", evidence: "No managed local schema check; configured backend acknowledgements and final verification still apply." });
    }
  }
  const ids = [...new Set(input.steps.flatMap(step => step.deliverableIds))];
  const missing = new Set(missingTests(join(dir, "e2e"), input.spec));
  const available = ids.filter(id => !missing.has(id));
  if (available.length) {
    if (!usesSupabase(dir) && !await run("browser application build", shell(["npx", "--no-install", "next", "build"]))) return report;
    let results;
    try { results = await runTests(dir, input.spec, execute, { ids: available }); }
    catch (error) {
      input.signal?.throwIfAborted();
      const failure = error instanceof Error ? error : new Error(String(error));
      checks.push({ name: "browser setup or execution", status: "fail", evidence: failure.message.slice(-4000),
        ...(failure instanceof CheckFailure ? { detail: failure.evidence } : {}) });
      report.failureKind = classifyFailure(failure, "verify").kind;
      return report;
    }
    for (const result of results) checks.push({ name: `browser ${result.id}`, status: result.status, evidence: result.evidence });
    const failed = results.find(result => result.status !== "pass");
    if (failed) {
      report.failureKind = classifyFailure(failed.evidence, "verify").kind;
      checks.push({ name: "existing browser coverage", status: "fail", evidence: failed.evidence });
    }
  }
  for (const id of ids.filter(id => missing.has(id))) {
    checks.push({ name: `browser ${id}`, status: "untested", evidence: "No independent browser test exists yet; checkpoint checks do not establish deliverable correctness. Final verification is required." });
  }
  return report;
}
