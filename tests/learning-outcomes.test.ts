import { afterEach, describe, expect, it } from "vitest";
import { listOutcomes, recordOutcome, setOutcomeUserSignal, type Outcome } from "../src/learning/outcomes.ts";
import { RunStore } from "../src/runs/store.ts";
import { projectDir } from "./fakes.ts";

const stores: RunStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function outcome(change: Partial<Outcome> = {}): Outcome {
  return {
    runId: "run-1", attempt: 1, category: "crud", policy: "mvp-routes-v1", route: "feature", status: "complete",
    verified: true, results: [{ id: "D1", status: "pass", evidence: "Browser passed" }], repairs: 1, runtimeMs: 1000,
    modelRequests: 3, costUsd: null, userSignal: "unknown", exposedTools: ["builder:read", "builder:write", "builder:read"],
    usedTools: ["builder:write"], at: 100, ...change,
  };
}

function setup() {
  const store = new RunStore(projectDir());
  stores.push(store);
  return { store, lease: store.acquire("worker", 60_000) };
}

describe("project-local learning outcomes", () => {
  it("records one durable outcome per run attempt and deduplicates tool names", () => {
    const { store, lease } = setup();
    const first = recordOutcome(store, lease, outcome());
    recordOutcome(store, lease, outcome({ at: 200 }));
    expect(listOutcomes(store)).toEqual([first]);
    expect(first.exposedTools).toEqual(["builder:read", "builder:write"]);
    expect(first.at).toBe(100);
    expect(first.costUsd).toBeNull();
    recordOutcome(store, lease, outcome({ attempt: 2, at: 300 }));
    expect(listOutcomes(store)).toHaveLength(2);
  });

  it("rejects changes to a recorded attempt's policy, category, or route", () => {
    const { store, lease } = setup();
    recordOutcome(store, lease, outcome());
    for (const change of [{ policy: "other-policy" }, { category: "visual" as const }, { route: "small-change" as const }]) {
      expect(() => recordOutcome(store, lease, outcome(change))).toThrow("identity is immutable");
    }
    expect(listOutcomes(store)).toHaveLength(1);
  });

  it("updates explicit user feedback on only the latest attempt and preserves it during telemetry retries", () => {
    const { store, lease } = setup();
    recordOutcome(store, lease, outcome());
    recordOutcome(store, lease, outcome({ attempt: 2, at: 200 }));
    expect(setOutcomeUserSignal(store, lease, "run-1", "corrected")).toMatchObject({ attempt: 2, userSignal: "corrected" });
    recordOutcome(store, lease, outcome({ attempt: 2, at: 900 }));
    expect(listOutcomes(store).map(({ attempt, userSignal }) => ({ attempt, userSignal }))).toEqual([
      { attempt: 1, userSignal: "unknown" }, { attempt: 2, userSignal: "corrected" },
    ]);
    expect(setOutcomeUserSignal(store, lease, "missing", "accepted")).toBeUndefined();
  });

  it("bounds retention to the newest 1000 attempts", () => {
    const { store, lease } = setup();
    store.setValue("learning:outcomes", Array.from({ length: 1000 }, (_, index) => outcome({ runId: `old-${index}`, at: index })), lease);
    recordOutcome(store, lease, outcome({ runId: "new", at: 2000 }));
    const saved = listOutcomes(store);
    expect(saved).toHaveLength(1000);
    expect(saved.some(({ runId }) => runId === "old-0")).toBe(false);
    expect(saved.at(-1)?.runId).toBe("new");
  });

  it("requires completed passing evidence before setting verified and keeps costs explicit", () => {
    const { store, lease } = setup();
    for (const change of [
      { status: "failed" as const }, { results: [] }, { results: [{ id: "D1", status: "fail" as const, evidence: "Broken" }] },
      { costUsd: -1 }, { runtimeMs: -1 }, { modelRequests: NaN }, { tokens: { input: -1, output: 0 } },
    ]) expect(() => recordOutcome(store, lease, outcome(change))).toThrow();
    recordOutcome(store, lease, outcome({ costUsd: 0, costSource: "provider", tokens: { input: 0, output: 0 } }));
    expect(listOutcomes(store)[0]).toMatchObject({ costUsd: 0, costSource: "provider", tokens: { input: 0, output: 0 } });
  });

  it("fences telemetry and user feedback writes with the execution lease", () => {
    const { store, lease } = setup();
    recordOutcome(store, lease, outcome());
    store.release(lease);
    expect(() => recordOutcome(store, lease, outcome({ attempt: 2 }))).toThrow("lease");
    expect(() => setOutcomeUserSignal(store, lease, "run-1", "accepted")).toThrow("lease");
    expect(listOutcomes(store)).toHaveLength(1);
  });
});
