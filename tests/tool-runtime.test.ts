import { createReadToolDefinition, createWriteToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectDir } from "./fakes.ts";
import { createToolRuntime } from "../src/tools/runtime.ts";
import type { Role } from "../src/config.ts";

afterEach(() => vi.unstubAllEnvs());

function runtime(role: Role = "builder") {
  const project = projectDir();
  const app = join(project, "app");
  const tests = join(project, "e2e", "tests");
  mkdirSync(app, { recursive: true });
  mkdirSync(tests, { recursive: true });
  mkdirSync(join(project, ".builder"), { recursive: true });
  const root = role === "spec" ? join(project, ".builder") : role === "verifier" ? project : app;
  const read = createReadToolDefinition(root);
  const write = createWriteToolDefinition(root);
  const active: string[][] = [];
  const result = createToolRuntime({
    scope: { role, project, resource: root, run: "run", environment: role === "verifier" ? "test" : "development" },
    access: { root, containerRoot: role === "builder" ? "/app" : undefined,
      readable: role === "verifier" ? [app, join(project, "e2e")] : undefined,
      writable: role === "verifier" ? [tests] : undefined },
    tools: role === "spec" ? [] : [read, write],
    initialTools: role === "spec" ? [] : ["read", "write"],
    onActiveTools: (names) => active.push(names),
  });
  const call = (name: string, params: unknown) => {
    const tool = result.definitions.find((definition) => definition.name === name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    return tool.execute("id", params, undefined, undefined, {} as never);
  };
  return { ...result, project, app, tests, active, call };
}

describe("role capability runtime", () => {
  it("only exposes task defaults until additional capabilities are requested", async () => {
    const r = runtime();
    expect(r.registry.activeNames()).toEqual(["read", "write", "request_capabilities"]);
    await expect(r.call("repo_search", { query: "hello" })).rejects.toThrow("not granted");
    await r.call("request_capabilities", { capabilities: ["repository.inspect"] });
    expect(r.active[0]).toContain("repo_search");
    expect(r.registry.activeNames()).not.toContain("web_fetch");
  });

  it("keeps app mutation unavailable to the planner and verifier", async () => {
    for (const role of ["spec", "verifier"] as const) {
      const r = runtime(role);
      expect(r.registry.catalog().some((entry) => entry.id === "app.edit")).toBe(false);
      await expect(r.call("request_capabilities", { capabilities: ["app.edit"] })).rejects.toThrow("not permitted");
    }
  });

  it("enforces the verifier's test-only writes at the execution boundary", async () => {
    const r = runtime("verifier");
    await expect(r.call("write", { path: "app/page.tsx", content: "bad" })).rejects.toThrow("outside");
    await r.call("write", { path: "e2e/tests/check.spec.ts", content: "test" });
    expect(readFileSync(join(r.tests, "check.spec.ts"), "utf8")).toBe("test");
  });

  it("normalizes builder container paths and rejects traversal and symlinks", async () => {
    const r = runtime();
    writeFileSync(join(r.project, "secret"), "outside");
    symlinkSync(join(r.project, "secret"), join(r.app, "link"));
    await r.call("write", { path: "/app/page.tsx", content: "page" });
    expect(readFileSync(join(r.app, "page.tsx"), "utf8")).toBe("page");
    await expect(r.call("write", { path: "/app/../secret", content: "bad" })).rejects.toThrow("outside");
    await expect(r.call("read", { path: "link" })).rejects.toThrow("outside");
  });

  it("searches planner application context without exposing harness files", async () => {
    const r = runtime("spec");
    writeFileSync(join(r.app, "page.tsx"), "first\nhello app");
    writeFileSync(join(r.project, ".builder", "state.json"), "hello secret");
    symlinkSync(join(r.project, ".builder"), join(r.app, "escape"));
    await r.call("request_capabilities", { capabilities: ["repository.inspect"] });
    const found = await r.call("repo_search", { query: "hello" });
    expect(found.content).toEqual([{ type: "text", text: "page.tsx:2: hello app" }]);
    await expect(r.call("repo_search", { query: "hello", path: "../.builder" })).rejects.toThrow("outside");
    const specific = await r.call("repo_search", { query: "hello", path: join(r.app, "page.tsx") });
    expect(specific.content).toEqual(found.content);
  });

  it("bounds literal source searches and skips packages, dotfiles, and binary content", async () => {
    const r = runtime();
    mkdirSync(join(r.app, "node_modules"));
    writeFileSync(join(r.app, "node_modules", "package.js"), "match");
    writeFileSync(join(r.app, ".env"), "match=secret");
    writeFileSync(join(r.app, "binary"), "match\0binary");
    writeFileSync(join(r.app, "source.ts"), "match\nmatch\nmatch");
    await r.call("request_capabilities", { capabilities: ["repository.inspect"] });
    const found = await r.call("repo_search", { query: "match", limit: 2 });
    expect(found.content).toEqual([{ type: "text", text: "source.ts:1: match\nsource.ts:2: match" }]);
  });

  it("reports missing search configuration while keeping keyless fetch available", async () => {
    vi.stubEnv("TAVILY_API_KEY", "");
    const r = runtime();
    expect(r.instructions).toContain("TAVILY_API_KEY");
    await expect(r.call("request_capabilities", { capabilities: ["web.search"] })).rejects.toThrow("TAVILY_API_KEY");
    expect(r.registry.activeNames()).not.toContain("web_search");
    await r.call("request_capabilities", { capabilities: ["web.fetch"] });
    expect(r.active[0]).toContain("web_fetch");
  });

  it("rejects registration without a known capability policy", () => {
    const project = projectDir();
    expect(() => createToolRuntime({
      scope: { role: "builder", project, resource: project, run: "r", environment: "development" },
      access: { root: project }, tools: [defineTool({ ...createReadToolDefinition(project), name: "unknown_tool" })],
      initialTools: ["unknown_tool"], onActiveTools() {},
    })).toThrow("no capability policy");
  });
});
