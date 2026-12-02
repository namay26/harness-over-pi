import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { containerBash, createBuilderAgent } from "../src/agents/builder.ts";
import type { RoleSessionOptions } from "../src/agents/session.ts";
import { Budget } from "../src/budget.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";
import { loadCheckpoints } from "../src/state.ts";
import { classifyFailure } from "../src/orchestration/failures.ts";

describe("containerBash", () => {
  const run = (code: number, timeout?: number) => {
    const calls: string[][] = [];
    const ops = containerBash("/p", async (_dir, args) => { calls.push(args); return { code, output: "" }; });
    const result = ops.exec("echo hi", "/host/path", {
      onData: () => {}, timeout, env: { OPENROUTER_API_KEY: "secret" },
    });
    return { calls, result };
  };
  it("runs inside the shell container with a time limit and no host environment", async () => {
    const { calls, result } = run(0);
    await expect(result).resolves.toEqual({ exitCode: 0 });
    expect(calls[0]).toEqual(["exec", "-T", "shell", "timeout", "-k", "5", "300", "bash", "-c", "echo hi"]);
    expect(JSON.stringify(calls)).not.toContain("secret");
  });
  it("reports a timeout the way pi expects", async () => {
    await expect(run(124, 3).result).rejects.toThrow("timeout:3");
  });
  it("caps requested shell timeouts inside the container", async () => {
    const { calls, result } = run(0, 3600);
    await result;
    expect(calls[0]).toContain("300");
  });
});

// Simulate a builder declaring its completed working slice through the real tool.
async function completeStep(options: RoleSessionOptions) {
  await options.customTools.find(tool => tool.name === "complete_step")!.execute("step", { step_id: "S1", summary: "Implemented habit tracking" }, undefined, undefined, {} as never);
}

/** A fake model that optionally writes a source file on each run. */
function builderWith(writes: boolean[]) {
  const dir = projectDir();
  mkdirSync(join(dir, "app", "src", "db"), { recursive: true });
  writeFileSync(join(dir, "app", "src", "db", "schema.ts"), "export const STARTER_SCHEMA = 1;");
  const prompts: string[] = [];
  const commands: string[][] = [];
  let options!: RoleSessionOptions;
  const build = createBuilderAgent({
    projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
    exec: async (_dir, args) => { commands.push(args); return { code: 0, output: "" }; },
    createSession: async (o) => {
      options = o;
      return {
        sessionFile: undefined, dispose() {}, lastText: () => "done",
        async run(prompt) {
          prompts.push(prompt);
          if (writes.shift()) writeFileSync(join(dir, "app", "src", "page.tsx"), `v${prompts.length}`);
          await completeStep(o);
        },
      };
    },
  });
  return { build, prompts, commands, options: () => options, dir };
}

describe("builder agent", () => {
  it("repairs repeated application failures in one session before unlocking dependent work", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app", "node_modules"), { recursive: true });
    const source = join(dir, "app", "feature.ts");
    const prompts: string[] = [];
    const feedback: any[] = [];
    let sessions = 0;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
      exec: async (_dir, args) => args.includes("tsc") && readFileSync(source, "utf8") !== "fixed"
        ? { code: 1, output: "feature.ts: missing required export" } : { code: 0, output: "" },
      createSession: async o => {
        sessions++;
        const tool = o.customTools.find(tool => tool.name === "complete_step")!;
        return { sessionFile: undefined, dispose() {}, lastText: () => "", async run(prompt) {
          prompts.push(prompt);
          const repairing = prompts.length <= 3;
          if (repairing) writeFileSync(source, prompts.length === 3 ? "fixed" : `broken attempt ${prompts.length}`);
          if (prompts.length === 2) {
            expect(prompt).toContain("missing required export");
            expect(prompt).toContain('"attempts_remaining":2');
            await expect(tool.execute("locked", { step_id: "S2", summary: "Skip ahead" }, undefined, undefined, {} as never)).rejects.toThrow("locked");
          }
          const result = await tool.execute("step", { step_id: repairing ? "S1" : "S2", summary: "Implemented active slice" }, undefined, undefined, {} as never);
          feedback.push(JSON.parse(result.content[0].type === "text" ? result.content[0].text : "{}"));
        } };
      },
    });
    const planned = spec([], { steps: [
      { id: "S1", objective: "Implement feature", deliverableIds: ["D1"], dependsOn: [], expectedBehavior: "Feature works", check: "code" },
      { id: "S2", objective: "Extend feature", deliverableIds: ["D1"], dependsOn: ["S1"], expectedBehavior: "Extension works", check: "code" },
    ] });
    await expect(build({ spec: planned, failure: null, changes: null })).resolves.toBeUndefined();
    expect(sessions).toBe(1);
    expect(prompts).toHaveLength(4);
    expect(feedback.map(item => item.status)).toEqual(["failed", "failed", "passed", "passed"]);
    expect(loadCheckpoints(dir)?.steps.every(step => step.status === "passed")).toBe(true);
  });

  it("stops a builder that repeats an application failure without changing source", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app", "node_modules"), { recursive: true });
    writeFileSync(join(dir, "app", "feature.ts"), "broken");
    let runs = 0;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
      exec: async (_dir, args) => args.includes("tsc") ? { code: 1, output: "feature.ts: invalid type" } : { code: 0, output: "" },
      createSession: async o => ({ sessionFile: undefined, dispose() {}, lastText: () => "", async run() {
        runs++;
        await completeStep(o);
      } }),
    });
    const error = await build({ spec: spec(), failure: null, changes: null }).catch(error => error);
    expect(classifyFailure(error).kind).toBe("application");
    expect(error.message).toContain("no_progress");
    expect(error.message).toContain("invalid type");
    expect(runs).toBe(2);
    expect(loadCheckpoints(dir)?.steps[0].status).toBe("blocked");
  });

  it("finishes browser dependency setup before spending a model request", async () => {
    const dir = projectDir();
    let sessionStarted = false;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
      exec: async (_dir, args) => args.includes("e2e")
        ? { code: 1, output: "browser image unavailable" } : { code: 0, output: "" },
      createSession: async () => { sessionStarted = true; throw new Error("unexpected session"); },
    });
    await expect(build({ spec: spec(), failure: null, changes: null })).rejects.toThrow("browser image unavailable");
    expect(sessionStarted).toBe(false);
  });
  it("works only in app/ with file, shell and log tools, and gets the deliverables", async () => {
    const b = builderWith([true]);
    await b.build({ spec: spec(), failure: null, changes: null });
    expect(b.options()).toMatchObject({ role: "builder", root: join(b.dir, "app"), resume: true });
    expect(b.options().tools).toEqual(["read", "write", "edit", "bash", "app_logs", "complete_step"]);
    expect(b.prompts[0]).toContain("check off a habit");
  });
  it("advances checkpoints through one persistent session and refuses unchecked completion", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app"), { recursive: true });
    let sessions = 0;
    const prompts: string[] = [];
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50), exec: async () => ({ code: 0, output: "" }),
      createSession: async o => {
        sessions++;
        return { sessionFile: undefined, dispose() {}, lastText: () => "done", async run(prompt) {
          prompts.push(prompt);
          const id = `S${prompts.length}`;
          writeFileSync(join(dir, "app", "page.tsx"), id);
          const result = await o.customTools.find(tool => tool.name === "complete_step")!.execute("step", { step_id: id, summary: "Completed slice" }, undefined, undefined, {} as never);
          expect(result.terminate).toBe(true);
        } };
      },
    });
    const planned = spec([], { steps: [
      { id: "S1", objective: "First", deliverableIds: ["D1"], dependsOn: [], expectedBehavior: "First behavior", check: "code" },
      { id: "S2", objective: "Second", deliverableIds: ["D1"], dependsOn: ["S1"], expectedBehavior: "Second behavior", check: "behavior" },
    ] });
    await build({ spec: planned, failure: null, changes: null });
    expect(sessions).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Implement only checkpoint S2");
  });

  it("does not return success when the builder ignores checkpoint tools", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app"), { recursive: true });
    let runs = 0;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50), exec: async () => ({ code: 0, output: "" }),
      createSession: async () => ({ sessionFile: undefined, dispose() {}, lastText: () => "done", async run() {
        writeFileSync(join(dir, "app", "page.tsx"), `change ${++runs}`);
      } }),
    });
    await expect(build({ spec: spec(), failure: null, changes: null })).rejects.toThrow("checkpoints incomplete");
    expect(runs).toBe(2);
  });

  it("includes the starter files so the model need not read them", async () => {
    const b = builderWith([true]);
    await b.build({ spec: spec(), failure: null, changes: null });
    expect(b.prompts[0]).toContain("STARTER_SCHEMA");
    expect(b.options().containerRoot).toBe("/app");
  });
  it("reads logs from the same development app its browser investigates", async () => {
    const b = builderWith([true]);
    await b.build({ spec: spec(), failure: null, changes: null });
    await b.options().customTools.find((tool) => tool.name === "app_logs")!.execute("logs", {}, undefined, undefined, {} as never);
    expect(b.commands.at(-1)).toEqual(["logs", "--no-color", "--tail", "60", "web-dev"]);
  });
  it("accepts a resumed build that was already written before the interruption", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app", "src"), { recursive: true });
    const prompts: string[] = [];
    let interrupt = true;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
      exec: async () => ({ code: 0, output: "" }),
      createSession: async (o) => ({
        sessionFile: undefined, dispose() {}, lastText: () => "",
        async run(prompt) {
          prompts.push(prompt);
          if (!interrupt) { await completeStep(o); return; }
          writeFileSync(join(dir, "app", "src", "page.tsx"), "built");
          throw new Error("request limit");
        },
      }),
    });
    await expect(build({ spec: spec(), failure: null, changes: null })).rejects.toThrow("request limit");
    interrupt = false;
    await expect(build({ spec: spec(), failure: null, changes: null })).resolves.toBeUndefined();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("interrupted");
  });
  it("describes a follow-up as a change to the existing app", async () => {
    const b = builderWith([true]);
    await b.build({ spec: spec(), failure: null, changes: "added D4: export" });
    expect(b.prompts[0]).toContain("Change the existing app");
    expect(b.prompts[0]).toContain("added D4: export");
  });
  it("does not resume an interrupted build once the spec has changed", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app", "src"), { recursive: true });
    const prompts: string[] = [];
    let interrupt = true;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
      exec: async () => ({ code: 0, output: "" }),
      createSession: async (o) => ({
        sessionFile: undefined, dispose() {}, lastText: () => "",
        async run(prompt) {
          prompts.push(prompt);
          writeFileSync(join(dir, "app", "src", "page.tsx"), `v${prompts.length}`);
          if (interrupt) throw new Error("request limit");
          await completeStep(o);
        },
      }),
    });
    await expect(build({ spec: spec(), failure: null, changes: null })).rejects.toThrow();
    interrupt = false;
    await build({ spec: spec(), failure: null, changes: "added D2: export" });
    expect(prompts[1]).toContain("added D2: export");
    expect(prompts[1]).not.toContain("interrupted");
  });
  it("reminds once, then fails, if it ends without changing the app", async () => {
    const b = builderWith([false, false]);
    await expect(b.build({ spec: spec(), failure: null, changes: null })).rejects.toThrow("without changing the app");
    expect(b.prompts).toHaveLength(2);
  });
  it("passes the failure on a fix round", async () => {
    const b = builderWith([true]);
    await b.build({ spec: spec(), failure: "tsc: Cannot find name 'x'", changes: null });
    expect(b.prompts).toHaveLength(1);
    expect(b.prompts[0]).toContain("Cannot find name 'x'");
  });
  it("reminds once, then fails, if a fix round changes nothing", async () => {
    const b = builderWith([false, false]);
    await expect(b.build({ spec: spec(), failure: "boom", changes: null })).rejects.toThrow("without changing the app");
    expect(b.prompts).toHaveLength(2);
  });
  it("counts a fix outside src as a change, but not installed packages", async () => {
    const dir = projectDir();
    mkdirSync(join(dir, "app", "node_modules"), { recursive: true });
    const writes = ["node_modules/x.js", "package.json"];
    let runs = 0;
    const build = createBuilderAgent({
      projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
      exec: async () => ({ code: 0, output: "" }),
      createSession: async (o) => ({
        sessionFile: undefined, dispose() {}, lastText: () => "",
        async run() { writeFileSync(join(dir, "app", writes[runs++]!), "x"); await completeStep(o); },
      }),
    });
    await build({ spec: spec(), failure: "boom", changes: null });
    expect(runs).toBe(2);
  });
});
