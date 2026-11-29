import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { CAPABILITIES } from "../src/tools/policy.ts";
import { ToolRegistry, type Capability, type ToolEvent, type ToolScope } from "../src/tools/registry.ts";

const scope: ToolScope = { role: "builder", project: "/project", resource: "/project/app", run: "run-1", environment: "development" };
const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "result" }], details: {} }));
const definition = () => defineTool({
  name: "edit", label: "edit", description: "test", parameters: Type.Object({ value: Type.String({ minLength: 1 }) }), execute,
});
const call = (registry: ToolRegistry, params: unknown = { value: "x" }, signal?: AbortSignal) =>
  registry.definitions()[0]!.execute("call", params, signal, undefined, {} as never);
const setup = (capability: Capability = CAPABILITIES["app.edit"]!, context = scope) => {
  const events: ToolEvent[] = [];
  const registry = new ToolRegistry(context, (event) => events.push(event));
  registry.register({ capability, tool: definition() });
  return { registry, events };
};

describe("tool registry enforcement", () => {
  it("denies known but inactive tools even when called directly", async () => {
    const { registry } = setup();
    await expect(call(registry)).rejects.toThrow("not granted");
    registry.grant(["app.edit"]);
    await expect(call(registry)).resolves.toMatchObject({ content: [{ text: "result" }] });
    registry.revoke("app.edit");
    await expect(call(registry)).rejects.toThrow("not granted");
  });

  it("denies application editing for planner and verifier roles", () => {
    for (const role of ["spec", "verifier"] as const) {
      const { registry } = setup(CAPABILITIES["app.edit"], { ...scope, role });
      expect(registry.definitions()).toEqual([]);
      expect(() => registry.grant(["app.edit"])).toThrow("not permitted");
    }
  });

  it("enforces environment restrictions", () => {
    const { registry } = setup(CAPABILITIES["database.inspect"], { ...scope, role: "verifier" });
    expect(() => registry.grant(["database.inspect"])).toThrow("not permitted");
  });

  it("expires grants and binds them to an immutable run scope", async () => {
    let now = 100;
    const input = { ...scope };
    const registry = new ToolRegistry(input, undefined, () => now);
    registry.register({ capability: CAPABILITIES["app.edit"]!, tool: definition() });
    registry.grant(["app.edit"], 10);
    input.project = "/other-project";
    expect(registry.scope.project).toBe("/project");
    await expect(call(registry)).resolves.toBeDefined();
    now = 110;
    expect(registry.activeNames()).toEqual([]);
    await expect(call(registry)).rejects.toThrow("expired");
  });

  it("rejects invalid input before the underlying executor", async () => {
    const { registry } = setup();
    registry.grant(["app.edit"]);
    execute.mockClear();
    await expect(call(registry, { value: 42 })).rejects.toThrow("Invalid parameters");
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps a multi-capability request atomic when a prerequisite is missing", () => {
    const { registry } = setup();
    registry.register({ capability: CAPABILITIES["web.search"]!, tool: { ...definition(), name: "web_search" }, available: () => "Set TAVILY_API_KEY" });
    expect(() => registry.grant(["app.edit", "web.search"])).toThrow("TAVILY_API_KEY");
    expect(registry.activeNames()).toEqual([]);
  });

  it("records decision and execution metadata without arguments or output", async () => {
    const { registry, events } = setup();
    registry.grant(["app.edit"]);
    await call(registry, { value: "sensitive-value" });
    expect(events.map((event) => event.type)).toEqual(["capability.granted", "tool.started", "tool.completed"]);
    expect(JSON.stringify(events)).not.toContain("sensitive-value");
    expect(JSON.stringify(events)).not.toContain("result");
    expect(events[1]).toMatchObject({ project: "/project", run: "run-1", role: "builder", tool: "edit" });
  });

  it("applies backend resource checks even for direct execution", async () => {
    const registry = new ToolRegistry(scope);
    registry.register({ capability: CAPABILITIES["app.edit"]!, tool: definition(), authorize: () => { throw new Error("outside project"); } });
    registry.grant(["app.edit"]);
    await expect(call(registry)).rejects.toThrow("outside project");
  });

  it("propagates cancellation and fails a non-cooperating tool on timeout", async () => {
    const { registry } = setup({ ...CAPABILITIES["app.edit"]!, timeoutMs: 10 });
    const abort = new AbortController();
    abort.abort();
    registry.grant(["app.edit"]);
    await expect(call(registry, { value: "x" }, abort.signal)).rejects.toThrow();
    const slow = new ToolRegistry(scope);
    let received: AbortSignal | undefined;
    slow.register({
      capability: { ...CAPABILITIES["app.edit"]!, timeoutMs: 10 },
      tool: { ...definition(), execute: async (_id, _params, signal) => {
        received = signal;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { content: [], details: {} };
      } },
    });
    slow.grant(["app.edit"]);
    await expect(call(slow)).rejects.toThrow();
    expect(received?.aborted).toBe(true);
  });

  it("bounds tool output and preserves completion flags", async () => {
    const registry = new ToolRegistry(scope);
    registry.register({ capability: CAPABILITIES["app.edit"]!, tool: {
      ...definition(), execute: async () => ({ content: [{ type: "text", text: "x".repeat(40_000) }], details: { body: "y".repeat(40_000) }, terminate: true }),
    } });
    registry.grant(["app.edit"]);
    const result = await call(registry);
    expect(JSON.stringify(result).length).toBeLessThan(17_000);
    expect(result.terminate).toBe(true);
  });

  it("rejects duplicate tool names and conflicting capability policies", () => {
    const { registry } = setup();
    expect(() => registry.register({ capability: CAPABILITIES["app.edit"]!, tool: definition() })).toThrow("Duplicate tool");
    expect(() => registry.register({ capability: { ...CAPABILITIES["app.edit"]!, roles: ["spec"] }, tool: { ...definition(), name: "other" } }))
      .toThrow("Conflicting capability");
  });
});
