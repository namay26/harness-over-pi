import { mkdtempSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunStore } from "../src/runs/store.ts";

const stores = new Set<RunStore>();
afterEach(() => { for (const store of stores) store.close(); stores.clear(); });

// Open independent SQLite connections to the same isolated project database.
function project() {
  const dir = mkdtempSync(join(tmpdir(), "durable-runs-"));
  let time = 1000;
  const open = () => {
    const store = new RunStore(dir, () => time);
    stores.add(store);
    return store;
  };
  const close = (store: RunStore) => { store.close(); stores.delete(store); };
  return { open, close, advance: (ms: number) => { time += ms; } };
}

describe("durable run store", () => {
  it("fences competing child processes to a single owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "durable-processes-"));
    const worker = (owner: string) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { RunStore } from './src/runs/store.ts';
        const store = new RunStore(process.argv[1]);
        try { store.acquire(process.argv[2], 10000); console.log('acquired'); }
        catch (error) { if (!error.message.includes('already owned')) throw error; console.log('denied'); }
        finally { store.close(); }
      `, dir, owner], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let errors = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { errors += chunk; });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve(output.trim()) : reject(new Error(errors)));
    });
    expect((await Promise.all([worker("worker-a"), worker("worker-b")])).sort()).toEqual(["acquired", "denied"]);
  });

  it("persists metadata and effects across reopen", () => {
    const p = project();
    const first = p.open();
    expect(first.getValue("state")).toBeUndefined();
    expect(first.getEffect("deployment")).toBeUndefined();
    first.setValue("state", { stage: "verify", round: 2 });
    first.putEffect("deployment", { version: "revision-a", status: "complete" });
    p.close(first);
    const next = p.open();
    expect(next.getValue("state")).toEqual({ stage: "verify", round: 2 });
    expect(next.getEffect("deployment")).toEqual({ version: "revision-a", status: "complete" });
  });

  it("allows only one live owner across independent connections", () => {
    const p = project();
    const a = p.open();
    const b = p.open();
    const lease = a.acquire("worker-a", 100, 123);
    expect(b.currentLease()).toEqual(lease);
    expect(b.isAvailable()).toBe(false);
    expect(() => b.acquire("worker-b", 100)).toThrow("already owned");
    a.release(lease);
    const next = b.acquire("worker-b", 100);
    expect(next.epoch).toBeGreaterThan(lease.epoch);
    expect(() => a.assertLease(lease)).toThrow("lost or expired");
  });

  it("renews live leases but fences expired holders before and after takeover", () => {
    const p = project();
    const a = p.open();
    const b = p.open();
    const first = a.acquire("worker-a", 100);
    p.advance(50);
    const renewed = a.heartbeat(first, 100);
    expect(renewed.expiresAt).toBe(1150);
    p.advance(100);
    expect(a.isAvailable()).toBe(true);
    expect(() => a.heartbeat(renewed, 100)).toThrow("lost or expired");
    expect(() => a.setValue("state", { stale: true }, renewed)).toThrow("lost or expired");
    const takeover = b.acquire("worker-b", 100);
    expect(takeover.epoch).toBe(first.epoch + 1);
    expect(() => a.release(first)).toThrow("lost or expired");
    expect(b.currentLease()).toEqual(takeover);
  });

  it("renews an expired same-process owner without allowing takeover or foreign-process renewal", () => {
    const p = project();
    const a = p.open();
    const b = p.open();
    const first = a.acquire("worker-a", 100);
    p.advance(101);
    const renewed = a.renewOwnedLease(first, 100);
    expect(renewed.epoch).toBe(first.epoch);
    a.setValue("state", { resumed: true }, renewed);
    expect(() => b.acquire("worker-b", 100)).toThrow("already owned");
    p.advance(101);
    const next = b.acquire("worker-b", 100);
    expect(() => a.renewOwnedLease(renewed, 100)).toThrow("lost or expired");
    expect(b.currentLease()).toEqual(next);
    b.release(next);
    const foreign = b.acquire("foreign", 100, process.pid + 1);
    expect(() => a.renewOwnedLease(foreign, 100)).toThrow("lost or expired");
  });

  it("retains queued feedback and claim state across worker crashes", () => {
    const p = project();
    const first = p.open();
    const id = first.queue("Make the heading smaller", "feedback", "revision-a", "feedback-1");
    const secondId = first.queue("Add an export button", "cli");
    expect(first.pending().map((run) => run.id)).toEqual([id, secondId]);
    const lease = first.acquire("worker-a", 100);
    expect(first.claim(id, lease)).toMatchObject({ status: "running", attempt: 1, source: "feedback", revision: "revision-a" });
    p.close(first);
    p.advance(101);
    const next = p.open();
    const newLease = next.acquire("worker-b", 100);
    next.recover(newLease);
    expect(next.getRun(id)).toMatchObject({ status: "interrupted", attempt: 1, message: "Make the heading smaller" });
    expect(next.getRun(secondId)?.status).toBe("queued");
    expect(next.claim(id, newLease)).toMatchObject({ status: "running", attempt: 2 });
    next.finish(id, newLease, "complete");
    expect(next.pending().map((run) => run.id)).toEqual([secondId]);
  });

  it("deduplicates queue IDs while rejecting conflicting requests", () => {
    const p = project();
    const store = p.open();
    expect(store.queue("Change color", "feedback", "rev", "same-id")).toBe("same-id");
    expect(store.queue("Change color", "feedback", "rev", "same-id")).toBe("same-id");
    expect(store.pending()).toHaveLength(1);
    expect(() => store.queue("Different request", "feedback", "rev", "same-id")).toThrow("another request");
    expect(() => store.queue("Change color", "cli", "rev", "same-id")).toThrow("another request");
    expect(store.pending()).toHaveLength(1);
  });

  it("lists terminal runs and cancels pending requests without claiming them", () => {
    const store = project().open();
    const lease = store.acquire("worker", 100);
    const complete = store.queue("Old completed app", "cli");
    store.claim(complete, lease);
    store.finish(complete, lease, "complete");
    const waiting = store.queue("Old requirements", "cli");
    store.claim(waiting, lease);
    store.finish(waiting, lease, "waiting");
    const queued = store.queue("Queued requirements", "feedback");
    store.cancelPending(waiting, lease, "Superseded");
    store.cancelPending(queued, lease, "Superseded");
    expect(store.getRun(waiting)).toMatchObject({ status: "cancelled", attempt: 1, error: "Superseded" });
    expect(store.getRun(queued)).toMatchObject({ status: "cancelled", attempt: 0 });
    expect(store.pending()).toEqual([]);
    expect(store.listRuns(2).map((run) => run.id)).toEqual([queued, waiting]);
    expect(store.listRuns().some((run) => run.id === complete)).toBe(true);
    expect(() => store.cancelPending(complete, lease)).toThrow("Cannot cancel");
    const running = store.queue("Active request", "cli");
    store.claim(running, lease);
    expect(() => store.cancelPending(running, lease)).toThrow("Cannot cancel");
  });

  it("keeps waiting runs and does not interrupt the current owner's run during recovery", () => {
    const store = project().open();
    const lease = store.acquire("worker", 100);
    const waiting = store.queue("Build app", "cli");
    store.claim(waiting, lease);
    store.finish(waiting, lease, "waiting");
    const running = store.queue("Other work", "feedback");
    store.claim(running, lease);
    store.recover(lease);
    expect(store.getRun(waiting)?.status).toBe("waiting");
    expect(store.getRun(running)?.status).toBe("running");
    expect(store.claim(waiting, lease).attempt).toBe(2);
  });

  it("makes repeated claims and completed steps idempotent", () => {
    const store = project().open();
    const lease = store.acquire("worker", 100);
    const id = store.queue("Build app", "cli");
    store.claim(id, lease);
    expect(store.claim(id, lease).attempt).toBe(1);
    store.step(id, lease, "build", "running");
    store.step(id, lease, "build", "running");
    expect(store.steps(id)[0]?.attempt).toBe(1);
    store.step(id, lease, "build", "failed", { error: "broken build" });
    store.step(id, lease, "build", "running");
    expect(store.steps(id)[0]?.attempt).toBe(2);
    store.step(id, lease, "build", "complete", { revision: "good" });
    store.step(id, lease, "build", "running");
    expect(store.steps(id)[0]).toMatchObject({ status: "complete", attempt: 2, data: { revision: "good" } });
  });

  it("records a fresh step attempt when resumed work re-executes a completed stage", () => {
    const store = project().open();
    const first = store.acquire("worker-a", 100);
    const id = store.queue("Build app", "cli");
    store.claim(id, first);
    store.step(id, first, "checks", "running");
    store.step(id, first, "checks", "complete", { revision: "old" });
    store.finish(id, first, "interrupted");
    store.release(first);
    const next = store.acquire("worker-b", 100);
    store.claim(id, next);
    store.step(id, next, "checks", "running");
    expect(store.steps(id)[0]).toMatchObject({ status: "running", attempt: 2, runAttempt: 2 });
    expect(store.steps(id)[0]?.data).toBeUndefined();
    store.step(id, next, "checks", "failed", { error: "new failure" });
    expect(store.steps(id)[0]).toMatchObject({ status: "failed", attempt: 2, data: { error: "new failure" } });
    expect(store.events(id).map((event) => [event.type, (event.payload as { attempt: number }).attempt]))
      .toEqual([["step.running", 1], ["step.complete", 1], ["step.running", 2], ["step.failed", 2]]);
  });

  it("fences all supplied-lease mutations in their SQLite transaction", () => {
    const p = project();
    const old = p.open();
    const id = old.queue("Build app", "cli");
    const lease = old.acquire("old-worker", 100);
    old.claim(id, lease);
    old.putEffect("deploy", { status: "pending" }, lease);
    p.advance(101);
    const current = p.open();
    const next = current.acquire("new-worker", 100);
    current.recover(next);
    current.claim(id, next);
    for (const mutate of [
      () => old.claim(id, lease), () => old.finish(id, lease, "complete"),
      () => old.step(id, lease, "build", "complete"), () => old.recover(lease),
      () => old.setValue("state", "stale", lease), () => old.putEffect("deploy", { status: "complete" }, lease),
      () => old.appendEvent("stale", {}, id, lease),
      () => old.cancelPending(id, lease),
    ]) expect(mutate).toThrow("lost or expired");
    expect(current.getValue("state")).toBeUndefined();
    expect(current.getEffect("deploy")).toEqual({ status: "pending" });
    expect(current.events(id)).toEqual([]);
    expect(current.getRun(id)?.owner).toBe("new-worker");
  });

  it("rejects run mutation by a live lease that has not claimed it", () => {
    const store = project().open();
    const id = store.queue("Build app", "cli");
    const lease = store.acquire("worker", 100);
    expect(() => store.finish(id, lease, "complete")).toThrow("not owned");
    expect(() => store.step(id, lease, "build", "running")).toThrow("not owned");
    expect(store.getRun(id)?.status).toBe("queued");
  });

  it("persists structured events and bounds queries", () => {
    const p = project();
    const store = p.open();
    const id = store.queue("Build app", "cli");
    const lease = store.acquire("worker", 100);
    store.appendEvent("preview.ready", { revision: "a" });
    store.appendEvent("build.started", { role: "builder" }, id, lease);
    store.appendEvent("build.complete", { revision: "b" }, id, lease);
    expect(store.events(id).map((event) => event.type)).toEqual(["build.started", "build.complete"]);
    expect(store.lastEvents(1)[0]).toMatchObject({ type: "build.complete", runId: id, owner: "worker", epoch: lease.epoch });
    expect(() => store.lastEvents(501)).toThrow("Event limit");
    p.close(store);
    expect(p.open().lastEvents()).toHaveLength(3);
  });

  it("rejects invalid lease lifetime and serializations without corrupting later writes", () => {
    const store = project().open();
    expect(() => store.acquire("worker", 0)).toThrow("lifetime");
    expect(() => store.acquire("worker", Number.POSITIVE_INFINITY)).toThrow("lifetime");
    expect(() => store.setValue("bad", undefined)).toThrow("JSON");
    const lease = store.acquire("worker", 100);
    store.setValue("good", null, lease);
    expect(store.getValue("good")).toBeNull();
  });
});
