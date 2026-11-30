import type { TaskRoute } from "../orchestration/policy.ts";
import type { Outcome, OutcomeCategory } from "./outcomes.ts";

export interface RouteOutcomeSummary {
  policy: string;
  category: OutcomeCategory;
  route: TaskRoute;
  attempts: number;
  completed: number;
  verified: number;
  accepted: number;
  corrected: number;
  scopeApprovals: number;
  scopeCorrections: number;
  incompleteTelemetryRuns: number;
  failed: number;
  interrupted: number;
  repairs: number;
  meanRuntimeMs: number;
  modelRequests: number;
  knownCostUsd: number;
  unknownCostRuns: number;
  costSources: ("provider" | "catalog-estimate" | "mixed" | "unknown")[];
  knownTokens: { input: number; output: number };
  unknownTokenRuns: number;
}

export interface LearningReport {
  scope: "project-local";
  totalAttempts: number;
  summaries: RouteOutcomeSummary[];
  tools: { name: string; exposedRuns: number; usedRuns: number }[];
  recommendations: { category: OutcomeCategory; pattern: string; occurrences: number; recommendation: string }[];
  recipeCandidates: { id: string; category: OutcomeCategory; route: TaskRoute; evidenceRunIds: string[]; description: string; guidance: string[]; enabled: false }[];
}

// Require independent verification before an observed run can suggest a reusable recipe.
function successful(outcome: Outcome): boolean {
  return outcome.status === "complete" && outcome.userSignal !== "corrected" && outcome.verified;
}

// Turn a recurring failure class into a bounded investigation recommendation.
function recommendation(pattern: string): string {
  const recommendations: Record<string, string> = {
    environment: "Check runtime and preview health before spending another builder attempt.",
    provider: "Check model availability and request budgets before retrying this category.",
    "incorrect-test": "Review assertions and preserved browser evidence before changing the application.",
    application: "Add a regression case for the repeated defect before changing routing.",
    unsupported: "Identify concrete runtime or permission dependencies; preserve requested features and treat recipe gaps as implementation notes.",
    "user-correction": "Review requirement assumptions against user corrections before reusing this approach.",
    interrupted: "Inspect interruption and resume evidence before treating this route as reliable.",
  };
  return recommendations[pattern] ?? "Collect independent verification evidence before considering route promotion.";
}

// Draft bounded guidance for evaluation, without injecting it into agent instructions.
function recipeGuidance(category: OutcomeCategory): string[] {
  const guidance: Partial<Record<OutcomeCategory, string[]>> = {
    visual: ["Keep bounded visual changes in CSS and compare source fingerprints before skipping dependency/schema work.", "Retain type checks, production build and browser regression."],
    authentication: ["Reuse maintained account recipes when they fit; preserve explicitly requested authentication providers.", "Verify sign-in, session persistence and ownership checks with distinct users."],
    isolation: ["Enforce record ownership on the server and test with two isolated users.", "Preserve denied-access assertions when correcting tests."],
    crud: ["Preserve the approved database and storage choices; use starter recipes only where applicable.", "Verify create, update and delete through browser interactions and reload persistence."],
    references: ["Tie requirements to stable reference locators and exact source evidence.", "Inspect design images only with an image-capable model."],
    deployment: ["Deploy frozen verified source and smoke-check a candidate before promotion.", "Block unreviewed schema changes and retain a same-schema rollback release."],
    interrupted: ["Stop leftover execution containers before resuming persisted stages.", "Retain interrupted-attempt evidence separately from verified completion."],
  };
  return guidance[category] ?? ["Preserve approved requirements and independent verification when reusing this approach."];
}

// Aggregate observed attempts without enabling reusable recipes or treating unknown cost as free.
export function buildOutcomeReport(outcomes: Outcome[]): LearningReport {
  const summaries = new Map<string, RouteOutcomeSummary & { runtimeTotal: number }>();
  const failures = new Map<string, { category: OutcomeCategory; pattern: string; runIds: Set<string> }>();
  const tools = new Map<string, LearningReport["tools"][number]>();
  const candidates = new Map<string, { category: OutcomeCategory; route: TaskRoute; runIds: Set<string> }>();
  for (const outcome of outcomes) {
    const key = `${outcome.policy}:${outcome.category}:${outcome.route}`;
    const summary = summaries.get(key) ?? {
      policy: outcome.policy, category: outcome.category, route: outcome.route, attempts: 0, completed: 0, verified: 0, accepted: 0, corrected: 0,
      scopeApprovals: 0, scopeCorrections: 0, incompleteTelemetryRuns: 0,
      failed: 0, interrupted: 0, repairs: 0, meanRuntimeMs: 0, runtimeTotal: 0, modelRequests: 0, knownCostUsd: 0,
      unknownCostRuns: 0, costSources: [], knownTokens: { input: 0, output: 0 }, unknownTokenRuns: 0,
    };
    summary.attempts++;
    summary.completed += Number(outcome.status === "complete");
    summary.verified += Number(outcome.verified);
    summary.accepted += Number(outcome.userSignal === "accepted");
    summary.corrected += Number(outcome.userSignal === "corrected");
    summary.scopeApprovals += outcome.scopeApprovals ?? 0;
    summary.scopeCorrections += outcome.scopeCorrections ?? 0;
    summary.incompleteTelemetryRuns += Number(outcome.telemetryComplete !== true);
    summary.failed += Number(outcome.status === "failed");
    summary.interrupted += Number(outcome.status === "interrupted");
    summary.repairs += outcome.repairs;
    summary.runtimeTotal += outcome.runtimeMs;
    summary.modelRequests += outcome.modelRequests;
    if (outcome.costUsd === null) summary.unknownCostRuns++;
    else summary.knownCostUsd += outcome.costUsd;
    const source = outcome.costUsd === null ? "unknown" : outcome.costSource ?? "unknown";
    if (!summary.costSources.includes(source)) summary.costSources.push(source);
    if (outcome.tokens) {
      summary.knownTokens.input += outcome.tokens.input;
      summary.knownTokens.output += outcome.tokens.output;
    } else summary.unknownTokenRuns++;
    summaries.set(key, summary);
    const pattern = outcome.userSignal === "corrected" ? "user-correction" : outcome.status === "interrupted" ? "interrupted"
      : outcome.failureKind && !outcome.verified ? outcome.failureKind : outcome.status === "failed" ? "unverified" : undefined;
    if (pattern) {
      const failureKey = `${outcome.category}:${pattern}`;
      const failure = failures.get(failureKey) ?? { category: outcome.category, pattern, runIds: new Set() };
      failure.runIds.add(outcome.runId);
      failures.set(failureKey, failure);
    }
    for (const name of new Set([...outcome.exposedTools, ...outcome.usedTools])) {
      const tool = tools.get(name) ?? { name, exposedRuns: 0, usedRuns: 0 };
      tool.exposedRuns += Number(outcome.exposedTools.includes(name));
      tool.usedRuns += Number(outcome.usedTools.includes(name));
      tools.set(name, tool);
    }
    if (successful(outcome)) {
      const recipeKey = `${outcome.category}:${outcome.route}`;
      const candidate = candidates.get(recipeKey) ?? { category: outcome.category, route: outcome.route, runIds: new Set() };
      candidate.runIds.add(outcome.runId);
      candidates.set(recipeKey, candidate);
    }
  }
  return {
    scope: "project-local", totalAttempts: outcomes.length,
    summaries: [...summaries.values()].map(({ runtimeTotal, ...summary }) => ({ ...summary, meanRuntimeMs: Math.round(runtimeTotal / summary.attempts) }))
      .sort((left, right) => `${left.policy}:${left.category}:${left.route}`.localeCompare(`${right.policy}:${right.category}:${right.route}`)),
    tools: [...tools.values()].sort((left, right) => right.usedRuns - left.usedRuns || left.name.localeCompare(right.name)),
    recommendations: [...failures.values()].filter((failure) => failure.runIds.size >= 2)
      .map(({ category, pattern, runIds }) => ({ category, pattern, occurrences: runIds.size, recommendation: recommendation(pattern) }))
      .sort((left, right) => right.occurrences - left.occurrences || left.category.localeCompare(right.category)),
    recipeCandidates: [...candidates.values()].filter((candidate) => candidate.runIds.size >= 3).map(({ category, route, runIds }) => ({
      id: `observed-${category}-${route}`, category, route, evidenceRunIds: [...runIds].sort(), guidance: recipeGuidance(category), enabled: false,
      description: `Draft a ${category} recipe from these successful ${route} runs; inspect source and requirements before reuse or evaluation.`,
    })),
  };
}

// Render compact local observations with explicit gaps in cost and acceptance evidence.
export function renderOutcomeReport(report: LearningReport): string {
  const lines = [`Project-local observations: ${report.totalAttempts} recorded attempt(s).`];
  if (!report.totalAttempts) lines.push("No outcome evidence yet.");
  for (const summary of report.summaries) {
    const estimated = summary.costSources.some((source) => source === "catalog-estimate" || source === "mixed");
    const cost = summary.unknownCostRuns === summary.attempts ? "cost unknown"
      : `$${summary.knownCostUsd.toFixed(4)} ${estimated ? "reported/estimated cost" : "reported cost"} (${summary.costSources.join(", ")})${summary.unknownCostRuns ? `; ${summary.unknownCostRuns} unknown-cost attempt(s)` : ""}`;
    lines.push(`${summary.policy} / ${summary.category} / ${summary.route}: ${summary.attempts} attempt(s), ${summary.verified} verified, ${summary.accepted} user-accepted, ${summary.corrected} corrected, ${summary.failed} failed; ${Math.round(summary.meanRuntimeMs / 1000)}s observed average, ${summary.repairs} repairs, ${summary.modelRequests} model requests; ${cost}.`);
    if (summary.scopeApprovals || summary.scopeCorrections) lines.push(`  Scope decisions: ${summary.scopeApprovals} approval(s), ${summary.scopeCorrections} correction(s); these are not delivery acceptance.`);
    if (summary.incompleteTelemetryRuns) lines.push(`  ${summary.incompleteTelemetryRuns} attempt(s) have incomplete or unknown telemetry coverage.`);
  }
  for (const item of report.recommendations) lines.push(`Recurring ${item.category} / ${item.pattern} (${item.occurrences} runs): ${item.recommendation}`);
  if (report.recipeCandidates.length) {
    lines.push("Reusable recipe candidates (disabled; evaluation required):");
    for (const candidate of report.recipeCandidates) lines.push(`- ${candidate.id}: ${candidate.evidenceRunIds.length} distinct runs. ${candidate.guidance.join(" ")} Pending held-out runtime validation.`);
  } else lines.push("No reusable recipe candidates have sufficient evidence yet.");
  return lines.join("\n");
}
