import { createReadToolDefinition, createWriteToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { Role } from "../src/config.ts";
import { createToolRuntime, type TaskCapabilities } from "../src/tools/runtime.ts";
import type { ToolEvent } from "../src/tools/registry.ts";
import { projectDir } from "./fakes.ts";

// Supply real file tools and inert optional capabilities for route-policy tests.
function setup(task: TaskCapabilities, role: Role = "builder", project = projectDir()) {
  const app = join(project, "app");
  const tests = join(project, "e2e", "tests");
  mkdirSync(app, { recursive: true });
  mkdirSync(tests, { recursive: true });
  mkdirSync(join(project, ".builder"), { recursive: true });
  const root = role === "spec" ? join(project, ".builder") : role === "verifier" ? project : app;
  const stub = (name: string) => defineTool({
    name, label: name, description: name, parameters: Type.Object({}),
    execute: async () => ({ content: [], details: {} }),
  });
  const tools = role === "spec" ? [stub("submit_spec"), stub("reply_only"), stub("submit_test_review")]
    : [createReadToolDefinition(root), createWriteToolDefinition(root), stub("app_logs"), stub("browser_open"),
      ...(role === "builder" ? [stub("bash"), stub("preview_start")] : [stub("db_query")])];
  const events: ToolEvent[] = [];
  const runtime = createToolRuntime({
    scope: { role, project, run: "task-1", resource: root, environment: role === "verifier" ? "test" : "development" },
    access: { root, readable: role === "verifier" ? [app, join(project, "e2e")] : undefined, writable: role === "verifier" ? [tests] : undefined },
    tools, initialTools: tools.filter((tool) => !["browser_open", "preview_start"].includes(tool.name)).map((tool) => tool.name),
    task: () => task, onActiveTools() {}, emit: (event) => events.push(event),
  });
  const call = (name: string, params: unknown = {}) => {
    const tool = runtime.definitions.find((entry) => entry.name === name);
    if (!tool) throw new Error(`Tool is not exposed: ${name}`);
    return tool.execute("id", params as never, undefined, undefined, {} as never);
  };
  return { ...runtime, call, events, app, project };
}

describe("task-scoped capability selection", () => {
  it("uses a focused visual-change loadout while allowing bounded shell requests", async () => {
    const r = setup({ route: "small-change", risks: [], capabilityBudget: 3 });
    expect(r.registry.activeNames()).toContain("browser_open");
    expect(r.registry.activeNames()).toContain("repo_search");
    expect(r.registry.activeNames()).not.toContain("bash");
    await expect(r.call("bash")).rejects.toThrow("not granted");
    await r.call("request_capabilities", { capabilities: ["sandbox.shell"] });
    expect(r.registry.activeNames()).toContain("bash");
  });

  it("preserves the full feature builder's required tools", () => {
    const r = setup({ route: "feature", risks: ["schema"], capabilityBudget: 5 });
    expect(r.registry.activeNames()).toEqual(expect.arrayContaining(["read", "write", "bash", "app_logs", "browser_open", "repo_search"]));
  });

  it("does not grant database inspection initially to a low-risk visual verifier", () => {
    const visual = setup({ route: "small-change", risks: [], capabilityBudget: 3 }, "verifier");
    expect(visual.registry.activeNames()).not.toContain("db_query");
    const risky = setup({ route: "small-change", risks: ["authorization"], capabilityBudget: 3 }, "verifier");
    expect(risky.registry.activeNames()).toContain("db_query");
  });

  it.each(["builder", "verifier", "spec"] as const)("keeps discussion read-only for the %s role", async (role) => {
    const r = setup({ route: "discussion", risks: [], capabilityBudget: 3 }, role);
    for (const name of ["write", "bash", "browser_open", "preview_start", "submit_spec", "submit_test_review"]) {
      expect(r.registry.activeNames()).not.toContain(name);
      expect(r.definitions.some((tool) => tool.name === name)).toBe(false);
    }
    await expect(r.call("request_capabilities", { capabilities: [role === "spec" ? "spec.submit" : role === "builder" ? "app.edit" : "tests.edit"] })).rejects.toThrow("not permitted");
    expect(r.registry.activeNames()).toContain("repo_search");
    if (role === "spec") {
      expect(r.registry.activeNames()).toContain("reply_only");
      await expect(r.call("reply_only")).resolves.toBeDefined();
    }
  });

  it("rechecks dynamic discussion restrictions for already-obtained write definitions", async () => {
    const task: TaskCapabilities = { route: "feature", risks: [], capabilityBudget: 5 };
    const r = setup(task);
    const write = r.definitions.find((tool) => tool.name === "write")!;
    task.route = "discussion";
    await expect(write.execute("id", { path: "page.tsx", content: "forbidden" }, undefined, undefined, {} as never)).rejects.toThrow("not granted");
    expect(() => r.registry.grant(["app.edit"])).toThrow("not permitted");
  });

  it("bounds unique additional capabilities and rejects a batch atomically", async () => {
    const r = setup({ route: "small-change", risks: [], capabilityBudget: 1 });
    await expect(r.call("request_capabilities", { capabilities: ["sandbox.shell", "web.fetch"] })).rejects.toThrow("budget exhausted");
    expect(r.registry.activeNames()).not.toContain("bash");
    expect(r.registry.activeNames()).not.toContain("web_fetch");
    await r.call("request_capabilities", { capabilities: ["sandbox.shell"] });
    await expect(r.call("request_capabilities", { capabilities: ["web.fetch"] })).rejects.toThrow("budget exhausted");
  });

  it("also bounds repeated requests for capabilities that were already granted", async () => {
    const r = setup({ route: "feature", risks: [], capabilityBudget: 1 });
    await r.call("request_capabilities", { capabilities: ["files.read"] });
    await r.call("request_capabilities", { capabilities: ["files.read"] });
    await expect(r.call("request_capabilities", { capabilities: ["files.read"] })).rejects.toThrow("budget exhausted");
  });

  it("shares expansion bounds across repeated sessions for one role and task", async () => {
    const task: TaskCapabilities = { route: "small-change", risks: [], capabilityBudget: 1 };
    const first = setup(task);
    await first.call("request_capabilities", { capabilities: ["sandbox.shell"] });
    const resumed = setup(task, "builder", first.project);
    await expect(resumed.call("request_capabilities", { capabilities: ["web.fetch"] })).rejects.toThrow("budget exhausted");
  });

  it("records route, selection, request, and denial decisions without tool arguments", async () => {
    const r = setup({ route: "discussion", risks: [], capabilityBudget: 2 });
    await expect(r.call("request_capabilities", { capabilities: ["app.edit"] })).rejects.toThrow();
    expect(r.events.some((event) => event.type === "capability.selected" && event.route === "discussion" && event.capability === "repository.inspect")).toBe(true);
    expect(r.events.some((event) => event.type === "capability.requested" && event.capability === "app.edit")).toBe(true);
    expect(r.events.some((event) => event.type === "capability.denied" && event.reason)).toBe(true);
  });
});
