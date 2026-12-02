import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectQueue, type QueuedExecution } from "../src/review/queue.ts";
import { ProjectActivity } from "../src/review/activity.ts";
import { InteractionBroker } from "../src/review/interactions.ts";
import { ProjectWorker } from "../src/runs/worker.ts";
import { RunStore } from "../src/runs/store.ts";
import { bindStateStore, loadState, saveState, saveSpec, saveDraft, loadSpec } from "../src/state.ts";
import { executionFor, withExecution } from "../src/runs/context.ts";
import { classifyTask } from "../src/orchestration/policy.ts";
import { handleMessage } from "../src/pipeline.ts";
import { ProjectConnections } from "../src/connections/service.ts";
import { ConnectionStore } from "../src/connections/store.ts";
import { projectDir, fakeAgents, fakeChecks, fakeTests, fakeUI } from "./fakes.ts";
import { spec } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { resolve, wait: (ctx: QueuedExecution) => Promise.race([promise, new Promise<void>((_r, reject) => {
    if (ctx.signal.aborted) reject(ctx.signal.reason);
    else ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
  })]) };
}
function setup() {
  const dir = projectDir(); const runs = new RunStore(dir); const worker = new ProjectWorker(runs);
  const unbind = bindStateStore(dir, runs, () => worker.token());
  const activity = new ProjectActivity(dir, { store: runs, lease: () => worker.token() });
  const chats = [activity.createChat().id, activity.createChat().id, activity.createChat().id];
  cleanups.push(() => { unbind(); worker.close(); runs.close(); });
  return { dir, runs, worker, activity, chats };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe("parallel read-only conversations", () => {
  it("answers another chat while writer approval is pending, without altering the plan or approval", async () => {
    const p = setup(); const broker = new InteractionBroker({ onChange: question => p.activity.setQuestion(question) });
    p.activity.onAnswer = (id, answer) => broker.answer(id, answer);
    const finished = gate();
    const queue = new ProjectQueue(p.activity, async (_message, ctx) => {
      saveState(p.dir, { ...loadState(p.dir), chatId: "main", stage: "approval", runId: ctx.id, messages: ["Build library"] });
      saveDraft(p.dir, spec());
      await broker.ask({ text: "Approve the build?", kind: "approval", signal: ctx.signal });
    }, { worker: p.worker, projectDir: p.dir, executeReadOnly: async (message, ctx) => {
      expect(executionFor(p.dir)?.id).toBe(ctx.id);
      const ui = fakeUI(); ui.ui.say = text => p.activity.addMessage("assistant", text);
      const fake = fakeAgents([{ reply: "Hello from the other chat." }]);
      await handleMessage({ dir: p.dir, agents: fake.agents, ui: ui.ui, checks: fakeChecks().checks, tests: fakeTests() }, message);
      expect(ui.asked).toEqual([]); finished.resolve();
    } });
    cleanups.push(async () => { await queue.close(); broker.close(); });
    queue.enqueue("Build library", "main");
    const question = p.activity.snapshot("main").question!;
    const before = p.runs.getValue("state");
    queue.enqueue("hi i am namay", p.chats[0]);
    await finished.wait({ signal: new AbortController().signal } as QueuedExecution); await tick();
    expect(p.activity.snapshot(p.chats[0]).conversation?.some(m => m.text === "Hello from the other chat.")).toBe(true);
    expect(p.activity.snapshot("main").question?.id).toBe(question.id);
    expect(p.runs.getValue("state")).toEqual(before);
    expect(p.activity.snapshot().writerBusy).toBe(true);
    p.activity.answer(question.id, "yes", "main"); await queue.idle();
    expect(loadSpec(p.dir)).toBeNull();
  });

  it("runs at most two readers beside one writer and never starts two runs in the same chat", async () => {
    const p = setup(); const pauses = Array.from({ length: 4 }, gate); const started: string[] = [];
    const queue = new ProjectQueue(p.activity, async (_m, ctx) => { started.push("writer"); await pauses[3]!.wait(ctx); }, {
      worker: p.worker, projectDir: p.dir, executeReadOnly: async (_m, ctx) => { const index = p.chats.indexOf(ctx.chatId!); started.push(`reader${index}`); await pauses[index]!.wait(ctx); },
    }); cleanups.push(() => queue.close());
    p.chats.forEach((chat, i) => queue.enqueue(`hello reader ${i}`, chat)); queue.enqueue("Build a library", "main");
    expect(started).toEqual(["reader0", "reader1", "writer"]);
    expect(p.activity.snapshot().activeRuns).toHaveLength(3);
    pauses[0]!.resolve(); await tick();
    expect(started).toContain("reader2");
    pauses.forEach(pause => pause.resolve()); await queue.idle();
  });

  it("preserves order when a mutation is queued ahead of another discussion in the same chat", async () => {
    const p = setup(); const writer = gate(), reader = gate(), secondWriter = gate(); const seen: string[] = [];
    const queue = new ProjectQueue(p.activity, async (message, ctx) => { seen.push(message); await (ctx.chatId === "main" ? writer : secondWriter).wait(ctx); }, {
      worker: p.worker, projectDir: p.dir, executeReadOnly: async (message, ctx) => { seen.push(message); if (message === "hi first") await reader.wait(ctx); },
    }); cleanups.push(() => queue.close());
    queue.enqueue("Build main", "main"); queue.enqueue("hi first", p.chats[0]);
    queue.enqueue("Add blue accents", p.chats[0]); queue.enqueue("hello second", p.chats[0]);
    reader.resolve(); await tick();
    expect(seen).toEqual(["Build main", "hi first"]);
    writer.resolve(); await tick(); expect(seen).toContain("Add blue accents"); expect(seen).not.toContain("hello second");
    secondWriter.resolve(); await queue.idle(); expect(seen.at(-1)).toBe("hello second");
  });

  it("cancels only the selected reader without stopping writer processes or another reader", async () => {
    const p = setup(); const pause = gate(); const cleanup = vi.fn(async () => {}); const contexts: QueuedExecution[] = [];
    const execute = async (_m: string, ctx: QueuedExecution) => { contexts.push(ctx); await pause.wait(ctx); };
    const queue = new ProjectQueue(p.activity, execute, { worker: p.worker, projectDir: p.dir, executeReadOnly: execute, cleanup });
    cleanups.push(() => queue.close());
    queue.enqueue("Build main", "main"); queue.enqueue("hi reader", p.chats[0]); queue.enqueue("hello other", p.chats[1]);
    await queue.cancel(p.chats[0]);
    expect(cleanup).not.toHaveBeenCalled();
    expect(contexts.find(ctx => ctx.chatId === "main")?.signal.aborted).toBe(false);
    expect(contexts.find(ctx => ctx.chatId === p.chats[1])?.signal.aborted).toBe(false);
    expect(p.activity.snapshot().writerBusy).toBe(true);
    pause.resolve(); await queue.idle();
  });

  it("retains interrupted conversations and resumes them in the read-only lane", async () => {
    const p = setup(); const pause = gate();
    const queue = new ProjectQueue(p.activity, async () => {}, { worker: p.worker, projectDir: p.dir, executeReadOnly: (_m, ctx) => pause.wait(ctx) });
    queue.enqueue("hello resume", p.chats[0]); const original = p.runs.pending()[0]!;
    await queue.close(); expect(p.runs.getRun(original.id)?.status).toBe("interrupted");
    const seen: QueuedExecution[] = [];
    const resumed = new ProjectQueue(p.activity, async () => { throw Error("Unexpected writer"); }, { worker: p.worker, projectDir: p.dir, executeReadOnly: async (_m, ctx) => { seen.push(ctx); } });
    cleanups.push(() => resumed.close());
    resumed.enqueue("continue", p.chats[0]); await resumed.idle();
    expect(seen[0]).toMatchObject({ id: original.id, readOnly: true, resuming: true });
  });

  it("allows planning proposals but keeps mixed plan-and-build requests in the writer lane", async () => {
    const p = setup(); const pause = gate(); const readers: string[] = [], writers: string[] = [];
    const queue = new ProjectQueue(p.activity, async (message, ctx) => { writers.push(message); if (ctx.chatId === "main") await pause.wait(ctx); }, {
      worker: p.worker, projectDir: p.dir, executeReadOnly: async message => { readers.push(message); },
    }); cleanups.push(() => queue.close());
    queue.enqueue("Build main", "main"); queue.enqueue("Plan a library management app", p.chats[0]); queue.enqueue("Plan an app and then build it", p.chats[1]);
    await tick(); expect(readers).toEqual(["Plan a library management app"]); expect(writers).toEqual(["Build main"]);
    pause.resolve(); await queue.idle(); expect(writers).toContain("Plan an app and then build it");
  });
});

describe("asynchronous execution isolation", () => {
  it.each(["Can you plan a library app?", "Hi, brainstorm ideas for a dashboard", "Help me outline a database design"])("recognizes a read-only planning discussion: %s", message => {
    expect(classifyTask(message, null).route).toBe("discussion");
  });

  it.each(["Plan a library and install dependencies", "Suggest a schema, apply the SQL", "Outline the app and set up Supabase", "Recommend hosting; deploy the app", "Plan the dashboard, could you enable authentication?"])("keeps the mixed request serialized: %s", message => {
    expect(classifyTask(message, null).route).toBe("feature");
  });

  it("keeps actor ownership isolated across awaits and outside HTTP-style callbacks", async () => {
    const p = setup(); const pause = gate(); const seen: string[] = [];
    const run = async (id: string) => withExecution(p.dir, { id, signal: new AbortController().signal, authorize: () => {} }, async () => {
      expect(executionFor(p.dir)?.id).toBe(id); await pause.wait({ signal: new AbortController().signal } as QueuedExecution); seen.push(executionFor(p.dir)!.id);
    });
    const a = run("A"), b = run("B"); expect(executionFor(p.dir)).toBeUndefined(); pause.resolve(); await Promise.all([a,b]); expect(seen).toEqual(["A","B"]);
  });

  it("rejects app state and cloud mutation from a read-only actor", async () => {
    const p = setup(); const request = vi.fn<typeof fetch>(); const confirm = vi.fn(async () => true);
    const connections = new ProjectConnections({ projectDir: p.dir, runs: p.runs, lease: () => p.worker.token(), authorize: () => p.worker.assert(),
      confirm, fetch: request, secrets: new ConnectionStore(p.dir, join(projectDir(), "connections")) });
    await withExecution(p.dir, { id: "reader", chatId: p.chats[0], readOnly: true, task: classifyTask("hi", null), signal: new AbortController().signal, authorize: () => p.worker.assert() }, async () => {
      expect(() => saveState(p.dir, loadState(p.dir))).toThrow("Read-only discussion");
      expect(() => saveSpec(p.dir, spec())).toThrow("Read-only discussion"); expect(() => saveDraft(p.dir, spec())).toThrow("Read-only discussion");
      await expect(connections.deployment("deploy", true)).rejects.toThrow("Read-only discussion");
      await expect(connections.applyMigration("development")).rejects.toThrow("Read-only discussion");
    });
    expect(request).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
  });
});
