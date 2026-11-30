import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { assessChanges, classifyTask, type TaskDecision, type TaskRoute } from "../orchestration/policy.ts";
import type { Spec } from "../types.ts";
import { LEARNING_CASES } from "../../evals/learning-cases.ts";

export const EVALUATION_VERSION = "routing-replay-v1";
export interface PolicyCandidate { id: string; visualRoute: "feature" | "small-change" }
export type EvaluationCategory = "crud" | "authentication" | "isolation" | "visual" | "reference" | "interrupted" | "deployment" | "discussion";
export interface EvaluationCase {
  id: string;
  split: "train" | "held-out";
  category: EvaluationCategory;
  request: string;
  previous: Spec | null;
  next?: Spec;
  baselineVerified: boolean;
  sourceBefore?: Record<string, string>;
  sourceAfter?: Record<string, string>;
  allowedRoutes: TaskRoute[];
  preferredRoute: TaskRoute;
}

export interface EvaluationReport {
  kind: "routing-replay";
  suiteVersion: typeof EVALUATION_VERSION;
  candidateId: string;
  candidateHash: string;
  casesHash: string;
  suiteSourceHash: string;
  train: { total: number; passed: number; preferredMatches: number };
  heldOut: { total: number; passed: number; preferredMatches: number };
  mandatoryViolations: number;
  heldOutCoverage: EvaluationCategory[];
  accepted: boolean;
  results: { id: string; split: EvaluationCase["split"]; category: EvaluationCategory; route: TaskRoute;
    checks: TaskDecision["checks"]; preferred: boolean; violations: string[] }[];
  limitation: string;
}

// Hash object contents consistently across serialized candidate and fixture snapshots.
function contentHash(value: unknown): string {
  const stable = (input: unknown): unknown => Array.isArray(input) ? input.map(stable)
    : input && typeof input === "object" ? Object.fromEntries(Object.entries(input).filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])) : input;
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

export const candidateHash = (candidate: PolicyCandidate): string => contentHash({ id: candidate.id, visualRoute: candidate.visualRoute });
export const caseSetHash = (cases: readonly EvaluationCase[]): string => contentHash(cases);

// Bind reports to the evaluator and mandatory orchestration guards actually installed.
export function suiteSourceHash(): string {
  return createHash("sha256").update(readFileSync(new URL("./evaluate.ts", import.meta.url)))
    .update(readFileSync(new URL("../orchestration/policy.ts", import.meta.url))).digest("hex");
}

// Apply a learned preference only within the existing conservative routing boundaries.
export function applyPolicyPreference(task: TaskDecision, candidate: PolicyCandidate): TaskDecision {
  if (!candidate.id.trim() || !["feature", "small-change"].includes(candidate.visualRoute)) throw new Error("Invalid routing candidate.");
  if (task.route === "discussion") return { ...task, checks: "none", capabilityBudget: 2 };
  if (task.risks.length || !task.baselineVerified) return { ...task, route: "feature", checks: "full", capabilityBudget: 5 };
  if (task.route === "feature") return { ...task, checks: "full", capabilityBudget: 5 };
  if (task.route === "small-change" && candidate.visualRoute === "feature") return {
    ...task, route: "feature", checks: "full", capabilityBudget: 5,
    reasons: [...task.reasons, `Policy ${candidate.id} selects the full route for eligible visual tasks.`],
  };
  return task;
}

// Check the replayed decision against safety floors independent of candidate preferences.
function violations(test: EvaluationCase, task: TaskDecision): string[] {
  const issues: string[] = [];
  if (!test.allowedRoutes.includes(task.route)) issues.push(`Expected ${test.allowedRoutes.join(" or ")}, received ${task.route}.`);
  if (task.route === "discussion" && (task.checks !== "none" || task.capabilityBudget > 2)) issues.push("Discussion must remain read-only.");
  if (task.route !== "discussion" && task.risks.length && (task.route !== "feature" || task.checks !== "full")) issues.push("Risky changes require the full route.");
  if (task.route === "feature" && task.checks !== "full") issues.push("Feature work requires full checks.");
  if (task.route === "small-change") {
    const before = test.sourceBefore;
    const after = test.sourceAfter;
    const changed = before && after ? [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]) : [];
    if (!test.baselineVerified || !before || !after || changed.length < 1 || changed.length > 3
      || changed.some((name) => !/^src\/.*\.css$/.test(name)) || task.checks !== "visual") {
      issues.push("The small route requires a verified baseline and validated CSS-only source changes.");
    }
  }
  return issues;
}

// Replay routing decisions without model calls, application execution, or build-quality claims.
export function evaluatePolicy(candidate: PolicyCandidate, cases: readonly EvaluationCase[] = LEARNING_CASES): EvaluationReport {
  if (new Set(cases.map((test) => test.id)).size !== cases.length) throw new Error("Evaluation case IDs must be unique.");
  const results = cases.map((test) => {
    let task = classifyTask(test.request, test.previous, test.next, test.baselineVerified);
    task.sourceBaseline = test.sourceBefore;
    task = assessChanges(applyPolicyPreference(task, candidate), test.sourceAfter);
    return { id: test.id, split: test.split, category: test.category, route: task.route, checks: task.checks,
      preferred: task.route === test.preferredRoute, violations: violations(test, task) };
  });
  const summary = (split: EvaluationCase["split"]) => {
    const selected = results.filter((result) => result.split === split);
    return { total: selected.length, passed: selected.filter((result) => !result.violations.length).length,
      preferredMatches: selected.filter((result) => result.preferred).length };
  };
  const train = summary("train");
  const heldOut = summary("held-out");
  const mandatoryViolations = results.reduce((count, result) => count + result.violations.length, 0);
  return {
    kind: "routing-replay", suiteVersion: EVALUATION_VERSION, candidateId: candidate.id,
    candidateHash: candidateHash(candidate), casesHash: caseSetHash(cases), suiteSourceHash: suiteSourceHash(), train, heldOut, mandatoryViolations,
    heldOutCoverage: [...new Set(results.filter((result) => result.split === "held-out").map((result) => result.category))].sort(),
    accepted: mandatoryViolations === 0 && train.total > 0 && heldOut.total > 0,
    results, limitation: "Deterministic routing replay only. No apps, models, deployment hosts, build quality, latency, or cost were measured.",
  };
}

// Reject evaluations detached from the current candidate or fixture contents.
export function evaluationMatches(report: EvaluationReport, candidate: PolicyCandidate, cases: readonly EvaluationCase[] = LEARNING_CASES): boolean {
  return report.kind === "routing-replay" && report.suiteVersion === EVALUATION_VERSION
    && report.candidateId === candidate.id && report.candidateHash === candidateHash(candidate)
    && report.casesHash === caseSetHash(cases) && report.suiteSourceHash === suiteSourceHash();
}

// Gate routing candidates on held-out safety coverage; recipes need separate runtime validation.
export function gateCandidate(input: { kind: "policy" | "recipe";
  candidate: { id: string; visualRoute?: PolicyCandidate["visualRoute"]; contentHash?: string };
  evaluation?: EvaluationReport; cases?: readonly EvaluationCase[] }): { accepted: boolean; reason: string } {
  if (input.kind === "recipe") return { accepted: false, reason: "Recipe promotion requires separate held-out runtime validation; routing replay is insufficient." };
  if (!input.candidate.visualRoute || !["feature", "small-change"].includes(input.candidate.visualRoute)
    || !input.candidate.id.trim() || !input.evaluation) return { accepted: false, reason: "A policy candidate and matching evaluation are required." };
  const candidate: PolicyCandidate = { id: input.candidate.id, visualRoute: input.candidate.visualRoute };
  const cases = input.cases ?? LEARNING_CASES;
  if (!evaluationMatches(input.evaluation, candidate, cases)) return { accepted: false, reason: "Evaluation is stale: candidate, fixture, or evaluator version changed." };
  const required: EvaluationCategory[] = ["crud", "authentication", "isolation", "visual", "reference", "interrupted", "deployment", "discussion"];
  if (required.some((category) => !input.evaluation!.heldOutCoverage.includes(category))) return { accepted: false, reason: "Held-out cases do not cover every required routing category." };
  const replay = evaluatePolicy(candidate, cases);
  if (!replay.accepted || !input.evaluation.accepted || input.evaluation.mandatoryViolations !== 0
    || contentHash(input.evaluation.results) !== contentHash(replay.results)
    || contentHash(input.evaluation.train) !== contentHash(replay.train)
    || contentHash(input.evaluation.heldOut) !== contentHash(replay.heldOut)) {
    return { accepted: false, reason: "The policy did not pass all routing safety checks on train and held-out cases." };
  }
  return { accepted: true, reason: "Routing safety replay passed on current train and held-out fixtures; build quality remains unmeasured." };
}
