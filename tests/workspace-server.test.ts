import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectActivity, type ReviewStore, type WorkspaceAction } from "../src/review/activity.ts";
import { InteractionBroker } from "../src/review/interactions.ts";
import { startReviewServer } from "../src/review/server.ts";
import { projectDir } from "./fakes.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

// Exercise workspace HTTP routes with the real conversation store and question broker.
async function setup(disabled = false) {
  const dir = projectDir();
  const activity = new ProjectActivity(dir);
  const broker = new InteractionBroker({ onChange: (question) => activity.setQuestion(question) });
  activity.onAnswer = (id, text) => broker.answer(id, text);
  const actions = vi.fn((_action: WorkspaceAction) => {});
  activity.onAction = actions;
  const store: ReviewStore = disabled ? {
    snapshot: () => activity.snapshot(), subscribe: (listener) => activity.subscribe(listener),
    queueFeedback: (text) => activity.queueFeedback(text), restore: () => activity.restore(),
  } : activity;
  const server = await startReviewServer({ store, projectDir: dir, port: 0 });
  closers.push(async () => { broker.close(); await server.close(); activity.runs.close(); });
  const post = (path: string, body: unknown, origin = server.url) => fetch(`${server.url}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body),
  });
  const state = async () => (await (await fetch(`${server.url}/api/state`)).json()) as ReturnType<ProjectActivity["snapshot"]>;
  return { dir, activity, broker, actions, post, state };
}

describe("workspace conversation HTTP integration", () => {
  it("round-trips questions and requires an explicit approval answer", async () => {
    const s = await setup();
    const answer = s.broker.ask({ text: "Which database?", kind: "question" });
    const question = (await s.state()).question!;
    expect(question.text).toBe("Which database?");
    expect((await s.post("/answers", { id: question.id, text: "Postgres" })).status).toBe(200);
    await expect(answer).resolves.toBe("Postgres");
    expect((await s.state()).question).toBeUndefined();
    const approval = s.broker.ask({ text: "Approve the scope?", kind: "approval", fallback: "yes" });
    const id = (await s.state()).question!.id;
    expect((await s.post("/answers", { id, text: "" })).status).toBe(400);
    expect((await s.state()).question?.id).toBe(id);
    expect((await s.post("/answers", { id, text: "yes" })).status).toBe(200);
    await expect(approval).resolves.toBe("yes");
    expect((await s.state()).conversation?.map(({ role, text }) => [role, text])).toEqual([
      ["assistant", "Which database?"], ["user", "Postgres"],
      ["assistant", "Approve the scope?"], ["user", "yes"],
    ]);
  });

  it("rejects stale and duplicate answers while preserving the current question", async () => {
    const s = await setup();
    const first = s.broker.ask({ text: "First?", kind: "question" });
    const firstId = s.broker.snapshot()!.id;
    expect((await s.post("/answers", { id: "stale-id", text: "yes" })).status).toBe(409);
    expect((await s.post("/answers", { id: firstId, text: "one" })).status).toBe(200);
    await first;
    expect((await s.post("/answers", { id: firstId, text: "duplicate" })).status).toBe(409);
    const second = s.broker.ask({ text: "Second?", kind: "confirmation" });
    const secondId = s.broker.snapshot()!.id;
    expect((await s.post("/answers", { id: firstId, text: "old approval" })).status).toBe(409);
    expect((await s.state()).question?.id).toBe(secondId);
    expect((await s.post("/answers", { id: secondId, text: "no" })).status).toBe(200);
    await expect(second).resolves.toBe("no");
  });

  it("cancels a pending interaction and rejects its former answer ID", async () => {
    const s = await setup();
    const controller = new AbortController();
    s.activity.onCancel = async () => { controller.abort(new Error("User cancelled")); };
    const answer = s.broker.ask({ text: "Approve?", kind: "approval", signal: controller.signal });
    const rejected = expect(answer).rejects.toThrow("User cancelled");
    const id = s.broker.snapshot()!.id;
    expect((await s.post("/cancel", {})).status).toBe(200);
    await rejected;
    expect((await s.state()).question).toBeUndefined();
    expect((await s.post("/answers", { id, text: "yes" })).status).toBe(409);
  });

  it("queues bounded messages during work but cannot invoke slash commands through chat", async () => {
    const s = await setup();
    s.activity.setBusy(true);
    expect((await s.post("/messages", { text: "  Add a title  " })).status).toBe(202);
    for (const text of ["/deploy", "  /rollback", "", "x".repeat(4001)]) {
      expect((await s.post("/messages", { text })).status).toBe(400);
    }
    expect(s.activity.runs.pending().map(({ message }) => message)).toEqual(["Add a title"]);
    expect(s.actions).not.toHaveBeenCalled();
    expect((await s.state()).conversation?.at(-1)?.text).toBe("Add a title");
  });

  it("accepts only named actions while idle and protects all workspace mutations from other origins", async () => {
    const s = await setup();
    expect((await s.post("/actions", { action: "shell" })).status).toBe(400);
    s.activity.setBusy(true);
    expect((await s.post("/actions", { action: "deploy" })).status).toBe(409);
    s.activity.setBusy(false);
    const pending = s.broker.ask({ text: "Question?", kind: "question" });
    const id = s.broker.snapshot()!.id;
    for (const [path, body] of [
      ["/messages", { text: "injected" }], ["/answers", { id, text: "yes" }],
      ["/actions", { action: "deploy" }],
    ] as const) expect((await s.post(path, body, "https://attacker.example")).status).toBe(403);
    expect(s.actions).not.toHaveBeenCalled();
    expect((await s.state()).question?.id).toBe(id);
    expect((await s.post("/answers", { id, text: "real answer" })).status).toBe(200);
    await pending;
    for (const action of ["continue", "preview", "deploy", "deploy-status", "rollback", "accept", "correct"]) {
      expect((await s.post("/actions", { action })).status).toBe(202);
    }
    expect(s.actions.mock.calls.map(([action]) => action)).toEqual(["continue", "preview", "deploy", "deploy-status", "rollback", "accept", "correct"]);
  });

  it("returns unavailable for optional message/action handlers rather than silently queuing work", async () => {
    const s = await setup(true);
    expect((await s.post("/messages", { text: "build" })).status).toBe(503);
    expect((await s.post("/actions", { action: "continue" })).status).toBe(503);
    expect((await s.post("/cancel", {})).status).toBe(503);
    expect(s.activity.runs.pending()).toEqual([]);
  });

  it("persists conversation across activity restart but never restores an actionable pending question", async () => {
    const s = await setup();
    expect((await s.post("/messages", { text: "Build a notes app" })).status).toBe(202);
    const answer = s.broker.ask({ text: "Approve notes scope?", kind: "approval" });
    const rejection = expect(answer).rejects.toThrow("closed");
    const oldId = s.broker.snapshot()!.id;
    const restored = new ProjectActivity(s.dir);
    try {
      expect(restored.snapshot().question).toBeUndefined();
      expect(restored.snapshot().conversation?.map(({ text }) => text)).toEqual(["Build a notes app", "Approve notes scope?"]);
      expect(() => restored.answer(oldId, "yes")).toThrow("no longer waiting");
    } finally { restored.runs.close(); }
    s.broker.close();
    await rejection;
  });
});
