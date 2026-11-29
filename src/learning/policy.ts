import { createHash } from "node:crypto";
import type { TaskDecision, TaskRoute } from "../orchestration/policy.ts";
import { RunStore, type Lease } from "../runs/store.ts";
import { LEARNING_CASES } from "../../evals/learning-cases.ts";
import { listOutcomes, type Outcome } from "./outcomes.ts";
import { applyPolicyPreference, evaluatePolicy, gateCandidate, suiteSourceHash, caseSetHash, type EvaluationReport } from "./evaluate.ts";

export const MIN_EVIDENCE = 5;
interface PolicyVersion {
  id: string;
  visualRoute: "feature" | "small-change";
  evidence: string[];
  createdAt: number;
  evaluation: EvaluationReport;
}
interface PolicyState { active?: string; previous?: string; automatic: boolean; versions: PolicyVersion[] }
const KEY = "learning:policy";

// Count distinct requests once, keeping their latest measured attempt.
function visualObservations(outcomes: Outcome[]): Outcome[] {
  const latest = new Map<string, Outcome>();
  for (const outcome of outcomes.filter((item) => item.category === "visual")) {
    const prior = latest.get(outcome.runId);
    if (!prior || outcome.attempt > prior.attempt || (outcome.attempt === prior.attempt && outcome.at > prior.at)) latest.set(outcome.runId, outcome);
  }
  return [...latest.values()].filter((item) => item.adaptationEligible === true);
}

// Use observed verification success without treating missing feedback as user acceptance.
function success(outcome: Outcome): boolean {
  return outcome.status === "complete" && outcome.verified && outcome.results.length > 0
    && outcome.results.every((result) => result.status === "pass") && outcome.userSignal !== "corrected";
}

// Prefer a faster route only after sufficient distinct, mostly successful observations.
function preferredRoute(outcomes: Outcome[]): TaskRoute {
  const small = outcomes.filter((item) => item.route === "small-change");
  const full = outcomes.filter((item) => item.route === "feature");
  if (small.length < MIN_EVIDENCE) return "feature";
  const rate = small.filter(success).length / small.length;
  const fullRate = full.length >= MIN_EVIDENCE ? full.filter(success).length / full.length : 0;
  return rate >= 0.8 && rate >= fullRate ? "small-change" : "feature";
}

export class LearningPolicy {
  constructor(private store: RunStore, private lease: () => Lease) {}

  status(): PolicyState {
    return this.store.getValue<PolicyState>(KEY) ?? { automatic: true, versions: [] };
  }

  // Generate and evaluate a bounded preference after the bootstrap has enough real observations.
  refresh(): PolicyVersion | undefined {
    const state = this.status();
    if (!state.automatic) return undefined;
    const observations = visualObservations(listOutcomes(this.store));
    if (observations.length < MIN_EVIDENCE) return undefined;
    const visualRoute = preferredRoute(observations) as "feature" | "small-change";
    const active = state.versions.find((version) => version.id === state.active);
    if (active?.visualRoute === visualRoute && gateCandidate({ kind: "policy", candidate: active, evaluation: active.evaluation }).accepted) return undefined;
    const evidence = observations.map((item) => `${item.runId}:${item.attempt}:${item.route}:${item.status}:${item.verified}:${item.userSignal}`).sort();
    const id = `learned-${createHash("sha256").update(JSON.stringify([visualRoute, evidence, suiteSourceHash(), caseSetHash(LEARNING_CASES)])).digest("hex").slice(0, 16)}`;
    const candidate = { id, visualRoute };
    const evaluation = evaluatePolicy(candidate);
    if (!gateCandidate({ kind: "policy", candidate, evaluation }).accepted) return undefined;
    const version: PolicyVersion = { ...candidate, evidence, createdAt: Date.now(), evaluation };
    const versions = [...state.versions.filter((item) => item.id !== id), version].slice(-50);
    this.store.setValue(KEY, { ...state, previous: state.active, active: id, versions }, this.lease());
    return version;
  }

  // Apply only an evaluated preference and preserve the deterministic classification floor.
  select(task: TaskDecision): TaskDecision {
    const state = this.status();
    if (!state.active) return task;
    const active = state.versions.find((version) => version.id === state.active);
    if (!active || !gateCandidate({ kind: "policy", candidate: active, evaluation: active.evaluation }).accepted) {
      return this.conservative(task, "Learned policy evaluation is missing or stale; full checks required.");
    }
    const observations = visualObservations(listOutcomes(this.store));
    const enough = observations.length >= MIN_EVIDENCE;
    if (!enough || (active.visualRoute === "small-change" && preferredRoute(observations) !== "small-change")) {
      return { ...this.conservative(task, "Current outcome evidence is insufficient for the active preference; full checks required."), policy: active.id };
    }
    const selected = applyPolicyPreference(task, active);
    return { ...selected, policy: active.id, reasons: [...selected.reasons,
      `Project-local outcome policy ${active.id}; ${observations.length} distinct visual requests. This is observational evidence, not a measured improvement.`] };
  }

  // Restore the prior version or baseline and pause automatic promotion until explicitly resumed.
  rollback(): string {
    const state = this.status();
    const previous = state.versions.some((item) => item.id === state.previous) ? state.previous : undefined;
    this.store.setValue(KEY, { ...state, active: previous, previous: state.active, automatic: false }, this.lease());
    return previous ?? "mvp-routes-v1";
  }

  baseline(): void {
    const state = this.status();
    this.store.setValue(KEY, { ...state, previous: state.active, active: undefined, automatic: false }, this.lease());
  }

  automatic(): void {
    this.store.setValue(KEY, { ...this.status(), automatic: true }, this.lease());
    this.refresh();
  }

  private conservative(task: TaskDecision, reason: string): TaskDecision {
    if (task.route === "discussion") return { ...task, reasons: [...task.reasons, reason] };
    return { ...task, route: "feature", checks: "full", reasons: [...task.reasons, reason] };
  }
}
