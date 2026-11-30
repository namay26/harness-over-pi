import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { RunStore } from "../src/runs/store.ts";
import { LearningPolicy, MIN_EVIDENCE } from "../src/learning/policy.ts";
import { recordOutcome, setOutcomeUserSignal, type Outcome } from "../src/learning/outcomes.ts";
import { classifyTask } from "../src/orchestration/policy.ts";
import { spec } from "./helpers.ts";

const visual = () => classifyTask("Change the background color", spec(), undefined, true);

// Open an isolated project with a real fenced outcome journal.
function setup() {
  const store = new RunStore(mkdtempSync(join(tmpdir(), "learn-policy-")));
  const lease = store.acquire("test", 60000);
  const policy = new LearningPolicy(store, () => lease);
  const add = (id: string, passed = true, route: "feature" | "small-change" = "small-change", attempt = 1) => {
    const outcome: Outcome = { runId: id, attempt, category: "visual", policy: "mvp-routes-v1", route,
      status: passed ? "complete" : "failed", verified: passed, results: [{ id: "D1", status: passed ? "pass" : "fail", evidence: "observed" }],
      adaptationEligible: true, repairs: 0, runtimeMs: 100, modelRequests: 1, costUsd: null, userSignal: "unknown", exposedTools: [], usedTools: [], at: Date.now() };
    recordOutcome(store, lease, outcome);
  };
  return { store, lease, policy, add };
}

describe("bounded outcome adaptation", () => {
  it("retains the existing bootstrap until enough distinct requests have observations", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE - 1; i++) s.add(`run-${i}`);
      expect(s.policy.refresh()).toBeUndefined();
      expect(s.policy.status().active).toBeUndefined();
      expect(s.policy.select(visual()).route).toBe("small-change");
    } finally { s.store.close(); }
  });

  it("does not train on no-op, unclassified or infrastructure-only attempts", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE; i++) s.add(`run-${i}`);
      const rows = s.store.getValue<Outcome[]>("learning:outcomes")!;
      s.store.setValue("learning:outcomes", rows.map((row) => ({ ...row, adaptationEligible: false })), s.lease);
      expect(s.policy.refresh()).toBeUndefined();
    } finally { s.store.close(); }
  });

  it("evaluates, versions and reopens a preference after sufficient verified outcomes", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE; i++) s.add(`run-${i}`);
      const version = s.policy.refresh()!;
      expect(version.visualRoute).toBe("small-change");
      expect(version.evaluation.heldOut.passed).toBe(version.evaluation.heldOut.total);
      expect(s.policy.select(visual())).toMatchObject({ policy: version.id, route: "small-change" });
      expect(s.policy.refresh()).toBeUndefined();
      expect(new LearningPolicy(s.store, () => s.lease).status().active).toBe(version.id);
    } finally { s.store.close(); }
  });

  it("does not count multiple attempts of one request as independent evidence", () => {
    const s = setup();
    try {
      for (let i = 1; i <= MIN_EVIDENCE + 1; i++) s.add("same-run", true, "small-change", i);
      expect(s.policy.refresh()).toBeUndefined();
    } finally { s.store.close(); }
  });

  it("falls back to full checks when the faster route is unreliable or corrected", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE; i++) s.add(`run-${i}`);
      s.policy.refresh();
      setOutcomeUserSignal(s.store, s.lease, "run-0", "corrected");
      setOutcomeUserSignal(s.store, s.lease, "run-1", "corrected");
      const next = s.policy.refresh()!;
      expect(next.visualRoute).toBe("feature");
      expect(s.policy.select(visual())).toMatchObject({ route: "feature", checks: "full" });
      expect(s.policy.status().versions).toHaveLength(2);
    } finally { s.store.close(); }
  });

  it("never changes risk floors, discussion restrictions or feature scope", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE; i++) s.add(`run-${i}`);
      s.policy.refresh();
      expect(s.policy.select(classifyTask("Change the authentication schema", spec(), undefined, true))).toMatchObject({ route: "feature", checks: "full" });
      expect(s.policy.select(classifyTask("Explain authentication", spec()))).toMatchObject({ route: "discussion", checks: "none", capabilityBudget: 2 });
      expect(s.policy.select(classifyTask("Build a dashboard", null))).toMatchObject({ route: "feature", checks: "full" });
    } finally { s.store.close(); }
  });

  it("rejects stale or tampered policy evaluations and safely uses full checks", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE; i++) s.add(`run-${i}`);
      s.policy.refresh();
      const state = s.policy.status();
      state.versions[0]!.evaluation.candidateHash = "stale";
      s.store.setValue("learning:policy", state, s.lease);
      expect(s.policy.select(visual())).toMatchObject({ route: "feature", checks: "full" });
    } finally { s.store.close(); }
  });

  it("rolls back to a prior version and pauses automatic re-promotion", () => {
    const s = setup();
    try {
      for (let i = 0; i < MIN_EVIDENCE; i++) s.add(`run-${i}`);
      const first = s.policy.refresh()!;
      setOutcomeUserSignal(s.store, s.lease, "run-0", "corrected");
      setOutcomeUserSignal(s.store, s.lease, "run-1", "corrected");
      s.policy.refresh();
      expect(s.policy.rollback()).toBe(first.id);
      expect(s.policy.status().automatic).toBe(false);
      expect(s.policy.refresh()).toBeUndefined();
      expect(s.policy.select(visual()).checks).toBe("full");
      s.policy.baseline();
      expect(s.policy.status().active).toBeUndefined();
      s.policy.automatic();
      expect(s.policy.status().active).toBeDefined();
    } finally { s.store.close(); }
  });
});
