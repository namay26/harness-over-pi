import type { ExecutionContext } from "../runs/context.ts";
import { RunStore, type Lease, type Run, type RunStatus } from "../runs/store.ts";
import type { TaskDecision } from "../orchestration/policy.ts";
import { classifyFailure } from "../orchestration/failures.ts";
import { recordOutcome, listOutcomes, type Outcome, type OutcomeCategory } from "./outcomes.ts";
import { metricTotals, newMetrics, type RunMetrics } from "./metrics.ts";

export interface AttemptSnapshot {
  task?: TaskDecision;
  metrics?: RunMetrics;
  observation?: ExecutionContext["observation"];
  feedback?: ExecutionContext["feedback"];
}

// Derive project-local categories without retaining raw requests in telemetry records.
export function outcomeCategory(task?: TaskDecision, status?: RunStatus): OutcomeCategory {
  if (!task) return status === "interrupted" ? "interrupted" : "general";
  if (task.route === "discussion") return "discussion";
  if (task.risks.includes("deployment")) return "deployment";
  if (task.risks.includes("authorization")) return "isolation";
  if (task.risks.includes("authentication")) return "authentication";
  if (/\b(document|reference|design|pdf)\b|ref_[a-f0-9]+/i.test(task.request)) return "references";
  if (/\b(colou?r|background|font|spacing|padding|margin|css|style|styling|typography)\b/i.test(task.request)) return "visual";
  if (/\b(create|add|edit|delete|list|crud|notes|tasks|records)\b/i.test(task.request)) return "crud";
  return "general";
}

// Record an attempt without mistaking scope approval or command completion for verified delivery.
export function finishOutcome(store: RunStore, lease: Lease, run: Run, snapshot: AttemptSnapshot, status: RunStatus, error?: string, now = Date.now()): Outcome {
  const metrics = snapshot.metrics ?? newMetrics(run.updatedAt);
  const observation = snapshot.observation;
  return recordOutcome(store, lease, {
    runId: run.id, attempt: run.attempt, at: now, category: outcomeCategory(snapshot.task, status),
    policy: snapshot.task?.policy ?? "unclassified", route: snapshot.task?.route ?? "feature", status,
    verified: status === "complete" && observation?.verified === true, results: observation?.results ?? [],
    repairs: observation?.repairs ?? 0, runtimeMs: Math.max(0, now - metrics.startedAt),
    ...metricTotals(metrics), userSignal: "unknown",
    failureKind: observation?.failureKind ?? (error && status !== "cancelled" ? classifyFailure(error).kind : undefined),
    scopeApprovals: snapshot.feedback?.scopeApprovals ?? 0, scopeCorrections: snapshot.feedback?.scopeCorrections ?? 0,
    telemetryComplete: !!snapshot.metrics && status !== "interrupted",
    adaptationEligible: snapshot.task?.baselineVerified === true && snapshot.task.risks.length === 0 && !!observation
      && ["complete", "failed", "waiting"].includes(status) && (!observation.failureKind || observation.failureKind === "application"),
  });
}

// Retain interrupted attempt measurements after crash recovery without claiming verification success.
export function recoverOutcomes(store: RunStore, lease: Lease): void {
  const recorded = new Set(listOutcomes(store).map((item) => `${item.runId}:${item.attempt}`));
  for (const run of store.pending().filter((item) => item.status === "interrupted")) {
    if (recorded.has(`${run.id}:${run.attempt}`)) continue;
    const snapshot = store.getValue<AttemptSnapshot>(`attempt:${run.id}:${run.attempt}`);
    finishOutcome(store, lease, run, snapshot ?? {}, "interrupted", run.error);
  }
}
