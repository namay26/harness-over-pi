import { describe, expect, it } from "vitest";
import type { Outcome } from "../src/learning/outcomes.ts";
import { buildOutcomeReport, renderOutcomeReport } from "../src/learning/reports.ts";

function outcome(id: string, change: Partial<Outcome> = {}): Outcome {
  return {
    runId: id, attempt: 1, category: "visual", policy: "mvp-routes-v1", route: "small-change", status: "complete",
    verified: true, results: [{ id: "D1", status: "pass", evidence: "Independent browser check" }], repairs: 0,
    runtimeMs: 1000, modelRequests: 1, costUsd: null, userSignal: "unknown", exposedTools: ["builder:read", "builder:write"],
    usedTools: ["builder:write"], at: 100, ...change,
  };
}

describe("learning outcome reports", () => {
  it("separates completed, independently verified, and user-accepted outcomes", () => {
    const report = buildOutcomeReport([
      outcome("verified", { costUsd: 1, costSource: "provider", tokens: { input: 100, output: 20 } }),
      outcome("accepted", { verified: false, userSignal: "accepted", costUsd: 0.2, costSource: "catalog-estimate" }),
      outcome("failed", { status: "failed", verified: false, results: [{ id: "D1", status: "fail", evidence: "error" }], runtimeMs: 4000, repairs: 2 }),
    ]);
    expect(report.scope).toBe("project-local");
    expect(report.summaries[0]).toMatchObject({
      attempts: 3, completed: 2, verified: 1, accepted: 1, failed: 1, repairs: 2, meanRuntimeMs: 2000, modelRequests: 3,
      knownCostUsd: 1.2, unknownCostRuns: 1, knownTokens: { input: 100, output: 20 }, unknownTokenRuns: 2,
    });
    expect(report.tools).toContainEqual({ name: "builder:write", exposedRuns: 3, usedRuns: 3 });
    expect(renderOutcomeReport(report)).toContain("reported/estimated cost");
    expect(renderOutcomeReport(report)).toContain("1 unknown-cost");
  });

  it("labels missing costs as unknown rather than zero", () => {
    const rendered = renderOutcomeReport(buildOutcomeReport([outcome("unknown")]));
    expect(rendered).toContain("cost unknown");
    expect(rendered).not.toContain("$0.0000");
  });

  it("reports recurring failure patterns across distinct runs without enabling a policy", () => {
    const failed = { status: "failed" as const, verified: false, failureKind: "environment" as const };
    const report = buildOutcomeReport([outcome("run-1", failed), outcome("run-2", failed), outcome("run-2", { ...failed, attempt: 2 })]);
    expect(report.recommendations).toEqual([{
      category: "visual", pattern: "environment", occurrences: 2,
      recommendation: "Check runtime and preview health before spending another builder attempt.",
    }]);
    expect(report.recipeCandidates).toEqual([]);
  });

  it("treats user corrections as evidence to revisit requirements even when tests passed", () => {
    const report = buildOutcomeReport([outcome("first", { userSignal: "corrected" }), outcome("second", { userSignal: "corrected" })]);
    expect(report.recommendations[0]).toMatchObject({ pattern: "user-correction", occurrences: 2 });
    expect(report.recipeCandidates).toEqual([]);
  });

  it("suggests only disabled candidates after three distinct verified successes", () => {
    const report = buildOutcomeReport([outcome("first"), outcome("second"), outcome("third")]);
    expect(report.recipeCandidates).toHaveLength(1);
    expect(report.recipeCandidates[0]).toMatchObject({ enabled: false, evidenceRunIds: ["first", "second", "third"] });
    expect(renderOutcomeReport(report)).toContain("disabled; evaluation required");
    const repeated = buildOutcomeReport([outcome("same"), outcome("same", { attempt: 2 }), outcome("same", { attempt: 3 })]);
    expect(repeated.recipeCandidates).toEqual([]);
  });

  it("does not turn manual acceptance without verification into successful recipe evidence", () => {
    const report = buildOutcomeReport(["first", "second", "third"].map((id) => outcome(id, { userSignal: "accepted", verified: false })));
    expect(report.recipeCandidates).toEqual([]);
    expect(report.summaries[0]?.verified).toBe(0);
    expect(report.summaries[0]?.accepted).toBe(3);
  });

  it("keeps scope approvals separate from delivery acceptance and flags partial telemetry", () => {
    const report = buildOutcomeReport([outcome("scope", { scopeApprovals: 2, scopeCorrections: 1, telemetryComplete: false })]);
    expect(report.summaries[0]).toMatchObject({ accepted: 0, scopeApprovals: 2, scopeCorrections: 1, incompleteTelemetryRuns: 1 });
    expect(renderOutcomeReport(report)).toContain("not delivery acceptance");
    expect(renderOutcomeReport(report)).toContain("incomplete or unknown telemetry");
  });

  it("keeps different policy versions separate for observational comparison", () => {
    const report = buildOutcomeReport([outcome("baseline", { policy: "baseline" }), outcome("candidate", { policy: "candidate" })]);
    expect(report.summaries.map((summary) => summary.policy)).toEqual(["baseline", "candidate"]);
    expect(report.summaries.map((summary) => summary.attempts)).toEqual([1, 1]);
  });

  it("distinguishes empty local observations from reusable candidate recipes", () => {
    const report = buildOutcomeReport([]);
    expect(report).toMatchObject({ scope: "project-local", totalAttempts: 0, summaries: [], recipeCandidates: [] });
    expect(renderOutcomeReport(report)).toContain("No outcome evidence yet");
  });
});
