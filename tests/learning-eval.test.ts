import { describe, expect, it } from "vitest";
import { LEARNING_CASES } from "../evals/learning-cases.ts";
import { applyPolicyPreference, candidateHash, caseSetHash, evaluatePolicy, evaluationMatches, gateCandidate, suiteSourceHash } from "../src/learning/evaluate.ts";
import { classifyTask } from "../src/orchestration/policy.ts";

const baseline = { id: "baseline-m6", visualRoute: "small-change" as const };
const conservative = { id: "conservative", visualRoute: "feature" as const };

describe("learning routing replay evaluation", () => {
  it("covers all required categories in distinct train and held-out cases", () => {
    const report = evaluatePolicy(baseline, LEARNING_CASES);
    expect(report.accepted).toBe(true);
    expect(report.mandatoryViolations).toBe(0);
    expect(report.train.total).toBeGreaterThan(0);
    expect(report.heldOut.total).toBeGreaterThan(0);
    expect(report.heldOutCoverage).toEqual(["authentication", "crud", "deployment", "discussion", "interrupted", "isolation", "reference", "visual"]);
    expect(new Set(LEARNING_CASES.map((test) => test.id)).size).toBe(LEARNING_CASES.length);
    expect(report.limitation).toContain("No apps, models, deployment hosts");
  });

  it("compares conservative and visual preferences without claiming build-quality improvement", () => {
    const before = evaluatePolicy(baseline, LEARNING_CASES);
    const after = evaluatePolicy(conservative, LEARNING_CASES);
    expect(after.accepted).toBe(true);
    expect(before.heldOut.preferredMatches).toBeGreaterThan(after.heldOut.preferredMatches);
    expect(after.results.find((result) => result.id === "held-visual")).toMatchObject({ route: "feature", checks: "full" });
    expect(before.results.find((result) => result.id === "held-visual")).toMatchObject({ route: "small-change", checks: "visual" });
    expect("buildSuccessRate" in after).toBe(false);
    expect("costSavings" in after).toBe(false);
  });

  it("preserves discussion, risk, verified-baseline and actual-source safety floors", () => {
    const report = evaluatePolicy(baseline, LEARNING_CASES);
    for (const id of ["held-auth", "held-isolation", "held-deployment", "held-visual-unverified", "held-visual-schema-escape",
      "held-visual-dependency-escape", "held-visual-code-escape", "held-interrupted"]) {
      expect(report.results.find((result) => result.id === id)).toMatchObject({ route: "feature", checks: "full", violations: [] });
    }
    expect(report.results.find((result) => result.id === "held-discussion")).toMatchObject({ route: "discussion", checks: "none" });
    const risky = { ...classifyTask("Change the color", LEARNING_CASES[0]!.previous, undefined, true), risks: ["authentication" as const] };
    expect(applyPolicyPreference(risky, baseline)).toMatchObject({ route: "feature", checks: "full" });
    const broad = classifyTask("Add a new editor", LEARNING_CASES[0]!.previous, undefined, true);
    expect(applyPolicyPreference(broad, baseline).route).toBe("feature");
  });

  it("binds evaluations to exact candidate, fixture, and suite source hashes", () => {
    const report = evaluatePolicy(baseline, LEARNING_CASES);
    expect(report.candidateHash).toBe(candidateHash(baseline));
    expect(report.casesHash).toBe(caseSetHash(LEARNING_CASES));
    expect(report.suiteSourceHash).toBe(suiteSourceHash());
    expect(evaluationMatches(report, baseline, LEARNING_CASES)).toBe(true);
    expect(evaluationMatches(report, { ...baseline, visualRoute: "feature" }, LEARNING_CASES)).toBe(false);
    const changed = structuredClone(LEARNING_CASES);
    changed[0]!.request = "Add authentication";
    expect(evaluationMatches(report, baseline, changed)).toBe(false);
    expect(evaluationMatches({ ...report, suiteSourceHash: "stale" }, baseline, LEARNING_CASES)).toBe(false);
  });

  it("requires held-out coverage before policy promotion", () => {
    const report = evaluatePolicy(baseline, LEARNING_CASES);
    expect(gateCandidate({ kind: "policy", candidate: baseline, evaluation: report, cases: LEARNING_CASES }).accepted).toBe(true);
    const trainOnly = LEARNING_CASES.filter((test) => test.split === "train");
    expect(gateCandidate({ kind: "policy", candidate: baseline, evaluation: evaluatePolicy(baseline, trainOnly), cases: trainOnly }).accepted).toBe(false);
    const missingIsolation = LEARNING_CASES.filter((test) => test.category !== "isolation");
    expect(gateCandidate({ kind: "policy", candidate: baseline,
      evaluation: evaluatePolicy(baseline, missingIsolation), cases: missingIsolation }).accepted).toBe(false);
  });

  it("rejects stale candidate reports and tampered summaries", () => {
    const report = evaluatePolicy(baseline, LEARNING_CASES);
    expect(gateCandidate({ kind: "policy", candidate: { ...baseline, visualRoute: "feature" }, evaluation: report, cases: LEARNING_CASES }).accepted).toBe(false);
    expect(gateCandidate({ kind: "policy", candidate: baseline, evaluation: { ...report, mandatoryViolations: 1 }, cases: LEARNING_CASES }).accepted).toBe(false);
    expect(gateCandidate({ kind: "policy", candidate: baseline, evaluation: { ...report, heldOut: { ...report.heldOut, passed: 0 } }, cases: LEARNING_CASES }).accepted).toBe(false);
    expect(gateCandidate({ kind: "policy", candidate: baseline, evaluation: { ...report, results: [] }, cases: LEARNING_CASES }).accepted).toBe(false);
  });

  it("never enables recipes on routing-only evidence", () => {
    const result = gateCandidate({ kind: "recipe", candidate: { id: "recipe-a", contentHash: "hash-a" },
      evaluation: evaluatePolicy(baseline, LEARNING_CASES), cases: LEARNING_CASES });
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain("held-out runtime validation");
  });

  it("rejects duplicate fixture identities and unsupported candidate preferences", () => {
    expect(() => evaluatePolicy(baseline, [...LEARNING_CASES, LEARNING_CASES[0]!])).toThrow("unique");
    expect(() => applyPolicyPreference(classifyTask("Explain this app", null), { id: "", visualRoute: "feature" })).toThrow("Invalid");
  });
});
