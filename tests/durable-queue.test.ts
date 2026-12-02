import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectActivity } from "../src/review/activity.ts";
import { ProjectQueue, type QueuedExecution } from "../src/review/queue.ts";
import { RunStore } from "../src/runs/store.ts";
import { ProjectWorker } from "../src/runs/worker.ts";
import { projectDir } from "./fakes.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

// Exercise queue decisions against the real durable store and worker lease.
function setup(
  execute: (message: string, context: QueuedExecution) => Promise<"waiting" | "complete" | void>,
  dir = projectDir(),
  cleanup?: () => Promise<void>,
) {
  const store = new RunStore(dir);
  const worker = new ProjectWorker(store);
  worker.recover();
  const activity = new ProjectActivity(dir, { store, lease: () => worker.token() });
  const queue = new ProjectQueue(activity, execute, { worker, projectDir: dir, cleanup });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await queue.close();
    worker.close();
    store.close();
  };
  cleanups.push(close);
  return { store, worker, activity, queue, dir, close };
}

describe("durable work queue", () => {
  it("treats blank terminal input as explicit continue and resumes the same waiting run", async () => {
    const calls: QueuedExecution[] = [];
    const s = setup(async (_message, context) => {
      calls.push(context);
      return calls.length === 1 ? "waiting" : "complete";
    });
    s.queue.enqueue("Build a habit tracker");
    await s.queue.idle();
    expect(s.store.pending()[0]?.status).toBe("waiting");
    s.queue.enqueue("   ");
    await s.queue.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.run.id).toBe(calls[0]?.run.id);
    expect(calls[1]?.resuming).toBe(true);
    expect(s.store.getRun(calls[0]!.id)).toMatchObject({ status: "complete", attempt: 2 });
  });

  it("resumes a waiting run when continue was queued during its active execution", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const calls: QueuedExecution[] = [];
    const s = setup(async (_message, context) => {
      calls.push(context);
      if (calls.length === 1) { await gate; return "waiting"; }
      return "complete";
    });
    s.queue.enqueue("Build an app");
    s.queue.enqueue("continue");
    unblock();
    await s.queue.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.id).toBe(calls[0]?.id);
    expect(s.store.getRun(calls[0]!.id)).toMatchObject({ status: "complete", attempt: 2 });
    expect(s.store.listRuns().find((run) => run.message === "continue")).toMatchObject({ status: "cancelled", attempt: 0 });
  });

  it("keeps interrupted work durable and requires explicit resume after restart", async () => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const first = setup(async (_message, context) => {
      started();
      await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }));
    });
    first.queue.enqueue("Original requirements");
    await entered;
    const id = first.store.pending()[0]!.id;
    await first.close();
    const calls: QueuedExecution[] = [];
    const next = setup(async (_message, context) => { calls.push(context); }, first.dir);
    expect(next.store.getRun(id)?.status).toBe("interrupted");
    next.queue.wake();
    await next.queue.idle();
    expect(calls).toEqual([]);
    next.queue.enqueue("continue");
    await next.queue.idle();
    expect(calls[0]).toMatchObject({ id, resuming: true });
    expect(next.store.getRun(id)).toMatchObject({ status: "complete", attempt: 2 });
  });

  it("cancels the active run and finishes cleanup before executing queued feedback", async () => {
    const order: string[] = [];
    const contexts: QueuedExecution[] = [];
    const cleanup = vi.fn(async () => { order.push("cleanup"); });
    const s = setup(async (message, context) => {
      contexts.push(context);
      if (message === "Build app") {
        order.push("started");
        await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }));
      } else order.push("feedback");
    }, undefined, cleanup);
    s.queue.enqueue("Build app");
    s.activity.queueFeedback("Change the layout");
    await s.queue.cancel();
    await s.queue.idle();
    expect(contexts[0]?.signal.aborted).toBe(true);
    expect(s.store.getRun(contexts[0]!.id)?.status).toBe("cancelled");
    expect(order).toEqual(["started", "cleanup", "feedback"]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(s.activity.snapshot().busy).toBe(false);
  });

  it("reports cleanup failure and blocks queued work until recovery", async () => {
    const calls: string[] = [];
    const s = setup(async (message, context) => {
      calls.push(message);
      await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }));
    }, undefined, async () => { throw new Error("Docker unavailable"); });
    s.queue.enqueue("first");
    s.queue.enqueue("second");
    await expect(s.queue.cancel()).rejects.toThrow("recovery is required");
    await s.queue.idle();
    expect(calls).toEqual(["first"]);
    expect(s.store.listRuns().find((run) => run.message === "first")).toMatchObject({ status: "interrupted" });
    expect(s.store.listRuns().find((run) => run.message === "second")).toMatchObject({ status: "queued" });
  });

  it("acknowledges cancellation without waiting for the next queued task", async () => {
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const entered = new Promise<void>((resolve) => { secondStarted = resolve; });
    const contexts: QueuedExecution[] = [];
    const cleanup = vi.fn(async () => {});
    const s = setup(async (message, context) => {
      contexts.push(context);
      if (message === "first") {
        await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }));
      } else { secondStarted(); await gate; }
    }, undefined, cleanup);
    s.queue.enqueue("first");
    s.queue.enqueue("second");
    let acknowledged = false;
    const cancelling = s.queue.cancel().then(() => { acknowledged = true; });
    try {
      await entered;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(acknowledged).toBe(true);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(s.store.getRun(contexts[0]!.id)?.status).toBe("cancelled");
      expect(s.store.getRun(contexts[1]!.id)?.status).toBe("running");
      expect(s.activity.snapshot().busy).toBe(true);
    } finally {
      releaseSecond();
      await cancelling;
      await s.queue.idle();
    }
  });

  it("resumes browser continue but keeps privileged feedback commands as requirements", async () => {
    const calls: { message: string; context: QueuedExecution }[] = [];
    const s = setup(async (message, context) => {
      calls.push({ message, context });
      return calls.length === 1 ? "waiting" : "complete";
    });
    s.queue.enqueue("Initial app");
    await s.queue.idle();
    s.activity.setPreview({ revision: "preview-a", url: "http://127.0.0.1:3001", status: "ready" });
    s.activity.queueFeedback("continue");
    await s.queue.idle();
    expect(calls[1]?.message).toBe("Initial app");
    expect(calls[1]?.context.run.source).toBe("cli");
    expect(calls[1]?.context.resuming).toBe(true);
    expect(calls[1]?.context.id).toBe(calls[0]?.context.id);
    expect(s.store.getRun(calls[0]!.context.id)?.status).toBe("complete");
    s.activity.queueFeedback("/deploy");
    await s.queue.idle();
    expect(calls[2]?.message).toBe("Feedback on preview revision preview-a:\n/deploy");
  });

  it("preserves waiting work for read-only commands and supersedes it for new requirements", async () => {
    const s = setup(async (message) => message === "Initial app" ? "waiting" : "complete");
    s.queue.enqueue("Initial app");
    await s.queue.idle();
    const waiting = s.store.pending()[0]!;
    s.queue.enqueue("/status");
    await s.queue.idle();
    expect(s.store.getRun(waiting.id)?.status).toBe("waiting");
    s.queue.enqueue("Build a different app");
    await s.queue.idle();
    expect(s.store.getRun(waiting.id)).toMatchObject({ status: "cancelled", error: "Superseded by a new request." });
  });
});
