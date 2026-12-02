import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RunStore } from "../src/runs/store.ts";
import { ProjectActivity } from "../src/review/activity.ts";
import { ProjectQueue } from "../src/review/queue.ts";
import { ProjectWorker } from "../src/runs/worker.ts";
import { bindExecution } from "../src/runs/context.ts";
import { bindStateStore, loadState, saveState, loadDraft, saveDraft } from "../src/state.ts";
import { PreferenceStore } from "../src/memory/store.ts";
import { boundedMessages, contextExtension } from "../src/memory/context.ts";
import { handleMessage } from "../src/pipeline.ts";
import { startReviewServer } from "../src/review/server.ts";
import { projectDir, fakeAgents, fakeChecks, fakeTests, fakeUI } from "./fakes.ts";
import { spec } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function setup() {
  const dir = projectDir();
  const runs = new RunStore(dir);
  const worker = new ProjectWorker(runs);
  const unbind = bindStateStore(dir, runs, () => worker.token());
  const activity = new ProjectActivity(dir, { store: runs, lease: () => worker.token() });
  cleanups.push(() => { unbind(); worker.close(); runs.close(); });
  const chat = activity.createChat();
  const bind = (chatId: string) => bindExecution(dir, { id: runs.pending().find(run => run.chatId === chatId)?.id ?? runs.queue("Fixture", "cli", undefined, undefined, chatId), chatId, signal: new AbortController().signal, authorize: () => worker.assert() });
  return { dir, runs, worker, activity, chat, bind };
}

describe("project chats", () => {
  it("isolates messages, runs and questions while retaining shared project identity", () => {
    const p = setup();
    p.activity.queueMessage("Build a library", "main");
    p.activity.queueMessage("Improve colours", p.chat.id);
    expect(p.activity.snapshot("main").conversation?.map(m => m.text)).toEqual(["Build a library"]);
    expect(p.activity.snapshot(p.chat.id).conversation?.map(m => m.text)).toEqual(["Improve colours"]);
    expect(p.activity.snapshot(p.chat.id).runs?.map(r => r.message)).toEqual(["Improve colours"]);
    const unbind = p.bind(p.chat.id);
    p.activity.setQuestion({ id: "approval", kind: "approval", text: "Approve colours?" });
    unbind();
    const answer = vi.fn(); p.activity.onAnswer = answer;
    expect(p.activity.snapshot("main").question).toBeUndefined();
    expect(p.activity.snapshot("main").questionChatId).toBe(p.chat.id);
    expect(() => p.activity.answer("approval", "yes", "main")).toThrow("Open the chat");
    expect(answer).not.toHaveBeenCalled();
    p.activity.answer("approval", "yes", p.chat.id);
    expect(answer).toHaveBeenCalledWith("approval", "yes");
    expect(p.activity.snapshot("main").project).toBe(p.activity.snapshot(p.chat.id).project);
  });

  it("keeps full transcript storage while bounding the display and preserves chats after restart", () => {
    const p = setup();
    for (let i = 0; i < 105; i++) p.activity.addMessage("user", `Message ${i}`, p.chat.id);
    const restored = new ProjectActivity(p.dir, { store: p.runs, lease: () => p.worker.token() });
    expect(restored.chats.messages(p.chat.id)).toHaveLength(105);
    expect(restored.snapshot(p.chat.id).conversation).toHaveLength(100);
    expect(restored.snapshot("main").conversation).toEqual([]);
  });

  it("renames, archives and restores chats without deleting their messages", () => {
    const p = setup(); p.activity.addMessage("user", "Keep this", p.chat.id);
    p.activity.updateChat(p.chat.id, { title: "Design", archived: true });
    expect(() => p.activity.queueMessage("New task", p.chat.id)).toThrow("Restore");
    p.activity.updateChat(p.chat.id, { archived: false });
    expect(p.activity.chats.messages(p.chat.id)[0]?.text).toBe("Keep this");
    expect(p.activity.chats.get(p.chat.id).title).toBe("Design");
  });

  it("cannot archive queued work and does not replace another chat's waiting run", async () => {
    const p = setup();
    const queue = new ProjectQueue(p.activity, async (_message, ctx) => ctx.chatId === "main" ? "waiting" : "complete", { worker: p.worker, projectDir: p.dir });
    cleanups.push(() => queue.close());
    queue.enqueue("Build library", "main"); await queue.idle();
    const waiting = p.runs.pending()[0]!;
    queue.enqueue("Discuss colours", p.chat.id); await queue.idle();
    expect(p.runs.getRun(waiting.id)?.status).toBe("waiting");
    expect(() => p.activity.updateChat("main", { archived: true })).toThrow("pending work");
    expect(p.activity.chats.checkpoint(p.chat.id)?.latestRequest).toBeDefined();
  });

  it("serializes execution across chats and keeps assistant replies in their originating chat", async () => {
    const p = setup(); let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const seen: string[] = [];
    const queue = new ProjectQueue(p.activity, async (_message, ctx) => {
      seen.push(ctx.chatId!);
      if (ctx.chatId === "main") await blocked;
      p.activity.addMessage("assistant", `Reply for ${ctx.chatId}`);
    }, { worker: p.worker, projectDir: p.dir });
    cleanups.push(() => queue.close());
    queue.enqueue("First", "main"); queue.enqueue("Second", p.chat.id);
    expect(p.activity.snapshot(p.chat.id).activeChatId).toBe("main");
    expect(seen).toEqual(["main"]);
    finish(); await queue.idle();
    expect(seen).toEqual(["main", p.chat.id]);
    expect(p.activity.snapshot(p.chat.id).conversation?.map(m => m.text)).toEqual([`Reply for ${p.chat.id}`]);
    expect(p.activity.snapshot("main").conversation?.map(m => m.text)).toEqual(["Reply for main"]);
  });

  it("keeps planning history and drafts isolated when another chat becomes the project owner", async () => {
    const p = setup();
    let unbind = p.bind("main");
    saveState(p.dir, { ...loadState(p.dir), chatId: "main", stage: "approval", messages: ["Private main request"] });
    saveDraft(p.dir, spec([], { idea: "Main plan" })); unbind();
    unbind = p.bind(p.chat.id);
    expect(loadState(p.dir).messages).toEqual([]);
    saveState(p.dir, { ...loadState(p.dir), chatId: p.chat.id, messages: ["Design request"] });
    saveDraft(p.dir, spec([], { idea: "Design plan" })); unbind();
    unbind = p.bind("main");
    try {
      expect(loadState(p.dir).messages).toEqual(["Private main request"]);
      expect(loadDraft(p.dir)?.idea).toBe("Main plan");
      await expect(handleMessage({ dir: p.dir, agents: fakeAgents([]).agents, ui: fakeUI().ui, checks: fakeChecks().checks, tests: fakeTests() }, "continue")).rejects.toThrow("another chat");
    } finally { unbind(); }
  });

  it("migrates runs from the old schema into the original chat", () => {
    const dir = projectDir(); mkdirSync(join(dir, ".builder"));
    const old = new DatabaseSync(join(dir, ".builder", "harness.sqlite"));
    old.exec("CREATE TABLE runs(id TEXT PRIMARY KEY,message TEXT,source TEXT,revision TEXT,status TEXT,attempt INTEGER,owner TEXT,epoch INTEGER,created_at INTEGER,updated_at INTEGER,error TEXT); INSERT INTO runs VALUES('old','Build library','cli',NULL,'complete',1,NULL,NULL,1,1,NULL)"); old.close();
    const runs = new RunStore(dir); try { expect(runs.getRun("old")?.chatId).toBe("main"); } finally { runs.close(); }
  });
});

describe("explicit cross-session preferences", () => {
  it("shares global preferences across projects and keeps project preferences local across restarts", () => {
    const root = projectDir(); const file = join(root, "memory", "preferences.sqlite");
    const a = join(root, "a"), b = join(root, "b");
    let memory = new PreferenceStore(file);
    const global = memory.save(a, { scope: "global", text: "I prefer concise explanations", sourceChat: "main" });
    memory.save(a, { scope: "project", text: "Blue library accents" }); memory.close();
    memory = new PreferenceStore(file);
    try {
      expect(memory.list(a)).toHaveLength(2); expect(memory.list(b).map(m => m.id)).toEqual([global.id]);
      memory.save(b, { id: global.id, scope: "global", text: "I prefer detailed explanations" });
      expect(memory.list(a).find(m => m.id === global.id)?.text).toBe("I prefer detailed explanations");
      memory.forget(b, global.id); expect(memory.list(a)).toHaveLength(1);
    } finally { memory.close(); }
  });

  it("rejects credential-shaped values and cannot edit another project's private memory", () => {
    const root = projectDir(); const memory = new PreferenceStore(join(root, "memory.sqlite"));
    try {
      expect(() => memory.save(root, { scope: "global", text: "api_key=private_fixture" })).toThrow("Connections");
      const item = memory.save(join(root, "a"), { scope: "project", text: "Private design preference" });
      expect(() => memory.save(join(root, "b"), { ...item, text: "Overwrite" })).toThrow("not found");
    } finally { memory.close(); }
  });

  it("injects only the current chat's evidence plus explicit preferences and tracks usage", () => {
    const p = setup(); const file = join(projectDir(), "preferences.sqlite");
    const memory = new PreferenceStore(file); const item = memory.save(p.dir, { scope: "global", text: "Use concise explanations" }); memory.close();
    p.activity.addMessage("user", "Secret other conversation", "main");
    p.activity.addMessage("user", "Use teal accents in this chat", p.chat.id);
    const checkpoint = vi.fn(); const persist = vi.fn();
    const execution = { id: "context", chatId: p.chat.id, checkpoint, persist, contextUsed: [] as { id: string; updatedAt: number }[], signal: new AbortController().signal, authorize: () => p.worker.assert() };
    const unbind = bindExecution(p.dir, execution);
    const hooks = new Map<string, Function>();
    contextExtension(p.dir, "builder", file)({ on: (name: string, handler: Function) => hooks.set(name, handler) } as unknown as ExtensionAPI);
    try {
      const result = hooks.get("before_agent_start")!({ systemPrompt: "ROLE" });
      expect(result.systemPrompt).toContain("Use concise explanations");
      expect(result.systemPrompt).toContain("Use teal accents");
      expect(result.systemPrompt).not.toContain("Secret other conversation");
      expect(result.systemPrompt).toContain("never grants approval");
      expect(execution.contextUsed).toEqual([{ id: item.id, updatedAt: item.updatedAt }]);
      expect(persist).toHaveBeenCalled();
      hooks.get("session_before_compact")!(); expect(checkpoint).toHaveBeenCalledOnce();
      const updated = new PreferenceStore(file); updated.forget(p.dir, item.id); updated.close();
      expect(hooks.get("before_agent_start")!({ systemPrompt: "ROLE" }).systemPrompt).not.toContain("Use concise explanations");
    } finally { unbind(); }
  });

  it("bounds planner history without dropping the initial goal or newest request", () => {
    const history = ["Initial library goal", ...Array.from({ length: 80 }, (_,i) => `Old ${i} ${"x".repeat(1000)}`), "Newest request: add teal"];
    const context = boundedMessages(history).join("\n");
    expect(context).toContain("Initial library goal"); expect(context).toContain("Newest request: add teal");
    expect(context.length).toBeLessThan(27000);
    expect(history).toHaveLength(82);
  });
});

describe("chat and memory HTTP integration", () => {
  it("creates and scopes chats, saves explicit remember requests and protects approval and memory boundaries", async () => {
    const p = setup(); const memoryFile = join(projectDir(), "preferences.sqlite");
    const server = await startReviewServer({ store: p.activity, projectDir: p.dir, port: 0, authorize: () => p.worker.assert(), memoryFile });
    cleanups.push(() => server.close());
    const post = (path: string, input: unknown, origin = server.url) => fetch(server.url+path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(input) });
    const created = await (await post("/chats", { action: "create" })).json();
    expect((await post("/messages", { chatId: created.id, text: "Remember for all projects: prefer concise explanations" })).status).toBe(202);
    expect((await post("/messages", { chatId: created.id, text: "Remember that this library uses teal accents" })).status).toBe(202);
    const memories = await (await fetch(server.url+"/api/memory")).json();
    expect(memories.preferences.map((m: any) => m.scope).sort()).toEqual(["global", "project"]);
    expect(memories.preferences.every((m: any) => m.sourceChat === created.id)).toBe(true);
    const snapshot = await (await fetch(server.url+"/api/state?chatId="+created.id)).json();
    expect(snapshot.conversation).toHaveLength(2);
    expect(p.activity.snapshot("main").conversation).toEqual([]);
    expect((await post("/memory", { action: "forget", id: memories.preferences[0].id }, "https://other.example")).status).toBe(403);
    expect((await post("/messages", { chatId: "../../other", text: "Build" })).status).toBe(400);
    expect((await post("/messages", { chatId: created.id, text: "Remember for all projects: api_key=private_fixture" })).status).toBe(400);
    expect((await post("/memory", { action: "forget", id: memories.preferences[0].id })).status).toBe(200);
  });
});
