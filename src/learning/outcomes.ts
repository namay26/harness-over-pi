import { normalizeGuidanceUses, type GuidanceUse } from "./guidance/store.ts";
import type { TaskRoute } from "../orchestration/policy.ts";
import type { FailureKind } from "../orchestration/failures.ts";
import type { Lease, RunStatus, RunStore } from "../runs/store.ts";
import type { Result } from "../types.ts";

export type OutcomeCategory = "discussion" | "visual" | "crud" | "authentication" | "isolation" | "references" | "interrupted" | "deployment" | "general";
export type UserSignal = "accepted" | "corrected" | "unknown";

export interface Outcome {
  runId: string;
  attempt: number;
  category: OutcomeCategory;
  policy: string;
  route: TaskRoute;
  status: RunStatus;
  verified: boolean;
  results: Result[];
  repairs: number;
  runtimeMs: number;
  modelRequests: number;
  tokens?: { input: number; output: number };
  costUsd: number | null;
  costSource?: "provider" | "catalog-estimate" | "mixed" | "unknown";
  userSignal: UserSignal;
  scopeApprovals?: number;
  scopeCorrections?: number;
  telemetryComplete?: boolean;
  adaptationEligible?: boolean;
  failureKind?: FailureKind;
  exposedTools: string[];
  usedTools: string[];
  guidanceUsed?: GuidanceUse[];
  at: number;
}

const KEY = "learning:outcomes";
const MAX_OUTCOMES = 1000;
const CATEGORIES = new Set<OutcomeCategory>(["discussion", "visual", "crud", "authentication", "isolation", "references", "interrupted", "deployment", "general"]);
const FINAL_STATUSES = new Set<RunStatus>(["waiting", "interrupted", "complete", "failed", "cancelled"]);
const SIGNALS = new Set<UserSignal>(["accepted", "corrected", "unknown"]);

// Validate counters before they can affect route evaluation or cost reports.
function counter(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid learning outcome ${name}.`);
}

// Keep tool exposure and usage as bounded sets of names, never argument payloads.
function toolNames(names: string[]): string[] {
  if (!Array.isArray(names) || names.length > 1000 || names.some((name) => typeof name !== "string" || !name || name.length > 200)) throw new Error("Invalid learning outcome tool names.");
  return [...new Set(names)].sort();
}

// Validate outcome facts and bound stored verification evidence.
function normalize(outcome: Outcome): Outcome {
  if (!outcome.runId || outcome.runId.length > 200 || !outcome.policy || outcome.policy.length > 100 || !CATEGORIES.has(outcome.category)
    || !["discussion", "small-change", "feature"].includes(outcome.route) || !FINAL_STATUSES.has(outcome.status) || !SIGNALS.has(outcome.userSignal)
    || typeof outcome.verified !== "boolean") throw new Error("Invalid learning outcome identity or state.");
  counter(outcome.attempt, "attempt");
  if (outcome.attempt < 1) throw new Error("Learning outcome attempt must be positive.");
  counter(outcome.runtimeMs, "runtime");
  counter(outcome.repairs, "repairs");
  counter(outcome.modelRequests, "model requests");
  counter(outcome.at, "timestamp");
  if (outcome.scopeApprovals !== undefined) counter(outcome.scopeApprovals, "scope approvals");
  if (outcome.scopeCorrections !== undefined) counter(outcome.scopeCorrections, "scope corrections");
  if (outcome.telemetryComplete !== undefined && typeof outcome.telemetryComplete !== "boolean") throw new Error("Invalid learning telemetry completeness.");
  if (outcome.costUsd !== null && (!Number.isFinite(outcome.costUsd) || outcome.costUsd < 0)) throw new Error("Learning outcome cost must be nonnegative or null for unknown.");
  if (outcome.costSource !== undefined && !["provider", "catalog-estimate", "mixed", "unknown"].includes(outcome.costSource)) throw new Error("Invalid learning cost source.");
  if (!Array.isArray(outcome.results) || outcome.results.length > 200 || outcome.results.some((result) =>
    !result.id || result.id.length > 200 || !["pass", "fail", "untested"].includes(result.status) || typeof result.evidence !== "string")) throw new Error("Invalid learning verification results.");
  if (new Set(outcome.results.map((result) => result.id)).size !== outcome.results.length) throw new Error("Learning verification results must have unique deliverable IDs.");
  if (outcome.verified && (outcome.status !== "complete" || !outcome.results.length || outcome.results.some((result) => result.status !== "pass"))) throw new Error("Verified learning outcomes require completed, passing verification evidence.");
  if (outcome.adaptationEligible !== undefined && typeof outcome.adaptationEligible !== "boolean") throw new Error("Invalid adaptation eligibility.");
  if (outcome.tokens) {
    counter(outcome.tokens.input, "input tokens");
    counter(outcome.tokens.output, "output tokens");
  }
  if (outcome.failureKind && !["application", "incorrect-test", "environment", "unsupported", "provider"].includes(outcome.failureKind)) throw new Error("Invalid learning failure category.");
  return {
    ...outcome,
    results: outcome.results.map((result) => ({ id: result.id, status: result.status, evidence: result.evidence.slice(0, 2000) })),
    ...(outcome.tokens ? { tokens: { ...outcome.tokens } } : {}),
    exposedTools: toolNames(outcome.exposedTools), usedTools: toolNames(outcome.usedTools),
    ...(outcome.guidanceUsed !== undefined ? { guidanceUsed: normalizeGuidanceUses(outcome.guidanceUsed) } : {}),
  };
}

// Read project-local outcomes without inventing missing usage or acceptance data.
export function listOutcomes(store: RunStore): Outcome[] {
  const value = store.getValue<Outcome[]>(KEY);
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Stored learning outcomes are invalid.");
  return value.slice(-MAX_OUTCOMES).map(normalize);
}

// Upsert one run attempt while preserving feedback recorded separately by the user.
export function recordOutcome(store: RunStore, lease: Lease, outcome: Outcome): Outcome {
  store.assertLease(lease);
  const next = normalize(outcome);
  const outcomes = listOutcomes(store);
  const index = outcomes.findIndex((entry) => entry.runId === next.runId && entry.attempt === next.attempt);
  if (index >= 0) {
    const prior = outcomes[index]!;
    if (prior.category !== next.category || prior.policy !== next.policy || prior.route !== next.route) throw new Error("Learning outcome identity is immutable for a recorded run attempt.");
    next.at = prior.at;
    if (next.userSignal === "unknown" && prior.userSignal !== "unknown") next.userSignal = prior.userSignal;
    if (JSON.stringify(prior) === JSON.stringify(next)) return prior;
    outcomes[index] = next;
  } else outcomes.push(next);
  outcomes.sort((left, right) => left.at - right.at || left.runId.localeCompare(right.runId) || left.attempt - right.attempt);
  store.setValue(KEY, outcomes.slice(-MAX_OUTCOMES), lease);
  return next;
}

// Apply explicit user acceptance or correction to the latest recorded attempt of a run.
export function setOutcomeUserSignal(store: RunStore, lease: Lease, runId: string, signal: UserSignal): Outcome | undefined {
  store.assertLease(lease);
  if (!SIGNALS.has(signal)) throw new Error("Invalid learning user signal.");
  const latest = listOutcomes(store).filter((outcome) => outcome.runId === runId).sort((left, right) => right.attempt - left.attempt)[0];
  if (!latest) return undefined;
  const outcomes = listOutcomes(store);
  const updated = { ...latest, userSignal: signal };
  const index = outcomes.findIndex((outcome) => outcome.runId === runId && outcome.attempt === latest.attempt);
  outcomes[index] = updated;
  store.setValue(KEY, outcomes, lease);
  return updated;
}
