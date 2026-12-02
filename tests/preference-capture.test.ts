import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isGeneralPreference, capturePreferences } from "../src/memory/capture.ts";
import type { PreferenceStatement } from "../src/memory/preferences.ts";
import { PreferenceStore } from "../src/memory/store.ts";
import { preferenceCommand } from "../src/memory/commands.ts";
import { createSpecAgent } from "../src/agents/spec.ts";
import type { RoleSessionOptions } from "../src/agents/session.ts";
import { Budget } from "../src/budget.ts";
import { RunStore } from "../src/runs/store.ts";
import { ChatStore } from "../src/chats/store.ts";
import { bindExecution } from "../src/runs/context.ts";
import { contextExtension } from "../src/memory/context.ts";
import { projectDir } from "./fakes.ts";
import { area, spec } from "./helpers.ts";

const statement = "I generally prefer minimal interfaces.";
const candidate: PreferenceStatement = { statement, category: "interface", topic: "interface.style" };

// Isolate the user store from both application source and the developer's real preferences.
function fixture() {
  const root = projectDir();
  const project = join(root, "project");
  const memoryFile = join(root, "memory", "preferences.sqlite");
  const capture = (message = statement, sourceId = message, candidates = [candidate]) => capturePreferences({
    projectDir: project, memoryFile, message, sourceId, sourceChat: "main", sourceMessage: sourceId, candidates,
  });
  const list = (dir = project) => {
    const store = new PreferenceStore(memoryFile);
    try { return store.list(dir); } finally { store.close(); }
  };
  return { root, project, memoryFile, capture, list };
}

describe("general statement validation", () => {
  it.each([
    statement,
    "I prefer concise explanations.",
    "Always use Postgres unless I ask otherwise.",
    "By default, use TypeScript.",
    "I now prefer light mode by default.",
    "My default is compact layouts.",
  ])("accepts direct general defaults: %s", text => {
    expect(isGeneralPreference(text, text)).toBe(true);
    expect(isGeneralPreference(`Build a notes app. ${text} Please keep it simple.`, text)).toBe(true);
  });

  it.each([
    ["I prefer this layout.", "I prefer this layout."],
    ["I like the current design.", "I like the current design."],
    ["Use Postgres for this app.", "Use Postgres for this app."],
    ["I prefer Postgres for this app.", "I prefer Postgres"],
    ["For this project, I generally prefer minimal interfaces.", statement],
    ["I generally prefer minimal interfaces for now.", "I generally prefer minimal interfaces"],
    ["Maybe I prefer concise explanations.", "I prefer concise explanations."],
    ["Should I say I prefer concise explanations?", "I prefer concise explanations"],
    ['An example: "I generally prefer minimal interfaces."', statement],
    ["An example: I generally prefer minimal interfaces.", statement],
    ["My colleague says I generally prefer minimal interfaces.", statement],
    ["```text\nI generally prefer minimal interfaces.\n```", statement],
    ["> I generally prefer minimal interfaces.", statement],
    ["'I generally prefer minimal interfaces.'", statement],
    ["I generally prefer minimal interfaces?", "I generally prefer minimal interfaces"],
    ["I used to prefer minimal interfaces.", "I used to prefer minimal interfaces."],
    ["Don't save preferences. I generally prefer minimal interfaces.", statement],
    ["Always use Postgres unless I ask otherwise.", "Always use Postgres"],
    ["I prefer concise explanations.", "I prefer detailed explanations."],
    ["I generally prefer api_key=private_fixture.", "I generally prefer api_key=private_fixture."],
  ])("rejects scoped, quoted, uncertain or altered candidates: %s", (message, quote) => {
    expect(isGeneralPreference(message, quote)).toBe(false);
  });
});

describe("preference persistence", () => {
  it("stores exact evidence globally and retrieves it in a different project after restart", () => {
    const p = fixture();
    const saved = p.capture().saved[0];
    expect(saved).toMatchObject({ scope: "global", text: statement, sourceKind: "statement", sourceQuote: statement,
      category: "interface", topic: "interface.style", sourceChat: "main", sourceMessage: statement });
    expect(p.list(join(p.root, "other-project"))).toHaveLength(1);
    expect(p.list()[0].createdAt).toBeGreaterThan(0);
  });

  it("deduplicates repeated statements and does not resurrect forgotten preferences on replay", () => {
    const p = fixture();
    const saved = p.capture().saved[0];
    expect(p.capture(statement, "second-message").saved).toEqual([]);
    expect(p.list()).toHaveLength(1);
    preferenceCommand(p.project, ["forget", saved.id], p.memoryFile);
    expect(p.capture().saved).toEqual([]);
    expect(p.list()).toEqual([]);
    expect(p.capture(statement, "new-explicit-message").saved).toHaveLength(1);
  });

  it("preserves ambiguous conflicts and allows explicit replacement on the same topic", () => {
    const p = fixture();
    const first = p.capture().saved[0];
    const uncertain = "I prefer colorful interfaces.";
    expect(p.capture(uncertain, uncertain, [{ ...candidate, statement: uncertain }]).saved).toEqual([]);
    const replacement = "I now prefer colorful interfaces.";
    const updated = p.capture(replacement, replacement, [{ ...candidate, statement: replacement }]).saved[0];
    expect(updated.id).toBe(first.id);
    expect(updated.createdAt).toBe(first.createdAt);
    expect(updated.updatedAt).toBeGreaterThan(first.updatedAt);
    expect(p.list()).toHaveLength(1);
    expect(p.capture("I prefer minimal interfaces for this project.", "exception", [{ ...candidate, statement: "I prefer minimal interfaces for this project." }]).saved).toEqual([]);
    expect(p.list()[0].text).toBe(replacement);
  });

  it("keeps independent topics and project-specific preferences intact", () => {
    const p = fixture();
    p.capture();
    const store = new PreferenceStore(p.memoryFile);
    store.save(p.project, { scope: "project", text: "Use blue in this app" }); store.close();
    const text = "Always use Postgres unless I ask otherwise.";
    p.capture(text, text, [{ statement: text, category: "technology", topic: "technology.database" }]);
    expect(p.list()).toHaveLength(3);
    expect(p.list(join(p.root, "elsewhere"))).toHaveLength(2);
  });

  it("rejects malformed categories/topics and leaves valid preferences unchanged", () => {
    const p = fixture();
    expect(p.capture(statement, "bad-topic", [{ ...candidate, topic: "technology.database" }]).saved).toEqual([]);
    expect(p.capture(statement, "bad-category", [{ ...candidate, category: "untrusted" } as never]).saved).toEqual([]);
    expect(p.list()).toEqual([]);
  });

  it("migrates the original database schema without losing manual preferences", () => {
    const root = projectDir(); const file = join(root, "old.sqlite");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE preferences(id TEXT PRIMARY KEY,scope TEXT NOT NULL,project TEXT,text TEXT NOT NULL,source_chat TEXT,source_message TEXT,updated_at INTEGER NOT NULL)");
    old.prepare("INSERT INTO preferences VALUES(?,?,?,?,?,?,?)").run("00000000-0000-4000-8000-000000000000", "global", null, "Concise answers", "main", null, 100);
    old.close();
    const store = new PreferenceStore(file);
    try {
      const original = store.list(root)[0];
      expect(original).toMatchObject({ text: "Concise answers", sourceKind: "manual", createdAt: 100 });
      const edited = store.save(root, { id: original.id, scope: "global", text: "Detailed answers" });
      expect(edited.createdAt).toBe(100);
      expect(store.list(root)[0].text).toBe("Detailed answers");
    } finally { store.close(); }
  });

  it("lists and clears only global and the selected project's preferences", () => {
    const p = fixture(); p.capture();
    const other = join(p.root, "other-project");
    const store = new PreferenceStore(p.memoryFile);
    store.save(p.project, { scope: "project", text: "Project A" });
    store.save(other, { scope: "project", text: "Project B" }); store.close();
    expect(preferenceCommand(p.project, [], p.memoryFile)).toMatchObject({ preferences: expect.any(Array) });
    expect(() => preferenceCommand(p.project, ["clear", "unexpected"], p.memoryFile)).toThrow("Usage");
    preferenceCommand(p.project, ["clear"], p.memoryFile);
    expect(p.list()).toEqual([]);
    expect(p.list(other).map(item => item.text)).toEqual(["Project B"]);
  });
});

// Exercise actual planner tools without paid model requests.
function planner(p: ReturnType<typeof fixture>, args: Record<string, unknown>, toolName = "reply_only") {
  let options!: RoleSessionOptions;
  const events: unknown[] = [];
  const run = createSpecAgent({ projectDir: p.project, memoryFile: p.memoryFile, budget: new Budget(join(p.root, "usage.json"), 50),
    onMemory: event => events.push(event), createSession: async o => {
      options = o;
      return { sessionFile: undefined, dispose() {}, lastText: () => "", async run() {
        await o.customTools.find(tool => tool.name === toolName)!.execute("call", args as never, undefined, undefined, {} as never);
      } };
    },
  });
  return { run, events, options: () => options };
}

describe("planner integration", () => {
  it("captures preference-only discussion through reply_only without requiring a spec", async () => {
    const p = fixture();
    const agent = planner(p, { text: "I'll use that as a default.", preferences: [candidate] });
    expect(await agent.run({ messages: [statement], previous: null, mode: "discussion" })).toEqual({ reply: "I'll use that as a default." });
    expect(agent.options().tools).toEqual(["reply_only"]);
    expect(agent.events).toEqual([{ saved: 1, ignored: 0 }]);
    expect(p.list()).toHaveLength(1);
  });

  it("keeps captured preferences out of app specs and excludes earlier-message candidates", async () => {
    const p = fixture();
    const approved = spec(["users", "visibility", "data", "services", "core"].map(name => area(name as never)));
    const agent = planner(p, { ...approved, preferences: [candidate] }, "submit_spec");
    expect(await agent.run({ messages: [statement, "Build a task tracker."], previous: null })).toEqual({ spec: approved });
    expect(p.list()).toEqual([]);
    const current = planner(p, { ...approved, preferences: [candidate] }, "submit_spec");
    expect(await current.run({ messages: [`Build a task tracker. ${statement}`], previous: null })).toEqual({ spec: approved });
    expect(p.list()).toHaveLength(1);
  });

  it("uses durable user provenance and injects captured defaults in another chat", async () => {
    const p = fixture();
    const runs = new RunStore(p.project); const chats = new ChatStore(runs); chats.initialize();
    const message = chats.append("main", "user", statement);
    const unbind = bindExecution(p.project, { id: "run", chatId: "main", signal: new AbortController().signal, authorize() {} });
    try {
      await planner(p, { text: "Understood.", preferences: [candidate] }).run({ messages: [statement], previous: null, mode: "discussion" });
      expect(p.list()[0].sourceMessage).toBe(message.id);
    } finally { unbind(); }
    const otherChat = chats.create(); chats.append(otherChat.id, "user", "Plan a dashboard.");
    const stop = bindExecution(p.project, { id: "next", chatId: otherChat.id, readOnly: true, signal: new AbortController().signal, authorize() {} });
    const hooks = new Map<string, Function>();
    contextExtension(p.project, "spec", p.memoryFile)({ on: (name: string, fn: Function) => hooks.set(name, fn) } as unknown as ExtensionAPI);
    try {
      const context = hooks.get("before_agent_start")!({ systemPrompt: "ROLE" }).systemPrompt;
      expect(context).toContain(statement); expect(context).toContain("interface.style");
      expect(context).toContain("current approved project requirements take precedence");
    } finally { stop(); runs.close(); }
  });

  it("refuses candidates that do not correspond to a user message in the active chat", async () => {
    const p = fixture(); const runs = new RunStore(p.project); const chats = new ChatStore(runs); chats.initialize();
    chats.append("main", "assistant", statement);
    const unbind = bindExecution(p.project, { id: "run", chatId: "main", signal: new AbortController().signal, authorize() {} });
    try {
      await planner(p, { text: "Understood.", preferences: [candidate] }).run({ messages: [statement], previous: null });
      expect(p.list()).toEqual([]);
    } finally { unbind(); runs.close(); }
  });
});
