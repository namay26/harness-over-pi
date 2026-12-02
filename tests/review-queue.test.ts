import { describe, expect, it } from "vitest";
import { ProjectActivity } from "../src/review/activity.ts";
import { ProjectQueue } from "../src/review/queue.ts";
import { projectDir } from "./fakes.ts";

describe("review feedback work queue", () => {
  it("serializes terminal work and feedback submitted during an active build", async () => {
    const activity = new ProjectActivity(projectDir());
    activity.setPreview({ url: "http://127.0.0.1:3001", revision: "rev-1", status: "ready" });
    const calls: string[] = [];
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let active = 0;
    let maximum = 0;
    const queue = new ProjectQueue(activity, async (text) => {
      active++;
      maximum = Math.max(maximum, active);
      calls.push(text);
      if (text === "initial build") await blocked;
      active--;
    });
    queue.enqueue("initial build");
    activity.queueFeedback("Make the title smaller");
    expect(calls).toEqual(["initial build"]);
    expect(activity.snapshot().feedback).toHaveLength(1);
    unblock();
    await queue.idle();
    expect(maximum).toBe(1);
    expect(calls[1]).toContain("Feedback on preview revision rev-1");
    expect(calls[1]).toContain("Make the title smaller");
    expect(activity.snapshot().feedback).toEqual([]);
    await queue.close();
  });

  it("keeps accepting feedback after a task fails", async () => {
    const activity = new ProjectActivity(projectDir());
    const calls: string[] = [];
    const queue = new ProjectQueue(activity, async (text) => {
      calls.push(text);
      if (text === "broken") throw new Error("failed build");
    });
    queue.enqueue("broken");
    activity.queueFeedback("repair");
    await queue.idle();
    expect(calls).toEqual(["broken", "Feedback:\nrepair"]);
    expect(activity.snapshot().events.some((event) => event.type === "task.failed")).toBe(true);
    expect(activity.snapshot().busy).toBe(false);
    await queue.close();
  });

  it("resumes waiting work from browser feedback without sending continue to the planner", async () => {
    const activity = new ProjectActivity(projectDir());
    const calls: { text: string; id: string; resuming: boolean }[] = [];
    const queue = new ProjectQueue(activity, async (text, ctx) => {
      calls.push({ text, id: ctx.id, resuming: ctx.resuming });
      return ctx.resuming ? "complete" : "waiting";
    });
    queue.enqueue("Build notes");
    await queue.idle();
    const original = calls[0].id;
    activity.queueFeedback("continue");
    await queue.idle();
    expect(calls).toEqual([{ text: "Build notes", id: original, resuming: false }, { text: "Build notes", id: original, resuming: true }]);
    expect(activity.runs.getRun(original)?.status).toBe("complete");
    await queue.close();
  });

  it("normalizes browser continuation when the earlier build failed", async () => {
    const activity = new ProjectActivity(projectDir());
    const calls: string[] = [];
    const queue = new ProjectQueue(activity, async text => { calls.push(text); });
    activity.queueFeedback("continue");
    await queue.idle();
    expect(calls).toEqual(["continue"]);
    await queue.close();
  });

  it("persists queued feedback across review restarts", () => {
    const dir = projectDir();
    const first = new ProjectActivity(dir);
    first.queueFeedback("Update the layout");
    expect(new ProjectActivity(dir).snapshot().feedback[0]?.text).toBe("Update the layout");
  });
});
