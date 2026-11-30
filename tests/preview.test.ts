import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PreviewSupervisor } from "../src/preview/supervisor.ts";
import { captureSource } from "../src/preview/source.ts";
import { ProjectActivity } from "../src/review/activity.ts";
import type { compose } from "../src/sandbox/docker.ts";
import { projectDir } from "./fakes.ts";
import { loadState, saveState, saveSpec } from "../src/state.ts";
import { spec } from "./helpers.ts";

function setup() {
  const dir = projectDir();
  const app = join(dir, "app");
  mkdirSync(join(app, "src", "db"), { recursive: true });
  writeFileSync(join(app, "package.json"), '{"name":"preview-app"}');
  writeFileSync(join(app, "src", "db", "schema.ts"), "schema");
  writeFileSync(join(app, "src", "page.tsx"), "working");
  const activity = new ProjectActivity(dir);
  const exec = vi.fn<typeof compose>(async (_dir, args) => ({ code: 0, output: args.includes("drizzle-kit") ? "Changes applied" : "app error" }));
  const probe = vi.fn(async () => true);
  const preview = new PreviewSupervisor({ dir, activity, exec, probe, debounceMs: 10 });
  return { dir, app, activity, exec, probe, preview };
}

describe("development preview supervisor", () => {
  it("prepares custom-database apps without forcing the starter schema", async () => {
    const p = setup();
    saveSpec(p.dir, spec([], { backendRequirements: { database: "SQLite", dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } }));
    try {
      await p.preview.refresh();
      expect(p.exec.mock.calls.some(([, args]) => args.includes("drizzle-kit"))).toBe(false);
      expect(p.activity.snapshot().preview?.status).toBe("ready");
    } finally { await p.preview.close(); }
  });
  it("prepares an isolated live copy and deduplicates concurrent refreshes", async () => {
    const p = setup();
    try {
      await Promise.all([p.preview.refresh(), p.preview.refresh()]);
      const state = p.activity.snapshot();
      expect(state.preview?.status).toBe("ready");
      expect(state.preview?.revision).toBe(captureSource(p.app).revision);
      expect(state.checkpoint).toBe(state.preview?.revision);
      expect(p.exec.mock.calls.filter(([, args]) => args.includes("web-dev"))).toHaveLength(1);
      expect(readFileSync(join(p.dir, ".builder", "preview", "app", "src", "page.tsx"), "utf8")).toBe("working");
      expect(p.exec.mock.calls.some(([, args]) => args.includes("web-test"))).toBe(false);
    } finally { await p.preview.close(); }
  });

  it("detects tool-produced source changes while ignoring build output", async () => {
    const p = setup();
    try {
      await p.preview.refresh();
      const original = p.preview.revision();
      mkdirSync(join(p.app, ".next"));
      writeFileSync(join(p.app, ".next", "output"), "generated");
      p.preview.observe();
      expect(p.preview.revision()).toBe(original);
      writeFileSync(join(p.app, "src", "page.tsx"), "edited by shell");
      p.preview.observe();
      expect(p.preview.revision()).not.toBe(original);
      await p.preview.refresh();
      expect(p.activity.snapshot().events.findLast((event) => event.type === "files.changed")?.files).toEqual(["src/page.tsx"]);
      expect(p.exec.mock.calls.filter(([, args]) => args.includes("install"))).toHaveLength(1);
    } finally { await p.preview.close(); }
  });

  it("never marks a stale revision ready when source changes during preparation", async () => {
    const p = setup();
    let changed = false;
    p.exec.mockImplementation(async (_dir, args) => {
      if (args.includes("install") && !changed) {
        changed = true;
        writeFileSync(join(p.app, "src", "page.tsx"), "newer");
      }
      return { code: 0, output: "Changes applied" };
    });
    try {
      const old = captureSource(p.app).revision;
      await p.preview.refresh();
      const ready = p.activity.snapshot().events.filter((event) => event.type === "preview.ready");
      expect(ready).toHaveLength(1);
      expect(ready[0]?.revision).not.toBe(old);
      expect(readFileSync(join(p.dir, ".builder", "preview", "app", "src", "page.tsx"), "utf8")).toBe("newer");
    } finally { await p.preview.close(); }
  });

  it("reports failed updates and restores the working source without touching database data", async () => {
    const p = setup();
    try {
      await p.preview.refresh();
      const working = p.preview.revision();
      writeFileSync(join(p.app, "src", "page.tsx"), "broken");
      writeFileSync(join(p.app, "src", "db", "schema.ts"), "new schema");
      p.probe.mockResolvedValueOnce(false);
      await expect(p.preview.refresh()).rejects.toThrow("did not become ready");
      expect(p.activity.snapshot().preview?.status).toBe("failed");
      expect(p.activity.snapshot().checkpoint).toBe(working);
      p.activity.setBusy(true);
      await expect(p.activity.restore()).rejects.toThrow("active task");
      p.activity.setBusy(false);
      saveState(p.dir, { ...loadState(p.dir), specVersion: 1, stage: "done", results: [{ id: "D1", status: "pass", evidence: "old result" }] });
      const schemaCalls = p.exec.mock.calls.filter(([, args]) => args.includes("drizzle-kit")).length;
      await p.activity.restore();
      expect(readFileSync(join(p.app, "src", "page.tsx"), "utf8")).toBe("working");
      expect(readFileSync(join(p.dir, ".builder", "before-restore", "src", "page.tsx"), "utf8")).toBe("broken");
      expect(p.activity.snapshot().preview?.revision).toBe(working);
      expect(p.exec.mock.calls.filter(([, args]) => args.includes("drizzle-kit"))).toHaveLength(schemaCalls);
      expect(loadState(p.dir)).toMatchObject({ stage: "checks", results: [] });
      expect(p.exec.mock.calls.some(([, args]) => args.some((arg) => /DROP DATABASE|TRUNCATE/.test(arg)))).toBe(false);
    } finally { await p.preview.close(); }
  });

  it("retains the working checkpoint after restarting the supervisor", async () => {
    const p = setup();
    await p.preview.refresh();
    const revision = p.preview.revision();
    await p.preview.close();
    const activity = new ProjectActivity(p.dir);
    const restarted = new PreviewSupervisor({ dir: p.dir, activity, exec: p.exec, probe: p.probe });
    expect(activity.snapshot().checkpoint).toBe(revision);
    await restarted.close();
  });

  it("fails preparation when schema application reports no success", async () => {
    const p = setup();
    p.exec.mockResolvedValue({ code: 0, output: "ERROR: invalid schema" });
    try {
      await expect(p.preview.refresh()).rejects.toThrow("schema failed");
      expect(p.activity.snapshot().checkpoint).toBeUndefined();
    } finally { await p.preview.close(); }
  });
});
