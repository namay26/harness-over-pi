import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyTask, assessChanges, isDiscussion } from "../src/orchestration/policy.ts";
import { classifyFailure } from "../src/orchestration/failures.ts";
import { handleMessage } from "../src/pipeline.ts";
import { loadState, loadSpec } from "../src/state.ts";
import { fakeAgents, fakeChecks, fakeTests, fakeUI, projectDir } from "./fakes.ts";
import { area, spec } from "./helpers.ts";

const first = spec([area("users", { builtDifferently: false })], {
  deliverables: [{ id: "D1", does: "View the dashboard", check: "Open the dashboard and see its title", source: "said" }],
});
const visual = { ...first, deliverables: [{ ...first.deliverables[0]!, does: "View a blue dashboard", check: "Open the dashboard and see its blue background" }] };

// Seed a verified baseline with real source bytes and fake model/browser outcomes.
async function built() {
  const dir = projectDir();
  mkdirSync(join(dir, "app", "src", "app"), { recursive: true });
  writeFileSync(join(dir, "app", "package.json"), "{}");
  writeFileSync(join(dir, "app", "package-lock.json"), "{}");
  writeFileSync(join(dir, "app", "src", "app", "globals.css"), "body{background:white}");
  await handleMessage({ dir, agents: fakeAgents([first]).agents, ui: fakeUI().ui, checks: fakeChecks().checks, tests: fakeTests() }, "Build a dashboard");
  return dir;
}

describe("adaptive orchestration policy", () => {
  it("keeps questions read-only and mixed change requests conservative", () => {
    expect(isDiscussion("Explain how authentication works")).toBe(true);
    expect(isDiscussion("What is this app?")).toBe(true);
    expect(isDiscussion("Explain the app and then add login")).toBe(false);
    expect(isDiscussion("How does this work? Also change the color")).toBe(false);
    expect(isDiscussion("Can you add a dashboard?")).toBe(false);
    expect(classifyTask("Do something useful", first, first, true).route).toBe("feature");
  });

  it.each(["hi i am namay", "Hello, I'm Namay", "hey, I’m new here", "Hello! How are you?", "Feedback:\nhi i am namay"])("keeps the greeting %s read-only", message => {
    expect(classifyTask(message, null)).toMatchObject({ route: "discussion", checks: "none" });
  });

  it.each(["Hi, build a library app", "Hello, I need a library management system", "Hey, can you deploy my app?", "Hi, add some colour", "Hello, I want a website"])("does not drop a change request after a greeting: %s", message => {
    expect(classifyTask(message, null).route).toBe("feature");
  });

  it("only selects a bounded visual route on a verified baseline", () => {
    expect(classifyTask("Change the background color to blue", first, visual, true)).toMatchObject({ route: "small-change", checks: "visual", affectedIds: ["D1"] });
    expect(classifyTask("Change the background color to blue", first, visual, false).route).toBe("feature");
    expect(classifyTask("Change the color and add a new report", first, { ...visual, deliverables: [...visual.deliverables, { ...first.deliverables[0]!, id: "D2" }] }, true).route).toBe("feature");
  });

  it.each(["authentication", "permissions", "schema", "dependencies", "deployment"])("enforces full checks for %s changes", (risk) => {
    expect(classifyTask(`Change the color and ${risk}`, first, visual, true).checks).toBe("full");
  });

  it("enforces full checks when approved account requirements change", () => {
    expect(classifyTask("Change the background color", first, { ...visual, needsAccounts: true }, true)).toMatchObject({ route: "feature", risks: expect.arrayContaining(["authentication"]) });
  });

  it("promotes broader actual edits and missing baselines to full checks", () => {
    const task = { ...classifyTask("Change the color", first, visual, true), sourceBaseline: { "src/app/globals.css": "old", "package.json": "same" } };
    expect(assessChanges(task, { "src/app/globals.css": "new", "package.json": "same" }).checks).toBe("visual");
    expect(assessChanges(task, { "src/app/globals.css": "new", "package.json": "new" })).toMatchObject({ route: "feature", checks: "full", risks: ["dependencies"] });
    expect(assessChanges(task, undefined).checks).toBe("full");
    expect(assessChanges(task, { ...task.sourceBaseline, "src/lib/auth.ts": "new" }).risks).toContain("authentication");
  });

  it.each([
    ["ECONNREFUSED while starting test database", "environment", "operator"],
    ["Test rewrite not accepted: assertion removed", "incorrect-test", "verifier"],
    ["Unsupported external service Calendar", "application", "builder"],
    ["Supabase development requires an operator-reviewed migration", "environment", "operator"],
    ["Supabase is unconfigured", "environment", "operator"],
    ["Supabase test reset failed (403) during test data cleanup", "environment", "operator"],
    ["OpenRouter provider rate limit", "provider", "retry"],
    ["Model triage stopped without a diagnosis or test correction", "provider", "retry"],
    ["TypeError: total is undefined", "application", "builder"],
    ["feature.ts: Cannot find name 'provider'", "application", "builder"],
  ] as const)("routes failure %s to its owner", (detail, kind, recovery) => {
    expect(classifyFailure(detail)).toMatchObject({ kind, recovery });
  });
});

describe("orchestration pipeline integration", () => {
  it("answers before an app exists without approval, build, preparation or checks", async () => {
    const dir = projectDir();
    const fake = fakeAgents([{ reply: "This harness builds Next.js apps." }]);
    const checks = fakeChecks();
    const tests = fakeTests();
    const ui = fakeUI();
    const events: string[] = [];
    await handleMessage({ dir, agents: fake.agents, ui: ui.ui, checks: checks.checks, tests, onEvent: (event) => events.push(event.type) }, "Explain what this harness does");
    expect(fake.specCalls[0]).toMatchObject({ previous: null, mode: "discussion" });
    expect(fake.builds()).toBe(0);
    expect(checks.runs()).toBe(0);
    expect(tests.runs()).toBe(0);
    expect(ui.asked).toEqual([]);
    expect(events).toContain("task.routed");
    expect(loadSpec(dir)).toBe(null);
  });

  it("answers an introduction with no planning questions or application work", async () => {
    const dir = projectDir();
    const fake = fakeAgents([{ reply: "Hi Namay! What would you like to explore?" }]);
    const ui = fakeUI(); const checks = fakeChecks(); const tests = fakeTests();
    await handleMessage({ dir, agents: fake.agents, ui: ui.ui, checks: checks.checks, tests }, "hi i am namay");
    expect(fake.specCalls[0]).toMatchObject({ mode: "discussion" });
    expect(ui.asked).toEqual([]); expect(fake.builds()).toBe(0); expect(checks.runs()).toBe(0); expect(tests.runs()).toBe(0);
    expect(loadSpec(dir)).toBeNull(); expect(ui.said).toContain("Hi Namay! What would you like to explore?");
  });

  it("accepts a conversational reply before an app exists on an uncertain route", async () => {
    const dir = projectDir(); const fake = fakeAgents([{ reply: "Tell me a little more about what you need." }]); const ui = fakeUI();
    await handleMessage({ dir, agents: fake.agents, ui: ui.ui, checks: fakeChecks().checks, tests: fakeTests() }, "I could use some help");
    expect(ui.asked).toEqual([]); expect(fake.builds()).toBe(0); expect(loadSpec(dir)).toBeNull();
    expect(ui.said).toContain("Tell me a little more about what you need.");
  });

  it("uses the small-change path for CSS edits while retaining full browser verification", async () => {
    const dir = await built();
    const fake = fakeAgents([visual]);
    fake.agents.build = async () => { writeFileSync(join(dir, "app", "src", "app", "globals.css"), "body{background:blue}"); };
    const modes: string[] = [];
    const tests = fakeTests();
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests, checks: async (_dir, mode) => { modes.push(mode!); return { ok: true, url: "u" }; } }, "Change the background color to blue");
    expect(modes).toEqual(["visual"]);
    expect(tests.runs()).toBe(1);
    expect(loadState(dir)).toMatchObject({ stage: "done", task: { route: "small-change", checks: "visual" } });
  });

  it("escalates actual dependency edits even when the request is visual", async () => {
    const dir = await built();
    const fake = fakeAgents([visual]);
    fake.agents.build = async () => { writeFileSync(join(dir, "app", "package.json"), '{"dependencies":{"new":"1"}}'); };
    const modes: string[] = [];
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: async (_dir, mode) => { modes.push(mode!); return { ok: true, url: "u" }; } }, "Change the background color to blue");
    expect(modes).toEqual(["full"]);
    expect(loadState(dir).task).toMatchObject({ route: "feature", risks: ["dependencies"] });
  });

  it("requires full checks if source drifted since its last verified revision", async () => {
    const dir = await built();
    writeFileSync(join(dir, "app", "src", "app", "auth.ts"), "export const securityChanged = true;");
    const fake = fakeAgents([visual]);
    fake.agents.build = async () => { writeFileSync(join(dir, "app", "src", "app", "globals.css"), "body{background:blue}"); };
    const modes: string[] = [];
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: async (_dir, mode) => { modes.push(mode!); return { ok: true, url: "u" }; } }, "Change the background color to blue");
    expect(modes).toEqual(["full"]);
    expect(loadState(dir).task?.baselineVerified).toBe(false);
  });

  it("does not send environment failures through repeated builder repairs", async () => {
    const dir = projectDir();
    const fake = fakeAgents([first]);
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks([{ ok: false, step: "npm install", output: "EAI_AGAIN registry.npmjs.org" }]).checks }, "Build a dashboard");
    expect(fake.builds()).toBe(1);
    expect(loadState(dir)).toMatchObject({ stage: "checks", round: 0, failure: { kind: "environment", recovery: "operator" } });
  });

  it("records provider failure during planning without starting application work", async () => {
    const dir = projectDir();
    const fake = fakeAgents([first]);
    fake.agents.spec = async () => { throw new Error("Model request failed: provider unavailable"); };
    await expect(handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks().checks }, "Build a dashboard"))
      .rejects.toThrow("Model request failed");
    expect(fake.builds()).toBe(0);
    expect(loadState(dir)).toMatchObject({ stage: "spec", failure: { kind: "provider", recovery: "retry" } });
  });

  it("lets the builder attempt approved integrations without a maintained recipe", async () => {
    const dir = projectDir();
    const unsupported = { ...first, backendRequirements: { dataModel: "unspecified" as const, transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: ["Google Calendar"] } };
    const fake = fakeAgents([unsupported]);
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks().checks }, "Connect Google Calendar");
    expect(fake.builds()).toBe(1);
    expect(loadState(dir).failure).toBeUndefined();
  });
});
