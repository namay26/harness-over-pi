import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRoleSession } from "../src/agents/session.ts";
import { Budget } from "../src/budget.ts";
import { projectDir } from "./fakes.ts";
import { ReferenceStore } from "../src/references/store.ts";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn(actual.createAgentSession) };
});

describe("capabilities in a real Pi session without model calls", () => {
  it("uses the current Pi model's image support when exposing design references", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "unused-reference-test-key");
    const project = projectDir();
    const app = join(project, "app");
    mkdirSync(app);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOc8AAAAASUVORK5CYII=", "base64");
    const image = await new ReferenceStore(project).import("design.png", png);
    const role = await createRoleSession({
      role: "builder", projectDir: project, root: app, systemPrompt: "Build an app.", tools: [], customTools: [], resume: false,
      budget: new Budget(join(project, "usage.json"), 10),
    });
    try {
      const result: Awaited<ReturnType<typeof createAgentSession>> = await vi.mocked(createAgentSession).mock.results.at(-1)!.value;
      const session = result.session;
      const model = session.model!;
      const request = session.getToolDefinition("request_capabilities")!;
      await session.setModel({ ...model, input: ["text"] }, { persist: false });
      await expect(request.execute("request", { capabilities: ["references.image"] }, undefined, undefined, {} as never)).rejects.toThrow("does not support image");
      await session.setModel({ ...model, input: ["text", "image"] }, { persist: false });
      await request.execute("request", { capabilities: ["references.image"] }, undefined, undefined, {} as never);
      expect(session.getActiveToolNames()).toContain("reference_image");
      const readImage = session.getToolDefinition("reference_image")!;
      const content = await readImage.execute("image", { id: image.id }, undefined, undefined, {} as never);
      expect(content.content).toContainEqual({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
      await session.setModel({ ...model, input: ["text"] }, { persist: false });
      await expect(readImage.execute("image", { id: image.id }, undefined, undefined, {} as never)).rejects.toThrow("does not support image");
    } finally { role.dispose(); vi.unstubAllEnvs(); }
  });
  it("registers optional tools, activates them on request, and records scoped events", async () => {
    const project = projectDir();
    const app = join(project, "app");
    mkdirSync(app);
    writeFileSync(join(app, "page.tsx"), "hello session");
    const role = await createRoleSession({
      role: "builder", projectDir: project, root: app, containerRoot: "/app", systemPrompt: "Build an app.",
      tools: ["read", "write", "edit"], customTools: [], resume: false,
      budget: new Budget(join(project, "usage.json"), 10),
    });
    try {
      const result: Awaited<ReturnType<typeof createAgentSession>> = await vi.mocked(createAgentSession).mock.results.at(-1)!.value;
      const { session } = result;
      expect(session.getActiveToolNames().sort()).toEqual(["edit", "read", "request_capabilities", "write"]);
      expect(session.getAllTools().some((tool) => tool.name === "repo_search")).toBe(true);
      expect(session.getAllTools().some((tool) => tool.name === "bash")).toBe(false);
      const request = session.getToolDefinition("request_capabilities")!;
      await request.execute("request", { capabilities: ["repository.inspect"] }, undefined, undefined, {} as never);
      expect(session.getActiveToolNames()).toContain("repo_search");
      const search = session.getToolDefinition("repo_search")!;
      const found = await search.execute("search", { query: "hello" }, undefined, undefined, {} as never);
      expect(found.content).toEqual([{ type: "text", text: "page.tsx:1: hello session" }]);
      const events = readFileSync(join(project, ".builder", "tools.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(events.some((event) => event.type === "tool.completed" && event.tool === "repo_search" && event.project === project)).toBe(true);
    } finally {
      role.dispose();
    }
  });
});
