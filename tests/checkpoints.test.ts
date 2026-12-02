import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCheckpoints } from "../src/checkpoints/controller.ts";
import { runCheckpointChecks } from "../src/checkpoints/runner.ts";
import type { CheckpointReport } from "../src/checkpoints/types.ts";
import { loadCheckpoints, saveSpec } from "../src/state.ts";
import { captureSource } from "../src/preview/source.ts";
import { validateSpec } from "../src/spec/questions.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";

const plan = spec([], {
  steps: [
    { id: "S1", objective: "Create note", deliverableIds: ["D1"], dependsOn: [], expectedBehavior: "Note appears", check: "behavior" },
    { id: "S2", objective: "Persist note", deliverableIds: ["D1"], dependsOn: ["S1"], expectedBehavior: "Survives reload", check: "behavior" },
  ],
});
const pass: CheckpointReport = { checks: [{ name: "typecheck", status: "pass", evidence: "" }] };
const failure: CheckpointReport = { checks: [{ name: "typecheck", status: "fail", evidence: "missing name" }], failureKind: "application" };

// Build a disposable source tree for revision and recovery checks.
function fixture() {
  const dir = projectDir();
  mkdirSync(join(dir, "app"), { recursive: true });
  const edit = (text: string) => writeFileSync(join(dir, "app", "code.ts"), text);
  edit("initial");
  return { dir, edit };
}

// Call the real checkpoint tool and decode its structured feedback.
async function finish(controller: ReturnType<typeof createCheckpoints>, id = "S1", signal?: AbortSignal) {
  const result = await controller.tool.execute("call", { step_id: id, summary: "Ready for checks" }, signal, undefined, {} as never);
  return { result, feedback: JSON.parse(result.content[0].type === "text" ? result.content[0].text : "{}") };
}

describe("plan checkpoint controller", () => {
  it("locks later steps, returns failure evidence, and unlocks only after a pass", async () => {
    const { dir, edit } = fixture();
    let report = failure;
    const controller = createCheckpoints({ projectDir: dir, spec: plan, changes: null, repair: false, check: async () => structuredClone(report) });
    await expect(finish(controller, "S2")).rejects.toThrow("locked");
    const failed = await finish(controller);
    expect(failed.feedback).toMatchObject({ status: "failed", next_action: "repair_current_step", next_step: "S1" });
    expect(failed.feedback.checks[0].evidence).toBe("missing name");
    await expect(finish(controller, "S2")).rejects.toThrow("locked");
    report = pass;
    edit("fixed");
    expect((await finish(controller)).feedback.next_step).toBe("S2");
    expect(controller.complete()).toBe(false);
    expect((await finish(controller, "S2")).feedback.next_step).toBeNull();
    expect(controller.complete()).toBe(true);
    expect(loadCheckpoints(dir)?.steps[0].attempts).toHaveLength(2);
  });

  it("rechecks the completed prefix after later edits and rejects stale final passes", async () => {
    const { dir, edit } = fixture();
    const prefixes: string[][] = [];
    const controller = createCheckpoints({ projectDir: dir, spec: plan, changes: null, repair: false, check: async input => {
      prefixes.push(input.steps.map(step => step.id)); return structuredClone(pass);
    } });
    await finish(controller);
    edit("step two");
    await finish(controller, "S2");
    const revision = captureSource(join(dir, "app")).revision;
    expect(loadCheckpoints(dir)?.steps.map(step => step.revision)).toEqual([revision, revision]);
    edit("late edit");
    expect(controller.complete()).toBe(false);
    await finish(controller, "S2");
    expect(controller.complete()).toBe(true);
    expect(prefixes).toEqual([["S1"], ["S1", "S2"], ["S1", "S2"]]);
  });

  it("never passes source that changes during checks", async () => {
    const { dir, edit } = fixture();
    const controller = createCheckpoints({ projectDir: dir, spec: plan, changes: null, repair: false, check: async () => { edit("raced"); return structuredClone(pass); } });
    expect((await finish(controller)).feedback.checks).toContainEqual(expect.objectContaining({ name: "source stability", status: "fail" }));
    expect(controller.complete()).toBe(false);
  });

  it("bounds repairs and preserves evidence across explicit resume", async () => {
    const { dir } = fixture();
    const options = { projectDir: dir, spec: plan, changes: null, repair: false, check: async () => structuredClone(failure) };
    const controller = createCheckpoints(options);
    await finish(controller); await finish(controller);
    const blocked = await finish(controller);
    expect(blocked.result).toMatchObject({ isError: true, terminate: true });
    expect(blocked.feedback.status).toBe("blocked");
    const resumed = createCheckpoints({ ...options, check: async () => structuredClone(pass) });
    await finish(resumed);
    expect(loadCheckpoints(dir)?.steps[0].attempts).toHaveLength(4);
    expect(resumed.status().next_step).toBe("S2");
  });

  it("blocks environment failures immediately", async () => {
    const { dir } = fixture();
    const controller = createCheckpoints({ projectDir: dir, spec: plan, changes: null, repair: false, check: async () => { throw new Error("Cannot connect to the Docker daemon"); } });
    const { result, feedback } = await finish(controller);
    expect(result.terminate).toBe(true);
    expect(feedback).toMatchObject({ status: "blocked", failureKind: "environment" });
  });

  it("recovers an interrupted check without recording a pass", async () => {
    const { dir } = fixture();
    const abort = new AbortController();
    const controller = createCheckpoints({ projectDir: dir, spec: plan, changes: null, repair: false, check: async () => { abort.abort(); return structuredClone(pass); } });
    await expect(finish(controller, "S1", abort.signal)).rejects.toThrow();
    expect(loadCheckpoints(dir)?.steps[0].status).toBe("checking");
    const resumed = createCheckpoints({ projectDir: dir, spec: plan, changes: null, repair: false, check: async () => structuredClone(pass) });
    expect(resumed.status().next_step).toBe("S1");
    expect(resumed.complete()).toBe(false);
    await finish(resumed);
    expect(loadCheckpoints(dir)?.steps[0].attempts).toHaveLength(2);
  });

  it("reopens gates on an outer repair and resets the plan for changed requests", async () => {
    const { dir } = fixture();
    const options = { projectDir: dir, spec: plan, changes: null, repair: false, check: async () => structuredClone(pass) };
    const first = createCheckpoints(options);
    await finish(first); await finish(first, "S2");
    const repair = createCheckpoints({ ...options, repair: true });
    expect(repair.status().next_step).toBe("S1");
    expect(loadCheckpoints(dir)?.steps[0].attempts).toHaveLength(1);
    createCheckpoints({ ...options, changes: "new request" });
    expect(loadCheckpoints(dir)?.steps[0].attempts).toHaveLength(0);
  });

  it("rejects empty check evidence and supplies fallback steps for legacy specs", async () => {
    const { dir } = fixture();
    const controller = createCheckpoints({ projectDir: dir, spec: spec(), changes: null, repair: false, check: async () => ({ checks: [] }) });
    expect(controller.status().next_step).toBe("S1");
    expect((await finish(controller)).feedback.status).toBe("failed");
  });
});

describe("checkpoint check runner", () => {
  it("runs direct typechecks, reports missing behavioral coverage, and avoids full builds", async () => {
    const { dir } = fixture();
    mkdirSync(join(dir, "app", "node_modules"));
    const calls: string[][] = [];
    const report = await runCheckpointChecks(dir, { spec: plan, steps: plan.steps!, changedFiles: [] }, async (_dir, args) => {
      calls.push(args); return { code: 0, output: "" };
    });
    expect(calls).toEqual([["run", "--rm", "-T", "shell", "npx", "--no-install", "tsc", "--noEmit"]]);
    expect(report.checks).toContainEqual(expect.objectContaining({ name: "browser D1", status: "untested" }));
  });

  it("binds checks to the lockfile generated by dependency setup", async () => {
    const { dir } = fixture();
    const controller = createCheckpoints({ projectDir: dir, spec: spec(), changes: null, repair: false,
      check: input => runCheckpointChecks(dir, input, async (_dir, args) => {
        if (args.includes("install")) writeFileSync(join(dir, "app", "package-lock.json"), "generated lock");
        return { code: 0, output: "" };
      }),
    });
    expect((await finish(controller)).feedback.status).toBe("passed");
    expect(controller.complete()).toBe(true);
    expect(loadCheckpoints(dir)?.steps[0].revision).toBe(captureSource(join(dir, "app")).revision);
  });

  it("rejects unrelated source changes during dependency setup", async () => {
    const { dir, edit } = fixture();
    const report = await runCheckpointChecks(dir, { spec: plan, steps: plan.steps!, changedFiles: [] }, async () => {
      edit("changed during install"); return { code: 0, output: "" };
    });
    expect(report.checks.at(-1)).toMatchObject({ name: "setup source stability", status: "fail" });
  });

  it("refreshes dependencies on manifest changes and catches zero-exit schema failures", async () => {
    const { dir } = fixture();
    saveSpec(dir, spec());
    const calls: string[][] = [];
    const report = await runCheckpointChecks(dir, { spec: plan, steps: plan.steps!, changedFiles: ["package.json", "src/db/schema.ts"] }, async (_dir, args) => {
      calls.push(args); return { code: 0, output: "database rejected schema" };
    });
    expect(calls[0]).toContain("install");
    expect(report.checks.at(-1)).toMatchObject({ name: "schema", status: "fail" });
  });
});

it("rejects duplicate, forward-dependent and uncovered plan steps", () => {
  const bad = structuredClone(plan);
  bad.steps![0].dependsOn = ["S2"];
  bad.steps![1].id = "S1";
  bad.steps![1].deliverableIds = ["D99"];
  const errors = validateSpec(bad);
  expect(errors).toContain("S1: dependencies must reference earlier steps");
  expect(errors).toContain("invalid or duplicate step: S1");
  expect(errors).toContain("S1: reference approved deliverables");
});
