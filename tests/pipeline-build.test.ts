import { describe, expect, it } from "vitest";
import { BudgetExhausted } from "../src/budget.ts";
import { handleMessage } from "../src/pipeline.ts";
import { classifyTask } from "../src/orchestration/policy.ts";
import { CheckFailure } from "../src/orchestration/failures.ts";
import { loadState, saveSpec, saveState } from "../src/state.ts";
import type { CheckResult } from "../src/verify/basic.ts";
import { fakeAgents, fakeChecks, fakeTests, fakeUI, projectDir } from "./fakes.ts";
import { area, spec } from "./helpers.ts";

const settled = spec([area("users", { builtDifferently: false })]);
const bad: CheckResult = { ok: false, step: "tsc", output: "type error here" };

describe("build stage", () => {
  it("preserves application classification when checkpoint repair reaches its stop limit", async () => {
    const dir = projectDir();
    const fake = fakeAgents([settled]);
    fake.agents.build = async () => { throw new CheckFailure("Builder checkpoints incomplete: no_progress", "application", {
      operation: "Typecheck", expected: "Compiles", observed: "Missing export",
    }); };
    await expect(handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks().checks }, "Build tracker")).rejects.toThrow("no_progress");
    expect(loadState(dir).failure).toMatchObject({ kind: "application", recovery: "builder" });
    expect(loadState(dir).stage).toBe("build");
  });

  it("prepares development before checks and test schema before browser verification", async () => {
    const dir = projectDir();
    const fake = fakeAgents([settled]);
    const order: string[] = [];
    fake.agents.build = async () => { order.push("build"); };
    const tests = fakeTests();
    const run = tests.run;
    tests.run = async () => { order.push("browser"); return run(); };
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests,
      prepareEnvironment: async environment => { order.push(environment); },
      checks: async () => { order.push("checks"); return { ok: true, url: "http://localhost:3000" }; },
    }, "Build tracker");
    expect(order).toEqual(["build", "development", "checks", "test", "browser"]);
  });

  it("stops before verification on missing migration approval and resumes without rebuilding", async () => {
    const dir = projectDir();
    const fake = fakeAgents([settled]);
    const tests = fakeTests();
    let approved = false;
    const deps = { dir, agents: fake.agents, ui: fakeUI().ui, tests, checks: fakeChecks().checks,
      prepareEnvironment: async (environment: "development" | "test") => {
        if (environment === "test" && !approved) throw new Error("Supabase test requires migration approval. Approval was declined.");
      } };
    await expect(handleMessage(deps, "Build tracker")).rejects.toThrow("migration approval");
    expect(tests.runs()).toBe(0);
    expect(loadState(dir).failure).toMatchObject({ kind: "environment", recovery: "operator" });
    expect(fake.builds()).toBe(1);
    approved = true;
    await handleMessage(deps, "continue");
    expect(tests.runs()).toBe(1);
    expect(fake.builds()).toBe(1);
    expect(loadState(dir).stage).toBe("done");
  });

  it("feeds a failed check back to the builder, then shows the preview", async () => {
    const dir = projectDir();
    const fake = fakeAgents([settled]);
    const checks = fakeChecks([bad, { ok: true, url: "http://localhost:3000" }]);
    const { ui, said } = fakeUI();
    await handleMessage({ dir, agents: fake.agents, ui, checks: checks.checks, tests: fakeTests() }, "tracker");

    expect(fake.buildInputs.map((i) => i.failure)).toEqual([null, "tsc failed:\ntype error here"]);
    expect(loadState(dir)).toMatchObject({ stage: "done", lastFailure: null });
    expect(said.join("\n")).toContain("http://localhost:3000");
  });

  it("stops after 3 fix rounds and says what fails", async () => {
    const dir = projectDir();
    const fake = fakeAgents([settled]);
    const { ui, said } = fakeUI();
    await handleMessage({ dir, agents: fake.agents, ui, checks: fakeChecks([bad]).checks, tests: fakeTests() }, "tracker");
    expect(fake.builds()).toBe(4);
    expect(loadState(dir)).toMatchObject({ stage: "checks", round: 3 });
    expect(said.at(-1)).toContain("type error here");
  });

  it("on 'continue' after giving up, checks first and allows new rounds", async () => {
    const dir = projectDir();
    await handleMessage({ dir, agents: fakeAgents([settled]).agents, ui: fakeUI().ui, checks: fakeChecks([bad]).checks, tests: fakeTests() }, "tracker");
    const fake = fakeAgents([settled]);
    const checks = fakeChecks([{ ok: true, url: "u" }]);
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, checks: checks.checks, tests: fakeTests() }, "continue");
    expect(fake.builds()).toBe(0);
    expect(loadState(dir).stage).toBe("done");
  });

  it("resumes the build after the request limit without drafting again", async () => {
    const dir = projectDir();
    const limited = fakeAgents([settled]);
    limited.agents.build = async () => { throw new BudgetExhausted(); };
    const checks = fakeChecks([{ ok: true, url: "u" }]);
    await expect(handleMessage({ dir, agents: limited.agents, ui: fakeUI().ui, checks: checks.checks, tests: fakeTests() }, "tracker"))
      .rejects.toThrow(BudgetExhausted);
    expect(loadState(dir).stage).toBe("build");

    const fake = fakeAgents([settled]);
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, checks: checks.checks, tests: fakeTests() }, "continue");
    expect(fake.specCalls).toHaveLength(0);
    expect(fake.builds()).toBe(1);
    expect(loadState(dir).stage).toBe("done");
  });

  it.each(["continue", "Feedback on preview revision abc123:\ncontinue"])("repairs a stale discussion route before resuming: %s", async message => {
    const dir = projectDir();
    saveSpec(dir, settled);
    saveState(dir, { ...loadState(dir), stage: "build", specVersion: 1, messages: ["Build tracker"],
      task: { ...classifyTask("Build tracker", settled), route: "discussion", checks: "none", capabilityBudget: 2 } });
    const fake = fakeAgents([]);
    fake.agents.build = async () => {
      expect(loadState(dir).task).toMatchObject({ route: "feature", checks: "full", capabilityBudget: 5 });
    };
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, checks: fakeChecks().checks, tests: fakeTests() }, message);
    expect(fake.specCalls).toEqual([]);
    expect(loadState(dir).stage).toBe("done");
  });

  it("preserves an unfinished build's task when the planner only replies", async () => {
    const dir = projectDir();
    saveSpec(dir, settled);
    const task = classifyTask("Build tracker", settled);
    saveState(dir, { ...loadState(dir), stage: "build", specVersion: 1, messages: ["Build tracker"], task });
    await handleMessage({ dir, agents: fakeAgents([{ reply: "The plan is saved." }]).agents, ui: fakeUI().ui,
      checks: fakeChecks().checks, tests: fakeTests() }, "Tell me the current implementation status");
    expect(loadState(dir).stage).toBe("build");
    expect(loadState(dir).task).toEqual(task);
  });

  it("keeps the stage when a follow-up is only a question", async () => {
    const dir = projectDir();
    const checks = fakeChecks().checks;
    await handleMessage({ dir, agents: fakeAgents([settled]).agents, ui: fakeUI().ui, checks, tests: fakeTests() }, "tracker");
    const fake = fakeAgents([{ reply: "It tracks habits." }]);
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, checks, tests: fakeTests() }, "what is it?");
    expect(loadState(dir).stage).toBe("done");
    expect(fake.builds()).toBe(0);
  });
});
