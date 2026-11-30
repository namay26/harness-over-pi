import { describe, expect, it } from "vitest";
import { ProjectQueue } from "../src/review/queue.ts";
import { ProjectActivity } from "../src/review/activity.ts";
import { ProjectWorker } from "../src/runs/worker.ts";
import { RunStore } from "../src/runs/store.ts";
import { finishOutcome, recoverOutcomes } from "../src/learning/recorder.ts";
import { listOutcomes } from "../src/learning/outcomes.ts";
import { classifyTask } from "../src/orchestration/policy.ts";
import { buildOutcomeReport } from "../src/learning/reports.ts";
import { newMetrics } from "../src/learning/metrics.ts";
import { projectDir } from "./fakes.ts";

describe("durable learning lifecycle", () => {
  it("records one measured outcome per attempt after queue completion", async () => {
    const dir = projectDir();
    const store = new RunStore(dir);
    const worker = new ProjectWorker(store);
    const activity = new ProjectActivity(dir, { store, lease: () => worker.token() });
    const queue = new ProjectQueue(activity, async (_message, context) => {
      context.task = classifyTask("Build a notes app", null);
      context.observe?.({ type: "request" });
      context.observe?.({ type: "response", input: 10, output: 3, costUsd: 0.01, fromProvider: true });
      context.observation = { verified: true, results: [{ id: "D1", status: "pass", evidence: "browser evidence" }], repairs: 1 };
      context.feedback = { scopeApprovals: 1, scopeCorrections: 1 };
      context.persist?.();
    }, { worker, projectDir: dir, onFinished: (run, ctx, status, error) => { finishOutcome(store, worker.token(), run, ctx, status, error); } });
    try {
      queue.enqueue("Build notes");
      await queue.idle();
      const outcomes = listOutcomes(store);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({ category: "crud", status: "complete", verified: true, repairs: 1, modelRequests: 1,
        tokens: { input: 10, output: 3 }, costUsd: 0.01, costSource: "provider", scopeApprovals: 1, scopeCorrections: 1, userSignal: "unknown" });
      expect(store.getValue(`attempt:${outcomes[0]!.runId}:1`)).toMatchObject({ observation: { verified: true } });
    } finally { await queue.close(); worker.close(); store.close(); }
  });

  it("recovers partial measurements without inventing successful verification or duplicating records", () => {
    const store = new RunStore(projectDir());
    const lease = store.acquire("worker", 60000);
    try {
      const id = store.queue("Change the color", "cli");
      const run = store.claim(id, lease);
      store.setValue(`attempt:${id}:1`, { task: classifyTask("Change the color", null), metrics: { ...newMetrics(), modelRequests: 1 },
        observation: { verified: true, results: [{ id: "D1", status: "pass", evidence: "not acknowledged" }], repairs: 0 } }, lease);
      store.finish(id, lease, "interrupted", "Previous execution was interrupted.");
      recoverOutcomes(store, lease);
      recoverOutcomes(store, lease);
      expect(listOutcomes(store)).toHaveLength(1);
      expect(listOutcomes(store)[0]).toMatchObject({ runId: run.id, status: "interrupted", verified: false, modelRequests: 1,
        costUsd: null, telemetryComplete: false });
    } finally { store.close(); }
  });

  it("includes waiting environment failures in recurring-failure recommendations", () => {
    const store = new RunStore(projectDir());
    const lease = store.acquire("worker", 60000);
    try {
      for (let i = 0; i < 3; i++) {
        const id = store.queue(`Build notes ${i}`, "cli");
        const run = store.claim(id, lease);
        store.finish(id, lease, "waiting");
        finishOutcome(store, lease, run, { metrics: newMetrics(), task: classifyTask("Build notes", null),
          observation: { verified: false, results: [], repairs: 0, failureKind: "environment" } }, "waiting");
      }
      expect(buildOutcomeReport(listOutcomes(store)).recommendations).toEqual(expect.arrayContaining([expect.objectContaining({ pattern: "environment", occurrences: 3 })]));
    } finally { store.close(); }
  });
});
