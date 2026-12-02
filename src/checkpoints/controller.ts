import { defineTool } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import { captureSource, type SourceSnapshot } from "../preview/source.ts";
import { assertExecution, executionFor } from "../runs/context.ts";
import { loadCheckpoints, saveCheckpoints, loadState } from "../state.ts";
import { planSteps, validateSteps } from "../spec/steps.ts";
import { CheckFailure, classifyFailure } from "../orchestration/failures.ts";
import { textResult } from "../agents/shared.ts";
import type { Spec } from "../types.ts";
import { runCheckpointChecks, type CheckpointInput } from "./runner.ts";
import type { CheckpointReport, CheckpointState } from "./types.ts";

const MAX_ATTEMPTS = 3;

// Retain source identities across resume without copying application contents into state.
function fileHashes(source: SourceSnapshot): Record<string, string> {
  return Object.fromEntries([...source.files].map(([name, body]) => [name, createHash("sha256").update(body).digest("hex")]));
}

// Gate sequential plan completion with durable, revision-bound check evidence.
export function createCheckpoints(o: {
  projectDir: string;
  spec: Spec;
  changes: string | null;
  repair: boolean;
  check?: (input: CheckpointInput) => Promise<CheckpointReport>;
  onProgress?: (message: string) => void;
}) {
  const problems = validateSteps(o.spec);
  if (problems.length) throw new Error(`Invalid checkpoint plan: ${problems.join("; ")}`);
  const snapshot = () => captureSource(join(o.projectDir, "app"));
  const execution = executionFor(o.projectDir);
  const job = createHash("sha256").update(JSON.stringify([loadState(o.projectDir).specVersion, o.spec, o.changes])).digest("hex");
  const saved = loadCheckpoints(o.projectDir);
  const state: CheckpointState = saved?.job === job ? saved : {
    job, steps: planSteps(o.spec).map(plan => ({ plan, status: "pending", attempts: [] })),
  };
  if (!state.steps.length) throw new Error("A checkpoint plan must contain at least one step.");
  state.sourceFiles ??= fileHashes(snapshot());
  const attempts = new Map<string, number>();
  let checking = false;
  const persist = () => saveCheckpoints(o.projectDir, state);
  for (const step of state.steps) {
    if (o.repair) { step.status = "pending"; step.revision = undefined; }
    else if (step.status !== "passed") step.status = "pending";
  }
  const activate = () => {
    const next = state.steps.find(step => step.status !== "passed");
    if (next?.status === "pending") next.status = "active";
    return next;
  };
  activate();
  persist();

  const status = () => ({
    steps: state.steps.map(step => {
      const latest = step.attempts.at(-1);
      return { id: step.plan.id, objective: step.plan.objective, status: step.status, revision: step.revision,
        attempts: attempts.get(step.plan.id) ?? 0,
        ...((step.status === "failed" || step.status === "blocked") && latest ? { failure: {
          kind: latest.failureKind ?? "application", revision: latest.revision,
          checks: latest.checks.filter(check => check.status === "fail"), fingerprint: latest.fingerprint,
          attempts_remaining: Math.max(0, MAX_ATTEMPTS - (attempts.get(step.plan.id) ?? 0)), stop_reason: latest.stopReason,
        } } : {}),
      };
    }),
    next_step: activate()?.plan.id ?? null,
    coverage: "Checkpoint passes are provisional; final independent verification remains required.",
  });
  const complete = () => {
    const revision = snapshot().revision;
    return state.steps.every(step => step.status === "passed" && step.revision === revision);
  };

  const tool = defineTool({
    name: "complete_step", label: "Verify plan step",
    description: "Verify the active plan step. Wait for host checks; repair failures before proceeding. A pass is provisional until final verification.",
    parameters: Type.Object({ step_id: Type.String({ minLength: 1, maxLength: 50 }), summary: Type.String({ minLength: 1, maxLength: 2000 }) }),
    async execute(_id, { step_id, summary }, signal) {
      assertExecution(o.projectDir);
      signal?.throwIfAborted();
      if (!summary.trim()) throw new Error("Summarize the work ready for verification.");
      if (checking) throw new Error("A checkpoint is already checking; wait for its result.");
      const active = activate();
      const step = active ?? state.steps.at(-1)!;
      if (step.plan.id !== step_id) throw new Error(`Step ${step_id} is locked or unknown. Complete ${step.plan.id} first.`);
      if (step.status === "blocked") return { ...textResult(JSON.stringify(status())), isError: true, terminate: true };
      if (step.plan.dependsOn.some(id => !state.steps.some(item => item.plan.id === id && item.status === "passed"))) {
        throw new Error(`Step ${step_id} has unverified dependencies.`);
      }
      if (complete()) return { ...textResult(JSON.stringify(status())), terminate: true };
      checking = true;
      const before = snapshot();
      const sourceFiles = fileHashes(before);
      const changedFiles = [...new Set([...Object.keys(state.sourceFiles!), ...Object.keys(sourceFiles)])]
        .filter(name => state.sourceFiles![name] !== sourceFiles[name]);
      const index = state.steps.indexOf(step);
      const count = (attempts.get(step_id) ?? 0) + 1;
      attempts.set(step_id, count);
      const attempt = {
        revision: before.revision, changedFiles, summary: summary.trim(), at: Date.now(), durationMs: 0,
        checks: [{ name: "checkpoint execution", status: "untested" as const, evidence: "Check did not finish; retry after resume." }],
      };
      step.status = "checking";
      step.attempts = [...step.attempts.slice(-99), attempt];
      persist();
      o.onProgress?.(`checkpoint ${step_id}: checking revision ${before.revision}`);
      try {
        const signals = [signal, execution?.signal].filter((item): item is AbortSignal => !!item);
        const combined = signals.length ? AbortSignal.any(signals) : undefined;
        let report: CheckpointReport;
        try {
          report = await (o.check ?? (input => runCheckpointChecks(o.projectDir, input)))({
            spec: o.spec, steps: state.steps.slice(0, index + 1).map(item => item.plan), changedFiles, signal: combined, revision: before.revision,
          });
        } catch (error) {
          combined?.throwIfAborted();
          assertExecution(o.projectDir);
          const failure = error instanceof Error ? error : new Error(String(error));
          report = { checks: [{ name: "checkpoint execution", status: "fail", evidence: failure.message.slice(-4000),
            ...(failure instanceof CheckFailure ? { detail: failure.evidence } : {}) }], failureKind: classifyFailure(failure).kind };
        }
        combined?.throwIfAborted();
        assertExecution(o.projectDir);
        if (!report.checks.some(check => check.status === "pass")) {
          report.checks.push({ name: "check coverage", status: "fail", evidence: "No executable check passed." });
        }
        const testedRevision = report.revision ?? before.revision;
        const after = snapshot();
        if (after.revision !== testedRevision) {
          report.checks.push({ name: "source stability", status: "fail", evidence: "Source changed during checkpoint checks; retry against stable source." });
        }
        const failed = report.checks.some(check => check.status === "fail");
        if (failed) report.failureKind ??= "application";
        report.fingerprint = failed ? createHash("sha256").update(JSON.stringify(report.checks
          .filter(check => check.status === "fail").map(check => [check.name, check.detail ?? check.evidence]))).digest("hex").slice(0, 16) : undefined;
        const previous = step.attempts.at(-2);
        const noProgress = count > 1 && previous?.revision === testedRevision && previous.fingerprint === report.fingerprint;
        const external = report.failureKind && report.failureKind !== "application";
        report.stopReason = failed ? external ? "external_blocker" : noProgress ? "no_progress" : count >= MAX_ATTEMPTS ? "attempt_limit" : undefined : undefined;
        step.status = failed ? report.stopReason ? "blocked" : "failed" : "passed";
        Object.assign(attempt, report, { revision: testedRevision, durationMs: Date.now() - attempt.at });
        if (!failed) {
          for (const previous of state.steps.slice(0, index + 1)) previous.revision = testedRevision;
          state.sourceFiles = fileHashes(after);
          activate();
        }
        persist();
        o.onProgress?.(`checkpoint ${step_id}: ${step.status} (${attempt.durationMs}ms)`);
        return {
          ...textResult(JSON.stringify({ step_id, status: step.status, revision: testedRevision, checks: report.checks,
            failureKind: report.failureKind, attempts_remaining: Math.max(0, MAX_ATTEMPTS - count),
            fingerprint: report.fingerprint, stop_reason: report.stopReason,
            next_action: step.status === "blocked" ? "resolve_blocker_then_resume" : failed ? "repair_current_step" : "continue", ...status() })),
          isError: failed, ...(!failed || step.status === "blocked" ? { terminate: true } : {}),
        };
      } finally { checking = false; }
    },
  });
  return { tool, status, complete };
}
