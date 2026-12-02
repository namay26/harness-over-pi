import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RunStore } from "../src/runs/store.ts";
import { ProjectWorker } from "../src/runs/worker.ts";

describe("project worker recovery", () => {
  it("resumes authorization after sleep before the next heartbeat", () => {
    let time = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
    const store = new RunStore(mkdtempSync(join(tmpdir(), "worker-sleep-")));
    const worker = new ProjectWorker(store);
    try {
      const first = worker.token();
      time += 120_000;
      expect(() => worker.assert()).not.toThrow();
      expect(worker.token()).toMatchObject({ owner: first.owner, epoch: first.epoch });
      expect(worker.token().expiresAt).toBeGreaterThan(time);
      time += 120_000;
      store.acquire("replacement", 30_000);
      expect(() => worker.assert()).toThrow("lost or expired");
    } finally { worker.close(); store.close(); clock.mockRestore(); }
  });

  it("renews after sleep when the heartbeat runs first", () => {
    vi.useFakeTimers();
    const store = new RunStore(mkdtempSync(join(tmpdir(), "worker-heartbeat-")));
    const worker = new ProjectWorker(store);
    const lost = vi.fn();
    worker.onLost = lost;
    try {
      vi.setSystemTime(Date.now() + 120_000);
      vi.advanceTimersByTime(10_000);
      expect(() => worker.assert()).not.toThrow();
      expect(lost).not.toHaveBeenCalled();
    } finally { worker.close(); store.close(); vi.useRealTimers(); }
  });

  it("refuses a live worker then recovers its persisted run after an abrupt process kill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "worker-kill-"));
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { RunStore } from './src/runs/store.ts';
      import { ProjectWorker } from './src/runs/worker.ts';
      const store = new RunStore(process.argv[1]);
      const worker = new ProjectWorker(store);
      const id = store.queue('Build a notes app', 'cli');
      store.claim(id, worker.token());
      store.setValue('state', {stage:'checks',messages:['Build a notes app']}, worker.token());
      console.log(id);
      setInterval(() => {}, 1000);
    `, dir], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "exit");
    const ready = new Promise<string>((resolve, reject) => {
      child.stdout.once("data", (data) => resolve(String(data).trim()));
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Worker exited before ready.")));
    });
    const store = new RunStore(dir);
    let worker: ProjectWorker | undefined;
    try {
      const id = await ready;
      expect(() => new ProjectWorker(store)).toThrow("owned by process");
      child.kill("SIGKILL");
      await exited;
      worker = new ProjectWorker(store);
      expect(worker.recovered).toBe(true);
      worker.recover();
      expect(store.getRun(id)).toMatchObject({ status: "interrupted", attempt: 1 });
      expect(store.getValue("state")).toEqual({ stage: "checks", messages: ["Build a notes app"] });
      expect(store.claim(id, worker.token()).attempt).toBe(2);
    } finally {
      child.kill("SIGKILL");
      worker?.close();
      store.close();
    }
  });

  it("does not take over an expired lease while its process remains alive", () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "worker-live-")));
    try {
      store.acquire("old-worker", 1, process.pid);
      expect(() => new ProjectWorker(store)).toThrow("owned by process");
    } finally { store.close(); }
  });
});
